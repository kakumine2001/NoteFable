import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearSaveError, getAccountSnapshot, loadAccount, resetAccountStore, saveLocaleIfSignedIn, saveProfile, settled, uploadPhoto } from "./account-store";
import { getDialogCacheEpoch, subscribeDialogCacheClear } from "./dialog-cache";
import { applyProfileEdit, profileEditChanges, type AccountUser } from "./user-profile";
import {
  hasEstablishedIdentity,
  IDENTITY_CHANGE_STORAGE_KEY,
  markAuthRedirectPending,
  resetWebIdentityForTests,
  subscribeCrossTabIdentityChange,
} from "./web-identity";

const base: AccountUser = {
  name: "Mine Kaku", googleName: "Mine Kaku", email: "a@example.com", image: "https://example.com/p.png",
  displayName: null, icon: null, avatarUrl: null, locale: null,
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// 返事を保留できる偽の fetch。送られた順にサーバーが処理した状態を再現する。
function fakeServer() {
  let server = { ...base };
  const calls: { method: string; body: unknown }[] = [];
  const gates: (() => void)[] = [];
  let failNext = 0;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (url === "/api/account" && method === "GET") return Response.json({ configured: true, user: server });
    if (url === "/api/account" && method === "PATCH") {
      const patch = JSON.parse(String(init?.body));
      calls.push({ method, body: patch });
      await new Promise<void>((resolve) => gates.push(resolve));
      if (failNext > 0) { failNext -= 1; return Response.json({ error: "Could not save." }, { status: 500 }); }
      server = applyProfileEdit(server, patch);
      return Response.json({ user: server });
    }
    if (url === "/api/account/avatar" && method === "POST") {
      calls.push({ method, body: "photo" });
      await new Promise<void>((resolve) => gates.push(resolve));
      server = { ...server, avatarUrl: "/api/account/avatar?v=new", icon: null };
      return Response.json({ user: server }, { status: 201 });
    }
    return new Response("{}", { status: 404 });
  });
  const release = async () => { await tick(); gates.shift()?.(); await tick(); };
  return { fetchMock, calls, release, failNext: (n = 1) => { failNext = n; } };
}

async function ready(fake: ReturnType<typeof fakeServer>) {
  vi.stubGlobal("fetch", fake.fetchMock);
  loadAccount();
  await tick();
}

describe("profile edits (pure rules)", () => {
  it("drops the uploaded photo when an icon is chosen or the Google look is restored", () => {
    const withPhoto = { ...base, avatarUrl: "/api/account/avatar?v=x" };
    expect(applyProfileEdit(withPhoto, { icon: "🦊" })).toMatchObject({ icon: "🦊", avatarUrl: null });
    expect(applyProfileEdit(withPhoto, { icon: null })).toMatchObject({ icon: null, avatarUrl: null });
    expect(applyProfileEdit(withPhoto, { displayName: "Kaku" })).toMatchObject({ name: "Kaku", avatarUrl: "/api/account/avatar?v=x" });
    // 表示言語を変えても、名前・写真はそのまま。
    expect(applyProfileEdit(withPhoto, { locale: "ja" })).toMatchObject({ locale: "ja", avatarUrl: "/api/account/avatar?v=x" });
    expect(profileEditChanges(base, { locale: "ja" })).toBe(true);
    expect(profileEditChanges({ ...base, locale: "ja" }, { locale: "ja" })).toBe(false);
    expect(applyProfileEdit({ ...base, locale: "ja" }, { locale: null }).locale).toBeNull();
    expect(applyProfileEdit({ ...base, locale: "ja" }, { displayName: "New" }).locale).toBe("ja");
    expect(profileEditChanges({ ...base, locale: "ja" }, { locale: null })).toBe(true);
  });

  it("does not resend an edit that changes nothing", () => {
    expect(profileEditChanges(base, { displayName: null })).toBe(false);
    expect(profileEditChanges({ ...base, displayName: "Kaku", name: "Kaku" }, { displayName: "Kaku" })).toBe(false);
    expect(profileEditChanges(base, { displayName: "Kaku" })).toBe(true);
    // 写真があるときに「アイコンなし」を選ぶのは、写真を外す変更
    expect(profileEditChanges({ ...base, avatarUrl: "/x" }, { icon: null })).toBe(true);
  });
});

