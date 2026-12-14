import { useRef, useState, type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProjectSummary } from "@/types/chat";

// プロジェクトの画面（ProjectHub・ProjectsOverview）、プロジェクトの作成・編集の小窓、上部バーの虫眼鏡から開く検索欄
// （ページ内・聊天の中）、回答を選んだときの「NoteFable に聞く」の遅延読み込み。
// 読み込み済み・未読み込み・失敗のときの見た目、「戻る」・Esc・履歴の件数、フォーカス、選択に触れないこと、先読みの入口と順番を確かめる。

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

class MemoryStorage {
  items = new Map<string, string>();
  get length() { return this.items.size; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  removeItem(key: string) { this.items.delete(key); }
  clear() { this.items.clear(); }
}

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ t: (key: string) => key, tag: "en", locale: "en", dir: "ltr", preference: null, target: "en", setPreference: () => {} }),
}));
// チャットのサイドバーの重い部品（中身は確かめない）。
vi.mock("@/components/sidebar-footer", () => ({ SidebarFooter: () => null }));
vi.mock("@/components/workspace-nav", () => ({ WorkspaceNav: () => null }));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: () => null }));

// 空き時間の先読みの順番を見るために、遅延読み込みの断片をすべて偽物に替えられるようにする。
const ALL_LAZY_MODULES = [
  "@/components/ai-creation-dialogs",
  "@/components/note-history-dialog",
  "@/components/settings-dialog",
  "@/components/sign-in-dialog",
  "@/components/search-dialog",
  "@/components/image-viewer",
  "@/components/chat-actions",
  "@/components/page-dialogs",
  "@/components/composer-page-dialogs",
  "@/components/find-bars",
  "@/components/project-views",
  "@/components/project-editor-dialog",
  "@/components/quote-selection-button",
] as const;

const project: ChatProjectSummary = {
  id: "p1",
  name: "Thesis",
  description: "Sources and drafts",
  icon: "folder",
  color: "blue",
  pinned: false,
  noteCount: 0,
  hasInstructions: false,
};

