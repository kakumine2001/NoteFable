"use client";

import { createExtension, defaultProps, type BlockNoteEditor } from "@blocknote/core";
import { createReactBlockSpec, createReactInlineContentSpec } from "@blocknote/react";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection, TextSelection, type Selection } from "@tiptap/pm/state";
import { CornerDownLeft, Sigma, Trash2, Type } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { type FloatingPosition } from "@/components/emoji-picker";
import { useT } from "@/components/i18n-provider";
import { renderKatex, type KatexApi } from "@/lib/katex-render";
import { mathTextContent } from "@/lib/note-block-actions";
import { MAX_MATH_LATEX } from "@/lib/note-document";
import { useBackToClose } from "@/lib/use-back-to-close";

// ---- KaTeX の遅延読み込み ----
// 数式を含まないノートでは KaTeX 本体とスタイル・字体を読み込まない。
let katexApi: KatexApi | null = null;
let katexLoading: Promise<void> | null = null;
const katexListeners = new Set<() => void>();

function subscribeKatex(listener: () => void) {
  katexListeners.add(listener);
  return () => { katexListeners.delete(listener); };
}

function subscribeNothing() {
  return () => {};
}

function loadKatex() {
  if (katexApi || katexLoading) return;
  katexLoading = Promise.all([import("katex"), import("katex/dist/katex.min.css")])
    .then(([mod]) => {
      katexApi = (mod.default ?? mod) as KatexApi;
      katexListeners.forEach((listener) => listener());
    })
    .catch(() => {
      katexLoading = null;
      if (katexListeners.size) window.setTimeout(() => { if (katexListeners.size) loadKatex(); }, 5000);
    });
}

function useKatex(needed: boolean) {
  const api = useSyncExternalStore(needed ? subscribeKatex : subscribeNothing, () => katexApi, () => null);
  useEffect(() => {
    if (needed) loadKatex();
  }, [needed]);
  return api;
}

// ---- 新規挿入直後の自動オープン制御 ----
// 既存ノートを開いた時の空の数式では開かず、スラッシュメニュー・入力ルール・ツールバーから新しく入れた時だけ開く。
let pendingNewBlock = false;
let pendingNewInline = false;

export function markNextMathBlockAutoOpen() {
  pendingNewBlock = true;
}

export function markNextMathInlineAutoOpen() {
  pendingNewInline = true;
}

// ---- エディター単位の編集ポップオーバー ----
// ポップオーバーを NodeView の外（document.body のポータル）に置くことで、入力中に数式ノードを更新しても
// textarea のフォーカスが外れず、リアルタイムのプレビューを保てる。
type MathSession =
  | { kind: "block"; blockId: string; latex: string; anchor: HTMLElement | null }
  | { kind: "inline"; getPos: () => number | undefined; latex: string; anchor: HTMLElement | null };

type MathEditorContextValue = {
  session: MathSession | null;
  openBlock: (blockId: string, latex: string, anchor: HTMLElement | null) => void;
  openInline: (getPos: () => number | undefined, latex: string, anchor: HTMLElement | null) => void;
  close: (restoreFocus?: boolean) => void;
};

const MathEditorContext = createContext<MathEditorContextValue | null>(null);

type PopoverLayout = FloatingPosition & { maxHeight: number };

