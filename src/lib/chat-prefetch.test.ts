import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitWithAbort,
  canCommitChatPrefetch,
  canStartChatPrefetch,
  CHAT_PREFETCH_HOVER_DELAY_MS,
  createChatPrefetchCoordinator,
  IDLE_CHAT_PREFETCH_LIMIT,
  orderSessionsForPrefetch,
  selectIdleChatPrefetchIds,
  selectTopChatSessionIds,
  type ChatPrefetchFetchResult,
  type PrefetchableSession,
} from "./chat-prefetch";

function session(
  id: string,
  {
    pinned = false,
    position = 0,
    updatedAt = "2026-12-01T00:00:00.000Z",
  }: Partial<Omit<PrefetchableSession, "id">> = {},
): PrefetchableSession {
  return { id, pinned, position, updatedAt };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("chat-prefetch pure policy", () => {
  it("orders sessions like the sidebar: pinned first, then position asc, then updatedAt desc", () => {
    const list = [
      session("old", { updatedAt: "2026-12-01T01:00:00.000Z" }),
      session("newest", { updatedAt: "2026-12-03T01:00:00.000Z" }),
      session("pinned-late", { pinned: true, position: 1, updatedAt: "2026-12-04T01:00:00.000Z" }),
      session("pinned-first", { pinned: true, position: 0, updatedAt: "2026-12-01T01:00:00.000Z" }),
      session("mid", { updatedAt: "2026-12-02T01:00:00.000Z" }),
    ];

    expect(orderSessionsForPrefetch(list).map((item) => item.id)).toEqual([
      "pinned-first",
      "pinned-late",
      "newest",
      "mid",
      "old",
    ]);
  });

  it("picks only the top 3 deduplicated sessions in list order and skips cached (including empty), active, busy, and inflight ones", () => {
    const list = [
      session("s1", { updatedAt: "2026-12-05T00:00:00.000Z" }),
      session("s1", { updatedAt: "2026-12-05T00:00:00.000Z" }),
      session("s2", { updatedAt: "2026-12-04T00:00:00.000Z" }),
      session("s3", { updatedAt: "2026-12-03T00:00:00.000Z" }),
      session("s4", { updatedAt: "2026-12-02T00:00:00.000Z" }),
    ];

    expect(selectTopChatSessionIds(list)).toEqual(["s1", "s2", "s3"]);
    expect(IDLE_CHAT_PREFETCH_LIMIT).toBe(3);

    // s1 is cached with an empty array (counts as a hit), s2 is eligible, s3 is active.
    // s4 must NOT be pulled in beyond the top 3 window.
    expect(
      selectIdleChatPrefetchIds(list, {
        activeSessionId: "s3",
        cachedSessionIds: { s1: [] },
        busySessionIds: new Set(),
        inflightSessionIds: new Set(),
      }),
    ).toEqual(["s2"]);

    // Skips busy and inflight sessions too.
    expect(
      selectIdleChatPrefetchIds(list, {
        activeSessionId: null,
        cachedSessionIds: new Set(),
        busySessionIds: new Set(["s1"]),
        inflightSessionIds: new Set(["s2"]),
      }),
    ).toEqual(["s3"]);
  });

  it("enforces start guard rules including concurrency limit and list membership", () => {
    const base = {
      sessionIdsInList: new Set(["s1", "s2"]),
      activeSessionId: null as string | null,
      cachedSessionIds: {} as Record<string, unknown>,
      busySessionIds: new Set<string>(),
      inflightSessionIds: new Set<string>(),
      maxConcurrent: 2,
    };

    expect(canStartChatPrefetch("s1", base)).toBe(true);
    expect(canStartChatPrefetch("", base)).toBe(false);
    expect(canStartChatPrefetch("missing", base)).toBe(false);
    expect(canStartChatPrefetch("s1", { ...base, activeSessionId: "s1" })).toBe(false);
    expect(canStartChatPrefetch("s1", { ...base, cachedSessionIds: { s1: [] } })).toBe(false);
    expect(canStartChatPrefetch("s1", { ...base, busySessionIds: new Set(["s1"]) })).toBe(false);
    expect(canStartChatPrefetch("s1", { ...base, inflightSessionIds: new Set(["s1"]) })).toBe(false);
    expect(canStartChatPrefetch("s1", { ...base, inflightSessionIds: new Set(["a", "b"]) })).toBe(false);
  });

  it("enforces write guard: requires matching identity revision, still in list, no cache entry, not busy, and not active", () => {
    const valid = {
      sessionId: "s1",
      startedIdentityRevision: 2,
      currentIdentityRevision: 2,
      sessionIdsInList: new Set(["s1", "s2"]),
      activeSessionId: null as string | null,
      hasCacheEntry: false,
      isBusy: false,
    };

    expect(canCommitChatPrefetch(valid)).toBe(true);
    expect(canCommitChatPrefetch({ ...valid, currentIdentityRevision: 3 })).toBe(false);
    expect(canCommitChatPrefetch({ ...valid, sessionIdsInList: new Set(["s2"]) })).toBe(false);
    expect(canCommitChatPrefetch({ ...valid, hasCacheEntry: true })).toBe(false);
    expect(canCommitChatPrefetch({ ...valid, isBusy: true })).toBe(false);
    expect(canCommitChatPrefetch({ ...valid, activeSessionId: "s1" })).toBe(false);
  });

  it("awaitWithAbort resolves to null immediately when caller signal aborts without disturbing the underlying promise", async () => {
    const d = deferred<string[]>();
    const caller = new AbortController();
    const wait = awaitWithAbort(d.promise, caller.signal);
    caller.abort();
    await expect(wait).resolves.toBeNull();
    d.resolve(["m1"]);
    await expect(d.promise).resolves.toEqual(["m1"]);
  });
});

describe("createChatPrefetchCoordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs idle prefetch sequentially (one at a time) for top 3 sessions and commits silently into cache", async () => {
    const sessions = [
      session("s1", { updatedAt: "2026-12-04T00:00:00.000Z" }),
      session("s2", { updatedAt: "2026-12-03T00:00:00.000Z" }),
      session("s3", { updatedAt: "2026-12-02T00:00:00.000Z" }),
      session("s4", { updatedAt: "2026-12-01T00:00:00.000Z" }),
    ];
    const cache: Record<string, string[]> = {};
    const started: string[] = [];
    const gates: Record<string, ReturnType<typeof deferred<ChatPrefetchFetchResult<string>>>> = {
      s1: deferred(),
      s2: deferred(),
      s3: deferred(),
    };
    let runIdle: (() => void) | null = null;

    const coordinator = createChatPrefetchCoordinator<string>({
      fetchMessages: (id) => {
        started.push(id);
        return gates[id].promise;
      },
      getSessions: () => sessions,
      getActiveSessionId: () => null,
      hasCacheEntry: (id) => Object.prototype.hasOwnProperty.call(cache, id),
      isBusy: () => false,
      commitCache: (id, messages) => {
        cache[id] = messages;
      },
      getIdentityRevision: () => 1,
      hasEstablishedIdentity: () => true,
      isDataSaver: () => false,
      isTouchPrimary: () => false,
      scheduleIdle: (task) => {
        runIdle = task;
        return () => {
          runIdle = null;
        };
      },
    });

    coordinator.scheduleIdle(sessions);
    expect(started).toEqual([]);

    runIdle!();
    await Promise.resolve();
    expect(started).toEqual(["s1"]);
    expect(coordinator.isInflight("s1")).toBe(true);

    gates.s1.resolve(["m1"]);
    await vi.waitFor(() => expect(started).toEqual(["s1", "s2"]));
    expect(cache.s1).toEqual(["m1"]);

    // s2 returns empty array: still cached as a valid hit.
    gates.s2.resolve([]);
    await vi.waitFor(() => expect(started).toEqual(["s1", "s2", "s3"]));
    expect(cache.s2).toEqual([]);

    // s3 fails silently: leaves cache untouched, does not pull in s4.
    gates.s3.resolve(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(Object.prototype.hasOwnProperty.call(cache, "s3")).toBe(false);
    expect(started).toEqual(["s1", "s2", "s3"]);
  });

  it("debounces pointer hover, cancels on pointer leave, runs immediately on focus, and skips touch or data saver", async () => {
    const sessions = [session("s1"), session("s2")];
    const cache: Record<string, string[]> = {};
    const started: string[] = [];
    let touch = false;
    let dataSaver = false;

    const coordinator = createChatPrefetchCoordinator<string>({
      fetchMessages: async (id) => {
        started.push(id);
        return [id];
      },
      getSessions: () => sessions,
      getActiveSessionId: () => null,
      hasCacheEntry: (id) => Object.prototype.hasOwnProperty.call(cache, id),
      isBusy: () => false,
      commitCache: (id, messages) => {
        cache[id] = messages;
      },
      getIdentityRevision: () => 1,
      hasEstablishedIdentity: () => true,
      isDataSaver: () => dataSaver,
      isTouchPrimary: () => touch,
      scheduleIdle: (task) => {
        task();
        return () => {};
      },
    });

    // Sweep pointer across s1 then leave before delay: zero fetches.
    coordinator.prefetchOnIntent("s1", false);
    vi.advanceTimersByTime(CHAT_PREFETCH_HOVER_DELAY_MS - 10);
    coordinator.cancelHover("s1");
    vi.advanceTimersByTime(200);
    expect(started).toEqual([]);

    // Hover stays past delay: fetches s1.
    coordinator.prefetchOnIntent("s1", false);
    vi.advanceTimersByTime(CHAT_PREFETCH_HOVER_DELAY_MS);
    await vi.waitFor(() => expect(cache.s1).toEqual(["s1"]));
    expect(started).toEqual(["s1"]);

    // Touch primary device skips focus & hover prefetch.
    touch = true;
    coordinator.prefetchOnIntent("s2", true);
    await Promise.resolve();
    expect(started).toEqual(["s1"]);

    // Data saver / offline skips both intent and idle prefetch.
    touch = false;
    dataSaver = true;
    coordinator.prefetchOnIntent("s2", true);
    coordinator.scheduleIdle(sessions);
    await Promise.resolve();
    expect(started).toEqual(["s1"]);

    // Non-touch, normal network, keyboard focus starts immediately.
    dataSaver = false;
    coordinator.prefetchOnIntent("s2", true);
    await vi.waitFor(() => expect(cache.s2).toEqual(["s2"]));
    expect(started).toEqual(["s1", "s2"]);
  });

  it("allows normal open to adopt an in-flight prefetch and preserves loaded, 404, error, and switch-away behavior", async () => {
    const sessions = [session("s1"), session("s2"), session("s3")];
    const cache: Record<string, string[]> = {};
    let activeSessionId: string | null = null;
    const gates = {
      s1: deferred<ChatPrefetchFetchResult<string>>(),
      s2: deferred<ChatPrefetchFetchResult<string>>(),
      s3: deferred<ChatPrefetchFetchResult<string>>(),
    };
    const fetchCount: Record<string, number> = { s1: 0, s2: 0, s3: 0 };

    const coordinator = createChatPrefetchCoordinator<string>({
      fetchMessages: (id) => {
        fetchCount[id] += 1;
        return gates[id as keyof typeof gates].promise;
      },
      getSessions: () => sessions,
      getActiveSessionId: () => activeSessionId,
      hasCacheEntry: (id) => Object.prototype.hasOwnProperty.call(cache, id),
      isBusy: () => false,
      commitCache: (id, messages) => {
        cache[id] = messages;
      },
      getIdentityRevision: () => 1,
      hasEstablishedIdentity: () => true,
      isDataSaver: () => false,
      isTouchPrimary: () => false,
      maxConcurrent: 5,
    });

    // 1. Loaded adoption: prefetch does not double-write while active; caller gets exact messages.
    coordinator.prefetchOnIntent("s1", true);
    activeSessionId = "s1";
    const adopted1 = coordinator.adoptInflight("s1", new AbortController().signal);
    expect(adopted1).not.toBeNull();
    gates.s1.resolve(["hello"]);
    await expect(adopted1).resolves.toEqual(["hello"]);
    expect(fetchCount.s1).toBe(1);
    expect(cache.s1).toBeUndefined(); // active conversation write is owned by normal loader

    // 2. 404 adoption: caller gets "missing", prefetch leaves cache untouched.
    activeSessionId = null;
    coordinator.prefetchOnIntent("s2", true);
    activeSessionId = "s2";
    const adopted2 = coordinator.adoptInflight("s2", new AbortController().signal);
    gates.s2.resolve("missing");
    await expect(adopted2).resolves.toBe("missing");
    expect(cache.s2).toBeUndefined();

    // 3. Switch away while adopted: caller aborts cleanly, prefetch still completes silently into cache.
    activeSessionId = null;
    coordinator.prefetchOnIntent("s3", true);
    activeSessionId = "s3";
    const loadAbort = new AbortController();
    const adopted3 = coordinator.adoptInflight("s3", loadAbort.signal);
    activeSessionId = "s1";
    loadAbort.abort();
    await expect(adopted3).resolves.toBeNull();
    expect(coordinator.isInflight("s3")).toBe(true);
    gates.s3.resolve(["bg-msg"]);
    await vi.waitFor(() => expect(cache.s3).toEqual(["bg-msg"]));
  });

  it("drops stale prefetch results on identity change, deletion, busy state, or newer cache entry", async () => {
    let sessions = [session("s1"), session("s2"), session("s3"), session("s4")];
    const cache: Record<string, string[]> = {};
    let identityRevision = 1;
    const busy = new Set<string>();
    const gates = {
      s1: deferred<ChatPrefetchFetchResult<string>>(),
      s2: deferred<ChatPrefetchFetchResult<string>>(),
      s3: deferred<ChatPrefetchFetchResult<string>>(),
      s4: deferred<ChatPrefetchFetchResult<string>>(),
    };

    const coordinator = createChatPrefetchCoordinator<string>({
      fetchMessages: (id) => gates[id as keyof typeof gates].promise,
      getSessions: () => sessions,
      getActiveSessionId: () => null,
      hasCacheEntry: (id) => Object.prototype.hasOwnProperty.call(cache, id),
      isBusy: (id) => busy.has(id),
      commitCache: (id, messages) => {
        cache[id] = messages;
      },
      getIdentityRevision: () => identityRevision,
      hasEstablishedIdentity: () => true,
      isDataSaver: () => false,
      isTouchPrimary: () => false,
      maxConcurrent: 5,
    });

    // Start 4 prefetches.
    coordinator.prefetchOnIntent("s1", true);
    coordinator.prefetchOnIntent("s2", true);
    coordinator.prefetchOnIntent("s3", true);
    coordinator.prefetchOnIntent("s4", true);

    // s1: deleted from list before arrival.
    sessions = sessions.filter((s) => s.id !== "s1");
    gates.s1.resolve(["stale-deleted"]);

    // s2: became busy before arrival.
    busy.add("s2");
    gates.s2.resolve(["stale-busy"]);

    // s3: got a newer local cache entry before arrival.
    cache.s3 = ["newer-local"];
    gates.s3.resolve(["stale-older"]);

    // s4: identity revision bumped before arrival.
    identityRevision = 2;
    gates.s4.resolve(["stale-identity"]);

    await Promise.resolve();
    await Promise.resolve();
    expect(cache.s1).toBeUndefined();
    expect(cache.s2).toBeUndefined();
    expect(cache.s3).toEqual(["newer-local"]);
    expect(cache.s4).toBeUndefined();
  });
});
