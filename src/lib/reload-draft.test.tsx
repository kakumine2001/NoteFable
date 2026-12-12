import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import {
  isKeepingDraftsForReload,
  keepDraftsForReload,
  RELOAD_DRAFT_TTL_MS,
  resetKeepDraftsForReloadForTests,
  saveReloadDraft,
  takePendingDraft,
  takeReloadDraft,
} from "./pending-draft";

// コードのダウンロードに失敗して再読み込みを勧めたとき、入力欄の本文をその再読み込みの間だけ預ける仕組み（pending-draft.ts）。
// 1 つ目の文書が預け、2 つ目の文書（再読み込み・別の移動）が取り出す流れを、時刻・URL・ナビゲーションの種類を差し替えて確かめる。

type Nav = "navigate" | "reload" | "back_forward";

function makeStore() {
  const store = new Map<string, string>();
  return {
    store,
    api: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  };
}

const T0 = Date.parse("2026-12-12T10:00:00Z");

function stubPage() {
  const session = makeStore();
  const local = makeStore();
  const listeners = new Map<string, Set<(event: { persisted?: boolean }) => void>>();
  const page = {
    session: session.store,
    local: local.store,
    location: { pathname: "/app", search: "?chat=c1" },
    // 文書の始まり（performance.timeOrigin）とナビゲーションの種類。
    startedAt: T0,
    nav: "navigate" as Nav,
    // 新しい文書に移る（sessionStorage・localStorage はそのまま、時刻は少し進む）。
    load(nav: Nav, location?: { pathname: string; search: string }) {
      page.nav = nav;
      if (location) page.location = location;
      const now = Date.now() + 50;
      vi.setSystemTime(now);
      page.startedAt = now;
      vi.setSystemTime(now + 50);
    },
    pagehide(persisted = false) {
      for (const listener of listeners.get("pagehide") ?? []) listener({ persisted });
    },
    listenerCount: () => listeners.get("pagehide")?.size ?? 0,
  };
  vi.stubGlobal("window", {
    sessionStorage: session.api,
    localStorage: local.api,
    get location() { return page.location; },
    addEventListener: (type: string, listener: (event: { persisted?: boolean }) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: (event: { persisted?: boolean }) => void) => {
      listeners.get(type)?.delete(listener);
    },
  });
  vi.stubGlobal("performance", {
    get timeOrigin() { return page.startedAt; },
    getEntriesByType: (type: string) => (type === "navigation" ? [{ type: page.nav }] : []),
  });
  return page;
}

describe("reload drafts (pending-draft.ts)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 1000);
    resetKeepDraftsForReloadForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetKeepDraftsForReloadForTests();
  });

  it("gives the text back once, after a reload of the same URL", () => {
    const page = stubPage();
    saveReloadDraft("chat", "half-written question");
    page.load("reload");
    expect(takeReloadDraft("chat")).toBe("half-written question");
    expect(takeReloadDraft("chat")).toBe("");
    expect(page.session.size).toBe(0);
  });

  it("restores text saved by pagehide after the new navigation already started", () => {
    const page = stubPage();
    const navigationStart = Date.now() - 19;
    saveReloadDraft("chat", "still here");
    page.load("reload");
    // Chromium では遷移先の timeOrigin のほうが遷移元の pagehide より早い。
    page.startedAt = navigationStart;
    expect(takeReloadDraft("chat")).toBe("still here");
    expect(takeReloadDraft("chat")).toBe("");
  });

  it("does not give it back after any other navigation, and drops it there", () => {
    const page = stubPage();
    saveReloadDraft("chat", "not reloaded");
    page.load("navigate");
    expect(takeReloadDraft("chat")).toBe("");
    expect(page.session.size).toBe(0);
    // その後に再読み込みしても、もう出てこない（関係のない入力欄に後から出ない）。
    page.load("reload");
    expect(takeReloadDraft("chat")).toBe("");

    saveReloadDraft("chat", "went back");
    page.load("back_forward");
    expect(takeReloadDraft("chat")).toBe("");
  });

  it("does not give it back after a reload of another URL", () => {
    const page = stubPage();
    saveReloadDraft("chat", "for chat c1");
    page.load("reload", { pathname: "/app", search: "?chat=c2" });
    expect(takeReloadDraft("chat")).toBe("");
    expect(page.session.size).toBe(0);
  });

  it("does not give it back to another scope", () => {
    const page = stubPage();
    saveReloadDraft("note:a", "for page a");
    page.load("reload");
    expect(takeReloadDraft("note:b")).toBe("");
    expect(takeReloadDraft("note:a")).toBe("for page a");
  });

  it("expires after 10 minutes", () => {
    const page = stubPage();
    saveReloadDraft("chat", "too old");
    vi.setSystemTime(Date.now() + RELOAD_DRAFT_TTL_MS + 1);
    page.load("reload");
    expect(takeReloadDraft("chat")).toBe("");
    expect(page.session.size).toBe(0);
  });

  it("keeps an entry this document saved for the coming reload, instead of handing it back now", () => {
    const page = stubPage();
    // この文書が始まったあとで預けた（入力欄が外れて付き直した）。文書は再読み込みで始まっていても戻さない。
    page.load("reload");
    saveReloadDraft("note:a", "saved in this document");
    expect(takeReloadDraft("note:a")).toBe("");
    expect(page.session.size).toBe(1);
    page.load("reload");
    expect(takeReloadDraft("note:a")).toBe("saved in this document");
  });

  it("is separate from the sign-in draft slot", () => {
    const page = stubPage();
    saveReloadDraft("chat", "reload only");
    page.load("navigate");
    expect(takePendingDraft("chat")).toBe("");
    page.load("reload");
    expect(takePendingDraft("chat")).toBe("");
  });

  it("uses localStorage in persistent mode (the app WebView) and sessionStorage otherwise", () => {
    const page = stubPage();
    saveReloadDraft("note:p1", "webview text", { persistent: true });
    expect(page.local.size).toBe(1);
    expect(page.session.size).toBe(0);
    saveReloadDraft("chat", "web text");
    expect(page.session.size).toBe(1);
    page.load("reload");
    expect(takeReloadDraft("note:p1")).toBe("webview text");
    expect(page.local.size).toBe(0);
    expect(takeReloadDraft("chat")).toBe("web text");
  });

  it("clears the slot for blank text and survives blocked storage", () => {
    const page = stubPage();
    saveReloadDraft("chat", "x");
    saveReloadDraft("chat", "   ");
    expect(page.session.size).toBe(0);
    vi.stubGlobal("window", {
      location: page.location,
      get sessionStorage(): Storage { throw new Error("blocked"); },
      get localStorage(): Storage { throw new Error("blocked"); },
    });
    expect(() => saveReloadDraft("chat", "x")).not.toThrow();
    expect(takeReloadDraft("chat")).toBe("");
  });

  it("is armed by keepDraftsForReload or by the retry script's give-up flag", () => {
    stubPage();
    expect(isKeepingDraftsForReload()).toBe(false);
    (window as unknown as Record<string, unknown>).__notefableChunkFailed = 1;
    expect(isKeepingDraftsForReload()).toBe(true);
    delete (window as unknown as Record<string, unknown>).__notefableChunkFailed;
    expect(isKeepingDraftsForReload()).toBe(false);
    keepDraftsForReload();
    expect(isKeepingDraftsForReload()).toBe(true);
  });
});

