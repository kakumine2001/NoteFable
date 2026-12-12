import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// useBackToClose を React なしで呼べるよう、effect をその場で走らせる。
const cleanups = vi.hoisted(() => [] as (() => void)[]);
vi.mock("react", async (original) => {
  const runNow = (effect: () => (() => void) | void) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  };
  return {
    ...await original<typeof import("react")>(),
    useRef: <T,>(value: T) => ({ current: value }),
    useEffect: runNow,
    // 閉じたときのフォーカスの戻し先を控えるレイアウト副作用も、その場で走らせる。
    useLayoutEffect: runNow,
  };
});

// フォーカスの戻し先を見るための最小の document（ここで試すのは履歴と Esc だけなので、ダイアログは開いていない）。
beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null, body: null, querySelector: () => null, querySelectorAll: () => [] });
});

function keydown(init: { key: string; isComposing?: boolean; keyCode?: number }) {
  const event = new Event("keydown", { cancelable: true });
  Object.defineProperties(event, {
    key: { value: init.key },
    isComposing: { value: init.isComposing ?? false },
    keyCode: { value: init.keyCode ?? 0 },
  });
  return event;
}

describe("useBackToClose Esc handling", () => {
  beforeEach(() => {
    vi.resetModules();
    cleanups.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not close the sheet for an Esc that cancels an IME composition", async () => {
    const onClose = vi.fn();
    const history = { state: null as unknown, pushState(state: unknown) { history.state = state; }, back: vi.fn() };
    const fakeWindow = Object.assign(new EventTarget(), { history });
    vi.stubGlobal("window", fakeWindow);
    const { useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, onClose);

    fakeWindow.dispatchEvent(keydown({ key: "Escape", isComposing: true }));
    // Safari: isComposing is already false, but keyCode is still 229.
    fakeWindow.dispatchEvent(keydown({ key: "Escape", keyCode: 229 }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes the top sheet for a plain Esc", async () => {
    const onClose = vi.fn();
    const history = { state: null as unknown, pushState(state: unknown) { history.state = state; }, back: vi.fn() };
    const fakeWindow = Object.assign(new EventTarget(), { history });
    vi.stubGlobal("window", fakeWindow);
    const { useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, onClose);

    const event = keydown({ key: "Escape", keyCode: 27 });
    fakeWindow.dispatchEvent(event);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });
});

type Entry = { state: unknown; href: string };

// manualPop: history.back() の popstate を自動では届けず、deliverPop() で届ける（届くまでの間を試す）。
function fakeBrowser(entries: Entry[], { manualPop = false } = {}) {
  const stack = entries.map((entry) => ({ ...entry }));
  let index = stack.length - 1;
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const dispatch = (event: Event) => { for (const listener of listeners.get(event.type) ?? []) listener(event); };
  let queuedPops = 0;
  const pop = () => dispatch({ type: "popstate", isTrusted: true } as unknown as Event);
  const history = {
    get state() { return stack[index].state; },
    pushState: vi.fn((state: unknown, _title: string, url?: string | URL | null) => {
      const href = url ? new URL(String(url), stack[index].href).href : stack[index].href;
      stack.splice(index + 1);
      stack.push({ state, href });
      index = stack.length - 1;
    }),
    replaceState: vi.fn((state: unknown, _title: string, url?: string | URL | null) => {
      const href = url ? new URL(String(url), stack[index].href).href : stack[index].href;
      stack[index] = { state, href };
    }),
    back: vi.fn(() => {
      if (index === 0) return;
      index -= 1;
      // 実際の popstate と同じく、少し後に（信頼できるイベントとして）届く。
      if (manualPop) queuedPops += 1;
      else setTimeout(pop);
    }),
  };
  vi.stubGlobal("window", {
    history,
    location: { get href() { return stack[index].href; } },
    addEventListener: (type: string, listener: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener); },
  });
  return {
    history, stack, current: () => stack[index],
    userBack: () => { index -= 1; pop(); },
    deliverPop: () => { if (queuedPops > 0) { queuedPops -= 1; pop(); } },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
  };
}

const NOTE = "https://app.notefable.com/app?view=pages&page=x";
const HOME = "https://app.notefable.com/app?view=pages";
const MARKER = { notefableSheet: true };
const dropPage = (url: URL) => {
  if (url.searchParams.get("page") !== "x") return false;
  url.searchParams.delete("page");
  return true;
};
// Notes のホームからノート x を開いたところ（[ホーム, x]）。
const opened = () => fakeBrowser([{ state: null, href: HOME }, { state: null, href: NOTE }]);

describe("replaceSheetUrl", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    cleanups.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rewrites the note entry under a confirm dialog's marker, so Back after closing never reaches the trashed note", async () => {
    const browser = opened();
    const { replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: NOTE }, { state: MARKER, href: NOTE }]);

    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    // ゴミ箱へ移せたので確認の小窓が閉じる（目印を退ける history.back は replaceSheetUrl がもう始めている）。
    cleanups.pop()!();
    vi.runAllTimers();
    expect(browser.history.back).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    // 退けた目印（「進む」の先）も書き換え済み。どこにもゴミ箱のノートの URL は残らない。
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: HOME }]);
    expect(browser.current()).toEqual({ state: null, href: HOME });
  });

  it("keeps an open drawer's marker on top of the rewritten entry", async () => {
    const browser = opened();
    const { replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    const closeDrawer = vi.fn();
    useBackToClose(true, closeDrawer);

    replaceSheetUrl(dropPage);
    vi.runAllTimers();
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: HOME }]);
    expect(browser.current()).toEqual({ state: MARKER, href: HOME });
    expect(closeDrawer).not.toHaveBeenCalled();
    // 「戻る」はドロワーを閉じるだけ。
    browser.userBack();
    expect(closeDrawer).toHaveBeenCalledTimes(1);
    expect(browser.current()).toEqual({ state: null, href: HOME });
  });

  it("takes over a closed drawer's scheduled cleanup and rewrites the entry underneath", async () => {
    const browser = opened();
    const { replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    // ドロワーを閉じた（目印を外す history.back が予約された）直後に URL を片付ける。
    cleanups.pop()!();
    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    vi.runAllTimers();
    expect(browser.history.back).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: HOME }]);
    expect(browser.current()).toEqual({ state: null, href: HOME });
  });

  it("waits for an in-flight cleanup back and rewrites the entry it lands on", async () => {
    const browser = opened();
    const { replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    cleanups.pop()!();
    // 後始末の history.back が走った（popstate はまだ）。
    vi.runOnlyPendingTimers();
    expect(browser.history.back).toHaveBeenCalledTimes(1);
    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    expect(browser.history.replaceState).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(browser.history.back).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    // 進行中の history.back がもう目印を離れたので、「進む」の先の目印だけは書き換えられない。
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: NOTE }]);
    expect(browser.current()).toEqual({ state: null, href: HOME });
  });

  it("does not move history when the URL does not need rewriting", async () => {
    const browser = fakeBrowser([{ state: null, href: HOME }]);
    const { replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    vi.runAllTimers();
    expect(browser.history.back).not.toHaveBeenCalled();
    expect(browser.history.replaceState).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: MARKER, href: HOME }]);
  });

  it("replaces the URL in place when no sheet is open", async () => {
    const browser = opened();
    const { replaceSheetUrl } = await import("./use-back-to-close");
    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    expect(after).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(browser.history.back).not.toHaveBeenCalled();
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }]);
  });
});