describe("account store", () => {
  beforeEach(() => {
    resetAccountStore();
    vi.unstubAllGlobals();
  });

  it("sends edits one at a time, in the order they were made", async () => {
    const fake = fakeServer();
    await ready(fake);

    const first = saveProfile({ displayName: "Foo" });
    const second = saveProfile({ icon: "🦊" });
    await tick();
    // 先の保存が終わるまで、次は送らない
    expect(fake.calls).toEqual([{ method: "PATCH", body: { displayName: "Foo" } }]);
    await fake.release();
    await first;
    expect(fake.calls.map((call) => call.body)).toEqual([{ displayName: "Foo" }, { icon: "🦊" }]);
    await fake.release();
    await second;
    await settled();
  });

  it("ignores a second identical save (Enter followed by blur)", async () => {
    const fake = fakeServer();
    await ready(fake);
    const a = saveProfile({ displayName: "Foo" });
    const b = saveProfile({ displayName: "Foo" });
    await fake.release();
    await Promise.all([a, b]);
    expect(fake.calls).toHaveLength(1);
  });

  it("keeps a later edit when an earlier save fails", async () => {
    const fake = fakeServer();
    await ready(fake);
    fake.failNext(1);
    const first = saveProfile({ displayName: "Bad" });
    const second = saveProfile({ icon: "🦊" });
    await fake.release();
    await first;
    await fake.release();
    await second;
    const reloaded = await (await fake.fetchMock("/api/account")).json();
    // サーバーには 2 つ目の編集だけが入っている（1 つ目は失敗）
    expect(reloaded.user).toMatchObject({ displayName: null, icon: "🦊" });
  });

  it("puts a photo upload in the same order as the edits around it", async () => {
    const fake = fakeServer();
    await ready(fake);
    const save = saveProfile({ displayName: "Foo" });
    const upload = uploadPhoto(new Blob(["x"]));
    await tick();
    expect(fake.calls).toHaveLength(1);
    await fake.release();
    await save;
    await fake.release();
    await expect(upload).resolves.toBe("");
    expect(fake.calls.map((call) => call.body)).toEqual([{ displayName: "Foo" }, "photo"]);
  });

  it("settled() waits for every save that is still in flight", async () => {
    const fake = fakeServer();
    await ready(fake);
    saveProfile({ displayName: "Foo" });
    let done = false;
    void settled().then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 5));
    expect(done).toBe(false);
    await fake.release();
    await settled();
    expect(done).toBe(true);
  });

  it("keeps showing a later optimistic edit while an earlier one is still being saved, even after the earlier one fails", async () => {
    const fake = fakeServer();
    await ready(fake);
    fake.failNext(1);
    const first = saveProfile({ displayName: "Bad" });
    const second = saveProfile({ icon: "🦊" });
    // 2 つとも送信待ち: 画面は両方の編集を反映している
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Bad", icon: "🦊" });
    await fake.release();
    await first;
    // 1 つ目は失敗して外れ、2 つ目はまだ反映されたまま（巻き戻らない）。エラーも出ている
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Mine Kaku", icon: "🦊" });
    expect(getAccountSnapshot().saveError).toBe("Could not save.");
    await fake.release();
    await second;
    // 後の編集が保存できたら、先のエラー表示は消える
    expect(getAccountSnapshot().saveError).toBe("");
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Mine Kaku", icon: "🦊" });
  });

  it("an upload response keeps the edits that are still waiting", async () => {
    const fake = fakeServer();
    await ready(fake);
    const upload = uploadPhoto(new Blob(["x"]));
    const save = saveProfile({ displayName: "After upload" });
    await fake.release();
    await upload;
    expect(getAccountSnapshot().account?.user).toMatchObject({ avatarUrl: "/api/account/avatar?v=new", name: "After upload" });
    await fake.release();
    await save;
    expect(getAccountSnapshot().account?.user).toMatchObject({ avatarUrl: "/api/account/avatar?v=new", displayName: "After upload" });
  });

  it("retries loading the account after a failed first request", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++calls === 1 ? new Response("{}", { status: 500 }) : Response.json({ configured: true, user: base }))));
    loadAccount();
    await vi.advanceTimersByTimeAsync(0);
    expect(getAccountSnapshot().account).toBeNull();
    await vi.advanceTimersByTimeAsync(2100);
    expect(getAccountSnapshot().account?.user?.name).toBe("Mine Kaku");
    vi.useRealTimers();
  });

  it("clearSaveError is safe to call when nothing failed", () => {
    expect(() => clearSaveError()).not.toThrow();
  });

  it("saves the landing page's language through the store once the account is loaded", async () => {
    const fake = fakeServer();
    await ready(fake);
    saveLocaleIfSignedIn("ja");
    // 返事を待たずに手元の状態が変わる（/app に戻っても古い言語に切り戻されない）。
    expect(getAccountSnapshot().account?.user?.locale).toBe("ja");
    await fake.release();
    await settled();
    expect(fake.calls).toEqual([{ method: "PATCH", body: { locale: "ja" } }]);
  });

  it("sends the landing page's language directly when the account was not read on this page", async () => {
    const fake = fakeServer();
    vi.stubGlobal("fetch", fake.fetchMock);
    saveLocaleIfSignedIn("zh");
    await tick();
    expect(fake.calls).toEqual([{ method: "PATCH", body: { locale: "zh" } }]);
  });

  it("marks identity established only for signed-in accounts and notifies other tabs after an OAuth redirect", async () => {
    resetWebIdentityForTests();
    const localMap = new Map<string, string>();
    const sessionMap = new Map<string, string>();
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

    // Anonymous /api/account does NOT mark identity established.
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ configured: true, user: null })));
    loadAccount();
    await tick();
    expect(hasEstablishedIdentity()).toBe(false);

    // Returning from OAuth redirect with a signed-in user establishes identity and notifies OTHER tabs only.
    resetAccountStore();
    resetWebIdentityForTests();
    markAuthRedirectPending();
    const sameTabSpy = vi.fn();
    const unsub = subscribeCrossTabIdentityChange(sameTabSpy);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ configured: true, user: base })));
    loadAccount();
    await tick();

    expect(hasEstablishedIdentity()).toBe(true);
    expect(sameTabSpy).not.toHaveBeenCalled();
    expect(localMap.has(IDENTITY_CHANGE_STORAGE_KEY)).toBe(true);
    unsub();
    resetWebIdentityForTests();
  });
});

