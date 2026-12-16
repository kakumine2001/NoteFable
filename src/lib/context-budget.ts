import { systemNote } from "@/lib/chat-turn-context";
import { UPSTREAM_ERROR_SENTENCES, UpstreamError, type UpstreamProvider } from "@/lib/upstream-fetch";

// 圧縮（compaction）の無いモデル（DeepSeek / Gemini）で、会話がモデルのコンテキストに収まるように古い履歴を外す。
// トークン数は文字数から多めに見積もる（ASCII はおよそ 4 字で 1 トークンより多め、CJK などは 1 字 1 トークン、画像は 1 枚あたり固定）。
// 外すのは古い方から 10 件ずつ（毎回少しずつずれるとプロンプトキャッシュが効かないため）。今回の発言は決して外さない。

type InputItem = { role: string; content: unknown };

const ASCII_TOKENS_PER_CHAR = 0.3;
const OTHER_TOKENS_PER_CHAR = 1;
// 画像 1 枚（Responses の input_image）の見積もり。
export const IMAGE_TOKEN_ESTIMATE = 3_000;
// 1 件ごとの役割・区切りの分。
const ITEM_OVERHEAD_TOKENS = 8;
// 古い履歴を外す単位。
export const HISTORY_DROP_CHUNK = 10;
// 出力と、回答の中のツールのラウンド（ページの読み込みなど）で増える分として空けておくトークン数。
export const OUTPUT_RESERVE_TOKENS = 128_000;
export const TOOL_ROUND_RESERVE_TOKENS = 200_000;
// 上の 2 つは 1M トークンのコンテキストを基準にした量。これより小さいモデル（NOTEFABLE_MODELS で足した 128K〜200K など）では
// 比例して減らす（固定のままだと予算が 0 以下になり、どの発言も失敗する）。
export const RESERVE_REFERENCE_WINDOW = 1_000_000;

// 出力とツールのラウンドの分として空けておくトークン数の合計。
export function reservedTokens(contextWindow: number, maxOutputTokens: number) {
  const scale = Math.min(1, contextWindow / RESERVE_REFERENCE_WINDOW);
  return Math.min(maxOutputTokens, Math.round(OUTPUT_RESERVE_TOKENS * scale)) + Math.round(TOOL_ROUND_RESERVE_TOKENS * scale);
}

export function estimateTokens(text: string) {
  let ascii = 0;
  let other = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // サロゲートペアの後半は数えない（1 文字として数える）。
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code < 0x80) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii * ASCII_TOKENS_PER_CHAR + other * OTHER_TOKENS_PER_CHAR);
}

export function estimateItemTokens(item: InputItem) {
  const { content } = item;
  if (typeof content === "string") return ITEM_OVERHEAD_TOKENS + estimateTokens(content);
  if (!Array.isArray(content)) return ITEM_OVERHEAD_TOKENS;
  return content.reduce<number>((sum, part: { type?: unknown; text?: unknown }) => sum
    + (part?.type === "input_image" ? IMAGE_TOKEN_ESTIMATE : typeof part?.text === "string" ? estimateTokens(part.text) : 0), ITEM_OVERHEAD_TOKENS);
}

// 外した履歴の代わりに先頭へ置く注記（モデルに、前の会話が見えていないことを伝える）。
export const DROPPED_HISTORY_NOTE = systemNote(["Earlier messages in this chat were left out because the conversation is too long for this model; ask the user if you need something from them."]);

// 収まるように古い履歴を外す。今回の発言だけでも収まらなければ UpstreamError（context_too_long）で失敗にする。
export function fitHistory({ history, current, currentWithoutHistoryImages, fixedTokens, contextWindow, maxOutputTokens, provider }: {
  history: InputItem[];
  current: InputItem;
  currentWithoutHistoryImages?: InputItem;
  // システム指示、ツール定義と末尾の注記の見積もり。
  fixedTokens: number;
  contextWindow: number;
  maxOutputTokens: number;
  provider: UpstreamProvider;
}): { history: InputItem[]; current: InputItem; dropped: number } {
  const budget = contextWindow - reservedTokens(contextWindow, maxOutputTokens) - fixedTokens;
  let currentTokens = estimateItemTokens(current);
  if (currentTokens > budget && currentWithoutHistoryImages) {
    current = currentWithoutHistoryImages;
    currentTokens = estimateItemTokens(current);
  }
  if (currentTokens > budget) {
    // 今回の発言（大きな添付）だけで入りきらない。新しい会話にしても同じなので、添付を減らすよう伝える。
    throw new UpstreamError({
      provider, category: "context_too_long", retryable: false, raw: `estimated ${currentTokens} tokens for the current turn, budget ${budget}`,
      message: UPSTREAM_ERROR_SENTENCES.invalid,
    });
  }
  const sizes = history.map(estimateItemTokens);
  const total = (start: number) => sizes.slice(start).reduce((sum, size) => sum + size, 0);
  if (currentTokens + total(0) <= budget) return { history, current, dropped: 0 };
  const noteTokens = estimateItemTokens({ role: "user", content: DROPPED_HISTORY_NOTE });
  let start = 0;
  while (start < history.length) {
    start = Math.min(history.length, start + HISTORY_DROP_CHUNK);
    // 残りの先頭は利用者の発言にする（回答から始めない）。
    while (start < history.length && history[start].role !== "user") start += 1;
    if (currentTokens + noteTokens + total(start) <= budget) break;
  }
  const kept = history.slice(start);
  if (currentTokens + noteTokens <= budget) kept.unshift({ role: "user", content: DROPPED_HISTORY_NOTE });
  return { history: kept, current, dropped: start };
}
