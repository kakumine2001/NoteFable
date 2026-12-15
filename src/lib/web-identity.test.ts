import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_HINT_KEY, type EarlyWorkspace } from "./early-workspace";
import { shouldRestoreSend } from "./rejected-send";
import {
  consumeAuthRedirectPending,
  getIdentityRevision,
  hasEstablishedIdentity,
  IDENTITY_CHANGE_STORAGE_KEY,
  identityFetch,
  isIdentityGateSettled,
  markAuthRedirectPending,
  markIdentityEstablished,
  notifyOtherTabsIdentityChanged,
  resetWebIdentityForTests,
  subscribeCrossTabIdentityChange,
  subscribeIdentityReady,
} from "./web-identity";

function installFakeDom() {
  const cookieWrites: string[] = [];
  const fakeDocument = {
    get cookie() {
      return "";
    },
    set cookie(raw: string) {
      cookieWrites.push(raw);
    },
  };
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const fakeWindow = {
    addEventListener: (type: string, cb: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (event: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (event: Event) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event);
      return true;
    },
  };
  const localMap = new Map<string, string>();
  const sessionMap = new Map<string, string>();
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => localMap.get(k) ?? null,
    setItem: (k: string, v: string) => { localMap.set(k, v); },
    removeItem: (k: string) => { localMap.delete(k); },
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => sessionMap.get(k) ?? null,
    setItem: (k: string, v: string) => { sessionMap.set(k, v); },
    removeItem: (k: string) => { sessionMap.delete(k); },
  });
  return { fakeWindow, cookieWrites, localMap, sessionMap };
}

describe("web-identity", () => {
  beforeEach(() => {
    resetWebIdentityForTests();
  });

  afterEach(() => {
    resetWebIdentityForTests();
    vi.unstubAllGlobals();
  });

  it("tracks established identity strictly in memory without writing any cookie", () => {
    const { cookieWrites } = installFakeDom();
    const readySpy = vi.fn();
    const unsub = subscribeIdentityReady(readySpy);

    expect(hasEstablishedIdentity()).toBe(false);

    const rev = getIdentityRevision();
    markIdentityEstablished(rev);
    expect(hasEstablishedIdentity()).toBe(true);
    expect(readySpy).toHaveBeenCalledTimes(1);
    expect(cookieWrites).toEqual([]);

    // Repeated call is idempotent.
    markIdentityEstablished(rev);
    expect(readySpy).toHaveBeenCalledTimes(1);
    unsub();
  });

  it("broadcasts cross-tab auth changes via localStorage, clears established state on storage events, and rejects stale revisions", () => {
    const { fakeWindow, localMap } = installFakeDom();
    const onCrossTab = vi.fn();
    const onReady = vi.fn();
    const unsubChange = subscribeCrossTabIdentityChange(onCrossTab);
    const unsubReady = subscribeIdentityReady(onReady);

    const revBefore = getIdentityRevision();
    markIdentityEstablished(revBefore);
    onReady.mockClear();

    // notifyOtherTabsIdentityChanged writes localStorage without invoking same-tab listeners.
    notifyOtherTabsIdentityChanged();
    expect(onCrossTab).not.toHaveBeenCalled();
    expect(localMap.has(IDENTITY_CHANGE_STORAGE_KEY)).toBe(true);

    // Unrelated storage key does nothing.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: "other-key" }));
    expect(onCrossTab).not.toHaveBeenCalled();

    // Cross-tab storage event clears in-memory flag, bumps revision, and notifies listeners.
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(onCrossTab).toHaveBeenCalledTimes(1);
    expect(hasEstablishedIdentity()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);

    // A stale response started before the cross-tab auth change cannot write established back.
    markIdentityEstablished(revBefore);
    expect(hasEstablishedIdentity()).toBe(false);

    // A fresh request started after the event can establish identity again.
    markIdentityEstablished(getIdentityRevision());
    expect(hasEstablishedIdentity()).toBe(true);

    unsubChange();
    unsubReady();
  });

  it("tracks one-shot OAuth redirect pending flag in sessionStorage", () => {
    installFakeDom();
    expect(consumeAuthRedirectPending()).toBe(false);
    markAuthRedirectPending();
    expect(consumeAuthRedirectPending()).toBe(true);
    expect(consumeAuthRedirectPending()).toBe(false);
  });
});