function mathPopoverPosition(anchor: DOMRect, measuredHeight = 148): PopoverLayout {
  const margin = 12;
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportHeight = viewport?.height ?? window.innerHeight;
  const viewportWidth = viewport?.width ?? window.innerWidth;
  const width = Math.min(420, Math.max(220, viewportWidth - margin * 2));
  const maxHeight = Math.max(120, viewportHeight - margin * 2);
  const height = Math.min(Math.max(measuredHeight, 96), maxHeight);
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const preferredLeft = rtl ? anchor.right - width : anchor.left;
  const left = Math.max(viewportLeft + margin, Math.min(preferredLeft, viewportLeft + viewportWidth - width - margin));
  const below = anchor.bottom + 6;
  const preferredTop = below + height <= viewportTop + viewportHeight - margin ? below : anchor.top - height - 6;
  const top = Math.max(viewportTop + margin, Math.min(preferredTop, viewportTop + viewportHeight - height - margin));
  return { top, left, width, maxHeight };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEditor = BlockNoteEditor<any, any, any>;

export function revertMathToText(editor: AnyEditor, current: MathSession) {
  if (!editor.isEditable) return;
  const { latex } = current;
  const hasText = latex.trim().length > 0;
  editor.transact((tr) => {
    if (current.kind === "inline") {
      const pos = current.getPos();
      if (pos === undefined || pos < 0 || pos >= tr.doc.content.size) return;
      const node = tr.doc.nodeAt(pos);
      if (node?.type.name !== "mathInline") return;
      // 直前の TeX 入力とは別の操作として取り消せるようにする。
      closeHistory(tr);
      if (hasText) tr.replaceWith(pos, pos + node.nodeSize, tr.doc.type.schema.text(latex));
      else tr.delete(pos, pos + node.nodeSize);
      tr.setSelection(TextSelection.create(tr.doc, pos + (hasText ? latex.length : 0)));
      return;
    }

    const block = editor.getBlock(current.blockId);
    if (block?.type !== "mathBlock") return;
    closeHistory(tr);
    // 子ブロックや列の最後のブロックを消さない。空の段落ならそのまま入力を続けられる。
    if (!hasText && !block.children.length) {
      const next = editor.getNextBlock(block);
      const neighbor = next ?? editor.getPrevBlock(block);
      if (neighbor) {
        editor.removeBlocks([block]);
        try { editor.setTextCursorPosition(neighbor, next ? "start" : "end"); } catch { /* 隣接が段組みなど文字位置を持たない場合 */ }
        return;
      }
    }
    // updateBlock は共通の色属性と子ブロックを引き継ぐ。
    editor.updateBlock(block, { type: "paragraph", content: mathTextContent(latex) });
    editor.setTextCursorPosition(current.blockId, "end");
  });
}

export function MathEditorProvider({ editor, editable, children }: { editor: AnyEditor; editable: boolean; children: ReactNode }) {
  const [session, setSession] = useState<MathSession | null>(null);
  const activeSession = editable ? session : null;
  const sessionRef = useRef<MathSession | null>(null);
  useEffect(() => { sessionRef.current = activeSession; }, [activeSession]);

  const openBlock = useCallback((blockId: string, latex: string, anchor: HTMLElement | null) => {
    if (!editable) return;
    const next: MathSession = { kind: "block", blockId, latex, anchor };
    sessionRef.current = next;
    setSession(next);
  }, [editable]);

  const openInline = useCallback((getPos: () => number | undefined, latex: string, anchor: HTMLElement | null) => {
    if (!editable) return;
    const next: MathSession = { kind: "inline", getPos, latex, anchor };
    sessionRef.current = next;
    setSession(next);
  }, [editable]);

  const close = useCallback((restoreFocus = true) => {
    sessionRef.current = null;
    setSession(null);
    // 外側クリック（タイトル欄など）で閉じた時は、クリック先のフォーカスを奪わない。
    if (restoreFocus) window.setTimeout(() => { if (!sessionRef.current && editor.isEditable) editor.focus(); }, 0);
  }, [editor]);

  const revertToText = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    revertMathToText(editor, current);
    close(true);
  }, [editor, close]);

  // 端末の戻るキーは画面幅を問わず、ノートから離れる前にポップオーバーだけを閉じる。
  useBackToClose(activeSession !== null, close);

  const updateLatex = useCallback((nextRaw: string) => {
    const current = sessionRef.current;
    if (!current) return;
    const cleaned = (current.kind === "inline" ? nextRaw.replace(/\r?\n/g, " ") : nextRaw)
      .replace(/\u0000/g, "")
      .slice(0, MAX_MATH_LATEX);
    const next: MathSession = { ...current, latex: cleaned };
    sessionRef.current = next;
    setSession(next);
    // ProseMirror の更新は state updater の外で 1 回だけ実行する（レンダー中の親更新や二重適用を防ぐ）。
    if (current.kind === "block") {
      if (editor.isEditable && editor.getBlock(current.blockId)) {
        editor.updateBlock(current.blockId, { props: { latex: cleaned } });
      }
    } else {
      const pos = current.getPos();
      const view = editor.prosemirrorView;
      if (editor.isEditable && pos !== undefined && view) {
        const node = view.state.doc.nodeAt(pos);
        if (node?.type.name === "mathInline") {
          editor.transact((tr) => tr.setNodeMarkup(pos, undefined, { ...node.attrs, latex: cleaned }));
        }
      }
    }
  }, [editor]);

  const value = useMemo<MathEditorContextValue>(
    () => ({ session: activeSession, openBlock, openInline, close }),
    [activeSession, openBlock, openInline, close],
  );

  return (
    <MathEditorContext.Provider value={value}>
      {children}
      {activeSession && <MathEditorPopover session={activeSession} onChange={updateLatex} onRevert={revertToText} onClose={close} />}
    </MathEditorContext.Provider>
  );
}

