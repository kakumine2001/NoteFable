"use client";

import { Check, FilePlus, FileText, ImagePlus, Paperclip, Plus, Presentation } from "lucide-react";
import { type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { ATTACHMENT_ACCEPT } from "@/lib/client-files";
import { AI_CREATION_INTENT_HANDLERS, preloadAiCreationDialogs, preloadComposerPageDialogs } from "@/lib/lazy-dialogs";
import { useT } from "@/components/i18n-provider";

// スマホで「＋」を押したときに画面下から出るシート。ファイルを足すか、自分のノートを添付するか、画像を作るモードに切り替えるか、会話をノート・スライドにまとめるかを選ぶ。
// 画像作成の行は、選んでいるチャットモデルに関係なく常に出す（画像生成は OpenAI の画像 API を直接呼ぶ）。
export function AttachSheet({
  open,
  onClose,
  onFilesChange,
  imageMode,
  onToggleImageMode,
  onAttachPages,
  onCreatePage,
  createPageDisabled = false,
  onGenerateSlides,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  onFilesChange: (event: ChangeEvent<HTMLInputElement>) => void;
  imageMode: boolean;
  onToggleImageMode: () => void;
  // ノートを選ぶダイアログを開く。シートは先に閉じる。
  onAttachPages?: () => void;
  // 会話全体をノートにまとめるダイアログを開く。メッセージがある会話のときだけ渡す。
  onCreatePage?: () => void;
  createPageDisabled?: boolean;
  // この会話から AI がスライドを作る窓を開く。onCreatePage と同じ条件で渡し、送信中などは createPageDisabled で押せなくする。
  onGenerateSlides?: () => void;
  // シートを開いた「＋」。ファイル選択・ダイアログを開く行を選んだら、シートが消える前にここへフォーカスを戻す。
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  useBackToClose(open, onClose);
  const { attach, bind } = useSwipeDismiss<HTMLDivElement>({ axis: "y", direction: 1, onDismiss: onClose, focusOnAttach: true });
  useEffect(() => {
    if (open && onGenerateSlides) void preloadAiCreationDialogs();
  }, [open, onGenerateSlides]);
  const opensPageDialogs = Boolean(onAttachPages || onCreatePage);
  useEffect(() => {
    if (open && opensPageDialogs) void preloadComposerPageDialogs();
  }, [open, opensPageDialogs]);

  if (!open) return null;

  // 選んだ行はこのあとシートごと消える。先に「＋」へフォーカスを戻しておかないと、開いたダイアログ（と遅延読み込みの仮表示）が
  // document.body を戻り先として覚え、閉じたときにフォーカスが迷子になる（WAI-ARIA のメニューボタンと同じ順）。
  function returnFocus() {
    returnFocusRef?.current?.focus({ preventScroll: true });
  }

  return createPortal(
    <div className="model-sheet-root">
      <button type="button" className="model-sheet-backdrop" aria-label={t("Close")} onClick={onClose} />
      <div className="model-sheet" role="dialog" aria-modal="true" aria-label={t("Add")} tabIndex={-1}
        ref={attach}>
        <div className="sheet-grip" {...bind}><div className="model-sheet-grab" aria-hidden="true" /></div>

        <label className="attach-row">
          <Paperclip size={22} />
          <span>
            <strong>{t("Add files or photos")}</strong>
          </span>
          <input
            type="file"
            multiple
            accept={ATTACHMENT_ACCEPT}
            aria-label={t("Add files or photos")}
            className="sr-only"
            onChange={(event) => {
              onFilesChange(event);
              returnFocus();
              onClose();
            }}
          />
        </label>

        {onAttachPages && <button
          type="button"
          className="attach-row"
          aria-haspopup="dialog"
          onClick={() => {
            returnFocus();
            onClose();
            onAttachPages();
          }}
        >
          <FileText size={22} />
          <span>
            <strong>{t("Attach pages")}</strong>
            <small>{t("Let the AI read your pages")}</small>
          </span>
        </button>}

        <button
          type="button"
          className="attach-row"
          aria-pressed={imageMode}
          onClick={() => {
            onToggleImageMode();
            onClose();
          }}
        >
          <ImagePlus size={22} />
          <span>
            <strong>{t("Create an image")}</strong>
            <small>{imageMode ? t("On — your next message creates an image") : t("Describe it and it is drawn for you")}</small>
          </span>
          {imageMode && <Check size={20} />}
        </button>

        {onCreatePage && (
          <button
            type="button"
            className="attach-row"
            aria-haspopup="dialog"
            disabled={createPageDisabled}
            onClick={() => {
              returnFocus();
              onClose();
              onCreatePage();
            }}
          >
            <FilePlus size={22} />
            <span>
              <strong>{t("Create page")}</strong>
              <small>{t("Create a page from this chat")}</small>
            </span>
          </button>
        )}

        {onGenerateSlides && (
          <button
            type="button"
            className="attach-row"
            aria-haspopup="dialog"
            disabled={createPageDisabled}
            {...AI_CREATION_INTENT_HANDLERS}
            onClick={() => {
              returnFocus();
              onClose();
              onGenerateSlides();
            }}
          >
            <Presentation size={22} />
            <span>
              <strong>{t("Generate slides")}</strong>
              <small>{t("Make a slide deck from this chat")}</small>
            </span>
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

export type RectBox = { top: number; bottom: number; left: number; right: number };

export type AttachMenuPlacement = {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
  transformOrigin: string;
};

// パネル内の見える範囲に「＋」メニューを収める位置と最大高さを計算する。
// 上に収まれば「＋」の上、下に収まれば下、どちらも入りきらないときは広い側でスクロールさせ、
// どちらも狭すぎる極小画面ではパネルの見える高さ全体を使ってスクロールさせる。
export function computeAttachMenuPlacement({
  triggerRect,
  panelRect,
  viewport,
  windowHeight,
  naturalHeight,
  preferredWidth,
  isRtl,
  pad = 8,
  gap = 8,
}: {
  triggerRect: RectBox;
  panelRect: RectBox;
  viewport: RectBox;
  windowHeight: number;
  naturalHeight: number;
  preferredWidth: number;
  isRtl: boolean;
  pad?: number;
  gap?: number;
}): AttachMenuPlacement | null {
  const boundsTop = Math.max(panelRect.top, viewport.top) + pad;
  const boundsBottom = Math.min(panelRect.bottom, viewport.bottom) - pad;
  const boundsLeft = Math.max(panelRect.left, viewport.left) + pad;
  const boundsRight = Math.min(panelRect.right, viewport.right) - pad;
  const availW = boundsRight - boundsLeft;
  const availH = boundsBottom - boundsTop;
  if (availW <= 0 || availH <= 0) return null;

  const width = Math.min(preferredWidth, availW);
  const rawLeft = isRtl ? triggerRect.right - width : triggerRect.left;
  const left = Math.max(boundsLeft, Math.min(rawLeft, boundsRight - width));

  const aboveBottom = Math.min(triggerRect.top - gap, boundsBottom);
  const spaceAbove = Math.max(0, aboveBottom - boundsTop);
  const belowTop = Math.max(triggerRect.bottom + gap, boundsTop);
  const spaceBelow = Math.max(0, boundsBottom - belowTop);
  const minComfort = Math.min(180, availH * 0.55);

  if (naturalHeight > 0 && naturalHeight <= spaceAbove) {
    return {
      left,
      width,
      bottom: windowHeight - aboveBottom,
      maxHeight: spaceAbove,
      transformOrigin: isRtl ? "bottom right" : "bottom left",
    };
  }
  if (naturalHeight > 0 && naturalHeight <= spaceBelow) {
    return {
      left,
      width,
      top: belowTop,
      maxHeight: spaceBelow,
      transformOrigin: isRtl ? "top right" : "top left",
    };
  }
  if (spaceAbove >= spaceBelow && spaceAbove >= minComfort) {
    return {
      left,
      width,
      bottom: windowHeight - aboveBottom,
      maxHeight: spaceAbove,
      transformOrigin: isRtl ? "bottom right" : "bottom left",
    };
  }
  if (spaceBelow > spaceAbove && spaceBelow >= minComfort) {
    return {
      left,
      width,
      top: belowTop,
      maxHeight: spaceBelow,
      transformOrigin: isRtl ? "top right" : "top left",
    };
  }
  return {
    left,
    width,
    top: boundsTop,
    maxHeight: availH,
    transformOrigin: isRtl ? "center right" : "center left",
  };
}

// 「＋」を押したときに、その上へ開く小さなメニュー。ファイルを足すか、画像を作るモードに切り替えるかを選ぶ。
// チャットではノートの添付は入力欄の下の段にボタンとして出ているので、ここには入れない。
// ノートの AI パネルは幅が狭いので、ノートの添付をこのメニューに入れ（onAttachPages）、画像作成の行は出さない（onToggleImageMode なし）。
export function AttachMenu({
  disabled,
  showFileLabel = false,
  onFilesChange,
  imageMode = false,
  onToggleImageMode,
  onGenerateImage,
  onAttachPages,
  onCreatePage,
  createPageDisabled = false,
  onGenerateSlides,
  className = "relative col-start-1 row-start-2",
  backToClose = false,
  constrainToPanel = false,
}: {
  disabled: boolean;
  showFileLabel?: boolean;
  onFilesChange: (event: ChangeEvent<HTMLInputElement>) => void;
  imageMode?: boolean;
  onToggleImageMode?: () => void;
  // ワークスペースの AI パネルから、開いているページへ挿入する画像を生成するダイアログを開く。
  onGenerateImage?: () => void;
  onAttachPages?: () => void;
  onCreatePage?: () => void;
  createPageDisabled?: boolean;
  onGenerateSlides?: () => void;
  className?: string;
  // スマホのシートの中で使うとき：端末の「戻る」と Esc で、下のシートより先にこのメニューだけを閉じる。
  backToClose?: boolean;
  // スマホのページ助手シートの中で使うとき：パネルの見える範囲内にメニューを収め、入りきらないときはメニュー自身をスクロールさせる。
  constrainToPanel?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // アップロード中は「＋」が押せないので、開いていたメニューも出さない。
  const shown = open && !disabled;
  // 隠している間に開いたままの状態を残すと、アップロードが終わったときに勝手に開き直してしまう。
  if (open && disabled) setOpen(false);
  useBackToClose(shown && backToClose, () => {
    const focusInMenu = Boolean(menuRef.current?.contains(document.activeElement));
    setOpen(false);
    if (focusInMenu) triggerRef.current?.focus({ preventScroll: true });
  });
  // ノートを選ぶ・会話をノートにまとめる小窓は、このメニューから開く。
  const opensPageDialogs = Boolean(onAttachPages || onCreatePage);
  useEffect(() => {
    if (shown && opensPageDialogs) void preloadComposerPageDialogs();
  }, [shown, opensPageDialogs]);

  function scrollRowIntoMenu(row: HTMLElement) {
    const menu = menuRef.current;
    if (!constrainToPanel || !menu) return;
    const pad = parseFloat(getComputedStyle(menu).paddingTop) || 0;
    const top = row.offsetTop - pad;
    const bottom = row.offsetTop + row.offsetHeight + pad;
    if (top < menu.scrollTop) menu.scrollTop = Math.max(0, top);
    else if (bottom > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = bottom - menu.clientHeight;
    }
  }

  useEffect(() => {
    if (!shown) return;
    if (onGenerateSlides) void preloadAiCreationDialogs();

    let cleanupPlacement: (() => void) | undefined;
    if (constrainToPanel) {
      const panel = rootRef.current?.closest<HTMLElement>(".note-ai-panel");
      const updatePlacement = () => {
        const menu = menuRef.current;
        const trigger = triggerRef.current;
        if (!menu || !trigger || !panel) return;
        const panelRect = panel.getBoundingClientRect();
        const triggerRect = trigger.getBoundingClientRect();
        const vv = window.visualViewport;
        const vpTop = vv?.offsetTop ?? 0;
        const vpLeft = vv?.offsetLeft ?? 0;
        const viewport: RectBox = {
          top: vpTop,
          bottom: vpTop + (vv?.height ?? window.innerHeight),
          left: vpLeft,
          right: vpLeft + (vv?.width ?? window.innerWidth),
        };
        const rootFont = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
        const preferredWidth = 17 * rootFont;
        const availW = Math.min(panelRect.right, viewport.right) - Math.max(panelRect.left, viewport.left) - 16;
        if (availW <= 0) return;
        const nextWidth = Math.min(preferredWidth, availW);
        menu.style.width = `${nextWidth}px`;
        const placement = computeAttachMenuPlacement({
          triggerRect,
          panelRect,
          viewport,
          windowHeight: window.innerHeight,
          naturalHeight: menu.scrollHeight,
          preferredWidth,
          isRtl: getComputedStyle(menu).direction === "rtl",
        });
        if (!placement) return;
        menu.style.left = `${placement.left}px`;
        menu.style.width = `${placement.width}px`;
        menu.style.maxHeight = `${placement.maxHeight}px`;
        menu.style.top = placement.top !== undefined ? `${placement.top}px` : "auto";
        menu.style.bottom = placement.bottom !== undefined ? `${placement.bottom}px` : "auto";
        menu.style.transformOrigin = placement.transformOrigin;
      };
      updatePlacement();
      panel?.addEventListener("scroll", updatePlacement, { passive: true });
      panel?.addEventListener("animationend", updatePlacement);
      window.addEventListener("resize", updatePlacement);
      window.addEventListener("scroll", updatePlacement, { passive: true });
      window.visualViewport?.addEventListener("resize", updatePlacement);
      window.visualViewport?.addEventListener("scroll", updatePlacement);
      const observer = panel && typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePlacement) : null;
      if (panel && observer) observer.observe(panel);
      cleanupPlacement = () => {
        panel?.removeEventListener("scroll", updatePlacement);
        panel?.removeEventListener("animationend", updatePlacement);
        window.removeEventListener("resize", updatePlacement);
        window.removeEventListener("scroll", updatePlacement);
        window.visualViewport?.removeEventListener("resize", updatePlacement);
        window.visualViewport?.removeEventListener("scroll", updatePlacement);
        observer?.disconnect();
      };
    }

    function closeOnOutsideClick(event: MouseEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    }

    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    // キーボードで開いた人がそのまま矢印キーで選べるよう、最初の行へフォーカスを移す。
    // スクロール可能なシート内では、パネルのスクロール位置を勝手に動かさないよう preventScroll を使う。
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });

    return () => {
      cleanupPlacement?.();
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [shown, onGenerateSlides, constrainToPanel]);

  // ファイル選択・ダイアログを開く行：行が消える前に「＋」へフォーカスを戻してから開く（WAI-ARIA のメニューボタンの順）。
  // 先に戻さないと、開いたダイアログ（と遅延読み込みの仮表示）が document.body を戻り先として覚え、閉じたときにフォーカスが迷子になる。
  function choose(action: () => void) {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    action();
  }

  function moveFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === "ArrowDown") next = (index + 1) % rows.length;
    else if (event.key === "ArrowUp") next = (index - 1 + rows.length) % rows.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = rows.length - 1;
    else if (event.key === "Tab") {
      // 行が消える前に「＋」へフォーカスを戻し、Tab はそこから次へ進ませる。
      triggerRef.current?.focus({ preventScroll: true });
      setOpen(false);
      return;
    } else return;
    event.preventDefault();
    const target = rows[next];
    if (constrainToPanel && target) {
      target.focus({ preventScroll: true });
      scrollRowIntoMenu(target);
    } else {
      target?.focus();
    }
  }

  return (
    <div ref={rootRef} className={className}>
      <button
        ref={triggerRef}
        type="button"
        className={showFileLabel ? "notion-composer-control composer-file-menu" : "notion-icon-button grid"}
        onClick={() => setOpen((current) => !current)}
        aria-haspopup="menu"
        aria-expanded={shown}
        aria-label={showFileLabel ? t("Add files or photos") : t("Add")}
        title={showFileLabel ? t("Add files or photos") : t("Add")}
        disabled={disabled}
      >
        <Plus size={18} strokeWidth={1.8} />
        {showFileLabel && <span>{t("Add files or photos")}</span>}
      </button>
      {/* メニューを閉じても選択結果を受け取れるよう、ファイル入力はメニューの外に置いたままにする。 */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        disabled={disabled}
        accept={ATTACHMENT_ACCEPT}
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={onFilesChange}
      />
      {shown && (
        <div
          ref={menuRef}
          className="codex-model-menu attach-menu"
          role="menu"
          aria-label={t("Add")}
          onKeyDown={moveFocus}
          onFocus={(event) => {
            if (constrainToPanel && event.target instanceof HTMLElement && event.target !== event.currentTarget) {
              scrollRowIntoMenu(event.target);
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="attach-row"
            onClick={() => choose(() => fileInputRef.current?.click())}
          >
            <Paperclip size={18} />
            <span>
              <strong>{t("Add files or photos")}</strong>
            </span>
          </button>
          {onAttachPages && (
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              className="attach-row"
              onClick={() => choose(onAttachPages)}
            >
              <FileText size={18} />
              <span>
                <strong>{t("Attach pages")}</strong>
                <small>{t("Let the AI read your pages")}</small>
              </span>
            </button>
          )}
          {onGenerateImage && (
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              className="attach-row"
              onClick={() => choose(onGenerateImage)}
            >
              <ImagePlus size={18} />
              <span>
                <strong>{t("Generate an image")}</strong>
                <small>{t("Describe it and it is drawn for you")}</small>
              </span>
            </button>
          )}
          {onToggleImageMode && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={imageMode}
              className="attach-row"
              onClick={() => {
                // 切り替えたあとのフォーカスは呼び出し側が入力欄へ移す。
                onToggleImageMode();
                setOpen(false);
              }}
            >
              <ImagePlus size={18} />
              <span>
                <strong>{t("Create an image")}</strong>
                <small>{imageMode ? t("On — your next message creates an image") : t("Describe it and it is drawn for you")}</small>
              </span>
              {imageMode && <Check size={16} />}
            </button>
          )}
          {onCreatePage && (
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              className="attach-row"
              disabled={createPageDisabled}
              onClick={() => choose(onCreatePage)}
            >
              <FilePlus size={18} />
              <span>
                <strong>{t("Create page")}</strong>
                <small>{t("Create a page from this chat")}</small>
              </span>
            </button>
          )}
          {onGenerateSlides && (
            <button
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              className="attach-row"
              disabled={createPageDisabled}
              {...AI_CREATION_INTENT_HANDLERS}
              onClick={() => choose(onGenerateSlides)}
            >
              <Presentation size={18} />
              <span>
                <strong>{t("Generate slides")}</strong>
                <small>{t("Make a slide deck from this chat")}</small>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
