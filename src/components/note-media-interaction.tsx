"use client";

import { createExtension, getNodeById } from "@blocknote/core";
import { useDictionary } from "@blocknote/react";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Captions, Check, Download, Image as ImageIcon, ImageOff, Trash2, Type, Upload } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import type { NoteBlockEditorLike } from "@/components/note-block-selection-ui";
import { removeBlocksSafely } from "@/components/note-columns";
import { useT } from "@/components/i18n-provider";
import { NOTE_MEDIA_TEXT_LIMITS } from "@/lib/note-document";
import { AI_PANEL_EVENT, isAiPanelOpen } from "@/lib/note-edit-bridge";
import {
  computeMediaPopoverPosition,
  computeMediaToolbarPosition,
  findTouchMediaBlockId,
  isBlockedNodeSelectionInputType,
  isInsideMediaInteractionUi,
  isNodeSelectionEnterInputType,
  isNodeSelectionLike,
  sanitizeMediaUrl,
  shouldRejectNodeSelectionTransaction,
  type ViewportBox,
} from "@/lib/note-media-interaction";
import { useBackToClose } from "@/lib/use-back-to-close";
import { TOUCH_DRAG_HOLD_MS } from "@/lib/note-touch-drag";

// ---- 1. NodeSelection への IME / 仮想キーボード上書き防止 ----
// BlockNote 標準の nodeSelectionKeyboard は key.length === 1 しか止めないため、
// 日本語・中国語 IME（key === "Process"）やモバイル仮想キーボードの beforeinput / composition で
// 選択中の画像・ファイルが文字で上書きされて消えてしまう。ここで全経路を防ぐ。

const nodeSelectionGuardKey = new PluginKey("notes-node-selection-input-guard");

export const nodeSelectionInputGuard = createExtension(() => {
  // Chrome/Safari の IME 変換では compositionstart / insertCompositionText が cancelable=false のことがあり、
  // DOMObserver (readDOMChange) が uiEvent/composition メタ無しで ReplaceStep を送る場合がある。
  // NodeSelection 上の変換・ブロック対象入力の直後だけガードを立て、DOM 復元まで上書きトランザクションを弾く。
  let guarded = false;
  let clearGuardTimer: ReturnType<typeof setTimeout> | null = null;
  const armGuard = (ms = 200) => {
    guarded = true;
    if (clearGuardTimer) clearTimeout(clearGuardTimer);
    clearGuardTimer = setTimeout(() => {
      guarded = false;
      clearGuardTimer = null;
    }, ms);
  };
  const disarmGuardSoon = () => {
    if (clearGuardTimer) clearTimeout(clearGuardTimer);
    clearGuardTimer = setTimeout(() => {
      guarded = false;
      clearGuardTimer = null;
    }, 50);
  };

  return {
    key: "notes-node-selection-input-guard",
    prosemirrorPlugins: [
      new Plugin({
        key: nodeSelectionGuardKey,
        props: {
          handleTextInput(view) {
            return isNodeSelectionLike(view.state.selection);
          },
          handleDOMEvents: {
            beforeinput(view, event) {
              if (!isNodeSelectionLike(view.state.selection)) return false;
              const inputType = (event as InputEvent).inputType;
              // 仮想キーボード（Android Gboard 等）の Enter は keydown で keyCode 229 になることがあり、
              // beforeinput(insertParagraph / insertLineBreak) のみ届く。BlockNote の Enter と同様に直後へ段落を挿入する。
              if (isNodeSelectionEnterInputType(inputType)) {
                const paragraph = view.state.schema.nodes.paragraph;
                if (paragraph) {
                  event.preventDefault();
                  const insertPos = view.state.selection.$to.after();
                  const tr = view.state.tr.insert(insertPos, paragraph.createChecked());
                  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, insertPos + 1)).scrollIntoView());
                  return true;
                }
                return false;
              }
              if (!isBlockedNodeSelectionInputType(inputType)) return false;
              armGuard(250);
              event.preventDefault();
              return true;
            },
            compositionstart(view, event) {
              if (!isNodeSelectionLike(view.state.selection)) return false;
              // 変換中は compositionend までガードを維持する（最長 5 秒の安全タイムアウト）。
              armGuard(5000);
              event.preventDefault();
              return true;
            },
            compositionupdate(view, event) {
              if (!isNodeSelectionLike(view.state.selection)) return false;
              armGuard(5000);
              event.preventDefault();
              return true;
            },
            compositionend(view, event) {
              if (!isNodeSelectionLike(view.state.selection)) return false;
              event.preventDefault();
              // ブラウザが preventDefault を無視して変換テキストを DOM に挿入した場合も元に戻す。
              queueMicrotask(() => {
                if (!view.isDestroyed && isNodeSelectionLike(view.state.selection)) {
                  const internalView = view as unknown as { domObserver?: { flush?: () => void } };
                  internalView.domObserver?.flush?.();
                  view.updateState(view.state);
                }
                disarmGuardSoon();
              });
              return true;
            },
          },
        },
        filterTransaction(tr, state) {
          if (tr.selectionSet && !isNodeSelectionLike(tr.selection)) {
            guarded = false;
            if (clearGuardTimer) {
              clearTimeout(clearGuardTimer);
              clearGuardTimer = null;
            }
          }
          return !shouldRejectNodeSelectionTransaction(tr, state, guarded);
        },
        view() {
          return {
            destroy() {
              if (clearGuardTimer) {
                clearTimeout(clearGuardTimer);
                clearGuardTimer = null;
              }
              guarded = false;
            },
          };
        },
      }),
    ],
  };
});