function MathEditorPopover({ session, onChange, onRevert, onClose }: {
  session: MathSession;
  onChange: (latex: string) => void;
  onRevert: () => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const t = useT();
  const hasText = session.latex.trim().length > 0;
  const katex = useKatex(hasText);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [position, setPosition] = useState<PopoverLayout>(() =>
    session.anchor?.isConnected
      ? mathPopoverPosition(session.anchor.getBoundingClientRect())
      : { top: 80, left: 16, width: 320, maxHeight: 320 },
  );

  const parseError = useMemo(() => {
    if (!katex || !session.latex.trim()) return null;
    return renderKatex(katex, session.latex, session.kind === "block").error;
  }, [katex, session.latex, session.kind]);

  const reposition = useCallback(() => {
    if (!session.anchor?.isConnected) return;
    const measured = popoverRef.current?.offsetHeight || 148;
    setPosition(mathPopoverPosition(session.anchor.getBoundingClientRect(), measured));
  }, [session.anchor]);

  // 仮想キーボードの開閉やスクロールでは閉じず、実測の高さに合わせて位置だけ追従する。
  useEffect(() => {
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    window.visualViewport?.addEventListener("resize", reposition);
    window.visualViewport?.addEventListener("scroll", reposition);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      window.visualViewport?.removeEventListener("resize", reposition);
      window.visualViewport?.removeEventListener("scroll", reposition);
    };
  }, [reposition]);

  // 外側クリックで閉じる（クリック先のフォーカスを保つ）。
  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (popoverRef.current?.contains(target)) return;
      if (session.anchor?.contains(target)) return;
      onClose(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [session.anchor, onClose]);

  // 開いた直後にテキストエリアへフォーカスし、末尾へカーソルを置く。
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [session.kind, session.anchor]);

  // 内容の行数に合わせて高さを自動調整し、キーボード展開時も Done が見える位置に収める。
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    reposition();
  }, [session.latex, parseError, reposition]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose(true);
      return;
    }
    if (event.key === "Enter") {
      if (session.kind === "inline") {
        event.preventDefault();
        onClose(true);
        return;
      }
      const touchPrimary = typeof window !== "undefined" && window.matchMedia("(hover: none) and (pointer: coarse)").matches;
      const mod = event.ctrlKey || event.metaKey;
      if (mod || (!touchPrimary && !event.shiftKey)) {
        event.preventDefault();
        onClose(true);
      }
    }
  }

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t("Edit equation")}
      className="notes-popover notes-math-popover"
      style={{ position: "fixed", top: position.top, left: position.left, width: position.width, maxHeight: position.maxHeight }}
    >
      <textarea
        ref={inputRef}
        dir="ltr"
        rows={session.kind === "block" ? 2 : 1}
        className="notes-math-input"
        value={session.latex}
        placeholder={t("Enter a TeX equation…")}
        aria-label={t("Enter a TeX equation…")}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
      {parseError && <div className="notes-math-error" role="alert">{parseError}</div>}
      <div className="notes-math-footer" onPointerDown={(event) => event.preventDefault()}>
        <button type="button" className="notes-math-action" onClick={onRevert}>
          {hasText ? <><Type size={13} aria-hidden="true" />{t("Convert to text")}</>
            : <><Trash2 size={13} aria-hidden="true" />{t("Remove")}</>}
        </button>
        <button type="button" className="notes-math-done" onClick={() => onClose(true)}>
          {t("Done")}
          <CornerDownLeft size={13} aria-hidden="true" />
        </button>
      </div>
    </div>,
    document.body,
  );
}