describe("project views, find bars and the quote button load on demand", () => {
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
  let coarse = false;
  let reloadMock: ReturnType<typeof vi.fn>;
  let selection: FakeSelection;

  type FakeSelection = {
    isCollapsed: boolean;
    rangeCount: number;
    anchorNode: Node | null;
    focusNode: Node | null;
    toString: () => string;
    getRangeAt: (index: number) => unknown;
    removeAllRanges: ReturnType<typeof vi.fn>;
  };

  function collapsedSelection(): FakeSelection {
    return { isCollapsed: true, rangeCount: 0, anchorNode: null, focusNode: null, toString: () => "", getRangeAt: () => null, removeAllRanges: vi.fn() };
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

  function keyOn(target: EventTarget, key: string) {
    const event = makeEvent("keydown", { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      key: { value: key },
      ctrlKey: { value: false },
      metaKey: { value: false },
      altKey: { value: false },
      shiftKey: { value: false },
      repeat: { value: false },
      isComposing: { value: false },
      keyCode: { value: key === "Escape" ? 27 : key === "Enter" ? 13 : 0 },
    });
    target.dispatchEvent(event);
    return event;
  }

  function click(element: Element) {
    element.dispatchEvent(makeEvent("click", { bubbles: true }));
  }

  function pointerEnter(element: Element, pointerType = "mouse") {
    const event = makeEvent("pointerover", { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: pointerType });
    element.dispatchEvent(event);
  }

  function buttonByText(root: ParentNode, text: string) {
    return [...root.querySelectorAll("button")].find((button) => button.textContent?.trim() === text) ?? null;
  }

  function buttonByLabel(root: ParentNode, label: string) {
    return [...root.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === label) ?? null;
  }

  // 入力欄に打ち込む（React の onChange を通す）。
  async function type(input: HTMLInputElement, text: string) {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
      setter?.call(input, text);
      input.dispatchEvent(makeEvent("input", { bubbles: true }));
    });
  }

  function rect(left: number, top: number, width: number, height: number) {
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) };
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
    selection = collapsedSelection();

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
    Object.defineProperty(doc, "readyState", { get: () => "complete", configurable: true });
    // ブラウザと同じく、フォーカスしていた要素が外されたら body に戻る。
    Object.defineProperty(doc, "activeElement", {
      get: () => ((activeEl as unknown as Node).isConnected ? activeEl : doc.body),
      configurable: true,
    });
    Object.defineProperty(win, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(win, "innerHeight", { value: 800, configurable: true });
    Object.defineProperty(win, "getSelection", { value: () => selection, configurable: true });
    Object.defineProperty(win, "matchMedia", {
      value: (query: string) => ({ matches: coarse && query === "(pointer: coarse)", addEventListener: () => {}, removeEventListener: () => {} }),
      configurable: true,
    });
    // React が input イベントを使えると判断するように（入力欄の onChange を本物と同じ道で通す）。
    Object.defineProperty(doc, "oninput", { value: null, writable: true, configurable: true });
    Object.defineProperty(win, "requestAnimationFrame", { value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16), configurable: true });
    Object.defineProperty(win, "cancelAnimationFrame", { value: (handle: number) => clearTimeout(handle), configurable: true });

    const proto = dom.window.HTMLElement.prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      focus?: () => void;
      blur?: () => void;
    };
    proto.focus = function focus() {
      activeEl = this as unknown as HTMLElement;
    };
    proto.blur = function blur() {
      if (activeEl === (this as unknown as HTMLElement)) activeEl = doc.body as unknown as HTMLElement;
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
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("navigator", {
      userAgent: "",
      get onLine() { return online; },
      get connection() { return { saveData, effectiveType: "4g" }; },
    });
    vi.stubGlobal("requestAnimationFrame", win.requestAnimationFrame);
    vi.stubGlobal("cancelAnimationFrame", win.cancelAnimationFrame);
    vi.stubGlobal("localStorage", new MemoryStorage());
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    pushCount = 0;
    backCount = 0;
    online = true;
    saveData = false;
    coarse = false;
    selection = collapsedSelection();
    reloadMock.mockClear();
  });

  afterEach(() => {
    for (const path of ALL_LAZY_MODULES) vi.doUnmock(path);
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

  // 失敗の表示：読み込み器の既存の文言とボタン（「もう一度試す」は無い）。
  function expectFailureState(root: Element, { close }: { close: boolean }) {
    expect(root.querySelector("h2")?.textContent).toBe("Something went wrong");
    expect(root.querySelector('[role="alert"]')?.textContent).toBe("Check your connection, then reload the page.");
    expect(buttonByText(root, "Reload page")).not.toBeNull();
    expect(Boolean(buttonByText(root, "Close"))).toBe(close);
    expect(buttonByText(root, "Try again")).toBeNull();
  }

  describe("project views (ProjectHub / ProjectsOverview)", () => {
    function fakeViews() {
      return {
        ProjectHub: ({ project: shown }: { project: ChatProjectSummary }) => <div data-body="hub">{shown.name} hub</div>,
        ProjectsOverview: () => <div data-body="overview">Projects overview</div>,
      };
    }

    function hubProps() {
      return {
        project,
        sessions: [],
        onOpenChat: vi.fn(),
        onOpenNote: vi.fn(),
        onProjectSaved: vi.fn(),
        onUpdateProject: vi.fn(async () => null),
        onDeleteProject: vi.fn(async () => false),
        onOpenOverview: vi.fn(),
      };
    }

    function overviewProps() {
      return { projects: [project], sessions: [], onOpenProject: vi.fn(), onQuickChatInProject: vi.fn(), onCreateProject: vi.fn(async () => null) };
    }

    it("render on the first commit when preloaded, and never touch history (URL and Back stay with page.tsx)", async () => {
      vi.doMock("@/components/project-views", () => fakeViews());
      const lazy = await import("@/lib/lazy-dialogs");
      const { LazyProjectHub, LazyProjectsOverview } = await import("@/components/lazy-project-views");
      await lazy.preloadProjectViews();

      const hub = await mount(<LazyProjectHub key="p1" {...hubProps()} />);
      expect(hub.container.querySelector('[data-body="hub"]')?.textContent).toBe("Thesis hub");
      expect(hub.container.querySelector(".project-hub-empty")).toBeNull();
      await hub.rerender(<LazyProjectsOverview {...overviewProps()} />);
      expect(hub.container.querySelector('[data-body="overview"]')).not.toBeNull();
      expect(pushCount).toBe(0);
      expect(historyIndex).toBe(0);
      await hub.unmount();
    });

    it("cold hub: nothing for 150 ms, then the hub's own heading with the loading mark, then the hub; no history entry", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-views", () => d.promise);
      await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const { LazyProjectHub } = await import("@/components/lazy-project-views");

      const mounted = await mount(<LazyProjectHub key="p1" {...hubProps()} />);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS - 1); });
      expect(mounted.container.innerHTML).toBe("");
      await act(async () => { vi.advanceTimersByTime(1); });
      const fallback = mounted.container.querySelector(".project-hub")!;
      expect(fallback.getAttribute("aria-busy")).toBe("true");
      expect(fallback.querySelector(".project-hub-hero .project-hub-title")?.textContent).toBe("Thesis");
      expect(fallback.querySelector(".project-hub-desc")?.textContent).toBe("Sources and drafts");
      expect(fallback.querySelector('.project-hub-empty[role="status"]')?.textContent).toBe("Loading…");
      // 押せないものは出さない（ピン・「…」・説明の追加は本体が届いてから）。
      expect(fallback.querySelector("button")).toBeNull();
      // 画面なので小窓（<dialog>）は出さない。
      expect(doc.body.querySelector("dialog")).toBeNull();

      await act(async () => {
        d.resolve(fakeViews());
        await d.promise;
      });
      expect(mounted.container.querySelector('[data-body="hub"]')).not.toBeNull();
      expect(mounted.container.querySelector(".project-hub-empty")).toBeNull();
      expect(pushCount).toBe(0);
      await mounted.unmount();
    });

    it("cold hub without a description keeps the description line's height but shows nothing to press", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-views", () => d.promise);
      await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const { LazyProjectHub } = await import("@/components/lazy-project-views");
      const mounted = await mount(<LazyProjectHub {...hubProps()} project={{ ...project, description: null }} />);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      const spacer = mounted.container.querySelector(".project-hub-add-desc")!;
      expect(spacer.tagName).toBe("SPAN");
      expect(spacer.getAttribute("aria-hidden")).toBe("true");
      expect(spacer.classList.contains("invisible")).toBe(true);
      expect(mounted.container.querySelector("button")).toBeNull();
      await mounted.unmount();
    });

    it("cold hub while offline: the connection hint instead of the endless loading mark, then the hub once back online", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-views", () => d.promise);
      await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const { LazyProjectHub } = await import("@/components/lazy-project-views");
      online = false;
      const mounted = await mount(<LazyProjectHub key="p1" {...hubProps()} />);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      const fallback = () => mounted.container.querySelector(".project-hub")!;
      expect(fallback().getAttribute("aria-busy")).toBeNull();
      expect(fallback().querySelector(".project-hub-title")?.textContent).toBe("Thesis");
      expect(fallback().querySelector('.project-hub-empty[role="status"]')?.textContent).toBe("Check your connection and try again.");
      expect(fallback().querySelector(".animate-spin")).toBeNull();
      expect(fallback().querySelector("button")).toBeNull();

      online = true;
      await act(async () => { win.dispatchEvent(makeEvent("online")); });
      expect(fallback().getAttribute("aria-busy")).toBe("true");
      expect(fallback().querySelector('.project-hub-empty[role="status"]')?.textContent).toBe("Loading…");
      await act(async () => {
        d.resolve(fakeViews());
        await d.promise;
      });
      expect(mounted.container.querySelector('[data-body="hub"]')).not.toBeNull();
      expect(reloadMock).not.toHaveBeenCalled();
      await mounted.unmount();
    });

    it("cold overview: the overview's heading and loading mark, then the overview", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-views", () => d.promise);
      await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const { LazyProjectsOverview } = await import("@/components/lazy-project-views");
      const mounted = await mount(<LazyProjectsOverview {...overviewProps()} />);
      expect(mounted.container.innerHTML).toBe("");
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      const fallback = mounted.container.querySelector(".projects-overview")!;
      expect(fallback.querySelector(".projects-overview-title")?.textContent).toBe("Projects");
      expect(fallback.querySelector('[role="status"]')?.textContent).toBe("Loading…");
      expect(fallback.querySelector("button")).toBeNull();
      await act(async () => {
        d.resolve(fakeViews());
        await d.promise;
      });
      expect(mounted.container.querySelector('[data-body="overview"]')).not.toBeNull();
      await mounted.unmount();
    });

    it("failure: the heading stays and the loader's failure state appears in the view (Reload page, no Close), focus untouched", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-views", () => d.promise);
      await import("@/lib/lazy-dialogs");
      const { LazyProjectHub, LazyProjectsOverview } = await import("@/components/lazy-project-views");
      const row = doc.createElement("button");
      doc.body.appendChild(row);
      row.focus();

      const mounted = await mount(<LazyProjectHub {...hubProps()} />);
      await act(async () => {
        d.reject(new Error("Failed to load chunk"));
        await d.promise.catch(() => {});
      });
      const failure = mounted.container.querySelector(".lazy-frame-fallback.is-error")!;
      expect(failure).not.toBeNull();
      expect(mounted.container.querySelector(".project-hub-title")?.textContent).toBe("Thesis");
      expectFailureState(failure, { close: false });
      expect(doc.activeElement).toBe(row);
      await act(async () => { click(buttonByText(failure, "Reload page")!); });
      expect(reloadMock).toHaveBeenCalledTimes(1);

      await mounted.rerender(<LazyProjectsOverview {...overviewProps()} />);
      const overviewFailure = mounted.container.querySelector(".projects-overview .lazy-frame-fallback.is-error")!;
      expectFailureState(overviewFailure, { close: false });
      expect(pushCount).toBe(0);
      await mounted.unmount();
    });

    it("switching to another project after the download renders it on the first commit", async () => {
      vi.doMock("@/components/project-views", () => fakeViews());
      const lazy = await import("@/lib/lazy-dialogs");
      const { LazyProjectHub } = await import("@/components/lazy-project-views");
      const mounted = await mount(<LazyProjectHub key="p1" {...hubProps()} />);
      await act(async () => { await lazy.preloadProjectViews(); });
      expect(mounted.container.querySelector('[data-body="hub"]')?.textContent).toBe("Thesis hub");
      await mounted.rerender(<LazyProjectHub key="p2" {...hubProps()} project={{ ...project, id: "p2", name: "Lab" }} />);
      expect(mounted.container.querySelector('[data-body="hub"]')?.textContent).toBe("Lab hub");
      await mounted.unmount();
    });
  });

  describe("project editor dialog (workspace sidebar and home)", () => {
    async function fakeEditor() {
      const { useBackToClose } = await import("@/lib/use-back-to-close");
      return {
        ProjectEditorDialog: function FakeEditor({ onClose }: { onClose: () => void }) {
          useBackToClose(true, onClose);
          return <dialog open data-body="project-editor">Project editor</dialog>;
        },
      };
    }

    it("opens on the first commit when preloaded, with one history entry that Back takes away", async () => {
      vi.doMock("@/components/project-editor-dialog", fakeEditor);
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadProjectEditorDialog();
      const onClose = vi.fn();
      const mounted = await mount(<lazy.LazyProjectEditorDialog onClose={onClose} onLazyDismiss={onClose} onSave={async () => true} />);
      expect(mounted.container.querySelector('[data-body="project-editor"]')).not.toBeNull();
      expect(pushCount).toBe(1);
      await act(async () => { triggerUserBack(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);
      await mounted.unmount();
    });

    it("cold: the loader's indicator after 150 ms, then the dialog on the same history entry; failure shows Close and Reload page", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-editor-dialog", () => d.promise);
      const lazy = await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const onClose = vi.fn();
      const mounted = await mount(<lazy.LazyProjectEditorDialog onClose={onClose} onLazyDismiss={onClose} onSave={async () => true} />);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      expect(mounted.container.querySelector(".lazy-dialog-loading")).not.toBeNull();
      await act(async () => {
        d.resolve(await fakeEditor());
        await d.promise;
      });
      expect(mounted.container.querySelector('[data-body="project-editor"]')).not.toBeNull();
      expect(pushCount).toBe(1);
      await mounted.unmount();

      vi.resetModules();
      const failing = deferred<Record<string, unknown>>();
      vi.doMock("@/components/project-editor-dialog", () => failing.promise);
      const again = await import("@/lib/lazy-dialogs");
      const close = vi.fn();
      const failed = await mount(<again.LazyProjectEditorDialog onClose={close} onLazyDismiss={close} onSave={async () => true} />);
      await act(async () => {
        failing.reject(new Error("Failed to load chunk"));
        await failing.promise.catch(() => {});
      });
      const failure = failed.container.querySelector("dialog.lazy-dialog-error")!;
      expectFailureState(failure, { close: true });
      await act(async () => { click(buttonByText(failure, "Close")!); });
      expect(close).toHaveBeenCalledTimes(1);
      await failed.unmount();
    });
  });

  describe("find bars (Find in page / Find in chat)", () => {
    function realFindBars() {
      return vi.importActual<typeof import("@/components/find-bars")>("@/components/find-bars");
    }

    // 上部バーの虫眼鏡と同じ：先読みの入口（ホバー・フォーカス・押し始め）を持つボタンで開き、閉じたらボタンへフォーカスを戻す。
    async function pageFindHost() {
      const { FIND_BARS_INTENT_HANDLERS } = await import("@/lib/lazy-dialogs");
      const { PageFindBar } = await import("@/components/page-find-bar");
      return function Host() {
        const [open, setOpen] = useState(false);
        return (
          <header className="notion-topbar">
            <button type="button" data-opener data-page-find-trigger="" aria-label="Find in page" {...FIND_BARS_INTENT_HANDLERS} onClick={() => setOpen(true)} />
            {open && <PageFindBar pageId="p1" onClose={() => setOpen(false)} />}
          </header>
        );
      };
    }

    async function chatFindHost() {
      const { FIND_BARS_INTENT_HANDLERS } = await import("@/lib/lazy-dialogs");
      const { ChatFindBar } = await import("@/components/chat-find-bar");
      return function Host() {
        const [open, setOpen] = useState(false);
        const opener = useRef<HTMLButtonElement>(null);
        return (
          <>
            <button ref={opener} type="button" data-opener aria-label="Find in chat" {...FIND_BARS_INTENT_HANDLERS} onClick={() => setOpen(true)} />
            <div className="notion-composer-wrap">
              {open && (
                <ChatFindBar sessionId="s1" root={() => null} contentKey={1} onReveal={() => {}}
                  onClose={() => { setOpen(false); opener.current?.focus(); }} />
              )}
              <form hidden={open}><textarea /></form>
            </div>
          </>
        );
      };
    }

    function opener(container: Element) {
      return container.querySelector<HTMLButtonElement>("[data-opener]")!;
    }

    it("Find in page: preloaded, the bar opens on the first commit with focus in its input; it still searches; Back closes it", async () => {
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadFindBars();
      const { registerPageFind } = await import("@/lib/page-find");
      const provider = { search: vi.fn(() => 3), go: vi.fn(), clear: vi.fn() };
      const unregister = registerPageFind("p1", provider);
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      opener(mounted.container).focus();
      await act(async () => { click(opener(mounted.container)); });

      const bar = mounted.container.querySelector('.page-find-bar[role="search"]')!;
      const input = bar.querySelector<HTMLInputElement>("input.page-find-input")!;
      expect(input).not.toBeNull();
      expect(bar.querySelector(".lazy-frame-fallback")).toBeNull();
      expect(doc.activeElement).toBe(input);
      expect(pushCount).toBe(1);

      await type(input, "draft");
      expect(provider.search).toHaveBeenCalledWith("draft");
      expect(provider.go).toHaveBeenLastCalledWith(0);
      expect(bar.querySelector(".page-find-count")?.textContent).toBe("1/3");
      await act(async () => { keyOn(input, "Enter"); });
      expect(provider.go).toHaveBeenLastCalledWith(1);

      await act(async () => { triggerUserBack(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);
      unregister();
      await mounted.unmount();
    });

    it("Find in page: cold, the bar's frame covers the top bar at once, shows Loading… with Close after 150 ms, then opens with focus in its input", async () => {
      const d = deferred<Record<string, unknown>>();
      let imported = 0;
      vi.doMock("@/components/find-bars", () => {
        imported += 1;
        return d.promise;
      });
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      const button = opener(mounted.container);
      button.focus();
      await act(async () => { click(button); });

      const bar = mounted.container.querySelector('.page-find-bar[role="search"]')!;
      expect(bar).not.toBeNull();
      expect(bar.children.length).toBe(0);
      expect(imported).toBe(1);
      expect(pushCount).toBe(1);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS - 1); });
      expect(bar.children.length).toBe(0);
      await act(async () => { vi.advanceTimersByTime(1); });
      const loading = bar.querySelector(".lazy-frame-fallback.is-loading")!;
      expect(loading.querySelector('[role="status"]')?.textContent).toBe("Loading…");
      expect(buttonByLabel(loading, "Close")).not.toBeNull();
      // 小窓は出さず（ページはそのまま編集できる）、フォーカスも動かさない。
      expect(doc.body.querySelector("dialog")).toBeNull();
      expect(doc.activeElement).toBe(button);

      await act(async () => {
        d.resolve(await realFindBars());
        await d.promise;
      });
      const input = bar.querySelector<HTMLInputElement>("input.page-find-input")!;
      expect(input).not.toBeNull();
      expect(bar.querySelector(".lazy-frame-fallback")).toBeNull();
      expect(doc.activeElement).toBe(input);
      // 届く前と後で履歴の目印は同じ 1 件。
      expect(pushCount).toBe(1);
      await act(async () => { triggerUserBack(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("Find in page: Back or Close during the download closes it with one history entry less, and a late arrival does not reopen it", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => d.promise);
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      await act(async () => { click(opener(mounted.container)); });
      expect(historyIndex).toBe(1);
      await act(async () => { triggerUserBack(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);

      await act(async () => { click(opener(mounted.container)); });
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      await act(async () => { click(buttonByLabel(mounted.container.querySelector(".lazy-frame-fallback")!, "Close")!); });
      await act(async () => { vi.runAllTimers(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(1);

      await act(async () => {
        d.resolve(await realFindBars());
        await d.promise;
      });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("Find in page: Esc inside the bar closes it; Esc elsewhere (the editor) is left alone", async () => {
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadFindBars();
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      await act(async () => { click(opener(mounted.container)); });
      await act(async () => { keyOn(win, "Escape"); });
      expect(mounted.container.querySelector(".page-find-bar")).not.toBeNull();
      await act(async () => { keyOn(mounted.container.querySelector("input.page-find-input")!, "Escape"); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(opener(mounted.container));
      await mounted.unmount();
    });

    it("Find in page: cold arrival, loading Close, failed Close, and Safari click all return focus to the trigger; touch never returns focus to a text input", async () => {
      // 1) Cold load -> arrives -> Escape returns focus to trigger (even when Safari did not focus the button on click)
      const cold = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => cold.promise);
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      const trigger = opener(mounted.container);
      // Safari: activeElement stays on body when clicking a button
      await act(async () => { click(trigger); });
      await act(async () => {
        cold.resolve(await realFindBars());
        await cold.promise;
      });
      const input = mounted.container.querySelector<HTMLInputElement>("input.page-find-input")!;
      expect(doc.activeElement).toBe(input);
      await act(async () => { keyOn(input, "Escape"); });
      await act(async () => { vi.runAllTimers(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(trigger);
      await mounted.unmount();

      // 2) Cold load -> Close during loading fallback returns focus to trigger
      vi.resetModules();
      const pending = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => pending.promise);
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const LoadingHost = await pageFindHost();
      const loadingMounted = await mount(<LoadingHost />);
      const loadingTrigger = opener(loadingMounted.container);
      loadingTrigger.focus();
      await act(async () => { click(loadingTrigger); });
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      const loadingClose = buttonByLabel(loadingMounted.container.querySelector(".lazy-frame-fallback")!, "Close")!;
      loadingClose.focus();
      await act(async () => { click(loadingClose); });
      await act(async () => { vi.runAllTimers(); });
      expect(loadingMounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(loadingTrigger);
      await loadingMounted.unmount();

      // 3) Failed load -> focuses Close -> Close returns focus to trigger
      vi.resetModules();
      const failing = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => failing.promise);
      const FailingHost = await pageFindHost();
      const failedMounted = await mount(<FailingHost />);
      const failedTrigger = opener(failedMounted.container);
      failedTrigger.focus();
      await act(async () => { click(failedTrigger); });
      await act(async () => {
        failing.reject(new Error("Failed to load chunk"));
        await failing.promise.catch(() => {});
      });
      const errorClose = buttonByText(failedMounted.container.querySelector(".lazy-frame-fallback.is-error")!, "Close")!;
      expect(doc.activeElement).toBe(errorClose);
      await act(async () => { click(errorClose); });
      await act(async () => { vi.runAllTimers(); });
      expect(failedMounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(failedTrigger);
      await failedMounted.unmount();

      // 4) Touch (pointer: coarse): opened while focus was in editor -> closing does NOT return focus to text input (keeps keyboard down)
      vi.doUnmock("@/components/find-bars");
      vi.resetModules();
      coarse = true;
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadFindBars();
      const TouchHost = await pageFindHost();
      const touchMounted = await mount(<TouchHost />);
      const editor = doc.createElement("textarea");
      doc.body.appendChild(editor);
      editor.focus();
      await act(async () => { click(opener(touchMounted.container)); });
      const touchInput = touchMounted.container.querySelector<HTMLInputElement>("input.page-find-input")!;
      expect(doc.activeElement).toBe(touchInput);
      await act(async () => { triggerUserBack(); });
      expect(touchMounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(doc.body);
      await touchMounted.unmount();
    });

    it("Find in page: when the click leaves focus in the editor (Safari), a preloaded bar still takes it into its input", async () => {
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadFindBars();
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      const editor = doc.createElement("textarea");
      doc.body.appendChild(editor);
      editor.focus();
      await act(async () => { click(opener(mounted.container)); });
      expect(doc.activeElement).toBe(mounted.container.querySelector("input.page-find-input"));
      await mounted.unmount();
    });

    it("Find in page: if the user goes back to editing while the bar downloads, its arrival (or failure) does not take focus", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => d.promise);
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      const editor = doc.createElement("textarea");
      doc.body.appendChild(editor);
      opener(mounted.container).focus();
      await act(async () => { click(opener(mounted.container)); });
      editor.focus();
      await act(async () => {
        d.resolve(await realFindBars());
        await d.promise;
      });
      expect(mounted.container.querySelector("input.page-find-input")).not.toBeNull();
      expect(doc.activeElement).toBe(editor);
      await mounted.unmount();

      vi.resetModules();
      const failing = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => failing.promise);
      const FailingHost = await pageFindHost();
      const failed = await mount(<FailingHost />);
      opener(failed.container).focus();
      await act(async () => { click(opener(failed.container)); });
      editor.focus();
      await act(async () => {
        failing.reject(new Error("Failed to load chunk"));
        await failing.promise.catch(() => {});
      });
      expect(failed.container.querySelector(".page-find-bar .lazy-frame-fallback.is-error")).not.toBeNull();
      expect(doc.activeElement).toBe(editor);
      await failed.unmount();
    });

    it("Find in page: a failed download shows the loader's failure state in the bar, focuses Close, and Close closes", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => d.promise);
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      await act(async () => { click(opener(mounted.container)); });
      await act(async () => {
        d.reject(new Error("Failed to load chunk"));
        await d.promise.catch(() => {});
      });
      const failure = mounted.container.querySelector(".page-find-bar .lazy-frame-fallback.is-error")!;
      expect(failure).not.toBeNull();
      expectFailureState(failure, { close: true });
      expect(doc.activeElement).toBe(buttonByText(failure, "Close"));
      expect(doc.body.querySelector("dialog")).toBeNull();
      await act(async () => { click(buttonByText(failure, "Reload page")!); });
      expect(reloadMock).toHaveBeenCalledTimes(1);
      await act(async () => { click(buttonByText(failure, "Close")!); });
      await act(async () => { vi.runAllTimers(); });
      expect(mounted.container.querySelector(".page-find-bar")).toBeNull();
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("Find in chat: preloaded, the bar takes the composer's place on the first commit with focus in its input; Esc closes and focus goes back to the button", async () => {
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadFindBars();
      const Host = await chatFindHost();
      const mounted = await mount(<Host />);
      const button = opener(mounted.container);
      button.focus();
      await act(async () => { click(button); });
      const bar = mounted.container.querySelector('.chat-find-bar[role="search"]')!;
      const input = bar.querySelector<HTMLInputElement>("input.chat-find-input")!;
      expect(input).not.toBeNull();
      expect(bar.querySelector(".chat-find-close")).not.toBeNull();
      expect(doc.activeElement).toBe(input);
      expect(mounted.container.querySelector("form")?.hasAttribute("hidden")).toBe(true);
      expect(pushCount).toBe(1);
      await act(async () => { keyOn(input, "Escape"); });
      await act(async () => { vi.runAllTimers(); });
      expect(mounted.container.querySelector(".chat-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(button);
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("Find in chat: cold, the frame holds the composer's place, Loading… after 150 ms, then the bar with focus in its input; failure shows the failure state", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => d.promise);
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const Host = await chatFindHost();
      const mounted = await mount(<Host />);
      const button = opener(mounted.container);
      button.focus();
      await act(async () => { click(button); });
      const bar = mounted.container.querySelector('.chat-find-bar[role="search"]')!;
      expect(bar).not.toBeNull();
      expect(bar.children.length).toBe(0);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      expect(bar.querySelector(".lazy-frame-fallback.is-loading")?.textContent).toContain("Loading…");
      expect(doc.activeElement).toBe(button);
      await act(async () => {
        d.resolve(await realFindBars());
        await d.promise;
      });
      const input = bar.querySelector<HTMLInputElement>("input.chat-find-input")!;
      expect(doc.activeElement).toBe(input);
      expect(pushCount).toBe(1);
      await mounted.unmount();

      vi.resetModules();
      const failing = deferred<Record<string, unknown>>();
      vi.doMock("@/components/find-bars", () => failing.promise);
      const FailingHost = await chatFindHost();
      const failed = await mount(<FailingHost />);
      await act(async () => { click(opener(failed.container)); });
      await act(async () => {
        failing.reject(new Error("Failed to load chunk"));
        await failing.promise.catch(() => {});
      });
      const failure = failed.container.querySelector(".chat-find-bar .lazy-frame-fallback.is-error")!;
      expectFailureState(failure, { close: true });
      await act(async () => { click(buttonByText(failure, "Close")!); });
      expect(failed.container.querySelector(".chat-find-bar")).toBeNull();
      await failed.unmount();
    });

    it("the Find buttons preload the bar on a mouse hover, focus or press, not on a touch hover", async () => {
      let imported = 0;
      vi.doMock("@/components/find-bars", () => {
        imported += 1;
        return { PageFindBarBody: () => null, ChatFindBarBody: () => null };
      });
      const Host = await pageFindHost();
      const mounted = await mount(<Host />);
      await act(async () => { pointerEnter(opener(mounted.container), "touch"); });
      expect(imported).toBe(0);
      await act(async () => { pointerEnter(opener(mounted.container)); });
      await act(async () => { await Promise.resolve(); });
      expect(imported).toBe(1);
      await mounted.unmount();
    });
  });

  describe("Ask NoteFable on a selected answer", () => {
    // 会話のスクロール領域と、その中の引用できる回答。
    function chatScroll() {
      const scroll = doc.createElement("div");
      scroll.className = "notion-chat-scroll";
      const answer = doc.createElement("div");
      answer.setAttribute("data-quotable", "");
      answer.textContent = "The mitochondria is the powerhouse of the cell.";
      scroll.appendChild(answer);
      doc.body.appendChild(scroll);
      (scroll as unknown as { getBoundingClientRect: () => unknown }).getBoundingClientRect = () => rect(0, 0, 900, 800);
      return { scroll, text: answer.firstChild! };
    }

    function select(text: Node) {
      const box = rect(40, 200, 240, 20);
      const range = { getClientRects: () => [box], getBoundingClientRect: () => box, commonAncestorContainer: text, toString: () => "powerhouse" };
      selection = { isCollapsed: false, rangeCount: 1, anchorNode: text, focusNode: text, toString: () => "powerhouse", getRangeAt: () => range, removeAllRanges: vi.fn() };
      doc.dispatchEvent(makeEvent("selectionchange"));
    }

    function clickInPage() {
      selection = collapsedSelection();
      doc.dispatchEvent(makeEvent("selectionchange"));
    }

    function quoteButton() {
      return doc.body.querySelector(".quote-selection-button");
    }

    async function shell() {
      const { QuoteSelectionButton } = await import("@/components/quote-selection");
      return function Host({ scroll, disabled = false }: { scroll: HTMLElement; disabled?: boolean }) {
        const ref = useRef<HTMLElement | null>(scroll);
        return <QuoteSelectionButton container={ref} disabled={disabled} onQuote={() => {}} />;
      };
    }

    it("preloaded: the button appears on the same frame as before when an answer's text is selected", async () => {
      const lazy = await import("@/lib/lazy-dialogs");
      await lazy.preloadQuoteSelectionButton();
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} />);
      await act(async () => { select(text); });
      expect(quoteButton()).toBeNull();
      // 本体は選択の変化の次のフレームでボタンを出す（今までと同じ）。
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(quoteButton()?.textContent).toContain("Ask NoteFable");
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      await mounted.unmount();
    });

    it("cold: the first selection change (a click) preloads it, so the first real selection already shows the button on the next frame", async () => {
      const d = deferred<Record<string, unknown>>();
      let imported = 0;
      vi.doMock("@/components/quote-selection-button", () => {
        imported += 1;
        return d.promise;
      });
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} />);
      expect(imported).toBe(0);
      await act(async () => { clickInPage(); });
      expect(imported).toBe(1);
      await act(async () => {
        d.resolve(await vi.importActual("@/components/quote-selection-button"));
        await d.promise;
      });
      await act(async () => { await Promise.resolve(); });
      await act(async () => { select(text); });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(quoteButton()).not.toBeNull();
      expect(imported).toBe(1);
      await mounted.unmount();
    });

    it("cold: selecting an answer before the download (even on a data saver) loads it, shows nothing meanwhile, then the button for the current selection", async () => {
      saveData = true;
      const d = deferred<Record<string, unknown>>();
      let imported = 0;
      vi.doMock("@/components/quote-selection-button", () => {
        imported += 1;
        return d.promise;
      });
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} />);
      // 省データでは、ただのクリックでは先読みしない。
      await act(async () => { clickInPage(); });
      expect(imported).toBe(0);
      await act(async () => { select(text); });
      expect(imported).toBe(1);
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(quoteButton()).toBeNull();
      expect(doc.body.querySelector('.lazy-frame-fallback, dialog, [role="status"], [role="alert"]')).toBeNull();
      await act(async () => {
        d.resolve(await vi.importActual("@/components/quote-selection-button"));
        await d.promise;
      });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(quoteButton()).not.toBeNull();
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      expect(selection.isCollapsed).toBe(false);
      await mounted.unmount();
    });

    it("failure: nothing is shown (no indicator, no failure dialog) and the selection is left alone", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/quote-selection-button", () => d.promise);
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} />);
      await act(async () => { select(text); });
      await act(async () => {
        d.reject(new Error("Failed to load chunk"));
        await d.promise.catch(() => {});
      });
      await act(async () => { vi.advanceTimersByTime(1000); });
      await act(async () => { select(text); });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(quoteButton()).toBeNull();
      expect(doc.body.querySelector('.lazy-frame-fallback, dialog, [role="alert"]')).toBeNull();
      expect(selection.removeAllRanges).not.toHaveBeenCalled();
      await mounted.unmount();
    });

    it("the idle preload also switches the listener over to the real button", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/quote-selection-button", () => d.promise);
      const lazy = await import("@/lib/lazy-dialogs");
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} />);
      const preloading = lazy.preloadQuoteSelectionButton();
      await act(async () => {
        d.resolve(await vi.importActual("@/components/quote-selection-button"));
        await preloading;
      });
      await act(async () => { select(text); });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(quoteButton()).not.toBeNull();
      await mounted.unmount();
    });

    it("outside the chat (disabled), a selection only preloads (skipped on a data saver) and shows nothing", async () => {
      saveData = true;
      let imported = 0;
      vi.doMock("@/components/quote-selection-button", () => {
        imported += 1;
        return { QuoteSelectionButton: () => null };
      });
      const { scroll, text } = chatScroll();
      const Host = await shell();
      const mounted = await mount(<Host scroll={scroll} disabled />);
      await act(async () => { select(text); });
      expect(imported).toBe(0);
      expect(quoteButton()).toBeNull();
      await mounted.unmount();
    });
  });

  describe("intent and idle preloads", () => {
    it("the workspace idle order: search, find bars, settings, chat actions, project views, page dialogs, composer dialogs, image viewer, project editor, Ask NoteFable", async () => {
      const order: string[] = [];
      for (const path of ALL_LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path.replace("@/components/", ""));
          return new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => null) });
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      function Harness() {
        lazy.useIdlePreloadLazyDialogs({ workspace: true });
        return null;
      }
      const mounted = await mount(<Harness />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(order).toEqual([
        "ai-creation-dialogs",
        "note-history-dialog",
        "search-dialog",
        "find-bars",
        "settings-dialog",
        "chat-actions",
        "project-views",
        "page-dialogs",
        "composer-page-dialogs",
        "image-viewer",
        "project-editor-dialog",
        "quote-selection-button",
      ]);
      await mounted.unmount();
    });

    it("on a data saver the idle preload fetches none of them", async () => {
      saveData = true;
      const order: string[] = [];
      for (const path of ALL_LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path);
          return {};
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      function Harness() {
        lazy.useIdlePreloadLazyDialogs({ workspace: true });
        return null;
      }
      const mounted = await mount(<Harness />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(order).toEqual([]);
      await mounted.unmount();
    });

    it.each([
      ["FIND_BARS_INTENT_HANDLERS", "@/components/find-bars"],
      ["PROJECT_VIEWS_INTENT_HANDLERS", "@/components/project-views"],
      ["PROJECT_EDITOR_INTENT_HANDLERS", "@/components/project-editor-dialog"],
    ] as const)("%s preload on a mouse hover, focus or press, not on a touch hover", async (name, path) => {
      let imported = 0;
      vi.doMock(path, () => {
        imported += 1;
        return {};
      });
      const lazy = await import("@/lib/lazy-dialogs");
      const handlers = lazy[name];
      handlers.onPointerEnter({ pointerType: "touch" });
      expect(imported).toBe(0);
      handlers.onPointerEnter({ pointerType: "mouse" });
      await vi.waitFor(() => expect(imported).toBe(1));
      handlers.onFocus();
      handlers.onPointerDown();
      await Promise.resolve();
      expect(imported).toBe(1);
    });

    it("hovering a project row in the chat sidebar (and focusing the Projects heading) preloads the project views", async () => {
      let imported = 0;
      vi.doMock("@/components/project-views", () => {
        imported += 1;
        return {};
      });
      const { ChatSidebar } = await import("@/components/chat-sidebar");
      const noop = () => {};
      const props = {
        sessions: [],
        projects: [{ ...project, position: 0 }],
        activeSessionId: null,
        activeProjectId: null,
        onSelect: noop,
        onCreate: noop,
        onSearch: noop,
        onUpdate: async () => true,
        onDelete: async () => true,
        onProject: async () => null,
        onProjectPatch: async () => null,
        onProjectSaved: noop,
        onReorderSession: async () => true,
        onReorderProject: async () => true,
        onOpenProject: noop,
        onOpenProjectsOverview: noop,
        onCreateInProject: noop,
        onChangeIcon: noop,
        onClose: noop,
      } as unknown as Parameters<typeof ChatSidebar>[0];
      const mounted = await mount(<ChatSidebar {...props} />);
      const row = mounted.container.querySelector(".chat-project-toggle")!;
      expect(row).not.toBeNull();
      await act(async () => { pointerEnter(row, "touch"); });
      expect(imported).toBe(0);
      await act(async () => { pointerEnter(row); });
      await vi.waitFor(() => expect(imported).toBe(1));
      await mounted.unmount();
    });
  });
});
