import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_RANK_CANDIDATES, MAX_RANK_QUERY, MAX_RANK_TEXT, rankCandidates, type ContextRanker } from "./context-ranking";

const candidates = [{ title: "First", text: "one" }, { title: "Second", text: "two" }];

describe("optional context ranking", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("forwards only capped title and text pairs and preserves the score alignment", async () => {
    const rank = vi.fn<ContextRanker>().mockResolvedValue([0, 1]);
    const query = "a".repeat(MAX_RANK_QUERY - 1);
    const text = "b".repeat(MAX_RANK_TEXT - 1);
    const input = [{ id: "private-id", title: "t".repeat(300), text: text + "📌suffix" }, candidates[1]];
    expect(await rankCandidates({ query: query + "🌱suffix", rank }, input)).toEqual([0, 1]);
    expect(rank).toHaveBeenCalledExactlyOnceWith(query, [
      { title: "t".repeat(120), text },
      candidates[1],
    ], expect.any(AbortSignal));
  });

  it("does not call a ranker for an empty question, a singleton, an oversized pool or a canceled turn", async () => {
    const ranking = { query: "q", rank: vi.fn<ContextRanker>() };
    expect(await rankCandidates({ ...ranking, query: "  " }, candidates)).toBeNull();
    expect(await rankCandidates(ranking, candidates.slice(1))).toBeNull();
    expect(await rankCandidates(ranking, Array(MAX_RANK_CANDIDATES + 1).fill(candidates[0]))).toBeNull();
    expect(await rankCandidates({ ...ranking, signal: AbortSignal.abort() }, candidates)).toBeNull();
    expect(ranking.rank).not.toHaveBeenCalled();
  });

  it("discards the whole response on a missing, extra, sparse or invalid score", async () => {
    for (const scores of [null, [], [0], [0, 1, 0], Array(2), [0, -0.1], [1.01, 0], [0, NaN], [Infinity, 1], [0, "1"]]) {
      const rank = vi.fn<ContextRanker>().mockResolvedValue(scores);
      expect(await rankCandidates({ query: "q", rank }, candidates)).toBeNull();
    }
  });

  it("does not log a failure containing private text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const rank = vi.fn<ContextRanker>().mockRejectedValue(new Error("private note"));
    expect(await rankCandidates({ query: "q", rank }, candidates)).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["timeout", "abort"])("stops waiting on %s even if the ranker ignores cancellation", async (reason) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const rank = vi.fn<ContextRanker>(() => new Promise(() => {}));
    const result = rankCandidates({ query: "q", rank, signal: controller.signal }, candidates);
    expect(rank.mock.calls[0][2]?.aborted).toBe(false);
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(2_500);
    else controller.abort();
    expect(await result).toBeNull();
    expect(rank.mock.calls[0][2]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
