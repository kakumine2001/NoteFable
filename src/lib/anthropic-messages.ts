import { createHash } from "node:crypto";
import { optionalEnv, requireEnv } from "@/lib/env";
import { closeQuietly, consumeSseData } from "@/lib/sse";
import { DISCARD_ACTIVITY_EVENT, retryableActivityId } from "@/lib/chat-activity";
import { ANTHROPIC_HAIKU_LIMITS, type ReasoningEffort } from "@/lib/models";
import type { WebSearchMode } from "@/lib/web-search";
import {
  MAX_ROUND_RETRIES, MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER, MAX_WEB_SEARCHES_PER_REQUEST, STEP_LIMIT_MESSAGE, isNearDeadline, readToolArguments, runToolCalls, storedToolText,
  toAnthropicToolContent, withBudgetNote, type ToolCall, type ToolDefinition, type ToolRunner,
} from "@/lib/chat-tools";
import { msg, fmt } from "@/lib/i18n/translate";
import { addAnthropicUsage, failureKind, mergeAnthropicUsage, upstreamHooks, type AnswerStats, type AnthropicUsage } from "@/lib/answer-stats";
import {
  UPSTREAM_RETRY, UpstreamError, fetchUpstream, hasTimeForRetry, logUpstreamError, parseStreamEvent, sleepUnlessAborted, upstreamNetworkError,
  upstreamStreamError, type UpstreamRequestOptions,
} from "@/lib/upstream-fetch";

type Block = {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  citations?: unknown[];
  [key: string]: unknown;
};
type Message = { role: "user" | "assistant"; content: Block[] };
type Input = { role: string; content: unknown };

// The shared history uses Responses input parts. Translate only at the provider boundary.
// 中身の無い回答（古い保存形式・本文の無い回答）は送らずに飛ばす。中身の無い発言（user）は入力の誤りなので失敗にする。
export function toAnthropicMessages(input: Input[]): Message[] {
  return input.flatMap((message) => {
    const role = message.role === "assistant" ? "assistant" : "user";
    const parts = typeof message.content === "string"
      ? [{ type: "input_text", text: message.content }]
      : message.content;
    if (!Array.isArray(parts)) throw new Error("Invalid Claude message content.");
    const content: Block[] = parts.filter((part) => !((part.type === "input_text" || part.type === "output_text") && typeof part.text === "string" && !part.text.trim())).map((part) => {
      if ((part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
        return { type: "text", text: part.text };
      }
      if (part.type === "input_image" && typeof part.image_url === "string") {
        const match = part.image_url.match(/^data:(image\/(?:png|jpeg|webp));base64,([\s\S]+)$/);
        if (!match || role !== "user") throw new Error("Invalid Claude image input.");
        return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
      }
      throw new Error("Unsupported Claude input part.");
    });
    if (!content.length) {
      if (role === "assistant") return [];
      throw new Error("Claude message has no text or image content.");
    }
    return [{ role, content }];
  });
}

// metadata.user_id に送る利用者の ID。Anthropic には中身の分からない値（利用者 ID の SHA-256）だけを渡す。
export function anthropicUserId(userId: string) {
  return createHash("sha256").update(`notefable:${userId}`).digest("hex");
}

export function buildAnthropicRequest({ model, instructions, input, effort, webSearchMode = "off", stream = true, maxTokens = ANTHROPIC_HAIKU_LIMITS.maxOutputTokens, compaction = false, compactAt, nativeContext = [], customTools = [], cache = false, turnNote, userId }: {
  model: string;
  instructions: string;
  input: Input[];
  effort: ReasoningEffort;
  webSearchMode?: WebSearchMode;
  stream?: boolean;
  maxTokens?: number;
  compaction?: boolean;
  // 圧縮を始める入力トークン数（未指定なら API の既定）。
  compactAt?: number;
  nativeContext?: Record<string, unknown>[];
  customTools?: ToolDefinition[];
  // 会話の続きで同じ prefix を再送するリクエストだけ有効にする。単発のタイトル生成では書き込み料金が無駄になる。
  cache?: boolean;
  // 今回の発言の末尾にだけ付ける注記（時刻など、毎回変わる）。次の送信の履歴には入らないので、その手前にもキャッシュの区切りを置く。
  turnNote?: string;
  // 要求した利用者（metadata.user_id に、ハッシュにして送る。不正利用の調査に Anthropic が使う）。
  userId?: string;
}) {
  if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new Error("Unsupported Claude effort.");
  }
  const tools = [
    // 1 ターンで検索できる回数を抑える（pause_turn と tool_result の続きも同じターン。超えた分は結果の代わりに max_uses_exceeded が返り、課金されない）。
    ...(webSearchMode !== "off" ? [{ type: "web_search_20250305", name: "web_search", max_uses: MAX_WEB_SEARCHES_PER_REQUEST }] : []),
    ...customTools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
  ];
  const messages = [...nativeContext as Message[], ...toAnthropicMessages(input)];
  const last = messages.at(-1);
  if (turnNote && last?.role === "user") {
    const blocks = [...last.content];
    // 区切りは注記の手前の最後のブロックに置く。次の送信ではここまでが同じ prefix になり、キャッシュから読める。
    if (cache && blocks.length) blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
    messages[messages.length - 1] = { role: "user", content: [...blocks, { type: "text", text: turnNote }] };
  }
  return {
    model,
    system: instructions,
    messages,
    max_tokens: maxTokens,
    ...(userId ? { metadata: { user_id: anthropicUserId(userId) } } : {}),
    // 自動キャッシュ: 最後のブロックに breakpoint を置き、ツールループの次ラウンドや次の発言で前回までの prefix を読む。
    ...(cache ? { cache_control: { type: "ephemeral" } } : {}),
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort },
    ...(compaction ? { context_management: { edits: [{ type: "compact_20260112", ...(compactAt ? { trigger: { type: "input_tokens", value: compactAt } } : {}) }] } } : {}),
    ...(tools.length ? {
      tools,
      tool_choice: webSearchMode === "force" ? { type: "tool", name: "web_search" } : { type: "auto" },
    } : {}),
    stream,
  };
}

