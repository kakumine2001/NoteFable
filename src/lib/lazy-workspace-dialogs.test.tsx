import { useState, type ComponentType, type ReactNode } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types/chat";

// ワークスペースの小窓（設定・ログイン・検索・画像の拡大表示・チャット行の操作・ページの小窓・入力欄からの小窓）の遅延読み込み。
// 中身は軽い偽物に替え、読み込みの前後・失敗・「戻る」・Esc・履歴の件数・先読みの入口だけを確かめる。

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

const account = vi.hoisted(() => ({
  current: { configured: true, user: null, google: true, email: true } as Record<string, unknown> | null,
}));

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ t: (key: string) => key, tag: "en", locale: "en", dir: "ltr", preference: null, target: "en", setPreference: () => {} }),
  forgetLocaleChoice: () => {},
}));
vi.mock("@/lib/account-store", () => ({
  useAccount: () => ({ account: account.current }),
  accountActionGuard: () => () => true,
  settled: async () => {},
  clearSaveError: () => {},
}));
// ChatMessage の重い部品（中身は確かめない）。
vi.mock("next/image", () => ({
  default: ({ alt, src, className }: { alt: string; src: string; className?: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt} src={src} className={className} />
  ),
}));
vi.mock("@/components/models-provider", () => ({ useModels: () => ({ options: [] }) }));
vi.mock("@/components/app-icon", () => ({ AppIcon: () => null }));
vi.mock("@/components/assistant-markdown", () => ({ AssistantMarkdown: ({ content }: { content: string }) => <div>{content}</div>, useAssistantMarkdownStatus: () => "ready" }));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock("@/components/chat-activity", () => ({ ChatActivity: () => null }));
vi.mock("@/components/answer-actions", () => ({ AnswerActions: () => null, ReportAnswerButton: () => null, isSavedMessageId: () => false }));
vi.mock("@/components/turn-actions", () => ({ UserMessageEditor: () => null, UserTurnActions: () => null, VersionNav: () => null }));
vi.mock("@/components/page-proposal", () => ({ PageProposal: () => null }));
vi.mock("@/components/file-attachment", () => ({ SentFileCard: () => null }));

const LAZY_MODULES = [
  "@/components/settings-dialog",
  "@/components/sign-in-dialog",
  "@/components/search-dialog",
  "@/components/image-viewer",
  "@/components/chat-actions",
  "@/components/page-dialogs",
  "@/components/composer-page-dialogs",
  "@/components/ai-creation-dialogs",
  "@/components/note-history-dialog",
  "@/components/page-proposal-card",
  "@/components/proposal-embed-preview",
] as const;

type LazyDialogsModule = typeof import("@/lib/lazy-dialogs");
type AnyComponent = ComponentType<Record<string, unknown>>;

// 1 つの遅延読み込みの境界。exports は同じ断片に入っている書き出しすべて（試す 1 つ以外は空の部品にする）。
type Boundary = {
  name: string;
  module: (typeof LAZY_MODULES)[number];
  pick: string;
  exports: string[];
  lazy: keyof LazyDialogsModule;
  preload: keyof LazyDialogsModule;
  portal: boolean;
  props: Record<string, unknown>;
};

const noop = () => {};
const BOUNDARIES: Boundary[] = [
  { name: "settings", module: "@/components/settings-dialog", pick: "SettingsDialog", exports: ["SettingsDialog"], lazy: "LazySettingsDialog", preload: "preloadSettingsDialog", portal: true, props: { user: null } },
  { name: "sign-in", module: "@/components/sign-in-dialog", pick: "SignInDialog", exports: ["SignInDialog"], lazy: "LazySignInDialog", preload: "preloadSignInDialog", portal: false, props: { initialError: "" } },
  { name: "search", module: "@/components/search-dialog", pick: "SearchDialogBody", exports: ["SearchDialogBody"], lazy: "LazySearchDialog", preload: "preloadSearchDialog", portal: true, props: { view: "chat", projects: [], currentProjectId: null, onOpenChat: noop, onOpenNote: noop } },
  { name: "image viewer", module: "@/components/image-viewer", pick: "ImageViewer", exports: ["ImageViewer"], lazy: "LazyImageViewer", preload: "preloadImageViewer", portal: true, props: { image: { id: "i1", src: "https://img.test/a.png", alt: "a", mimeType: "image/png", downloadName: "a.png" } } },
  { name: "chat row actions", module: "@/components/chat-actions", pick: "ChatActions", exports: ["ChatActions"], lazy: "LazyChatActions", preload: "preloadChatActions", portal: false, props: { action: { kind: "createProject" }, projects: [], onAction: noop, onUpdate: noop, onDelete: noop } },
  ...(["NoteShareDialog", "NoteTrashDialog", "ConfirmDialog", "ImportTargetDialog", "MoveNoteDialog"] as const).map((pick): Boundary => ({
    name: `page dialogs: ${pick}`,
    module: "@/components/page-dialogs",
    pick,
    exports: ["NoteShareDialog", "NoteTrashDialog", "ConfirmDialog", "ImportTargetDialog", "MoveNoteDialog"],
    lazy: `Lazy${pick}` as keyof LazyDialogsModule,
    preload: "preloadPageDialogs",
    portal: false,
    props: {},
  })),
  { name: "composer dialogs: AttachPageDialog", module: "@/components/composer-page-dialogs", pick: "AttachPageDialog", exports: ["AttachPageDialog", "CreatePageDialog"], lazy: "LazyAttachPageDialog", preload: "preloadComposerPageDialogs", portal: true, props: { initial: [], onAttach: noop } },
  { name: "composer dialogs: CreatePageDialog", module: "@/components/composer-page-dialogs", pick: "CreatePageDialog", exports: ["AttachPageDialog", "CreatePageDialog"], lazy: "LazyCreatePageDialog", preload: "preloadComposerPageDialogs", portal: false, props: { sessionId: "s1", model: "m", busy: false } },
];

