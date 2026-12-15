"use client";

import { COLORS_DEFAULT, createExtension, getNodeById, type BlockNoteEditor } from "@blocknote/core";
import { closeHistory } from "@tiptap/pm/history";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Check, ChevronDown, Copy, GripVertical, Palette, Text, Trash2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AppIcon } from "@/components/app-icon";
import { useI18n, useT } from "@/components/i18n-provider";
import { findColumnSideTarget, moveBlocksBeside, moveNoteBlocks, removeBlocksSafely, type ColumnSideDropTarget } from "@/components/note-columns";
import { msg } from "@/lib/i18n/translate";
import { isImeKeyEvent } from "@/lib/ime";
import { NOTE_TEXT_BLOCKS, blockMatchesTarget, canConvertBlock, codeBlockText, copyNoteBlocks, mathTextContent, selectedRootBlocks, targetProps, type NoteBlockTarget } from "@/lib/note-block-actions";
import {
  NOTEFABLE_BLOCKS_MIME,
  adjacentSelectableBlockId,
  buildNoteBlockSelection,
  canIndentBlocks,
  canStartMarqueeTarget,
  clampRect,
  collectSubtreeIds,
  expandSelectionRange,
  isContainerOnlyBlock,
  isNoOpBlockMove,
  normalizeBlockSelection,
  orderedSelectableBlockIds,
  parseClipboardBlocks,
  rectFromPoints,
  rectsIntersect,
  type SelectableBlock,
  type SelectionRect,
} from "@/lib/note-block-selection";
import { trackNotePointer } from "@/lib/note-drag-scroll";
import { blocksToMarkdown, type NoteBlock } from "@/lib/note-markdown";
import { nativeCanShowEditBar, postToNative } from "@/lib/native-bridge";
import {
  TOUCH_DRAG_CANCEL_MOVE_PX,
  TOUCH_DRAG_HOLD_MS,
  TOUCH_DRAG_MOVED_THRESHOLD_PX,
  canStartTouchBlockDragTarget,
  cloneBlockForTouchPreview,
  computeTouchDropTarget,
  computeTouchScrollStep,
  resolveTouchTargetElement,
  type TouchDropCandidate,
  type TouchDropResult,
} from "@/lib/note-touch-drag";
import type { PageSelection } from "@/lib/page-ai/types";
import { useBackToClose } from "@/lib/use-back-to-close";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type NoteBlockEditorLike = BlockNoteEditor<any, any, any>;

export const blockSelectionPluginKey = new PluginKey<Set<string>>("notes-block-selection");
export const blockDraggingPluginKey = new PluginKey<Set<string>>("notes-block-dragging");

export const blockSelectionExtension = createExtension(() => ({
  key: "notes-block-selection",
  prosemirrorPlugins: [
    new Plugin<Set<string>>({
      key: blockSelectionPluginKey,
      state: {
        init: () => new Set<string>(),
        apply(tr, prev) {
          const next = tr.getMeta(blockSelectionPluginKey);
          return next instanceof Set ? (next as Set<string>) : prev;
        },
      },
      props: {
        decorations(state) {
          const ids = blockSelectionPluginKey.getState(state);
          if (!ids?.size) return null;
          const decorations: Decoration[] = [];
          for (const id of ids) {
            const found = getNodeById(id, state.doc);
            if (found) {
              decorations.push(
                Decoration.node(found.posBeforeNode, found.posBeforeNode + found.node.nodeSize, {
                  "data-block-selected": "true",
                }),
              );
            }
          }
          return decorations.length ? DecorationSet.create(state.doc, decorations) : null;
        },
      },
    }),
    new Plugin<Set<string>>({
      key: blockDraggingPluginKey,
      state: {
        init: () => new Set<string>(),
        apply(tr, prev) {
          const next = tr.getMeta(blockDraggingPluginKey);
          return next instanceof Set ? (next as Set<string>) : prev;
        },
      },
      props: {
        decorations(state) {
          const ids = blockDraggingPluginKey.getState(state);
          if (!ids?.size) return null;
          const decorations: Decoration[] = [];
          for (const id of ids) {
            const found = getNodeById(id, state.doc);
            if (found) {
              decorations.push(
                Decoration.node(found.posBeforeNode, found.posBeforeNode + found.node.nodeSize, {
                  "data-block-dragging": "true",
                }),
              );
            }
          }
          return decorations.length ? DecorationSet.create(state.doc, decorations) : null;
        },
      },
    }),
  ],
}));

export const BLOCK_COLORS = [
  { key: "default", title: msg("Default") },
  { key: "gray", title: msg("Gray") },
  { key: "brown", title: msg("Brown") },
  { key: "orange", title: msg("Orange") },
  { key: "yellow", title: msg("Yellow") },
  { key: "green", title: msg("Green") },
  { key: "blue", title: msg("Blue") },
  { key: "purple", title: msg("Purple") },
  { key: "pink", title: msg("Pink") },
  { key: "red", title: msg("Red") },
] as const;

export function convertBlocks(
  editor: NoteBlockEditorLike,
  target: NoteBlockTarget,
  blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block],
  preserveSelection = false,
) {
  if (!preserveSelection) editor.focus();
  editor.transact((tr) => {
    for (const block of blocks) {
      // 表・画像・区切り線など、文字のブロックでないものは変換しない。
      if (!canConvertBlock(block)) continue;
      // 種類を変えても共通の props は引き継がれる。コールアウトの既定の灰色だけは「色なし」と対応させる:
      // 色のないブロック → コールアウトは灰色に、灰色のコールアウト → 他の種類は色なしに。
      const background = "backgroundColor" in block.props ? block.props.backgroundColor : undefined;
      const recolor = block.type === target.type ? {}
        : target.type === "callout" && background === "default" ? { backgroundColor: "gray" }
          : block.type === "callout" && background === "gray" ? { backgroundColor: "default" } : {};
      if (block.type === "mathBlock") {
        closeHistory(tr);
        editor.updateBlock(block, {
          type: target.type, props: { ...targetProps(target), ...recolor },
          content: mathTextContent(String(block.props.latex ?? "")),
        });
        continue;
      }
      const update = target.type === "codeBlock"
        ? { type: "codeBlock", content: [{ type: "text", text: codeBlockText(block), styles: {} }] }
        : { type: target.type, props: { ...targetProps(target), ...recolor } };
      editor.updateBlock(block, update as never);
    }
  });
}

export function duplicateBlocks(
  editor: NoteBlockEditorLike,
  blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block],
  onDuplicated?: (newIds: string[]) => void,
) {
  const roots = selectedRootBlocks(blocks);
  if (!roots.length) return;
  if (!onDuplicated) editor.focus();
  let newIds: string[] = [];
  editor.transact(() => {
    const copies = editor.insertBlocks(copyNoteBlocks(roots) as never[], roots.at(-1)!, "after");
    newIds = copies.map((copy) => copy.id);
    if (!onDuplicated && copies[0]) {
      try { editor.setTextCursorPosition(copies[0], "end"); } catch { /* 非文字ブロック */ }
    }
  });
  if (onDuplicated && newIds.length) onDuplicated(newIds);
}

export function paintBlocksColor(
  editor: NoteBlockEditorLike,
  blocks: readonly SelectableBlock[],
  prop: "textColor" | "backgroundColor",
  color: string,
) {
  editor.transact(() => {
    for (const block of blocks) {
      const spec = editor.schema.blockSchema[block.type];
      if (spec && prop in spec.propSchema) {
        editor.updateBlock(block.id, { props: { [prop]: color } } as never);
      }
    }
  });
}

type DropTarget =
  | { kind: "vertical"; targetId: string; placement: "before" | "after"; line: { left: number; top: number; width: number } }
  | { kind: "column"; target: ColumnSideDropTarget };

type MoveDragState = {
  active: boolean;
  pointerX: number;
  pointerY: number;
  count: number;
  label: string;
  drop: DropTarget | null;
};

type TouchDragState = {
  active: boolean;
  moving: boolean;
  left: number;
  top: number;
  width: number;
  count: number;
  typoClasses: string;
  colorScheme: string;
  previewNode: HTMLElement | null;
  drop: TouchDropResult | null;
};

type OverlayData = {
  editor: NoteBlockEditorLike;
  editable: boolean;
  selectedIds: string[];
  afterDrop: boolean;
  docVersion: number;
  marquee: SelectionRect | null;
  moveDrag: MoveDragState | null;
  touchDrag: TouchDragState | null;
  workspaceRef?: RefObject<HTMLDivElement | null>;
  editorWrapRef: RefObject<HTMLDivElement | null>;
  barRef: RefObject<HTMLDivElement | null>;
  onCancelDrag: () => void;
  onAskAi?: (selection: PageSelection) => void;
  onSelectIds: (ids: string[], anchor?: string | null) => void;
  onClearSelection: () => void;
};

// ドラッグを終えた指・マウスの合成 click だけを止める。次のタップやキー操作は待たせない。
function suppressDragClick(timeout: number) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const clear = () => controller.abort();
  window.addEventListener("pointerdown", clear, options);
  window.addEventListener("click", (event) => {
    clear();
    if (!event.detail) return;
    event.preventDefault();
    event.stopPropagation();
  }, options);
  window.setTimeout(clear, timeout);
}

function blockContentRect(container: HTMLElement): DOMRect {
  const content = container.querySelector<HTMLElement>(":scope > .bn-block-content")
    ?? container.querySelector<HTMLElement>(":scope > .bn-block > .bn-block-content")
    ?? container.querySelector<HTMLElement>(":scope > .bn-block");
  return (content ?? container).getBoundingClientRect();
}

