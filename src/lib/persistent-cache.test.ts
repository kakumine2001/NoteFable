import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_HINT_KEY } from "./early-workspace";
import {
  accountCacheTag,
  cacheToken,
  evictCached,
  flushPersistentCacheForTests,
  MAX_ENTRY_BYTES,
  MAX_MESSAGE_ENTRIES,
  MAX_PAGE_BYTES,
  memoryCacheBackend,
  NATIVE_CACHE_SCOPE_EVENT,
  messagesCacheKey,
  pageCacheKey,
  PERSISTENT_CACHE_SCOPE_KEY,
  persistableMessages,
  persistentCacheReadable,
  pruneCachedMessages,
  readCached,
  resetPersistentCacheForTests,
  SESSIONS_CACHE_KEY,
  SIGNED_IN_CACHE_MAX_AGE_MS,
  subscribePersistentCacheWipe,
  verifyPersistentCacheAccount,
  wipePersistentCache,
  writeCached,
} from "./persistent-cache";
import { IDENTITY_CHANGE_STORAGE_KEY, markAuthRedirectPending, notifyOtherTabsIdentityChanged, resetWebIdentityForTests, subscribeCrossTabIdentityChange } from "./web-identity";

type Listener = (event: { key: string | null; newValue?: string | null }) => void;

function installDom(options: { hint?: boolean; native?: { cacheScope?: () => unknown } | null } = {}) {
  const store = new Map<string, string>();
  const listeners = new Set<Listener>();
  const events = new Map<string, Set<() => void>>();
  const localStorageFake = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size; },
  };
  const windowFake: Record<string, unknown> = {
    addEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.add(cb);
      else events.set(type, new Set([...(events.get(type) ?? []), cb as unknown as () => void]));
    },
    removeEventListener: (type: string, cb: Listener) => {
      if (type === "storage") listeners.delete(cb);
      else events.get(type)?.delete(cb as unknown as () => void);
    },
  };
  if (options.native) windowFake.NoteFableNative = { postMessage: () => undefined, ...options.native };
  vi.stubGlobal("window", windowFake);
  vi.stubGlobal("localStorage", localStorageFake);
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  if (options.hint !== false) store.set(IDENTITY_HINT_KEY, "1");
  return {
    store,
    fireStorage(key: string, newValue: string | null) {
      for (const listener of listeners) listener({ key, newValue });
    },
    fire(type: string) {
      for (const listener of events.get(type) ?? []) listener();
    },
  };
}

let clock = 1_000_000;
let backend = memoryCacheBackend();

function reset(options: { keepBackend?: boolean } = {}) {
  if (!options.keepBackend) backend = memoryCacheBackend();
  resetPersistentCacheForTests({ backend, now: () => clock });
}

beforeEach(() => {
  clock = 1_000_000;
  resetWebIdentityForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetPersistentCacheForTests();
});

async function write(key: string, value: unknown, options?: { version?: number }) {
  const ok = await writeCached(key, value, cacheToken(), options);
  await flushPersistentCacheForTests();
  return ok;
}

