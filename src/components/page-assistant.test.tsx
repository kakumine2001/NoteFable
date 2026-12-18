import { readFileSync } from "node:fs";
import path from "node:path";
import { useEffect, useState, type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LAZY_UI_INDICATOR_DELAY_MS } from "@/lib/lazy-ui";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";

// ページの AI アシスタントの殻（page-assistant.tsx）が、パネルの本体（page-assistant-panel.tsx）を開くときだけ読み込むことを確かめる。
// 本体は差し替え、読み込みの完了・失敗の時点をテストから決める。

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void };
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const panel = vi.hoisted(() => ({
  evaluated: 0,
  gate: null as Promise<void> | null,
  mounts: 0,
  lastProps: null as Record<string, unknown> | null,
  // 本体のチャンクが持つ会話の先読み（prefetchPageAssistant）が呼ばれたページ。
  prefetches: [] as string[],
}));
const bridge = vi.hoisted(() => ({ calls: [] as Array<[boolean, boolean | undefined]> }));

vi.mock("@/lib/note-edit-bridge", () => ({
  setAiPanelOpen: (open: boolean, coversEnd?: boolean) => { bridge.calls.push([open, coversEnd]); },
}));

vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => key, tag: "en", dir: "ltr", locale: "en" }),
  useT: () => (key: string) => key,
}));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: () => null }));

vi.mock("@/components/app-icon", () => ({
  AppIcon: ({ state, animated, layout }: { state?: string; animated?: boolean; layout?: string }) =>
    <span data-testid="fab-icon" data-state={state} data-animated={animated} data-layout={layout} />,
}));

// 本体の差し替え。テストごとに登録し直す（vi.mock の結果はモジュールを読み直しても使い回されるため、読み込みの回数と時点を数えられない）。
function installPanelMock() {
  vi.doMock("@/components/page-assistant-panel", async () => {
  panel.evaluated += 1;
  if (panel.gate) await panel.gate;
  // 本体の代わり：開いている間だけ入力欄を描き、入力中の文と「生成中」の状態を自分の state に持つ。
  function PageAssistantPanel(props: { open: boolean; hidden?: boolean; onClose: () => void }) {
    const [text, setText] = useState("");
    const [streaming, setStreaming] = useState(false);
    useEffect(() => {
      panel.mounts += 1;
    }, []);
    panel.lastProps = props as unknown as Record<string, unknown>;
    if (!props.open || props.hidden) return null;
    return (
      <div data-testid="real-panel" role="dialog">
        <input data-testid="panel-input" value={text} onChange={(event) => setText(event.target.value)} />
        <span data-testid="panel-text">{text}</span>
        <span data-testid="panel-streaming">{streaming ? "streaming" : "idle"}</span>
        <button type="button" data-testid="panel-type" onClick={() => setText("half-typed question")}>type</button>
        <button type="button" data-testid="panel-send" onClick={() => setStreaming(true)}>send</button>
        <button type="button" data-testid="panel-close" onClick={props.onClose}>close</button>
      </div>
    );
  }
  return { PageAssistantPanel, prefetchPageAssistant: (pageId: string) => { panel.prefetches.push(pageId); } };
});
}