// Messages API の URL。ANTHROPIC_BASE_URL は公式 SDK と同じく /v1 なし（https://api.anthropic.com）でも、
// /v1 付きでも受け付ける。末尾が /v1 でなければ補う。
export function anthropicMessagesUrl(base = optionalEnv("ANTHROPIC_BASE_URL")) {
  return (base?.trim() || "https://api.anthropic.com").replace(/\/+$/, "").replace(/(?:\/v1)?$/, "/v1/messages");
}

export async function requestAnthropic(body: object, signal?: AbortSignal, options: UpstreamRequestOptions = {}) {
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, "utf8") > 32_000_000) throw new Error(msg("Claude's request is too large. Remove images or start a new chat."));
  return fetchUpstream("anthropic", anthropicMessagesUrl(), {
    method: "POST",
    headers: {
      "x-api-key": requireEnv("ANTHROPIC_API_KEY"),
      "anthropic-version": "2023-06-01",
      ...("context_management" in body ? { "anthropic-beta": "compact-2026-01-12" } : {}),
      "Content-Type": "application/json",
    },
    body: serialized,
  }, { signal, ...options });
}

export function extractAnthropicText(data: { content?: Block[] }) {
  return (data.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}

type Event = {
  type: string;
  index?: number;
  content_block?: Block;
  delta?: { type?: string; text?: string; content?: string; thinking?: string; signature?: string; partial_json?: string; citation?: { type?: string; url?: string; title?: string }; stop_reason?: string; stop_details?: { category?: string | null } | null };
  error?: { type?: string; message?: string };
  // message_start の message.usage と、message_delta の usage（どちらも累計）。
  message?: { usage?: AnthropicUsage };
  usage?: AnthropicUsage;
};

// Preserve native blocks for pause_turn continuation, while exposing only text, summaries and citations.
export class AnthropicStreamTurn {
  constructor(private readonly turnId = "0") {}
  blocks: Block[] = [];
  completed = false;
  stopReason = "";
  // 断られた（refusal）ときの分類。ログにだけ書く。
  refusalCategory?: string;
  // 引数が JSON として読めなかった tool_use（id → パーサーの説明）。tool_use 自体は {} の入力のまま送り返す。
  argumentErrors = new Map<string, string>();
  // この要求のトークン数（ログの集計用）。
  usage: AnthropicUsage = {};
  private inputs = new Map<number, string>();

  push(event: Event): object[] {
    // 途中のエラー（overloaded_error・api_error など）は分類して投げる。一時的なものはループがラウンドを送り直す。
    if (event.type === "error") throw upstreamStreamError("anthropic", event);
    const index = event.index ?? 0;
    const output: object[] = [];
    if (event.type === "message_start") this.usage = mergeAnthropicUsage(this.usage, event.message?.usage);
    if (event.type === "content_block_start" && event.content_block) {
      const block = structuredClone(event.content_block);
      this.blocks[index] = block;
      if (block.type === "text" && block.text) output.push({ type: "response.output_text.delta", delta: block.text });
      if (block.type === "server_tool_use" && block.name === "web_search") {
        output.push({ type: "response.output_item.added", item: { type: "web_search_call", id: block.id } });
      }
      if (block.type === "web_search_tool_result") {
        if (!Array.isArray(block.content)) {
          const code = (block.content as { error_code?: unknown } | null)?.error_code;
          output.push({
            type: "response.reasoning_summary_text.delta", item_id: `claude-search-error-${this.turnId}-${index}`,
            delta: code === "max_uses_exceeded"
              ? "Reached the web search limit for this step; the answer uses the results found so far."
              : "Web search was unavailable; this answer may lack current verification.",
          });
        }
        const tool = this.blocks.find((item) => item?.id === block.tool_use_id);
        output.push({ type: "response.output_item.done", item: {
          type: "web_search_call", id: block.tool_use_id,
          action: { type: "search", query: (tool?.input as { query?: string } | undefined)?.query, sources: Array.isArray(block.content) ? block.content : [] },
        } });
      }
    }
    const block = this.blocks[index];
    if (event.type === "content_block_delta" && block) {
      const delta = event.delta;
      if (delta?.type === "text_delta" && block.type === "text") {
        block.text = (block.text ?? "") + (delta.text ?? "");
        output.push({ type: "response.output_text.delta", delta: delta.text ?? "" });
      } else if (delta?.type === "compaction_delta" && block.type === "compaction") {
        block.content = (typeof block.content === "string" ? block.content : "") + (delta.content ?? "");
      } else if (delta?.type === "thinking_delta" && block.type === "thinking") {
        block.thinking = (block.thinking ?? "") + (delta.thinking ?? "");
        output.push({ type: "response.reasoning_summary_text.delta", item_id: `claude-thinking-${this.turnId}-${index}`, delta: delta.thinking ?? "" });
      } else if (delta?.type === "signature_delta") {
        block.signature = (block.signature ?? "") + (delta.signature ?? "");
      } else if (delta?.type === "input_json_delta") {
        this.inputs.set(index, (this.inputs.get(index) ?? "") + (delta.partial_json ?? ""));
      } else if (delta?.type === "citations_delta" && delta.citation) {
        block.citations = [...(block.citations ?? []), delta.citation];
        output.push({ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: delta.citation.url, title: delta.citation.title } });
      }
    }
    if (event.type === "content_block_stop" && block && this.inputs.has(index)) {
      const parsed = readToolArguments(this.inputs.get(index));
      block.input = parsed.input;
      if (parsed.error && typeof block.id === "string") this.argumentErrors.set(block.id, parsed.error);
    }
    if (event.type === "message_delta") {
      this.usage = mergeAnthropicUsage(this.usage, event.usage);
      this.stopReason = event.delta?.stop_reason ?? this.stopReason;
      if (event.delta?.stop_details?.category) this.refusalCategory = event.delta.stop_details.category;
    }
    if (event.type === "message_stop") {
      // 安全上の判断で断られた：同じ依頼は送り直しても断られるので「もう一度」とは言わない。
      if (this.stopReason === "refusal") {
        throw new UpstreamError({ provider: "anthropic", category: "refusal", retryable: false, type: "refusal", code: this.refusalCategory });
      }
      if (this.stopReason === "model_context_window_exceeded") {
        throw new UpstreamError({ provider: "anthropic", category: "context_too_long", retryable: false, type: this.stopReason });
      }
      if (!["end_turn", "stop_sequence", "pause_turn", "tool_use"].includes(this.stopReason)) {
        throw new UpstreamError({
          provider: "anthropic", category: this.stopReason === "max_tokens" ? "output_limit" : "unknown", retryable: false, type: this.stopReason || undefined,
          message: fmt("Claude response stopped: {reason}. Please retry.", { reason: this.stopReason || "unknown reason" }),
        });
      }
      this.completed = true;
    }
    return output;
  }

  finish() {
    // message_stop の前に切れた（接続の途中切断など）。本文をまだ流していなければ、ループが送り直す。
    if (!this.completed) {
      throw new UpstreamError({
        provider: "anthropic", category: "network", retryable: true, raw: "stream ended before message_stop",
        message: msg("Claude stream ended before completion. Please retry."),
      });
    }
  }
}

