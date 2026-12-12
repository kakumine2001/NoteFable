import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDialogCaches, getCachedWorkspacePages, resetDialogCaches, setCachedWorkspacePages } from "@/lib/dialog-cache";
import { NATIVE_CACHE_SCOPE_EVENT, wipePersistentCache } from "@/lib/persistent-cache";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import {
  clearWhiteboardPreviewCaches,
  ensureWhiteboardPreview,
  getWhiteboardPreviewGeneration,
  MAX_WHITEBOARD_PREVIEW_CHARS,
  MAX_WHITEBOARD_PREVIEW_ENTRIES,
  peekWhiteboardPreview,
  resetWhiteboardPreviewCachesForTests,
  revalidateWhiteboardPreview,
  subscribeWhiteboardPreview,
  subscribeWhiteboardPreviewWipe,
  syncWhiteboardPreviewsWithPages,
} from "./preview-cache";

type Reply = { status?: number; body?: unknown; text?: string };
type Pending = { url: string; resolve: (reply: Reply) => void; reject: (error: Error) => void };

function installBrowser() {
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
      for (const cb of [...(listeners.get(event.type) ?? [])]) cb(event);
      return true;
    },
  };
  const documentListeners = new Map<string, Set<() => void>>();
  const fakeDocument = {
    visibilityState: "visible",
    addEventListener: (type: string, cb: () => void) => {
      if (!documentListeners.has(type)) documentListeners.set(type, new Set());
      documentListeners.get(type)!.add(cb);
    },
  };
  const localMap = new Map<string, string>();
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => localMap.get(key) ?? null,
    setItem: (key: string, value: string) => { localMap.set(key, value); },
    removeItem: (key: string) => { localMap.delete(key); },
  });

  // 既定ではすぐ応答する。hold() の間に始まった取得は、release するまで待たせる。
  const replies = new Map<string, Reply>();
  const pending: Pending[] = [];
  let holding = false;
  const respond = (reply: Reply) => ({
    ok: (reply.status ?? 200) >= 200 && (reply.status ?? 200) < 300,
    status: reply.status ?? 200,
    text: async () => reply.text ?? JSON.stringify(reply.body ?? null),
    json: async () => reply.body ?? null,
  });
  const fetchMock = vi.fn((url: string) => {
    if (holding) {
      return new Promise((resolve, reject) => {
        pending.push({ url, resolve: (reply) => resolve(respond(reply)), reject });
      });
    }
    const reply = replies.get(url);
    if (!reply) return Promise.reject(new Error(`unexpected fetch ${url}`));
    return Promise.resolve(respond(reply));
  });
  vi.stubGlobal("fetch", fetchMock);

  return {
    fetchMock,
    pending,
    fire: (type: string, detail?: unknown) => fakeWindow.dispatchEvent({ type, detail } as unknown as Event),
    storage: (key: string) => fakeWindow.dispatchEvent({ type: "storage", key } as unknown as Event),
    reply: (pageId: string, reply: Reply) => replies.set(`/api/pages/${pageId}`, reply),
    hold: () => { holding = true; },
    unhold: () => { holding = false; },
    fetches: (pageId: string) => fetchMock.mock.calls.filter(([url]) => url === `/api/pages/${pageId}`).length,
  };
}

const board = (id: string, version: number, extra: Record<string, unknown> = {}) => ({
  page: {
    id,
    kind: "whiteboard",
    title: `Board ${id}`,
    icon: null,
    version,
    data: { elements: [{ id: `${id}-el-${version}`, type: "rectangle" }] },
    ...extra,
  },
});

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

function reset() {
  resetWhiteboardPreviewCachesForTests();
  resetDialogCaches();
  resetWebIdentityForTests();
}

let now = 1_000_000;

