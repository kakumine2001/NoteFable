import { optionalEnv, requireEnv } from "@/lib/env";
import { closeQuietly, consumeSseData } from "@/lib/sse";
import { DISCARD_ACTIVITY_EVENT, retryableActivityId } from "@/lib/chat-activity";
import type { ReasoningEffort } from "@/lib/models";
import type { WebSearchMode } from "@/lib/web-search";
import {
  MAX_ROUND_RETRIES, MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER, STEP_LIMIT_MESSAGE, isNearDeadline, readToolArguments, runToolCalls,
  toGeminiToolResult, withBudgetNote, type ToolCall, type ToolDefinition, type ToolRunner,
} from "@/lib/chat-tools";
import { msg } from "@/lib/i18n/translate";
import { addGeminiUsage, failureKind, noteRequestId, upstreamHooks, type AnswerStats } from "@/lib/answer-stats";
import {
  UPSTREAM_RETRY, UpstreamError, fetchUpstream, hasTimeForRetry, logUpstreamError, parseStreamEvent, sleepUnlessAborted,
  upstreamNetworkError, upstreamStreamError, type UpstreamRequestOptions,
} from "@/lib/upstream-fetch";

// Gemini Interactions API（POST /v1/interactions、store: false）への要求・ストリーム解析・ツールループ。
// 上流の step.start / step.delta / step.stop / interaction.completed を、フロントエンド・chat route 共通の
// Responses SSE 契約へ変換して流す（anthropic-messages.ts と同じ境界）。

type ContentBlock = {
  type: string;
  text?: string;
  mime_type?: string;
  data?: string;
  annotations?: unknown[];
  [key: string]: unknown;
};

export type GeminiStep = {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: unknown;
  signature?: string;
  summary?: ContentBlock[];
  content?: ContentBlock[];
  result?: unknown;
  is_error?: boolean;
  search_type?: string;
  [key: string]: unknown;
};

type Input = { role: string; content: unknown };

type GeminiUsage = {
  total_input_tokens?: number;
  total_cached_tokens?: number;
  total_output_tokens?: number;
  total_thought_tokens?: number;
  grounding_tool_count?: { type?: string; count?: number }[];
};

type GeminiStreamEvent = {
  event_type?: string;
  type?: string;
  index?: number;
  step?: GeminiStep;
  delta?: {
    type?: string;
    text?: string;
    signature?: string;
    arguments?: unknown;
    content?: { type?: string; text?: string };
    annotations?: { type?: string; url?: string; title?: string }[];
    result?: unknown;
    is_error?: boolean;
  };
  interaction?: {
    id?: string;
    status?: string;
    usage?: GeminiUsage;
    error?: { code?: string | number; status?: string; message?: string };
  };
  error?: { code?: string | number; status?: string; message?: string };
};

const SUPPORTED_EFFORTS = new Set<ReasoningEffort>(["minimal", "low", "medium", "high", "xhigh"]);

