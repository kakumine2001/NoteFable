import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDialogCaches, resetDialogCaches } from "@/lib/dialog-cache";
import { NATIVE_CACHE_SCOPE_EVENT, resetPersistentCacheForTests, wipePersistentCache } from "@/lib/persistent-cache";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import { NOTE_CHAT_DELETED_EVENT } from "@/lib/page-assistant-events";
import {
  fetchNoteChats,
  fetchSessionMessages,
  getCachedNoteChats,
  getCachedSessionMessages,
  invalidatePageAssistantCache,
  MAX_CONCURRENT_PAGE_ASSISTANT_PREFETCHES,
  PAGE_ASSISTANT_PREFETCH_FRESH_MS,
  prefetchPageAssistant,
  prefetchSessionMessages,
  resetPageAssistantCacheForTests,
} from "@/lib/page-assistant-cache";
import type { Message } from "@/types/chat";

// ページの AI アシスタントの控え（page-assistant-cache.ts）：サーバーの応答だけを、識別子ごとにメモリに持つ。

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function response(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const chat = (id: string, title = id) => ({ id, title, updatedAt: "2026-12-10T00:00:00.000Z" });
const messages = (text: string): Message[] => [
  { id: `${text}-q`, role: "USER", content: text },
  { id: `${text}-a`, role: "ASSISTANT", content: `answer to ${text}` },
];

function installFakeWindow() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const win: Record<string, unknown> = {
    addEventListener: (type: string, fn: (event: Event) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => { listeners.get(type)?.delete(fn); },
  };
  vi.stubGlobal("window", win);
  return {
    fire: (type: string, event: Record<string, unknown> = {}) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, ...event } as unknown as Event);
    },
    // アプリの WebView の cacheScope()（/note-embed）。
    setNativeScope: (scope: string) => { win.NoteFableNative = { cacheScope: () => scope }; },
  };
}

