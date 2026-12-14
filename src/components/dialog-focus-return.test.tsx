import { type ComponentType, type ReactNode, StrictMode, useEffect, useRef, useState } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";

// モーダルの <dialog> を閉じたとき、フォーカスが開いた要素へ戻ることを確かめる（useBackToClose の共通の戻し）。
// 閉じ方（Esc・閉じる / キャンセル・背景・「戻る」・操作のあと）、遅延読み込み、指で使う端末の例外、
// 本物のダイアログ（サイトのログイン・ゴミ箱・共有・白板のリンク・画像生成）と、ダイアログを開くメニュー 3 つを試す。
// 最後に、ワークスペースの欄・ペイン・画面の入れ替わり（ページ内検索・分割表示・プロジェクトの説明と削除）でフォーカスが body に落ちないことを試す。

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string, values?: Record<string, unknown>) => (values ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? "")) : key),
  useI18n: () => ({
    locale: "en",
    tag: "en",
    dir: "ltr",
    t: (key: string, values?: Record<string, unknown>) => (values ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? "")) : key),
  }),
}));
vi.mock("next-auth/react", () => ({ signIn: vi.fn(async () => undefined), signOut: vi.fn(async () => undefined) }));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: () => null }));
// ダイアログを開いたときの AI ダイアログの先読みは、ここでは本物のチャンクを読まない。
vi.mock("@/lib/lazy-dialogs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/lazy-dialogs")>(),
  AI_CREATION_INTENT_HANDLERS: {},
  preloadAiCreationDialogs: vi.fn(async () => null),
}));

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

type DialogProps = { onClose: () => void };
type Method = "Escape" | "Close" | "Back" | "Backdrop";