// Anthropic は生成中も ping を送るので、これだけ何も届かなければ止まったとみなし、そのラウンドを失敗にする（送り直せる）。
// OpenAI / DeepSeek は長い推論の間に黙ることがあるので、こちらだけに使う。
export const ANTHROPIC_IDLE_TIMEOUT_MS = 90_000;

export type AnthropicStreamOptions = {
  // 回答の期限（epoch ms）。近づいたらツールなしのまとめに入り、送り直しもしない。
  deadlineAt?: number;
  idleTimeoutMs?: number;
  // 回答の集計（要求・送り直し・トークン・ツールの結果）。ループが書き込み、呼び出し側がログに書く。
  stats?: AnswerStats;
};

// 次の chunk を読む。idleMs のあいだ何も届かなければ、一時的な失敗（timeout）として投げる。
async function readWithIdleTimeout(reader: ReadableStreamDefaultReader<Uint8Array>, idleMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new UpstreamError({ provider: "anthropic", category: "timeout", retryable: true, raw: `no data for ${idleMs} ms` })), idleMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 中断した pause_turn の最後に、結果がまだ無いサーバーツール（検索）の呼び出しが残っているか。
// 残っているときは、続きの要求でサーバーがそれを実行するので、ツールを禁止しない。
function hasPendingServerTool(content: Block[]) {
  const done = new Set(content.filter((block) => typeof block.tool_use_id === "string").map((block) => block.tool_use_id));
  return content.some((block) => block.type === "server_tool_use" && !done.has(block.id));
}