// useKeepDraftOnReload を実際の React で付け外しする。
describe("useKeepDraftOnReload", () => {
  let React: typeof import("react");
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let useKeepDraftOnReload: typeof import("./pending-draft").useKeepDraftOnReload;

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    Object.assign(globalThis, { document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    React = await import("react");
    act = React.act;
    ({ createRoot } = await import("react-dom/client"));
    ({ useKeepDraftOnReload } = await import("./pending-draft"));
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0 + 1000);
    resetKeepDraftsForReloadForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetKeepDraftsForReloadForTests();
  });

  function mountComposer(scope: string, getText: () => string, persistent = false) {
    function Composer() {
      useKeepDraftOnReload(scope, getText, { persistent });
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(React.createElement(Composer)));
    return { unmount: () => act(() => root.unmount()) };
  }

  it("keeps nothing when the page is left before the app asked to reload", () => {
    const page = stubPage();
    mountComposer("chat", () => "typed text");
    page.pagehide();
    expect(page.session.size).toBe(0);
  });

  it("keeps the latest text on pagehide once the app asked to reload, and hands it back after the reload", () => {
    const page = stubPage();
    let text = "first";
    mountComposer("chat", () => text);
    keepDraftsForReload();
    text = "latest typed text";
    page.pagehide();
    page.load("reload");
    expect(takeReloadDraft("chat")).toBe("latest typed text");
  });

  it("keeps nothing when the page only goes into the back/forward cache", () => {
    const page = stubPage();
    mountComposer("chat", () => "typed text");
    keepDraftsForReload();
    page.pagehide(true);
    expect(page.session.size).toBe(0);
  });

  it("keeps the text when the composer unmounts after a chunk failed (the error screen replaced it)", () => {
    const page = stubPage();
    const composer = mountComposer("note:p1", () => "panel text", true);
    // 描画中の失敗で画面がエラー画面に替わる：勧める画面が出る前に、実行時が諦めた印だけが立っている。
    (window as unknown as Record<string, unknown>).__notefableChunkFailed = 1;
    composer.unmount();
    expect(page.listenerCount()).toBe(0);
    expect(page.local.size).toBe(1);
    page.load("reload");
    expect(takeReloadDraft("note:p1")).toBe("panel text");
  });

  it("removes an older entry when the composer is empty at pagehide", () => {
    const page = stubPage();
    let text = "old text";
    const composer = mountComposer("chat", () => text);
    keepDraftsForReload();
    composer.unmount();
    expect(page.session.size).toBe(1);
    mountComposer("chat", () => text);
    text = "";
    page.pagehide();
    expect(page.session.size).toBe(0);
  });
});