describe("workspace dialogs load on demand", () => {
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
  let readyState: DocumentReadyState = "complete";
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

  function pressKey(key: string, init: { ctrlKey?: boolean; metaKey?: boolean; repeat?: boolean } = {}) {
    const event = makeEvent("keydown", { cancelable: true });
    Object.defineProperties(event, {
      key: { value: key },
      ctrlKey: { value: init.ctrlKey ?? false },
      metaKey: { value: init.metaKey ?? false },
      altKey: { value: false },
      shiftKey: { value: false },
      repeat: { value: init.repeat ?? false },
      isComposing: { value: false },
      keyCode: { value: key === "Escape" ? 27 : 0 },
    });
    win.dispatchEvent(event);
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
    Object.defineProperty(doc, "readyState", { get: () => readyState, configurable: true });
    // ブラウザと同じく、フォーカスしていた要素が外されたら body に戻る。
    Object.defineProperty(doc, "activeElement", {
      get: () => ((activeEl as unknown as Node).isConnected ? activeEl : doc.body),
      configurable: true,
    });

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
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("navigator", {
      userAgent: "",
      get onLine() { return online; },
      get connection() { return { saveData, effectiveType: "4g" }; },
    });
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
    readyState = "complete";
    reloadMock.mockClear();
    account.current = { configured: true, user: null, google: true, email: true };
  });

  afterEach(() => {
    for (const path of LAZY_MODULES) vi.doUnmock(path);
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

  // 本体の偽物。本物と同じく、開いている間は useBackToClose で履歴の目印を 1 件持つ。
  async function fakeModule(boundary: Boundary) {
    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const mod: Record<string, unknown> = {};
    for (const name of boundary.exports) {
      mod[name] = name === boundary.pick
        ? function FakeBody({ onClose }: { onClose: () => void }) {
          useBackToClose(true, onClose);
          return <dialog open data-body={name}>{name} ready</dialog>;
        }
        : () => null;
    }
    return mod;
  }

  function lazyOf(lazy: LazyDialogsModule, boundary: Boundary) {
    return lazy[boundary.lazy] as unknown as AnyComponent;
  }

  function preloadOf(lazy: LazyDialogsModule, boundary: Boundary) {
    return lazy[boundary.preload] as unknown as () => Promise<unknown>;
  }

  describe.each(BOUNDARIES)("$name", (boundary) => {
    it("renders on the first commit when preloaded, with one history entry", async () => {
      const mod = await fakeModule(boundary);
      vi.doMock(boundary.module, () => mod);
      const lazy = await import("@/lib/lazy-dialogs");
      await preloadOf(lazy, boundary)();
      const Lazy = lazyOf(lazy, boundary);
      const onClose = vi.fn();

      const mounted = await mount(<Lazy {...boundary.props} onClose={onClose} onLazyDismiss={onClose} />);
      expect(mounted.container.querySelector(`[data-body="${boundary.pick}"]`)).not.toBeNull();
      expect(doc.body.querySelector('[role="status"]')).toBeNull();
      expect(pushCount).toBe(1);
      expect(historyIndex).toBe(1);

      await act(async () => { triggerUserBack(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);
      await mounted.unmount();
    });

    it("shows nothing for 150 ms when cold, then the indicator, then the dialog on the same single history entry", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock(boundary.module, () => d.promise);
      const lazy = await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const Lazy = lazyOf(lazy, boundary);
      const onClose = vi.fn();

      const mounted = await mount(<Lazy {...boundary.props} onClose={onClose} onLazyDismiss={onClose} />);
      expect(pushCount).toBe(1);
      expect(historyIndex).toBe(1);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS - 1); });
      expect(doc.body.querySelector("dialog")).toBeNull();

      await act(async () => { vi.advanceTimersByTime(1); });
      const indicator = doc.body.querySelector(".lazy-dialog-loading");
      expect(indicator?.querySelector('[role="status"]')?.textContent).toContain("Loading…");
      // 本体が document.body へ出す小窓は、仮表示も body に出す（それ以外は置いた場所に出す）。
      expect(mounted.container.contains(indicator)).toBe(!boundary.portal);

      const mod = await fakeModule(boundary);
      await act(async () => {
        d.resolve(mod);
        await preloadOf(lazy, boundary)();
      });
      expect(mounted.container.querySelector(`[data-body="${boundary.pick}"]`)).not.toBeNull();
      expect(doc.body.querySelector(".lazy-dialog-loading")).toBeNull();
      expect(pushCount).toBe(1);
      expect(historyIndex).toBe(1);

      // 本体に替わった後も、「戻る」1 回で閉じて履歴は 1 件だけ戻る。
      await act(async () => { triggerUserBack(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);
      await mounted.unmount();
    });

    it("shows the existing failure state (Close, Reload page, no Try again) when the download fails", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock(boundary.module, () => d.promise);
      const lazy = await import("@/lib/lazy-dialogs");
      const Lazy = lazyOf(lazy, boundary);
      const onClose = vi.fn();

      const mounted = await mount(<Lazy {...boundary.props} onClose={onClose} onLazyDismiss={onClose} />);
      await act(async () => {
        d.reject(new Error("Failed to load chunk"));
        await preloadOf(lazy, boundary)();
      });
      const failure = doc.body.querySelector(".lazy-dialog-error");
      expect(failure).not.toBeNull();
      expect(mounted.container.contains(failure)).toBe(!boundary.portal);
      expect(failure!.querySelector("h2")?.textContent).toBe("Something went wrong");
      expect(failure!.querySelector('[role="alert"]')?.textContent).toBe("Check your connection, then reload the page.");
      expect(buttonByText(failure!, "Reload page")).not.toBeNull();
      expect(buttonByText(failure!, "Try again")).toBeNull();

      await act(async () => { click(buttonByText(failure!, "Reload page")!); });
      expect(reloadMock).toHaveBeenCalledTimes(1);
      await act(async () => { click(buttonByText(failure!, "Close")!); });
      expect(onClose).toHaveBeenCalledTimes(1);

      await mounted.rerender(null);
      await act(async () => { vi.runAllTimers(); });
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("cancels on Back or Esc during the download, leaving one history entry less and no late dialog", async () => {
      const d = deferred<Record<string, unknown>>();
      vi.doMock(boundary.module, () => d.promise);
      const lazy = await import("@/lib/lazy-dialogs");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const Lazy = lazyOf(lazy, boundary);

      function Host({ initialOpen = true }: { initialOpen?: boolean }) {
        const [open, setOpen] = useState(initialOpen);
        return (
          <>
            <button type="button" data-opener onClick={() => setOpen(true)}>open</button>
            {open && <Lazy {...boundary.props} onClose={() => setOpen(false)} onLazyDismiss={() => setOpen(false)} />}
          </>
        );
      }

      // 「戻る」: 表示前（150ms 以内）に押しても、1 件だけ戻って閉じる。
      const mounted = await mount(<Host />);
      expect(historyIndex).toBe(1);
      await act(async () => { triggerUserBack(); });
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);
      await act(async () => { vi.runAllTimers(); });
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(0);

      // Esc: 読み込み中の表示が出てから押しても閉じ、目印は 1 回の history.back() で外れる（2 件戻らない）。
      await act(async () => { click(mounted.container.querySelector("[data-opener]")!); });
      expect(historyIndex).toBe(1);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      expect(doc.body.querySelector(".lazy-dialog-loading")).not.toBeNull();
      await act(async () => { pressKey("Escape"); });
      await act(async () => { vi.runAllTimers(); });
      expect(doc.body.querySelector(".lazy-dialog-loading")).toBeNull();
      expect(historyIndex).toBe(0);
      expect(backCount).toBe(1);

      // 取り消した後に届いても、勝手に開かない。
      const mod = await fakeModule(boundary);
      await act(async () => {
        d.resolve(mod);
        await preloadOf(lazy, boundary)();
      });
      expect(doc.body.querySelector(`[data-body="${boundary.pick}"]`)).toBeNull();
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });
  });

  it("loader captureFocus option: a cold open takes focus off the field at once, focuses the dialog itself (not Close) while loading or failed, and gives focus back on close", async () => {
    const { createLazyUi, LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const field = doc.createElement("textarea");
    doc.body.appendChild(field);
    field.focus();

    const d = deferred<{ default: ComponentType<{ onClose: () => void }> }>();
    const Lazy = createLazyUi(() => d.promise, { captureFocus: true });
    const close = vi.fn();
    const mounted = await mount(<Lazy onClose={close} onLazyDismiss={close} />);
    // 何も出ていない 150ms の間も、打った文字は元の入力欄に入らない。
    expect(doc.activeElement).toBe(doc.body);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    const dialog = mounted.container.querySelector("dialog")!;
    expect(dialog.classList.contains("lazy-dialog-loading")).toBe(true);
    // 打ち続けた Space・Enter で閉じないよう、「閉じる」ではなく小窓そのものにフォーカスを置く。
    expect(doc.activeElement).toBe(dialog);
    await act(async () => {
      d.resolve({ default: () => <div data-ready="1">Ready</div> });
      await Promise.resolve();
    });
    expect(mounted.container.querySelector("[data-ready]")).not.toBeNull();
    await mounted.rerender(null);
    expect(doc.activeElement).toBe(field);
    await mounted.unmount();

    // 失敗の表示でも小窓そのものにフォーカスを置く（Tab で「閉じる」「ページを再読み込み」へ進める）。
    field.focus();
    const Failing = createLazyUi(() => Promise.reject(new Error("ChunkLoadError")), { captureFocus: true });
    const failed = await mount(<Failing onLazyDismiss={close} />);
    await act(async () => { await Promise.resolve(); });
    const errorDialog = failed.container.querySelector("dialog.lazy-dialog-error")!;
    expect(doc.activeElement).toBe(errorDialog);
    await failed.rerender(null);
    expect(doc.activeElement).toBe(field);
    await failed.unmount();
  });

  it("loader captureFocus option: a download faster than 150 ms still gives focus back on close; a preloaded open leaves focus alone", async () => {
    const { createLazyUi } = await import("@/lib/lazy-ui");
    const field = doc.createElement("input");
    doc.body.appendChild(field);
    field.focus();

    const d = deferred<{ default: ComponentType }>();
    const Lazy = createLazyUi(() => d.promise, { captureFocus: true });
    const mounted = await mount(<Lazy onLazyDismiss={() => {}} />);
    expect(doc.activeElement).toBe(doc.body);
    await act(async () => {
      d.resolve({ default: () => <div data-ready="1">Ready</div> });
      await Promise.resolve();
    });
    expect(mounted.container.querySelector("dialog")).toBeNull();
    expect(mounted.container.querySelector("[data-ready]")).not.toBeNull();
    await mounted.rerender(null);
    expect(doc.activeElement).toBe(field);
    await mounted.unmount();

    // 読み込み済みなら本体がそのまま描かれ、フォーカスの扱いは本体に任せる（外さない）。
    const again = await mount(<Lazy onLazyDismiss={() => {}} />);
    expect(again.container.querySelector("[data-ready]")).not.toBeNull();
    expect(doc.activeElement).toBe(field);
    await again.unmount();
  });

  it("hands cold typing to the real search field and returns focus to the original composer", async () => {
    const d = deferred<Record<string, unknown>>();
    vi.doMock("@/components/search-dialog", () => d.promise);
    const { SearchDialog, useSearchShortcut } = await import("@/components/search-launcher");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    function Workspace() {
      const [open, setOpen] = useState(false);
      useSearchShortcut(() => setOpen(true));
      return <><textarea /><SearchDialog open={open} onClose={() => setOpen(false)} view="chat"
        onOpenChat={noop} onOpenNote={noop} /></>;
    }
    const mounted = await mount(<Workspace />);
    const field = mounted.container.querySelector("textarea")!;
    field.focus();
    await act(async () => { pressKey("k", { ctrlKey: true }); });
    await act(async () => { pressKey("a"); vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    await act(async () => {
      expect(pressKey("k", { metaKey: true }).defaultPrevented).toBe(true);
      pressKey(" "); pressKey("B"); pressKey("Backspace"); pressKey("c");
    });
    const real = await vi.importActual<Record<string, unknown>>("@/components/search-dialog");
    await act(async () => { d.resolve(real); await d.promise; });
    const search = doc.body.querySelector<HTMLInputElement>(".search-panel input");
    expect(search?.value).toBe("a c");
    expect(doc.activeElement).toBe(search);
    expect(field.value).toBe("");
    expect(pushCount).toBe(1);
    await act(async () => { triggerUserBack(); });
    expect(doc.body.querySelector(".search-panel")).toBeNull();
    expect(doc.activeElement).toBe(field);
    await mounted.unmount();
  });

  it("keeps keyboard focus and owns Ctrl+K when a slow search download fails", async () => {
    const d = deferred<Record<string, unknown>>();
    vi.doMock("@/components/search-dialog", () => d.promise);
    const { SearchDialog, useSearchShortcut } = await import("@/components/search-launcher");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    function Workspace() {
      useSearchShortcut(noop);
      return <SearchDialog open onClose={noop} view="chat" onOpenChat={noop} onOpenNote={noop} />;
    }
    const mounted = await mount(<Workspace />);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    doc.body.querySelector<HTMLButtonElement>(".lazy-dialog-loading button")!.focus();
    await act(async () => { d.reject(new Error("offline")); await d.promise.catch(noop); });
    expect(doc.activeElement).toBe(doc.body.querySelector(".lazy-dialog-error"));
    expect(pressKey("k", { ctrlKey: true }).defaultPrevented).toBe(true);
    await mounted.unmount();
  });

  it("search: Ctrl/Cmd+K opens search both preloaded and cold, and pressing Ctrl or Cmd starts the download", async () => {
    const d = deferred<Record<string, unknown>>();
    let imported = 0;
    vi.doMock("@/components/search-dialog", () => {
      imported += 1;
      return d.promise;
    });
    const { SearchDialog, useSearchShortcut } = await import("@/components/search-launcher");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { useBackToClose } = await import("@/lib/use-back-to-close");

    function Workspace() {
      const [open, setOpen] = useState(false);
      useSearchShortcut(() => setOpen(true));
      return (
        <SearchDialog open={open} onClose={() => setOpen(false)} view="chat" projects={[]} currentProjectId={null}
          onOpenChat={noop} onOpenNote={noop} />
      );
    }
    const mounted = await mount(<Workspace />);
    expect(imported).toBe(0);
    // チャットの入力欄で Ctrl+K を押す（普通の入力欄では開く）。
    const chatBox = doc.createElement("textarea");
    mounted.container.appendChild(chatBox);
    chatBox.focus();

    // 未読み込み: Ctrl+K で開き、150ms 後に読み込み中、届いたら本体。
    let event = await act(async () => pressKey("k", { ctrlKey: true }));
    expect((event as unknown as Event).defaultPrevented).toBe(true);
    expect(pushCount).toBe(1);
    expect(imported).toBe(1);
    // 続けて打った文字が下書きに入らないよう、すぐ入力欄からフォーカスを外す。
    expect(doc.activeElement).toBe(doc.body);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    const loading = doc.body.querySelector(".lazy-dialog-loading");
    expect(loading).not.toBeNull();
    // 打ち続けた Space・Enter で読み込み中の表示が閉じないよう、「閉じる」ではなく小窓そのものにフォーカスを置く。
    expect(doc.activeElement).toBe(loading);
    function FakeSearchBody({ onClose }: { onClose: () => void }) {
      useBackToClose(true, onClose);
      return <div role="dialog" data-body="search">search ready</div>;
    }
    await act(async () => {
      d.resolve({ SearchDialogBody: FakeSearchBody });
      await d.promise;
      await Promise.resolve();
    });
    expect(doc.body.querySelector('[data-body="search"]')).not.toBeNull();
    expect(doc.body.querySelector(".lazy-dialog-loading")).toBeNull();
    expect(pushCount).toBe(1);
    await act(async () => { triggerUserBack(); });
    expect(doc.body.querySelector('[data-body="search"]')).toBeNull();
    expect(historyIndex).toBe(0);
    // 閉じたら元の入力欄へ戻る。
    expect(doc.activeElement).toBe(chatBox);

    // 読み込み済み: Cmd+K で開いたその場で本体が出る。
    event = await act(async () => pressKey("k", { metaKey: true }));
    expect((event as unknown as Event).defaultPrevented).toBe(true);
    expect(doc.body.querySelector('[data-body="search"]')).not.toBeNull();
    expect(doc.body.querySelector('[role="status"]')).toBeNull();
    await mounted.unmount();
  });

  it("search: pressing Ctrl or Cmd alone preloads the search panel before K", async () => {
    let imported = 0;
    vi.doMock("@/components/search-dialog", () => {
      imported += 1;
      return { SearchDialogBody: () => <div data-body="search">search ready</div> };
    });
    const { SearchDialog, useSearchShortcut } = await import("@/components/search-launcher");
    const lazy = await import("@/lib/lazy-dialogs");

    function Workspace() {
      const [open, setOpen] = useState(false);
      useSearchShortcut(() => setOpen(true));
      return <SearchDialog open={open} onClose={() => setOpen(false)} view="pages" projects={[]} currentProjectId={null} onOpenChat={noop} onOpenNote={noop} />;
    }
    const mounted = await mount(<Workspace />);
    // 押しっぱなしの繰り返しでは始めない。
    await act(async () => { pressKey("Control", { repeat: true }); });
    expect(imported).toBe(0);
    await act(async () => { pressKey("Meta"); });
    expect(imported).toBe(1);
    await act(async () => { await lazy.preloadSearchDialog(); });
    await act(async () => { pressKey("k", { metaKey: true }); });
    expect(doc.body.querySelector('[data-body="search"]')).not.toBeNull();
    expect(doc.body.querySelector('[role="status"]')).toBeNull();
    await mounted.unmount();
  });

  it("image viewer: opens from a chat answer image when not yet downloaded (indicator, then that image)", async () => {
    const d = deferred<Record<string, unknown>>();
    let imported = 0;
    vi.doMock("@/components/image-viewer", () => {
      imported += 1;
      return d.promise;
    });
    const { useBackToClose } = await import("@/lib/use-back-to-close");
    const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
    const { ChatMessage } = await import("@/components/chat-message");

    const answer = {
      id: "a1",
      role: "ASSISTANT",
      content: "",
      createdAt: new Date(0).toISOString(),
      generatedImages: [{ id: "img1", dataUrl: "https://img.test/generated.png", mimeType: "image/png" }],
    } as unknown as Message;

    function FakeViewer({ image, onClose }: { image: { src: string; alt: string }; onClose: () => void }) {
      useBackToClose(true, onClose);
      return <div role="dialog" data-body="viewer" data-src={image.src} aria-label={image.alt} />;
    }

    // 未読み込み: 画像を押すと 150ms 後に読み込み中、届いたらその画像の拡大表示。
    const mounted = await mount(<ChatMessage message={answer} isStreaming={false} thinkingSeconds={0} />);
    const trigger = mounted.container.querySelector(".generated-image-trigger")!;
    expect(trigger).not.toBeNull();
    expect(imported).toBe(0);
    await act(async () => { click(trigger); });
    expect(pushCount).toBe(1);
    await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
    expect(doc.body.querySelector(".lazy-dialog-loading")).not.toBeNull();
    await act(async () => {
      d.resolve({ ImageViewer: FakeViewer });
      await d.promise;
      await Promise.resolve();
    });
    expect(doc.body.querySelector('[data-body="viewer"]')?.getAttribute("data-src")).toBe("https://img.test/generated.png");
    await act(async () => { triggerUserBack(); });
    expect(doc.body.querySelector('[data-body="viewer"]')).toBeNull();
    expect(historyIndex).toBe(0);
    await mounted.unmount();
  });

  it("image viewer: an answer image on screen preloads the viewer once when idle, and hover preloads it too", async () => {
    let imported = 0;
    vi.doMock("@/components/image-viewer", () => {
      imported += 1;
      return { ImageViewer: () => <div role="dialog" data-body="viewer">viewer</div> };
    });
    const { ChatMessage } = await import("@/components/chat-message");
    const answer = (id: string) => ({
      id,
      role: "ASSISTANT",
      content: "",
      createdAt: new Date(0).toISOString(),
      generatedImages: [{ id: `${id}-img`, dataUrl: "https://img.test/generated.png", mimeType: "image/png" }],
    }) as unknown as Message;

    const mounted = await mount(
      <>
        <ChatMessage message={answer("a1")} isStreaming={false} thinkingSeconds={0} />
        <ChatMessage message={answer("a2")} isStreaming={false} thinkingSeconds={0} />
      </>,
    );
    expect(imported).toBe(0);
    // 起動直後の先読みと競らないよう、ほかの遅延ダイアログと同じだけ（3.5 秒）待ってから。
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(imported).toBe(0);
    await act(async () => { vi.advanceTimersByTime(7000); });
    expect(imported).toBe(1);
    const { preloadImageViewer } = await import("@/lib/lazy-dialogs");
    await act(async () => { await preloadImageViewer(); });
    await act(async () => { click(mounted.container.querySelector(".generated-image-trigger")!); });
    expect(doc.body.querySelector('[data-body="viewer"]')).not.toBeNull();
    expect(doc.body.querySelector('[role="status"]')).toBeNull();
    await mounted.unmount();
  });

  it("image viewer: no idle preload on a data saver; hover with a mouse (not touch) preloads it", async () => {
    let imported = 0;
    vi.doMock("@/components/image-viewer", () => {
      imported += 1;
      return { ImageViewer: () => <div role="dialog" data-body="viewer">viewer</div> };
    });
    const answer = {
      id: "a3",
      role: "ASSISTANT",
      content: "",
      createdAt: new Date(0).toISOString(),
      generatedImages: [{ id: "a3-img", dataUrl: "https://img.test/generated.png", mimeType: "image/png" }],
    } as unknown as Message;
    saveData = true;
    const { ChatMessage } = await import("@/components/chat-message");
    const second = await mount(<ChatMessage message={answer} isStreaming={false} thinkingSeconds={0} />);
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(imported).toBe(0);
    saveData = false;
    await act(async () => { pointerEnter(second.container.querySelector(".generated-image-trigger")!, "touch"); });
    expect(imported).toBe(0);
    await act(async () => { pointerEnter(second.container.querySelector(".generated-image-trigger")!); });
    expect(imported).toBe(1);
    await second.unmount();
  });

  describe("sign-in from every entry point keeps the draft hand-off", () => {
    async function signInFlow(render: (onBeforeSignIn: () => void) => ReactNode) {
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/sign-in-dialog", () => d.promise);
      const { useBackToClose } = await import("@/lib/use-back-to-close");
      const { LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui");
      const onBeforeSignIn = vi.fn();
      const element = render(onBeforeSignIn);
      const mounted = await mount(element);

      const open = buttonByText(mounted.container, "Sign in");
      expect(open).not.toBeNull();
      await act(async () => { click(open!); });
      expect(pushCount).toBe(1);
      await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
      expect(doc.body.querySelector(".lazy-dialog-loading")).not.toBeNull();

      // 本体は本物と同じく、ページを離れる前に onBeforeSignIn（送れなかった本文を預ける）を呼んでから Google へ進む。
      const signIn = vi.fn();
      function FakeSignInDialog({ onClose, onBeforeSignIn: before, initialError }: { onClose: () => void; onBeforeSignIn?: () => void; initialError: string }) {
        useBackToClose(true, onClose);
        return (
          <dialog open data-body="sign-in" data-error={initialError}>
            <button type="button" onClick={() => { before?.(); signIn("google"); }}>Continue with Google</button>
          </dialog>
        );
      }
      await act(async () => {
        d.resolve({ SignInDialog: FakeSignInDialog });
        await d.promise;
        await Promise.resolve();
      });
      const body = doc.body.querySelector('[data-body="sign-in"]');
      expect(mounted.container.contains(body)).toBe(false);
      expect(body).not.toBeNull();
      expect(body!.getAttribute("data-error")).toBe("");
      expect(pushCount).toBe(1);
      await act(async () => { click(buttonByText(body!, "Continue with Google")!); });
      expect(onBeforeSignIn).toHaveBeenCalledTimes(1);
      expect(signIn).toHaveBeenCalledWith("google");
      expect(onBeforeSignIn.mock.invocationCallOrder[0]).toBeLessThan(signIn.mock.invocationCallOrder[0]);
      await mounted.unmount();
    }

    it("guest limit prompt", async () => {
      const { GuestLimitPrompt } = await import("@/components/guest-limit-prompt");
      await signInFlow((onBeforeSignIn) => <GuestLimitPrompt kind="chat" onClose={noop} onBeforeSignIn={onBeforeSignIn} />);
    });

    it("storage limit prompt", async () => {
      const { StorageLimitPrompt } = await import("@/components/guest-limit-prompt");
      await signInFlow((onBeforeSignIn) => (
        <StorageLimitPrompt limit={{ tier: "guest", used: 10, limit: 10 }} actions onClose={noop} onBeforeSignIn={onBeforeSignIn} />
      ));
    });

    it("sidebar account button (no draft to keep)", async () => {
      const { AccountButton } = await import("@/components/account-button");
      const d = deferred<Record<string, unknown>>();
      vi.doMock("@/components/sign-in-dialog", () => d.promise);
      const mounted = await mount(<AccountButton />);
      const open = buttonByText(mounted.container, "Sign in");
      expect(open).not.toBeNull();
      await act(async () => { click(open!); });
      const { useBackToClose } = await import("@/lib/use-back-to-close");
      function FakeSignInDialog({ onClose, onBeforeSignIn }: { onClose: () => void; onBeforeSignIn?: () => void }) {
        useBackToClose(true, onClose);
        return <dialog open data-body="sign-in" data-has-before={String(Boolean(onBeforeSignIn))}>Sign in body</dialog>;
      }
      await act(async () => {
        d.resolve({ SignInDialog: FakeSignInDialog });
        await d.promise;
        await Promise.resolve();
      });
      expect(doc.body.querySelector('[data-body="sign-in"]')?.getAttribute("data-has-before")).toBe("false");
      expect(pushCount).toBe(1);
      await act(async () => { triggerUserBack(); });
      expect(doc.body.querySelector('[data-body="sign-in"]')).toBeNull();
      expect(historyIndex).toBe(0);
      await mounted.unmount();
    });

    it("the workspace idle preload skips sign-in while no Sign in button is on screen", async () => {
      const order: string[] = [];
      for (const path of LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path.replace("@/components/", ""));
          return new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => null) });
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      const { SignInButton } = await import("@/components/sign-in-button");

      function Harness({ showButton }: { showButton: boolean }) {
        lazy.useIdlePreloadLazyDialogs({ workspace: true });
        return showButton ? <SignInButton /> : null;
      }
      const mounted = await mount(<Harness showButton={false} />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      // 提案カード → AI 生成系 → バージョン履歴 → 検索 → 設定 → （ログインのボタンが無いので飛ばす）→ チャット行 → ページの小窓 → 入力欄の小窓 → 画像の拡大表示。
      expect(order).toEqual([
        "page-proposal-card",
        "ai-creation-dialogs",
        "note-history-dialog",
        "search-dialog",
        "settings-dialog",
        "chat-actions",
        "page-dialogs",
        "composer-page-dialogs",
        "image-viewer",
      ]);
      await mounted.unmount();
    });

    it("the workspace idle preload fetches sign-in right after settings while a Sign in button is on screen", async () => {
      const order: string[] = [];
      for (const path of LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path.replace("@/components/", ""));
          return new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => null) });
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      const { SignInButton } = await import("@/components/sign-in-button");
      function Harness() {
        lazy.useIdlePreloadLazyDialogs({ workspace: true });
        return <SignInButton />;
      }
      const withButton = await mount(<Harness />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(order).toContain("sign-in-dialog");
      expect(order.indexOf("sign-in-dialog")).toBe(order.indexOf("settings-dialog") + 1);
      await withButton.unmount();
    });

    it("hover with a mouse or focus on Sign in preloads the dialog", async () => {
      const order: string[] = [];
      vi.doMock("@/components/sign-in-dialog", () => {
        order.push("sign-in-dialog");
        return { SignInDialog: () => null };
      });
      const { SignInButton } = await import("@/components/sign-in-button");
      const hover = await mount(<SignInButton />);
      const button = buttonByText(hover.container, "Sign in")!;
      await act(async () => { pointerEnter(button, "touch"); });
      expect(order).toEqual([]);
      await act(async () => { pointerEnter(button); });
      expect(order).toEqual(["sign-in-dialog"]);
      await hover.unmount();
    });

    it("/note-embed's idle preload (workspace: false) only fetches the AI and history dialogs", async () => {
      const order: string[] = [];
      for (const path of LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path.replace("@/components/", ""));
          return new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => null) });
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      function Harness() {
        lazy.useIdlePreloadLazyDialogs();
        return null;
      }
      const mounted = await mount(<Harness />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(order).toEqual(["ai-creation-dialogs", "note-history-dialog"]);
      await mounted.unmount();
    });

    it("/note-embed's idle preload fetches the proposal preview after the AI and history dialogs, never the proposal card", async () => {
      const order: string[] = [];
      for (const path of LAZY_MODULES) {
        vi.doMock(path, () => {
          order.push(path.replace("@/components/", ""));
          return new Proxy({}, { get: (_target, key) => (key === "then" ? undefined : () => null) });
        });
      }
      const lazy = await import("@/lib/lazy-dialogs");
      const { preloadProposalEmbedPreview } = await import("@/components/proposal-embed-preview-loader");
      const extra = [() => { void preloadProposalEmbedPreview(); }];
      function Harness() {
        lazy.useIdlePreloadLazyDialogs({ extra });
        return null;
      }
      const mounted = await mount(<Harness />);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(order).toEqual(["ai-creation-dialogs", "note-history-dialog", "proposal-embed-preview"]);
      await mounted.unmount();
    });
  });

  it("settings: hover preloads, the account row opens it, and Sign out runs the signOut handed over from the settings chunk", async () => {
    const d = deferred<Record<string, unknown>>();
    let imported = 0;
    vi.doMock("@/components/settings-dialog", () => {
      imported += 1;
      return d.promise;
    });
    vi.stubGlobal("localStorage", new MemoryStorage());
    account.current = { configured: true, user: { name: "Ada", email: "ada@example.test", locale: null, image: null }, google: true, email: true };
    const { AccountButton } = await import("@/components/account-button");
    const { useBackToClose } = await import("@/lib/use-back-to-close");

    const mounted = await mount(<AccountButton />);
    const row = mounted.container.querySelector(".profile-row")!;
    expect(imported).toBe(0);
    await act(async () => { pointerEnter(row); });
    expect(imported).toBe(1);

    const signOut = vi.fn(async () => undefined);
    let failure: string | null = null;
    function FakeSettings({ onClose, onSignOut }: { onClose: () => void; onSignOut?: (signOutOfAuth: () => Promise<unknown>) => Promise<string> }) {
      useBackToClose(true, onClose);
      return (
        <dialog open data-body="settings">
          <button type="button" onClick={() => { void onSignOut?.(signOut).then((text) => { failure = text; }); }}>Sign out</button>
        </dialog>
      );
    }
    await act(async () => {
      d.resolve({ SettingsDialog: FakeSettings });
      await d.promise;
      await Promise.resolve();
    });
    await act(async () => { click(row); });
    const body = doc.body.querySelector('[data-body="settings"]');
    expect(body).not.toBeNull();
    expect(doc.body.querySelector('[role="status"]')).toBeNull();
    expect(pushCount).toBe(1);

    await act(async () => {
      click(buttonByText(body!, "Sign out")!);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(failure).toBe("");
    await mounted.unmount();
    vi.stubGlobal("localStorage", undefined);
  });
});
