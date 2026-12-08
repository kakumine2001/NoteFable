// モデルへ返す文字を切る共通の部品。サロゲートペア（絵文字など）の途中では切らない（chat-project-context.ts の clip と同じ考え方）。
// 半分だけ残った絵文字（孤立したサロゲート）は JSON にすると "\ud83d" になり、Anthropic の API はそのリクエストを 400 で断る。

const isHigh = (code: number) => (code & 0xfc00) === 0xd800;
const isLow = (code: number) => (code & 0xfc00) === 0xdc00;

// text の先頭から end 文字まで。end がサロゲートペアの間に落ちるときは 1 つ手前で切る。
export function safeSlice(text: string, end: number): string {
  if (end <= 0) return "";
  if (end >= text.length) return text;
  return text.slice(0, isHigh(text.charCodeAt(end - 1)) ? end - 1 : end);
}

// from がサロゲートペアの後半を指すときは、ペアの先頭へ戻す（続きを読むときに絵文字の後半だけを渡さない）。
export function safeStart(text: string, from: number): number {
  if (from <= 0) return 0;
  if (from >= text.length) return text.length;
  return isLow(text.charCodeAt(from)) && isHigh(text.charCodeAt(from - 1)) ? from - 1 : from;
}

// 予算に収まらない 1 行・1 ブロックを「…」付きで切る（予算は「…」を含む）。
export function clipWithEllipsis(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  if (budget <= 1) return "…";
  return `${safeSlice(text, budget - 1)}…`;
}