describe("Auto account preference", () => {
  beforeEach(() => { resetAccountStore(); vi.unstubAllGlobals(); });
  it("sends null when restoring Auto and rolls back a rejected save", async () => {
    const fake = fakeServer();
    await ready(fake);
    const manual = saveProfile({ locale: "ja" });
    await fake.release();
    await manual;
    fake.failNext(1);
    const automatic = saveProfile({ locale: null });
    expect(getAccountSnapshot().account?.user?.locale).toBeNull();
    await fake.release();
    await automatic;
    expect(fake.calls.at(-1)?.body).toEqual({ locale: null });
    expect(getAccountSnapshot().account?.user?.locale).toBe("ja");
    expect(getAccountSnapshot().saveError).not.toBe("");
  });
  it("saves landing Auto as null", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    await expect(saveLocaleIfSignedIn("auto")).resolves.toBe("");
    expect(fetch).toHaveBeenCalledWith("/api/account", expect.objectContaining({ body: '{"locale":null}' }));
  });
  it("serializes direct landing changes so the last choice stays saved", async () => {
    const fake = fakeServer();
    vi.stubGlobal("fetch", fake.fetchMock);
    const first = saveLocaleIfSignedIn("ja");
    const second = saveLocaleIfSignedIn("auto");
    await tick();
    expect(fake.calls).toHaveLength(1);
    await fake.release();
    await first;
    await tick();
    expect(fake.calls).toHaveLength(2);
    await fake.release();
    await second;
    expect(fake.calls.map((call) => call.body)).toEqual([{ locale: "ja" }, { locale: null }]);
  });
  it("returns a localized error key for landing save failures and allows signed-out visitors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(saveLocaleIfSignedIn("auto")).resolves.toBe("Could not save.");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 401 })));
    await expect(saveLocaleIfSignedIn("auto")).resolves.toBe("");
  });
});