// ---- ブロックの数式（mathBlock）----
export const createMathBlockSpec = createReactBlockSpec(
  {
    type: "mathBlock",
    propSchema: {
      latex: { default: "" },
      textColor: defaultProps.textColor,
      backgroundColor: defaultProps.backgroundColor,
    },
    content: "none",
  },
  {
    render: function MathBlock({ block, editor }) {
      const t = useT();
      const ctx = useContext(MathEditorContext);
      const ref = useRef<HTMLDivElement>(null);
      const latex = block.props.latex;
      const katex = useKatex(latex.trim().length > 0);
      const rendered = useMemo(() => (katex && latex.trim() ? renderKatex(katex, latex, true) : null), [katex, latex]);
      const isOpen = ctx?.session?.kind === "block" && ctx.session.blockId === block.id;

      useEffect(() => {
        if (!ctx || !editor.isEditable || !pendingNewBlock || latex) return;
        const id = window.requestAnimationFrame(() => {
          if (!pendingNewBlock) return;
          pendingNewBlock = false;
          ctx.openBlock(block.id, latex, ref.current);
        });
        return () => window.cancelAnimationFrame(id);
      }, [ctx, editor, block.id, latex]);

      const open = () => {
        if (!editor.isEditable || !ctx) return;
        ctx.openBlock(block.id, latex, ref.current);
      };

      return (
        <div
          ref={ref}
          dir="ltr"
          contentEditable={false}
          className={`notes-math-block ${editor.isEditable ? "is-editable" : ""} ${isOpen ? "is-open" : ""} ${!latex.trim() ? "is-empty" : ""}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={open}
        >
          {!latex.trim() ? (
            <span className="notes-math-placeholder">
              <Sigma size={16} aria-hidden="true" />
              {t("Add a TeX equation")}
            </span>
          ) : rendered?.html ? (
            <div className="notes-math-rendered" dangerouslySetInnerHTML={{ __html: rendered.html }} />
          ) : (
            <code className="notes-math-fallback">{latex}</code>
          )}
          {editor.isEditable && (
            <button
              type="button"
              className="notes-math-edit-trigger"
              aria-label={t("Edit equation")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                open();
              }}
            />
          )}
        </div>
      );
    },
    toExternalHTML: function MathBlockExternal({ block }) {
      return <span>{block.props.latex ? `$$\n${block.props.latex}\n$$` : ""}</span>;
    },
  },
  [
    createExtension({
      key: "notes-math-block-input-rule",
      inputRules: [{
        find: /^\$\$\s$/,
        replace: () => {
          markNextMathBlockAutoOpen();
          return { type: "mathBlock", props: { latex: "" } };
        },
      }],
    }),
  ],
);

// ---- 行内の数式（mathInline）----
// createReactInlineContentSpec はファクトリ関数ではなく InlineContentSpec を直接返す。
export const mathInlineSpec = createReactInlineContentSpec(
  {
    type: "mathInline",
    propSchema: {
      latex: { default: "" },
    },
    content: "none",
  },
  {
    render: function MathInline({ inlineContent, editor, getPos }) {
      const t = useT();
      const ctx = useContext(MathEditorContext);
      const ref = useRef<HTMLSpanElement>(null);
      const getPosRef = useRef(getPos);
      useEffect(() => { getPosRef.current = getPos; }, [getPos]);
      const stableGetPos = useCallback(() => getPosRef.current(), []);
      const latex = inlineContent.props.latex;
      const katex = useKatex(latex.trim().length > 0);
      const rendered = useMemo(() => (katex && latex.trim() ? renderKatex(katex, latex, false) : null), [katex, latex]);
      const isOpen = ctx?.session?.kind === "inline" && ctx.session.anchor === ref.current;

      useEffect(() => {
        if (!ctx || !editor.isEditable || !pendingNewInline) return;
        const id = window.requestAnimationFrame(() => {
          if (!pendingNewInline) return;
          pendingNewInline = false;
          ctx.openInline(stableGetPos, latex, ref.current);
        });
        return () => window.cancelAnimationFrame(id);
      }, [ctx, editor, stableGetPos, latex]);

      const open = () => {
        if (!editor.isEditable || !ctx) return;
        ctx.openInline(stableGetPos, latex, ref.current);
      };

      return (
        <span
          ref={ref}
          dir="ltr"
          contentEditable={false}
          className={`notes-math-inline ${editor.isEditable ? "is-editable" : ""} ${isOpen ? "is-open" : ""} ${!latex.trim() ? "is-empty" : ""}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={open}
        >
          {!latex.trim() ? (
            <span className="notes-math-inline-placeholder">{t("New equation")}</span>
          ) : rendered?.html ? (
            <span className="notes-math-rendered" dangerouslySetInnerHTML={{ __html: rendered.html }} />
          ) : (
            <code className="notes-math-fallback">{latex}</code>
          )}
          {editor.isEditable && (
            <button
              type="button"
              className="notes-math-edit-trigger"
              aria-label={t("Edit equation")}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation();
                open();
              }}
            />
          )}
        </span>
      );
    },
    toExternalHTML: function MathInlineExternal({ inlineContent }) {
      return <span>{inlineContent.props.latex ? `$${inlineContent.props.latex}$` : ""}</span>;
    },
  },
);