// ---- 2. タッチ選択中の画像・ファイルブロックの強調表示 ----
// contenteditable をフォーカスせずに選択枠（[data-media-selected="true"]）を付ける。

export const mediaSelectionPluginKey = new PluginKey<string | null>("notes-media-selection");

export const mediaSelectionDecorationExtension = createExtension(() => ({
  key: "notes-media-selection",
  prosemirrorPlugins: [
    new Plugin<string | null>({
      key: mediaSelectionPluginKey,
      state: {
        init: () => null,
        apply(tr, prev) {
          const next = tr.getMeta(mediaSelectionPluginKey);
          return next === undefined ? prev : (next as string | null);
        },
      },
      props: {
        decorations(state) {
          const id = mediaSelectionPluginKey.getState(state);
          if (!id) return null;
          const found = getNodeById(id, state.doc);
          if (!found) return null;
          return DecorationSet.create(state.doc, [
            Decoration.node(found.posBeforeNode, found.posBeforeNode + found.node.nodeSize, {
              "data-media-selected": "true",
            }),
          ]);
        },
      },
    }),
  ],
}));

// ---- 3. モバイルタッチ時の非フォーカス選択フック ----

type TouchTrack = {
  blockId: string;
  x: number;
  y: number;
  startedAt: number;
  moved: boolean;
};

type TouchMediaOptions = {
  editor: NoteBlockEditorLike;
  editable: boolean;
  editorWrapRef: RefObject<HTMLDivElement | null>;
  selectedBlockIds: string[];
  clearBlockSelection: () => void;
};

const TAP_MOVE_LIMIT_PX = 8;
const TAP_MAX_DURATION_MS = 500;

function isLoadedMediaBlock(editor: NoteBlockEditorLike, blockId: string | null): boolean {
  if (!blockId) return false;
  const block = editor.getBlock(blockId) as { type?: string; props?: { url?: unknown } } | undefined;
  return Boolean(block && (block.type === "image" || block.type === "file") && typeof block.props?.url === "string" && block.props.url.length > 0);
}

