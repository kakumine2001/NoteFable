import {
  MAX_ROUND_RETRIES, MAX_TOOL_ROUNDS, STEP_LIMIT_MESSAGE, isNearDeadline, readToolArguments, runToolCalls, storedToolText,
  toResponsesToolOutput, withBudgetNote, type ToolCall, type ToolDefinition, type ToolRunner,
} from "@/lib/chat-tools";
import { closeQuietly, consumeSseData } from "@/lib/sse";
import { DISCARD_ACTIVITY_EVENT, retryableActivityId, scopeActivityEvent } from "@/lib/chat-activity";
import { msg } from "@/lib/i18n/translate";
import { addResponsesUsage, failureKind, noteRequestId, type AnswerStats } from "@/lib/answer-stats";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "@/lib/tool-markup-guard";
import {
  UPSTREAM_RETRY, UpstreamError, hasTimeForRetry, logUpstreamError, parseStreamEvent, sleepUnlessAborted, upstreamNetworkError, upstreamStreamError,
  type UpstreamProvider,
} from "@/lib/upstream-fetch";

type Item = Record<string, unknown>;
type ResponsesBody = { input: unknown[]; tools?: unknown[]; tool_choice?: unknown; [key: string]: unknown };
type StreamEvent = { type?: string; delta?: string; item?: Item; response?: { id?: string; output?: Item[]; usage?: unknown } };

// 自前ツールを Responses API の function ツール形式にする。OpenAI と DeepSeek で共通。
export function toResponsesTools(tools: ToolDefinition[]) {
  return tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.parameters, strict: true }));
}

function isFunctionCall(item: Item | undefined) {
  return item?.type === "function_call";
}

