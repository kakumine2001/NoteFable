// ネイティブアプリ（Android / iOS）の編集バーと、/note-embed のノートエディターの間の取り決め。
// アプリはキーボードの上に自分の編集バー（書式・ブロックの挿入・ブロックの操作）を描き、web は今の編集状態（editState）を送る。
// アプリからの操作は window.notefableEmbed.edit(command) で届き、エディターがここへ登録した処理に渡す。
// 取り決めの説明は docs/architecture/notes-flow.md の「ネイティブの編集バー」。ここを変えたらアプリ側も合わせる。

export const EDIT_MARKS = ["bold", "italic", "underline", "strike", "code"] as const;
export type EditMark = typeof EDIT_MARKS[number];

// BlockNote の色の名前（文字色・背景色で共通）。
export const EDIT_COLORS = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"] as const;
export type EditColor = typeof EDIT_COLORS[number];

// none: エディターにカーソルも選択もない（バーを出さない）。title: 題名を編集中。caret: 本文にカーソルだけ。
// text: 本文の文字を選択中。blocks: ブロックを選択中（キーボードは出ていない）。media: 画像・ファイルのブロックを選択中。
export type EditContext = "none" | "title" | "caret" | "text" | "blocks" | "media";

export type EditState = {
  context: EditContext;
  // 選択範囲（カーソル位置）で有効な書式。
  marks: EditMark[];
  // 先頭のブロックの種類（NOTE_TEXT_BLOCKS の key）。対応する種類がない（表・画像など）ときは null。
  block: string | null;
  canIndent: boolean;
  canOutdent: boolean;
  canUndo: boolean;
  canRedo: boolean;
  // 選択範囲にあるリンクの URL（なければ null）。
  link: string | null;
  textColor: EditColor;
  backgroundColor: EditColor;
  // 選択中のブロックの数（context が blocks のとき）。
  count: number;
  // ブロックの選択で、種類を変えられる・色を付けられるブロックがあるか。
  canTurnInto: boolean;
  canColor: boolean;
  // 本文・題名以外の入力欄（AI パネル、数式・絵文字の検索など）に焦点がある（context は none）。
  // iOS はこの時だけシステムのフォーム補助バー（∧ ∨ ✓）を出す。
  focusedInput: boolean;
};

export const EMPTY_EDIT_STATE: EditState = {
  context: "none", marks: [], block: null, canIndent: false, canOutdent: false, canUndo: false, canRedo: false,
  link: null, textColor: "default", backgroundColor: "default", count: 0, canTurnInto: false, canColor: false, focusedInput: false,
};

export function sameEditState(a: EditState, b: EditState): boolean {
  return a.context === b.context && a.block === b.block && a.canIndent === b.canIndent && a.canOutdent === b.canOutdent
    && a.canUndo === b.canUndo && a.canRedo === b.canRedo && a.link === b.link && a.textColor === b.textColor
    && a.backgroundColor === b.backgroundColor && a.count === b.count && a.canTurnInto === b.canTurnInto && a.canColor === b.canColor
    && a.focusedInput === b.focusedInput
    && a.marks.length === b.marks.length && a.marks.every((mark, index) => mark === b.marks[index]);
}

// 「＋」で開く挿入の一覧の 1 項目。title と group は表示中の言語に訳したもの。aliases はスラッシュメニューと同じ検索語（「todo」「toc」など）。
export type InsertMenuItem = { key: string; title: string; group: string; aliases?: string[] };
export const INSERT_ALIASES_MAX = 16;
export const INSERT_ALIAS_LENGTH_MAX = 40;
// アプリの編集バーが出すメニューの中身（表示中の言語）。insert は「＋」の一覧、turnInto は種類の変更先、colors は文字色・背景色の名前。
// アプリは edit({ action: "menus" }) で取り寄せ、選ばれた key を insert / turnInto / color の操作で返す。
export type EditMenus = { insert: InsertMenuItem[]; turnInto: { key: string; title: string }[]; colors: { key: EditColor; title: string }[] };

export type EditCommand =
  | { action: "mark"; mark: EditMark }
  | { action: "turnInto"; key: string }
  | { action: "indent" | "outdent" | "undo" | "redo" | "math" | "askAi" | "selectBlock" | "blur" | "menus" }
  | { action: "insert"; key: string }
  // url が空ならリンクを外す。
  | { action: "link"; url: string }
  | { action: "color"; kind: "text" | "background"; color: EditColor }
  | { action: "blocks"; op: "delete" | "duplicate" | "moveUp" | "moveDown" | "clear" };

const SIMPLE_ACTIONS = new Set(["indent", "outdent", "undo", "redo", "math", "askAi", "selectBlock", "blur", "menus"]);
const BLOCK_OPS = new Set(["delete", "duplicate", "moveUp", "moveDown", "clear"]);
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
export const EDIT_LINK_MAX = 2000;

