import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDialogCaches, PROJECTS_CHANGED_EVENT, resetDialogCaches, syncDialogCacheIdentity } from "@/lib/dialog-cache";
import { NATIVE_CACHE_SCOPE_EVENT, resetPersistentCacheForTests, wipePersistentCache } from "@/lib/persistent-cache";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import {
  fetchWorkspacePageList,
  invalidateWorkspacePageList,
  markWorkspacePageListMutated,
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

// 保留中の then を流しきる（取り直しが始まるのを待つ）。
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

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
    const fetchMock = vi.fn(() => first.promise);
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

  it("drops an in-flight response when dialog-cache identity changes and hands the waiting caller the new identity's list", async () => {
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

    // Alice の応答が後から返っても、呼び出し側へは渡さない。待っていた呼び出しは Bob 用の取得へ相乗りし、3 本目は出さない。
    aliceReq.resolve(mockResponse({ pages: [makePage("a1", "Alice secret")] }));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const bobRows = [makePage("b1", "Bob page")];
    bobReq.resolve(mockResponse({ pages: bobRows }));
    await expect(bobCall).resolves.toEqual({ status: "ok", pages: bobRows });
    await expect(aliceCall).resolves.toEqual({ status: "ok", pages: bobRows });
  });

  it("does not report an old-identity failure after clearDialogCaches(): the waiting caller is re-read under the new identity", async () => {
    const oldReq = deferred<ReturnType<typeof mockResponse>>();
    const newReq = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldReq.promise)
      .mockReturnValueOnce(newReq.promise);
    vi.stubGlobal("fetch", fetchMock);

    const call = fetchWorkspacePageList();
    clearDialogCaches();
    oldReq.reject(new TypeError("Failed to fetch"));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const rows = [makePage("n1", "New identity page")];
    newReq.resolve(mockResponse({ pages: rows }));
    await expect(call).resolves.toEqual({ status: "ok", pages: rows });
  });

  it("re-reads when an identity change is only noticed as the response arrives", async () => {
    syncDialogCacheIdentity("user:alice@example.com");
    const aliceReq = deferred<ReturnType<typeof mockResponse>>();
    const bobReq = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(aliceReq.promise)
      .mockReturnValueOnce(bobReq.promise);
    vi.stubGlobal("fetch", fetchMock);

    const call = fetchWorkspacePageList();
    // 通知なしに識別子だけが変わる。次に確かめるのは応答が届いたとき。
    syncDialogCacheIdentity("user:bob@example.com");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    aliceReq.resolve(mockResponse({ pages: [makePage("a1", "Alice secret")] }));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const bobRows = [makePage("b1", "Bob page")];
    bobReq.resolve(mockResponse({ pages: bobRows }));
    await expect(call).resolves.toEqual({ status: "ok", pages: bobRows });
  });

  it("re-reads a waiting call on its own after an invalidation, and a caller that arrives meanwhile shares that request", async () => {
    const oldReq = deferred<ReturnType<typeof mockResponse>>();
    const newReq = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(oldReq.promise)
      .mockReturnValueOnce(newReq.promise);
    vi.stubGlobal("fetch", fetchMock);

    const waiting = fetchWorkspacePageList();
    invalidateWorkspacePageList();
    oldReq.resolve(mockResponse({ pages: [makePage("old", "Old identity")] }));
    await settle();
    // 誰も呼び直さなくても、待っていた呼び出しが今の識別子で取り直す。
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const late = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const rows = [makePage("new", "New identity")];
    newReq.resolve(mockResponse({ pages: rows }));
    await expect(waiting).resolves.toEqual({ status: "ok", pages: rows });
    await expect(late).resolves.toEqual({ status: "ok", pages: rows });
  });

  it("keeps a caller's abort signal working across a re-read", async () => {
    const oldReq = deferred<ReturnType<typeof mockResponse>>();
    const signals: (AbortSignal | undefined)[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      if (signals.length === 1) return oldReq.promise;
      if (signals.length === 2) {
        return new Promise<ReturnType<typeof mockResponse>>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        });
      }
      return Promise.resolve(mockResponse({ pages: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const other = new AbortController();
    const call = fetchWorkspacePageList({ signal: controller.signal });
    const otherCall = fetchWorkspacePageList({ signal: other.signal });
    invalidateWorkspacePageList();
    oldReq.resolve(mockResponse({ pages: [makePage("old", "Old identity")] }));
    await settle();
    // 待っていた 2 つの呼び出しは、取り直した 1 本を共有する。
    expect(fetchMock).toHaveBeenCalledTimes(2);

    controller.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    // もう 1 つの呼び出しがまだ待っているので、取り直した通信は止めない。
    expect(signals[1]?.aborted).toBe(false);

    other.abort();
    await expect(otherCall).rejects.toMatchObject({ name: "AbortError" });
    expect(signals[1]?.aborted).toBe(true);

    await expect(fetchWorkspacePageList()).resolves.toEqual({ status: "ok", pages: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("re-reads a waiting call at most twice when the identity keeps changing, then reports stale", async () => {
    const requests: Deferred<ReturnType<typeof mockResponse>>[] = [];
    const fetchMock = vi.fn(() => {
      const request = deferred<ReturnType<typeof mockResponse>>();
      requests.push(request);
      return request.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const call = fetchWorkspacePageList();
    for (let round = 0; round < 3; round += 1) {
      expect(fetchMock).toHaveBeenCalledTimes(round + 1);
      invalidateWorkspacePageList();
      requests[round].resolve(mockResponse({ pages: [makePage(`p${round}`, `Identity ${round}`)] }));
      await settle();
    }
    // 最初の 1 本と取り直し 2 本だけ。どの識別子の応答も渡さない。
    expect(fetchMock).toHaveBeenCalledTimes(3);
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
      await settle();
      // 待っていた呼び出しは、切り替え後に始まった取得へ相乗りする。
      expect(fetchMock, `${label} should not start a third fetch`).toHaveBeenCalledTimes(2);

      const freshRows = [makePage("new", "New")];
      newReq.resolve(mockResponse({ pages: freshRows }));
      await expect(newCall, `${label} must deliver the new response`).resolves.toEqual({ status: "ok", pages: freshRows });
      await expect(oldCall, `${label} must drop the old response and deliver the new one`).resolves.toEqual({ status: "ok", pages: freshRows });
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

  it("detaches in-flight coalescing on markWorkspacePageListMutated() while letting the earlier caller finish with its own response", async () => {
    const preReq = deferred<ReturnType<typeof mockResponse>>();
    const postReq = deferred<ReturnType<typeof mockResponse>>();
    const fetchMock = vi.fn()
      .mockReturnValueOnce(preReq.promise)
      .mockReturnValueOnce(postReq.promise);
    vi.stubGlobal("fetch", fetchMock);

    const preCall = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    markWorkspacePageListMutated();

    const postCall = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const preRows = [makePage("p1", "Before", 1)];
    const postRows = [makePage("p1", "Before", 1), makePage("p2", "Created", 1)];
    preReq.resolve(mockResponse({ pages: preRows }));
    postReq.resolve(mockResponse({ pages: postRows }));

    await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
    await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
  });

  it("detaches in-flight coalescing on page-meta and projects-changed events without marking the earlier caller stale", async () => {
    const browser = installFakeWindow();
    const events: [string, Record<string, unknown>][] = [
      ["notefable:page-meta", { detail: { id: "p1", favoritedAt: "2026-12-01T00:00:00.000Z" } }],
      [PROJECTS_CHANGED_EVENT, { detail: { source: "workspace", action: "pages-moved", projectId: "proj1" } }],
      [PROJECTS_CHANGED_EVENT, { detail: { source: "chat", action: "deleted", projectId: "proj1" } }],
      [PROJECTS_CHANGED_EVENT, { detail: { source: "chat", action: "created", projectId: "proj2" } }],
    ];

    for (const [eventType, payload] of events) {
      const preReq = deferred<ReturnType<typeof mockResponse>>();
      const postReq = deferred<ReturnType<typeof mockResponse>>();
      const fetchMock = vi.fn()
        .mockReturnValueOnce(preReq.promise)
        .mockReturnValueOnce(postReq.promise);
      vi.stubGlobal("fetch", fetchMock);

      const preCall = fetchWorkspacePageList();
      browser.fire(eventType, payload);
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

  it("allows a subsequent call to succeed after an earlier call exhausted stale restarts", async () => {
    const requests: Deferred<ReturnType<typeof mockResponse>>[] = [];
    const fetchMock = vi.fn(() => {
      const request = deferred<ReturnType<typeof mockResponse>>();
      requests.push(request);
      return request.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const exhausted = fetchWorkspacePageList();
    for (let round = 0; round < 3; round += 1) {
      expect(fetchMock).toHaveBeenCalledTimes(round + 1);
      invalidateWorkspacePageList();
      requests[round].resolve(mockResponse({ pages: [makePage(`old-${round}`, `Old ${round}`)] }));
      await settle();
    }
    await expect(exhausted).resolves.toEqual({ status: "stale" });

    // A later call (such as the caller's Retry button) must start fresh and deliver the current identity's list.
    const recovered = fetchWorkspacePageList();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const freshRows = [makePage("fresh-1", "Current identity")];
    requests[3].resolve(mockResponse({ pages: freshRows }));
    await expect(recovered).resolves.toEqual({ status: "ok", pages: freshRows });
  });
});
