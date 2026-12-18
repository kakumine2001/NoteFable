// ホワイトボードの下の道具のツールバー（whiteboard-ui.tsx）に、いま並べられる道具を決める（純関数）。
// 入り切らない道具は「その他（More tools）」のメニューへ移し、「その他」のボタンはどの幅でも必ずツールバーの中に見えるようにする
// （横にスクロールして探す道具を作らない）。寸法は whiteboard.css の .whiteboard-tool / .whiteboard-toolbar と同じ値。

export type ToolbarItemId =
  | "select" | "hand" | "pen" | "highlighter" | "laser" | "eraser"
  | "shapes" | "line" | "arrow" | "text" | "sticky" | "image" | "frame";

// 区切り線の前（選ぶ・描く・消す）と後ろ（図形・挿入）。
const LEADING: ReadonlySet<ToolbarItemId> = new Set(["select", "hand", "pen", "highlighter", "laser", "eraser"]);
// 横に▼の付くボタン（図形・画像）は幅が広い。
const CARET: ReadonlySet<ToolbarItemId> = new Set(["shapes", "image"]);

// 並び順。スマホは指で動かす手のひらが既定なので先頭。
export const COMPACT_ORDER: readonly ToolbarItemId[] = [
  "hand", "select", "pen", "highlighter", "eraser", "shapes", "text", "sticky", "line", "arrow", "image", "frame", "laser",
];
export const REGULAR_ORDER: readonly ToolbarItemId[] = [
  "select", "hand", "pen", "highlighter", "laser", "eraser", "shapes", "line", "arrow", "text", "sticky", "image", "frame",
];
// 狭いときに残す順（先頭ほど残る）。蛍光ペンはペンの色違いなので、文字・図形より先に「その他」へ移す。
const PRIORITY: readonly ToolbarItemId[] = [
  "hand", "select", "pen", "eraser", "text", "shapes", "highlighter", "sticky", "arrow", "line", "image", "frame", "laser",
];

export const TOOLBAR_METRICS = {
  // .whiteboard-tool（スマホは .whiteboard.is-compact .whiteboard-toolbar .whiteboard-tool）と .has-caret の幅。
  button: { compact: 40, regular: 36 },
  caret: 44,
  // .whiteboard-toolbar の gap と左右の padding の合計。
  gap: 2,
  padding: 8,
  // .whiteboard-toolbar-divider（幅 1px + 左右の margin 4px）。
  divider: 9,
  // ツールバーの外側の余白：スマホは左右 8px、広い画面は max-width: calc(100% - 24px)。
  // 右下の AI ボタンの位置：丸ボタン（52px）はスマホ 8px / 広い画面 12px、PC ウェブのピル（16.5rem = 264px）も同じ余白。ツールバーはその手前で止める。
  compactInset: 8,
  compactAiReserve: 72,
  compactPillAiReserve: 280,
  regularInset: 12,
  aiReserve: 76,
  pillAiReserve: 288,
} as const;

function itemWidth(id: ToolbarItemId, compact: boolean) {
  return CARET.has(id) ? TOOLBAR_METRICS.caret : TOOLBAR_METRICS.button[compact ? "compact" : "regular"];
}

// 区切り線は前と後ろの両方に道具があるときだけ。スマホは道具 1 つ分の幅を惜しんで出さない。
function hasDivider(items: readonly ToolbarItemId[], compact: boolean) {
  return !compact && items.some((id) => LEADING.has(id)) && items.some((id) => !LEADING.has(id));
}

// 並べた道具＋「その他」のツールバーの幅（padding 込み）。
export function toolbarWidth(items: readonly ToolbarItemId[], compact: boolean) {
  const divider = hasDivider(items, compact);
  const count = items.length + 1 + (divider ? 1 : 0);
  return TOOLBAR_METRICS.padding
    + items.reduce((sum, id) => sum + itemWidth(id, compact), 0)
    + TOOLBAR_METRICS.button[compact ? "compact" : "regular"]
    + (divider ? TOOLBAR_METRICS.divider : 0)
    + TOOLBAR_METRICS.gap * (count - 1);
}

export type ToolbarLayout = {
  compact: boolean;
  // 640〜(全部並べると AI ボタンに届く幅)：ツールバーを中央ではなく AI ボタンの手前に寄せる。
  tight: boolean;
  // 並べる道具（表示順）。
  visible: ToolbarItemId[];
  // 「その他」へ移した道具（表示順）。
  folded: ToolbarItemId[];
  // 区切り線を置く位置（visible のこの番号の道具の前）。出さないときは -1（スマホは出さない）。
  dividerBefore: number;
};

// キャンバスの幅（px）と、右下に AI ボタン（ピルか丸か）があるかから並べ方を決める。
export function whiteboardToolbarLayout(width: number, hasAiSlot: boolean, aiPill = false): ToolbarLayout {
  const m = TOOLBAR_METRICS;
  const compact = width < 640;
  const order = compact ? COMPACT_ORDER : REGULAR_ORDER;
  const full = toolbarWidth(order, compact);
  const regularReserve = aiPill ? m.pillAiReserve : m.aiReserve;
  const compactReserve = aiPill ? m.compactPillAiReserve : m.compactAiReserve;
  // 中央に置いて AI ボタン（両側に同じ幅を取る）に届かなければ中央のまま。届くなら AI ボタンの手前に寄せる。
  const tight = !compact && hasAiSlot && full > width - 2 * regularReserve;
  const room = compact
    ? width - m.compactInset - (hasAiSlot ? compactReserve : m.compactInset)
    : tight ? width - regularReserve - m.regularInset : width - 2 * m.regularInset;
  const visible = new Set<ToolbarItemId>(order);
  for (let i = PRIORITY.length - 1; i >= 0 && toolbarWidth(order.filter((id) => visible.has(id)), compact) > room; i--) {
    visible.delete(PRIORITY[i]);
  }
  const shown = order.filter((id) => visible.has(id));
  return {
    compact,
    tight,
    visible: shown,
    folded: order.filter((id) => !visible.has(id)),
    dividerBefore: hasDivider(shown, compact) ? shown.findIndex((id) => !LEADING.has(id)) : -1,
  };
}