// 別タブでのログイン・ログアウト・切り替え（storage の知らせ）を受けたとき、このタブの利用者の表示を読み直す。
describe("account switch in another tab", () => {
  const userA: AccountUser = { ...base, name: "Fixture A", googleName: "Fixture A", email: "a@example.test" };
  const userB: AccountUser = { ...base, name: "Fixture B", googleName: "Fixture B", email: "b@example.test", image: "https://example.test/b.png" };

  type Gate = { url: string; method: string; body: unknown; resolve: (response: Response) => void };
  let windowTarget: EventTarget;
  let documentTarget: EventTarget & { visibilityState: string };
  let gets: Gate[];
  let writes: Gate[];
  let server: { user: AccountUser | null; failGets: number };

  beforeEach(() => {
    resetAccountStore();
    resetWebIdentityForTests();
    vi.unstubAllGlobals();
    windowTarget = new EventTarget();
    documentTarget = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", windowTarget);
    vi.stubGlobal("document", documentTarget);
    gets = [];
    writes = [];
    server = { user: userA, failGets: 0 };
    // GET は返事を保留できる（held）。保留しないときはその時点のサーバーの利用者を返す。
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      return new Promise<Response>((resolve) => {
        const gate: Gate = { url, method, body: init?.body, resolve };
        if (method === "GET") gets.push(gate);
        else writes.push(gate);
      });
    }));
  });

  const answerGet = (index = gets.length - 1, user = server.user) => {
    const gate = gets[index];
    if (server.failGets > 0) {
      server.failGets -= 1;
      gate.resolve(new Response("{}", { status: 503 }));
    } else {
      gate.resolve(Response.json({ configured: true, email: true, user }));
    }
  };
  const switchInOtherTab = (next: AccountUser | null) => {
    server.user = next;
    windowTarget.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
  };
  const loadedAs = async (user: AccountUser | null) => {
    loadAccount();
    answerGet(gets.length - 1, user);
    await tick();
  };

  it("drops account A's name right away and shows account B after one reload, without a fake sign-out", async () => {
    await loadedAs(userA);
    expect(getAccountSnapshot().account?.user?.name).toBe("Fixture A");
    const before = getAccountSnapshot().generation;

    switchInOtherTab(userB);
    // すぐに前の利用者の情報を外す。ログインボタン（configured + user: null）ではなく、読み込み中と同じ表示。
    expect(getAccountSnapshot().account).toBeNull();
    expect(getAccountSnapshot().generation).toBe(before + 1);
    expect(gets).toHaveLength(2);

    answerGet();
    await tick();
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Fixture B", email: "b@example.test" });
    // 1 回だけ読む（定期的に読まない）。
    expect(gets).toHaveLength(2);
  });

  it("shows the sign-in state after another tab signs out, then the account again after it signs back in", async () => {
    await loadedAs(userA);
    switchInOtherTab(null);
    answerGet();
    await tick();
    expect(getAccountSnapshot().account).toMatchObject({ configured: true, user: null });

    switchInOtherTab(userA);
    expect(getAccountSnapshot().account).toBeNull();
    answerGet();
    await tick();
    expect(getAccountSnapshot().account?.user?.name).toBe("Fixture A");
  });

  it("ignores a late reply for the old account that arrives after the switch", async () => {
    loadAccount();
    const oldRequest = gets.length - 1;
    switchInOtherTab(userB);
    answerGet();
    await tick();
    expect(getAccountSnapshot().account?.user?.name).toBe("Fixture B");
    // 切り替え前に始めた A の読み込みが遅れて届いても書き戻さない。
    answerGet(oldRequest, userA);
    await tick();
    expect(getAccountSnapshot().account?.user?.name).toBe("Fixture B");
  });

  it("never sends account A's queued edit with account B's cookie, and a late PATCH reply does not write A back", async () => {
    await loadedAs(userA);
    saveProfile({ displayName: "A in flight" });
    saveProfile({ icon: "🦊" });
    await tick();
    expect(writes).toHaveLength(1);
    expect(getAccountSnapshot().account?.user?.name).toBe("A in flight");

    switchInOtherTab(userB);
    // 送信待ちの A の編集も表示から外れる。
    expect(getAccountSnapshot().account).toBeNull();
    answerGet();
    await tick();
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Fixture B", icon: null });

    // 送信中だった A の PATCH の返事が遅れて届く。
    writes[0].resolve(Response.json({ user: { ...userA, displayName: "A in flight", name: "A in flight" } }));
    await settled();
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Fixture B", icon: null });
    expect(getAccountSnapshot().saveError).toBe("");
    // 2 つ目（🦊）は送らずに捨てた。
    expect(writes).toHaveLength(1);
  });

  it("does not let a photo uploaded by account A replace account B's photo", async () => {
    await loadedAs(userA);
    const upload = uploadPhoto(new Blob(["x"]));
    await tick();
    switchInOtherTab(userB);
    answerGet();
    await tick();
    writes[0].resolve(Response.json({ user: { ...userA, avatarUrl: "/api/account/avatar?v=a" } }, { status: 201 }));
    await upload;
    expect(getAccountSnapshot().account?.user).toMatchObject({ name: "Fixture B", avatarUrl: null });
  });

  it("retries a failed reload a few times, then waits for the tab or network to come back (no polling)", async () => {
    vi.useFakeTimers();
    try {
      loadAccount();
      answerGet(0, userA);
      await vi.advanceTimersByTimeAsync(0);
      expect(getAccountSnapshot().account?.user?.name).toBe("Fixture A");
      server.failGets = 4;
      switchInOtherTab(userB);
      answerGet();
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of [2000, 6000, 15000]) {
        await vi.advanceTimersByTimeAsync(delay);
        answerGet();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(gets).toHaveLength(5);
      expect(getAccountSnapshot().account).toBeNull();
      // 試し直しが尽きたら、それ以上は読まない。
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(gets).toHaveLength(5);

      // 隠れているタブではまだ読まない。戻ったら 1 回だけ読む（focus と visibilitychange が両方来ても 1 回）。
      documentTarget.visibilityState = "hidden";
      windowTarget.dispatchEvent(new Event("online"));
      expect(gets).toHaveLength(5);
      documentTarget.visibilityState = "visible";
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      windowTarget.dispatchEvent(new Event("focus"));
      expect(gets).toHaveLength(6);
      answerGet();
      await vi.advanceTimersByTimeAsync(0);
      expect(getAccountSnapshot().account?.user?.name).toBe("Fixture B");
      // 読めた後は、戻ってきても読み直さない。
      windowTarget.dispatchEvent(new Event("focus"));
      expect(gets).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a retry scheduled for the old account does not fire after the switch", async () => {
    vi.useFakeTimers();
    try {
      server.failGets = 1;
      loadAccount();
      answerGet();
      await vi.advanceTimersByTimeAsync(0);
      expect(gets).toHaveLength(1);
      switchInOtherTab(userB);
      expect(gets).toHaveLength(2);
      answerGet();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(gets).toHaveLength(2);
      expect(getAccountSnapshot().account?.user?.name).toBe("Fixture B");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the dialog caches once per switch, not a second time when account B is read", async () => {
    await loadedAs(userA);
    const epoch = getDialogCacheEpoch();
    const cleared = vi.fn();
    const off = subscribeDialogCacheClear(cleared);
    switchInOtherTab(userB);
    expect(cleared).toHaveBeenCalledTimes(1);
    answerGet();
    await tick();
    expect(getAccountSnapshot().account?.user?.name).toBe("Fixture B");
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(getDialogCacheEpoch()).toBe(epoch + 1);
    off();
  });
});