function getCollapsedBlockIds(wrap: HTMLElement | null): Set<string> {
  const collapsed = new Set<string>();
  if (!wrap) return collapsed;
  const hiddenToggles = wrap.querySelectorAll<HTMLElement>('[data-show-children="false"]');
  for (const el of hiddenToggles) {
    const container = el.closest<HTMLElement>('.bn-editor [data-node-type="blockContainer"][data-id]');
    const id = container?.getAttribute("data-id");
    if (id) collapsed.add(id);
  }
  return collapsed;
}

function blockPreviewLabel(blocks: readonly SelectableBlock[], t: ReturnType<typeof useT>): string {
  const fallback = t("{count} blocks", { count: blocks.length });
  const first = blocks[0];
  if (!first) return fallback;
  const text = first.type === "image" || first.type === "file"
    ? String(first.props?.name || first.props?.caption || (first.type === "image" ? t("Image") : t("File")))
    : blocksToMarkdown([first as unknown as NoteBlock]).replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  return text.length > 36 ? `${text.slice(0, 36)}…` : text;
}

function findParentAndSiblings(
  blocks: readonly SelectableBlock[],
  targetId: string,
  parent: SelectableBlock | null = null,
): { parent: SelectableBlock | null; siblings: readonly SelectableBlock[]; index: number } | null {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.id === targetId) return { parent, siblings: blocks, index: i };
    if (block.children.length) {
      const found = findParentAndSiblings(block.children, targetId, block);
      if (found) return found;
    }
  }
  return null;
}

function contiguousSiblingRun(blocks: readonly SelectableBlock[], rootIds: readonly string[]) {
  if (!rootIds.length) return null;
  const first = findParentAndSiblings(blocks, rootIds[0]);
  if (!first) return null;
  const indices: number[] = [];
  for (const id of rootIds) {
    const idx = first.siblings.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    indices.push(idx);
  }
  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] !== indices[i - 1] + 1) return null;
  }
  return {
    parent: first.parent,
    siblings: first.siblings,
    startIndex: indices[0],
    endIndex: indices[indices.length - 1],
  };
}