// アプリから届いた値（オブジェクトか JSON 文字列）を確かめる。知らない操作・形の合わない値は null。
export function parseEditCommand(value: unknown): EditCommand | null {
  let raw = value;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const action = data.action;
  if (typeof action !== "string") return null;
  if (SIMPLE_ACTIONS.has(action)) return { action } as EditCommand;
  if (action === "mark") {
    return EDIT_MARKS.includes(data.mark as EditMark) ? { action, mark: data.mark as EditMark } : null;
  }
  if (action === "turnInto" || action === "insert") {
    return typeof data.key === "string" && KEY.test(data.key) ? { action, key: data.key } : null;
  }
  if (action === "link") {
    return typeof data.url === "string" && data.url.length <= EDIT_LINK_MAX ? { action, url: data.url.trim() } : null;
  }
  if (action === "color") {
    if (data.kind !== "text" && data.kind !== "background") return null;
    return EDIT_COLORS.includes(data.color as EditColor) ? { action, kind: data.kind, color: data.color as EditColor } : null;
  }
  if (action === "blocks") {
    return typeof data.op === "string" && BLOCK_OPS.has(data.op) ? { action, op: data.op } as EditCommand : null;
  }
  return null;
}

// リンクとして付けてよい URL に直す。スキームのない入力は https:// を補う。javascript: などは受け付けない。
export function normalizeEditLink(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  // 「example.com:8080/a」「localhost:3000」はスキームではなくポートなので、http(s):// と mailto: 以外で「://」のないものには https:// を補う。
  const candidate = /^(https?:\/\/|mailto:)/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.toString() : null;
  } catch {
    return null;
  }
}

// 開いているエディターが、アプリからの操作を受ける処理を登録する（同時に 1 つ）。
type EditTarget = (command: EditCommand) => void;
let target: EditTarget | null = null;

export function registerEditTarget(next: EditTarget): () => void {
  target = next;
  return () => { if (target === next) target = null; };
}

// 登録された処理に渡す。渡せたら true（エディターが開いていないときは false）。
export function dispatchEditCommand(command: EditCommand): boolean {
  if (!target) return false;
  target(command);
  return true;
}

// アプリの編集バーが本文を隠す高さ（CSS ピクセル）。本文の下の余白とスクロールの余白に使う。
export const EDIT_BAR_INSET_VAR = "--nf-edit-bar-inset";
export const EDIT_BAR_INSET_MAX = 400;

// ページの AI パネルが開いている間は、アプリの編集バーを出さない（スマホではパネルが画面の下を覆い、バーがその入力欄に重なる）。
// 広い画面の白板では、AI パネルが終了側（LTR は右・RTL は左）に重なる位置にある間だけスタイルパネルを一時的に隠す。
// PageAssistant が開閉と位置を知らせ、編集バーや白板が聞く。
export const AI_PANEL_EVENT = "notefable:ai-panel";
let aiPanelOpen = false;
let aiPanelCoversEnd = false;

export function setAiPanelOpen(open: boolean, coversEnd = open) {
  const nextCoversEnd = open && coversEnd;
  if (open === aiPanelOpen && nextCoversEnd === aiPanelCoversEnd) return;
  aiPanelOpen = open;
  aiPanelCoversEnd = nextCoversEnd;
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AI_PANEL_EVENT));
}

export function isAiPanelOpen(): boolean {
  return aiPanelOpen;
}

export function isAiPanelCoveringEnd(): boolean {
  return aiPanelCoversEnd;
}

// 今のバーの高さと、変わった時に知らせる先（エディターがカーソルをバーの上に保つのに使う）。
let barInset = 0;
const insetListeners = new Set<(inset: number) => void>();

export function currentEditBarInset(): number {
  return barInset;
}

export function setEditBarInset(inset: number) {
  if (inset === barInset) return;
  barInset = inset;
  insetListeners.forEach((listener) => listener(inset));
}

export function subscribeEditBarInset(listener: (inset: number) => void): () => void {
  insetListeners.add(listener);
  return () => { insetListeners.delete(listener); };
}

export function parseEditBarInset(value: unknown): number | null {
  const height = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(height) || height < 0) return null;
  return Math.min(EDIT_BAR_INSET_MAX, Math.round(height));
}

// 選択中のブロック（同じ親の下で連続しているもの）を 1 つ上・下へ動かすときの挿入先。
// 動かせない（先頭・末尾にある、連続していない、親が違う）ときは null。
type MoveBlock = { id: string; children: readonly MoveBlock[] };
export function siblingMoveTarget(
  blocks: readonly MoveBlock[], ids: readonly string[], direction: "up" | "down",
): { referenceId: string; placement: "before" | "after" } | null {
  if (!ids.length) return null;
  const find = (list: readonly MoveBlock[]): readonly MoveBlock[] | null => {
    if (list.some((block) => block.id === ids[0])) return list;
    for (const block of list) {
      const hit = find(block.children);
      if (hit) return hit;
    }
    return null;
  };
  const siblings = find(blocks);
  if (!siblings) return null;
  const indices = ids.map((id) => siblings.findIndex((block) => block.id === id)).sort((a, b) => a - b);
  if (indices[0] < 0 || indices.some((index, at) => at > 0 && index !== indices[at - 1] + 1)) return null;
  const neighbor = direction === "up" ? siblings[indices[0] - 1] : siblings[indices[indices.length - 1] + 1];
  return neighbor ? { referenceId: neighbor.id, placement: direction === "up" ? "before" : "after" } : null;
}
