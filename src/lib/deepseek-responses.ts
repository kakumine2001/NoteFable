import { optionalEnv, requireEnv } from "@/lib/env";
import { msg } from "@/lib/i18n/translate";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "@/lib/tool-markup-guard";
import { fetchUpstream, type UpstreamRequestOptions } from "@/lib/upstream-fetch";
export type DeepSeekResponsesInput = {
  role: string;
  content: unknown;
};

export type DeepSeekResponsesRequest = {
  model: string;
  instructions: string;
  input: DeepSeekResponsesInput[] | string;
  reasoning?: {
    effort: string;
  };
  max_output_tokens?: number;
  stream: boolean;
};

export type DeepSeekResponsesEvent = {
  type?: string;
  delta?: string | null;
  error?: {
    message?: string | null;
  };
  response?: {
    error?: {
      message?: string | null;
    };
  };
  item?: { type?: string };
};

// DeepSeek の Responses API はモデルによって組み込み検索ツールの type が異なる：
// deepseek-v4-pro は web_search、それ以外（deepseek-flash / DeepSeek-V4.1-Flash 等）は deepseek_web_search を送る。
export function deepSeekWebSearchTool(model: string): { type: "deepseek_web_search" } | { type: "web_search" } {
  const normalized = model.trim().toLowerCase();
  return normalized === "deepseek-v4-pro" || normalized.startsWith("deepseek-v4-pro-")
    ? { type: "web_search" }
    : { type: "deepseek_web_search" };
}

export function buildDeepSeekResponsesRequest({
  model,
  instructions,
  input,
  effort,
  maxOutputTokens,
  stream,
}: {
  model: string;
  instructions: string;
  input: DeepSeekResponsesInput[] | string;
  effort?: string;
  maxOutputTokens?: number;
  stream: boolean;
}): DeepSeekResponsesRequest {
  return {
    model,
    instructions,
    input,
    ...(effort ? { reasoning: { effort } } : {}),
    ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
    stream,
  };
}

export function parseDeepSeekResponsesDeltaFromEvent(data: DeepSeekResponsesEvent) {
  if (data.type === "error" || data.type === "response.failed") {
    throw new Error(
      data.error?.message ??
        data.response?.error?.message ??
        msg("DeepSeek Responses API returned an error."),
    );
  }

  if (data.type === "response.incomplete") {
    throw new Error(msg("DeepSeek response was incomplete. Please retry."));
  }

  if (data.item?.type === "function_call" || data.item?.type === "custom_tool_call") {
    throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
  }

  // 推論差分は本文に混ぜず（途中経過として chat-activity で別に扱う）、本文差分だけを返す。
  return data.type === "response.output_text.delta" ? (data.delta ?? "") : "";
}

export function parseDeepSeekResponsesDelta(line: string) {
  return parseDeepSeekResponsesDeltaFromEvent(JSON.parse(line) as DeepSeekResponsesEvent);
}

// DeepSeek Responses API へストリームで要求し、SSE の本文を返す。失敗の扱いは OpenAI と同じ（fetchUpstream）。
export async function requestDeepSeekResponses(body: object, signal: AbortSignal, options: UpstreamRequestOptions = {}) {
  // DeepSeek-V4.1-Flash は Responses API の input_image パートを受け取れるため、
  // OpenAI と同じ入力構造をそのまま渡す。画像をテキストへ潰すと視覚入力が失われる。
  const apiKey = requireEnv("DEEPSEEK_API_KEY");
  const baseURL = optionalEnv("DEEPSEEK_BASE_URL") || "https://api.deepseek.com";
  const response = await fetchUpstream("deepseek", `${baseURL.replace(/\/$/, "")}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  }, { signal, ...options });
  if (!response.body) throw new Error(msg("DeepSeek response did not include a stream body."));
  return response.body;
}