export function useNoteBlockSelection({
  editor,
  editable,
  editorWrapRef,
  workspaceRef,
  onAskAi,
  onSelectionChange,
  onTouchDragStart,
}: {
  editor: NoteBlockEditorLike;
  editable: boolean;
  editorWrapRef: RefObject<HTMLDivElement | null>;
  workspaceRef?: RefObject<HTMLDivElement | null>;
  onAskAi?: (selection: PageSelection) => void;
  onSelectionChange?: (selection: PageSelection | null) => void;
  onTouchDragStart?: () => void;
}) {
  const t = useT();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [afterDrop, setAfterDrop] = useState(false);
  const [docVersion, setDocVersion] = useState(0);
  const [marquee, setMarquee] = useState<SelectionRect | null>(null);
  const [moveDrag, setMoveDrag] = useState<MoveDragState | null>(null);
  const [touchDrag, setTouchDrag] = useState<TouchDragState | null>(null);

  const selectedIdsRef = useRef<string[]>([]);
  const anchorIdRef = useRef<string | null>(null);
  const focusIdRef = useRef<string | null>(null);
  const lastEmittedKeyRef = useRef("");
  const isMarqueeActiveRef = useRef(false);
  const didMarqueeDragRef = useRef(false);
  const activeGestureCancelRef = useRef<(() => void) | null>(null);
  const activeTouchCancelRef = useRef<(() => void) | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  const onSelectionChangeRef = useRef(onSelectionChange);
  useEffect(() => { onSelectionChangeRef.current = onSelectionChange; }, [onSelectionChange]);
  const onTouchDragStartRef = useRef(onTouchDragStart);
  useEffect(() => { onTouchDragStartRef.current = onTouchDragStart; }, [onTouchDragStart]);
  useEffect(() => () => {
    activeGestureCancelRef.current?.();
    activeGestureCancelRef.current = null;
    activeTouchCancelRef.current?.();
    activeTouchCancelRef.current = null;
    onSelectionChangeRef.current?.(null);
  }, []);

  useEffect(() => {
    const surface = workspaceRef?.current ?? editorWrapRef.current;
    if (!surface) return;
    const addedTabIndex = surface.getAttribute("tabindex") === null;
    if (addedTabIndex) surface.setAttribute("tabindex", "-1");
    return () => {
      if (addedTabIndex) surface.removeAttribute("tabindex");
    };
  }, [editorWrapRef, workspaceRef]);

  const focusSelectionSurface = useCallback(() => {
    const surface = workspaceRef?.current ?? editorWrapRef.current;
    surface?.focus({ preventScroll: true });
  }, [editorWrapRef, workspaceRef]);

  const cancelDrag = useCallback(() => {
    activeGestureCancelRef.current?.();
    activeTouchCancelRef.current?.();
    if (selectedIdsRef.current.length && !nativeCanShowEditBar()) focusSelectionSurface();
  }, [focusSelectionSurface]);

  const emitSelection = useCallback((ids: readonly string[]) => {
    const listener = onSelectionChangeRef.current;
    if (!listener) return;
    const payload = buildNoteBlockSelection(editor.document as unknown as SelectableBlock[], ids);
    const key = payload ? `${payload.ids?.join(",") ?? ""}\0${payload.text}` : "";
    if (key === lastEmittedKeyRef.current) return;
    lastEmittedKeyRef.current = key;
    listener(payload);
  }, [editor]);

  const syncDomHighlights = useCallback((ids: readonly string[]) => {
    const view = editor.prosemirrorView;
    if (!view || view.isDestroyed) return;
    const current = blockSelectionPluginKey.getState(view.state);
    if (current && current.size === ids.length && ids.every((id) => current.has(id))) return;
    view.dispatch(view.state.tr.setMeta(blockSelectionPluginKey, new Set(ids)).setMeta("addToHistory", false));
  }, [editor]);

  const syncDraggingHighlights = useCallback((ids: readonly string[]) => {
    const view = editor.prosemirrorView;
    if (!view || view.isDestroyed) return;
    const current = blockDraggingPluginKey.getState(view.state);
    if (current && current.size === ids.length && ids.every((id) => current.has(id))) return;
    view.dispatch(view.state.tr.setMeta(blockDraggingPluginKey, new Set(ids)).setMeta("addToHistory", false));
  }, [editor]);

  const commitSelection = useCallback((rawIds: readonly string[], anchor?: string | null, focus?: string | null, source: "select" | "drop" = "select") => {
    const roots = normalizeBlockSelection(editor.document as unknown as SelectableBlock[], rawIds);
    const nextIds = roots.map((block) => block.id);
    selectedIdsRef.current = nextIds;
    if (!nextIds.length) {
      anchorIdRef.current = null;
      focusIdRef.current = null;
    } else {
      anchorIdRef.current = anchor !== undefined ? anchor : (anchorIdRef.current && nextIds.includes(anchorIdRef.current) ? anchorIdRef.current : nextIds[0]);
      focusIdRef.current = focus !== undefined ? focus : (focusIdRef.current && nextIds.includes(focusIdRef.current) ? focusIdRef.current : nextIds[nextIds.length - 1]);
    }
    setSelectedIds(nextIds);
    setAfterDrop(source === "drop");
    syncDomHighlights(nextIds);
    emitSelection(nextIds);
    return nextIds;
  }, [editor, emitSelection, syncDomHighlights]);

  // 移動の直後は位置が分かるように選択だけを残し、次に明示的に選択するまで前の段落をバーで隠さない。
  const selectDroppedBlocks = useCallback((ids: string[]) => {
    commitSelection(ids, ids[0], ids.at(-1), "drop");
    focusSelectionSurface();
  }, [commitSelection, focusSelectionSurface]);

  const clearSelection = useCallback(() => {
    if (!selectedIdsRef.current.length && lastEmittedKeyRef.current === "") return;
    selectedIdsRef.current = [];
    anchorIdRef.current = null;
    focusIdRef.current = null;
    setSelectedIds([]);
    setAfterDrop(false);
    syncDomHighlights([]);
    emitSelection([]);
  }, [emitSelection, syncDomHighlights]);

  const safeSelectedIds = useMemo(() => (Array.isArray(selectedIds) ? selectedIds : []), [selectedIds]);

  // DOM 属性を React の描画後に同期し、ドキュメント変更時は消えたブロックを整理する。
  useEffect(() => {
    syncDomHighlights(safeSelectedIds);
  }, [safeSelectedIds, syncDomHighlights]);

  useEffect(() => {
    return editor.onChange(() => {
      if (!selectedIdsRef.current.length || isMarqueeActiveRef.current) return;
      setDocVersion((version) => version + 1);
      const doc = editor.document as unknown as SelectableBlock[];
      const roots = normalizeBlockSelection(doc, selectedIdsRef.current);
      const nextIds = roots.map((block) => block.id);
      if (nextIds.length !== selectedIdsRef.current.length || nextIds.some((id, index) => id !== selectedIdsRef.current[index])) {
        commitSelection(nextIds);
      } else {
        emitSelection(nextIds);
      }
    });
  }, [editor, commitSelection, emitSelection]);

  // 選択中のブロック（本体または ⋮⋮ ハンドル）をドラッグして移動・段組みする。
  const startSelectedBlocksDrag = useCallback((startEvent: Pick<PointerEvent, "clientX" | "clientY" | "pointerId" | "preventDefault">, handleIds?: string[]): boolean => {
    const workspaceEl = workspaceRef?.current ?? editorWrapRef.current;
    if (!editable || !workspaceEl) return false;
    const doc = editor.document as unknown as SelectableBlock[];
    const roots = normalizeBlockSelection(doc, handleIds ?? selectedIdsRef.current, !!handleIds);
    const hasColumns = roots.some((block) => block.type === "columnList");
    if (!roots.length) return false;
    const rootIds = roots.map((r) => r.id);
    const excludedIds = collectSubtreeIds(doc, rootIds);
    const label = blockPreviewLabel(roots, t);

    const computeDropAt = (clientX: number, clientY: number): DropTarget | null => {
      const view = editor.prosemirrorView;
      if (!view || view.isDestroyed || !view.editable) return null;
      const wsRect = workspaceEl.getBoundingClientRect();
      if (clientX < wsRect.left || clientX > wsRect.right || clientY < wsRect.top || clientY > wsRect.bottom) {
        return null;
      }
      const underPointer = document.elementFromPoint(clientX, clientY);
      if (underPointer && !workspaceEl.contains(underPointer)) {
        return null;
      }
      const viewRect = view.dom.getBoundingClientRect();
      if (clientX < viewRect.left - 48 || clientX > viewRect.right + 48) {
        return null;
      }
      const sideTarget = !hasColumns && findColumnSideTarget(view, clientX, clientY, excludedIds);
      if (sideTarget) {
        return { kind: "column", target: sideTarget };
      }
      const wrap = editorWrapRef.current;
      if (!wrap) return null;
      // 長いノートでは、ポインター直下にブロックがあれば全ブロックのレイアウトを毎フレーム読まない。
      const selector = '.bn-editor [data-node-type="blockContainer"][data-id]';
      const hit = underPointer?.closest<HTMLElement>(selector);
      const candidate = (el: HTMLElement) => {
        const id = el.dataset.id;
        if (!id || excludedIds.has(id)) return null;
        const rect = blockContentRect(el);
        if (rect.width <= 0 || rect.height <= 0) return null;
        const dy = Math.max(0, rect.top - clientY, clientY - rect.bottom);
        const dx = Math.max(0, rect.left - clientX, clientX - rect.right);
        return { id, rect, score: (dx > 0 ? 10000 + dx : 0) + dy };
      };
      let best = hit && wrap.contains(hit) ? candidate(hit) : null;
      if (best?.score !== 0) {
        for (const el of wrap.querySelectorAll<HTMLElement>(selector)) {
          const next = candidate(el);
          if (next && (!best || next.score < best.score)) best = next;
          if (best?.score === 0) break;
        }
      }
      if (!best) return null;
      if (hasColumns && editor.getParentBlock(best.id)?.type === "column") return null;
      const placement: "before" | "after" = clientY < best.rect.top + best.rect.height / 2 ? "before" : "after";
      if (isNoOpBlockMove(doc, rootIds, best.id, placement)) return null;
      return {
        kind: "vertical",
        targetId: best.id,
        placement,
        line: {
          left: best.rect.left,
          top: placement === "before" ? best.rect.top - 1 : best.rect.bottom + 1,
          width: best.rect.width,
        },
      };
    };

    if (!handleIds) startEvent.preventDefault();
    activeGestureCancelRef.current?.();
    activeGestureCancelRef.current = trackNotePointer(workspaceEl, startEvent, {
      threshold: 5,
      begin() {
        if (handleIds && !selectedIdsRef.current.includes(rootIds[0])) clearSelection();
        window.getSelection()?.removeAllRanges();
        document.body.classList.add("notes-block-dragging");
      },
      update(pointerX, pointerY) {
        setMoveDrag({ active: true, pointerX, pointerY, count: roots.length, label, drop: computeDropAt(pointerX, pointerY) });
      },
      finish(event, dragged) {
        activeGestureCancelRef.current = null;
        document.body.classList.remove("notes-block-dragging");
        setMoveDrag(null);
        if (!event) return;
        if (!dragged) {
          if (handleIds) return;
          // 選択中のブロックをドラッグせずクリックしただけなら選択を解除し、クリック位置にカーソルを置く。
          clearSelection();
          const view = editor.prosemirrorView;
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (pos) {
            try {
              view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos.pos))));
              view.focus();
            } catch { /* 非テキスト位置 */ }
          }
          return;
        }
        if (handleIds) suppressDragClick(50);
        // 最後のスクロール通知より先にボタンが離れても、今の画面の落とし先に置く。
        const drop = computeDropAt(event.clientX, event.clientY);
        if (!drop) {
          focusSelectionSurface();
          return;
        }
        // ドラッグ中に完了した画像アップロードなどを古い内容で上書きしない。
        const current = normalizeBlockSelection(editor.document as unknown as SelectableBlock[], rootIds, hasColumns);
        if (current.length !== rootIds.length) return;
        if (drop.kind === "vertical") {
          const moved = structuredClone(current);
          moveNoteBlocks(editor, rootIds, () => editor.insertBlocks(moved as never[], drop.targetId, drop.placement));
          selectDroppedBlocks(hasColumns ? orderedSelectableBlockIds(current) : rootIds);
        } else {
          const movedIds = moveBlocksBeside(editor, current as never[], drop.target.blockId, drop.target.before);
          if (movedIds.length) selectDroppedBlocks(movedIds);
        }
      },
    });
    return true;
  }, [clearSelection, editable, editor, editorWrapRef, focusSelectionSurface, selectDroppedBlocks, t, workspaceRef]);

  // 範囲選択（マーキー）＋ ブロック上の Shift / Ctrl+クリック / 選択中ブロックのドラッグ開始。
  useEffect(() => {
    const workspaceEl = workspaceRef?.current ?? editorWrapRef.current;
    const editorWrapEl = editorWrapRef.current;
    if (!workspaceEl || !editorWrapEl) return;

    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (event.pointerType === "touch") {
        // タッチでブロック選択中にバー・選択ブロックの外をタップしたら選択を解除する。
        if (!selectedIdsRef.current.length) return;
        const touchTarget = resolveTouchTargetElement(event.target);
        if (!touchTarget) return;
        if (touchTarget.closest(".notes-block-bar, .notes-media-toolbar, .notes-media-popover, .bn-menu-dropdown, .bn-popover-content, .bn-side-menu, .note-ai-fab, .note-ai-panel, .notes-math-popover, dialog, [role='menu'], [role='dialog']")) {
          return;
        }
        if (touchTarget.closest('.bn-block-outer[data-block-selected="true"]')) return;
        clearSelection();
        return;
      }
      if (event.button !== 0) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      // フローティングバーや AI パネル・メニュー操作では選択を解除しない。
      if (target.closest(".notes-block-bar, .notes-media-toolbar, .notes-media-popover, .bn-menu-dropdown, .bn-popover-content, .bn-side-menu, .note-ai-fab, .note-ai-panel, .notes-math-popover, dialog, [role='menu'], [role='dialog']")) {
        return;
      }

      // ブロック内のクリック判定（Shift / Ctrl+クリック / 選択済みブロックの直接ドラッグ）。
      const hitBlock = editorWrapEl.contains(target)
        ? target.closest<HTMLElement>('.bn-editor [data-node-type="blockContainer"][data-id]')
        : null;
      const hitId = hitBlock?.getAttribute("data-id") ?? null;

      if (hitId && selectedIdsRef.current.length > 0 && !target.closest("a, button, input, textarea, select")) {
        if (event.shiftKey) {
          event.preventDefault();
          const anchor = anchorIdRef.current ?? selectedIdsRef.current[0];
          const collapsed = getCollapsedBlockIds(editorWrapEl);
          const range = expandSelectionRange(editor.document as unknown as SelectableBlock[], anchor, hitId, collapsed);
          if (range.length) {
            commitSelection(range.map((b) => b.id), anchor, hitId);
            focusSelectionSurface();
          }
          return;
        }
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          const exists = selectedIdsRef.current.includes(hitId);
          const next = exists
            ? selectedIdsRef.current.filter((id) => id !== hitId)
            : [...selectedIdsRef.current, hitId];
          commitSelection(next, anchorIdRef.current ?? hitId, hitId);
          if (next.length) focusSelectionSurface();
          return;
        }
        if (Boolean(hitBlock?.closest('.bn-block-outer[data-block-selected="true"]'))) {
          startSelectedBlocksDrag(event);
          return;
        }
      }

      if (!canStartMarqueeTarget(target, workspaceEl)) {
        if (selectedIdsRef.current.length && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
          clearSelection();
        }
        return;
      }

      const wsRect = workspaceEl.getBoundingClientRect();
      // スクロールバーの操作ではマーキーを始めない。
      if (event.clientX > wsRect.left + workspaceEl.clientWidth || event.clientY > wsRect.top + workspaceEl.clientHeight) {
        return;
      }

      const startContentX = event.clientX - wsRect.left + workspaceEl.scrollLeft;
      const startContentY = event.clientY - wsRect.top + workspaceEl.scrollTop;
      const baseSelected = event.shiftKey || event.ctrlKey || event.metaKey ? [...selectedIdsRef.current] : [];

      const updateMarquee = (latestX: number, latestY: number) => {
        const curWsRect = workspaceEl.getBoundingClientRect();
        const anchorClientX = startContentX - workspaceEl.scrollLeft + curWsRect.left;
        const anchorClientY = startContentY - workspaceEl.scrollTop + curWsRect.top;
        const rawRect = rectFromPoints(anchorClientX, anchorClientY, latestX, latestY);
        const clamped = clampRect(rawRect, {
          left: curWsRect.left,
          top: curWsRect.top,
          right: curWsRect.left + workspaceEl.clientWidth,
          bottom: curWsRect.top + workspaceEl.clientHeight,
        });
        setMarquee(clamped);

        const doc = editor.document as unknown as SelectableBlock[];
        const containers = Array.from(editorWrapEl.querySelectorAll<HTMLElement>('.bn-editor [data-node-type="blockContainer"][data-id]'));
        const hits: string[] = [];
        for (const el of containers) {
          const id = el.getAttribute("data-id");
          if (!id) continue;
          const rect = blockContentRect(el);
          if (rect.width > 0 && rect.height > 0 && rectsIntersect(rawRect, rect)) {
            hits.push(id);
          }
        }
        const combined = baseSelected.length
          ? (event.ctrlKey || event.metaKey ? [...new Set([...baseSelected, ...hits])] : [...baseSelected, ...hits])
          : hits;
        const roots = normalizeBlockSelection(doc, combined);
        const hitsInOrder = roots.map((block) => block.id);
        syncDomHighlights(hitsInOrder);
        return hitsInOrder;
      };

      activeGestureCancelRef.current?.();
      activeGestureCancelRef.current = trackNotePointer(workspaceEl, event, {
        threshold: 4,
        begin() {
          isMarqueeActiveRef.current = true;
          didMarqueeDragRef.current = true;
          window.getSelection()?.removeAllRanges();
          if (document.activeElement instanceof HTMLElement && editorWrapEl.contains(document.activeElement)) {
            document.activeElement.blur();
          }
          workspaceEl.classList.add("is-marquee-selecting");
        },
        update: updateMarquee,
        finish(end, dragged) {
          activeGestureCancelRef.current = null;
          isMarqueeActiveRef.current = false;
          if (dragged) window.setTimeout(() => { didMarqueeDragRef.current = false; }, 0);
          workspaceEl.classList.remove("is-marquee-selecting");
          if (!end) {
            syncDomHighlights(selectedIdsRef.current);
          } else if (dragged) {
            const ids = updateMarquee(end.clientX, end.clientY);
            const committed = commitSelection(ids, ids[0] ?? null, ids.at(-1) ?? null);
            if (committed.length) focusSelectionSurface();
          } else if (!event.shiftKey && !event.ctrlKey && !event.metaKey) {
            clearSelection();
          }
          setMarquee(null);
        },
      });
    };

    workspaceEl.addEventListener("pointerdown", onPointerDown);
    return () => workspaceEl.removeEventListener("pointerdown", onPointerDown);
  }, [clearSelection, commitSelection, editor, editorWrapRef, focusSelectionSurface, startSelectedBlocksDrag, syncDomHighlights, workspaceRef]);

  // モバイル・タッチ向け：Notion 風のブロック長押しドラッグ並べ替え（280ms 静止で持ち上げ、未移動リリースでブロック選択）。
  useEffect(() => {
    const editorWrapEl = editorWrapRef.current;
    if (!editorWrapEl || !editable) return;

    let restoreEditableTimer: number | null = null;
    let lockedDom: HTMLElement | null = null;
    const getEditorDom = (): HTMLElement | null => {
      try {
        const view = editor.prosemirrorView;
        return view && !view.isDestroyed ? view.dom : null;
      } catch {
        return null;
      }
    };
    const lockContentEditable = () => {
      if (restoreEditableTimer !== null) {
        window.clearTimeout(restoreEditableTimer);
        restoreEditableTimer = null;
      }
      const dom = getEditorDom();
      if (dom && dom.getAttribute("contenteditable") === "true") {
        dom.setAttribute("contenteditable", "false");
        lockedDom = dom;
      }
    };
    const unlockContentEditableSoon = () => {
      if (!lockedDom) return;
      if (restoreEditableTimer !== null) window.clearTimeout(restoreEditableTimer);
      restoreEditableTimer = window.setTimeout(() => {
        restoreEditableTimer = null;
        const dom = lockedDom;
        lockedDom = null;
        if (dom && dom.isConnected && editor.isEditable) {
          dom.setAttribute("contenteditable", "true");
        }
      }, 120);
    };

    const getScrollInfo = () => {
      const ws = workspaceRef?.current;
      const vh = window.visualViewport?.height ?? window.innerHeight;
      if (ws && ws.scrollHeight > ws.clientHeight + 1) {
        const rect = ws.getBoundingClientRect();
        return {
          scroller: ws,
          bounds: { left: rect.left, top: rect.top, right: rect.right, bottom: Math.min(rect.bottom, vh) },
        };
      }
      return {
        scroller: null,
        bounds: { left: 0, top: 0, right: window.innerWidth, bottom: vh },
      };
    };

    const onTouchStart = (startEvent: globalThis.TouchEvent) => {
      if (startEvent.touches.length !== 1) {
        activeTouchCancelRef.current?.();
        return;
      }
      // 前回のドラッグが iOS の中断などで残っていた場合は先に掃除する。
      if (activeTouchCancelRef.current) {
        activeTouchCancelRef.current();
      }
      if (document.body.classList.contains("notes-block-dragging")) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;

      const hitBlock = canStartTouchBlockDragTarget(startEvent.target, editorWrapEl);
      if (!hitBlock) return;
      const hitId = hitBlock.getAttribute("data-id");
      if (!hitId) return;

      const doc = editor.document as unknown as SelectableBlock[];
      const selectedOuter = hitBlock.closest<HTMLElement>('.bn-block-outer[data-block-selected="true"]');
      const isWithinSelected = Boolean(selectedOuter);
      const rawIds = isWithinSelected ? selectedIdsRef.current : [hitId];
      const initialRoots = normalizeBlockSelection(doc, rawIds);
      if (!initialRoots.length) return;

      const rootIds = initialRoots.map((r) => r.id);
      const excludedIds = collectSubtreeIds(doc, rootIds);
      const touch = startEvent.touches[0];
      const touchId = touch.identifier;
      const startX = touch.clientX;
      const startY = touch.clientY;
      const hitOuter = selectedOuter ?? hitBlock.closest<HTMLElement>('.bn-block-outer[data-id]') ?? hitBlock;
      const initialRect = blockContentRect(selectedOuter ?? hitBlock);
      const maxGrabOffset = Math.min(90, Math.max(24, initialRect.height - 8));
      const grabOffsetY = Math.max(8, Math.min(maxGrabOffset, startY - initialRect.top));

      let dragActive = false;
      let hasMoved = false;
      let latestX = startX;
      let latestY = startY;
      let latestDrop: TouchDropResult | null = null;
      let lastDropKey = "";
      let previewNode: HTMLElement | null = null;
      let typoClasses = "";
      let colorScheme = "light";
      let holdTimer: number | null = null;
      let rafId = 0;
      let disposed = false;

      const ws = workspaceRef?.current ?? null;

      const computeDropAt = (clientX: number, clientY: number): TouchDropResult | null => {
        const liveDoc = editor.document as unknown as SelectableBlock[];
        const containers = Array.from(
          editorWrapEl.querySelectorAll<HTMLElement>('.bn-editor [data-node-type="blockContainer"][data-id]'),
        );
        const candidates: TouchDropCandidate[] = [];
        for (const el of containers) {
          const id = el.getAttribute("data-id");
          if (!id) continue;
          const rect = blockContentRect(el);
          if (rect.width <= 0 || rect.height <= 0) continue;
          candidates.push({ id, left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width });
        }
        return computeTouchDropTarget(candidates, clientX, clientY, excludedIds, liveDoc, rootIds);
      };

      const renderDragState = () => {
        const dx = Math.max(-14, Math.min(14, (latestX - startX) * 0.2));
        const vh = window.visualViewport?.height ?? window.innerHeight;
        const rawTop = latestY - grabOffsetY;
        const clampedTop = Math.max(8, Math.min(vh - 44, rawTop));
        setTouchDrag({
          active: true,
          moving: hasMoved,
          left: Math.round(initialRect.left + dx),
          top: Math.round(clampedTop),
          width: Math.round(initialRect.width),
          count: rootIds.length,
          typoClasses,
          colorScheme,
          previewNode,
          drop: latestDrop,
        });
      };

      const updateDrop = (clientX: number, clientY: number) => {
        const nextDrop = computeDropAt(clientX, clientY);
        const nextKey = nextDrop ? `${nextDrop.targetId}:${nextDrop.placement}` : "";
        if (nextKey && nextKey !== lastDropKey) {
          lastDropKey = nextKey;
          postToNative({ type: "blockDrag", state: "move" });
        } else if (!nextKey) {
          lastDropKey = "";
        }
        latestDrop = nextDrop;
      };

      const tickScroll = () => {
        rafId = 0;
        if (!dragActive || disposed) return;
        const { scroller, bounds } = getScrollInfo();
        const dy = computeTouchScrollStep(latestY, bounds);
        if (dy !== 0) {
          const before = scroller ? scroller.scrollTop : window.scrollY;
          if (scroller) scroller.scrollTop += dy;
          else window.scrollBy(0, dy);
          if ((scroller ? scroller.scrollTop : window.scrollY) === before) return;
          updateDrop(latestX, latestY);
          renderDragState();
          rafId = window.requestAnimationFrame(tickScroll);
        }
      };

      const preventEvent = (event: Event) => {
        event.preventDefault();
      };
      const onSelectionChange = () => {
        if (dragActive) window.getSelection()?.removeAllRanges();
      };

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        if (activeTouchCancelRef.current === cleanup) activeTouchCancelRef.current = null;
        if (holdTimer !== null) { window.clearTimeout(holdTimer); holdTimer = null; }
        if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0; }
        window.removeEventListener("touchmove", onTouchMove);
        window.removeEventListener("touchend", onTouchEnd, true);
        window.removeEventListener("touchcancel", onTouchCancel, true);
        window.removeEventListener("blur", onTouchCancel);
        window.removeEventListener("pagehide", onTouchCancel);
        ws?.removeEventListener("scroll", onPendingScroll);
        window.removeEventListener("scroll", onPendingScroll);
        window.removeEventListener("contextmenu", preventEvent, true);
        document.removeEventListener("selectstart", preventEvent, true);
        document.removeEventListener("selectionchange", onSelectionChange);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        if (dragActive) {
          syncDraggingHighlights([]);
          unlockContentEditableSoon();
          document.body.classList.remove("notes-block-dragging");
          document.body.classList.remove("notes-touch-block-dragging");
          postToNative({ type: "blockDrag", state: "end" });
          setTouchDrag(null);
        }
      };

      const onPendingScroll = () => {
        if (!dragActive) cleanup();
      };

      const onVisibilityChange = () => {
        if (document.hidden) cleanup();
      };

      const activateDrag = () => {
        holdTimer = null;
        if (disposed || !editorWrapEl.isConnected) return;
        dragActive = true;
        ws?.removeEventListener("scroll", onPendingScroll);
        window.removeEventListener("scroll", onPendingScroll);

        // iOS Safari / WKWebView で長押しテキスト選択（青いハンドル・拡大鏡・書式ツールバー）を確実に止めるため、
        // ドラッグ中だけ contenteditable を一時的に false にし、選択とフォーカスを解除する。
        lockContentEditable();
        window.getSelection()?.removeAllRanges();
        const active = document.activeElement;
        if (active instanceof HTMLElement && active !== document.body && active !== document.documentElement) {
          active.blur();
        }
        getEditorDom()?.blur();
        onTouchDragStartRef.current?.();

        document.body.classList.add("notes-block-dragging");
        document.body.classList.add("notes-touch-block-dragging");
        window.addEventListener("contextmenu", preventEvent, true);
        document.addEventListener("selectstart", preventEvent, true);
        document.addEventListener("selectionchange", onSelectionChange);
        document.addEventListener("visibilitychange", onVisibilityChange);

        syncDraggingHighlights(rootIds);
        const wsClass = ws?.classList;
        typoClasses = [
          wsClass?.contains("is-small-text") ? "is-small-text" : "",
          wsClass?.contains("notes-font-serif") ? "notes-font-serif" : "",
          wsClass?.contains("notes-font-mono") ? "notes-font-mono" : "",
        ].filter(Boolean).join(" ");
        colorScheme = editorWrapEl.querySelector(".bn-container")?.getAttribute("data-color-scheme")
          ?? (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light");
        previewNode = cloneBlockForTouchPreview(hitOuter);

        if (!postToNative({ type: "blockDrag", state: "start" })) {
          try { navigator.vibrate?.(12); } catch { /* 未対応端末は無視 */ }
        }
        renderDragState();
      };

      const findTrackedTouch = (list: TouchList): Touch | null => {
        for (let i = 0; i < list.length; i++) {
          if (list[i].identifier === touchId) return list[i];
        }
        return null;
      };

      const onTouchMove = (moveEvent: globalThis.TouchEvent) => {
        if (moveEvent.touches.length === 0 || moveEvent.touches.length > 1) {
          cleanup();
          return;
        }
        const tracked = findTrackedTouch(moveEvent.touches);
        if (!tracked) {
          cleanup();
          return;
        }
        latestX = tracked.clientX;
        latestY = tracked.clientY;
        if (!dragActive) {
          if (Math.hypot(latestX - startX, latestY - startY) > TOUCH_DRAG_CANCEL_MOVE_PX) {
            cleanup();
          }
          return;
        }
        moveEvent.preventDefault();
        // 長押し中の指のわずかな揺れで落とし先を決めたり、端で自動スクロールしたりしない。
        if (!hasMoved && Math.hypot(latestX - startX, latestY - startY) < TOUCH_DRAG_MOVED_THRESHOLD_PX) return;
        hasMoved = true;
        updateDrop(latestX, latestY);
        renderDragState();
        const { bounds } = getScrollInfo();
        if (!rafId && computeTouchScrollStep(latestY, bounds) !== 0) {
          rafId = window.requestAnimationFrame(tickScroll);
        }
      };

      const onTouchCancel = () => {
        cleanup();
      };

      const onTouchEnd = (endEvent: globalThis.TouchEvent) => {
        const ended = findTrackedTouch(endEvent.changedTouches);
        if (!ended && endEvent.touches.length > 0) return;
        const wasActive = dragActive;
        const moved = hasMoved;
        const drop = latestDrop;
        const wasQuickTapOnSelected = !wasActive && Math.hypot(latestX - startX, latestY - startY) <= TOUCH_DRAG_CANCEL_MOVE_PX && isWithinSelected;
        if (wasActive) {
          endEvent.preventDefault();
          suppressDragClick(180);
        }
        cleanup();
        if (!wasActive) {
          if (wasQuickTapOnSelected) clearSelection();
          return;
        }

        if (drop) {
          const liveDoc = editor.document as unknown as SelectableBlock[];
          const liveRoots = normalizeBlockSelection(liveDoc, rootIds);
          if (liveRoots.length && editor.getBlock(drop.targetId)) {
            const liveIds = liveRoots.map((r) => r.id);
            const movedCopy = structuredClone(liveRoots);
            moveNoteBlocks(editor, liveIds, () => editor.insertBlocks(movedCopy as never[], drop.targetId, drop.placement));
            // アプリではこれまでどおり移動後にネイティブ編集バーを出さない。
            if (!nativeCanShowEditBar()) {
              selectDroppedBlocks(liveIds);
              return;
            }
          }
          clearSelection();
          return;
        }

        if (!moved) {
          // 長押しして動かさずに離したときはブロック選択に入り、変換・色・複製・削除・AI 操作へつなげる。
          commitSelection(rootIds, rootIds[0], rootIds[rootIds.length - 1]);
          if (!nativeCanShowEditBar()) focusSelectionSurface();
        }
      };

      activeTouchCancelRef.current?.();
      activeTouchCancelRef.current = cleanup;
      holdTimer = window.setTimeout(activateDrag, TOUCH_DRAG_HOLD_MS);
      window.addEventListener("touchmove", onTouchMove, { passive: false });
      window.addEventListener("touchend", onTouchEnd, { capture: true });
      window.addEventListener("touchcancel", onTouchCancel, { capture: true });
      window.addEventListener("blur", onTouchCancel);
      window.addEventListener("pagehide", onTouchCancel);
      ws?.addEventListener("scroll", onPendingScroll, { passive: true });
      window.addEventListener("scroll", onPendingScroll, { passive: true });
    };

    editorWrapEl.addEventListener("touchstart", onTouchStart, { passive: true });
    return () => {
      editorWrapEl.removeEventListener("touchstart", onTouchStart);
      activeTouchCancelRef.current?.();
      if (restoreEditableTimer !== null) {
        window.clearTimeout(restoreEditableTimer);
        restoreEditableTimer = null;
      }
      if (lockedDom) {
        const dom = lockedDom;
        lockedDom = null;
        if (dom.isConnected && editor.isEditable) {
          dom.setAttribute("contenteditable", "true");
        }
      }
    };
  }, [clearSelection, commitSelection, editable, editor, editorWrapRef, focusSelectionSurface, selectDroppedBlocks, syncDraggingHighlights, workspaceRef]);

  // キーボード操作（フォーカス所有者のみに限定 + Escape / Shift+↑↓ / 删除 / 复制 / 移动 / 缩进 / 转换 / Undo）。
  useEffect(() => {
    const isBlockedElement = (el: Element | null) => {
      if (!el) return false;
      if (el.closest(".note-ai-panel, .note-ai-fab, .notes-header, .notes-math-popover, dialog, [role='dialog'], [role='menu'], [role='listbox'], #bn-suggestion-menu")) return true;
      if (el.closest("input, textarea, select")) return true;
      if (el instanceof HTMLElement && el.isContentEditable && !el.closest(".bn-editor")) return true;
      return false;
    };

    const isSelectionFocusOwned = (target: EventTarget | null): boolean => {
      const workspaceEl = workspaceRef?.current ?? editorWrapRef.current;
      const editorWrapEl = editorWrapRef.current;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      const eventEl = target instanceof Element ? target : null;
      const owner = active && active !== document.body && active !== document.documentElement ? active : eventEl;
      if (!owner || isBlockedElement(owner)) return false;
      if (barRef.current?.contains(owner)) return true;
      if (editorWrapEl?.contains(owner)) return true;
      if (workspaceEl && (owner === workspaceEl || (workspaceEl.contains(owner) && !owner.closest("button, a")))) {
        return true;
      }
      return false;
    };

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || isImeKeyEvent(event)) return;
      if (activeGestureCancelRef.current || activeTouchCancelRef.current) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          cancelDrag();
        }
        return;
      }
      const doc = editor.document as unknown as SelectableBlock[];
      const currentIds = selectedIdsRef.current;

      // ブロック選択が無いとき: エディター内で Esc を押すとキャレットのあるブロックを選択状態にする。
      if (!currentIds.length) {
        const targetEl = event.target instanceof Element ? event.target : null;
        if (
          event.key === "Escape" &&
          !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
          targetEl && !isBlockedElement(targetEl) &&
          editorWrapRef.current?.contains(targetEl) &&
          !document.querySelector("#bn-suggestion-menu, .notes-math-popover")
        ) {
          try {
            const block = editor.getTextCursorPosition().block;
            if (block && !isContainerOnlyBlock(block.type)) {
              event.preventDefault();
              event.stopPropagation();
              commitSelection([block.id], block.id, block.id);
              focusSelectionSurface();
            }
          } catch { /* カーソル位置がない場合 */ }
        }
        return;
      }

      if (!isSelectionFocusOwned(event.target)) return;
      const bar = barRef.current;
      if (bar?.querySelector('[role="menu"]')) return;
      if ((bar || afterDrop) && event.key === "F10" && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        const focusBar = () => barRef.current?.querySelector("button")?.focus({ preventScroll: true });
        if (bar) focusBar();
        else {
          setAfterDrop(false);
          window.requestAnimationFrame(focusBar);
        }
        return;
      }
      // バーのボタンにフォーカスがあるときは、Enter と Tab を「本文に戻る」「インデント」にしない。
      if (bar?.contains(document.activeElement) && (event.key === "Enter" || event.key === "Tab")) return;

      const roots = normalizeBlockSelection(doc, currentIds);
      if (!roots.length) { clearSelection(); return; }
      const mod = event.ctrlKey || event.metaKey;
      const collapsedIds = getCollapsedBlockIds(editorWrapRef.current);

      if (event.key === "Escape" && !mod && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        const lastId = roots[roots.length - 1].id;
        clearSelection();
        try {
          editor.setTextCursorPosition(lastId, "end");
          editor.focus();
        } catch { /* 非文字ブロック */ }
        return;
      }

      if (mod && !event.altKey && editable) {
        const lowerKey = event.key.toLowerCase();
        if (lowerKey === "z" && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          editor.undo();
          return;
        }
        if ((lowerKey === "z" && event.shiftKey) || (lowerKey === "y" && !event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
          editor.redo();
          return;
        }
      }

      if ((event.key === "ArrowUp" || event.key === "ArrowDown") && event.shiftKey && !mod && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === "ArrowUp" ? "up" : "down";
        const anchor = anchorIdRef.current ?? (direction === "up" ? roots[roots.length - 1].id : roots[0].id);
        const currentFocus = focusIdRef.current ?? (direction === "up" ? roots[0].id : roots[roots.length - 1].id);
        const nextFocus = adjacentSelectableBlockId(doc, currentFocus, direction, collapsedIds);
        if (!nextFocus) return;
        const range = expandSelectionRange(doc, anchor, nextFocus, collapsedIds);
        if (range.length) {
          commitSelection(range.map((b) => b.id), anchor, nextFocus);
          editorWrapRef.current?.querySelector<HTMLElement>(`.bn-block-outer[data-id="${nextFocus}"]`)?.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      if ((event.key === "Delete" || event.key === "Backspace") && !mod && !event.altKey && editable) {
        event.preventDefault();
        event.stopPropagation();
        const neighbor = adjacentSelectableBlockId(doc, roots[roots.length - 1].id, "down", collapsedIds)
          ?? adjacentSelectableBlockId(doc, roots[0].id, "up", collapsedIds);
        editor.transact(() => {
          removeBlocksSafely(editor, roots.map((r) => r.id));
        });
        clearSelection();
        if (neighbor && editor.getBlock(neighbor)) {
          try { editor.setTextCursorPosition(neighbor, "start"); editor.focus(); } catch { /* 非文字 */ }
        }
        return;
      }

      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "d" && editable) {
        event.preventDefault();
        event.stopPropagation();
        duplicateBlocks(editor, roots as never[], (newIds) => {
          commitSelection(newIds, newIds[0], newIds[newIds.length - 1]);
          focusSelectionSurface();
        });
        return;
      }

      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        event.stopPropagation();
        const allIds = orderedSelectableBlockIds(doc, collapsedIds);
        const allRoots = normalizeBlockSelection(doc, allIds);
        if (allRoots.length) commitSelection(allRoots.map((b) => b.id), allRoots[0].id, allRoots[allRoots.length - 1].id);
        return;
      }

      if (event.key === "Enter" && !mod && !event.shiftKey && !event.altKey && editable && roots.length === 1) {
        event.preventDefault();
        event.stopPropagation();
        const id = roots[0].id;
        clearSelection();
        try { editor.setTextCursorPosition(id, "end"); editor.focus(); } catch { /* 非文字 */ }
        return;
      }

      // Ctrl/⌘+Shift+↑/↓ で同階層のブロックを上下に移動。
      if (mod && event.shiftKey && !event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown") && editable) {
        const rootIds = roots.map((r) => r.id);
        const run = contiguousSiblingRun(doc, rootIds);
        if (!run) return;
        const movingUp = event.key === "ArrowUp";
        if (movingUp && run.startIndex === 0) return;
        if (!movingUp && run.endIndex === run.siblings.length - 1) return;
        event.preventDefault();
        event.stopPropagation();
        const target = movingUp ? run.siblings[run.startIndex - 1] : run.siblings[run.endIndex + 1];
        const moved = structuredClone(roots);
        moveNoteBlocks(editor, rootIds, () => editor.insertBlocks(moved as never[], target.id, movingUp ? "before" : "after"));
        commitSelection(rootIds, rootIds[0], rootIds[rootIds.length - 1]);
        focusSelectionSurface();
        return;
      }

      // Tab / Shift+Tab でインデント（入れ子）・アンインデント。
      if (event.key === "Tab" && !mod && !event.altKey && editable) {
        const rootIds = roots.map((r) => r.id);
        const run = contiguousSiblingRun(doc, rootIds);
        if (!run) return;
        if (!event.shiftKey) {
          if (run.startIndex === 0) return;
          const prev = run.siblings[run.startIndex - 1];
          if (isContainerOnlyBlock(prev.type) || prev.type === "table") return;
          if (!canIndentBlocks(doc, prev.id, roots)) return;
          event.preventDefault();
          event.stopPropagation();
          const moved = structuredClone(roots);
          moveNoteBlocks(editor, rootIds, () => {
            if (prev.children.length) {
              editor.insertBlocks(moved as never[], prev.children[prev.children.length - 1].id, "after");
            } else {
              editor.updateBlock(prev.id, { children: moved } as never);
            }
          });
          commitSelection(rootIds, rootIds[0], rootIds[rootIds.length - 1]);
          focusSelectionSurface();
        } else {
          if (!run.parent || isContainerOnlyBlock(run.parent.type)) return;
          event.preventDefault();
          event.stopPropagation();
          const moved = structuredClone(roots);
          moveNoteBlocks(editor, rootIds, () => editor.insertBlocks(moved as never[], run.parent!.id, "after"));
          commitSelection(rootIds, rootIds[0], rootIds[rootIds.length - 1]);
          focusSelectionSurface();
        }
        return;
      }

      // Ctrl+Shift+0–8 / ⌘+⌥+0–8 で選択中のブロックを一括変換。
      if (((event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) || (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey)) && editable) {
        const digit = event.code.replace(/^Digit/, "");
        const target = NOTE_TEXT_BLOCKS.find((item) => item.digit === digit);
        if (target) {
          event.preventDefault();
          event.stopPropagation();
          convertBlocks(editor, target, roots as never[], true);
        }
      }
    };

    const onCopyOrCut = (event: ClipboardEvent) => {
      if (!selectedIdsRef.current.length || !isSelectionFocusOwned(event.target)) return;
      const doc = editor.document as unknown as SelectableBlock[];
      const roots = normalizeBlockSelection(doc, selectedIdsRef.current);
      if (!roots.length) return;
      const markdown = blocksToMarkdown(roots as unknown as NoteBlock[]);
      if (event.clipboardData) {
        event.preventDefault();
        event.clipboardData.setData("text/plain", markdown);
        event.clipboardData.setData(NOTEFABLE_BLOCKS_MIME, JSON.stringify(copyNoteBlocks(roots)));
      }
      if (event.type === "cut" && editable) {
        editor.transact(() => removeBlocksSafely(editor, roots.map((r) => r.id)));
        clearSelection();
      }
    };

    const onPaste = (event: ClipboardEvent) => {
      if (!editable || !selectedIdsRef.current.length || !isSelectionFocusOwned(event.target)) return;
      const parsed = parseClipboardBlocks(event.clipboardData?.getData(NOTEFABLE_BLOCKS_MIME) ?? "");
      if (!parsed) return;
      const doc = editor.document as unknown as SelectableBlock[];
      const roots = normalizeBlockSelection(doc, selectedIdsRef.current);
      if (!roots.length) return;
      event.preventDefault();
      const copies = copyNoteBlocks(parsed);
      editor.transact(() => {
        editor.insertBlocks(copies as never[], roots[roots.length - 1].id, "after");
        removeBlocksSafely(editor, roots.map((r) => r.id));
      });
      const newIds = copies.map((copy) => copy.id);
      commitSelection(newIds, newIds[0], newIds[newIds.length - 1]);
      focusSelectionSurface();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("copy", onCopyOrCut);
    window.addEventListener("cut", onCopyOrCut);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("copy", onCopyOrCut);
      window.removeEventListener("cut", onCopyOrCut);
      window.removeEventListener("paste", onPaste);
    };
  }, [afterDrop, cancelDrag, clearSelection, commitSelection, editable, editor, editorWrapRef, focusSelectionSurface, workspaceRef]);

  const selectedIdSet = useMemo(() => new Set(safeSelectedIds), [safeSelectedIds]);
  const overlayProps: OverlayData = {
    editor,
    editable,
    selectedIds: safeSelectedIds,
    afterDrop,
    docVersion: typeof docVersion === "number" ? docVersion : 0,
    marquee,
    moveDrag,
    touchDrag,
    workspaceRef,
    editorWrapRef,
    barRef,
    onCancelDrag: cancelDrag,
    onAskAi,
    onSelectIds: (ids, anchor) => commitSelection(ids, anchor),
    onClearSelection: clearSelection,
  };

  return {
    selectedIds: safeSelectedIds,
    selectedIdSet,
    isDraggingBlocks: Boolean(moveDrag?.active || touchDrag?.active),
    didMarqueeDragRef,
    clearSelection,
    selectBlocks: commitSelection,
    startSelectedBlocksDrag,
    overlayProps,
  };
}

