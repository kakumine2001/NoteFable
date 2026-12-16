import { decisionText } from "@/lib/decision-text";
import { safeSlice } from "@/lib/page-ai/clip";

// Only the caller knows whether this turn may use a ranker. The provider sees
// no row IDs, scores from other providers, project instructions or tool state.
export type ContextRanker = (
  query: string,
  candidates: readonly { title: string; text: string }[],
  signal?: AbortSignal,
) => Promise<readonly number[] | null>;

export type ContextRanking = { query: string; rank: ContextRanker; signal?: AbortSignal };

export const MAX_RANK_CANDIDATES = 24;
export const MAX_RANK_TEXT = 400;
export const MAX_RANK_QUERY = 1_000;
const MAX_RANK_TITLE = 120;
const RANK_TIMEOUT_MS = 900;

// Bound optional work even for a DB read or ranker that ignores cancellation.
// Never log an error here: it can include private material.
export async function tryRanking<T>(
  signal: AbortSignal | undefined, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (signal?.aborted) return null;
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const canceled = Promise.withResolvers<null>();
  const stop = () => canceled.resolve(null);
  combined.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([run(combined), canceled.promise]);
    return combined.aborted ? null : result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    combined.removeEventListener("abort", stop);
  }
}

export async function rankCandidates(
  { query, rank, signal }: ContextRanking,
  candidates: readonly { title: string; text: string }[],
): Promise<readonly number[] | null> {
  const question = safeSlice(decisionText(query).trim(), MAX_RANK_QUERY);
  const count = candidates.length;
  if (!question || count < 2 || count > MAX_RANK_CANDIDATES) return null;
  return tryRanking(signal, RANK_TIMEOUT_MS, async (combined) => {
    const excerpts = candidates.map(({ title, text }) => ({
      title: safeSlice(decisionText(title), MAX_RANK_TITLE),
      text: safeSlice(decisionText(text), MAX_RANK_TEXT),
    }));
    const scores = await rank(question, excerpts, combined);
    if (!Array.isArray(scores) || scores.length !== count) return null;
    // for...of also checks holes in a sparse array.
    for (const score of scores) {
      if (!Number.isFinite(score) || score < 0 || score > 1) return null;
    }
    return scores;
  });
}
