import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDialogCaches, resetDialogCaches, syncDialogCacheIdentity } from "@/lib/dialog-cache";
import { NATIVE_CACHE_SCOPE_EVENT, resetPersistentCacheForTests, wipePersistentCache } from "@/lib/persistent-cache";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import {
  fetchWorkspacePageList,
  invalidateWorkspacePageList,
  resetWorkspacePageListForTests,
  WorkspacePageListError,
  workspacePageListErrorMessage,
} from "@/lib/workspace-page-list";
import type { NotePageSummary } from "@/types/notes";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePage(id: string, title: string, version = 1): NotePageSummary {
  return {
    id,
    kind: "note",
    title,
    icon: null,
    version,
    groupId: null,
    projectId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function mockResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function installFakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    addEventListener: (type: string, fn: (event: Event) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };
  vi.stubGlobal("window", fakeWindow);
  return {
    fire: (type: string, event: Partial<Event> & Record<string, unknown> = {}) => {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn({ type, ...event } as Event);
      }
    },
  };
}

describe("workspace-page-list", () => {
  beforeEach(() => {
    resetWorkspacePageListForTests();
    resetDialogCaches();
    resetWebIdentityForTests();
    resetPersistentCacheForTests();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    resetWorkspacePageListForTests();
    vi.unstubAllGlobals();
  });

  it("joins overlapping calls into a single GET /api/pages request with cache: no-store", async () => {
    const first = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => first.promise);
    vi.stubGlobal("fetch", fetchMock);

    const p1 = fetchWorkspacePageList();
    const p2 = fetchWorkspacePageList();
    const p3 = fetchWorkspacePageList({ signal: new AbortController().signal });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/pages", expect.objectContaining({ cache: "no-store" }));

    const rows = [makePage("p1", "Spec"), makePage("p2", "Notes")];
    first.resolve(mockResponse({ pages: rows }));

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ status: "ok", pages: rows });
    expect(r2).toEqual({ status: "ok", pages: rows });
    expect(r3).toEqual({ status: "ok", pages: rows });
    // 各呼び出しには独立した配列コピーを返す（1 箇所の並び替えなどが他の相乗り先に波及しない）。
    if (r1.status === "ok" && r2.status === "ok") {
      expect(r1.pages).not.toBe(r2.pages);
    }
  });

  it("does not reuse a finished response for a subsequent call, including one started inside then()", async () => {
    const pages1 = [makePage("p1", "First")];
    const pages2 = [makePage("p1", "First"), makePage("p2", "Second")];
    const pages3 = [makePage("p3", "Third")];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse({ pages: pages1 }))
      .mockResolvedValueOnce(mockResponse({ pages: pages2 }))
      .mockResolvedValueOnce(mockResponse({ pages: pages3 }));
    vi.stubGlobal("fetch", fetchMock);

    const chained = await fetchWorkspacePageList().then(async (firstResult) => {
      expect(firstResult).toEqual({ status: "ok", pages: pages1 });
      return fetchWorkspacePageList();
    });
    expect(chained).toEqual({ status: "ok", pages: pages2 });

    const thirdResult = await fetchWorkspacePageList();
    expect(thirdResult).toEqual({ status: "ok", pages: pages3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("aborts only the aborting caller without cancelling the shared request for other callers", async () => {
    const req = deferred<ReturnType<typeof mockResponse>>();
    let underlyingSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      underlyingSignal = init?.signal ?? undefined;
      return req.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = fetchWorkspacePageList({ signal: c1.signal });
    const p2 = fetchWorkspacePageList({ signal: c2.signal });
    const p3 = fetchWorkspacePageList();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(underlyingSignal?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    // signal 無しの p3 がまだ待っているので、共有の通信は止めない。
    expect(underlyingSignal?.aborted).toBe(false);

    const rows = [makePage("p1", "Still alive")];
    req.resolve(mockResponse({ pages: rows }));
    await expect(p3).resolves.toEqual({ status: "ok", pages: rows });
  });

  it("aborts the underlying request when the last caller aborts and starts fresh for the next caller", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const req1 = deferred<ReturnType<typeof mockResponse>>();
    const req2 = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return signals.length === 1 ? req1.promise : req2.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = fetchWorkspacePageList({ signal: c1.signal });
    const p2 = fetchWorkspacePageList({ signal: c2.signal });

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0]?.aborted).toBe(false);

    c2.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[0]?.aborted).toBe(true);

    // 1 本目がネットワーク上でまだ終わっていなくても、次の呼び出しは新しい通信を始める。
    const p3 = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    // 1 本目が後から失敗しても未処理の拒否にはならず、2 本目にも影響しない。
    req1.reject(new DOMException("Aborted", "AbortError"));
    const rows = [makePage("p2", "Fresh")];
    req2.resolve(mockResponse({ pages: rows }));
    await expect(p3).resolves.toEqual({ status: "ok", pages: rows });
  });

  it("rejects immediately without fetching when given an already-aborted signal", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    controller.abort();

    await expect(fetchWorkspacePageList({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops an in-flight response and starts a new fetch when dialog-cache identity changes", async () => {
    syncDialogCacheIdentity("user:alice@example.com");
    const aliceReq = deferred<ReturnType<typeof mockResponse>>();
    const bobReq = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(aliceReq.promise)
      .mockReturnValueOnce(bobReq.promise);
    vi.stubGlobal("fetch", fetchMock);

    const aliceCall = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 取得中に別アカウントへ切り替わる。
    syncDialogCacheIdentity("user:bob@example.com");

    // 切り替え後の呼び出しは Alice の進行中リクエストへ相乗りせず、Bob 用に新しく取得する。
    const bobCall = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Alice の応答が後から返っても、呼び出し側へは渡さない（status: "stale"）。
    aliceReq.resolve(mockResponse({ pages: [makePage("a1", "Alice secret")] }));
    await expect(aliceCall).resolves.toEqual({ status: "stale" });

    const bobRows = [makePage("b1", "Bob page")];
    bobReq.resolve(mockResponse({ pages: bobRows }));
    await expect(bobCall).resolves.toEqual({ status: "ok", pages: bobRows });
  });

  it("returns stale (not an error) when an old-identity request fails after clearDialogCaches()", async () => {
    const req = deferred<ReturnType<typeof mockResponse>>();
    vi.stubGlobal("fetch", vi.fn(() => req.promise));

    const call = fetchWorkspacePageList();
    clearDialogCaches();
    req.reject(new TypeError("Failed to fetch"));

    await expect(call).resolves.toEqual({ status: "stale" });
  });

  it("invalidates in-flight requests on cross-tab identity change, persistent cache wipe, native cache-scope, and explicit invalidation", async () => {
    const browser = installFakeWindow();
    const cases: [string, () => void][] = [
      ["cross-tab storage event", () => browser.fire("storage", { key: IDENTITY_CHANGE_STORAGE_KEY })],
      ["persistent cache wipe", () => wipePersistentCache()],
      ["native cache-scope event", () => browser.fire(NATIVE_CACHE_SCOPE_EVENT)],
      ["explicit invalidation", () => invalidateWorkspacePageList()],
    ];

    for (const [label, trigger] of cases) {
      const oldReq = deferred<ReturnType<typeof mockResponse>>();
      const newReq = deferred<ReturnType<typeof mockResponse>>();
      let aborted = false;
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        if (fetchMock.mock.calls.length === 1) {
          init?.signal?.addEventListener("abort", () => { aborted = true; });
          return oldReq.promise;
        }
        return newReq.promise;
      });
      vi.stubGlobal("fetch", fetchMock);

      const oldCall = fetchWorkspacePageList();
      trigger();
      expect(aborted, `${label} should abort the previous in-flight request`).toBe(true);

      const newCall = fetchWorkspacePageList();
      expect(fetchMock, `${label} should start a new fetch`).toHaveBeenCalledTimes(2);

      oldReq.resolve(mockResponse({ pages: [makePage("old", "Old")] }));
      await expect(oldCall, `${label} must drop the old response`).resolves.toEqual({ status: "stale" });

      const freshRows = [makePage("new", "New")];
      newReq.resolve(mockResponse({ pages: freshRows }));
      await expect(newCall, `${label} must deliver the new response`).resolves.toEqual({ status: "ok", pages: freshRows });
    }
  });

  it("propagates HTTP errors, server error messages, malformed payloads, and network errors, and allows immediate retry", async () => {
    const req1 = deferred<ReturnType<typeof mockResponse>>();
    const req2 = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise)
      .mockResolvedValueOnce(mockResponse({}, 503))
      .mockResolvedValueOnce(mockResponse({ ok: true }, 200))
      .mockRejectedValueOnce(new TypeError("Network down"));
    vi.stubGlobal("fetch", fetchMock);

    // 1. サーバーエラー文字列を保持し、相乗りしていた全員へ伝播する。
    const p1 = fetchWorkspacePageList();
    const p2 = fetchWorkspacePageList();
    req1.resolve(mockResponse({ error: "Database unavailable" }, 500));

    const [e1, e2] = await Promise.all([
      p1.catch((err: unknown) => err),
      p2.catch((err: unknown) => err),
    ]);
    expect(e1).toBeInstanceOf(WorkspacePageListError);
    expect(e2).toBeInstanceOf(WorkspacePageListError);
    expect((e1 as WorkspacePageListError).status).toBe(500);
    expect((e1 as WorkspacePageListError).serverMessage).toBe("Database unavailable");
    const fallbackSpy = vi.fn(() => "Fallback");
    expect(workspacePageListErrorMessage(e1, fallbackSpy)).toBe("Database unavailable");
    expect(fallbackSpy).not.toHaveBeenCalled();

    // 失敗直後の再試行は失敗したリクエストへ相乗りせず、新しく取得する。
    const retryPromise = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryRows = [makePage("p1", "Recovered")];
    req2.resolve(mockResponse({ pages: retryRows }));
    await expect(retryPromise).resolves.toEqual({ status: "ok", pages: retryRows });

    // 2. error フィールドが無い HTTP 失敗は呼び出し側のフォールバック文を使う。
    const errNoMsg = await fetchWorkspacePageList().catch((err: unknown) => err);
    expect(errNoMsg).toBeInstanceOf(WorkspacePageListError);
    expect((errNoMsg as WorkspacePageListError).serverMessage).toBeNull();
    expect(workspacePageListErrorMessage(errNoMsg, "Could not load your pages.")).toBe("Could not load your pages.");

    // 3. 200 でも pages が配列でない応答は失敗扱い。
    const errMalformed = await fetchWorkspacePageList().catch((err: unknown) => err);
    expect(errMalformed).toBeInstanceOf(WorkspacePageListError);
    expect(workspacePageListErrorMessage(errMalformed, () => "Could not load whiteboards.")).toBe("Could not load whiteboards.");

    // 4. fetch の通信例外はそのまま伝播する。
    const errNetwork = await fetchWorkspacePageList().catch((err: unknown) => err);
    expect(errNetwork).toBeInstanceOf(TypeError);
    expect(workspacePageListErrorMessage(errNetwork, "Could not load your pages.")).toBe("Network down");
  });

  it("detaches in-flight coalescing on page mutation events without marking the earlier caller stale", async () => {
    const browser = installFakeWindow();
    const events = ["notefable:page-updated", "notefable:page-created", PAGES_TRASHED_EVENT];

    for (const eventType of events) {
      const preReq = deferred<ReturnType<typeof mockResponse>>();
      const postReq = deferred<ReturnType<typeof mockResponse>>();
      const fetchMock = vi.fn()
        .mockReturnValueOnce(preReq.promise)
        .mockReturnValueOnce(postReq.promise);
      vi.stubGlobal("fetch", fetchMock);

      const preCall = fetchWorkspacePageList();
      browser.fire(eventType);
      const postCall = fetchWorkspacePageList();

      expect(fetchMock, `${eventType} should start a post-mutation fetch`).toHaveBeenCalledTimes(2);

      const preRows = [makePage("p1", "Before", 1)];
      const postRows = [makePage("p1", "After", 2)];
      preReq.resolve(mockResponse({ pages: preRows }));
      postReq.resolve(mockResponse({ pages: postRows }));

      await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
    }
  });
});