beforeEach(() => {
  reset();
  now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(async () => {
  await settle();
  reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("shared whiteboard scene cache", () => {
  it("shows a cached board at once and revalidates it in the background", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });

    const seen: string[] = [];
    const unsubscribe = subscribeWhiteboardPreview("b1", () => seen.push(peekWhiteboardPreview("b1").status));
    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    await settle();
    const first = peekWhiteboardPreview("b1");
    expect(first).toMatchObject({ status: "ready", title: "Board b1", version: 1 });
    expect(seen).toEqual(["loading", "ready"]);
    unsubscribe();

    // 少し経ってから開き直す：前の中身がそのまま出て、裏で読み直して新しい版に替わる。
    now += 60_000;
    browser.reply("b1", { body: board("b1", 2) });
    const updates: number[] = [];
    const again = subscribeWhiteboardPreview("b1", () => {
      const entry = peekWhiteboardPreview("b1");
      if (entry.status === "ready") updates.push(entry.version);
    });
    expect(peekWhiteboardPreview("b1")).toBe(first);
    await settle();
    expect(browser.fetches("b1")).toBe(2);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 2 });
    expect(updates).toEqual([2]);
    again();
  });

  it("skips the refetch for a just-fetched board or when the listed version already matches", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 4) });
    subscribeWhiteboardPreview("b1", () => {})();
    await settle();
    expect(browser.fetches("b1")).toBe(1);

    // 取ったばかり：同じノートの別の枠が続けて読んでも GET は増えない。
    subscribeWhiteboardPreview("b1", () => {})();
    ensureWhiteboardPreview("b1");
    await settle();
    expect(browser.fetches("b1")).toBe(1);

    // 時間が経っても、一覧の版がキャッシュと同じなら読み直さない。違えば読み直す。
    now += 60_000;
    subscribeWhiteboardPreview("b1", () => {}, { knownVersion: 4 })();
    await settle();
    expect(browser.fetches("b1")).toBe(1);
    browser.reply("b1", { body: board("b1", 5) });
    subscribeWhiteboardPreview("b1", () => {}, { knownVersion: 5 })();
    await settle();
    expect(browser.fetches("b1")).toBe(2);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 5 });

    // force は常に読み直す。同時の要求は 1 本にまとまる。
    ensureWhiteboardPreview("b1", { force: true });
    ensureWhiteboardPreview("b1", { force: true });
    await settle();
    expect(browser.fetches("b1")).toBe(3);
  });

  it("drops the cached scene when revalidation says the board is gone or is not a whiteboard", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    browser.reply("b2", { body: board("b2", 1) });
    await revalidateWhiteboardPreview("b1");
    await revalidateWhiteboardPreview("b2");

    browser.reply("b1", { status: 404, body: { error: "Page not found." } });
    expect(await revalidateWhiteboardPreview("b1")).toEqual({ status: "missing", message: "Page not found." });
    const gone = peekWhiteboardPreview("b1");
    expect(gone).toMatchObject({ status: "missing", message: "Page not found." });
    expect("data" in gone).toBe(false);

    browser.reply("b2", { body: { page: { id: "b2", kind: "note", title: "A note", version: 3 } } });
    expect((await revalidateWhiteboardPreview("b2")).status).toBe("missing");
    expect(peekWhiteboardPreview("b2").status).toBe("missing");
  });

  it("keeps the cached scene on a failed revalidation, and reports an error only when nothing was cached", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    await revalidateWhiteboardPreview("b1");
    const cached = peekWhiteboardPreview("b1");

    browser.reply("b1", { status: 500, body: { error: "Server error." } });
    expect(await revalidateWhiteboardPreview("b1")).toEqual({ status: "error", message: "Server error." });
    expect(peekWhiteboardPreview("b1")).toBe(cached);

    // 何も無いときの失敗はエラーとして残し、次に見る人が来たら「読み込み中」からやり直す。
    expect((await revalidateWhiteboardPreview("b2")).status).toBe("error");
    expect(peekWhiteboardPreview("b2").status).toBe("error");
    browser.reply("b2", { body: board("b2", 1) });
    const unsubscribe = subscribeWhiteboardPreview("b2", () => {});
    expect(peekWhiteboardPreview("b2").status).toBe("loading");
    await settle();
    expect(peekWhiteboardPreview("b2").status).toBe("ready");
    unsubscribe();
  });

  it("treats an unreadable success response as a failure, not as a deleted board", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    await revalidateWhiteboardPreview("b1");
    const cached = peekWhiteboardPreview("b1");

    // 途中で切れた本文・プロキシが返した HTML など：手元の中身は残す。
    browser.reply("b1", { text: "<html>Sign in to the network</html>" });
    expect((await revalidateWhiteboardPreview("b1")).status).toBe("error");
    expect(peekWhiteboardPreview("b1")).toBe(cached);
    browser.reply("b1", { body: {} });
    expect((await revalidateWhiteboardPreview("b1")).status).toBe("error");
    expect(peekWhiteboardPreview("b1")).toBe(cached);
  });

  it("keeps the same data object when a revalidation returns the same version", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 3) });
    const notified = vi.fn();
    const unsubscribe = subscribeWhiteboardPreview("b1", notified);
    await settle();
    const first = peekWhiteboardPreview("b1");
    notified.mockClear();

    // フォーカスが戻るたびの読み直し：同じ版なら何も替えず、出ているサムネイルを作り直させない。
    now += 60_000;
    ensureWhiteboardPreview("b1", { force: true });
    await settle();
    expect(browser.fetches("b1")).toBe(2);
    expect(peekWhiteboardPreview("b1")).toBe(first);
    expect(first.fetchedAt).toBe(now);
    expect(notified).not.toHaveBeenCalled();

    // タイトルだけ変わっていたら、data の参照はそのままで知らせる。
    browser.reply("b1", { body: board("b1", 3, { title: "Renamed" }) });
    ensureWhiteboardPreview("b1", { force: true });
    await settle();
    const renamed = peekWhiteboardPreview("b1");
    expect(renamed).toMatchObject({ status: "ready", title: "Renamed", version: 3 });
    expect(renamed.status === "ready" && first.status === "ready" && renamed.data === first.data).toBe(true);
    expect(notified).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("re-reads a board restored from Trash even while a request from before the trashing is still running", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    const unsubscribe = subscribeWhiteboardPreview("b1", () => {});
    await settle();

    browser.hold();
    ensureWhiteboardPreview("b1", { force: true });
    const before = browser.pending.splice(0);
    browser.fire("notefable:pages-trashed", { ids: ["b1"] });
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    // すぐ元に戻した：ゴミ箱へ移る前の取得には相乗りせず、新しく読み直す。
    browser.fire("notefable:page-created", { id: "b1" });
    const after = browser.pending.splice(0);
    browser.unhold();
    expect(after).toHaveLength(1);

    before.forEach((request) => request.resolve({ body: board("b1", 1) }));
    await settle();
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    after.forEach((request) => request.resolve({ body: board("b1", 1) }));
    await settle();
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 1 });
    unsubscribe();
  });

  it("evicts the least recently used scenes beyond the entry bound but never one that is on screen", async () => {
    const browser = installBrowser();
    const total = MAX_WHITEBOARD_PREVIEW_ENTRIES + 3;
    for (let i = 0; i < total; i += 1) browser.reply(`b${i}`, { body: board(`b${i}`, 1) });

    // b0 は画面に出ている（購読中）。b1 は後からもう一度使う。
    const pinned = subscribeWhiteboardPreview("b0", () => {});
    await settle();
    for (let i = 1; i < MAX_WHITEBOARD_PREVIEW_ENTRIES; i += 1) await revalidateWhiteboardPreview(`b${i}`);
    now += 60_000;
    subscribeWhiteboardPreview("b1", () => {}, { knownVersion: 1 })();
    for (let i = MAX_WHITEBOARD_PREVIEW_ENTRIES; i < total; i += 1) await revalidateWhiteboardPreview(`b${i}`);

    const cached = Array.from({ length: total }, (_, i) => `b${i}`).filter((id) => peekWhiteboardPreview(id).status === "ready");
    expect(cached).toHaveLength(MAX_WHITEBOARD_PREVIEW_ENTRIES);
    expect(cached).toContain("b0");
    expect(cached).toContain("b1");
    // いちばん古く、使われていない b2〜b4 が捨てられる。
    expect(cached).not.toContain("b2");
    expect(cached).not.toContain("b3");
    expect(cached).not.toContain("b4");
    pinned();
  });

  it("evicts older scenes when the approximate size bound is exceeded", async () => {
    const browser = installBrowser();
    const chunk = Math.ceil(MAX_WHITEBOARD_PREVIEW_CHARS / 3);
    for (const id of ["big1", "big2", "big3", "big4"]) {
      browser.reply(id, { text: JSON.stringify(board(id, 1)) + " ".repeat(chunk) });
      await revalidateWhiteboardPreview(id);
    }
    expect(peekWhiteboardPreview("big1").status).toBe("loading");
    expect(peekWhiteboardPreview("big2").status).toBe("loading");
    expect(peekWhiteboardPreview("big3").status).toBe("ready");
    expect(peekWhiteboardPreview("big4").status).toBe("ready");
  });

  it("follows page-updated, page-meta, pages-trashed and page-created events", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    browser.reply("b2", { body: board("b2", 1) });
    const unsubscribe = subscribeWhiteboardPreview("b1", () => {});
    await revalidateWhiteboardPreview("b2");
    await settle();
    expect(browser.fetches("b1")).toBe(1);

    // 本体つきの更新はそのまま入る（取り直さない）。見ていない白板のキャッシュも同じく新しくなる。
    browser.fire("notefable:page-updated", board("b1", 2).page);
    browser.fire("notefable:page-updated", board("b2", 2).page);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 2, data: { elements: [{ id: "b1-el-2" }] } });
    expect(peekWhiteboardPreview("b2")).toMatchObject({ status: "ready", version: 2 });
    expect(browser.fetches("b1")).toBe(1);
    // 古い版の知らせでは戻さない。
    browser.fire("notefable:page-updated", board("b1", 1).page);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ version: 2 });

    // 本体の無い更新：見ていれば読み直し、見ていなければ捨てて次に開いたときに読み直す。
    browser.reply("b1", { body: board("b1", 3) });
    browser.fire("notefable:page-updated", { id: "b1", kind: "whiteboard", title: "Board b1", version: 3 });
    browser.fire("notefable:page-updated", { id: "b2", kind: "whiteboard", title: "Board b2", version: 3 });
    await settle();
    expect(browser.fetches("b1")).toBe(2);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 3 });
    expect(peekWhiteboardPreview("b2").status).toBe("loading");
    expect(browser.fetches("b2")).toBe(1);

    browser.fire("notefable:page-meta", { id: "b1", title: "Renamed", icon: "🧪" });
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", title: "Renamed", icon: "🧪", version: 3 });

    // title や icon を省いた更新では、覚えているタイトル・アイコンを消さない。
    browser.fire("notefable:page-updated", { id: "b1", kind: "whiteboard", version: 4, data: { elements: [{ id: "b1-el-4", type: "rectangle" }] } });
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", title: "Renamed", icon: "🧪", version: 4 });

    // ゴミ箱へ：すぐ「利用できません」。取得中だった応答が後から届いても戻さない。
    browser.hold();
    ensureWhiteboardPreview("b1", { force: true });
    browser.fire("notefable:pages-trashed", { ids: ["b1"] });
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    browser.pending.splice(0).forEach((request) => request.resolve({ body: board("b1", 3) }));
    browser.unhold();
    await settle();
    expect(peekWhiteboardPreview("b1").status).toBe("missing");

    // ゴミ箱から戻した：見ている白板は読み直す。
    browser.reply("b1", { body: board("b1", 3) });
    browser.fire("notefable:page-created", { id: "b1" });
    await settle();
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 3 });
    unsubscribe();

    // 見ていない白板の「利用できません」は、戻したら捨てる（次に開いたとき、古い結果を出さない）。
    browser.fire("notefable:pages-trashed", ["b1"]);
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    browser.fire("notefable:page-created", { id: "b1" });
    expect(peekWhiteboardPreview("b1").status).toBe("loading");
  });

  it("follows the workspace page list for versions, titles and removed boards", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    browser.reply("b2", { body: board("b2", 1) });
    browser.reply("b3", { body: board("b3", 1) });
    const unsubscribe = subscribeWhiteboardPreview("b1", () => {});
    await revalidateWhiteboardPreview("b2");
    await revalidateWhiteboardPreview("b3");
    await settle();
    now += 60_000;

    browser.reply("b1", { body: board("b1", 2) });
    syncWhiteboardPreviewsWithPages([
      { id: "b1", kind: "whiteboard", title: "Board b1", icon: null, version: 2 },
      { id: "b2", kind: "whiteboard", title: "Board b2", icon: null, version: 2 },
    ]);
    await settle();
    // 見ている白板は新しい版を読み直す。見ていない白板は、版が違う・一覧に無いものを捨てる。
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", version: 2 });
    expect(peekWhiteboardPreview("b2").status).toBe("loading");
    expect(peekWhiteboardPreview("b3").status).toBe("loading");
    expect(browser.fetches("b2")).toBe(1);

    syncWhiteboardPreviewsWithPages([{ id: "b1", kind: "whiteboard", title: "New title", icon: "📌", version: 2 }]);
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", title: "New title", icon: "📌" });
    expect(browser.fetches("b1")).toBe(2);

    syncWhiteboardPreviewsWithPages([{ id: "other", kind: "note", title: "Note", icon: null, version: 1 }]);
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    unsubscribe();
  });
});

