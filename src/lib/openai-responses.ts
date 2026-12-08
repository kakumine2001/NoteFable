import { createHash } from "node:crypto";
import { optionalEnv, requireEnv } from "@/lib/env";
import { msg } from "@/lib/i18n/translate";
import { stringifyJsonForProxy } from "@/lib/proxy-json";
import { fetchUpstream, type UpstreamRequestOptions } from "@/lib/upstream-fetch";

// OpenAI Responses API の prompt_cache_key・safety_identifier は最大 64 文字。
// 64 バイト以下（通常の cuid 等）はそのまま送り、超える ID だけ SHA-256（64 桁の 16 進数）へ畳む。
export function openaiShortKey(value: string): string {
  return Buffer.byteLength(value, "utf8") <= 64 ? value : createHash("sha256").update(value).digest("hex");
}

// OpenAI Responses API へストリームで要求し、SSE の本文を返す。
// 一時的な失敗（429・5xx・接続の切断）は fetchUpstream が待ってから送り直し、それ以外は分類した UpstreamError を投げる。
export async function requestOpenAIResponses(body: object, signal: AbortSignal, options: UpstreamRequestOptions = {}) {
  // OpenAI API キーは必須。未設定なら requireEnv が明示的なエラーにする。
  const apiKey = requireEnv("OPENAI_API_KEY");
  // OPENAI_BASE_URL があればプロキシや互換 API を使い、なければ公式 API を使う。
  const baseURL = optionalEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1";
  const response = await fetchUpstream("openai", `${baseURL.replace(/\/$/, "")}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: stringifyJsonForProxy(body),
  }, { signal, ...options });
  if (!response.body) throw new Error(msg("OpenAI response did not include a stream body."));
  return response.body;
}
