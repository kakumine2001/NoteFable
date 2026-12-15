"use client";

import { useEffect, useRef } from "react";
import { getMarkRange } from "@tiptap/core";
import { redoDepth, undoDepth } from "@tiptap/pm/history";
import { NOTE_TEXT_BLOCKS, blockMatchesTarget, canConvertBlock } from "@/lib/note-block-actions";
import { BLOCK_COLORS, convertBlocks, duplicateBlocks, paintBlocksColor, type NoteBlockEditorLike } from "@/components/note-block-selection-ui";
import { moveNoteBlocks, removeBlocksSafely } from "@/components/note-columns";
import { buildNoteBlockSelection, normalizeBlockSelection, type SelectableBlock } from "@/lib/note-block-selection";
import { isNodeSelectionLike } from "@/lib/note-media-interaction";
import { normalizeQuote } from "@/lib/chat-quote";
import { postToNative } from "@/lib/native-bridge";
import {
  AI_PANEL_EVENT, EDIT_COLORS, EDIT_MARKS, EMPTY_EDIT_STATE, INSERT_ALIASES_MAX, isAiPanelOpen, INSERT_ALIAS_LENGTH_MAX, currentEditBarInset, normalizeEditLink, subscribeEditBarInset, registerEditTarget, sameEditState, siblingMoveTarget,
  type EditColor, type EditCommand, type EditState, type InsertMenuItem,
} from "@/lib/note-edit-bridge";
import type { PageSelection } from "@/lib/page-ai/types";
import { useT } from "@/components/i18n-provider";

// ネイティブアプリの編集バー（canShowEditBar を持つアプリ）とノートのエディターをつなぐ。
// 編集状態を editState で送り、アプリからの操作（window.notefableEmbed.edit）をエディターに適用する。
// アプリがバーを出している間は <html> に nf-edit-bar-on を付け、右下の AI ボタンを隠す（バーに AI の入口がある）。

type InsertItem = InsertMenuItem & { run: () => void };

type Options = {
  enabled: boolean;
  editor: NoteBlockEditorLike;
  editable: boolean;
  selectedBlockIds: string[];
  selectBlocks: (ids: string[], anchor?: string | null) => void;
  clearBlockSelection: () => void;
  clearMediaSelection?: () => void;
  onAskAi?: (selection: PageSelection) => void;
  // 「＋」の一覧（スラッシュメニューと同じ項目）。
  insertItems: () => InsertItem[];
  // カーソル位置にインライン数式を入れる（選択があれば数式とテキストを切り替える）。
  insertMath: () => void;
};

type ScrollSides = { top: number; bottom: number; left: number; right: number };
// ビューごとの元の余白（BlockNote の既定）。
const scrollBases = new WeakMap<object, { margin: ScrollSides; threshold: ScrollSides }>();
function scrollSides(value: unknown): ScrollSides {
  return typeof value === "number"
    ? { top: value, bottom: value, left: value, right: value }
    : { top: 0, bottom: 0, left: 0, right: 0, ...(value as Partial<ScrollSides> | undefined) };
}

const BAR_CLASS = "nf-edit-bar-on";

function colorOf(value: unknown): EditColor {
  return EDIT_COLORS.includes(value as EditColor) ? value as EditColor : "default";
}

function blockKey(block: { type: string; props?: Record<string, unknown> } | undefined): string | null {
  if (!block) return null;
  return NOTE_TEXT_BLOCKS.find((target) => blockMatchesTarget(block, target))?.key ?? null;
}

function titleFocused(): boolean {
  const active = typeof document === "undefined" ? null : document.activeElement;
  return active instanceof HTMLTextAreaElement && active.classList.contains("notes-title");
}

// 本文の外の入力欄（AI パネルの入力、数式・絵文字の検索など）に焦点があるか。そこではアプリのバーを出さない
// （ブロックを選んだまま AI パネルに打ち込むと、ブロックの操作のバーが入力欄に重なり、削除がブロックに効いてしまう）。
function otherInputFocused(editor: NoteBlockEditorLike): boolean {
  const active = typeof document === "undefined" ? null : document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement || active.isContentEditable;
  return typing && !editor.domElement?.contains(active);
}