function TouchDragPreviewCard({
  touchDrag,
}: {
  touchDrag: TouchDragState;
}) {
  const { t } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    if (touchDrag.previewNode) {
      host.replaceChildren(touchDrag.previewNode);
    } else {
      host.replaceChildren();
    }
  }, [touchDrag.previewNode]);

  const vw = typeof window !== "undefined" ? window.innerWidth : touchDrag.width + 40;
  const cardWidth = Math.min(Math.max(120, vw - 16), touchDrag.width + 20);
  const maxLeft = Math.max(8, vw - cardWidth - 8);
  const cardLeft = Math.min(maxLeft, Math.max(8, touchDrag.left - 10));

  return (
    <div
      className={`notes-touch-drag-card notes-workspace ${touchDrag.typoClasses} ${touchDrag.moving ? "is-moving" : ""}`}
      aria-hidden="true"
      inert
      style={{
        left: cardLeft,
        top: touchDrag.top - 4,
        width: cardWidth,
      }}
    >
      <div className="notes-block-editor notes-touch-drag-card-inner">
        <div className="bn-container bn-ariakit bn-root" data-color-scheme={touchDrag.colorScheme}>
          {/* BlockNote は文書の変更時にすべての .bn-editor 内の .bn-block-group を測る。 */}
          <div className="bn-editor"><div ref={bodyRef} className="bn-block-group" /></div>
        </div>
      </div>
      {touchDrag.count > 1 && (
        <span className="notes-touch-drag-card-badge">
          {t("{count} blocks", { count: touchDrag.count })}
        </span>
      )}
    </div>
  );
}

