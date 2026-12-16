// 1 回の回答の集計（上流への要求の回数・送り直し・トークン・ツールの結果・Web 検索）。
// 回答の終わりに chat.answer のログ 1 行として書く（harness-log.ts）。数・ID・列挙値だけで、本文・ツールの引数は入れない。

import { STEP_LIMIT_MESSAGE } from "@/lib/chat-tools";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "@/lib/tool-markup-guard";
import { UpstreamError, type UpstreamCategory } from "@/lib/upstream-fetch";

// input は入力の合計（キャッシュから読んだ分・書いた分を含む）。cachedInput と cacheWrite はその内訳。
// reasoning は output の内訳（OpenAI / DeepSeek / Gemini が返す）。
export type AnswerUsage = { input: number; cachedInput: number; cacheWrite: number; output: number; reasoning: number };
// ツール 1 回の結果。code はうまくいかなかった理由の種類（ok のときは無し）。
export type ToolOutcome = { name: string; ok: boolean; code?: ToolOutcomeCode; ms: number };
export type ToolOutcomeCode =
  | "error" | "threw" | "transient" | "timeout" | "stopped" | "invalid_args" | "too_many" | "duplicate" | "pending_proposal" | "reserved" | "replacement_failed";

export type AnswerStats = {
  // 上流へ送った要求の数（ラウンドの送り直しを含む。HTTP の送り直しは retries だけに数える）。
  requests: number;
  // 送り直しの回数（HTTP の要求の送り直しと、ストリームの途中で失敗したラウンドの送り直し）。
  retries: number;
  webSearches: number;
  usage: AnswerUsage;
  tools: ToolOutcome[];
  // 上流の要求 ID（Anthropic の request-id、OpenAI の x-request-id、Responses の resp_…）。問い合わせに使う。
  requestIds: string[];
  // ループが失敗で終わったときの種類（上流の失敗の分類、step_limit、tool_markup、その他）。
  failure?: UpstreamCategory | "step_limit" | "tool_markup" | "other";
};

const MAX_REQUEST_IDS = 10;

export function newAnswerStats(): AnswerStats {
  return {
    requests: 0, retries: 0, webSearches: 0, tools: [], requestIds: [],
    usage: { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 },
  };
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

export function noteRequestId(stats: AnswerStats | undefined, id: string | null | undefined) {
  if (!stats || !id || stats.requestIds.length >= MAX_REQUEST_IDS) return;
  // ID は英数字と記号だけのはず。違うものは書かない。
  if (/^[\w.:-]{1,120}$/.test(id) && !stats.requestIds.includes(id)) stats.requestIds.push(id);
}

// ループを終わらせた失敗の種類。上流の失敗は分類、ツールの段数切れは step_limit、壊れたツール応答は tool_markup、それ以外は other。
export function failureKind(error: unknown): NonNullable<AnswerStats["failure"]> {
  if (error instanceof UpstreamError) return error.category;
  if (error instanceof Error && error.message === STEP_LIMIT_MESSAGE) return "step_limit";
  if (error instanceof Error && error.message === INVALID_TOOL_RESPONSE_MESSAGE) return "tool_markup";
  return "other";
}

// fetchUpstream に渡す、送り直しと要求 ID を数える口。
export function upstreamHooks(stats: AnswerStats | undefined) {
  if (!stats) return {};
  return {
    onRetry: () => { stats.retries += 1; },
    onRequestId: (id: string) => noteRequestId(stats, id),
  };
}

// Anthropic の usage（message_start の message.usage と、message_delta の usage。どちらも累計）を 1 つにまとめる。
export type AnthropicUsage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  server_tool_use?: { web_search_requests?: number };
};

export function mergeAnthropicUsage(current: AnthropicUsage, next: unknown): AnthropicUsage {
  if (!next || typeof next !== "object") return current;
  const value = next as AnthropicUsage;
  return {
    input_tokens: value.input_tokens ?? current.input_tokens,
    cache_creation_input_tokens: value.cache_creation_input_tokens ?? current.cache_creation_input_tokens,
    cache_read_input_tokens: value.cache_read_input_tokens ?? current.cache_read_input_tokens,
    output_tokens: value.output_tokens ?? current.output_tokens,
    server_tool_use: value.server_tool_use ?? current.server_tool_use,
  };
}

// 1 回の Claude の要求の usage を足す。Anthropic の input_tokens はキャッシュ分を含まないので、合計に足し戻す。
export function addAnthropicUsage(stats: AnswerStats | undefined, usage: AnthropicUsage) {
  if (!stats) return;
  const read = count(usage.cache_read_input_tokens);
  const write = count(usage.cache_creation_input_tokens);
  stats.usage.input += count(usage.input_tokens) + read + write;
  stats.usage.cachedInput += read;
  stats.usage.cacheWrite += write;
  stats.usage.output += count(usage.output_tokens);
}

// 1 回の Responses の要求（response.completed / response.incomplete の response.usage）を足す。
// DeepSeek は形が違うことがあるので、無い項目は 0 にする（prompt_cache_hit_tokens も読む）。
export function addResponsesUsage(stats: AnswerStats | undefined, usage: unknown) {
  if (!stats || !usage || typeof usage !== "object") return;
  const value = usage as {
    input_tokens?: number; output_tokens?: number; prompt_cache_hit_tokens?: number;
    input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number };
  };
  stats.usage.input += count(value.input_tokens);
  stats.usage.cachedInput += count(value.input_tokens_details?.cached_tokens ?? value.prompt_cache_hit_tokens);
  stats.usage.output += count(value.output_tokens);
  stats.usage.reasoning += count(value.output_tokens_details?.reasoning_tokens);
}

// 1 回の Gemini Interactions の要求（interaction.completed の interaction.usage）を足す。
// Gemini の total_output_tokens には total_thought_tokens が含まれないため、output は合算して他社とそろえる。
export function addGeminiUsage(stats: AnswerStats | undefined, usage: unknown) {
  if (!stats || !usage || typeof usage !== "object") return;
  const value = usage as {
    total_input_tokens?: number;
    total_cached_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
  };
  const thought = count(value.total_thought_tokens);
  stats.usage.input += count(value.total_input_tokens);
  stats.usage.cachedInput += count(value.total_cached_tokens);
  stats.usage.output += count(value.total_output_tokens) + thought;
  stats.usage.reasoning += thought;
}