// URL ごとに、テストが答えるまで待たせる fetch。
function installFetch() {
  const calls: Array<{ url: string; answer: Deferred<ReturnType<typeof response>> }> = [];
  const fetchMock = vi.fn((url: string) => {
    const answer = deferred<ReturnType<typeof response>>();
    calls.push({ url, answer });
    return answer.promise;
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    urls: () => calls.map((call) => call.url),
    answer(index: number, body: unknown, status = 200) {
      calls[index].answer.resolve(response(body, status));
    },
  };
}

let browser: ReturnType<typeof installFakeWindow>;

beforeEach(() => {
  vi.unstubAllGlobals();
  resetPageAssistantCacheForTests();
  resetDialogCaches();
  resetWebIdentityForTests();
  resetPersistentCacheForTests();
  browser = installFakeWindow();
  vi.stubGlobal("navigator", { onLine: true, connection: { saveData: false } });
});

afterEach(() => {
  resetPageAssistantCacheForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("page assistant cache", () => {
  it("keeps the server's list and messages for the next open, and joins a request already on the way", async () => {
    const net = installFetch();
    expect(getCachedNoteChats("page-1")).toBeNull();
    const first = fetchNoteChats("page-1");
    const second = fetchNoteChats("page-1");
    expect(net.fetchMock).toHaveBeenCalledTimes(1);
    expect(net.fetchMock).toHaveBeenCalledWith("/api/sessions?noteId=page-1", expect.objectContaining({ cache: "no-store" }));
    net.answer(0, { sessions: [{ ...chat("s1"), extra: "dropped" }] });
    expect(await first).toEqual({ status: "ok", chats: [chat("s1")] });
    expect(await second).toEqual({ status: "ok", chats: [chat("s1")] });
    expect(getCachedNoteChats("page-1")).toEqual([chat("s1")]);

    const loaded = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("hello") });
    expect(await loaded).toEqual({ status: "ok", messages: messages("hello") });
    expect(getCachedSessionMessages("s1")).toEqual(messages("hello"));
    // 終わった応答は使い回さない（開くたびにサーバーへ取り直す）。
    void fetchNoteChats("page-1");
    expect(net.fetchMock).toHaveBeenCalledTimes(3);
  });

  it("reports a deleted conversation as missing and forgets it; a failure keeps nothing new", async () => {
    const net = installFetch();
    const seeded = fetchSessionMessages("s1");
    net.answer(0, { messages: messages("old") });
    await seeded;
    const gone = fetchSessionMessages("s1");
    net.answer(1, { error: "not found" }, 404);
    expect(await gone).toEqual({ status: "missing" });
    expect(getCachedSessionMessages("s1")).toBeNull();

    const failed = fetchNoteChats("page-1");
    net.answer(2, { error: "boom" }, 500);
    expect(await failed).toEqual({ status: "failed" });
    expect(getCachedNoteChats("page-1")).toBeNull();
  });

  it("drops the copies a send made stale, and does not write an answer to a request started before", async () => {
    const net = installFetch();
    const seededList = fetchNoteChats("page-1");
    net.answer(0, { sessions: [chat("s1")] });
    await seededList;
    const seededMessages = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("before") });
    await seededMessages;

    const listBefore = fetchNoteChats("page-1");
    const messagesBefore = fetchSessionMessages("s1");
    invalidatePageAssistantCache("page-1", "s1");
    expect(getCachedNoteChats("page-1")).toBeNull();
    expect(getCachedSessionMessages("s1")).toBeNull();
    // 消したあとの読み込みは、消す前に始めた取得に相乗りしない。
    void fetchNoteChats("page-1");
    expect(net.fetchMock).toHaveBeenCalledTimes(5);

    net.answer(2, { sessions: [chat("s1", "stale")] });
    net.answer(3, { messages: messages("stale") });
    // 古い応答を、画面で送り先を確かめるのにも使わせない。
    expect(await listBefore).toEqual({ status: "failed" });
    expect(await messagesBefore).toEqual({ status: "failed" });
    expect(getCachedNoteChats("page-1")).toBeNull();
    expect(getCachedSessionMessages("s1")).toBeNull();
    net.answer(4, { sessions: [chat("s1", "fresh")] });
    await settle();
    expect(getCachedNoteChats("page-1")).toEqual([chat("s1", "fresh")]);
  });

  it.each([
    ["sign-in, sign-out or account mismatch in this tab (dialog caches)", () => clearDialogCaches()],
    ["persistent cache wipe", () => wipePersistentCache()],
    ["cross-tab identity change", () => browser.fire("storage", { key: IDENTITY_CHANGE_STORAGE_KEY })],
  ])("forgets everything on an identity change: %s", async (_label, change) => {
    const net = installFetch();
    const list = fetchNoteChats("page-1");
    net.answer(0, { sessions: [chat("s1")] });
    await list;
    const loaded = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("mine") });
    await loaded;
    expect(getCachedNoteChats("page-1")).not.toBeNull();

    change();
    expect(getCachedNoteChats("page-1")).toBeNull();
    expect(getCachedSessionMessages("s1")).toBeNull();
  });

  it("forgets everything when the app changes its cache scope, and keeps it when the app repeats the same scope on a page switch", async () => {
    browser.setNativeScope("fp:a|ns-1");
    const net = installFetch();
    const list = fetchNoteChats("page-1");
    net.answer(0, { sessions: [chat("s1")] });
    await list;
    expect(getCachedNoteChats("page-1")).toEqual([chat("s1")]);

    // iOS はページを切り替えるたびに、同じ値でも知らせてくる。
    browser.fire(NATIVE_CACHE_SCOPE_EVENT);
    expect(getCachedNoteChats("page-1")).toEqual([chat("s1")]);

    browser.setNativeScope("fp:b|ns-2");
    browser.fire(NATIVE_CACHE_SCOPE_EVENT);
    expect(getCachedNoteChats("page-1")).toBeNull();
  });

  it("forgets a conversation deleted in Chats: its messages, its row in cached lists, and answers to requests started before", async () => {
    const net = installFetch();
    const list = fetchNoteChats("page-1");
    net.answer(0, { sessions: [chat("s2"), chat("s1")] });
    await list;
    const loaded = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("old") });
    await loaded;
    const listAgain = fetchNoteChats("page-1");

    browser.fire(NOTE_CHAT_DELETED_EVENT, { detail: { id: "s1" } });
    expect(getCachedSessionMessages("s1")).toBeNull();
    expect(getCachedNoteChats("page-1")).toEqual([chat("s2")]);
    // 消す前に出した一覧の応答は書かない（消した会話を戻さない）。
    net.answer(2, { sessions: [chat("s2"), chat("s1")] });
    expect(await listAgain).toEqual({ status: "failed" });
    expect(getCachedNoteChats("page-1")).toEqual([chat("s2")]);
  });

  it("drops the messages of a conversation the server no longer lists for the page", async () => {
    const net = installFetch();
    const list = fetchNoteChats("page-1");
    net.answer(0, { sessions: [chat("s2"), chat("s1")] });
    await list;
    const loaded = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("old") });
    await loaded;
    const fresh = fetchNoteChats("page-1");
    const delayed = fetchSessionMessages("s1");
    net.answer(2, { sessions: [chat("s2")] });
    await fresh;
    net.answer(3, { messages: messages("deleted") });
    expect(await delayed).toEqual({ status: "failed" });
    expect(getCachedSessionMessages("s1")).toBeNull();
  });

  it("ignores an obsolete 404 after a newer request confirmed the conversation", async () => {
    const net = installFetch();
    const old = fetchSessionMessages("s1");
    invalidatePageAssistantCache("page-1", "s1");
    const fresh = fetchSessionMessages("s1");
    net.answer(1, { messages: messages("fresh") });
    await fresh;
    net.answer(0, {}, 404);
    expect(await old).toEqual({ status: "failed" });
    expect(getCachedSessionMessages("s1")).toEqual(messages("fresh"));
  });

  it("never uses an answer that arrives after the identity changed: it asks again once under the new identity", async () => {
    const net = installFetch();
    const pending = fetchNoteChats("page-1");
    clearDialogCaches();
    net.answer(0, { sessions: [chat("someone-else")] });
    await settle();
    expect(net.urls()).toEqual(["/api/sessions?noteId=page-1", "/api/sessions?noteId=page-1"]);
    expect(getCachedNoteChats("page-1")).toBeNull();
    net.answer(1, { sessions: [chat("mine")] });
    expect(await pending).toEqual({ status: "ok", chats: [chat("mine")] });
    expect(getCachedNoteChats("page-1")).toEqual([chat("mine")]);
  });

  it("prefetches the page's list and its latest conversation, and skips what it fetched recently", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T00:00:00.000Z"));
    const net = installFetch();
    prefetchPageAssistant("page-1");
    expect(net.urls()).toEqual(["/api/sessions?noteId=page-1"]);
    net.answer(0, { sessions: [chat("s2"), chat("s1")] });
    await settle();
    expect(net.urls()).toEqual(["/api/sessions?noteId=page-1", "/api/sessions/s2/messages"]);
    net.answer(1, { messages: messages("latest") });
    await settle();
    expect(getCachedSessionMessages("s2")).toEqual(messages("latest"));

    // 新しい控えがある間は取りに行かない。
    prefetchPageAssistant("page-1");
    await settle();
    expect(net.fetchMock).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + PAGE_ASSISTANT_PREFETCH_FRESH_MS);
    prefetchPageAssistant("page-1");
    expect(net.fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not prefetch again right after a prefetch that failed, but an open still asks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T00:00:00.000Z"));
    const net = installFetch();
    prefetchPageAssistant("page-1");
    net.answer(0, { error: "boom" }, 500);
    await settle();
    prefetchPageAssistant("page-1");
    prefetchSessionMessages("s1");
    net.answer(1, { error: "boom" }, 500);
    await settle();
    prefetchSessionMessages("s1");
    expect(net.urls()).toEqual(["/api/sessions?noteId=page-1", "/api/sessions/s1/messages"]);
    // 開いたときの読み込みは、先読みの間隔に関係なく取りに行く。
    void fetchNoteChats("page-1");
    expect(net.fetchMock).toHaveBeenCalledTimes(3);
    net.answer(2, { sessions: [] });
    await settle();
    vi.setSystemTime(Date.now() + PAGE_ASSISTANT_PREFETCH_FRESH_MS);
    prefetchSessionMessages("s1");
    expect(net.fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not prefetch with data saver, on 2G, offline, or outside a browser", async () => {
    const net = installFetch();
    vi.stubGlobal("navigator", { onLine: true, connection: { saveData: true } });
    prefetchPageAssistant("page-1");
    prefetchSessionMessages("s1");
    vi.stubGlobal("navigator", { onLine: true, connection: { effectiveType: "2g" } });
    prefetchPageAssistant("page-1");
    vi.stubGlobal("navigator", { onLine: false });
    prefetchPageAssistant("page-1");
    prefetchSessionMessages("s1");
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("window", undefined);
    prefetchPageAssistant("page-1");
    await settle();
    expect(net.fetchMock).not.toHaveBeenCalled();
  });

  it("runs at most two message prefetches at once and never duplicates one on the way", async () => {
    const net = installFetch();
    prefetchSessionMessages("s1");
    prefetchSessionMessages("s1");
    prefetchSessionMessages("s2");
    prefetchSessionMessages("s3");
    expect(MAX_CONCURRENT_PAGE_ASSISTANT_PREFETCHES).toBe(2);
    expect(net.urls()).toEqual(["/api/sessions/s1/messages", "/api/sessions/s2/messages"]);
    net.answer(0, { messages: messages("one") });
    await settle();
    prefetchSessionMessages("s3");
    expect(net.urls()).toEqual(["/api/sessions/s1/messages", "/api/sessions/s2/messages", "/api/sessions/s3/messages"]);
  });

  it("keeps the message copies within a size budget, oldest first out", async () => {
    const net = installFetch();
    const huge: Message[] = [{ id: "big", role: "ASSISTANT", content: "x".repeat(2 * 1024 * 1024) }];
    const tooBig = fetchSessionMessages("huge");
    net.answer(0, { messages: huge });
    expect(await tooBig).toEqual({ status: "ok", messages: huge });
    expect(getCachedSessionMessages("huge")).toBeNull();

    const half: Message[] = [{ id: "half", role: "ASSISTANT", content: "y".repeat(800 * 1024) }];
    for (const [index, id] of ["a", "b", "c"].entries()) {
      const loaded = fetchSessionMessages(id);
      net.answer(index + 1, { messages: half });
      await loaded;
    }
    expect(getCachedSessionMessages("a")).toBeNull();
    expect(getCachedSessionMessages("b")).not.toBeNull();
    expect(getCachedSessionMessages("c")).not.toBeNull();
  });
});