// OpenAI / DeepSeek の Responses ストリームを読み、function_call があれば実行して続きを要求する。
// 呼び出し側（chat route）には、従来どおり 1 本の SSE に見えるよう次の形で流す。
// - 途中ラウンドの response.completed は流さず、最後のラウンドのものだけを流す
// - function_call の項目イベントは流さず、notefable.tool の途中経過イベントに置き換える
// - ツール前後の本文が続かないよう、間に空行を入れる
// - 上流の error / response.failed は分類した利用者向けの文の error イベントにする（生のエラー文は流さない）
// store: false のため、各ラウンドの出力項目（暗号化済み推論を含む）と function_call_output を input に積んで送り直す。
// 予算：最後の 1 回（または期限が近いとき）はツール結果に注記を足し、tool_choice none でツールなしのまとめを求める。
// ラウンドの途中で一時的に失敗し、そのラウンドの本文・出典をまだ何も流していなければ、同じ本文で送り直す。
export async function createResponsesToolStream({
  body,
  request,
  runTool,
  onContext,
  checkText,
  signal,
  provider = "openai",
  deadlineAt,
  stats,
}: {
  body: ResponsesBody;
  request: (body: ResponsesBody, signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
  runTool?: ToolRunner;
  // サーバー側コンパクションの再利用用。最後の compaction 項目以降の項目を、ツール結果と組にして渡す。
  onContext?: (items: Item[]) => void;
  // 本文を流す前の検査（DeepSeek の壊れたツール記法など）。ここで例外を投げると、そのラウンドのツールは実行せずに失敗する。
  checkText?: (text: string) => void;
  signal?: AbortSignal;
  provider?: Extract<UpstreamProvider, "openai" | "deepseek">;
  // 回答の期限（epoch ms）。近づいたらツールなしのまとめに入り、送り直しもしない。
  deadlineAt?: number;
  // 回答の集計（要求・送り直し・トークン・ツールの結果）。HTTP の送り直しと要求 ID は、呼び出し側が request に渡す口で数える。
  stats?: AnswerStats;
}) {
  const abort = new AbortController();
  if (signal?.aborted) abort.abort();
  signal?.addEventListener("abort", () => abort.abort(), { once: true });
  const post = (next: ResponsesBody) => {
    if (stats) stats.requests += 1;
    return request(next, abort.signal);
  };
  let upstream = await post(body);
  const encoder = new TextEncoder();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      let answered = false;
      let separateNextText = false;
      let context: Item[] | undefined;
      let roundRetries = 0;
      // いまの要求がツールなしのまとめ（tool_choice none）か。
      let finalRequest = false;
      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          // このラウンドで受け取った内容。送り直すたびに作り直す（forward の中から書き込むので、オブジェクトにまとめる）。
          let got: { items: Item[]; output?: Item[]; completed?: string; incomplete?: boolean } = { items: [] };
          for (;;) {
            got = { items: [] };
            // このラウンドで本文・出典を画面へ流したか。流したあとの失敗は送り直さない（同じ文が 2 度出るため）。
            let visible = false;
            // この試行で流した推論・検索の途中経過の ID。送り直すときは、呼び出し側に保存から外させる（重複して残らないように）。
            const shown = new Set<string>();
            const reader = upstream.getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            const forward = (payloads: string[]) => {
              for (const payload of payloads) {
                const event = parseStreamEvent(provider, payload) as StreamEvent;
                if (event.type === "error" || event.type === "response.failed") throw upstreamStreamError(provider, event);
                if (event.type === "response.output_item.done" && event.item) got.items.push(event.item);
                if (event.type === "response.incomplete" || event.type === "response.completed") {
                  addResponsesUsage(stats, event.response?.usage);
                  noteRequestId(stats, event.response?.id);
                }
                if (event.type === "response.incomplete") got.incomplete = true;
                if (event.type === "response.completed") {
                  got.completed = payload;
                  if (Array.isArray(event.response?.output)) got.output = event.response.output;
                  continue;
                }
                // notefable.* は自前のツール実行からだけ出す。上流からの同名イベントは通さない。
                if (event.type?.startsWith("notefable.")) continue;
                // このループは custom_tool_call へ返答できない。どのモデルでもツール実行の前に失敗にする。
                if (event.item?.type === "custom_tool_call" || event.type?.startsWith("response.custom_tool_call")) {
                  throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
                }
                if (isFunctionCall(event.item) || event.type?.startsWith("response.function_call_arguments.")) continue;
                if (event.type === "response.output_text.delta" || event.type === "response.output_text.annotation.added") visible = true;
                if (event.type === "response.output_text.delta" && event.delta) {
                  if (separateNextText) checkText?.("\n\n");
                  checkText?.(event.delta);
                  if (separateNextText) send({ type: "response.output_text.delta", delta: "\n\n" });
                  separateNextText = false;
                  answered = true;
                }
                // 推論・検索の ID はラウンドと試行ごとに分ける（送り直しで外すのを、この試行の分だけにするため）。
                const activity = event as Parameters<typeof scopeActivityEvent>[0];
                const scoped = scopeActivityEvent(activity, `${round}-${roundRetries}`);
                const activityId = retryableActivityId(scoped);
                if (activityId) shown.add(activityId);
                controller.enqueue(encoder.encode(`data: ${scoped === activity ? payload : JSON.stringify(scoped)}\n\n`));
              }
            };
            try {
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
              }
              // 完了も未完了（出力の上限など）も届かずに切れた：接続の途中切断として扱い、何も流していなければ送り直す。
              if (!got.completed && !got.incomplete && !visible) {
                throw new UpstreamError({ provider, category: "network", retryable: true, raw: "stream ended before response.completed" });
              }
              break;
            } catch (error) {
              if (abort.signal.aborted) throw error;
              const failure = upstreamNetworkError(provider, error);
              if (!failure) throw error;
              const retry = !visible && failure.retryable && roundRetries < MAX_ROUND_RETRIES && hasTimeForRetry(deadlineAt, UPSTREAM_RETRY.roundBackoffMs);
              logUpstreamError(failure, { phase: "stream", round, retried: retry });
              if (!retry) throw failure;
              if (shown.size) send({ type: DISCARD_ACTIVITY_EVENT, ids: [...shown] });
              roundRetries += 1;
              if (stats) stats.retries += 1;
              await sleepUnlessAborted(UPSTREAM_RETRY.roundBackoffMs * roundRetries, abort.signal);
              upstream = await post(body);
            }
          }
          // 完了イベントがない場合（途中終了など）は、ここまでの内容だけを渡して呼び出し側に判定させる。
          const { items, output, completed } = got;
          if (!completed) return closeQuietly(controller);

          const roundItems = output?.length ? output : items;
          // response.completed の output にだけ custom_tool_call が含まれる場合も、ツール実行の前に止める。
          if (roundItems.some((item) => item.type === "custom_tool_call")) throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
          if (stats) stats.webSearches += roundItems.filter((item) => item.type === "web_search_call").length;
          const compactIndex = roundItems.findLastIndex((item) => item.type === "compaction");
          if (compactIndex >= 0) context = roundItems.slice(compactIndex);
          else context?.push(...roundItems);

          const calls: ToolCall[] = roundItems.filter(isFunctionCall).map((item) => {
            const parsed = readToolArguments(item.arguments);
            return { id: String(item.call_id), name: String(item.name), input: parsed.input, ...(parsed.error ? { argumentsError: parsed.error } : {}) };
          });
          if (!calls.length) {
            controller.enqueue(encoder.encode(`data: ${completed}\n\n`));
            if (context) onContext?.(context);
            return closeQuietly(controller);
          }
          if (!runTool) throw new Error(msg("The model requested an unavailable tool. Please retry."));
          // ツールなしのまとめでもまだツールを求めた：結果をモデルに見せられないので実行しない（文脈も保存しない）。
          if (finalRequest || round >= MAX_TOOL_ROUNDS - 1) throw new Error(STEP_LIMIT_MESSAGE);
          const ran = await runToolCalls(calls, runTool, send, { signal: abort.signal, outcomes: stats?.tools });
          if (abort.signal.aborted) return closeQuietly(controller);
          if (ran.some(run => run.finishAnswer)) {
            send({ type: "response.completed" });
            return closeQuietly(controller);
          }
          // 期限はツールを実行したあとに見る（長いツールのあとに通常の要求を始めると、期限で切られるため）。
          const wrapUp = round >= MAX_TOOL_ROUNDS - 2 || isNearDeadline(deadlineAt);
          const runs = withBudgetNote(ran, { round, wrapUp });
          const results = runs.map((run, index) => ({ type: "function_call_output", call_id: calls[index].id, output: toResponsesToolOutput(run) }));
          // 再送時に function_call だけが残らないよう、コンテキストにも結果を組で入れる。保存する文脈には予覧の画像を残さない（本文だけ）。
          context?.push(...runs.map((run, index) => ({ type: "function_call_output", call_id: calls[index].id, output: storedToolText(run) })));
          separateNextText = answered;
          // まとめの要求も tools は送り続ける（履歴の function_call を有効なままにするため）。選択だけを none にする。
          body = { ...body, ...(body.tools ? { tool_choice: wrapUp ? "none" : "auto" } : {}), input: [...body.input, ...roundItems, ...results] };
          finalRequest = wrapUp;
          upstream = await post(body);
        }
      } catch (error) {
        if (abort.signal.aborted) return closeQuietly(controller);
        abort.abort();
        if (stats) stats.failure = failureKind(error);
        send({ type: "error", error: { message: error instanceof Error ? error.message : msg("Responses stream failed.") } });
        closeQuietly(controller);
      }
    },
    cancel() { abort.abort(); },
  });
}