describe("focus returns to the opener when a modal dialog closes", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let useBackToClose: typeof import("@/lib/use-back-to-close").useBackToClose;
  let createLazyUi: typeof import("@/lib/lazy-ui").createLazyUi;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let stack: Array<{ state: unknown }>;
  let historyIndex: number;
  // 指で使う端末か・スマホ幅か（matchMedia）。
  let coarse = false;
  let phoneWidth = false;
  const unmounts: Array<() => Promise<void>> = [];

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
    Object.defineProperties(event, { key: { value: "Escape" }, isComposing: { value: false }, keyCode: { value: 27 } });
    win.dispatchEvent(event);
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;

    const history = {
      get state() { return stack[historyIndex]?.state ?? null; },
      get length() { return stack.length; },
      pushState(state: unknown) {
        stack.splice(historyIndex + 1);
        stack.push({ state });
        historyIndex = stack.length - 1;
      },
      replaceState(state: unknown) { stack[historyIndex] = { state }; },
      back() {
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
    Object.defineProperty(win, "matchMedia", {
      value: (query: string) => ({
        matches: (coarse && query === "(pointer: coarse)") || (phoneWidth && query === PHONE_MEDIA_QUERY),
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
      configurable: true,
    });
    Object.defineProperty(win, "location", {
      value: { href: "https://app.notefable.test/en/app", origin: "https://app.notefable.test", pathname: "/en/app", search: "", reload: vi.fn() },
      configurable: true,
    });
    Object.defineProperty(win, "innerWidth", { value: 1280, configurable: true });
    Object.defineProperty(win, "innerHeight", { value: 800, configurable: true });

    // ブラウザー（Chrome）のフォーカスの動きを再現する：
    // ・フォーカス中の要素が DOM から外れると、フォーカスは body に落ちる。
    // ・showModal() は開いた時点のフォーカス先を覚えてダイアログへ移し、close() はつながっている間だけそこへ戻す（閉じずに外すと戻さない）。
    // ・モーダルが開いている間、その外の要素はフォーカスできない（inert）。閉じた <dialog> の中もフォーカスできない。
    Object.defineProperty(doc, "activeElement", {
      get: () => (activeEl.isConnected ? activeEl : doc.body),
      configurable: true,
    });
    type DialogLike = HTMLElement & { open?: boolean; previouslyFocused?: HTMLElement | null };
    const modalStack: DialogLike[] = [];
    const proto = dom.window.HTMLElement.prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      focus?: (options?: FocusOptions) => void;
      blur?: () => void;
    };
    proto.focus = function focus() {
      const element = this as unknown as HTMLElement;
      if (!element.isConnected) return;
      if (element.closest("dialog:not([open])")) return;
      const top = [...modalStack].reverse().find((dialog) => dialog.isConnected && dialog.open);
      if (top && !top.contains(element)) return;
      activeEl = element;
    };
    proto.blur = function blur() {
      if (activeEl === (this as unknown as HTMLElement)) activeEl = doc.body as unknown as HTMLElement;
    };
    proto.showModal = function showModal() {
      const dialog = this as unknown as DialogLike;
      dialog.previouslyFocused = doc.activeElement as HTMLElement | null;
      dialog.setAttribute("open", "");
      Object.defineProperty(dialog, "open", { value: true, configurable: true, writable: true });
      modalStack.push(dialog);
      activeEl = dialog;
    };
    proto.close = function close() {
      const dialog = this as unknown as DialogLike;
      if (!dialog.open) return;
      dialog.removeAttribute("open");
      Object.defineProperty(dialog, "open", { value: false, configurable: true, writable: true });
      const index = modalStack.indexOf(dialog);
      if (index >= 0) modalStack.splice(index, 1);
      const previous = dialog.previouslyFocused;
      dialog.previouslyFocused = null;
      if (dialog.isConnected && previous?.isConnected) activeEl = previous;
    };
    (dom.window.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ x: 100, y: 100, left: 100, top: 100, right: 400, bottom: 400, width: 300, height: 300, toJSON: () => ({}) }) as DOMRect;

    class FakeResizeObserver { observe() {} unobserve() {} disconnect() {} }
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return storage.size; },
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => storage.clear(),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {},
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("HTMLInputElement", dom.window.HTMLInputElement);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("DOMRect", class { constructor(public x = 0, public y = 0, public width = 0, public height = 0) {} });
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const computedStyle = () => ({ getPropertyValue: () => "", lineHeight: "20px", paddingTop: "0px", paddingBottom: "0px" });
    Object.defineProperty(win, "getComputedStyle", { value: computedStyle, configurable: true });
    vi.stubGlobal("getComputedStyle", computedStyle);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    vi.stubGlobal("navigator", { userAgent: "", onLine: true, connection: { saveData: false }, clipboard: { writeText: async () => {} } });
    // サーバーへの問い合わせは返さずに待たせる（フォーカスの戻りだけを見る）。
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
    ({ useBackToClose } = await import("@/lib/use-back-to-close"));
    ({ createLazyUi } = await import("@/lib/lazy-ui"));
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    stack = [{ state: null }];
    historyIndex = 0;
    coarse = false;
    phoneWidth = false;
  });

  afterEach(async () => {
    for (const unmount of unmounts.splice(0)) await unmount();
    await flush();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // 時計を刻み続けるもの（ゴミ箱の「何日前」など）があるので、すべてではなく、いま待っているタイマーだけを進める。
  async function flush() {
    for (let round = 0; round < 3; round += 1) {
      await act(async () => {
        vi.runOnlyPendingTimers();
        await Promise.resolve();
      });
    }
  }

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(node); });
    let mounted = true;
    const unmount = async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => { root.unmount(); });
      container.remove();
    };
    unmounts.push(unmount);
    return { unmount, root };
  }

  async function click(element: Element | null | undefined) {
    expect(element).toBeTruthy();
    // 指・マウスで押したボタンにはフォーカスが移る（Chrome・Android と同じ）。
    (element as HTMLElement).focus();
    await act(async () => { (element as HTMLElement).click(); });
  }

  function byLabel(label: string) {
    return doc.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  }

  function byText(text: string, root: ParentNode = doc) {
    return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === text) ?? null;
  }

  function openDialogs() {
    return Array.from(doc.querySelectorAll<HTMLDialogElement>("dialog")).filter((dialog) => dialog.hasAttribute("open"));
  }

  function topDialog() {
    const open = openDialogs();
    return open[open.length - 1] ?? null;
  }

  function closeButtonIn(dialog: Element | null) {
    return Array.from(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.getAttribute("aria-label") === "Close" || ["Close", "Cancel"].includes(button.textContent?.trim() ?? "")) ?? null;
  }

  async function backdropClick(dialog: Element | null) {
    expect(dialog).toBeTruthy();
    const event = makeEvent("click", { bubbles: true });
    Object.defineProperties(event, { clientX: { value: 5 }, clientY: { value: 5 } });
    await act(async () => { dialog!.dispatchEvent(event); });
  }

  async function closeBy(method: Method) {
    if (method === "Escape") await act(async () => { triggerEscape(); });
    else if (method === "Back") await act(async () => { triggerUserBack(); });
    else if (method === "Backdrop") await backdropClick(topDialog());
    else await click(closeButtonIn(topDialog()));
    await flush();
  }

  // 本物と同じ作り（useBackToClose + useEffect で showModal()）。close() はしない（useDialogFocusReturn も使わない）。
  function PlainDialog({ onClose, onAction }: DialogProps & { onAction?: () => void }) {
    const ref = useRef<HTMLDialogElement>(null);
    useBackToClose(true, onClose);
    useEffect(() => { ref.current?.showModal(); }, []);
    return (
      <dialog
        ref={ref}
        onCancel={(event) => { event.preventDefault(); onClose(); }}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
        }}
      >
        <button type="button" onClick={onClose}>Close</button>
        {onAction && <button type="button" onClick={onAction}>Save</button>}
      </dialog>
    );
  }

  // showModal() を useBackToClose より前の useEffect で呼ぶもの（画像生成・白板の通報・白板のフレーム選びと同じ順）。
  function ShowFirstDialog({ onClose }: DialogProps) {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => { if (ref.current && !ref.current.open) ref.current.showModal(); }, []);
    useBackToClose(true, onClose);
    return <dialog ref={ref}><button type="button" onClick={onClose}>Close</button></dialog>;
  }

  // 開くボタンと、開いたダイアログ。
  function Host({ Dialog, label = "Open" }: { Dialog: ComponentType<DialogProps>; label?: string }) {
    const [open, setOpen] = useState(false);
    return (
      <div>
        <button type="button" onClick={() => setOpen(true)}>{label}</button>
        {open && <Dialog onClose={() => setOpen(false)} />}
      </div>
    );
  }

  async function openFrom(label: string) {
    const opener = byText(label);
    await click(opener);
    await flush();
    expect(topDialog()).not.toBeNull();
    expect(doc.activeElement).not.toBe(opener);
    return opener!;
  }

  describe("shared behavior (useBackToClose)", () => {
    for (const method of ["Escape", "Close", "Back", "Backdrop"] as Method[]) {
      it(`a dialog that closes by unmounting returns focus to its opener › ${method}`, async () => {
        await mount(<Host Dialog={PlainDialog} />);
        const opener = await openFrom("Open");
        expect(historyIndex).toBe(1);
        await closeBy(method);
        expect(openDialogs()).toEqual([]);
        expect(historyIndex).toBe(0);
        expect(doc.activeElement).toBe(opener);
      });
    }

    it("also under React StrictMode (development re-runs effects after showModal())", async () => {
      await mount(<StrictMode><Host Dialog={PlainDialog} /></StrictMode>);
      const opener = await openFrom("Open");
      await closeBy("Escape");
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(opener);
    });

    it("returns focus after the dialog closes itself once its action finishes (async)", async () => {
      const work = deferred<void>();
      function SavingDialog({ onClose }: DialogProps) {
        return <PlainDialog onClose={onClose} onAction={() => { void work.promise.then(onClose); }} />;
      }
      await mount(<Host Dialog={SavingDialog} />);
      const opener = await openFrom("Open");
      await click(byText("Save", topDialog()!));
      // 保存中にボタンが消えるなどでフォーカスが body に落ちても、閉じたあとに戻す。
      (doc.activeElement as HTMLElement).blur();
      await act(async () => { work.resolve(); await work.promise; });
      await flush();
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(opener);
    });

    it("works when showModal() runs before useBackToClose in the component", async () => {
      await mount(<Host Dialog={ShowFirstDialog} />);
      const opener = await openFrom("Open");
      await closeBy("Close");
      expect(doc.activeElement).toBe(opener);
    });

    it("does not take focus back when the closing action already moved it elsewhere", async () => {
      function Elsewhere() {
        const [open, setOpen] = useState(false);
        const otherRef = useRef<HTMLButtonElement>(null);
        return (
          <div>
            <button type="button" onClick={() => setOpen(true)}>Open</button>
            <button ref={otherRef} type="button">Other</button>
            {open && <PlainDialog onClose={() => { setOpen(false); queueMicrotask(() => otherRef.current?.focus()); }} />}
          </div>
        );
      }
      await mount(<Elsewhere />);
      await openFrom("Open");
      await click(closeButtonIn(topDialog()));
      // 閉じたあと（同じ操作の中）で別の場所へ移した。
      await act(async () => { await Promise.resolve(); });
      await flush();
      expect(doc.activeElement).toBe(byText("Other"));
    });

    it("leaves focus on the page body when the opener is gone", async () => {
      function Vanishing() {
        const [open, setOpen] = useState(false);
        const [showOpener, setShowOpener] = useState(true);
        return (
          <div>
            {showOpener && <button type="button" onClick={() => setOpen(true)}>Open</button>}
            {open && <PlainDialog onClose={() => { setShowOpener(false); setOpen(false); }} />}
          </div>
        );
      }
      await mount(<Vanishing />);
      await openFrom("Open");
      await closeBy("Close");
      expect(byText("Open")).toBeNull();
      expect(doc.activeElement).toBe(doc.body);
    });

    it("nested dialogs: closing the inner one returns to its button inside the outer one, then the outer one to the page", async () => {
      function Outer({ onClose }: DialogProps) {
        const ref = useRef<HTMLDialogElement>(null);
        const [inner, setInner] = useState(false);
        useBackToClose(true, onClose);
        useEffect(() => { ref.current?.showModal(); }, []);
        return (
          <dialog ref={ref}>
            <button type="button" onClick={() => setInner(true)}>Inner</button>
            <button type="button" onClick={onClose}>Close</button>
            {inner && <PlainDialog onClose={() => setInner(false)} />}
          </dialog>
        );
      }
      await mount(<Host Dialog={Outer} />);
      const opener = await openFrom("Open");
      const innerButton = byText("Inner", topDialog()!);
      await click(innerButton);
      await flush();
      expect(openDialogs()).toHaveLength(2);
      await closeBy("Escape");
      expect(openDialogs()).toHaveLength(1);
      expect(doc.activeElement).toBe(innerButton);
      await closeBy("Escape");
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(opener);
    });

    it("bottom sheets that are not <dialog> keep today's behavior (focus is not moved)", async () => {
      function Sheet({ onClose }: DialogProps) {
        useBackToClose(true, onClose);
        return <div role="dialog" aria-modal="true"><button type="button" onClick={onClose}>Close</button></div>;
      }
      await mount(<Host Dialog={Sheet} />);
      await click(byText("Open"));
      await flush();
      await click(byText("Close"));
      await flush();
      expect(doc.activeElement).toBe(doc.body);
    });

    it("a sheet that is not <dialog> keeps today's behavior inside an open dialog too (emoji drawer in a dialog)", async () => {
      function Drawer({ onClose }: DialogProps) {
        useBackToClose(true, onClose);
        return <div role="dialog"><button type="button" onClick={onClose}>Pick</button></div>;
      }
      function DialogWithDrawer({ onClose }: DialogProps) {
        const ref = useRef<HTMLDialogElement>(null);
        const [drawer, setDrawer] = useState(false);
        useBackToClose(true, onClose);
        useEffect(() => { ref.current?.showModal(); }, []);
        return (
          <dialog ref={ref}>
            <button type="button" onClick={() => setDrawer(true)}>Emoji</button>
            {drawer && <Drawer onClose={() => setDrawer(false)} />}
          </dialog>
        );
      }
      await mount(<Host Dialog={DialogWithDrawer} />);
      await openFrom("Open");
      await click(byText("Emoji", topDialog()!));
      await flush();
      await click(byText("Pick"));
      await flush();
      expect(byText("Pick")).toBeNull();
      expect(openDialogs()).toHaveLength(1);
      expect(doc.activeElement).toBe(doc.body);
    });

    it("an Esc setting that changes while open does not move focus (also after an earlier open and close)", async () => {
      // 開閉しても描画され続け、useBackToClose(open, …, escape) を持ち続けるもの。
      function Inner({ onClose, onToggle }: DialogProps & { onToggle: () => void }) {
        const ref = useRef<HTMLDialogElement>(null);
        useEffect(() => { ref.current?.showModal(); }, []);
        return (
          <dialog ref={ref}>
            <button type="button" onClick={onToggle}>Toggle</button>
            <button type="button" onClick={onClose}>Close</button>
          </dialog>
        );
      }
      function Persistent() {
        const [open, setOpen] = useState(false);
        const [escape, setEscape] = useState(true);
        useBackToClose(open, () => setOpen(false), escape);
        return (
          <div>
            <button type="button" onClick={() => setOpen(true)}>Open</button>
            {open && <Inner onClose={() => setOpen(false)} onToggle={() => setEscape((value) => !value)} />}
          </div>
        );
      }
      await mount(<Persistent />);
      await openFrom("Open");
      await closeBy("Close");
      await openFrom("Open");
      await click(byText("Toggle", topDialog()!));
      (doc.activeElement as HTMLElement).blur();
      await flush();
      expect(openDialogs()).toHaveLength(1);
      expect(doc.activeElement).toBe(doc.body);
    });

    for (const [opener, touch, expected] of [
      ["button", false, "opener"],
      ["button", true, "opener"],
      ["textarea", false, "opener"],
      ["textarea", true, "body"],
      ["contenteditable", true, "body"],
      ["input-checkbox", true, "opener"],
    ] as const) {
      it(`touch exception › opener ${opener} on ${touch ? "a touch device" : "desktop"} → ${expected}`, async () => {
        coarse = touch;
        function FieldHost() {
          const [open, setOpen] = useState(false);
          return (
            <div>
              {opener === "textarea" && <textarea aria-label="Field" onKeyDown={() => setOpen(true)} />}
              {opener === "contenteditable" && <div aria-label="Field" contentEditable suppressContentEditableWarning tabIndex={0}>text</div>}
              {opener === "input-checkbox" && <input aria-label="Field" type="checkbox" />}
              {opener === "button" && <button type="button" aria-label="Field">Field</button>}
              <button type="button" aria-label="Open dialog" onClick={() => setOpen(true)}>open</button>
              {open && <PlainDialog onClose={() => setOpen(false)} />}
            </div>
          );
        }
        await mount(<FieldHost />);
        const field = doc.querySelector<HTMLElement>('[aria-label="Field"]')!;
        if (opener === "contenteditable") Object.defineProperty(field, "isContentEditable", { value: true });
        field.focus();
        // 入力欄・本文にフォーカスがあるまま開く（ネイティブの操作や、キーボードのショートカットで開いた場合）。
        await act(async () => { byLabel("Open dialog")!.click(); });
        await flush();
        expect(topDialog()).not.toBeNull();
        await closeBy("Escape");
        expect(doc.activeElement).toBe(expected === "opener" ? field : doc.body);
      });
    }

    for (const mode of ["loaded", "arrives"] as const) {
      it(`a lazily loaded dialog returns focus to its opener › ${mode}`, async () => {
        const load = deferred<{ default: ComponentType<DialogProps> }>();
        const Lazy = createLazyUi(() => load.promise);
        if (mode === "loaded") {
          load.resolve({ default: PlainDialog });
          await Lazy.preload();
        }
        function LazyHost() {
          const [open, setOpen] = useState(false);
          const close = () => setOpen(false);
          return (
            <div>
              <button type="button" onClick={() => setOpen(true)}>Open</button>
              {open && <Lazy onClose={close} onLazyDismiss={close} />}
            </div>
          );
        }
        await mount(<LazyHost />);
        const opener = byText("Open")!;
        await click(opener);
        if (mode === "arrives") {
          await act(async () => { vi.advanceTimersByTime(200); });
          expect(doc.querySelector('[role="status"]')).not.toBeNull();
          await act(async () => { load.resolve({ default: PlainDialog }); await load.promise; });
          await flush();
        }
        expect(topDialog()?.textContent).toContain("Close");
        expect(historyIndex).toBe(1);
        await closeBy("Close");
        expect(openDialogs()).toEqual([]);
        expect(historyIndex).toBe(0);
        expect(doc.activeElement).toBe(opener);
      });
    }
  });

  describe("real dialogs", () => {
    it("site sign-in: Sign in button → sign-in dialog (Escape, Close, Back, backdrop)", async () => {
      const { SignInButton } = await import("./sign-in-button");
      const { preloadSignInDialog } = await import("@/lib/lazy-dialogs");
      await preloadSignInDialog();
      for (const method of ["Escape", "Close", "Back", "Backdrop"] as Method[]) {
        const mounted = await mount(<SignInButton />);
        const opener = byText("Sign in")!;
        await click(opener);
        await flush();
        expect(topDialog()).not.toBeNull();
        await closeBy(method);
        expect(openDialogs()).toEqual([]);
        expect(historyIndex).toBe(0);
        expect(doc.activeElement).toBe(opener);
        await mounted.unmount();
      }
    });

    const realDialogs: Array<[string, () => Promise<ComponentType<DialogProps>>]> = [
      ["trash", async () => {
        const { NoteTrashDialog } = await import("./note-trash-dialog");
        return function Trash({ onClose }: DialogProps) { return <NoteTrashDialog onClose={onClose} />; };
      }],
      ["share", async () => {
        const { NoteShareDialog } = await import("./note-share-dialog");
        return function Share({ onClose }: DialogProps) { return <NoteShareDialog pageId="page-1" onClose={onClose} />; };
      }],
      ["whiteboard link", async () => {
        const { WhiteboardLinkDialog } = await import("./whiteboard/whiteboard-link-dialog");
        return function Link({ onClose }: DialogProps) { return <WhiteboardLinkDialog mode="link" pages={[]} currentPageId="page-1" onPickPage={() => {}} onClose={onClose} />; };
      }],
      ["generate an image (showModal before useBackToClose)", async () => {
        const { WorkspaceImageDialog } = await import("./workspace-image-dialog");
        return function Image({ onClose }: DialogProps) { return <WorkspaceImageDialog pageId="page-1" pageKind="note" onInsert={() => {}} onClose={onClose} />; };
      }],
      ["project editor", async () => {
        const { ProjectEditorDialog } = await import("./project-editor-dialog");
        return function Editor({ onClose }: DialogProps) { return <ProjectEditorDialog onClose={onClose} onSave={async () => true} />; };
      }],
    ];
    for (const [name, load] of realDialogs) {
      it(`${name}: Escape, Back and Close/Cancel return focus to the opener`, async () => {
        const Dialog = await load();
        for (const method of ["Escape", "Back", "Close"] as Method[]) {
          const mounted = await mount(<Host Dialog={Dialog} label={`Open ${name}`} />);
          const opener = await openFrom(`Open ${name}`);
          if (method === "Close" && !closeButtonIn(topDialog())) {
            await mounted.unmount();
            continue;
          }
          await closeBy(method);
          expect(openDialogs()).toEqual([]);
          expect(historyIndex).toBe(0);
          expect(doc.activeElement).toBe(opener);
          await mounted.unmount();
        }
      });
    }
  });

  describe("menus that open a dialog give focus back to their trigger first", () => {
    const session = { id: "s1", title: "Trip plan", pinned: false, projectId: null } as unknown as import("@/types/chat").Session;
    const project = { id: "p1", name: "Launch", pinned: false } as unknown as import("./chat-actions").ChatProject;

    // 行を選んだ瞬間（次の画面を開く処理を呼ぶ時点）のフォーカス先。
    let focusAtAction: Element | null = null;

    async function chatSidebar() {
      const { ChatActions } = await import("./chat-actions");
      type Action = import("./chat-actions").ChatAction;
      function Sidebar() {
        const [action, setAction] = useState<Action | null>(null);
        return (
          <div>
            <button type="button" aria-label="Actions for Trip plan" onClick={() => setAction({ kind: "menu", session })}>…</button>
            <button type="button" aria-label="Actions for project Launch" onClick={() => setAction({ kind: "projectMenu", project })}>…</button>
            {action && (
              <ChatActions
                key={action.kind + ("session" in action ? action.session.id : "project" in action ? action.project.id : "")}
                action={action}
                projects={[]}
                onClose={() => setAction(null)}
                onAction={(next) => { focusAtAction = doc.activeElement; setAction(next); }}
                onUpdate={async () => true}
                onDelete={async () => true}
                onProject={async () => true}
              />
            )}
          </div>
        );
      }
      return Sidebar;
    }

    for (const [trigger, item] of [
      ["Actions for Trip plan", "Move to project"],
      ["Actions for Trip plan", "Delete"],
      ["Actions for project Launch", "Edit project"],
      ["Actions for project Launch", "Project settings"],
      ["Actions for project Launch", "Delete project"],
    ] as const) {
      it(`chat row menu › ${item}: the next dialog remembers the … button and Escape returns there`, async () => {
        const Sidebar = await chatSidebar();
        await mount(<Sidebar />);
        const triggerButton = byLabel(trigger)!;
        await click(triggerButton);
        await flush();
        const menu = topDialog()!;
        expect(menu.querySelector('[role="menu"]')).not.toBeNull();
        focusAtAction = null;
        await click(Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((button) => button.textContent?.includes(item)));
        // メニューは次の画面を開く前に閉じ、ブラウザーが「…」ボタンへフォーカスを戻している（WAI-ARIA のメニューボタンの順）。
        expect(focusAtAction).toBe(triggerButton);
        await flush();
        const next = topDialog() as (HTMLDialogElement & { previouslyFocused?: Element | null }) | null;
        expect(next).not.toBeNull();
        expect(next!.querySelector('[role="menu"]')).toBeNull();
        expect(openDialogs()).toHaveLength(1);
        // 次のダイアログは「…」ボタンを戻り先として覚えた（ブラウザーの close() の戻り先も同じ）。
        expect(next!.previouslyFocused).toBe(triggerButton);
        expect(historyIndex).toBe(1);
        await closeBy("Escape");
        expect(openDialogs()).toEqual([]);
        expect(historyIndex).toBe(0);
        expect(doc.activeElement).toBe(triggerButton);
      });
    }

    it("chat row menu on a touch device: when the composer had focus (iPhone taps do not move focus), picking a row does not refocus it", async () => {
      coarse = true;
      const Sidebar = await chatSidebar();
      function WithComposer() {
        return <div><textarea aria-label="Message" /><Sidebar /></div>;
      }
      await mount(<WithComposer />);
      const composer = doc.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
      composer.focus();
      // iPhone の Safari ではボタンを押してもフォーカスは移らない。
      await act(async () => { byLabel("Actions for Trip plan")!.click(); });
      await flush();
      const menu = topDialog()!;
      focusAtAction = null;
      await act(async () => { Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((button) => button.textContent?.includes("Delete"))!.click(); });
      // 次の画面へ渡す瞬間も入力欄へは戻さない（一瞬でも戻ると画面キーボードが出る）。
      expect(focusAtAction).not.toBe(composer);
      await flush();
      expect(doc.activeElement).not.toBe(composer);
      await closeBy("Escape");
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).not.toBe(composer);
    });

    it("chat row menu › Escape on the menu itself returns to the … button", async () => {
      const Sidebar = await chatSidebar();
      await mount(<Sidebar />);
      const triggerButton = byLabel("Actions for Trip plan")!;
      await click(triggerButton);
      await flush();
      await closeBy("Escape");
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(triggerButton);
    });

    for (const item of ["Edit project", "Delete project"]) {
      it(`project hub … popover › ${item}: Escape and Back return to the … button`, async () => {
        const { ProjectHub } = await import("./project-hub");
        const summary = { id: "p1", name: "Launch", pinned: false, description: null, icon: null, color: null, instructions: "", updatedAt: "2026-12-01T00:00:00.000Z" } as unknown as import("@/types/chat").ChatProjectSummary;
        for (const method of ["Escape", "Back"] as Method[]) {
          const mounted = await mount(
            <ProjectHub
              project={summary}
              sessions={[]}
              onOpenChat={() => {}}
              onOpenNote={() => {}}
              onCreatePage={() => {}}
              onGeneratePage={() => {}}
              onImportPptx={() => {}}
              onProjectSaved={() => {}}
              onUpdateProject={async () => null}
              onDeleteProject={async () => true}
              onOpenOverview={() => {}}
            />,
          );
          const triggerButton = byLabel("Actions for project Launch")!;
          await click(triggerButton);
          await click(Array.from(doc.querySelectorAll<HTMLButtonElement>('.project-hub-popover [role="menuitem"]')).find((button) => button.textContent?.includes(item)));
          await flush();
          const sheet = topDialog() as (HTMLDialogElement & { previouslyFocused?: Element | null }) | null;
          expect(sheet).not.toBeNull();
          expect(sheet!.previouslyFocused).toBe(triggerButton);
          await closeBy(method);
          expect(openDialogs()).toEqual([]);
          expect(doc.activeElement).toBe(triggerButton);
          await mounted.unmount();
        }
      });
    }

    it("page AI panel on a phone › + › Generate an image closes the panel and the image dialog returns focus to the AI button", async () => {
      coarse = true;
      phoneWidth = true;
      const { PageAssistant, preloadPageAssistantPanel } = await import("./page-assistant");
      await preloadPageAssistantPanel();
      const { WorkspaceImageDialog } = await import("./workspace-image-dialog");
      function NotePage() {
        const [imageOpen, setImageOpen] = useState(false);
        return (
          <div>
            <PageAssistant pageId="page-1" pageTitle="Notes" model="luna" reasoning="medium" flush={async () => true} onGenerateImage={() => setImageOpen(true)} />
            {imageOpen && <WorkspaceImageDialog pageId="page-1" pageKind="note" onInsert={() => {}} onClose={() => setImageOpen(false)} />}
          </div>
        );
      }
      await mount(<NotePage />);
      const fab = doc.querySelector<HTMLButtonElement>("button.note-ai-fab")!;
      expect(fab).not.toBeNull();
      await click(fab);
      await flush();
      expect(doc.querySelector(".note-ai-panel")).not.toBeNull();
      await click(byLabel("Add"));
      await click(Array.from(doc.querySelectorAll<HTMLButtonElement>("button.attach-row")).find((button) => button.textContent?.includes("Generate an image")));
      await flush();
      // パネル（と「＋」）は閉じ、画像のダイアログは AI ボタンを戻り先として覚えた。
      expect(doc.querySelector(".note-ai-panel")).toBeNull();
      const dialog = topDialog() as (HTMLDialogElement & { previouslyFocused?: Element | null }) | null;
      expect(dialog).not.toBeNull();
      expect(dialog!.previouslyFocused).toBe(fab);
      await closeBy("Escape");
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(fab);
    });
  });

  // ワークスペースの画面の中の欄・ペイン・画面の入れ替わりで、フォーカスが body に落ちないこと（D1〜D4）。
  describe("workspace panels and screens keep keyboard focus when they close or switch", () => {
    function keyOn(element: Element | null, key: string) {
      expect(element).toBeTruthy();
      const event = makeEvent("keydown", { bubbles: true, cancelable: true });
      Object.defineProperties(event, { key: { value: key }, isComposing: { value: false }, keyCode: { value: key === "Escape" ? 27 : 0 } });
      return act(async () => { element!.dispatchEvent(event); });
    }

    async function findHost() {
      const { preloadFindBars } = await import("@/lib/lazy-dialogs");
      await preloadFindBars();
      const { PageFindBar } = await import("./page-find-bar");
      return function FindHost() {
        const [open, setOpen] = useState(false);
        return (
          <div>
            <header className="notion-topbar">
              <button type="button" data-page-find-trigger="" onClick={() => setOpen(true)}>Find in page</button>
              {open && <PageFindBar pageId="page-1" onClose={() => setOpen(false)} />}
            </header>
            <div className="page-editor" tabIndex={0}>Body text</div>
          </div>
        );
      };
    }

    for (const method of ["Escape", "Close", "Back"] as const) {
      it(`find in page › ${method} returns focus to the Find in page button`, async () => {
        const FindHost = await findHost();
        await mount(<FindHost />);
        const trigger = byText("Find in page")!;
        await click(trigger);
        await flush();
        const input = doc.querySelector<HTMLInputElement>(".page-find-input");
        expect(doc.activeElement).toBe(input);
        // linkedom では入力欄で keydown を起こすと React の古い input 代替処理が落ちるので、欄の Esc を受ける検索欄（親）で起こす。
        if (method === "Escape") await keyOn(doc.querySelector(".page-find-bar"), "Escape");
        else if (method === "Close") await click(doc.querySelector(".page-find-bar button[aria-label='Close']"));
        else await act(async () => { triggerUserBack(); });
        await flush();
        expect(doc.querySelector(".page-find-bar")).toBeNull();
        expect(doc.activeElement).toBe(trigger);
      });
    }

    it("find in page › Back while editing the page leaves focus in the editor", async () => {
      const FindHost = await findHost();
      await mount(<FindHost />);
      await click(byText("Find in page"));
      await flush();
      const editor = doc.querySelector<HTMLElement>(".page-editor")!;
      editor.focus();
      await act(async () => { triggerUserBack(); });
      await flush();
      expect(doc.querySelector(".page-find-bar")).toBeNull();
      expect(doc.activeElement).toBe(editor);
    });

    it("find in page › opened by a click that did not focus the button (Safari) still returns to it", async () => {
      const FindHost = await findHost();
      await mount(<FindHost />);
      const trigger = byText("Find in page")!;
      await act(async () => { trigger.click(); });
      await flush();
      await keyOn(doc.querySelector(".page-find-bar"), "Escape");
      await flush();
      expect(doc.activeElement).toBe(trigger);
    });

    async function splitHost() {
      const { SplitNotePane } = await import("./split-note-pane");
      const notes = {
        activeId: null, openingId: null, pages: [], active: undefined, busy: false, loading: false, error: "", actionError: "", groupError: "",
        prefetch: () => {}, cancelPrefetch: () => {}, load: async () => {}, dismissActionError: () => {},
      } as unknown as import("react").ComponentProps<typeof SplitNotePane>["notes"];
      return function SplitHost() {
        const [open, setOpen] = useState(true);
        return (
          <div>
            <textarea aria-label="Message" />
            <button type="button" data-split-view-toggle="" aria-pressed={open} onClick={() => setOpen((value) => !value)}>Split view</button>
            {open && (
              <SplitNotePane notes={notes} model="luna" reasoning="medium" onSelectNote={() => {}} onOpenChat={() => {}} onCreateNote={() => {}}
                onOpenFullView={() => {}} onOpenHistory={() => {}} onMoveNote={() => {}} onExportNote={() => {}} onTrashNote={() => {}}
                onAskSelectionInChat={() => {}} onClose={() => setOpen(false)} />
            )}
          </div>
        );
      };
    }

    it("split view › the pane's × moves focus to the Split view button instead of dropping it", async () => {
      const SplitHost = await splitHost();
      await mount(<SplitHost />);
      const toggle = byText("Split view")!;
      await click(byLabel("Close split view"));
      await flush();
      expect(doc.querySelector(".workspace-split-note")).toBeNull();
      expect(doc.activeElement).toBe(toggle);
    });

    it("split view › closing the pane with focus left in the chat does not move it", async () => {
      const SplitHost = await splitHost();
      await mount(<SplitHost />);
      const message = doc.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']")!;
      message.focus();
      // マウスで押してもフォーカスが移らない（Safari）。
      await act(async () => { byLabel("Close split view")!.click(); });
      await flush();
      expect(doc.querySelector(".workspace-split-note")).toBeNull();
      expect(doc.activeElement).toBe(message);
    });

    const hubProject = { id: "p1", name: "Launch", pinned: false, description: null, icon: null, color: null, instructions: "", updatedAt: "2026-12-01T00:00:00.000Z" } as unknown as import("@/types/chat").ChatProjectSummary;
    const otherProject = { ...hubProject, id: "p2", name: "Garden", updatedAt: "2026-11-01T00:00:00.000Z" } as unknown as import("@/types/chat").ChatProjectSummary;
    const hubCallbacks = {
      sessions: [], onOpenChat: () => {}, onOpenNote: () => {}, onCreatePage: () => {}, onGeneratePage: () => {}, onImportPptx: () => {}, onProjectSaved: () => {},
    };
    const DESCRIPTION_PLACEHOLDER = "What is this project about? (optional)";

    async function describeHost() {
      const { ProjectHub } = await import("./project-hub");
      return function DescribeHost() {
        const [project, setProject] = useState(hubProject);
        return (
          <ProjectHub project={project} {...hubCallbacks} onDeleteProject={async () => true} onOpenOverview={() => {}}
            onUpdateProject={async (_id, patch) => {
              const saved = { ...project, ...patch, description: patch.description ?? "Ship the launch" } as typeof project;
              setProject(saved);
              return saved;
            }} />
        );
      };
    }

    it("project hub › Add a description… starts in the description field and Cancel returns to it", async () => {
      const DescribeHost = await describeHost();
      await mount(<DescribeHost />);
      const addDescription = byText("Add a description…")!;
      await click(addDescription);
      await flush();
      expect(topDialog()).not.toBeNull();
      expect((doc.activeElement as HTMLInputElement | null)?.getAttribute("placeholder")).toBe(DESCRIPTION_PLACEHOLDER);
      await click(byText("Cancel", topDialog()!));
      await flush();
      expect(openDialogs()).toEqual([]);
      expect(doc.activeElement).toBe(addDescription);
    });

    it("project hub › saving a description moves focus to the … button (the Add a description… button is gone)", async () => {
      const DescribeHost = await describeHost();
      await mount(<DescribeHost />);
      await click(byText("Add a description…"));
      await flush();
      const form = topDialog()!.querySelector("form")!;
      await act(async () => { form.dispatchEvent(makeEvent("submit", { bubbles: true, cancelable: true })); });
      await flush();
      expect(openDialogs()).toEqual([]);
      expect(byText("Add a description…")).toBeNull();
      expect(doc.querySelector(".project-hub-desc")?.textContent).toBe("Ship the launch");
      expect(doc.activeElement).toBe(byLabel("Actions for project Launch"));
    });

    it("project hub › Edit project still starts in the name field, not the description", async () => {
      const DescribeHost = await describeHost();
      await mount(<DescribeHost />);
      await click(byLabel("Actions for project Launch"));
      await click(Array.from(doc.querySelectorAll<HTMLButtonElement>('.project-hub-popover [role="menuitem"]')).find((button) => button.textContent?.includes("Edit project")));
      await flush();
      expect(topDialog()).not.toBeNull();
      expect((doc.activeElement as HTMLInputElement | null)?.getAttribute?.("placeholder")).not.toBe(DESCRIPTION_PLACEHOLDER);
    });

    async function deleteHost({ others, switchWhileDeleting, deleted = true }: { others: boolean; switchWhileDeleting: boolean; deleted?: boolean }) {
      const { ProjectHub } = await import("./project-hub");
      const { ProjectsOverview } = await import("./projects-overview");
      return function DeleteHost() {
        const [surface, setSurface] = useState<"hub" | "overview">("hub");
        if (surface === "overview") {
          return <ProjectsOverview projects={others ? [otherProject] : []} sessions={[]} onOpenProject={() => {}} onQuickChatInProject={() => {}} onCreateProject={async () => null} />;
        }
        return (
          <div>
            <ProjectHub project={hubProject} {...hubCallbacks} onUpdateProject={async () => null}
              // 開いているプロジェクトが消えると、消えた時点で一覧へ切り替わる（page.tsx の onProjectDeleted）。
              onDeleteProject={async () => { if (deleted && switchWhileDeleting) setSurface("overview"); return deleted; }}
              onOpenOverview={() => setSurface("overview")} />
            <button type="button" onClick={() => setSurface("overview")}>All projects</button>
          </div>
        );
      };
    }

    async function deleteFromHubWithKeyboard() {
      await click(byLabel("Actions for project Launch"));
      await click(Array.from(doc.querySelectorAll<HTMLButtonElement>('.project-hub-popover [role="menuitem"]')).find((button) => button.textContent?.includes("Delete project")));
      await flush();
      await click(topDialog()!.querySelector(".notes-delete"));
      await flush();
    }

    for (const switchWhileDeleting of [false, true]) {
      const when = switchWhileDeleting ? "while the delete is still finishing" : "after the delete";
      it(`deleting the open project › the overview (shown ${when}) focuses the first remaining project`, async () => {
        const DeleteHost = await deleteHost({ others: true, switchWhileDeleting });
        await mount(<DeleteHost />);
        await deleteFromHubWithKeyboard();
        expect(openDialogs()).toEqual([]);
        const card = doc.querySelector<HTMLElement>(".project-overview-card");
        expect(card).not.toBeNull();
        expect(doc.activeElement).toBe(card);
      });
    }

    it("deleting the last project › the overview focuses New project, never the search field", async () => {
      const DeleteHost = await deleteHost({ others: false, switchWhileDeleting: false });
      await mount(<DeleteHost />);
      await deleteFromHubWithKeyboard();
      expect(doc.activeElement).toBe(doc.querySelector(".projects-new-btn"));
    });

    it("opening the overview any other way, or after a failed delete, leaves focus alone", async () => {
      const DeleteHost = await deleteHost({ others: true, switchWhileDeleting: false, deleted: false });
      await mount(<DeleteHost />);
      await deleteFromHubWithKeyboard();
      // 消せなかった：画面はそのまま。
      expect(doc.querySelector(".project-hub")).not.toBeNull();
      await closeBy("Escape");
      // 一覧はふつうに開いた（ボタンを押したまま。Safari ではボタンにフォーカスが移らない）。
      await act(async () => { byText("All projects")!.click(); });
      await flush();
      expect(doc.querySelector(".projects-overview")).not.toBeNull();
      expect(doc.activeElement).toBe(doc.body);
    });
  });
});