export function NoteBlockSelectionOverlay({
  editor,
  editable,
  selectedIds,
  afterDrop,
  docVersion,
  marquee,
  moveDrag,
  touchDrag,
  workspaceRef,
  editorWrapRef,
  barRef,
  onCancelDrag,
  onAskAi,
  onSelectIds,
  onClearSelection,
  nativeBar = false,
}: OverlayData & { nativeBar?: boolean }) {
  const { t, dir } = useI18n();
  const [openMenu, setOpenMenu] = useState<"turn" | "color" | null>(null);
  const [barPos, setBarPos] = useState<{ left: number; top: number } | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const roots = useMemo(
    () => {
      void docVersion;
      return normalizeBlockSelection(editor.document as unknown as SelectableBlock[], selectedIds);
    },
    [editor, selectedIds, docVersion],
  );

  // ネイティブアプリの編集バーがブロックの操作を受け持つときは、web のバーを出さない。
  const hasSelection = roots.length > 0 && !nativeBar;
  const dragging = Boolean(marquee || moveDrag?.active || touchDrag?.active);
  const showBar = hasSelection && !dragging && !afterDrop;
  const hasConvertible = roots.some(canConvertBlock);
  const hasTextColor = roots.some((block) => "textColor" in (editor.schema.blockSchema[block.type]?.propSchema ?? {}));
  const hasBgColor = roots.some((block) => "backgroundColor" in (editor.schema.blockSchema[block.type]?.propSchema ?? {}));
  const activeMenu = showBar && barPos && editable && (openMenu === "turn" ? hasConvertible : hasTextColor || hasBgColor)
    ? openMenu : null;
  // 消えたメニューを次の選択やスクロールで復活させない。
  if (openMenu && !activeMenu) setOpenMenu(null);

  const closeMenu = useCallback(() => {
    if (popoverRef.current?.contains(document.activeElement)) {
      barRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus({ preventScroll: true });
    }
    setOpenMenu(null);
  }, [barRef]);

  // 選択とその子メニューを開いた順に登録。Esc での選択解除は本文へのフォーカス復帰を伴うので既存のキー処理に任せる。
  useBackToClose(hasSelection, () => {
    if (dragging) {
      onCancelDrag();
      return false;
    }
    if (barRef.current?.contains(document.activeElement)) {
      (workspaceRef?.current ?? editorWrapRef.current)?.focus({ preventScroll: true });
    }
    onClearSelection();
  }, false);
  useBackToClose(Boolean(activeMenu), closeMenu);

  useLayoutEffect(() => {
    if (activeMenu) popoverRef.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [activeMenu]);

  useEffect(() => {
    if (!activeMenu) return;
    const onDown = (event: globalThis.PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (barRef.current?.contains(target) && target?.closest(".notes-block-bar-group")) return;
      closeMenu();
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [activeMenu, barRef, closeMenu]);

  function onBarKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (isImeKeyEvent(event.nativeEvent) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const menu = popoverRef.current;
    const current = document.activeElement;
    if (!menu && event.key === "ArrowDown" && current instanceof HTMLButtonElement && current.hasAttribute("aria-haspopup")) {
      event.preventDefault();
      current.click();
      return;
    }
    const items = Array.from((menu ?? event.currentTarget).querySelectorAll("button"));
    const index = items.findIndex((item) => item === current);
    if (index < 0) return;
    let next: number;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (menu && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const step = activeMenu === "color" ? 5 : 1;
      next = index + (event.key === "ArrowDown" ? step : -step);
    } else if (activeMenu !== "turn" && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
      next = index + ((event.key === "ArrowRight") === (dir === "ltr") ? 1 : -1);
    } else return;
    event.preventDefault();
    items[(next + items.length) % items.length].focus();
  }

  const repositionBar = useCallback(() => {
    const wrap = editorWrapRef.current;
    if (!wrap || !roots.length || !showBar) {
      setBarPos((prev) => (prev === null ? prev : null));
      return;
    }
    const rects = roots
      .map((root) => wrap.querySelector<HTMLElement>(`.bn-block-outer[data-id="${root.id}"]`)?.getBoundingClientRect())
      .filter((rect): rect is DOMRect => Boolean(rect && rect.width > 0 && rect.height > 0));
    if (!rects.length) {
      setBarPos((prev) => (prev === null ? prev : null));
      return;
    }
    const unionTop = Math.min(...rects.map((r) => r.top));
    const unionBottom = Math.max(...rects.map((r) => r.bottom));
    const unionLeft = Math.min(...rects.map((r) => r.left));

    const wsEl = workspaceRef?.current;
    const wsRect = wsEl?.getBoundingClientRect() ?? {
      left: 0,
      top: 0,
      right: document.documentElement.clientWidth,
      bottom: document.documentElement.clientHeight,
    };
    if (unionBottom < wsRect.top + 8 || unionTop > wsRect.bottom - 8) {
      setBarPos((prev) => (prev === null ? prev : null));
      return;
    }
    const barWidth = barRef.current?.offsetWidth || 320;
    const barHeight = barRef.current?.offsetHeight || 40;
    const vw = document.documentElement.clientWidth;
    const minTop = Math.max(10, wsRect.top + 8);
    let top = unionTop - barHeight - 8;
    if (top < minTop) {
      const below = unionBottom + 8;
      top = below + barHeight <= wsRect.bottom - 8 ? below : minTop;
    }
    const left = Math.min(Math.max(unionLeft, 12), Math.max(12, vw - barWidth - 12));
    setBarPos((prev) => (prev && prev.left === left && prev.top === top ? prev : { left, top }));
  }, [barRef, editorWrapRef, roots, showBar, workspaceRef]);

  const clampPopover = useCallback(() => {
    const pop = popoverRef.current;
    const bar = barRef.current;
    if (!pop || !bar) return;
    // 画面下端ではバーの上に開き、横向きでもメニューの中だけをスクロールできるようにする。
    const anchor = bar.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const above = anchor.top - top - 18;
    const below = top + (viewport?.height ?? window.innerHeight) - anchor.bottom - 18;
    const flip = below < Math.min(300, pop.scrollHeight + 2) && above > below;
    pop.style.maxHeight = `${Math.min(300, Math.max(0, flip ? above : below))}px`;
    pop.style.top = flip ? "auto" : "";
    pop.style.bottom = flip ? "calc(100% + 6px)" : "";
    pop.style.transform = "";
    const rect = pop.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    let shift = 0;
    if (rect.right > vw - 12) shift = vw - 12 - rect.right;
    if (rect.left + shift < 12) shift = 12 - rect.left;
    if (shift !== 0) pop.style.transform = `translateX(${Math.round(shift)}px)`;
  }, [barRef]);

  useLayoutEffect(() => {
    repositionBar();
  }, [repositionBar, activeMenu, selectedIds]);

  useLayoutEffect(() => {
    if (!activeMenu) return;
    clampPopover();
  }, [activeMenu, barPos, clampPopover]);

  useEffect(() => {
    if (!showBar) return;
    const wsEl = workspaceRef?.current;
    const onScrollOrResize = () => {
      repositionBar();
      clampPopover();
    };
    wsEl?.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize);
    window.visualViewport?.addEventListener("resize", onScrollOrResize);
    return () => {
      wsEl?.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
      window.visualViewport?.removeEventListener("resize", onScrollOrResize);
    };
  }, [clampPopover, repositionBar, showBar, workspaceRef]);

  if (typeof document === "undefined") return null;

  const firstProps = (roots[0]?.props ?? {}) as Record<string, unknown>;
  const countLabel = roots.length === 1 ? t("1 block") : t("{count} blocks", { count: roots.length });

  return createPortal(
    <>
      {marquee && (
        <div
          className="notes-marquee-box"
          aria-hidden="true"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.right - marquee.left,
            height: marquee.bottom - marquee.top,
          }}
        />
      )}

      {showBar && (
        <div
          ref={barRef}
          className="notes-block-bar flex-nowrap!"
          data-single={roots.length === 1 ? "true" : undefined}
          role="toolbar"
          aria-label={t("Block selection actions")}
          aria-keyshortcuts="Alt+F10"
          style={barPos ? { left: barPos.left, top: barPos.top } : { visibility: "hidden" }}
          onMouseDown={(event) => { if (activeMenu) event.preventDefault(); }}
          onKeyDown={onBarKeyDown}
          onBlur={(event) => {
            if (event.relatedTarget instanceof Element && popoverRef.current?.contains(event.target) && !popoverRef.current.contains(event.relatedTarget)) setOpenMenu(null);
          }}
        >
          {onAskAi && (
            <button
              type="button"
              className="notes-block-bar-ai min-w-9 justify-center pointer-coarse:min-h-9"
              onClick={() => {
                const payload = buildNoteBlockSelection(editor.document as unknown as SelectableBlock[], roots.map((b) => b.id));
                if (payload) onAskAi(payload);
              }}
            >
              <AppIcon size={15} />
              <span className="truncate max-[350px]:sr-only">{t("Ask NoteFable")}</span>
            </button>
          )}
          <span className="notes-block-bar-count">{countLabel}</span>
          {editable ? (
            <>
              {hasConvertible && (
                <div className="notes-block-bar-group min-w-0">
                  <button
                    type="button"
                    className={`notes-block-bar-btn pointer-coarse:min-h-9 ${activeMenu === "turn" ? "is-active" : ""}`}
                    aria-expanded={activeMenu === "turn"}
                    aria-haspopup="menu"
                    onClick={() => activeMenu === "turn" ? closeMenu() : setOpenMenu("turn")}
                  >
                    <Text size={14} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{t("Turn into")}</span>
                    <ChevronDown size={13} className="shrink-0" aria-hidden="true" />
                  </button>
                  {activeMenu === "turn" && (
                    <div ref={popoverRef} className="notes-block-bar-popover overscroll-contain" role="menu" aria-label={t("Turn into")}>
                      {NOTE_TEXT_BLOCKS.map((target) => {
                        const checked = Boolean(roots[0]) && blockMatchesTarget(roots[0], target);
                        return (
                          <button
                            key={target.key}
                            type="button"
                            role="menuitemradio"
                            aria-checked={checked}
                            tabIndex={-1}
                            className="notes-block-bar-menu-item pointer-coarse:min-h-10!"
                            onClick={() => {
                              convertBlocks(editor, target, roots as never[], true);
                              closeMenu();
                            }}
                          >
                            <span className="flex-1 truncate">{t(target.title)}</span>
                            {checked && <Check size={14} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {(hasTextColor || hasBgColor) && (
                <div className="notes-block-bar-group">
                  <button
                    type="button"
                    className={`notes-block-bar-btn justify-center pointer-coarse:min-h-9 pointer-coarse:min-w-9! ${activeMenu === "color" ? "is-active" : ""}`}
                    aria-expanded={activeMenu === "color"}
                    aria-haspopup="menu"
                    aria-label={t("Color")}
                    title={t("Color")}
                    onClick={() => activeMenu === "color" ? closeMenu() : setOpenMenu("color")}
                  >
                    <Palette size={14} aria-hidden="true" />
                  </button>
                  {activeMenu === "color" && (
                    <div ref={popoverRef} className="notes-block-bar-popover is-colors overscroll-contain" role="menu" aria-label={t("Color")}>
                      {hasTextColor && (
                        <>
                          <div className="notes-block-bar-label">{t("Text color")}</div>
                          <div className="notes-block-bar-swatches" role="group" aria-label={t("Text color")}>
                            {BLOCK_COLORS.map((color) => {
                              const swatchColor = color.key === "default" ? undefined : COLORS_DEFAULT[color.key].text;
                              const active = firstProps.textColor === color.key;
                              return (
                                <button
                                  key={`text:${color.key}`}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  tabIndex={-1}
                                  className={`notes-block-bar-swatch pointer-coarse:min-h-9 ${active ? "is-selected" : ""}`}
                                  style={swatchColor ? { color: swatchColor } : undefined}
                                  title={t(color.title)}
                                  aria-label={t(color.title)}
                                  onClick={() => {
                                    paintBlocksColor(editor, roots, "textColor", color.key);
                                    closeMenu();
                                  }}
                                >
                                  A
                                </button>
                              );
                            })}
                          </div>
                        </>
                      )}
                      {hasBgColor && (
                        <>
                          <div className="notes-block-bar-label">{t("Background color")}</div>
                          <div className="notes-block-bar-swatches" role="group" aria-label={t("Background color")}>
                            {BLOCK_COLORS.map((color) => {
                              const swatchBg = color.key === "default" ? undefined : COLORS_DEFAULT[color.key].background;
                              const active = firstProps.backgroundColor === color.key;
                              return (
                                <button
                                  key={`bg:${color.key}`}
                                  type="button"
                                  role="menuitemradio"
                                  aria-checked={active}
                                  tabIndex={-1}
                                  className={`notes-block-bar-swatch is-bg pointer-coarse:min-h-9 ${active ? "is-selected" : ""}`}
                                  style={swatchBg ? { background: swatchBg } : undefined}
                                  title={t(color.title)}
                                  aria-label={t("{color} background", { color: t(color.title) })}
                                  onClick={() => {
                                    paintBlocksColor(editor, roots, "backgroundColor", color.key);
                                    closeMenu();
                                  }}
                                >
                                  A
                                </button>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              <span className="notes-block-bar-sep" aria-hidden="true" />
              <button
                type="button"
                className="notes-block-bar-btn justify-center pointer-coarse:min-h-9 pointer-coarse:min-w-9!"
                aria-label={t("Duplicate")}
                title={t("Duplicate")}
                onClick={() => duplicateBlocks(editor, roots as never[], (newIds) => onSelectIds(newIds, newIds[0]))}
              >
                <Copy size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="notes-block-bar-btn is-danger justify-center pointer-coarse:min-h-9 pointer-coarse:min-w-9!"
                aria-label={t("Delete")}
                title={t("Delete")}
                onClick={() => {
                  editor.transact(() => removeBlocksSafely(editor, roots.map((r) => r.id)));
                  onClearSelection();
                }}
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="notes-block-bar-btn justify-center pointer-coarse:min-h-9 pointer-coarse:min-w-9!"
              aria-label={t("Copy")}
              title={t("Copy")}
              onClick={() => {
                const md = blocksToMarkdown(roots as unknown as NoteBlock[]);
                void navigator.clipboard?.writeText(md);
              }}
            >
              <Copy size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {moveDrag?.active && moveDrag.drop && (
        moveDrag.drop.kind === "vertical" ? (
          <div
            className="notes-drop-indicator is-horizontal"
            aria-hidden="true"
            style={{
              left: moveDrag.drop.line.left,
              top: moveDrag.drop.line.top,
              width: moveDrag.drop.line.width,
            }}
          />
        ) : (
          <div
            className="notes-drop-indicator is-vertical"
            aria-hidden="true"
            style={{
              left: moveDrag.drop.target.rect.left - 1,
              top: moveDrag.drop.target.rect.top,
              height: moveDrag.drop.target.rect.height,
            }}
          />
        )
      )}

      {moveDrag?.active && (
        <div
          className="notes-block-drag-ghost"
          aria-hidden="true"
          style={{
            // 右端・下端でもラベルと個数を見せ、落とし先の線を隠さない。
            ...(window.innerWidth - moveDrag.pointerX < 282
              ? { right: Math.max(8, window.innerWidth - moveDrag.pointerX + 14) }
              : { left: moveDrag.pointerX + 14 }),
            ...(window.innerHeight - moveDrag.pointerY < 60
              ? { bottom: Math.max(8, window.innerHeight - moveDrag.pointerY + 12) }
              : { top: moveDrag.pointerY + 12 }),
          }}
        >
          <GripVertical size={14} />
          <span className="notes-block-drag-ghost-label">{moveDrag.label}</span>
          <span className="notes-block-drag-ghost-count">
            {moveDrag.count === 1 ? t("1 block") : t("{count} blocks", { count: moveDrag.count })}
          </span>
        </div>
      )}
      {touchDrag?.active && touchDrag.drop && (
        <div
          className="notes-drop-indicator is-horizontal is-touch"
          aria-hidden="true"
          style={{
            left: touchDrag.drop.line.left,
            top: touchDrag.drop.line.top,
            width: touchDrag.drop.line.width,
          }}
        />
      )}

      {touchDrag?.active && (
        <TouchDragPreviewCard touchDrag={touchDrag} />
      )}
    </>,
    document.body,
  );
}
