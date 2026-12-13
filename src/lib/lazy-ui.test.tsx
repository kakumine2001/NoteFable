import { Component, createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useBackToClose } from "@/lib/use-back-to-close";
import { createLazyModule, createLazyUi, LAZY_UI_INDICATOR_DELAY_MS, LazyFrameFallback } from "./lazy-ui";

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("lazy-ui server rendering", () => {
  it("renders nothing on the server and never calls the loader", () => {
    expect(typeof window).toBe("undefined");
    const loader = vi.fn(async () => ({ default: () => <div>Server body</div> }));
    const Lazy = createLazyUi(loader);
    const html = renderToStaticMarkup(<Lazy />);
    expect(html).toBe("");
    expect(loader).not.toHaveBeenCalled();
  });
});

describe("lazy-ui client state machine", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let stack: Array<{ state: unknown }>;
  let historyIndex: number;
  let pushCount: number;
  let backCount: number;
  let online = true;
  let saveData = false;
  let reloadMock: ReturnType<typeof vi.fn>;

  function resetEnv() {
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    online = true;
    saveData = false;
    reloadMock.mockClear();
  }

  function makeEvent(type: string, init?: EventInit) {
    const WinEvent = (win as unknown as { Event: typeof Event }).Event;
    return new WinEvent(type, init);
  }

  function triggerUserBack() {
    if (historyIndex === 0) return;
    historyIndex -= 1;
    const event = makeEvent("popstate");
    Object.defineProperty(event, "isTrusted", { value: true });
    win.dispatchEvent(event);
  }

  function triggerEscape() {
    const event = makeEvent("keydown", { cancelable: true });
    Object.defineProperties(event, {
      key: { value: "Escape" },
      isComposing: { value: false },
      keyCode: { value: 27 },
    });
    win.dispatchEvent(event);
    return event;
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    reloadMock = vi.fn();

    const history = {
      get state() { return stack[historyIndex]?.state ?? null; },
      get length() { return stack.length; },
      pushState(state: unknown) {
        pushCount += 1;
        stack.splice(historyIndex + 1);
        stack.push({ state });
        historyIndex = stack.length - 1;
      },
      replaceState(state: unknown) {
        stack[historyIndex] = { state };
      },
      back() {
        backCount += 1;
        if (historyIndex === 0) return;
        historyIndex -= 1;
        setTimeout(() => {
          const event = makeEvent("popstate");
          Object.defineProperty(event, "isTrusted", { value: true });
          win.dispatchEvent(event);
        }, 0);
      },
    };

    Object.defineProperty(win, "history", { value: history, configurable: true });
    Object.defineProperty(win, "location", {
      value: { href: "https://app.notefable.test/en/app", reload: reloadMock },
      configurable: true,
    });

    const proto = dom.window.HTMLElement.prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      open?: boolean;
      focus?: (options?: FocusOptions) => void;
    };
    Object.defineProperty(doc, "activeElement", {
      get: () => activeEl,
      configurable: true,
    });
    proto.focus = function focus() {
      activeEl = this as unknown as HTMLElement;
    };
    proto.showModal = function showModal() {
      (this as unknown as HTMLElement).setAttribute("open", "");
      Object.defineProperty(this, "open", { value: true, configurable: true, writable: true });
    };
    proto.close = function close() {
      (this as unknown as HTMLElement).removeAttribute("open");
      Object.defineProperty(this, "open", { value: false, configurable: true, writable: true });
    };

    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("navigator", {
      userAgent: "",
      get onLine() { return online; },
      get connection() { return { saveData }; },
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    resetEnv();
  });

  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(node);
    });
    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(next);
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it("renders a preloaded component synchronously in the very first commit with no fallback or extra history entry", async () => {
    function RealDialog({ label, onClose }: { label: string; onClose: () => void }) {
      useBackToClose(true, onClose);
      return <dialog open data-testid="real-dialog">{label}</dialog>;
    }
    const loader = vi.fn(async () => ({ default: RealDialog }));
    const Lazy = createLazyUi(loader);

    await Lazy.preload();
    expect(loader).toHaveBeenCalledTimes(1);
    expect(Lazy.peek()).toBe(RealDialog);

    const onClose = vi.fn();
    const mounted = await mount(<Lazy label="Instant" onClose={onClose} onLazyDismiss={onClose} />);
    expect(mounted.container.innerHTML).toContain("Instant");
    expect(mounted.container.innerHTML).not.toContain("Loading…");
    expect(loader).toHaveBeenCalledTimes(1);
    expect(pushCount).toBe(1);

    await mounted.unmount();
  });

  it("shows nothing before 150ms, then shows the status indicator, then replaces with the component at once", async () => {
    const d = deferred<{ default: ComponentType<{ name: string; onClose: () => void }> }>();
    function RealDialog({ name, onClose }: { name: string; onClose: () => void }) {
      useBackToClose(true, onClose);
      return <dialog open data-testid="real-dialog">Loaded {name}</dialog>;
    }
    const Lazy = createLazyUi(() => d.promise);
    const onClose = vi.fn();

    const opener = doc.createElement("button");
    doc.body.appendChild(opener);
    opener.focus();

    const mounted = await mount(<Lazy name="Studio" onClose={onClose} onLazyDismiss={onClose} />);
    // 150ms 未満は何も表示しない。
    expect(mounted.container.innerHTML).toBe("");
    await act(async () => {
      vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS - 1);
    });
    expect(mounted.container.innerHTML).toBe("");

    // 150ms 経過で status インジケーターを表示し、フォーカスは dialog 内に移る。
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    const status = mounted.container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Loading…");
    expect(doc.activeElement).not.toBe(doc.body);
    expect(pushCount).toBe(1);

    // ダウンロード完了で即座に本体へ切り替わる（追加の 300ms 待ちなし、履歴は二重に積まれない）。
    await act(async () => {
      d.resolve({ default: RealDialog });
      await Promise.resolve();
    });
    expect(mounted.container.textContent).toContain("Loaded Studio");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);
    expect(backCount).toBe(0);

    // 本体が開いた後の Back キー 1 回で閉じる。
    await act(async () => {
      triggerUserBack();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(historyIndex).toBe(0);

    await mounted.unmount();
  });

  it("never shows the loading indicator when the download completes before 150ms", async () => {
    const d = deferred<{ default: ComponentType<{ ok: boolean }> }>();
    const Lazy = createLazyUi(() => d.promise);

    const mounted = await mount(<Lazy ok />);
    expect(mounted.container.innerHTML).toBe("");

    await act(async () => {
      vi.advanceTimersByTime(50);
      d.resolve({ default: () => <div data-fast="1">Fast</div> });
      await Promise.resolve();
    });
    expect(mounted.container.textContent).toContain("Fast");
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    await mounted.unmount();
  });

  it("shares one download across concurrent preloads and opens (including shared multi-component modules)", async () => {
    const d = deferred<{ A: ComponentType; B: ComponentType }>();
    const loader = vi.fn(() => d.promise);
    const mod = createLazyModule(loader);
    const LazyA = createLazyUi(mod, (m) => m.A);
    const LazyB = createLazyUi(mod, (m) => m.B);

    const p1 = LazyA.preload();
    const p2 = LazyB.preload();
    const mountedA = await mount(<LazyA />);
    const mountedB = await mount(<LazyB />);

    expect(loader).toHaveBeenCalledTimes(1);

    await act(async () => {
      d.resolve({ A: () => <span>CompA</span>, B: () => <span>CompB</span> });
      await Promise.all([p1, p2]);
    });
    expect(mountedA.container.textContent).toContain("CompA");
    expect(mountedB.container.textContent).toContain("CompB");

    await mountedA.unmount();
    await mountedB.unmount();
  });

  it("shows a failure state that offers Reload page and Close but no Try again, and asks the loader again when opened anew", async () => {
    let call = 0;
    const loader = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.reject(new Error("ChunkLoadError"));
      return Promise.resolve({ default: () => <div data-ok="1">Recovered</div> });
    });
    const Lazy = createLazyUi(loader);
    const onClose = vi.fn();

    const mounted = await mount(<Lazy onLazyDismiss={onClose} />);
    await act(async () => { await Promise.resolve(); });

    // 失敗: 同じページの中では取り直せないので、Reload page と Close を出し、効かない Try again は出さない。
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("Check your connection, then reload the page.");
    const buttons = Array.from(mounted.container.querySelectorAll("button")).map((b) => b.textContent);
    expect(buttons).toEqual(["Close", "Reload page"]);
    expect(Lazy.peek()).toBeNull();
    // 最初のフォーカスは一番安全な Close に置く（Enter 一つでページを読み直さない）。
    expect((doc.activeElement as HTMLElement | null)?.textContent).toBe("Close");

    const reloadBtn = Array.from(mounted.container.querySelectorAll("button")).find((b) => b.textContent === "Reload page")!;
    reloadBtn.click();
    expect(reloadMock).toHaveBeenCalledTimes(1);

    const closeBtn = Array.from(mounted.container.querySelectorAll("button")).find((b) => b.textContent === "Close")!;
    await act(async () => {
      closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await mounted.unmount();

    // このモジュール自体は失敗を覚えない: 開き直すと読み込みをもう一度頼む（取り直せる実行環境ならそのまま開く）。
    const reopened = await mount(<Lazy onLazyDismiss={onClose} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(reopened.container.textContent).toContain("Recovered");
    await reopened.unmount();
  });

  it("shows the connection hint instead of Loading… while offline, keeps Close, and opens the dialog once back online", async () => {
    const d = deferred<{ default: ComponentType }>();
    const loader = vi.fn(() => d.promise);
    const Lazy = createLazyUi(loader);
    const onClose = vi.fn();
    online = false;
    const mounted = await mount(<Lazy onLazyDismiss={onClose} />);
    await act(async () => {
      vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS);
    });
    const status = () => mounted.container.querySelector('[role="status"]')?.textContent ?? "";
    const dialog = () => mounted.container.querySelector("dialog");
    expect(status()).toContain("Check your connection and try again.");
    expect(status()).not.toContain("Loading…");
    expect(dialog()?.getAttribute("aria-label")).toBe("Check your connection and try again.");
    expect(dialog()?.getAttribute("aria-busy")).toBeNull();
    expect(mounted.container.querySelector('button[aria-label="Close"]')).not.toBeNull();

    // つながったら読み込み中に戻り、同じ 1 回の読み込みのまま本体が開く（再読み込み・取り直しはしない）。
    online = true;
    await act(async () => {
      win.dispatchEvent(makeEvent("online"));
    });
    expect(status()).toContain("Loading…");
    expect(dialog()?.getAttribute("aria-label")).toBe("Loading…");
    expect(dialog()?.getAttribute("aria-busy")).toBe("true");
    await act(async () => {
      d.resolve({ default: () => <div>Opened</div> });
      await Promise.resolve();
    });
    expect(mounted.container.textContent).toContain("Opened");
    expect(loader).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  it("does not start a preload while the browser is offline or on a data-saving connection, but still loads when opened", async () => {
    const loader = vi.fn(async () => ({ default: () => <div>Opened</div> }));
    const Lazy = createLazyUi(loader);

    // オフライン中の先読みは始めない（始めると失敗を覚えさせてしまい、つながった後も開けなくなる）。
    online = false;
    await expect(Lazy.preload()).resolves.toBeNull();
    expect(loader).not.toHaveBeenCalled();

    // 省データ設定でも先読みは始めない。
    online = true;
    saveData = true;
    await expect(Lazy.preload()).resolves.toBeNull();
    expect(loader).not.toHaveBeenCalled();

    // 実際に開くときは、その状態でも読み込む。
    const mounted = await mount(<Lazy />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loader).toHaveBeenCalledTimes(1);
    expect(mounted.container.textContent).toContain("Opened");
    await mounted.unmount();
  });

  it("cancels cleanly on Back/Escape during download with no late dialog, returns focus to opener, and leaves history clean", async () => {
    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise);

    const opener = doc.createElement("button");
    doc.body.appendChild(opener);
    opener.focus();

    let open = true;
    const close = vi.fn(() => { open = false; });
    const mounted = await mount(<Lazy onLazyDismiss={close} />);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')).not.toBeNull();
    expect(doc.activeElement).not.toBe(opener);
    expect(historyIndex).toBe(1);

    // Back キーでキャンセル。
    await act(async () => { triggerUserBack(); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(open).toBe(false);
    expect(historyIndex).toBe(0);

    await mounted.rerender(null);
    // 元のボタンへフォーカスが戻る。
    expect(doc.activeElement).toBe(opener);

    // 遅れて解決してもエラーや再表示は起きない。
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      d.resolve({ default: () => <div>Late</div> });
      await Promise.resolve();
    });
    expect(mounted.container.innerHTML).toBe("");
    expect(errorSpy).not.toHaveBeenCalled();

    // Esc キーでキャンセルできることも確認（別の未読み込みインスタンス）。
    const d2 = deferred<{ default: ComponentType }>();
    const Lazy2 = createLazyUi(() => d2.promise);
    const close2 = vi.fn();
    const mounted2 = await mount(<Lazy2 onLazyDismiss={close2} />);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    await act(async () => { triggerEscape(); });
    expect(close2).toHaveBeenCalledTimes(1);

    await mounted.unmount();
    await mounted2.unmount();
  });

  it("swallows preload failures silently and does not remember them", async () => {
    let count = 0;
    const loader = vi.fn(() => {
      count += 1;
      if (count === 1) return Promise.reject(new Error("transient network error"));
      return Promise.resolve({ default: () => <div>OK</div> });
    });
    const Lazy = createLazyUi(loader);

    await expect(Lazy.preload()).resolves.toBeNull();
    expect(Lazy.peek()).toBeNull();
    expect(loader).toHaveBeenCalledTimes(1);

    const loaded = await Lazy.preload();
    expect(loaded).not.toBeNull();
    expect(Lazy.peek()).toBe(loaded);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("lets render errors of a successfully loaded dialog propagate normally", async () => {
    function BrokenDialog(): ReactNode {
      throw new Error("Render crash inside dialog");
    }
    const Lazy = createLazyUi(async () => ({ default: BrokenDialog }));
    await Lazy.preload();

    const caught: Error[] = [];
    class CatchBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() { return { failed: true }; }
      componentDidCatch(error: Error) { caught.push(error); }
      render() { return this.state.failed ? <div>Caught boundary</div> : this.props.children; }
    }

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const mounted = await mount(<CatchBoundary><Lazy /></CatchBoundary>);
    expect(caught.map((e) => e.message)).toContain("Render crash inside dialog");
    expect(mounted.container.textContent).toContain("Caught boundary");
    errorSpy.mockRestore();
    await mounted.unmount();
  });

  it("supports inline mode without touching history", async () => {
    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise, { kind: "inline" });

    const mounted = await mount(<Lazy />);
    expect(pushCount).toBe(0);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");
    expect(mounted.container.querySelector("dialog")).toBeNull();

    await act(async () => {
      d.resolve({ default: () => <section>Inline Ready</section> });
      await Promise.resolve();
    });
    expect(mounted.container.textContent).toContain("Inline Ready");
    expect(pushCount).toBe(0);

    await mounted.unmount();
  });

  it("dismisses the loading indicator on backdrop click without dismissing on clicks inside the dialog", async () => {
    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise);
    const onDismiss = vi.fn();

    const mounted = await mount(<Lazy onLazyDismiss={onDismiss} />);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });

    const dialog = mounted.container.querySelector("dialog")!;
    Object.defineProperty(dialog, "getBoundingClientRect", {
      value: () => ({ left: 100, right: 300, top: 100, bottom: 200 }),
    });

    // ダイアログの内側をクリックしても閉じない。
    await act(async () => {
      const inside = makeEvent("click", { bubbles: true });
      Object.defineProperties(inside, { clientX: { value: 150 }, clientY: { value: 150 } });
      dialog.dispatchEvent(inside);
    });
    expect(onDismiss).not.toHaveBeenCalled();

    // 背景（ダイアログ矩形の外側）をクリックすると閉じる。
    await act(async () => {
      const outside = makeEvent("click", { bubbles: true });
      Object.defineProperties(outside, { clientX: { value: 20 }, clientY: { value: 20 } });
      dialog.dispatchEvent(outside);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    await mounted.unmount();
  });

  it("portal: shows the dialog loading and failure states in document.body instead of where the component sits, and still dismisses and keeps one history entry", async () => {
    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise, { portal: true });
    const onDismiss = vi.fn();

    const mounted = await mount(<Lazy onLazyDismiss={onDismiss} />);
    expect(pushCount).toBe(1);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    const loading = doc.body.querySelector(".lazy-dialog-loading");
    expect(loading).not.toBeNull();
    // 置いた場所（container）の中ではなく、body の直下に出る。
    expect(mounted.container.querySelector("dialog")).toBeNull();
    expect(loading!.parentNode).toBe(doc.body);

    // 閉じるボタンは portal の中でも効く。
    await act(async () => {
      Array.from(loading!.querySelectorAll("button")).find((b) => b.getAttribute("aria-label") === "Close")!.click();
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await mounted.unmount();
    expect(doc.body.querySelector("dialog")).toBeNull();
    await act(async () => { vi.runAllTimers(); });
    expect(historyIndex).toBe(0);

    // 失敗の表示も body に出す。
    const Failing = createLazyUi(() => Promise.reject(new Error("ChunkLoadError")), { portal: true });
    const failed = await mount(<Failing onLazyDismiss={onDismiss} />);
    await act(async () => { await Promise.resolve(); });
    const error = doc.body.querySelector(".lazy-dialog-error");
    expect(error?.parentNode).toBe(doc.body);
    expect(failed.container.querySelector("dialog")).toBeNull();
    expect(Array.from(error!.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Close", "Reload page"]);
    await failed.unmount();

    // 読み込み済みなら portal の指定に関係なく、本体をそのまま置いた場所に描く（本体が自分で portal する）。
    const Ready = createLazyUi(() => Promise.resolve({ default: () => <section data-ready="1">Ready</section> }), { portal: true });
    await Ready.preload();
    const readyMount = await mount(<Ready onLazyDismiss={onDismiss} />);
    expect(readyMount.container.querySelector("[data-ready]")).not.toBeNull();
    await readyMount.unmount();
  });

  it("portal is ignored for inline mode", async () => {
    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise, { kind: "inline", portal: true });
    const mounted = await mount(<Lazy />);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");
    expect(pushCount).toBe(0);
    await mounted.unmount();
  });

  it("shows the inline failure with Reload page and no Try again, and leaves focus where it was", async () => {
    const loader = vi.fn(() => Promise.reject(new Error("inline chunk failed")));
    const Lazy = createLazyUi(loader, { kind: "inline" });

    activeEl = doc.body as unknown as HTMLElement;
    const mounted = await mount(<Lazy />);
    await act(async () => { await Promise.resolve(); });
    expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("Check your connection, then reload the page.");
    const buttons = Array.from(mounted.container.querySelectorAll("button")).map((b) => b.textContent);
    expect(buttons).toEqual(["Reload page"]);
    // 本文の中の表示なので、フォーカスは動かさない。
    expect(doc.activeElement).toBe(doc.body);

    Array.from(mounted.container.querySelectorAll("button")).find((b) => b.textContent === "Reload page")!.click();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });
  it("frame mode lets the caller draw the loading and failure states in its own frame, with the same props and no history or focus changes", async () => {
    const d = deferred<{ default: ComponentType<{ open: boolean; label: string }> }>();
    const renderFallback = vi.fn((mode: "loading" | "error", props: { open: boolean; label: string }) => (
      props.open ? <aside data-mode={mode}>{props.label}</aside> : null
    ));
    const Lazy = createLazyUi(() => d.promise, { kind: "frame", renderFallback });
    const onDismiss = vi.fn();

    const opener = doc.createElement("button");
    doc.body.appendChild(opener);
    opener.focus();

    const mounted = await mount(<Lazy open label="Panel" onLazyDismiss={onDismiss} />);
    expect(mounted.container.innerHTML).toBe("");
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(mounted.container.querySelector("aside")?.getAttribute("data-mode")).toBe("loading");
    expect(mounted.container.textContent).toBe("Panel");
    expect(renderFallback).toHaveBeenLastCalledWith("loading", { open: true, label: "Panel" });
    expect(mounted.container.querySelector("dialog")).toBeNull();
    expect(pushCount).toBe(0);
    expect(doc.activeElement).toBe(opener);

    // 閉じている間は呼び出し側が何も描かない。読み込みは続く。
    await mounted.rerender(<Lazy open={false} label="Panel" onLazyDismiss={onDismiss} />);
    expect(mounted.container.innerHTML).toBe("");

    await act(async () => {
      d.resolve({ default: ({ open, label }) => (open ? <section>Loaded {label}</section> : null) });
      await Promise.resolve();
    });
    expect(mounted.container.innerHTML).toBe("");
    await mounted.rerender(<Lazy open label="Panel" onLazyDismiss={onDismiss} />);
    expect(mounted.container.textContent).toBe("Loaded Panel");
    expect(pushCount).toBe(0);
    expect(onDismiss).not.toHaveBeenCalled();
    await mounted.unmount();

    const failing = createLazyUi<{ open: boolean }>(() => Promise.reject(new Error("frame chunk failed")), {
      kind: "frame",
      renderFallback: (mode) => <aside data-mode={mode} />,
    });
    const failed = await mount(createElement(failing, { open: true }));
    await act(async () => { await Promise.resolve(); });
    expect(failed.container.querySelector("aside")?.getAttribute("data-mode")).toBe("error");
    expect(pushCount).toBe(0);
    await failed.unmount();
  });

  it("LazyFrameFallback shows the shared loading and failure content and focuses Close only when asked", async () => {
    const onDismiss = vi.fn();
    activeEl = doc.body as unknown as HTMLElement;
    const loading = await mount(<LazyFrameFallback mode="loading" onDismiss={onDismiss} />);
    expect(loading.container.querySelector('[role="status"]')?.textContent).toContain("Loading…");
    expect((doc.activeElement as HTMLElement).getAttribute("aria-label")).toBe("Close");
    await act(async () => { (doc.activeElement as HTMLElement).click(); });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    await loading.unmount();

    activeEl = doc.body as unknown as HTMLElement;
    const failed = await mount(<LazyFrameFallback mode="error" onDismiss={onDismiss} autoFocus={false} />);
    expect(failed.container.querySelector("h2")?.textContent).toBe("Something went wrong");
    expect(failed.container.querySelector('[role="alert"]')?.textContent).toBe("Check your connection, then reload the page.");
    expect(Array.from(failed.container.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Close", "Reload page"]);
    expect(doc.activeElement).toBe(doc.body);
    Array.from(failed.container.querySelectorAll("button")).find((b) => b.textContent === "Reload page")!.click();
    expect(reloadMock).toHaveBeenCalledTimes(1);
    await failed.rerender(<LazyFrameFallback mode="error" onDismiss={onDismiss} />);
    expect(doc.activeElement?.textContent).toBe("Close");
    await failed.unmount();
  });
});
