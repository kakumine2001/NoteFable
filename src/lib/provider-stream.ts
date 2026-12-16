import { DISCARD_ACTIVITY_EVENT, retryableActivityId } from "@/lib/chat-activity";
import type { ToolBudget } from "@/lib/tool-budget";
import type { AnswerStats } from "@/lib/answer-stats";
import { MAX_ROUND_RETRIES } from "@/lib/chat-tools";
import {
  UPSTREAM_RETRY, UpstreamError, hasTimeForRetry, logUpstreamError, parseStreamEvent, sleepUnlessAborted,
  upstreamNetworkError, type UpstreamProvider,
} from "@/lib/upstream-fetch";

// Providers use JSON over SSE. Only Claude has an idle timeout (it sends pings).
async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, idleMs?: number) {
  if (idleMs === undefined) return reader.read();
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

// Return true from forward at the first terminal event. Never wait for the proxy
// to close the connection or feed trailing events into an already finished turn.
export async function readProviderStream<T>(
  provider: UpstreamProvider,
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  forward: (event: T) => boolean | void,
  idleMs?: number,
) {
  if (!body) throw new UpstreamError({ provider, category: "network", retryable: true, raw: "missing stream body" });
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let line = "";
  let skipLF = false;
  const data: string[] = [];
  const dispatch = () => {
    if (!data.length) return;
    const payload = data.join("\n").trim();
    data.length = 0;
    if (payload === "[DONE]") return true;
    if (payload) return forward(parseStreamEvent(provider, payload) as T);
  };
  const consume = (value: string) => {
    if (!value) return dispatch();
    if (!value.startsWith("data:")) return;
    const part = value.slice(5).trim();
    // Some proxies send a single LF between whole JSON objects. A line
    // ending in } can also close just a nested object in a multiline event.
    if (!data.length && part.startsWith("{") && part.endsWith("}")) {
      let event;
      try { event = parseStreamEvent(provider, part); } catch { /* wait for the record boundary */ }
      if (event) return forward(event as T);
    }
    data.push(part);
  };

  try {
    signal.throwIfAborted();
    for (;;) {
      const chunk = await readChunk(reader, idleMs).catch(error => {
        if (signal.aborted || error instanceof UpstreamError) throw error;
        throw new UpstreamError({ provider, category: "network", retryable: true, raw: "stream read failed" });
      });
      signal.throwIfAborted();
      if (chunk.done) {
        consume(line + decoder.decode());
        dispatch();
        return;
      }
      // Split only new bytes. Re-scanning the growing line on every chunk is
      // quadratic on long responses (especially the final full output event).
      let text = decoder.decode(chunk.value, { stream: true });
      if (!text) continue;
      if (skipLF && text.startsWith("\n")) text = text.slice(1);
      skipLF = text.endsWith("\r");
      const lines = text.split(/\r\n|[\r\n]/);
      for (let i = 0; i < lines.length - 1; i++) {
        if (consume(line + lines[i])) return;
        line = "";
      }
      line += lines[lines.length - 1];
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

// All providers share the per-answer retry budget. A delayed timer can consume
// the reserve even if the original estimate fit, so check again after waiting.
export async function retryProviderRound(
  provider: UpstreamProvider, error: unknown,
  { signal, visible, round, roundRetries, deadlineAt, requestId, shown, send }: {
    signal: AbortSignal; visible: boolean; round: number; roundRetries: number; deadlineAt?: number; requestId?: string;
    shown: Set<string>; send: (event: object) => void;
  },
) {
  if (signal.aborted) throw error;
  const failure = upstreamNetworkError(provider, error);
  if (!failure) throw error;
  const wait = UPSTREAM_RETRY.roundBackoffMs * (roundRetries + 1);
  const retry = !visible && failure.retryable && roundRetries < MAX_ROUND_RETRIES && hasTimeForRetry(deadlineAt, wait);
  logUpstreamError(failure, { phase: "stream", round, retried: retry, requestId: requestId ?? failure.requestId });
  if (!retry) throw failure;
  if (shown.size) send({ type: DISCARD_ACTIVITY_EVENT, ids: [...shown] });
  await sleepUnlessAborted(wait, signal);
  signal.throwIfAborted();
  if (!hasTimeForRetry(deadlineAt)) throw failure;
}

// The first request is opened before handing a stream to the route. Reuse it
// once, then time each continuation from the start of its HTTP request. Only
// a complete provider round can reach the tool executor.
export function providerRounds<ResponseType>({
  provider, initial, request, signal, send, deadlineAt, budget, stats,
}: {
  provider: UpstreamProvider;
  initial: ResponseType;
  request: (signal: AbortSignal) => Promise<ResponseType>;
  signal: AbortSignal;
  send: (event: object) => void;
  deadlineAt?: number;
  budget: ToolBudget;
  stats?: AnswerStats;
}) {
  let first: ResponseType | undefined = initial;
  let round = -1;
  let retries = 0;
  let attempts = 0;
  return async function read<T>(
    parse: (response: ResponseType, attempt: {
      signal: AbortSignal; id: string; scope: string; emit: (event: object) => void; requestId?: string;
    }) => Promise<T>,
    redirect?: () => void,
  ): Promise<T> {
    round++;
    for (;;) {
      signal.throwIfAborted();
      const shown = new Set<string>();
      const completedSearches = new Set<string>();
      let visible = false;
      let received = false;
      const until = redirect ? budget.interruptAt : undefined;
      const cutoff = new AbortController();
      const local = until === undefined ? signal : AbortSignal.any([signal, cutoff.signal]);
      const timer = until === undefined ? undefined : setTimeout(() => cutoff.abort(), Math.max(0, until - Date.now()));
      const scope = `${round}-${attempts}`;
      const attempt = {
        signal: local, scope, id: attempts ? scope : String(round), requestId: undefined as string | undefined,
        emit(event: object) {
          const { type, item } = event as { type?: string; item?: { type?: string; id?: string } };
          if (type === "response.output_item.done" && item?.type === "web_search_call") {
            completedSearches.add(item.id ?? String(completedSearches.size));
          }
          if (type === "response.output_text.delta" || type === "response.output_text.annotation.added") {
            visible = true;
            clearTimeout(timer);
          }
          const id = retryableActivityId(event as Parameters<typeof retryableActivityId>[0]);
          if (id) shown.add(id);
          send(event);
        },
      };
      try {
        const response = first ?? await request(local);
        first = undefined;
        received = true;
        if (response instanceof Response) attempt.requestId = response.headers.get("request-id") ?? response.headers.get("x-goog-request-id") ?? undefined;
        return await parse(response, attempt);
      } catch (error) {
        clearTimeout(timer);
        if (signal.aborted) throw error;
        // Successful rounds report native usage in the provider adapter.
        // A failed or interrupted stream may already have spent searches.
        budget.recordSearches(completedSearches.size, stats);
        if (cutoff.signal.aborted && !visible && redirect) {
          // No output or native tool side effect was delivered. Replay only
          // the last complete exchange, now asking for submission or an answer.
          if (shown.size) send({ type: DISCARD_ACTIVITY_EVENT, ids: [...shown] });
          budget.interrupt();
          redirect();
        } else {
          // HTTP errors already went through fetchUpstream's retry policy.
          if (!received || budget.searchLimit) throw error;
          await retryProviderRound(provider, error, {
            signal, visible, round, roundRetries: retries, deadlineAt, requestId: attempt.requestId, shown, send,
          });
          retries++;
          if (stats) stats.retries++;
        }
        attempts++;
      } finally {
        clearTimeout(timer);
      }
    }
  };
}