export function readState(editor: NoteBlockEditorLike, editable: boolean, selectedBlockIds: string[]): EditState {
  const title = titleFocused();
  const other = !title && otherInputFocused(editor);
  const none = other ? { ...EMPTY_EDIT_STATE, focusedInput: true } : EMPTY_EDIT_STATE;
  // AI パネルが開いている間はバーを出さない。本文・題名に焦点が残っていても（iPad で本文を押した時など）、
  // キーボードを閉じる手段がなくならないよう focusedInput にして、iOS にシステムの ✓ を出させる。
  if (isAiPanelOpen()) return title || other || editor.isFocused() ? { ...EMPTY_EDIT_STATE, focusedInput: true } : EMPTY_EDIT_STATE;
  if (!editable || other) return none;
  if (title) return { ...EMPTY_EDIT_STATE, context: "title" };
  if (selectedBlockIds.length) {
    const roots = normalizeBlockSelection(editor.document as unknown as SelectableBlock[], selectedBlockIds);
    if (roots.length) {
      const props = (roots[0].props ?? {}) as Record<string, unknown>;
      const schemaOf = (type: string) => (editor.schema.blockSchema[type]?.propSchema ?? {}) as Record<string, unknown>;
      return {
        ...EMPTY_EDIT_STATE, context: "blocks", count: roots.length, block: blockKey(roots[0]),
        canTurnInto: roots.some(canConvertBlock),
        canColor: roots.some((block) => "textColor" in schemaOf(block.type) || "backgroundColor" in schemaOf(block.type)),
        textColor: colorOf(props.textColor), backgroundColor: colorOf(props.backgroundColor),
        canUndo: undoDepth(editor.prosemirrorState) > 0, canRedo: redoDepth(editor.prosemirrorState) > 0,
      };
    }
  }
  if (!editor.isFocused()) return EMPTY_EDIT_STATE;
  let blocks: { type: string; props?: Record<string, unknown>; content?: unknown }[] = [];
  try { blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block]; } catch { blocks = []; }
  const history = { canUndo: undoDepth(editor.prosemirrorState) > 0, canRedo: redoDepth(editor.prosemirrorState) > 0 };
  if (blocks.length === 1 && (blocks[0].type === "image" || blocks[0].type === "file")) return { ...EMPTY_EDIT_STATE, context: "media", ...history };
  const { selection } = editor.prosemirrorState;
  const styles = editor.getActiveStyles() as Record<string, unknown>;
  return {
    ...EMPTY_EDIT_STATE, ...history,
    context: selection.empty || isNodeSelectionLike(selection) || !blocks.some((block) => block.content !== undefined) ? "caret" : "text",
    marks: EDIT_MARKS.filter((mark) => styles[mark] === true),
    block: blockKey(blocks[0]),
    // 表のセルなど、文字のブロックでない所では種類を変えられない（convertBlocks と同じ条件）。
    canTurnInto: blocks.some(canConvertBlock),
    canIndent: editor.canNestBlock(), canOutdent: editor.canUnnestBlock(),
    link: editor.getSelectedLinkUrl() ?? null,
    textColor: colorOf(styles.textColor), backgroundColor: colorOf(styles.backgroundColor),
  };
}