// 共通の履歴（Responses 形式の input_text / output_text / input_image）を Interactions API の Step 配列へ変換する。
// 中身の無い回答（assistant）は飛ばし、中身の無い発言（user）は入力の誤りとして失敗にする。
export function toGeminiSteps(input: Input[]): GeminiStep[] {
  return input.flatMap((message) => {
    const isAssistant = message.role === "assistant";
    const parts = typeof message.content === "string"
      ? [{ type: "input_text", text: message.content }]
      : message.content;
    if (!Array.isArray(parts)) throw new Error("Invalid Gemini message content.");
    const content: ContentBlock[] = parts
      .filter((part) => !((part.type === "input_text" || part.type === "output_text") && typeof part.text === "string" && !part.text.trim()))
      .map((part) => {
        if ((part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
          return { type: "text", text: part.text };
        }
        if (part.type === "input_image" && typeof part.image_url === "string") {
          const match = part.image_url.match(/^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/);
          if (!match || isAssistant) throw new Error("Invalid Gemini image input.");
          return { type: "image", mime_type: match[1], data: match[2] };
        }
        throw new Error("Unsupported Gemini input part.");
      });
    if (!content.length) {
      if (isAssistant) return [];
      throw new Error("Gemini message has no text or image content.");
    }
    return [{ type: isAssistant ? "model_output" : "user_input", content }];
  });
}

// Interactions API の URL。GEMINI_BASE_URL はバージョンなし（https://generativelanguage.googleapis.com）でも、
// /v1・/v1beta・/v1alpha などバージョン付きでも受け付ける。
export function geminiInteractionsUrl(base = optionalEnv("GEMINI_BASE_URL")) {
  const trimmed = (base?.trim() || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  if (/\/v\d+[a-z0-9]*$/i.test(trimmed)) return `${trimmed}/interactions`;
  return `${trimmed}/v1/interactions`;
}

export type GeminiRequestBody = {
  model: string;
  system_instruction: string;
  input: GeminiStep[];
  generation_config: {
    thinking_level: ReasoningEffort;
    thinking_summaries?: "auto";
    max_output_tokens?: number;
    tool_choice?: "auto" | "none";
  };
  tools?: Record<string, unknown>[];
  store: false;
  stream: boolean;
};

export function buildGeminiRequest({
  model,
  instructions,
  input,
  effort,
  webSearchMode = "off",
  stream = true,
  maxOutputTokens,
  customTools = [],
}: {
  model: string;
  instructions: string;
  input: Input[];
  effort: ReasoningEffort;
  webSearchMode?: WebSearchMode;
  stream?: boolean;
  maxOutputTokens?: number;
  customTools?: ToolDefinition[];
}): GeminiRequestBody {
  if (!SUPPORTED_EFFORTS.has(effort)) {
    throw new Error("Unsupported Gemini effort.");
  }
  const tools: Record<string, unknown>[] = [
    ...(webSearchMode !== "off" ? [{ type: "google_search" }] : []),
    ...customTools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  ];
  return {
    model,
    system_instruction: instructions,
    input: toGeminiSteps(input),
    generation_config: {
      thinking_level: effort,
      // 思考要約はチャット時の途中経過表示に使う。非ストリームのタイトル・単発生成では要求しない。
      ...(stream ? { thinking_summaries: "auto" as const } : {}),
      ...(maxOutputTokens ? { max_output_tokens: maxOutputTokens } : {}),
      // Gemini の allowed_tools は組み込み google_search を受け付けないため、auto / force ともに auto を送る。
      ...(tools.length ? { tool_choice: "auto" as const } : {}),
    },
    ...(tools.length ? { tools } : {}),
    store: false,
    stream,
  };
}

export async function requestGemini(body: GeminiRequestBody, signal?: AbortSignal, options: UpstreamRequestOptions = {}) {
  return fetchUpstream("gemini", geminiInteractionsUrl(), {
    method: "POST",
    headers: {
      "x-goog-api-key": requireEnv("GEMINI_API_KEY"),
      "Content-Type": "application/json",
      ...(body.stream ? { Accept: "text/event-stream" } : {}),
    },
    body: JSON.stringify(body),
  }, { signal, ...options });
}

export function extractGeminiText(data: { steps?: GeminiStep[] }) {
  return (data.steps ?? [])
    .filter((step) => step.type === "model_output")
    .flatMap((step) => (Array.isArray(step.content) ? step.content : []))
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("");
}

function appendTextContent(step: GeminiStep, delta: string) {
  const content = Array.isArray(step.content) ? step.content : [];
  step.content = content;
  const last = content.at(-1);
  if (last?.type === "text" && typeof last.text === "string") {
    last.text += delta;
  } else {
    content.push({ type: "text", text: delta });
  }
}

// 1 回の Gemini Interactions SSE ストリームを解析し、共通 SSE イベントへ変換すると同時に
// ステートレス続行に必要なネイティブ Step（thought の signature や検索結果の signature を含む）を組み立てる。
export class GeminiStreamTurn {
  constructor(private readonly turnId = "0") {}
  steps: (GeminiStep | undefined)[] = [];
  completed = false;
  status = "";
  interactionId?: string;
  usage?: GeminiUsage;
  argumentErrors = new Map<string, string>();
  private argStrings = new Map<number, string>();
  private searchActivityIds = new Map<string, string>();

  push(event: GeminiStreamEvent): object[] {
    const eventType = event.event_type ?? event.type ?? "";
    if (eventType === "error") throw upstreamStreamError("gemini", event);
    const output: object[] = [];

    if (eventType === "interaction.created") {
      if (typeof event.interaction?.id === "string") this.interactionId = event.interaction.id;
      return output;
    }

    const index = event.index ?? 0;
    if (eventType === "step.start" && event.step) {
      const step = structuredClone(event.step);
      if (step.type === "function_call" && (typeof step.id !== "string" || !step.id)) {
        step.id = `gcall-${this.turnId}-${index}`;
      }
      this.steps[index] = step;
      if (step.type === "google_search_call") {
        const activityId = `gemini-search-${this.turnId}-${index}`;
        if (typeof step.id === "string" && step.id) this.searchActivityIds.set(step.id, activityId);
        output.push({ type: "response.output_item.added", item: { type: "web_search_call", id: activityId } });
      } else if (step.type === "thought" && Array.isArray(step.summary)) {
        for (const part of step.summary) {
          if (part?.type === "text" && typeof part.text === "string" && part.text) {
            output.push({ type: "response.reasoning_summary_text.delta", item_id: `gemini-thought-${this.turnId}-${index}`, delta: part.text });
          }
        }
      } else if (step.type === "model_output" && Array.isArray(step.content)) {
        for (const part of step.content) {
          if (part?.type === "text" && typeof part.text === "string" && part.text) {
            output.push({ type: "response.output_text.delta", delta: part.text });
          }
        }
      }
      return output;
    }

    const step = this.steps[index];
    if (eventType === "step.delta" && step && event.delta) {
      const delta = event.delta;
      if (delta.type === "text" && typeof delta.text === "string") {
        appendTextContent(step, delta.text);
        if (delta.text) output.push({ type: "response.output_text.delta", delta: delta.text });
      } else if (delta.type === "text_annotation_delta" && Array.isArray(delta.annotations)) {
        for (const annotation of delta.annotations) {
          if (annotation?.type === "url_citation" && typeof annotation.url === "string" && annotation.url) {
            output.push({
              type: "response.output_text.annotation.added",
              annotation: {
                type: "url_citation",
                url: annotation.url,
                ...(typeof annotation.title === "string" ? { title: annotation.title } : {}),
              },
            });
          }
        }
      } else if (delta.type === "thought_summary") {
        const text = delta.content?.type === "text" && typeof delta.content.text === "string" ? delta.content.text : "";
        if (text) {
          step.summary = [...(step.summary ?? []), { type: "text", text }];
          output.push({ type: "response.reasoning_summary_text.delta", item_id: `gemini-thought-${this.turnId}-${index}`, delta: text });
        }
      } else if (delta.type === "thought_signature" && typeof delta.signature === "string") {
        step.signature = delta.signature;
      } else if (delta.type === "google_search_call") {
        if (typeof delta.signature === "string" && delta.signature) step.signature = delta.signature;
        if (delta.arguments && typeof delta.arguments === "object") step.arguments = delta.arguments;
      } else if (delta.type === "google_search_result") {
        if (typeof delta.signature === "string" && delta.signature) step.signature = delta.signature;
        if (delta.result !== undefined) step.result = delta.result;
        if (typeof delta.is_error === "boolean") step.is_error = delta.is_error;
      } else if (delta.type === "arguments_delta" && typeof delta.arguments === "string") {
        if (typeof delta.signature === "string" && delta.signature) step.signature = delta.signature;
        this.argStrings.set(index, (this.argStrings.get(index) ?? "") + delta.arguments);
      }
      return output;
    }

    if (eventType === "step.stop" && step) {
      if (step.type === "function_call") {
        if (this.argStrings.has(index)) {
          const parsed = readToolArguments(this.argStrings.get(index));
          step.arguments = parsed.input;
          if (parsed.error && typeof step.id === "string") this.argumentErrors.set(step.id, parsed.error);
        } else if (typeof step.arguments === "string") {
          const parsed = readToolArguments(step.arguments);
          step.arguments = parsed.input;
          if (parsed.error && typeof step.id === "string") this.argumentErrors.set(step.id, parsed.error);
        } else if (!step.arguments || typeof step.arguments !== "object" || Array.isArray(step.arguments)) {
          step.arguments = {};
        }
      } else if (step.type === "google_search_result") {
        const callId = typeof step.call_id === "string" ? step.call_id : "";
        const activityId = (callId && this.searchActivityIds.get(callId)) || `gemini-search-${this.turnId}-${index}`;
        const call = this.steps.find((item) => item?.type === "google_search_call" && item.id === callId);
        const rawQueries = (call?.arguments as { queries?: unknown } | undefined)?.queries;
        const queries = Array.isArray(rawQueries) ? rawQueries.filter((q): q is string => typeof q === "string") : [];
        const sources = Array.isArray(step.result)
          ? step.result
              .map((item) => (item && typeof item === "object" && typeof (item as { url?: unknown }).url === "string" ? (item as { url: string }).url : null))
              .filter((url): url is string => Boolean(url))
              .map((url) => ({ type: "url", url }))
          : [];
        output.push({
          type: "response.output_item.done",
          item: {
            type: "web_search_call",
            id: activityId,
            ...(step.is_error ? { status: "failed" } : { action: { type: "search", queries, sources } }),
          },
        });
      }
      return output;
    }

    if (eventType === "interaction.completed") {
      if (typeof event.interaction?.id === "string") this.interactionId = event.interaction.id;
      if (event.interaction?.usage) this.usage = event.interaction.usage;
      this.status = event.interaction?.status ?? "";
      if (this.status === "failed" || this.status === "cancelled") {
        throw upstreamStreamError("gemini", event.interaction?.error ? { error: event.interaction.error } : { type: this.status });
      }
      if (this.status === "incomplete") {
        throw new UpstreamError({
          provider: "gemini",
          category: "output_limit",
          retryable: false,
          type: "incomplete",
          message: msg("Response stream ended before completion. Please retry."),
        });
      }
      if (this.status !== "completed" && this.status !== "requires_action") {
        throw new UpstreamError({
          provider: "gemini",
          category: "unknown",
          retryable: false,
          type: this.status || undefined,
          raw: `Gemini interaction ended with status ${this.status || "unknown"}`,
        });
      }
      this.completed = true;
    }

    return output;
  }

  finish() {
    if (!this.completed) {
      throw new UpstreamError({
        provider: "gemini",
        category: "network",
        retryable: true,
        raw: "stream ended before interaction.completed",
        message: msg("Response stream ended before completion. Please retry."),
      });
    }
  }

  // 次ラウンドへステートレス再送する Step 一覧（空の model_output は除く）。
  replaySteps(): GeminiStep[] {
    return this.steps.filter((step): step is GeminiStep => {
      if (!step) return false;
      if (step.type === "model_output") {
        return Array.isArray(step.content) && step.content.some((part) => part.type !== "text" || Boolean(part.text?.trim()));
      }
      return true;
    });
  }

  functionCalls(): ToolCall[] {
    return this.steps
      .filter((step): step is GeminiStep => step?.type === "function_call" && typeof step.id === "string" && typeof step.name === "string")
      .map((step) => {
        const argumentsError = this.argumentErrors.get(step.id!);
        return {
          id: step.id!,
          name: step.name!,
          input: step.arguments ?? {},
          ...(argumentsError ? { argumentsError } : {}),
        };
      });
  }

  webSearchCount(): number {
    const grounding = this.usage?.grounding_tool_count;
    if (Array.isArray(grounding)) {
      const total = grounding
        .filter((item) => item?.type === "google_search" && typeof item.count === "number" && item.count > 0)
        .reduce((sum, item) => sum + item.count!, 0);
      if (total > 0) return total;
    }
    return this.steps.filter((step) => step?.type === "google_search_call").length;
  }
}

export type GeminiStreamOptions = {
  deadlineAt?: number;
  stats?: AnswerStats;
};

// Gemini Interactions ストリームを読み、function_call があれば実行してステートレスに続行する。
// 予算・送り直し・途中経過の破棄は Anthropic / Responses のツールループと同じ規則に従う。
export async function createGeminiStream(
  initialBody: GeminiRequestBody,
  runTool?: ToolRunner,
  signal?: AbortSignal,
  { deadlineAt, stats }: GeminiStreamOptions = {},
) {
  let body = initialBody;
  const abort = new AbortController();
  if (signal?.aborted) abort.abort();
  signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const request = () => {
    if (stats) stats.requests += 1;
    return requestGemini(body, abort.signal, { deadlineAt, ...upstreamHooks(stats) });
  };
  let response = await request();
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      try {
        let answerText = "";
        let separateNextText = false;
        let roundRetries = 0;
        let finalRequest = false;
        let webSearches = 0;

        for (let attempt = 0; attempt < MAX_TOOL_ROUNDS; attempt++) {
          let turn!: GeminiStreamTurn;
          for (;;) {
            turn = new GeminiStreamTurn(roundRetries ? `${attempt}-${roundRetries}` : String(attempt));
            let visible = false;
            const shown = new Set<string>();
            try {
              if (!response.body) throw new Error(msg("Response stream ended before completion. Please retry."));
              const reader = response.body.getReader();
              const decoder = new TextDecoder();
              let buffer = "";
              const forward = (payloads: string[]) => {
                for (const payload of payloads) {
                  for (const event of turn.push(parseStreamEvent("gemini", payload) as GeminiStreamEvent)) {
                    const type = (event as { type?: string }).type;
                    if (type === "response.output_text.delta" || type === "response.output_text.annotation.added") visible = true;
                    if (type === "response.output_text.delta") {
                      if (separateNextText) {
                        send({ type: "response.output_text.delta", delta: "\n\n" });
                        answerText += "\n\n";
                        separateNextText = false;
                      }
                      answerText += (event as { delta: string }).delta;
                    }
                    const activityId = retryableActivityId(event as Parameters<typeof retryableActivityId>[0]);
                    if (activityId) shown.add(activityId);
                    send(event);
                  }
                }
              };
              try {
                while (true) {
                  const chunk = await reader.read();
                  if (chunk.done) break;
                  buffer += decoder.decode(chunk.value, { stream: true });
                  const batch = consumeSseData(buffer);
                  buffer = batch.remainder;
                  forward(batch.data);
                }
                forward(consumeSseData(buffer + decoder.decode(), true).data);
              } finally {
                await reader.cancel().catch(() => {});
                reader.releaseLock();
                addGeminiUsage(stats, turn.usage);
                noteRequestId(stats, turn.interactionId);
              }
              turn.finish();
              break;
            } catch (error) {
              if (abort.signal.aborted) throw error;
              const failure = upstreamNetworkError("gemini", error);
              if (!failure) throw error;
              const retry = !visible && failure.retryable && roundRetries < MAX_ROUND_RETRIES && hasTimeForRetry(deadlineAt, UPSTREAM_RETRY.roundBackoffMs);
              logUpstreamError(failure, {
                phase: "stream",
                round: attempt,
                retried: retry,
                requestId: turn.interactionId ?? response.headers.get("x-goog-request-id") ?? undefined,
              });
              if (!retry) throw failure;
              if (shown.size) send({ type: DISCARD_ACTIVITY_EVENT, ids: [...shown] });
              roundRetries += 1;
              if (stats) stats.retries += 1;
              await sleepUnlessAborted(UPSTREAM_RETRY.roundBackoffMs * roundRetries, abort.signal);
              response = await request();
            }
          }

          webSearches += turn.webSearchCount();
          if (stats) stats.webSearches = webSearches;
          const calls = turn.functionCalls();
          if (!calls.length) {
            if (turn.status === "requires_action") {
              throw new UpstreamError({ provider: "gemini", category: "unknown", retryable: false, type: "requires_action", raw: "requires_action without function_call" });
            }
            send({ type: "response.completed" });
            return closeQuietly(controller);
          }
          if (!runTool) throw new Error(msg("The model requested an unavailable tool. Please retry."));
          if (finalRequest || attempt >= MAX_TOOL_ROUNDS - 1) throw new Error(STEP_LIMIT_MESSAGE);

          const ran = await runToolCalls(calls, runTool, send, { signal: abort.signal, outcomes: stats?.tools });
          if (abort.signal.aborted) return closeQuietly(controller);
          if (ran.some(run => run.finishAnswer)) {
            send({ type: "response.completed" });
            return closeQuietly(controller);
          }
          const wrapUp = attempt >= MAX_TOOL_ROUNDS - 2 || isNearDeadline(deadlineAt) || webSearches >= MAX_WEB_SEARCHES_PER_ANSWER;
          const runs = withBudgetNote(ran, { round: attempt, wrapUp });
          const results: GeminiStep[] = runs.map((run, idx) => ({
            type: "function_result",
            call_id: calls[idx].id,
            name: calls[idx].name,
            result: toGeminiToolResult(run),
            ...(run.isError ? { is_error: true } : {}),
          }));

          separateNextText = Boolean(answerText.trim());
          body = {
            ...body,
            generation_config: {
              ...body.generation_config,
              ...(body.tools?.length ? { tool_choice: wrapUp ? "none" : "auto" } : {}),
            },
            input: [...body.input, ...turn.replaySteps(), ...results],
          };
          finalRequest = wrapUp;
          response = await request();
        }
      } catch (error) {
        if (abort.signal.aborted) return closeQuietly(controller);
        abort.abort();
        if (stats) stats.failure = failureKind(error);
        send({ type: "error", error: { message: error instanceof Error ? error.message : msg("The AI service returned an error. Please try again.") } });
        closeQuietly(controller);
      }
    },
    cancel() { abort.abort(); },
  });
}