describe("identityFetch (the start-up identity gate)", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  async function flush() {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  }

  // URL ごとに応答を待たせる fetch。started は送られた順。
  function installFetch() {
    const started: string[] = [];
    const pending: ReturnType<typeof deferred<Response>>[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      started.push(url);
      const next = deferred<Response>();
      pending.push(next);
      return next.promise;
    }));
    return { started, pending };
  }

  // /app の HTML が先に始めた取得（early-workspace.ts）を、窓に置く。
  function installEarly(fakeWindow: object, requests: Record<string, Promise<Response | null>>) {
    const at = Date.now();
    const early: EarlyWorkspace = {
      at,
      identity: requests["/api/sessions"],
      requests: Object.entries(requests).map(([url, response]) => ({ url, at, response })),
    };
    Object.assign(fakeWindow, { __nfEarlyWorkspace: early });
  }

  beforeEach(() => {
    resetWebIdentityForTests();
  });

  afterEach(() => {
    resetWebIdentityForTests();
    vi.unstubAllGlobals();
  });

  it("on a fresh browser sends one request first and the rest only after its response set the identity", async () => {
    const { localMap } = installFakeDom();
    const { started, pending } = installFetch();
    const projects = identityFetch("/api/chat-projects", { cache: "no-store" });
    const recent = identityFetch("/api/pages?recent=1");
    const list = identityFetch("/api/pages");
    expect(started).toEqual(["/api/chat-projects"]);
    expect(isIdentityGateSettled()).toBe(false);
    const first = new Response("{}");
    pending[0].resolve(first);
    expect(await projects).toBe(first);
    await flush();
    expect(started).toEqual(["/api/chat-projects", "/api/pages?recent=1", "/api/pages"]);
    expect(isIdentityGateSettled()).toBe(true);
    // 成功した 1 本目の後は、次の読み込みから最初から並行に送れる。
    expect(localMap.get(IDENTITY_HINT_KEY)).toBe("1");
    pending[1].resolve(new Response("{}"));
    pending[2].resolve(new Response("{}"));
    await Promise.all([recent, list]);
    void identityFetch("/api/sessions");
    expect(started.at(-1)).toBe("/api/sessions");
  });

  it("uses the early /api/sessions as the first request and hands its response out once", async () => {
    const { fakeWindow, localMap } = installFakeDom();
    const { started, pending } = installFetch();
    const sessions = deferred<Response | null>();
    installEarly(fakeWindow, { "/api/sessions": sessions.promise });
    const projects = identityFetch("/api/chat-projects");
    const ownSessions = identityFetch("/api/sessions", { cache: "no-store" });
    await flush();
    // まだ 1 本目（HTML が送ったもの）の応答待ち：何も送らない。
    expect(started).toEqual([]);
    const response = new Response("{\"sessions\":[]}");
    sessions.resolve(response);
    expect(await ownSessions).toBe(response);
    await flush();
    expect(started).toEqual(["/api/chat-projects"]);
    expect(localMap.get(IDENTITY_HINT_KEY)).toBe("1");
    pending[0].resolve(new Response("{}"));
    await projects;
    // 2 回目の /api/sessions は普通に送る。
    void identityFetch("/api/sessions");
    expect(started).toEqual(["/api/chat-projects", "/api/sessions"]);
  });

  it("when the first request fails on the network, the next waiting request goes alone", async () => {
    const { fakeWindow, localMap } = installFakeDom();
    const { started, pending } = installFetch();
    const sessions = deferred<Response | null>();
    installEarly(fakeWindow, { "/api/sessions": sessions.promise });
    const a = identityFetch("/api/chat-projects");
    const b = identityFetch("/api/pages?recent=1");
    sessions.resolve(null);
    await flush();
    expect(started).toEqual(["/api/chat-projects"]);
    expect(isIdentityGateSettled()).toBe(false);
    pending[0].reject(new TypeError("offline"));
    await expect(a).rejects.toThrow("offline");
    await flush();
    expect(started).toEqual(["/api/chat-projects", "/api/pages?recent=1"]);
    pending[1].resolve(new Response("{}", { status: 200 }));
    await b;
    await flush();
    expect(isIdentityGateSettled()).toBe(true);
    expect(localMap.get(IDENTITY_HINT_KEY)).toBe("1");
  });

  it("does not open on an error response (the server may not have set the identity yet)", async () => {
    const { localMap } = installFakeDom();
    const { started, pending } = installFetch();
    const a = identityFetch("/api/sessions");
    const b = identityFetch("/api/chat-projects");
    const c = identityFetch("/api/pages");
    pending[0].resolve(new Response("{}", { status: 503 }));
    expect((await a).status).toBe(503);
    await flush();
    // まだ確立していない：待っていたうち 1 本だけが次の 1 本目になる。
    expect(started).toEqual(["/api/sessions", "/api/chat-projects"]);
    expect(isIdentityGateSettled()).toBe(false);
    expect(localMap.has(IDENTITY_HINT_KEY)).toBe(false);
    pending[1].resolve(new Response("{}"));
    await b;
    await flush();
    expect(started).toEqual(["/api/sessions", "/api/chat-projects", "/api/pages"]);
    expect(isIdentityGateSettled()).toBe(true);
    pending[2].resolve(new Response("{}"));
    await c;
  });

  it("gates POST requests too (sending the first chat on a fresh browser waits for the identity)", async () => {
    installFakeDom();
    const { started, pending } = installFetch();
    const sessions = identityFetch("/api/sessions");
    const chat = identityFetch("/api/chat", { method: "POST", body: "{}" });
    expect(started).toEqual(["/api/sessions"]);
    pending[0].resolve(new Response("{}"));
    await sessions;
    await flush();
    expect(started).toEqual(["/api/sessions", "/api/chat"]);
    pending[1].resolve(new Response("{}"));
    await chat;
  });

  it("after returning from a redirect sign-in tells other tabs but keeps this tab's gate and early responses", async () => {
    const { fakeWindow, localMap } = installFakeDom();
    const { started } = installFetch();
    const list = Promise.resolve(new Response("{\"pages\":[]}"));
    installEarly(fakeWindow, { "/api/sessions": Promise.resolve(new Response("{}")), "/api/pages": list });
    await identityFetch("/api/sessions");
    await flush();
    expect(isIdentityGateSettled()).toBe(true);
    notifyOtherTabsIdentityChanged({ thisTabIsCurrent: true });
    expect(localMap.has(IDENTITY_CHANGE_STORAGE_KEY)).toBe(true);
    expect(isIdentityGateSettled()).toBe(true);
    expect(await identityFetch("/api/pages")).toBe(await list);
    expect(started).toEqual([]);
  });

  it("with the returning-browser hint sends everything in parallel right away", async () => {
    const { localMap } = installFakeDom();
    localMap.set(IDENTITY_HINT_KEY, "1");
    const { started } = installFetch();
    void identityFetch("/api/chat-projects");
    void identityFetch("/api/pages?recent=1");
    expect(started).toEqual(["/api/chat-projects", "/api/pages?recent=1"]);
    expect(isIdentityGateSettled()).toBe(true);
  });

  it("closes again and forgets the hint when this or another tab signs in, signs out or deletes the account", async () => {
    const { fakeWindow, localMap } = installFakeDom();
    const unsubscribe = subscribeCrossTabIdentityChange(() => {});
    const { started, pending } = installFetch();
    const early = deferred<Response | null>();
    installEarly(fakeWindow, { "/api/sessions": Promise.resolve(new Response("{}")), "/api/pages": early.promise });
    await identityFetch("/api/sessions");
    await flush();
    expect(isIdentityGateSettled()).toBe(true);
    expect(localMap.get(IDENTITY_HINT_KEY)).toBe("1");

    // 別のタブでログアウト：閂を閉じ、目印を消し、先取りした（前の識別子の）一覧は使わない。
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(isIdentityGateSettled()).toBe(false);
    expect(localMap.has(IDENTITY_HINT_KEY)).toBe(false);
    const list = identityFetch("/api/pages");
    const projects = identityFetch("/api/chat-projects");
    expect(started).toEqual(["/api/pages"]);

    // 閉じる前に出た 1 本目の応答では開かない。
    notifyOtherTabsIdentityChanged();
    pending[0].resolve(new Response("{}"));
    await list;
    await flush();
    expect(isIdentityGateSettled()).toBe(false);
    expect(localMap.has(IDENTITY_HINT_KEY)).toBe(false);
    // 待っていた要求が次の 1 本目になり、その応答で開く。
    expect(started).toEqual(["/api/pages", "/api/chat-projects"]);
    pending[1].resolve(new Response("{}"));
    await projects;
    await flush();
    expect(isIdentityGateSettled()).toBe(true);
    unsubscribe();
  });

  it("does not hand an early response to a request that was already aborted, nor to non-GET requests", async () => {
    const { fakeWindow } = installFakeDom();
    const { started } = installFetch();
    installEarly(fakeWindow, { "/api/sessions": Promise.resolve(new Response("{}")) });
    const controller = new AbortController();
    controller.abort();
    await expect(identityFetch("/api/sessions", { signal: controller.signal })).rejects.toThrow();
    void identityFetch("/api/sessions", { method: "POST" });
    expect(started).toEqual(["/api/sessions"]);
  });

  it.each(["another tab", "this tab"])("drops queued writes and retries reads when %s changes identity", async (source) => {
    const { fakeWindow } = installFakeDom();
    const { started, pending } = installFetch();
    const old = identityFetch("/api/sessions");
    const write = identityFetch("/api/chat", { method: "POST", body: "old draft" }).catch((error: unknown) => error);
    const read = identityFetch("/api/pages");
    if (source === "this tab") notifyOtherTabsIdentityChanged();
    else fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));

    // The new identity can start even if the old request never finishes.
    await flush();
    expect(started).toEqual(["/api/sessions", "/api/pages"]);
    expect(shouldRestoreSend(await write)).toBe(true);
    const fresh = identityFetch("/api/chat", { method: "POST", body: "new draft" });
    pending[0].resolve(new Response("{}"));
    await old;
    await flush();
    expect(isIdentityGateSettled()).toBe(false);
    expect(started).toEqual(["/api/sessions", "/api/pages"]);
    pending[1].resolve(new Response("{}"));
    await read;
    await flush();
    expect(started).toEqual(["/api/sessions", "/api/pages", "/api/chat"]);
    pending[2].resolve(new Response("{}"));
    await fresh;
  });

  it("checks the shared marker before a queued write even if the storage event has not arrived", async () => {
    const { localMap } = installFakeDom();
    const { started, pending } = installFetch();
    const first = identityFetch("/api/sessions");
    const write = identityFetch("/api/uploads", { method: "post" });
    localMap.set(IDENTITY_CHANGE_STORAGE_KEY, "changed");
    pending[0].resolve(new Response("{}"));
    await first;
    await expect(write).rejects.toThrow();
    expect(started).toEqual(["/api/sessions"]);
  });

  it("aborts a queued upload immediately without sending it when the stalled first request finishes", async () => {
    installFakeDom();
    const { started, pending } = installFetch();
    const first = identityFetch("/api/sessions");
    const controller = new AbortController();
    const send = identityFetch("/api/uploads", { method: "POST", body: "x", signal: controller.signal });
    controller.abort();
    await expect(send).rejects.toMatchObject({ name: "AbortError" });
    pending[0].resolve(new Response("{}"));
    await first;
    await flush();
    expect(started).toEqual(["/api/sessions"]);
  });

  it("aborts a claimed early GET without cancelling the shared identity check or sending a fallback GET", async () => {
    const { fakeWindow } = installFakeDom();
    const { started, pending } = installFetch();
    const early = deferred<Response | null>();
    installEarly(fakeWindow, { "/api/sessions": early.promise });
    const controller = new AbortController();
    const call = identityFetch("/api/sessions", { signal: controller.signal });
    const read = identityFetch("/api/pages");
    controller.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toEqual([]);
    early.resolve(null);
    await flush();
    expect(started).toEqual(["/api/pages"]);
    pending[0].resolve(new Response("{}"));
    await read;
  });

  it("re-fetches a claimed early GET instead of returning the previous account's response", async () => {
    const { fakeWindow } = installFakeDom();
    const { started, pending } = installFetch();
    const early = deferred<Response | null>();
    installEarly(fakeWindow, { "/api/sessions": early.promise });
    const read = identityFetch("/api/sessions");
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    await flush();
    expect(started).toEqual(["/api/sessions"]);
    const fresh = new Response("fresh");
    pending[0].resolve(fresh);
    expect(await read).toBe(fresh);
    const abandoned = new Response("old");
    early.resolve(abandoned);
    await flush();
    expect(abandoned.bodyUsed).toBe(true);
    expect(started).toHaveLength(1);
  });
});