describe("sheet history cleanup hardening", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    cleanups.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const addFlag = (url: URL) => {
    if (url.searchParams.has("flag")) return false;
    url.searchParams.set("flag", "1");
    return true;
  };

  it("does not let an earlier back's fallback timer end a later in-flight back", async () => {
    const browser = fakeBrowser([{ state: null, href: HOME }, { state: null, href: NOTE }], { manualPop: true });
    const { isSheetCleanupPopState, replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    replaceSheetUrl(dropPage);
    browser.deliverPop();
    vi.advanceTimersByTime(10);
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: HOME }]);

    vi.advanceTimersByTime(890);
    const after = vi.fn();
    replaceSheetUrl(addFlag, after);
    expect(browser.history.back).toHaveBeenCalledTimes(2);
    // 1 回目の予備のタイマー（1000ms）が来ても、2 回目の history.back はまだ自分のもの。
    vi.advanceTimersByTime(600);
    expect(isSheetCleanupPopState()).toBe(true);
    expect(after).not.toHaveBeenCalled();
    browser.deliverPop();
    vi.advanceTimersByTime(10);
    expect(after).toHaveBeenCalledTimes(1);
    expect(browser.current()).toEqual({ state: MARKER, href: `${HOME}&flag=1` });
  });

  it("queues rewrites and holds the marker between the cleanup popstate and its flush", async () => {
    const browser = fakeBrowser([{ state: null, href: HOME }, { state: null, href: NOTE }], { manualPop: true });
    const { afterSheetHistory, replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, vi.fn());
    const order: string[] = [];
    replaceSheetUrl(dropPage, () => order.push("trash"));
    browser.deliverPop();
    // popstate は届いたが、待っている書き換えはまだ流れていない。
    afterSheetHistory(() => order.push("sync"));
    replaceSheetUrl(addFlag, () => order.push("flag"));
    useBackToClose(true, vi.fn());
    expect(order).toEqual([]);
    expect(browser.current()).toEqual({ state: null, href: NOTE });
    vi.runAllTimers();
    expect(order).toEqual(["trash", "sync", "flag"]);
    expect(browser.history.back).toHaveBeenCalledTimes(1);
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: `${HOME}&flag=1` }, { state: MARKER, href: `${HOME}&flag=1` }]);
  });

  it("listens for its own back even when the marker survived a reload", async () => {
    const browser = fakeBrowser([{ state: null, href: HOME }, { state: null, href: NOTE }, { state: MARKER, href: NOTE }]);
    const { replaceSheetUrl } = await import("./use-back-to-close");
    const after = vi.fn();
    replaceSheetUrl(dropPage, after);
    expect(browser.listenerCount("popstate")).toBe(1);
    vi.advanceTimersByTime(10);
    expect(after).toHaveBeenCalledTimes(1);
    expect(browser.stack.slice(0, 2)).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }]);
  });

  it("keeps flushing and restores the marker when one waiting callback throws", async () => {
    const browser = fakeBrowser([{ state: null, href: HOME }, { state: null, href: NOTE }]);
    const { afterSheetHistory, replaceSheetUrl, useBackToClose } = await import("./use-back-to-close");
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    useBackToClose(true, vi.fn());
    replaceSheetUrl(dropPage);
    const failure = new Error("boom");
    afterSheetHistory(() => { throw failure; });
    const next = vi.fn();
    afterSheetHistory(next);
    vi.runAllTimers();
    expect(next).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith(failure);
    expect(browser.stack).toEqual([{ state: null, href: HOME }, { state: null, href: HOME }, { state: MARKER, href: HOME }]);
  });
  it("leaves Esc alone for a sheet registered without Esc handling", async () => {
    const onCloseSheet = vi.fn();
    const onCloseBar = vi.fn();
    const history = { state: null as unknown, pushState(state: unknown) { history.state = state; }, back: vi.fn() };
    const fakeWindow = Object.assign(new EventTarget(), { history });
    vi.stubGlobal("window", fakeWindow);
    const { useBackToClose } = await import("./use-back-to-close");
    useBackToClose(true, onCloseBar, false);

    const passed = keydown({ key: "Escape", keyCode: 27 });
    fakeWindow.dispatchEvent(passed);
    expect(onCloseBar).not.toHaveBeenCalled();
    expect(passed.defaultPrevented).toBe(false);

    // A regular sheet under it still takes Esc.
    useBackToClose(true, onCloseSheet);
    useBackToClose(true, onCloseBar, false);
    fakeWindow.dispatchEvent(keydown({ key: "Escape", keyCode: 27 }));
    expect(onCloseSheet).toHaveBeenCalledTimes(1);
    expect(onCloseBar).not.toHaveBeenCalled();
  });
});