describe("identity isolation", () => {
  const wipes: [string, (browser: ReturnType<typeof installBrowser>) => void][] = [
    ["another tab signing in or out", (browser) => browser.storage(IDENTITY_CHANGE_STORAGE_KEY)],
    ["the app changing its cache scope in /note-embed", (browser) => browser.fire(NATIVE_CACHE_SCOPE_EVENT)],
    ["the dialog caches noticing a new identity", () => clearDialogCaches()],
    ["this tab wiping its stored data for a new identity", () => wipePersistentCache()],
    ["a direct wipe", () => clearWhiteboardPreviewCaches()],
  ];

  it.each(wipes)("wipes every cached scene and rejects in-flight writes on %s", async (_name, wipe) => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1, { title: "Old account board" }) });
    browser.reply("b2", { body: board("b2", 1, { title: "Old account board 2" }) });
    await revalidateWhiteboardPreview("b1");
    await revalidateWhiteboardPreview("b2");
    const generation = getWhiteboardPreviewGeneration();
    const wiped = vi.fn();
    const stopWipeListener = subscribeWhiteboardPreviewWipe(wiped);

    // 前の識別子で始めた取得が、識別子の変更後に届く。
    browser.hold();
    const inflight = revalidateWhiteboardPreview("b2");
    const old = browser.pending.splice(0);
    browser.unhold();

    wipe(browser);

    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    expect(peekWhiteboardPreview("b2").status).toBe("loading");
    expect(getWhiteboardPreviewGeneration()).toBeGreaterThan(generation);
    expect(wiped).toHaveBeenCalled();

    old.forEach((request) => request.resolve({ body: board("b2", 9, { title: "Old account board 2" }) }));
    expect(await inflight).toEqual({ status: "stale" });
    await settle();
    expect(peekWhiteboardPreview("b2").status).toBe("loading");
    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    stopWipeListener();
  });

  it("reloads boards that are on screen under the new identity after a wipe", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    const statuses: string[] = [];
    const unsubscribe = subscribeWhiteboardPreview("b1", () => statuses.push(peekWhiteboardPreview("b1").status));
    await settle();
    expect(peekWhiteboardPreview("b1").status).toBe("ready");

    // 新しい識別子の持ち物ではない：404 →「利用できません」。前の中身は残らない。
    browser.reply("b1", { status: 404, body: { error: "Page not found." } });
    browser.storage(IDENTITY_CHANGE_STORAGE_KEY);
    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    await settle();
    expect(browser.fetches("b1")).toBe(2);
    expect(peekWhiteboardPreview("b1").status).toBe("missing");
    expect(statuses.at(-1)).toBe("missing");
    unsubscribe();
  });

  it("does not let a write started before the wipe win over a request started after it", async () => {
    const browser = installBrowser();
    browser.hold();
    const before = revalidateWhiteboardPreview("b1");
    const old = browser.pending.splice(0);
    browser.fire(NATIVE_CACHE_SCOPE_EVENT);
    const after = revalidateWhiteboardPreview("b1");
    const fresh = browser.pending.splice(0);
    browser.unhold();
    expect(after).not.toBe(before);

    fresh.forEach((request) => request.resolve({ body: board("b1", 1, { title: "New account board" }) }));
    expect((await after).status).toBe("ready");
    old.forEach((request) => request.resolve({ body: board("b1", 7, { title: "Old account board" }) }));
    expect(await before).toEqual({ status: "stale" });
    await settle();
    expect(peekWhiteboardPreview("b1")).toMatchObject({ status: "ready", title: "New account board", version: 1 });
  });

  it("keeps the board and dialog caches when iOS repeats its current scope on a page switch", async () => {
    const browser = installBrowser();
    let scope = "account-1";
    Object.assign(window, { NoteFableNative: { cacheScope: () => scope } });
    browser.reply("b1", { body: board("b1", 1) });
    await revalidateWhiteboardPreview("b1");
    setCachedWorkspacePages([{ id: "b1", kind: "whiteboard", title: "Board", icon: null }]);
    browser.fire(NATIVE_CACHE_SCOPE_EVENT);
    expect(peekWhiteboardPreview("b1").status).toBe("ready");
    expect(getCachedWorkspacePages()).toHaveLength(1);
    scope = "account-2";
    browser.fire(NATIVE_CACHE_SCOPE_EVENT);
    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    expect(getCachedWorkspacePages()).toBeNull();
  });

  it("clears the shared dialog workspace-pages cache on native cache-scope change", async () => {
    const browser = installBrowser();
    browser.reply("b1", { body: board("b1", 1) });
    await revalidateWhiteboardPreview("b1");
    setCachedWorkspacePages([{ id: "b1", kind: "whiteboard", title: "Old account board", icon: null }]);
    expect(getCachedWorkspacePages()).toHaveLength(1);

    browser.fire(NATIVE_CACHE_SCOPE_EVENT);

    expect(peekWhiteboardPreview("b1").status).toBe("loading");
    expect(getCachedWorkspacePages()).toBeNull();
  });
});
