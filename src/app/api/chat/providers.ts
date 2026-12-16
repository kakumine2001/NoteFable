import { buildAnthropicRequest, createAnthropicStream } from "@/lib/anthropic-messages";
import { buildGeminiRequest, createGeminiStream } from "@/lib/gemini-interactions";
import { serializeCompaction } from "@/lib/chat-compaction";
import { createResponsesToolStream, toResponsesTools } from "@/lib/responses-tool-loop";
import { MAX_WEB_SEARCHES_PER_REQUEST, type ToolDefinition, type ToolRunner } from "@/lib/chat-tools";
import type { ModelOption, ReasoningEffort } from "@/lib/models";
import { ToolMarkupGuard } from "@/lib/tool-markup-guard";
import type { ToolBudget } from "@/lib/tool-budget";
import { upstreamHooks, type AnswerStats } from "@/lib/answer-stats";
import {
  buildDeepSeekResponsesRequest,
  deepSeekWebSearchTool,
  requestDeepSeekResponses,
} from "@/lib/deepseek-responses";
import { openaiShortKey, requestOpenAIResponses } from "@/lib/openai-responses";
import type { WebSearchMode } from "@/lib/web-search";

export type ResponsesStreamRequest = {
  model: string;
  instructions: string;
  input: unknown[];
  context_management?: { type: "compaction" }[];
  reasoning: {
    effort: string;
    summary?: "auto";
  };
  tools?: unknown[];
  tool_choice?: "auto" | "required" | { type: "allowed_tools"; mode: "required"; tools: { type: "web_search" }[] };
  include?: ("web_search_call.action.sources" | "reasoning.encrypted_content")[];
  // 1 回の応答で使える組み込みツール（Web 検索）の呼び出し回数の上限。function ツールには数えない。
  max_tool_calls?: number;
  // 同じ会話の要求を同じキャッシュへ寄せるためのキー（会話の ID）。
  prompt_cache_key?: string;
  safety_identifier: string;
  store: false;
  stream: true;
};

export function buildOpenAIResponsesRequest({
  model,
  instructions,
  input,
  restoredItems,
  supportsCompaction,
  reasoning,
  webSearchMode,
  pageTools,
  userId,
  sessionId,
}: {
  model: string;
  instructions: string;
  input: { role: string; content: unknown }[];
  restoredItems: Record<string, unknown>[];
  supportsCompaction: boolean;
  reasoning: ReasoningEffort;
  webSearchMode: WebSearchMode;
  pageTools: ToolDefinition[];
  userId: string;
  sessionId: string;
}): ResponsesStreamRequest {
  return {
    model,
    instructions,
    input: [...restoredItems, ...input],
    ...(supportsCompaction ? { context_management: [{ type: "compaction" as const }] } : {}),
    reasoning: {
      effort: reasoning,
      // 推論要約は途中経過の表示に使う。推論しない none では求めない。
      ...(reasoning !== "none" ? { summary: "auto" as const } : {}),
    },
    safety_identifier: openaiShortKey(userId),
    // 同じ会話の要求を同じキャッシュへ寄せる（会話の ID は利用者を特定しない。OpenAI の 64 文字上限を超える場合は SHA-256 に畳む）。
    prompt_cache_key: openaiShortKey(sessionId),
    include: ["reasoning.encrypted_content", ...(webSearchMode !== "off" ? ["web_search_call.action.sources" as const] : [])],
    ...(webSearchMode !== "off" || pageTools.length
      ? {
          tools: [...(webSearchMode !== "off" ? [{ type: "web_search" }] : []), ...toResponsesTools(pageTools)],
          ...(webSearchMode !== "off" ? { max_tool_calls: MAX_WEB_SEARCHES_PER_REQUEST } : {}),
          // force は Web 検索を必須にする。Pages ツールだけで required を満たさないよう、許可ツールを検索に絞る。
          tool_choice: webSearchMode !== "force" ? "auto" as const
            : pageTools.length ? { type: "allowed_tools" as const, mode: "required" as const, tools: [{ type: "web_search" as const }] }
            : "required" as const,
        }
      : {}),
    store: false,
    stream: true,
  } satisfies ResponsesStreamRequest;
}

