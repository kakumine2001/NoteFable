import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dropPrefetchedProposalContent,
  fetchProposalContent,
  prefetchProposalContent,
  PROPOSAL_CONTENT_PREFETCH_TTL_MS,
  resetProposalContentPrefetchForTests,
  takePrefetchedProposalContent,
} from "@/lib/proposal-content-prefetch";

describe("proposal content prefetch", () => {
  let calls: string[];

  beforeEach(() => {
    calls = [];
    resetProposalContentPrefetchForTests();
    vi.useFakeTimers();
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("missing")) return new Response("{}", { status: 404 });
      return Response.json({ side: url.endsWith("before") ? "before" : "after" });
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("fetches both sides once and hands each result out exactly once", async () => {
    prefetchProposalContent("p 1");
    prefetchProposalContent("p 1");
    expect(calls).toEqual(["/api/proposals/p%201/content?side=before", "/api/proposals/p%201/content?side=after"]);
    await expect(takePrefetchedProposalContent("p 1", "after")).resolves.toEqual({ payload: { side: "after" }, status: 200 });
    expect(takePrefetchedProposalContent("p 1", "after")).toBeNull();
    await expect(takePrefetchedProposalContent("p 1", "before")).resolves.toEqual({ payload: { side: "before" }, status: 200 });
    expect(takePrefetchedProposalContent("other", "before")).toBeNull();
  });

  it("does not hand out stale results, and forgets results of a preview closed before it showed", async () => {
    prefetchProposalContent("p1");
    vi.advanceTimersByTime(PROPOSAL_CONTENT_PREFETCH_TTL_MS);
    expect(takePrefetchedProposalContent("p1", "before")).toBeNull();
    // 古い控えは次の先読みで取り直す。
    prefetchProposalContent("p2");
    dropPrefetchedProposalContent("p2");
    expect(takePrefetchedProposalContent("p2", "before")).toBeNull();
    expect(takePrefetchedProposalContent("p2", "after")).toBeNull();
    prefetchProposalContent("p1");
    expect(calls.filter((url) => url.includes("/p1/"))).toHaveLength(4);
  });

  it("keeps the status of failed reads so the preview can tell a missing proposal from a network error", async () => {
    await expect(fetchProposalContent("missing", "before")).resolves.toEqual({ payload: null, status: 404 });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
    await expect(fetchProposalContent("p1", "after")).resolves.toEqual({ payload: null, status: 0 });
  });

  it("does not cache failed requests while the preview chunk waits for reconnection", () => {
    vi.stubGlobal("navigator", { onLine: false });
    prefetchProposalContent("p1");
    expect(calls).toEqual([]);
    expect(takePrefetchedProposalContent("p1", "after")).toBeNull();
  });

  it("does nothing on the server", () => {
    vi.stubGlobal("window", undefined);
    prefetchProposalContent("p1");
    expect(calls).toEqual([]);
  });
});