describe("persistent cache (web)", () => {
  it("hydrates what it stored for the same browser identity, across reloads", async () => {
    installDom();
    reset();
    expect(await write(SESSIONS_CACHE_KEY, [{ id: "s1", title: "One" }])).toBe(true);
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s1", title: "One" }]);
    // 読み直し（モジュールの状態は消える、IndexedDB と localStorage は残る）。
    reset({ keepBackend: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s1", title: "One" }]);
  });

  it("overwrites the cached copy with fresh server data (stale-while-revalidate)", async () => {
    installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1", title: "Old" }]);
    const token = cacheToken();
    await writeCached(SESSIONS_CACHE_KEY, [{ id: "s1", title: "New" }], token);
    await flushPersistentCacheForTests();
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s1", title: "New" }]);
  });

  it("wipes everything and hydrates nothing when the identity hint is missing (fresh browser, signed out)", async () => {
    const dom = installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    dom.store.delete(IDENTITY_HINT_KEY);
    reset({ keepBackend: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
    await flushPersistentCacheForTests();
    expect(backend.entries.size).toBe(0);
    expect(dom.store.has(PERSISTENT_CACHE_SCOPE_KEY)).toBe(false);
    // このページで識別子が確立したら（目印が置かれたら）、新しい範囲で書き始める。
    dom.store.set(IDENTITY_HINT_KEY, "1");
    expect(await write(SESSIONS_CACHE_KEY, [{ id: "s2" }])).toBe(true);
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s2" }]);
  });

  it("rejects a write whose request started before an identity change (in-flight guard)", async () => {
    installDom();
    reset();
    const token = cacheToken();
    wipePersistentCache();
    expect(await writeCached(SESSIONS_CACHE_KEY, [{ id: "old" }], token)).toBe(false);
    await flushPersistentCacheForTests();
    expect(backend.entries.size).toBe(0);
  });

  it("wipes on sign-in, sign-out and account deletion in this tab, and stops writing until reload", async () => {
    const dom = installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    const wiped = vi.fn();
    subscribePersistentCacheWipe(wiped);
    notifyOtherTabsIdentityChanged();
    await flushPersistentCacheForTests();
    expect(wiped).toHaveBeenCalledTimes(1);
    expect(backend.entries.size).toBe(0);
    expect(dom.store.has(PERSISTENT_CACHE_SCOPE_KEY)).toBe(false);
    dom.store.set(IDENTITY_HINT_KEY, "1");
    expect(await write(SESSIONS_CACHE_KEY, [{ id: "s2" }])).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("wipes before leaving for Google / Apple sign-in", async () => {
    const dom = installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    markAuthRedirectPending();
    await flushPersistentCacheForTests();
    expect(backend.entries.size).toBe(0);
    expect(dom.store.has(PERSISTENT_CACHE_SCOPE_KEY)).toBe(false);
    // 戻ってきた新しい読み込みは、新しい範囲で始める。
    reset({ keepBackend: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("keeps the current tab's cache when it is the tab that completed a redirect sign-in", async () => {
    installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    notifyOtherTabsIdentityChanged({ thisTabIsCurrent: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s1" }]);
  });

  it("stops another tab from reading or writing after a cross-tab identity change", async () => {
    const dom = installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    const wiped = vi.fn();
    subscribePersistentCacheWipe(wiped);
    const token = cacheToken();
    subscribeCrossTabIdentityChange(() => undefined);
    dom.fireStorage(IDENTITY_CHANGE_STORAGE_KEY, "1:1");
    expect(wiped).toHaveBeenCalledTimes(1);
    dom.store.set(IDENTITY_HINT_KEY, "1");
    expect(await writeCached(SESSIONS_CACHE_KEY, [{ id: "stale" }], token)).toBe(false);
    expect(await writeCached(SESSIONS_CACHE_KEY, [{ id: "stale" }], cacheToken())).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("refuses to write once another tab replaced the scope", async () => {
    const dom = installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    dom.store.set(PERSISTENT_CACHE_SCOPE_KEY, JSON.stringify({ id: "other-tab-scope" }));
    expect(await write(SESSIONS_CACHE_KEY, [{ id: "s2" }])).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("wipes and tells the page when GET /api/account resolves to a different account", async () => {
    installDom();
    reset();
    const alice = accountCacheTag("user:alice@example.com");
    expect(verifyPersistentCacheAccount(alice)).toBe(false);
    await write(SESSIONS_CACHE_KEY, [{ id: "alice-chat" }]);
    reset({ keepBackend: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "alice-chat" }]);
    const wiped = vi.fn();
    subscribePersistentCacheWipe(wiped);
    // Cookie の期限切れ・別の端末での削除で、未ログイン（guest）になっていた。
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    expect(wiped).toHaveBeenCalledTimes(1);
    await flushPersistentCacheForTests();
    expect(backend.entries.size).toBe(0);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("keeps the cache when the account matches", async () => {
    installDom();
    reset();
    const tag = accountCacheTag("user:bob@example.com");
    verifyPersistentCacheAccount(tag);
    await write(SESSIONS_CACHE_KEY, [{ id: "b" }]);
    reset({ keepBackend: true });
    expect(verifyPersistentCacheAccount(tag)).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "b" }]);
  });

  it("does not hydrate a signed-in account's cache that is older than the session lifetime", async () => {
    installDom();
    reset();
    verifyPersistentCacheAccount(accountCacheTag("user:carol@example.com"));
    await write(SESSIONS_CACHE_KEY, [{ id: "c" }]);
    expect(SIGNED_IN_CACHE_MAX_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000);
    clock += SIGNED_IN_CACHE_MAX_AGE_MS;
    reset({ keepBackend: true });
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
    await flushPersistentCacheForTests();
    expect(backend.entries.size).toBe(0);
  });

  it("stores only a hash of the account, never the email", () => {
    const tag = accountCacheTag("user:dave@example.com");
    expect(tag).toMatch(/^user:[0-9a-f]{16}$/);
    expect(tag).not.toContain("dave");
    expect(accountCacheTag("guest")).toBe("guest");
  });

  it("evicts the least recently used chat histories beyond the entry limit", async () => {
    installDom();
    reset();
    for (let index = 0; index < MAX_MESSAGE_ENTRIES; index += 1) {
      clock += 1;
      await write(messagesCacheKey(`s${index}`), [{ id: `m${index}` }]);
    }
    // s0 を最近使ったことにすると、次に追い出されるのは s1。
    clock += 1;
    expect(await readCached(messagesCacheKey("s0"))).toEqual([{ id: "m0" }]);
    await flushPersistentCacheForTests();
    clock += 1;
    await write(messagesCacheKey("new"), [{ id: "n" }]);
    expect(backend.entries.has(messagesCacheKey("s0"))).toBe(true);
    expect(backend.entries.has(messagesCacheKey("s1"))).toBe(false);
    expect(backend.entries.has(messagesCacheKey("new"))).toBe(true);
    expect([...backend.entries.keys()].filter((key) => key.startsWith("messages:"))).toHaveLength(MAX_MESSAGE_ENTRIES);
  });

  it("evicts pages over the byte cap and skips a single entry that is too large", async () => {
    installDom();
    reset();
    const big = "x".repeat(Math.floor(MAX_ENTRY_BYTES * 0.9));
    let written = 0;
    for (let index = 0; written <= MAX_PAGE_BYTES; index += 1) {
      clock += 1;
      await write(pageCacheKey(`p${index}`), { id: `p${index}`, version: 1, data: big }, { version: 1 });
      written += big.length;
    }
    const total = [...backend.entries.values()].filter((entry) => entry.meta.kind === "page").reduce((sum, entry) => sum + entry.meta.bytes, 0);
    expect(total).toBeLessThanOrEqual(MAX_PAGE_BYTES);
    expect(backend.entries.has(pageCacheKey("p0"))).toBe(false);
    expect(await write(pageCacheKey("huge"), { data: "y".repeat(MAX_ENTRY_BYTES + 1) })).toBe(false);
    expect(backend.entries.has(pageCacheKey("huge"))).toBe(false);
  });

  it("never replaces a newer page version with an older one", async () => {
    installDom();
    reset();
    await write(pageCacheKey("p"), { id: "p", version: 5 }, { version: 5 });
    expect(await write(pageCacheKey("p"), { id: "p", version: 4 }, { version: 4 })).toBe(false);
    expect(await readCached(pageCacheKey("p"))).toEqual({ id: "p", version: 5 });
    expect(await write(pageCacheKey("p"), { id: "p", version: 6 }, { version: 6 })).toBe(true);
  });

  it("reads without waiting behind a stalled write", async () => {
    installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s1" }]);
    const base = backend;
    let release = () => undefined as void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    resetPersistentCacheForTests({ backend: { ...base, write: async (meta, json) => { await stalled; await base.write(meta, json); } }, now: () => clock });
    void writeCached(messagesCacheKey("s1"), [{ id: "m1" }], cacheToken());
    expect(await readCached(SESSIONS_CACHE_KEY)).toEqual([{ id: "s1" }]);
    release();
    await flushPersistentCacheForTests();
  });

  it("only refreshes the last-used time of the entry it read (never rolls back a newer write or revives a removed one)", async () => {
    const target = memoryCacheBackend();
    const old = { key: "page:p", scope: "s", kind: "page" as const, bytes: 10, usedAt: 1, version: 1 };
    await target.write({ ...old, version: 2, bytes: 20, usedAt: 2 }, "{}");
    await target.touch({ ...old, usedAt: 9 });
    expect(target.entries.get("page:p")?.meta).toMatchObject({ version: 2, bytes: 20, usedAt: 2 });
    await target.touch({ ...old, version: 2, bytes: 20, usedAt: 9 });
    expect(target.entries.get("page:p")?.meta.usedAt).toBe(9);
    await target.remove(["page:p"]);
    await target.touch({ ...old, version: 2, bytes: 20, usedAt: 10 });
    expect(target.entries.has("page:p")).toBe(false);
  });

  it("recovers from a corrupted entry by dropping it", async () => {
    installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s" }]);
    const entry = backend.entries.get(SESSIONS_CACHE_KEY)!;
    entry.json = "{not json";
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
    await flushPersistentCacheForTests();
    expect(backend.entries.has(SESSIONS_CACHE_KEY)).toBe(false);
  });

  it("ignores and removes entries left from an older scope", async () => {
    installDom();
    reset();
    await write(SESSIONS_CACHE_KEY, [{ id: "s" }]);
    backend.entries.get(SESSIONS_CACHE_KEY)!.meta.scope = "previous-scope";
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
    await flushPersistentCacheForTests();
    expect(backend.entries.has(SESSIONS_CACHE_KEY)).toBe(false);
  });

  it("evicts a session or page that the server reported missing (404)", async () => {
    installDom();
    reset();
    await write(messagesCacheKey("gone"), [{ id: "m" }]);
    await evictCached(messagesCacheKey("gone"));
    expect(await readCached(messagesCacheKey("gone"))).toBeNull();
  });

  it("drops histories of chats that left the server list", async () => {
    installDom();
    reset();
    await write(messagesCacheKey("keep"), [{ id: "a" }]);
    await write(messagesCacheKey("deleted"), [{ id: "b" }]);
    await pruneCachedMessages(["keep"], cacheToken());
    expect(backend.entries.has(messagesCacheKey("keep"))).toBe(true);
    expect(backend.entries.has(messagesCacheKey("deleted"))).toBe(false);
  });

  it("is a no-op during SSR or without storage", async () => {
    vi.stubGlobal("window", undefined);
    reset();
    expect(persistentCacheReadable()).toBe(false);
    expect(await writeCached(SESSIONS_CACHE_KEY, [], cacheToken())).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  it("is a no-op when IndexedDB cannot be opened", async () => {
    installDom();
    resetPersistentCacheForTests({ backend: null });
    expect(await writeCached(SESSIONS_CACHE_KEY, [{ id: "s" }], cacheToken())).toBe(false);
    expect(await readCached(SESSIONS_CACHE_KEY)).toBeNull();
  });

  describe("native app WebView", () => {
    it("binds to the app's settled identity fingerprint", async () => {
      let scope = "fp-a";
      installDom({ hint: false, native: { cacheScope: () => scope } });
      reset();
      expect(await write(pageCacheKey("p"), { id: "p", version: 1 }, { version: 1 })).toBe(true);
      reset({ keepBackend: true });
      expect(await readCached(pageCacheKey("p"))).toEqual({ id: "p", version: 1 });
      // アプリで識別子が変わった（ログアウトなど）：新しい WebView は前の範囲を読まず、消す。
      scope = "fp-b";
      reset({ keepBackend: true });
      expect(await readCached(pageCacheKey("p"))).toBeNull();
      await flushPersistentCacheForTests();
      expect(backend.entries.size).toBe(0);
    });

    it("wipes and stays off while the app identity is unsettled", async () => {
      const dom = installDom({ hint: true, native: { cacheScope: () => "fp" } });
      reset();
      await write(pageCacheKey("p"), { id: "p", version: 1 }, { version: 1 });
      vi.stubGlobal("window", { addEventListener: () => undefined, removeEventListener: () => undefined, NoteFableNative: { postMessage: () => undefined, cacheScope: () => "" } });
      reset({ keepBackend: true });
      expect(await readCached(pageCacheKey("p"))).toBeNull();
      expect(await write(pageCacheKey("p"), { id: "p", version: 2 }, { version: 2 })).toBe(false);
      await flushPersistentCacheForTests();
      expect(backend.entries.size).toBe(0);
      expect(dom.store.has(PERSISTENT_CACHE_SCOPE_KEY)).toBe(false);
    });

    it("wipes a live WebView's pages at once when the app changes the scope, then keeps caching in the new one", async () => {
      let scope = "fp:ns-1";
      const dom = installDom({ hint: false, native: { cacheScope: () => scope } });
      reset();
      expect(await write(pageCacheKey("p"), { id: "p", version: 1 }, { version: 1 })).toBe(true);
      const stale = cacheToken();
      const wiped = vi.fn();
      subscribePersistentCacheWipe(wiped);
      // アプリが /api/account の食い違いで自分のキャッシュを消した：範囲の値が変わり、イベントで知らせてくる。
      scope = "fp:ns-2";
      dom.fire(NATIVE_CACHE_SCOPE_EVENT);
      await flushPersistentCacheForTests();
      expect(wiped).toHaveBeenCalledTimes(1);
      expect(backend.entries.size).toBe(0);
      // 変わる前に始めた取得は書けない。新しい範囲では普通に書いて読める。
      expect(await writeCached(pageCacheKey("p"), { id: "p", version: 1 }, stale, { version: 1 })).toBe(false);
      expect(await write(pageCacheKey("q"), { id: "q", version: 1 }, { version: 1 })).toBe(true);
      expect(await readCached(pageCacheKey("q"))).toEqual({ id: "q", version: 1 });
    });

    it("notices a changed scope on the next read even without the event", async () => {
      let scope = "fp:ns-1";
      installDom({ hint: false, native: { cacheScope: () => scope } });
      reset();
      await write(pageCacheKey("p"), { id: "p", version: 1 }, { version: 1 });
      scope = "";
      expect(await readCached(pageCacheKey("p"))).toBeNull();
      await flushPersistentCacheForTests();
      expect(backend.entries.size).toBe(0);
    });

    it("stays off in an older app that does not pass a cache scope", async () => {
      installDom({ native: {} });
      reset();
      expect(await write(pageCacheKey("p"), { id: "p", version: 1 }, { version: 1 })).toBe(false);
      expect(await readCached(pageCacheKey("p"))).toBeNull();
    });
  });

  describe("persistableMessages", () => {
    it("keeps server messages and strips the render-only key", () => {
      expect(persistableMessages([{ id: "ckabc123", renderKey: "local" }, { id: "ckdef456" }])).toEqual([{ id: "ckabc123" }, { id: "ckdef456" }]);
    });

    it("refuses lists with optimistic, streaming or failed local messages", () => {
      const local = "0b6e9a52-6a43-4f0e-9d7a-2b1c7e5d9f10";
      expect(persistableMessages([{ id: local }])).toBeNull();
      expect(persistableMessages([{ id: "ck1", isGeneratingImage: true }])).toBeNull();
      expect(persistableMessages([{ id: "ck1", failed: true }])).toBeNull();
      expect(persistableMessages([{ id: "ck1", usageLimit: "chat" }])).toBeNull();
      expect(persistableMessages([{ id: "ck1", attachments: [{ id: "a", previewUrl: "blob:x" }] }])).toBeNull();
      expect(persistableMessages([{ id: "ck1", generatedImages: [{ id: "g", dataUrl: "data:image/png;base64,AA" }] }])).toBeNull();
    });
  });
});