export type OpenProviderStreamOptions = {
  modelOption: ModelOption;
  upstreamModel: string;
  instructions: string;
  input: { role: string; content: unknown }[];
  inputWithTail: { role: string; content: unknown }[];
  tail: string;
  reasoning: ReasoningEffort;
  webSearchMode: WebSearchMode;
  pageTools: ToolDefinition[];
  restoredItems: Record<string, unknown>[];
  coveredMessageIds: string[];
  userId: string;
  sessionId: string;
  runTool: ToolRunner | undefined;
  signal: AbortSignal;
  deadlineAt: number;
  stats: AnswerStats;
  budget?: ToolBudget;
  onProviderContext: (providerContext: string) => void;
};

// モデルに対応するプロバイダーの上流ストリームを開く。最初の HTTP 応答が返るまで await される。
export function openProviderStream({
  modelOption,
  upstreamModel,
  instructions,
  input,
  inputWithTail,
  tail,
  reasoning,
  webSearchMode,
  pageTools,
  restoredItems,
  coveredMessageIds,
  userId,
  sessionId,
  runTool,
  signal,
  deadlineAt,
  stats, budget,
  onProviderContext,
}: OpenProviderStreamOptions): Promise<ReadableStream<Uint8Array>> {
  if (modelOption.provider === "anthropic") {
    return createAnthropicStream(
      buildAnthropicRequest({
        model: upstreamModel,
        instructions,
        input,
        effort: reasoning,
        webSearchMode,
        // 出力上限はモデルごと。指定のないモデルは Haiku の値を使う。
        maxTokens: modelOption.tokenLimits?.maxOutputTokens,
        compaction: modelOption.supportsCompaction,
        compactAt: modelOption.tokenLimits?.compactAt,
        nativeContext: restoredItems,
        customTools: pageTools,
        cache: true,
        turnNote: tail,
        userId,
      }),
      (items) => { onProviderContext(serializeCompaction("anthropic", upstreamModel, items, coveredMessageIds)); },
      runTool,
      signal,
      { deadlineAt, stats, budget },
    );
  }
  if (modelOption.provider === "gemini") {
    return createGeminiStream(
      buildGeminiRequest({
        model: upstreamModel,
        instructions,
        input: inputWithTail,
        effort: reasoning,
        webSearchMode,
        customTools: pageTools,
        stream: true,
      }),
      runTool,
      signal,
      { deadlineAt, stats, budget },
    );
  }
  if (modelOption.provider === "deepseek") {
    // DeepSeek の壊れたツール記法は、同じラウンドのツール（編集案の保存・自動適用など）が動く前にループの中で止める。
    // route 側の guard は本文の保留・末尾の判定にそのまま使う（どちらも同じ順に本文を見る）。
    const deepSeekDetector = new ToolMarkupGuard();
    return createResponsesToolStream({
      body: {
        ...buildDeepSeekResponsesRequest({ model: upstreamModel, instructions, input: inputWithTail, effort: reasoning, stream: true }),
        input: inputWithTail,
        ...(webSearchMode !== "off" || pageTools.length
          ? {
              tools: [...(webSearchMode !== "off" ? [deepSeekWebSearchTool(upstreamModel)] : []), ...toResponsesTools(pageTools)],
              // DeepSeek のサーバー検索ツールは tool_choice での強制指定を受け付けないため auto を使う。
              tool_choice: "auto",
            }
          : {}),
      },
      request: (body, reqSignal) => requestDeepSeekResponses(body, reqSignal, { deadlineAt, ...upstreamHooks(stats) }),
      runTool,
      checkText: (text) => { deepSeekDetector.push(text); },
      signal,
      provider: "deepseek",
      deadlineAt,
      stats, budget,
    });
  }
  return createResponsesToolStream({
    body: buildOpenAIResponsesRequest({
      model: upstreamModel,
      instructions,
      input: inputWithTail,
      restoredItems,
      supportsCompaction: modelOption.supportsCompaction,
      reasoning,
      webSearchMode,
      pageTools,
      userId,
      sessionId,
    }),
    request: (body, reqSignal) => requestOpenAIResponses(body, reqSignal, { deadlineAt, ...upstreamHooks(stats) }),
    runTool,
    onContext: (items) => { onProviderContext(serializeCompaction("openai", upstreamModel, items, coveredMessageIds)); },
    signal,
    provider: "openai",
    deadlineAt,
    stats, budget,
  });
}