describe("page assistant shell", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let stack: Array<{ state: unknown }>;
  let historyIndex: number;
  let pushCount: number;
  let backCount: number;
  let phone = false;
  let online = true;
  // 回線の様子（省データ設定・2G を試すときに替える）。
  let connection: { saveData?: boolean; effectiveType?: string } = { saveData: false };
  let session: Map<string, string>;
  let local: Map<string, string>;
  let reloadMock: ReturnType<typeof vi.fn>;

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

  function storage(map: () => Map<string, string>) {
    return {
      getItem: (key: string) => map().get(key) ?? null,
      setItem: (key: string, value: string) => { map().set(key, String(value)); },
      removeItem: (key: string) => { map().delete(key); },
      clear: () => map().clear(),
      key: () => null,
      get length() { return map().size; },
    };
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    session = new Map();
    local = new Map();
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
      replaceState(state: unknown) { stack[historyIndex] = { state }; },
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
    Object.defineProperty(win, "location", { value: { href: "https://app.notefable.test/en/app", reload: reloadMock }, configurable: true });
    Object.defineProperty(win, "sessionStorage", { value: storage(() => session), configurable: true });
    Object.defineProperty(win, "localStorage", { value: storage(() => local), configurable: true });
    Object.defineProperty(win, "matchMedia", {
      value: (query: string) => ({
        matches: query === PHONE_MEDIA_QUERY ? phone : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
      configurable: true,
    });
    Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
    Object.defineProperty(doc, "activeElement", { get: () => activeEl, configurable: true });
    Object.defineProperty(doc.documentElement, "clientWidth", { value: 1280, configurable: true });
    Object.defineProperty(doc.documentElement, "clientHeight", { value: 800, configurable: true });
    const proto = dom.window.HTMLElement.prototype as unknown as {
      focus?: (options?: FocusOptions) => void;
      setPointerCapture?: () => void;
    };
    proto.focus = function focus() { activeEl = this as unknown as HTMLElement; };
    proto.setPointerCapture = () => {};

    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
    vi.stubGlobal("navigator", {
      userAgent: "",
      get onLine() { return online; },
      get connection() { return connection; },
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
    vi.resetModules();
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    phone = false;
    online = true;
    connection = { saveData: false };
    session.clear();
    local.clear();
    reloadMock.mockClear();
    panel.evaluated = 0;
    panel.gate = null;
    panel.mounts = 0;
    panel.lastProps = null;
    panel.prefetches = [];
    bridge.calls = [];
    installPanelMock();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  async function loadShell() {
    return import("./page-assistant");
  }

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(node); });
    return {
      container,
      rerender: async (next: ReactNode) => { await act(async () => { root.render(next); }); },
      unmount: async () => {
        await act(async () => { root.unmount(); });
        container.remove();
      },
    };
  }

  const baseProps = {
    pageId: "page-1",
    pageTitle: "Notes",
    model: "gpt",
    reasoning: "medium",
    flush: async () => true,
  };

  function fab(container: Element) {
    return container.querySelector<HTMLButtonElement>(".note-ai-fab")!;
  }

  async function click(element: Element) {
    await act(async () => { (element as HTMLElement).click(); });
  }

  async function flushImports() {
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
  }

  it("renders the floating button without loading the panel module", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    expect(fab(mounted.container)).not.toBeNull();
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("false");
    expect(fab(mounted.container).getAttribute("aria-label")).toBe("Ask AI about this note");
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await flushImports();
    expect(panel.evaluated).toBe(0);
    await mounted.unmount();
  });

  it("shows the desktop pill launcher and keyboard shortcut across note, whiteboard, and slides, and stays circular when embedded", async () => {
    const { PageAssistant } = await loadShell();
    const anchor = doc.createElement("span");
    doc.body.appendChild(anchor);
    const mounted = await mount(<PageAssistant {...baseProps} />);
    const button = fab(mounted.container);
    expect(button.classList.contains("is-pill")).toBe(true);
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Control+J");
    Object.defineProperty(button, "getClientRects", { value: () => [{}] });
    const press = async (isComposing = false) => {
      const event = Object.assign(makeEvent("keydown", { bubbles: true, cancelable: true }), { key: "j", ctrlKey: true, isComposing });
      await act(async () => { window.dispatchEvent(event); });
    };
    await press(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await press();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await press();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await mounted.rerender(<PageAssistant {...baseProps} pageKind="whiteboard" anchor={anchor} />);
    expect(button.classList.contains("is-pill")).toBe(true);
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Control+J");
    expect(button.querySelector("kbd")).not.toBeNull();
    await press();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await press();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await mounted.rerender(<PageAssistant {...baseProps} pageKind="slides" anchor={anchor} />);
    expect(button.classList.contains("is-pill")).toBe(true);
    expect(button.querySelector("kbd")).not.toBeNull();
    await mounted.rerender(<PageAssistant {...baseProps} pageKind="whiteboard" anchor={anchor} embedded />);
    expect(button.classList.contains("is-pill")).toBe(false);
    expect(button.querySelector("kbd")).toBeNull();
    await press();
    expect(button.getAttribute("aria-expanded")).toBe("false");
    anchor.remove();
    await mounted.unmount();
  });

  it("opens a preloaded panel in the very first commit", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    // ボタンへのポインターの接近で先読みする。
    await act(async () => {
      fab(mounted.container).dispatchEvent(Object.assign(makeEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
    });
    await flushImports();
    expect(panel.evaluated).toBe(1);

    await click(fab(mounted.container));
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    expect(mounted.container.textContent).not.toContain("Loading…");
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("true");
    const icon = () => fab(mounted.container).querySelector<HTMLElement>('[data-testid="fab-icon"]')!;
    await act(async () => { (panel.lastProps?.onCharacterStateChange as (state: string) => void)("reading"); });
    expect(icon().dataset.state).toBe("idle");
    expect(icon().dataset.animated).toBe("false");
    await click(fab(mounted.container));
    expect(icon().dataset.state).toBe("reading");
    expect(icon().dataset.animated).toBe("true");
    expect(icon().dataset.layout).toBe("fab");
    await mounted.unmount();
  });

  it("shows nothing for 150ms, then the loading frame, then the panel when the download finishes", async () => {
    const gate = deferred();
    panel.gate = gate.promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);

    await click(fab(mounted.container));
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS - 1); });
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    const frame = mounted.container.querySelector('.note-ai-panel[role="dialog"]');
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute("aria-label")).toBe("Ask AI about this note");
    expect(frame?.querySelector('[role="status"]')?.textContent).toContain("Loading…");
    // PC では閉じるボタンにフォーカスを置く（Esc で閉じられる）。
    expect((doc.activeElement as HTMLElement).getAttribute("aria-label")).toBe("Close");

    await act(async () => {
      gate.resolve();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    expect(mounted.container.querySelector('[role="status"]')).toBeNull();
    // 枠を出したあとの本体は、出てくる動きを繰り返さない。
    expect(panel.lastProps?.skipEnterMotion).toBe(true);
    await mounted.unmount();
  });

  it("on a computer, closing from inside the panel puts focus back on the AI button", async () => {
    panel.gate = deferred().promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    const closeButton = mounted.container.querySelector<HTMLButtonElement>('.note-ai-panel button[aria-label="Close"]')!;
    expect(doc.activeElement).toBe(closeButton);
    await click(closeButton);
    expect(mounted.container.querySelector(".note-ai-panel")).toBeNull();
    // フォーカスが body に落ちず、パネルを開いた丸いボタンへ戻る。
    expect(doc.activeElement).toBe(fab(mounted.container));
    await mounted.unmount();
  });

  it("shows the shared failure state inside the frame and leaves the page untouched", async () => {
    const gate = deferred();
    panel.gate = gate.promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(
      <div>
        <div data-testid="editor">unsaved edit</div>
        <PageAssistant {...baseProps} />
      </div>,
    );
    await click(fab(mounted.container));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      gate.reject(new Error("ChunkLoadError"));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    errorSpy.mockRestore();
    const frame = mounted.container.querySelector(".note-ai-panel")!;
    expect(frame.querySelector("h2")?.textContent).toBe("Something went wrong");
    expect(frame.querySelector('[role="alert"]')?.textContent).toBe("Check your connection, then reload the page.");
    expect(Array.from(frame.querySelectorAll("button")).map((button) => button.textContent)).toEqual(["Close", "Reload page"]);
    expect((doc.activeElement as HTMLElement).textContent).toBe("Close");
    expect(mounted.container.querySelector('[data-testid="editor"]')?.textContent).toBe("unsaved edit");
    expect(bridge.calls.at(-1)?.[0]).toBe(true);

    await click(Array.from(frame.querySelectorAll("button")).find((button) => button.textContent === "Close")!);
    expect(mounted.container.querySelector(".note-ai-panel")).toBeNull();
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("false");
    expect(mounted.container.querySelector('[data-testid="editor"]')?.textContent).toBe("unsaved edit");
    expect(reloadMock).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  it("keeps one history entry per phone open, and Back or Close during the download removes exactly that one", async () => {
    phone = true;
    const gate = deferred();
    panel.gate = gate.promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);

    // 「戻る」で閉じる。
    await click(fab(mounted.container));
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(doc.body.querySelector(".model-sheet-root .note-ai-panel.is-sheet")).not.toBeNull();
    expect(pushCount).toBe(1);
    expect(historyIndex).toBe(1);
    await act(async () => { triggerUserBack(); });
    await act(async () => { vi.runOnlyPendingTimers(); });
    expect(doc.body.querySelector(".note-ai-panel")).toBeNull();
    expect(historyIndex).toBe(0);
    expect(backCount).toBe(0);

    // 閉じるボタンで閉じる（目印を 1 件だけ戻す）。
    await click(fab(mounted.container));
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(pushCount).toBe(2);
    expect(historyIndex).toBe(1);
    // スマホではフォーカスを動かさない。
    expect(doc.activeElement).toBe(doc.body);
    const closeButton = doc.body.querySelector<HTMLButtonElement>('.note-ai-panel button[aria-label="Close"]')!;
    await click(closeButton);
    await act(async () => { vi.runOnlyPendingTimers(); });
    expect(doc.body.querySelector(".note-ai-panel")).toBeNull();
    expect(historyIndex).toBe(0);
    expect(backCount).toBe(1);
    expect(pushCount).toBe(2);

    // 背景を押しても閉じる。
    await click(fab(mounted.container));
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    await click(doc.body.querySelector(".model-sheet-backdrop")!);
    await act(async () => { vi.runOnlyPendingTimers(); });
    expect(doc.body.querySelector(".note-ai-panel")).toBeNull();
    expect(historyIndex).toBe(0);
    expect(pushCount).toBe(3);
    expect(backCount).toBe(2);
    await mounted.unmount();
  });

  it("closes the loading frame with Escape on desktop", async () => {
    const gate = deferred();
    panel.gate = gate.promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    const frame = mounted.container.querySelector(".note-ai-panel")!;
    await act(async () => {
      const event = makeEvent("keydown", { bubbles: true, cancelable: true });
      Object.defineProperties(event, { key: { value: "Escape" }, isComposing: { value: false } });
      (doc.activeElement as HTMLElement).dispatchEvent(event);
    });
    expect(mounted.container.querySelector(".note-ai-panel")).toBeNull();
    expect(frame.isConnected).toBe(false);
    expect(pushCount).toBe(0);
    await mounted.unmount();
  });

  it("keeps the panel body mounted for the page once opened, so input and an in-flight answer survive close and reopen", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await flushImports();
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    await click(mounted.container.querySelector('[data-testid="panel-type"]')!);
    await click(mounted.container.querySelector('[data-testid="panel-send"]')!);
    expect(mounted.container.querySelector('[data-testid="panel-text"]')?.textContent).toBe("half-typed question");
    expect(mounted.container.querySelector('[data-testid="panel-streaming"]')?.textContent).toBe("streaming");

    await click(mounted.container.querySelector('[data-testid="panel-close"]')!);
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).toBeNull();
    expect(panel.lastProps?.open).toBe(false);

    await click(fab(mounted.container));
    expect(mounted.container.querySelector('[data-testid="panel-text"]')?.textContent).toBe("half-typed question");
    expect(mounted.container.querySelector('[data-testid="panel-streaming"]')?.textContent).toBe("streaming");
    expect(panel.mounts).toBe(1);
    // 二度目の表示は読み込み済みなので、出てくる動きはふつうどおり。
    expect(panel.lastProps?.skipEnterMotion).toBe(false);
    await mounted.unmount();
  });

  it("reports the panel to the native bridge exactly as before, including while the body downloads", async () => {
    const gate = deferred();
    panel.gate = gate.promise;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    expect(bridge.calls).toEqual([[false, true]]);

    await click(fab(mounted.container));
    expect(bridge.calls.at(-1)).toEqual([true, true]);
    await click(fab(mounted.container));
    expect(bridge.calls.at(-1)?.[0]).toBe(false);

    await click(fab(mounted.container));
    expect(bridge.calls.at(-1)).toEqual([true, true]);
    await act(async () => {
      gate.resolve();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    // 本体が届いても、開閉の知らせは増えない。
    expect(bridge.calls.at(-1)).toEqual([true, true]);
    const count = bridge.calls.length;
    // 分割表示で隠れたら閉じたと知らせる（前の値の後始末と新しい値。今までと同じ 2 回）。
    await mounted.rerender(<PageAssistant {...baseProps} hidden />);
    expect(bridge.calls.slice(count)).toEqual([[false, undefined], [false, true]]);
    await mounted.unmount();
    expect(bridge.calls.at(-1)?.[0]).toBe(false);
  });

  it("mounts the body before the first open when a rejected draft waits for this page, and not otherwise", async () => {
    const { PageAssistant } = await loadShell();
    const other = await mount(<PageAssistant {...baseProps} pageId="page-2" />);
    await flushImports();
    expect(panel.mounts).toBe(0);
    await other.unmount();

    session.set("notefable-pending-draft:note:page-1", "Rewrite this please");
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await flushImports();
    expect(panel.evaluated).toBe(1);
    expect(panel.mounts).toBe(1);
    expect(panel.lastProps?.open).toBe(false);
    // 取り出すのは本体（差し替えた本体は取り出さないので、預けたまま）。
    expect(session.get("notefable-pending-draft:note:page-1")).toBe("Rewrite this please");
    expect(mounted.container.querySelector('[role="dialog"]')).toBeNull();
    await mounted.unmount();
  });

  it.each(["offline", "saveData", "2g"])("shows a saved selection without loading the panel on %s", async (mode) => {
    online = mode !== "offline";
    connection = { saveData: mode === "saveData", effectiveType: mode === "2g" ? "2g" : "4g" };
    const key = "notefable-pending-draft:note:page-1";
    const ids = JSON.stringify(["shape-1", "arrow-2", ""]);
    session.set(key, "Explain this");
    session.set(key + ":selection", ids);
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} pageKind="whiteboard" />);
    await flushImports();
    expect(panel.evaluated).toBe(0);
    expect(fab(mounted.container).querySelector(".note-ai-fab-badge")?.textContent).toBe("2");
    expect(session.get(key)).toBe("Explain this");
    expect(session.get(key + ":selection")).toBe(ids);
    await mounted.unmount();
  });

  it("does not mount the body for a rejected draft while offline, and does once the connection is back", async () => {
    session.set("notefable-pending-draft:note:page-1", "Rewrite this please");
    online = false;
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await flushImports();
    expect(panel.evaluated).toBe(0);
    online = true;
    await act(async () => { win.dispatchEvent(makeEvent("online")); });
    await flushImports();
    expect(panel.mounts).toBe(1);
    expect(panel.lastProps?.open).toBe(false);
    await mounted.unmount();
  });

  it("waits until the split view shows the page before mounting the body for a rejected draft", async () => {
    session.set("notefable-pending-draft:note:page-1", "Rewrite this please");
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} hidden />);
    await flushImports();
    expect(panel.mounts).toBe(0);
    await mounted.rerender(<PageAssistant {...baseProps} />);
    await flushImports();
    expect(panel.mounts).toBe(1);
    await mounted.unmount();
  });

  it("preloads when a selection appears and does not preload while offline", async () => {
    const { PageAssistant } = await loadShell();
    online = false;
    const offline = await mount(<PageAssistant {...baseProps} selection={{ text: "picked words" }} />);
    await flushImports();
    expect(panel.evaluated).toBe(0);
    await offline.unmount();

    online = true;
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await flushImports();
    expect(panel.evaluated).toBe(0);
    await mounted.rerender(<PageAssistant {...baseProps} selection={{ text: "picked words" }} />);
    await flushImports();
    expect(panel.evaluated).toBe(1);
    expect(fab(mounted.container).querySelector(".note-ai-fab-badge")?.textContent).toBe("1");
    await mounted.unmount();
  });

  it("opens on Ask NoteFable (openSignal), but only reads the signal while the split view hides the page", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} openSignal={0} />);
    await mounted.rerender(<PageAssistant {...baseProps} openSignal={1} hidden />);
    expect(panel.lastProps).toBeNull();
    await mounted.rerender(<PageAssistant {...baseProps} openSignal={1} />);
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("false");
    await mounted.rerender(<PageAssistant {...baseProps} openSignal={2} />);
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("true");
    expect(bridge.calls.at(-1)).toEqual([true, true]);
    await flushImports();
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    expect(panel.lastProps?.openSignal).toBe(2);
    await mounted.unmount();
  });

  it("preloads once on idle after the page loaded", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flushImports();
    expect(panel.evaluated).toBe(0);
    await act(async () => {
      win.dispatchEvent(makeEvent("load"));
      vi.advanceTimersByTime(10_000);
    });
    await flushImports();
    expect(panel.evaluated).toBe(1);
    await mounted.unmount();
  });

  async function loadAndIdle() {
    await act(async () => {
      win.dispatchEvent(makeEvent("load"));
      vi.advanceTimersByTime(10_000);
    });
    await flushImports();
  }

  async function hover(element: Element, pointerType: string) {
    await act(async () => {
      element.dispatchEvent(Object.assign(makeEvent("pointerover", { bubbles: true }), { pointerType }));
    });
    await flushImports();
  }

  it("prefetches this page's conversations once on idle after the page loaded, together with the panel body", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flushImports();
    expect(panel.prefetches).toEqual([]);
    await loadAndIdle();
    expect(panel.evaluated).toBe(1);
    expect(panel.prefetches).toEqual(["page-1"]);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await flushImports();
    expect(panel.prefetches).toEqual(["page-1"]);
    await mounted.unmount();
  });

  it("prefetches the conversations when a mouse rests on the button or it gets focus, and not for a touch", async () => {
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await hover(fab(mounted.container), "touch");
    expect(panel.evaluated).toBe(0);
    expect(panel.prefetches).toEqual([]);
    await hover(fab(mounted.container), "mouse");
    expect(panel.prefetches).toEqual(["page-1"]);
    await act(async () => { fab(mounted.container).dispatchEvent(makeEvent("focusin", { bubbles: true })); });
    await flushImports();
    // 何度呼んでも、読みに行くかどうかは本体の控え（新しければ読まない・読み込み中は相乗り）が決める。
    expect(panel.prefetches).toEqual(["page-1", "page-1"]);
    await mounted.unmount();
  });

  it.each([
    ["data saver", () => { connection = { saveData: true }; }],
    ["a 2G connection", () => { connection = { effectiveType: "2g" }; }],
    ["offline", () => { online = false; }],
  ])("prefetches neither the panel nor any conversation with %s", async (_label, setUp) => {
    setUp();
    const { PageAssistant } = await loadShell();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await loadAndIdle();
    await hover(fab(mounted.container), "mouse");
    await act(async () => { fab(mounted.container).dispatchEvent(makeEvent("focusin", { bubbles: true })); });
    await flushImports();
    expect(panel.evaluated).toBe(0);
    expect(panel.prefetches).toEqual([]);
    await mounted.unmount();
  });

  it("does not prefetch conversations while the split view hides the page, nor once the panel body is mounted", async () => {
    const { PageAssistant } = await loadShell();
    const hiddenPage = await mount(<PageAssistant {...baseProps} hidden />);
    await loadAndIdle();
    // 手が空いたときの先読みは走った（本体は読んだ）が、隠れているので会話は読まない。
    expect(panel.evaluated).toBe(1);
    expect(panel.prefetches).toEqual([]);
    await hiddenPage.unmount();

    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await flushImports();
    expect(mounted.container.querySelector('[data-testid="real-panel"]')).not.toBeNull();
    // 開いたあとは本体が自分で読む（先読みは重ねない）。
    await click(mounted.container.querySelector('[data-testid="panel-close"]')!);
    await hover(fab(mounted.container), "mouse");
    await loadAndIdle();
    expect(panel.prefetches).toEqual([]);
    await mounted.unmount();
  });
});

describe("page assistant module boundaries", () => {
  const root = path.resolve(__dirname, "..");
  const read = (file: string) => readFileSync(path.join(root, file), "utf8");

  it("loads the panel only through one import() expression shared by preloading and opening", () => {
    const shell = read("components/page-assistant.tsx");
    expect(shell.match(/import\("@\/components\/page-assistant-panel"\)/g)).toHaveLength(1);
    expect(shell).not.toMatch(/^import (?!type )[^;]*from "@\/components\/page-assistant-panel"/m);
  });

  it("lets other files listen for saved panel chats without importing the panel", async () => {
    vi.resetModules();
    panel.evaluated = 0;
    const events = read("lib/page-assistant-events.ts");
    expect(events).not.toMatch(/^import /m);
    for (const file of ["components/note-backlinks.tsx", "lib/workspace-page/use-workspace-events.ts", "components/page-assistant-panel.tsx"]) {
      const source = read(file);
      expect(source).toContain('from "@/lib/page-assistant-events"');
    }
    const { NOTE_CHAT_SAVED_EVENT } = await import("@/lib/page-assistant-events");
    expect(NOTE_CHAT_SAVED_EVENT).toBe("notefable:note-chat-saved");
    expect(panel.evaluated).toBe(0);
  });
});
