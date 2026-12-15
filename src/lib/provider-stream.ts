import { DISCARD_ACTIVITY_EVENT } from "@/lib/chat-activity";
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