// Convert Messages SSE to the existing frontend contract. Continue long server-tool turns unchanged,
// and run NoteFable's own tools (tool_use) through runTool before asking Claude to continue.
// 予算：最後の 1 回（または期限が近いとき）はツール結果に注記を足し、tool_choice none でツールなしのまとめを求める。
// ラウンドの途中で一時的に失敗し、そのラウンドの本文・出典をまだ何も流していなければ、新しいターンとして同じ本文で送り直す。
export async function createAnthropicStream(
  body: ReturnType<typeof buildAnthropicRequest>,
  onContext?: (items: Record<string, unknown>[]) => void,
  runTool?: ToolRunner,
  signal?: AbortSignal,
  { deadlineAt, idleTimeoutMs = ANTHROPIC_IDLE_TIMEOUT_MS, stats }: AnthropicStreamOptions = {},
) {
  const abort = new AbortController();
  // クライアントの切断でも、上流リクエストとツールループを止める。
  if (signal?.aborted) abort.abort();
  signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const request = () => {
    if (stats) stats.requests += 1;
    return requestAnthropic(body, abort.signal, { deadlineAt, ...upstreamHooks(stats) });
  };
  let response = await request();
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        let answerText = "";
        let compactedContext: Message[] | undefined;
        let separateNextText = false;
        let roundRetries = 0;
        // いまの要求がツールなしのまとめ（tool_choice none）か。
        let finalRequest = false;
        // この回答で行った Web 検索の回数（上限に達したら、検索の続き（pause_turn）をツールなしのまとめにする）。
        let webSearches = 0;
        const send = (event: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        for (let attempt = 0; attempt < MAX_TOOL_ROUNDS; attempt++) {
          let turn!: AnthropicStreamTurn;
          for (;;) {
            // 送り直すたびに新しいターンにする（推論の要約は新しい ID で出し直し、前の分に続けない）。
            turn = new AnthropicStreamTurn(roundRetries ? `${attempt}-${roundRetries}` : String(attempt));
            // このラウンドで本文・出典を画面へ流したか。流したあとの失敗は送り直さない（同じ文が 2 度出るため）。
            let visible = false;
            // この試行で流した推論・検索の途中経過の ID。送り直すときは、呼び出し側に保存から外させる（重複して残らないように）。
            const shown = new Set<string>();
            try {
              if (!response.body) throw new Error(msg("Anthropic response has no stream body."));
              const reader = response.body.getReader();
              const decoder = new TextDecoder();
              let buffer = "";
              const forward = (payloads: string[]) => {
                for (const payload of payloads) {
                  for (const event of turn.push(parseStreamEvent("anthropic", payload) as Event)) {
                    const type = (event as { type?: string }).type;
                    if (type === "response.output_text.delta" || type === "response.output_text.annotation.added") visible = true;
                    if (type === "response.output_text.delta") {
                      // Text written before a tool call and the answer after it must not run together.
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
                  const chunk = await readWithIdleTimeout(reader, idleTimeoutMs);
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
                // 途中で失敗した要求の分も、上流は数えている。
                addAnthropicUsage(stats, turn.usage);
              }
              turn.finish();
              break;
            } catch (error) {
              if (abort.signal.aborted) throw error;
              const failure = upstreamNetworkError("anthropic", error);
              if (!failure) throw error;
              const retry = !visible && failure.retryable && roundRetries < MAX_ROUND_RETRIES && hasTimeForRetry(deadlineAt, UPSTREAM_RETRY.roundBackoffMs);
              logUpstreamError(failure, { phase: "stream", round: attempt, retried: retry, requestId: response.headers.get("request-id") ?? undefined });
              if (!retry) throw failure;
              if (shown.size) send({ type: DISCARD_ACTIVITY_EVENT, ids: [...shown] });
              roundRetries += 1;
              if (stats) stats.retries += 1;
              await sleepUnlessAborted(UPSTREAM_RETRY.roundBackoffMs * roundRetries, abort.signal);
              response = await request();
            }
          }
          webSearches += turn.blocks.filter((block) => block?.type === "server_tool_use" && block.name === "web_search").length;
          if (stats) stats.webSearches = webSearches;
          const compactIndex = turn.blocks.findLastIndex((block) => block?.type === "compaction");
          const reusable = turn.blocks.slice(compactIndex >= 0 ? compactIndex : 0)
            .filter((block) => block.type !== "thinking" && block.type !== "redacted_thinking" && (block.type !== "text" || block.text?.trim()));
          if (compactIndex >= 0) compactedContext = [{ role: "assistant", content: reusable }];
          else if (compactedContext && reusable.length) compactedContext.push({ role: "assistant", content: reusable });
          const content = turn.blocks.filter((block) => block.type !== "text" || block.text?.trim());
          if (turn.stopReason === "tool_use") {
            const calls: ToolCall[] = turn.blocks.filter((block) => block?.type === "tool_use").map((block) => {
              const argumentsError = turn.argumentErrors.get(String(block.id));
              return { id: String(block.id), name: String(block.name), input: block.input ?? {}, ...(argumentsError ? { argumentsError } : {}) };
            });
            if (!runTool || !calls.length) throw new Error(msg("Claude requested an unavailable tool. Please retry."));
            // ツールなしのまとめでもまだツールを求めた：結果をモデルに見せられないので実行しない（文脈も保存しない）。
            if (finalRequest || attempt >= MAX_TOOL_ROUNDS - 1) throw new Error(STEP_LIMIT_MESSAGE);
            const ran = await runToolCalls(calls, runTool, send, { signal: abort.signal, outcomes: stats?.tools });
            if (abort.signal.aborted) return closeQuietly(controller);
            if (ran.some(run => run.finishAnswer)) {
              send({ type: "response.completed" });
              return closeQuietly(controller);
            }
            // 期限はツールを実行したあとに見る（長いツールのあとに通常の要求を始めると、期限で切られるため）。
            const wrapUp = attempt >= MAX_TOOL_ROUNDS - 2 || isNearDeadline(deadlineAt);
            const runs = withBudgetNote(ran, { round: attempt, wrapUp });
            const toolMessage: Message = { role: "user", content: runs.map((run, index) => ({
              type: "tool_result", tool_use_id: calls[index].id, content: toAnthropicToolContent(run), ...(run.isError ? { is_error: true } : {}),
            })) };
            // A replayed tool_use must be followed by its tool_result, so keep the pair in the checkpoint (text only: preview images are not stored).
            compactedContext?.push({ role: "user", content: runs.map((run, index) => ({
              type: "tool_result", tool_use_id: calls[index].id, content: storedToolText(run), ...(run.isError ? { is_error: true } : {}),
            })) });
            separateNextText = Boolean(answerText.trim());
            // まとめの要求も tools は送り続ける（履歴の tool_use を有効なままにするため）。選択だけを none にする。
            // tool_choice を変えると messages のキャッシュは読めず、履歴を書き込み料金で 1 度書き直す（回答ごとに最大 1 回、承知の上）。
            body = { ...body, tool_choice: { type: wrapUp ? "none" : "auto" }, messages: [...body.messages, { role: "assistant", content }, toolMessage] };
            finalRequest = wrapUp;
            response = await request();
            continue;
          }
          if (turn.stopReason !== "pause_turn") {
            // 本文が空かどうか（編集案だけの回答を含む）は、提案の有無を知っている呼び出し側（chat route）が決める。
            if (compactedContext) onContext?.(compactedContext);
            controller.enqueue(encoder.encode('data: {"type":"response.completed"}\n\n'));
            controller.close();
            return;
          }
          if (finalRequest || attempt >= MAX_TOOL_ROUNDS - 1) throw new Error(STEP_LIMIT_MESSAGE);
          // 検索の続き（pause_turn）でも、最後の 1 回と、回答の検索回数が上限に達したあとはツールなしのまとめにする。ただし結果待ちの検索が残っていれば、
          // サーバーがそれを実行できるよう選択は変えない（その要求でも終わらなければ、上の行で失敗にする）。
          const wrapUp = (attempt >= MAX_TOOL_ROUNDS - 2 || isNearDeadline(deadlineAt) || webSearches >= MAX_WEB_SEARCHES_PER_ANSWER) && !hasPendingServerTool(content);
          body = { ...body, ...(body.tools ? { tool_choice: { type: wrapUp ? "none" : "auto" } } : {}), messages: [...body.messages, { role: "assistant", content }] };
          finalRequest = wrapUp;
          response = await request();
        }
      } catch (error) {
        if (abort.signal.aborted) return closeQuietly(controller);
        abort.abort();
        if (stats) stats.failure = failureKind(error);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "error", error: { message: error instanceof Error ? error.message : msg("Anthropic stream failed.") } })}\n\n`));
        controller.close();
      }
    },
    cancel() { abort.abort(); },
  });
}
