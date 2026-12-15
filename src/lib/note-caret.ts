import { getNodeById } from "@blocknote/core";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

type BlockOffset = { blockId: string; offset: number };
export type NoteCaret = BlockOffset & { top: number };

// 本文中のカーソルだけ。選択範囲・画像・表のセルなどは復帰後の打鍵で意図せず上書きしない。
export function readNoteCaret({ selection }: EditorState): BlockOffset | null {
  const cursor = selection instanceof TextSelection && selection.$cursor;
  if (!cursor || cursor.depth < 2) return null;
  const container = cursor.node(-1);
  if (container.type.name !== "blockContainer" || !container.attrs.id) return null;
  return { blockId: container.attrs.id, offset: cursor.parentOffset };
}

// カーソルを置いた後に別の場所まで読み進めた場合は、読んでいた位置だけを残す。
export function visibleNoteCaret(view: EditorView, viewport: DOMRect): NoteCaret | null {
  if (view.isDestroyed) return null;
  const caret = readNoteCaret(view.state);
  if (!caret) return null;
  const rect = view.coordsAtPos(view.state.selection.head);
  if (rect.bottom <= rect.top || rect.bottom <= viewport.top || rect.top >= viewport.bottom) return null;
  return { ...caret, top: rect.top - viewport.top };
}

export function noteCaretPosition(state: EditorState, caret: BlockOffset): number | null {
  const block = getNodeById(caret.blockId, state.doc);
  const text = block?.node.firstChild;
  if (!block || !text?.isTextblock || caret.offset > text.content.size) return null;
  // blockContainer とその直下の段落等の開始を 1 つずつ越える。装飾・改行・行内ノードも PM の単位のまま。
  return block.posBeforeNode + 2 + caret.offset;
}

export function restoreNoteCaret(view: EditorView, caret: NoteCaret, root: HTMLElement) {
  if (view.isDestroyed || !view.editable) return;
  const pos = noteCaretPosition(view.state, caret);
  if (pos === null) return;
  const rect = view.coordsAtPos(pos);
  if (rect.bottom <= rect.top) return; // 折りたたみの中
  // 分割表示などで折り返しが変わっても、編集中の行を同じ高さに保つ。
  const viewport = root.getBoundingClientRect();
  const top = Math.max(0, Math.min(caret.top, viewport.height - (rect.bottom - rect.top)));
  root.scrollTop += rect.top - viewport.top - top;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)).setMeta("addToHistory", false));
  view.focus();
}