export function useTouchMediaSelection({
  editor,
  editable,
  editorWrapRef,
  selectedBlockIds,
  clearBlockSelection,
}: TouchMediaOptions) {
  const [selectedMedia, setSelectedMedia] = useState<{ id: string; seq: number } | null>(null);
  const selectedMediaIdRef = useRef<string | null>(null);
  const selectionSeqRef = useRef(0);
  const clearBlockSelectionRef = useRef(clearBlockSelection);
  useEffect(() => { clearBlockSelectionRef.current = clearBlockSelection; }, [clearBlockSelection]);

  const applyDecoration = useCallback((id: string | null) => {
    try {
      const view = editor.prosemirrorView;
      if (!view || view.isDestroyed) return;
      if (mediaSelectionPluginKey.getState(view.state) === id) return;
      view.dispatch(view.state.tr.setMeta(mediaSelectionPluginKey, id));
    } catch { /* ビュー未マウント時は無視 */ }
  }, [editor]);

  const selectMedia = useCallback((id: string | null) => {
    selectedMediaIdRef.current = id;
    if (id) {
      selectionSeqRef.current += 1;
      setSelectedMedia({ id, seq: selectionSeqRef.current });
    } else {
      setSelectedMedia(null);
    }
    applyDecoration(id);
  }, [applyDecoration]);

  const clearMediaSelection = useCallback(() => {
    if (selectedMediaIdRef.current !== null) selectMedia(null);
  }, [selectMedia]);

  // ビューの再マウント時（ロック切替など）にも装飾を同期する。
  useEffect(() => editor.onMount(() => {
    applyDecoration(selectedMediaIdRef.current);
  }), [editor, applyDecoration]);

  // 読み取り専用になった、またはマルチブロック選択に入ったらメディア選択を外す。
  useEffect(() => {
    if (!editable || selectedBlockIds.length > 0) {
      if (selectedMediaIdRef.current !== null) {
        selectedMediaIdRef.current = null;
        applyDecoration(null);
        const frame = requestAnimationFrame(() => setSelectedMedia(null));
        return () => cancelAnimationFrame(frame);
      }
    }
  }, [editable, selectedBlockIds.length, applyDecoration]);

  // ブロックが削除・差し替え（空化）されたら選択を外す。
  useEffect(() => {
    const offChange = editor.onChange(() => {
      const current = selectedMediaIdRef.current;
      if (current && !isLoadedMediaBlock(editor, current)) selectMedia(null);
    });
    return () => { if (typeof offChange === "function") offChange(); };
  }, [editor, selectMedia]);

  // AI パネルが開いたら選択を外す。
  useEffect(() => {
    const onAiPanel = () => {
      if (isAiPanelOpen() && selectedMediaIdRef.current !== null) selectMedia(null);
    };
    window.addEventListener(AI_PANEL_EVENT, onAiPanel);
    return () => window.removeEventListener(AI_PANEL_EVENT, onAiPanel);
  }, [selectMedia]);

  // タッチによる画像・ファイルタップを捕捉し、ソフトキーボードを出さずに選択する。
  useEffect(() => {
    const wrap = editorWrapRef.current;
    if (!wrap || !editable) return;

    let touchTrack: TouchTrack | null = null;
    let lastPointerType = "";
    let lastHandledTouchAt = 0;

    const activateMedia = (blockId: string) => {
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && active !== document.documentElement) {
        active.blur?.();
      }
      clearBlockSelectionRef.current();
      selectMedia(blockId);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        if (touchTrack) touchTrack.moved = true;
        return;
      }
      const blockId = findTouchMediaBlockId(event.target, wrap);
      if (!blockId || !isLoadedMediaBlock(editor, blockId)) {
        touchTrack = null;
        return;
      }
      const touch = event.touches[0];
      touchTrack = { blockId, x: touch.clientX, y: touch.clientY, startedAt: Date.now(), moved: false };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!touchTrack || touchTrack.moved) return;
      if (event.touches.length !== 1) {
        touchTrack.moved = true;
        return;
      }
      const touch = event.touches[0];
      if (Math.hypot(touch.clientX - touchTrack.x, touch.clientY - touchTrack.y) > TAP_MOVE_LIMIT_PX) {
        touchTrack.moved = true;
      }
    };

    const onTouchCancel = () => {
      touchTrack = null;
    };

    const onTouchEnd = (event: TouchEvent) => {
      const track = touchTrack;
      touchTrack = null;
      if (!track || track.moved || event.touches.length > 0) return;
      if (event.defaultPrevented || document.body.classList.contains("notes-block-dragging")) return;
      const elapsed = Date.now() - track.startedAt;
      if (elapsed > TAP_MAX_DURATION_MS || elapsed >= TOUCH_DRAG_HOLD_MS) return;
      if (!isLoadedMediaBlock(editor, track.blockId)) return;
      // 静止タップ確定時のみ preventDefault して合成 mousedown / focus（ソフトキーボード表示）を止める。
      // スクロール時は touchmove で moved=true になるためここへ来ず、スクロールを一切妨げない。
      event.preventDefault();
      lastHandledTouchAt = Date.now();
      activateMedia(track.blockId);
    };

    const onPointerDown = (event: PointerEvent) => {
      lastPointerType = event.pointerType;
    };

    // DevTools モバイルエミュレーションなど touchend を経由しないタッチ環境向けのフォールバック。
    const onMouseDown = (event: MouseEvent) => {
      if (lastPointerType !== "touch") return;
      if (Date.now() - lastHandledTouchAt < 500) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const blockId = findTouchMediaBlockId(event.target, wrap);
      if (!blockId || !isLoadedMediaBlock(editor, blockId)) return;
      event.preventDefault();
      event.stopPropagation();
      activateMedia(blockId);
    };

    wrap.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
    wrap.addEventListener("touchmove", onTouchMove, { capture: true, passive: true });
    wrap.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });
    wrap.addEventListener("touchend", onTouchEnd, { capture: true, passive: false });
    wrap.addEventListener("pointerdown", onPointerDown, true);
    wrap.addEventListener("mousedown", onMouseDown, true);

    return () => {
      wrap.removeEventListener("touchstart", onTouchStart, true);
      wrap.removeEventListener("touchmove", onTouchMove, true);
      wrap.removeEventListener("touchcancel", onTouchCancel, true);
      wrap.removeEventListener("touchend", onTouchEnd, true);
      wrap.removeEventListener("pointerdown", onPointerDown, true);
      wrap.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [editor, editable, editorWrapRef, selectMedia]);

  // メディア外をタップしたとき、またはマウス操作に切り替えたときに選択を解除する。
  const activeMediaId = selectedMedia?.id ?? null;
  useEffect(() => {
    if (!activeMediaId) return;
    const onDocumentPointerDown = (event: PointerEvent) => {
      const current = selectedMediaIdRef.current;
      if (!current) return;
      if (!isInsideMediaInteractionUi(event.target, current)) {
        selectMedia(null);
        return;
      }
      // iPad でマウス・トラックパッドに持ち替えて画像をクリックした場合はデスクトップ選択へ譲る。
      if (event.pointerType !== "touch" && !(event.target instanceof Element && event.target.closest('.notes-media-toolbar, .notes-media-popover, .bn-popover-content, dialog, [role="dialog"]'))) {
        selectMedia(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && selectedMediaIdRef.current) {
        selectMedia(null);
      }
    };
    document.addEventListener("pointerdown", onDocumentPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onDocumentPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [activeMediaId, selectMedia]);

  const liveMedia = editable && selectedBlockIds.length === 0 ? selectedMedia : null;
  return {
    selectedMediaId: liveMedia?.id ?? null,
    selectedMediaSeq: liveMedia?.seq ?? 0,
    clearMediaSelection,
  };
}

// ---- 4. タッチ選択時のフローティングメディアツールバー ----

type MediaBlockData = {
  id: string;
  type: "image" | "file";
  props: {
    url: string;
    name?: string;
    caption?: string;
    showPreview?: boolean;
  };
};

type TouchMediaToolbarProps = {
  editor: NoteBlockEditorLike;
  editable: boolean;
  blockId: string | null;
  selectionSeq: number;
  editorWrapRef: RefObject<HTMLDivElement | null>;
  workspaceRef?: RefObject<HTMLDivElement | null>;
  onClear: () => void;
  renderFilePanel: (blockId: string, onUploaded: () => void) => ReactNode;
};

type SubPopover = "caption" | "rename" | "replace" | null;

function readViewportBox(): ViewportBox {
  const vv = window.visualViewport;
  return {
    top: vv?.offsetTop ?? 0,
    left: vv?.offsetLeft ?? 0,
    width: vv?.width ?? window.innerWidth,
    height: vv?.height ?? window.innerHeight,
  };
}

function readMediaBlock(editor: NoteBlockEditorLike, blockId: string | null): MediaBlockData | null {
  if (!blockId) return null;
  const block = editor.getBlock(blockId) as MediaBlockData | undefined;
  if (!block || (block.type !== "image" && block.type !== "file") || !block.props?.url) return null;
  return block;
}

export function TouchMediaToolbar({
  editor,
  editable,
  blockId,
  selectionSeq,
  editorWrapRef,
  workspaceRef,
  onClear,
  renderFilePanel,
}: TouchMediaToolbarProps) {
  const t = useT();
  const dict = useDictionary();
  // selectionSeq に紐づけることで、blur / AI パネル等で一旦解除された後に同じ画像を再選択しても
  // 以前の Caption / Rename / Replace ポップオーバーが勝手に復活しないようにする。
  const [popoverState, setPopoverState] = useState<{ seq: number; kind: Exclude<SubPopover, null> } | null>(null);
  const popover: SubPopover = blockId && selectionSeq > 0 && popoverState?.seq === selectionSeq ? popoverState.kind : null;
  const setPopover = useCallback((kind: SubPopover) => {
    setPopoverState(kind && blockId && selectionSeq > 0 ? { seq: selectionSeq, kind } : null);
  }, [blockId, selectionSeq]);
  const [, setVersion] = useState(0);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [toolbarPos, setToolbarPos] = useState<{ top: number; left: number } | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);

  // ブロックのプロパティ変更（caption / name / showPreview / url）に追従して再描画する。
  useEffect(() => {
    if (!blockId) return;
    const off = editor.onChange(() => setVersion((v) => v + 1));
    return () => { if (typeof off === "function") off(); };
  }, [editor, blockId]);

  const closePopover = useCallback(() => {
    inputRef.current?.blur();
    setPopover(null);
  }, [setPopover]);

  useBackToClose(popover !== null, closePopover);

  // Caption / Rename / Replace ポップオーバーが開いている時に画像本体側をタップしたらポップオーバーだけ閉じる。
  useEffect(() => {
    if (!popover) return;
    const onOutsidePopover = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.notes-media-toolbar, .notes-media-popover, .bn-popover-content, dialog, [role="dialog"]')) {
        return;
      }
      closePopover();
    };
    document.addEventListener("pointerdown", onOutsidePopover, true);
    return () => document.removeEventListener("pointerdown", onOutsidePopover, true);
  }, [popover, closePopover]);

  const block = editable ? readMediaBlock(editor, blockId) : null;

  const updatePositions = useCallback(() => {
    const wrap = editorWrapRef.current;
    if (!wrap || !blockId) {
      setToolbarPos(null);
      setPopoverPos(null);
      return;
    }
    const container = Array.from(wrap.querySelectorAll<HTMLElement>('[data-node-type="blockContainer"][data-id]'))
      .find((el) => el.getAttribute("data-id") === blockId);
    const anchorEl = container?.querySelector<HTMLElement>(".bn-file-block-content-wrapper")
      ?? container?.querySelector<HTMLElement>(".bn-block-content")
      ?? container;
    if (!anchorEl) {
      setToolbarPos(null);
      setPopoverPos(null);
      return;
    }
    const anchorRect = anchorEl.getBoundingClientRect();
    const viewport = readViewportBox();
    const barRect = toolbarRef.current?.getBoundingClientRect();
    const barSize = { width: barRect?.width || 240, height: barRect?.height || 44 };
    const nextBar = computeMediaToolbarPosition(anchorRect, barSize, viewport);
    setToolbarPos({ top: nextBar.top, left: nextBar.left });

    if (popover) {
      const popRect = popoverRef.current?.getBoundingClientRect();
      const popSize = { width: popRect?.width || 260, height: popRect?.height || (popover === "replace" ? 132 : 52) };
      const barBox = {
        top: nextBar.top,
        bottom: nextBar.top + barSize.height,
        left: nextBar.left,
        right: nextBar.left + barSize.width,
        width: barSize.width,
        height: barSize.height,
      };
      setPopoverPos(computeMediaPopoverPosition(barBox, popSize, viewport));
    } else {
      setPopoverPos(null);
    }
  }, [blockId, editorWrapRef, popover]);

  useLayoutEffect(() => {
    if (!block) return;
    const frame = requestAnimationFrame(updatePositions);
    const workspace = workspaceRef?.current;
    const vv = window.visualViewport;
    window.addEventListener("scroll", updatePositions, true);
    window.addEventListener("resize", updatePositions);
    workspace?.addEventListener("scroll", updatePositions, { passive: true });
    vv?.addEventListener("resize", updatePositions);
    vv?.addEventListener("scroll", updatePositions);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", updatePositions, true);
      window.removeEventListener("resize", updatePositions);
      workspace?.removeEventListener("scroll", updatePositions);
      vv?.removeEventListener("resize", updatePositions);
      vv?.removeEventListener("scroll", updatePositions);
    };
  }, [block, popover, updatePositions, workspaceRef]);

  if (!block || typeof document === "undefined") return null;

  const isImage = block.type === "image";
  const canTogglePreview = isImage && "showPreview" in block.props;
  const captionLabel = dict.formatting_toolbar.file_caption.tooltip;
  const captionPlaceholder = dict.formatting_toolbar.file_caption.input_placeholder;
  const replaceLabel = dict.formatting_toolbar.file_replace.tooltip[block.type] || dict.formatting_toolbar.file_replace.tooltip.file;
  const renameLabel = dict.formatting_toolbar.file_rename.tooltip[block.type] || dict.formatting_toolbar.file_rename.tooltip.file;
  const renamePlaceholder = dict.formatting_toolbar.file_rename.input_placeholder[block.type] || dict.formatting_toolbar.file_rename.input_placeholder.file;
  const downloadLabel = dict.formatting_toolbar.file_download.tooltip[block.type] || dict.formatting_toolbar.file_download.tooltip.file;
  const previewLabel = dict.formatting_toolbar.file_preview_toggle.tooltip;
  const deleteLabel = dict.formatting_toolbar.file_delete.tooltip[block.type] || dict.formatting_toolbar.file_delete.tooltip.file;

  const openPopoverAtToolbar = (kind: Exclude<SubPopover, null>) => {
    const barRect = toolbarRef.current?.getBoundingClientRect();
    if (barRect) {
      const estimated = { width: 264, height: kind === "replace" ? 132 : 52 };
      setPopoverPos(computeMediaPopoverPosition(barRect, estimated, readViewportBox()));
    }
    setPopover(kind);
  };

  const openTextPopover = (kind: "caption" | "rename") => {
    if (popover === kind) {
      closePopover();
      return;
    }
    // iOS WKWebView ではユーザー操作イベント内で可視状態の input に同期的に focus() すると確実にキーボードが開く。
    flushSync(() => openPopoverAtToolbar(kind));
    inputRef.current?.focus();
  };

  const toggleReplacePopover = () => {
    if (popover === "replace") {
      setPopover(null);
      return;
    }
    openPopoverAtToolbar("replace");
  };

  const handleDownload = () => {
    const open = (url: string) => {
      const safe = sanitizeMediaUrl(url, window.location.href);
      if (safe !== "#") window.open(safe);
    };
    const resolver = (editor as { resolveFileUrl?: (url: string) => Promise<string> }).resolveFileUrl;
    if (resolver) {
      void resolver(block.props.url).then(open).catch(() => { /* URL 解決失敗時は未処理リジェクションにせず終了 */ });
    } else {
      open(block.props.url);
    }
  };

  const handleTogglePreview = () => {
    editor.updateBlock(block.id, { props: { showPreview: !block.props.showPreview } } as never);
  };

  const handleDelete = () => {
    closePopover();
    editor.transact(() => removeBlocksSafely(editor, [block.id]));
    onClear();
  };

  const preventFocus = (event: { preventDefault: () => void }) => event.preventDefault();

  return createPortal(
    <>
      <div
        ref={toolbarRef}
        className="notes-media-toolbar"
        role="toolbar"
        aria-label={isImage ? dict.slash_menu.image.title : dict.slash_menu.file.title}
        style={toolbarPos ? { top: toolbarPos.top, left: toolbarPos.left } : { top: -9999, left: -9999, visibility: "hidden" }}
        onMouseDown={preventFocus}
      >
        <button
          type="button"
          className={`notes-media-toolbar-btn ${popover === "caption" ? "is-active" : ""}`}
          aria-label={captionLabel}
          aria-pressed={popover === "caption"}
          title={captionLabel}
          onMouseDown={preventFocus}
          onClick={() => openTextPopover("caption")}
        >
          <Captions size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`notes-media-toolbar-btn ${popover === "replace" ? "is-active" : ""}`}
          aria-label={replaceLabel}
          aria-pressed={popover === "replace"}
          title={replaceLabel}
          onMouseDown={preventFocus}
          onClick={toggleReplacePopover}
        >
          <Upload size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`notes-media-toolbar-btn ${popover === "rename" ? "is-active" : ""}`}
          aria-label={renameLabel}
          aria-pressed={popover === "rename"}
          title={renameLabel}
          onMouseDown={preventFocus}
          onClick={() => openTextPopover("rename")}
        >
          <Type size={16} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="notes-media-toolbar-btn"
          aria-label={downloadLabel}
          title={downloadLabel}
          onMouseDown={preventFocus}
          onClick={handleDownload}
        >
          <Download size={16} aria-hidden="true" />
        </button>

        {canTogglePreview && (
          <button
            type="button"
            className={`notes-media-toolbar-btn ${block.props.showPreview ? "is-active" : ""}`}
            aria-label={previewLabel}
            aria-pressed={Boolean(block.props.showPreview)}
            title={previewLabel}
            onMouseDown={preventFocus}
            onClick={handleTogglePreview}
          >
            {block.props.showPreview ? <ImageIcon size={16} aria-hidden="true" /> : <ImageOff size={16} aria-hidden="true" />}
          </button>
        )}

        <button
          type="button"
          className="notes-media-toolbar-btn is-danger"
          aria-label={deleteLabel}
          title={deleteLabel}
          onMouseDown={preventFocus}
          onClick={handleDelete}
        >
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>

      {popover && (
        <div
          ref={popoverRef}
          className={`notes-media-popover ${popover === "replace" ? "is-panel" : "is-input"}`}
          style={popoverPos ? { top: popoverPos.top, left: popoverPos.left, maxHeight: popoverPos.maxHeight } : { top: -9999, left: -9999, visibility: "hidden" }}
        >
          {popover === "replace" ? (
            renderFilePanel(block.id, () => setPopover(null))
          ) : (
            <form
              className="notes-media-popover-form"
              onSubmit={(event) => {
                event.preventDefault();
                closePopover();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                className="notes-media-popover-input"
                aria-label={popover === "caption" ? captionLabel : renameLabel}
                placeholder={popover === "caption" ? captionPlaceholder : renamePlaceholder}
                maxLength={popover === "caption" ? NOTE_MEDIA_TEXT_LIMITS.caption : NOTE_MEDIA_TEXT_LIMITS.name}
                value={popover === "caption" ? (block.props.caption ?? "") : (block.props.name ?? "")}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  editor.updateBlock(block.id, { props: popover === "caption" ? { caption: value } : { name: value } } as never);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    closePopover();
                  }
                }}
              />
              <button
                type="submit"
                className="notes-media-popover-done"
                aria-label={t("Done")}
                title={t("Done")}
                onMouseDown={preventFocus}
              >
                <Check size={15} aria-hidden="true" />
              </button>
            </form>
          )}
        </div>
      )}
    </>,
    document.body,
  );
}