// BlockNote は textBetween が空の文字選択ではツールバーを出さない。
// 数式だけを選んでも操作できるように、行内ノードの文字表現を TeX にする。
mathInlineSpec.implementation.node = mathInlineSpec.implementation.node.extend({
  extendNodeSchema(extension) {
    return extension.name === "mathInline" ? { leafText: (node: PMNode) => String(node.attrs.latex || " ") } : {};
  },
});

// ---- 選択テキストを行内数式に変換 / カーソル位置に挿入 ----
function selectionLatex(view: NonNullable<AnyEditor["prosemirrorView"]>, from: number, to: number) {
  return view.state.doc
    .textBetween(from, to, " ", (leaf) => (leaf.type.name === "mathInline" ? String(leaf.attrs.latex ?? "") : ""))
    .replace(/\r?\n/g, " ")
    .trim();
}

export function canInsertInlineMath(editor: AnyEditor): boolean {
  const view = editor.prosemirrorView;
  if (!editor.isEditable || !view) return false;
  const selection = view.state.selection;
  if (selection instanceof NodeSelection && selection.node.type.name === "mathInline") return true;
  const { from, to, $from, $to } = selection;
  if (!$from.sameParent($to) || !$from.parent.inlineContent || $from.parent.type.spec.code) return false;
  // 複数の数式を文字へ戻す場合は、合計が 1 式の上限を超えてもよい。
  return selectionLatex(view, from, to).length <= MAX_MATH_LATEX || isInlineMathOnlySelection(editor);
}

// selection.content() には親ブロックまで入るため、選択端の文字を含めて行内だけを切り出す。
function selectedInlineNodes({ $from, $to }: Selection) {
  return $from.parent.cut($from.parentOffset, $to.parentOffset).children;
}

export function isInlineMathOnlySelection(editor: AnyEditor): boolean {
  if (!editor.isEditable || !editor.prosemirrorView) return false;
  const selection = editor.prosemirrorView.state.selection;
  if (selection instanceof NodeSelection) return selection.node.type.name === "mathInline";
  const { $from, $to } = selection;
  if (selection.empty || !$from.sameParent($to) || !$from.parent.inlineContent) return false;
  let found = false;
  for (const node of selectedInlineNodes(selection)) {
    if (node.type.name === "mathInline") found = true;
    else if (!node.isText || node.text?.trim()) return false;
  }
  return found;
}

export function unwrapInlineMathSelection(editor: AnyEditor): boolean {
  if (!isInlineMathOnlySelection(editor)) return false;
  // ツールバーが閉じても、続けて入力や取り消しができるようにする。
  editor.focus();
  editor.transact((tr) => {
    const { from, to } = tr.selection;
    const content: PMNode[] = [];
    for (const node of selectedInlineNodes(tr.selection)) {
      if (node.isText) content.push(node);
      else {
        const latex = String(node.attrs.latex ?? "");
        if (latex.trim()) content.push(tr.doc.type.schema.text(latex));
      }
    }
    closeHistory(tr);
    tr.replaceWith(from, to, content);
    tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  });
  return true;
}

export function toggleInlineMathSelection(editor: AnyEditor): boolean {
  return isInlineMathOnlySelection(editor) ? unwrapInlineMathSelection(editor) : convertSelectionToInlineMath(editor);
}

export function convertSelectionToInlineMath(editor: AnyEditor): boolean {
  const view = editor.prosemirrorView;
  if (!canInsertInlineMath(editor) || !view) return false;
  const nodeType = editor.pmSchema.nodes.mathInline;
  if (!nodeType) return false;
  const { from, to } = view.state.selection;
  const selected = selectionLatex(view, from, to);
  if (selected.length > MAX_MATH_LATEX) return false;
  editor.transact((tr) => {
    markNextMathInlineAutoOpen();
    tr.replaceRangeWith(tr.selection.from, tr.selection.to, nodeType.create({ latex: selected }));
  });
  return true;
}