export function useNativeEditBar({ enabled, editor, editable, selectedBlockIds, selectBlocks, clearBlockSelection, clearMediaSelection, onAskAi, insertItems, insertMath }: Options) {
  // 操作の処理は登録を 1 回で済ませ、最新の値は参照で読む。
  const t = useT();
  const latest = useRef({ editable, selectedBlockIds, selectBlocks, clearBlockSelection, clearMediaSelection, onAskAi, insertItems, insertMath, t });
  useEffect(() => {
    latest.current = { editable, selectedBlockIds, selectBlocks, clearBlockSelection, clearMediaSelection, onAskAi, insertItems, insertMath, t };
  });
  const sent = useRef<EditState>(EMPTY_EDIT_STATE);
  const publishRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    const publishNow = () => {
      frame = 0;
      // タッチでは「ほかの場所を押すと選択を外す」処理が働かないので、本文の編集に戻ったらブロックの選択を外す
      // （外さないと、バーがブロックの操作のまま残り、Backspace がブロックごと消してしまう）。
      if (latest.current.selectedBlockIds.length && editor.isFocused()) {
        latest.current.clearBlockSelection();
        return;
      }
      const next = readState(editor, latest.current.editable, latest.current.selectedBlockIds);
      document.documentElement.classList.toggle(BAR_CLASS, next.context !== "none");
      if (sameEditState(sent.current, next)) return;
      sent.current = next;
      postToNative({ type: "editState", ...next });
    };
    // 入力・選択のたびに何度も呼ばれるので、1 フレームにまとめる（focusout の直後に次の要素へ焦点が移るのも待てる）。
    const publish = () => { if (!frame) frame = requestAnimationFrame(publishNow); };
    publishRef.current = publish;
    const offSelection = editor.onSelectionChange(publish);
    const offChange = editor.onChange(publish);
    document.addEventListener("focusin", publish);
    document.addEventListener("focusout", publish);
    window.addEventListener(AI_PANEL_EVENT, publish);
    publish();
    return () => {
      publishRef.current = () => {};
      if (frame) cancelAnimationFrame(frame);
      if (typeof offSelection === "function") offSelection();
      if (typeof offChange === "function") offChange();
      document.removeEventListener("focusin", publish);
      document.removeEventListener("focusout", publish);
      window.removeEventListener(AI_PANEL_EVENT, publish);
      document.documentElement.classList.remove(BAR_CLASS);
      if (sent.current.context !== "none") {
        sent.current = EMPTY_EDIT_STATE;
        postToNative({ type: "editState", ...EMPTY_EDIT_STATE });
      }
    };
  }, [enabled, editor]);

  // アプリのバーが本文の下を覆う高さだけ、ProseMirror がカーソルを見える所へ動かす時の余白を広げる
  // （CSS の scroll-padding は ProseMirror のスクロールには効かない）。
  // BlockNote は編集の可否が変わるたびに ProseMirror のビューを作り直すので、マウントのたびに（onMount）その時のビューに付け直す。
  useEffect(() => {
    if (!enabled) return;
    const apply = (inset: number) => {
      // マウント前・作り直しの途中は TipTap のビューが読めない（読むと例外になる）ので何もしない。
      let view: typeof editor.prosemirrorView | undefined;
      try { view = editor.prosemirrorView; void view?.props; } catch { return; }
      if (!view || view.isDestroyed) return;
      // BlockNote 既定の余白（上下 72px）を基準に、バーの分だけ下を足す（基準はビューごとに、書き換える前に一度だけ読む）。
      let base = scrollBases.get(view);
      if (!base) {
        base = { margin: scrollSides(view.props.scrollMargin ?? 5), threshold: scrollSides(view.props.scrollThreshold ?? 0) };
        scrollBases.set(view, base);
      }
      view.setProps({
        scrollThreshold: { ...base.threshold, bottom: base.threshold.bottom + inset },
        scrollMargin: { ...base.margin, bottom: base.margin.bottom + inset },
      });
      // バーが出た・キーボードが上がった直後は ProseMirror がスクロールしないので、ここでカーソルをバーの上へ出す。
      if (inset > 0 && view.hasFocus()) view.dispatch(view.state.tr.scrollIntoView());
    };
    apply(currentEditBarInset());
    const off = subscribeEditBarInset(apply);
    const offMount = editor.onMount(() => apply(currentEditBarInset()));
    return () => { off(); offMount(); apply(0); };
  }, [enabled, editor]);

  // ブロックの選択・編集可否が変わったら送り直す。
  useEffect(() => { publishRef.current(); }, [selectedBlockIds, editable]);

  useEffect(() => {
    if (!enabled) return;
    const roots = () => normalizeBlockSelection(editor.document as unknown as SelectableBlock[], latest.current.selectedBlockIds);
    const run = (command: EditCommand) => {
      const now = latest.current;
      if (command.action === "blur") {
        // 焦点を外し、ブロック・メディアの選択も外す（ページ内検索を開いた時など、後ろのブロックにバーの操作が効かないように）。
        (document.activeElement as HTMLElement | null)?.blur?.();
        latest.current.clearBlockSelection();
        latest.current.clearMediaSelection?.();
        return;
      }
      if (command.action === "menus") {
        postToNative({
          type: "editMenus",
          insert: now.insertItems().map(({ key, title, group, aliases }) => ({
            key, title, group,
            aliases: (aliases ?? []).filter((alias) => alias.length <= INSERT_ALIAS_LENGTH_MAX).slice(0, INSERT_ALIASES_MAX),
          })),
          turnInto: NOTE_TEXT_BLOCKS.map((target) => ({ key: target.key, title: now.t(target.title) })),
          colors: BLOCK_COLORS.map((color) => ({ key: color.key, title: now.t(color.title) })),
        });
        return;
      }
      if (command.action === "askAi") {
        const selected = roots();
        const payload = selected.length
          ? buildNoteBlockSelection(editor.document as unknown as SelectableBlock[], selected.map((block) => block.id))
          : { text: normalizeQuote(editor.getSelectedText() || "") };
        // 本文の焦点を外してから開く（スマホではパネルが本文を覆い、隠れた本文にキーボードの入力が入ってしまう）。
        (document.activeElement as HTMLElement | null)?.blur?.();
        latest.current.clearMediaSelection?.();
        if (payload) now.onAskAi?.(payload);
        return;
      }
      if (!now.editable) return;
      const selected = roots();
      switch (command.action) {
        case "mark": editor.toggleStyles({ [command.mark]: true } as never); break;
        case "turnInto": {
          const target = NOTE_TEXT_BLOCKS.find((item) => item.key === command.key);
          if (!target) break;
          if (selected.length) convertBlocks(editor, target, selected as never[], true);
          else convertBlocks(editor, target);
          break;
        }
        case "indent": if (editor.canNestBlock()) editor.nestBlock(); break;
        case "outdent": if (editor.canUnnestBlock()) editor.unnestBlock(); break;
        case "undo": editor.undo(); break;
        case "redo": editor.redo(); break;
        case "math": now.insertMath(); break;
        case "insert": {
          const item = now.insertItems().find((entry) => entry.key === command.key);
          if (!item) break;
          editor.focus();
          item.run();
          break;
        }
        case "link": {
          const url = command.url ? normalizeEditLink(command.url) : null;
          if (command.url && !url) break;
          const collapsed = editor.prosemirrorState.selection.empty;
          const inLink = collapsed && editor.getSelectedLinkUrl() !== undefined;
          // 選択もリンクもないカーソルだけのときは、URL をそのまま文字として入れてリンクにする。
          if (url && collapsed && !inLink) { editor.createLink(url, url); break; }
          if (url && !collapsed) { editor.createLink(url); break; }
          // リンクを外す、またはカーソルのあるリンク全体の URL を替える。
          editor.transact((tr) => {
            const mark = tr.doc.type.schema.marks.link;
            if (!mark) return;
            const range = collapsed ? getMarkRange(tr.selection.$from, mark) : { from: tr.selection.from, to: tr.selection.to };
            if (!range || range.from === range.to) return;
            tr.removeMark(range.from, range.to, mark);
            if (url) tr.addMark(range.from, range.to, mark.create({ href: url }));
          });
          break;
        }
        case "color": {
          const prop = command.kind === "text" ? "textColor" : "backgroundColor";
          if (selected.length) { paintBlocksColor(editor, selected, prop, command.color); break; }
          if (command.color === "default") editor.removeStyles({ [prop]: "default" } as never);
          else editor.addStyles({ [prop]: command.color } as never);
          break;
        }
        case "selectBlock": {
          let id: string | null = null;
          try { id = editor.getTextCursorPosition().block.id; } catch { id = null; }
          if (!id) break;
          // キーボードを閉じて、ブロックの操作（移動・複製・削除など）に切り替える。
          (document.activeElement as HTMLElement | null)?.blur?.();
          now.selectBlocks([id], id);
          break;
        }
        case "blocks": {
          if (command.op === "clear") { now.clearBlockSelection(); break; }
          if (!selected.length) break;
          const ids = selected.map((block) => block.id);
          if (command.op === "delete") {
            editor.transact(() => { removeBlocksSafely(editor, ids); });
            now.clearBlockSelection();
          } else if (command.op === "duplicate") {
            duplicateBlocks(editor, selected as never[], (newIds) => now.selectBlocks(newIds, newIds[0]));
          } else {
            const move = siblingMoveTarget(editor.document as unknown as SelectableBlock[], ids, command.op === "moveUp" ? "up" : "down");
            if (!move) break;
            const moving = ids.map((id) => editor.getBlock(id)).filter(Boolean);
            moveNoteBlocks(editor, ids, () => editor.insertBlocks(moving as never[], move.referenceId, move.placement));
            now.selectBlocks(ids, ids[0]);
          }
          break;
        }
      }
      publishRef.current();
    };
    return registerEditTarget(run);
  }, [enabled, editor]);
}
