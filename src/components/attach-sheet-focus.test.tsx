import { type ComponentType, type ReactNode, useEffect, useRef, useState } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 「＋」メニュー（パソコン）と添付シート（スマホ）から開いたダイアログ・ピッカーを閉じたとき、フォーカスが「＋」へ戻ることを確かめる。
// ダイアログのコードが読み込み済み・ダウンロード中・失敗・途中で届いた場合を、Esc・閉じるボタン・「戻る」で閉じて調べる。

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));
// メニューを開いたときの AI ダイアログの先読みは、ここでは本物のチャンクを読まない。
vi.mock("@/lib/lazy-dialogs", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/lazy-dialogs")>(),
  AI_CREATION_INTENT_HANDLERS: {},
  preloadAiCreationDialogs: vi.fn(async () => null),
}));
// 本物の「ノートを添付」ダイアログは一覧の取得を待ったままにする（フォーカスの戻りだけを見る）。
vi.mock("@/lib/workspace-page-list", () => ({
  fetchWorkspacePageList: () => new Promise(() => {}),
  markWorkspacePageListMutated: () => {},
  WorkspacePageListError: class extends Error {},
  workspacePageListErrorMessage: (_reason: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/dialog-cache", () => ({
  getCachedWorkspacePages: () => null,
  getDialogCacheEpoch: () => 0,
  mergeAttachPagesRefresh: (current: unknown) => current,
  setCachedWorkspacePages: () => {},
}));
vi.mock("@/components/note-icon", () => ({ NoteIcon: () => null }));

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

type DialogProps = { onClose: () => void };
type Entry = "Attach pages" | "Generate an image" | "Create page" | "Generate slides";
type Mode = "loaded" | "waiting" | "loading" | "failed" | "arrives";
type Method = "Escape" | "Close" | "Back";

// チャットの入力欄の「＋」が出す行のうち、ダイアログを開くもの（「画像を作る」はモードの切り替えでダイアログを開かない）。
// パソコンの「ノートを添付」は入力欄の下のボタンにあり、「画像を生成」はページの AI パネルの「＋」だけにある。
const DESKTOP_ENTRIES: Entry[] = ["Create page", "Generate slides"];
const PHONE_ENTRIES: Entry[] = ["Attach pages", "Create page", "Generate slides"];
// waiting: まだ何も出ていない 150ms 未満（閉じるボタンはまだないので Esc と「戻る」だけ）。
const CASES: Array<[Mode, Method]> = [
  ["loaded", "Escape"], ["loaded", "Close"], ["loaded", "Back"],
  ["waiting", "Escape"], ["waiting", "Back"],
  ["loading", "Escape"], ["loading", "Close"], ["loading", "Back"],
  ["failed", "Escape"], ["failed", "Close"], ["failed", "Back"],
  ["arrives", "Escape"], ["arrives", "Close"], ["arrives", "Back"],
];

describe("focus returns to the composer's + button after a dialog opened from it closes", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let AttachMenu: typeof import("./attach-sheet").AttachMenu;
  let AttachSheet: typeof import("./attach-sheet").AttachSheet;
  let createLazyUi: typeof import("@/lib/lazy-ui").createLazyUi;
  let LAZY_UI_INDICATOR_DELAY_MS: number;
  let useBackToClose: typeof import("@/lib/use-back-to-close").useBackToClose;
  let useDialogFocusReturn: typeof import("@/lib/use-dialog-focus-return").useDialogFocusReturn;
  let CreatePageDialog: typeof import("./create-page-dialog").CreatePageDialog;
  let AttachPageDialog: typeof import("./attach-page-dialog").AttachPageDialog;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let stack: Array<{ state: unknown }>;
  let historyIndex: number;
  // 指で使う端末か（matchMedia("(pointer: coarse)")）。スマホのシートの場面では true にする。
  let coarse = false;
  // 途中で失敗したテストの画面も必ず片付け、次のテストへ「戻る」の登録やフォーカスを持ち越さない。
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
    Object.defineProperties(event, {
      key: { value: "Escape" },
      isComposing: { value: false },
      keyCode: { value: 27 },
    });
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
      replaceState(state: unknown) {
        stack[historyIndex] = { state };
      },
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
      value: (query: string) => ({ matches: coarse && query === "(pointer: coarse)" }),
      configurable: true,
    });
    Object.defineProperty(win, "location", {
      value: { href: "https://app.notefable.test/en/app", reload: vi.fn() },
      configurable: true,
    });

    // ブラウザーのフォーカスの動きを再現する：
    // ・フォーカス中の要素が DOM から外れると、フォーカスは body に落ちる。
    // ・showModal() は開いた時点のフォーカス先を覚えてダイアログへフォーカスを移し、close() はつながっている間だけそこへ戻す
    //   （閉じずに外したダイアログは戻さない。Chrome 160 で確認した動き）。
    Object.defineProperty(doc, "activeElement", {
      get: () => (activeEl.isConnected ? activeEl : doc.body),
      configurable: true,
    });
    type DialogLike = HTMLElement & { open?: boolean; previouslyFocused?: HTMLElement | null };
    const proto = dom.window.HTMLElement.prototype as unknown as {
      showModal?: () => void;
      close?: () => void;
      focus?: (options?: FocusOptions) => void;
      blur?: () => void;
    };
    proto.focus = function focus() {
      const element = this as unknown as HTMLElement;
      // 閉じている <dialog> の中身は表示されていない（display: none）のでフォーカスできない（React の autoFocus が showModal() より先に走っても無視される）。
      if (element.closest("dialog:not([open])")) return;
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
      activeEl = dialog;
    };
    proto.close = function close() {
      const dialog = this as unknown as DialogLike;
      if (!dialog.open) return;
      dialog.removeAttribute("open");
      Object.defineProperty(dialog, "open", { value: false, configurable: true, writable: true });
      const previous = dialog.previouslyFocused;
      dialog.previouslyFocused = null;
      if (dialog.isConnected && previous?.isConnected) activeEl = previous;
    };

    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("navigator", { userAgent: "", onLine: true, connection: { saveData: false } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
    ({ AttachMenu, AttachSheet } = await import("./attach-sheet"));
    ({ createLazyUi, LAZY_UI_INDICATOR_DELAY_MS } = await import("@/lib/lazy-ui"));
    ({ useBackToClose } = await import("@/lib/use-back-to-close"));
    ({ useDialogFocusReturn } = await import("@/lib/use-dialog-focus-return"));
    ({ CreatePageDialog } = await import("./create-page-dialog"));
    ({ AttachPageDialog } = await import("./attach-page-dialog"));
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
  });

  afterEach(async () => {
    for (const unmount of unmounts.splice(0)) await unmount();
    await flush();
    vi.runAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function flush() {
    await act(async () => {
      vi.runAllTimers();
      await Promise.resolve();
    });
  }

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(node);
    });
    let mounted = true;
    const unmount = async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => {
        root.unmount();
      });
      container.remove();
    };
    unmounts.push(unmount);
    return { unmount };
  }

  async function click(element: Element | null | undefined) {
    expect(element).toBeTruthy();
    // 指・マウスで押したボタンにはフォーカスが移る（Chrome・Android と同じ）。
    (element as HTMLElement).focus();
    await act(async () => {
      (element as HTMLElement).click();
    });
  }

  function plusButton() {
    return doc.querySelector<HTMLButtonElement>('button[aria-label="Add"]');
  }

  function rowButton(label: string) {
    return Array.from(doc.querySelectorAll<HTMLButtonElement>("button.attach-row"))
      .find((button) => button.textContent?.includes(label)) ?? null;
  }

  function openDialog() {
    return Array.from(doc.querySelectorAll<HTMLDialogElement>("dialog")).find((dialog) => dialog.hasAttribute("open")) ?? null;
  }

  function closeButton() {
    const dialog = openDialog();
    return Array.from(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.getAttribute("aria-label") === "Close" || ["Close", "Cancel"].includes(button.textContent?.trim() ?? "")) ?? null;
  }

  // 本物のダイアログと同じ作り：開いたら showModal()、「戻る」と Esc で閉じ、外れる前に close() してフォーカスを返す。
  function TestDialog({ onClose }: DialogProps) {
    const ref = useRef<HTMLDialogElement>(null);
    useBackToClose(true, onClose);
    useEffect(() => { ref.current?.showModal(); }, []);
    useDialogFocusReturn(ref);
    return (
      <dialog ref={ref} onCancel={(event) => { event.preventDefault(); onClose(); }}>
        <button type="button" onClick={onClose}>Close</button>
      </dialog>
    );
  }

  // チャット画面と同じ組み立て：パソコンは AttachMenu、スマホは「＋」ボタン（開く前にフォーカスを外す）と AttachSheet。
  function Composer({ phone, Dialog }: { phone: boolean; Dialog: ComponentType<DialogProps & { onLazyDismiss?: () => void }> }) {
    const [opened, setOpened] = useState<string | null>(null);
    const [sheetOpen, setSheetOpen] = useState(false);
    const plusRef = useRef<HTMLButtonElement>(null);
    const open = (name: string) => () => setOpened(name);
    const close = () => setOpened(null);
    return (
      <div>
        {phone ? (
          <button
            ref={plusRef}
            type="button"
            aria-label="Add"
            onClick={() => {
              (document.activeElement as HTMLElement | null)?.blur();
              setSheetOpen(true);
            }}
          >
            +
          </button>
        ) : (
          <AttachMenu
            disabled={false}
            onFilesChange={() => {}}
            onToggleImageMode={() => {}}
            onCreatePage={open("Create page")}
            onGenerateSlides={open("Generate slides")}
          />
        )}
        <AttachSheet
          open={phone && sheetOpen}
          onClose={() => setSheetOpen(false)}
          onFilesChange={() => {}}
          imageMode={false}
          onToggleImageMode={() => {}}
          onAttachPages={open("Attach pages")}
          onCreatePage={open("Create page")}
          onGenerateSlides={open("Generate slides")}
          returnFocusRef={plusRef}
        />
        {opened && <Dialog onClose={close} onLazyDismiss={close} />}
      </div>
    );
  }

  async function openFromPlus(phone: boolean, entry: string) {
    await click(plusButton());
    if (!phone) {
      expect(doc.querySelector('[role="menu"]')).not.toBeNull();
    } else {
      expect(doc.querySelector('[role="dialog"][aria-label="Add"]')).not.toBeNull();
    }
    await click(rowButton(entry));
    expect(doc.querySelector('[role="menu"]')).toBeNull();
    expect(doc.querySelector('[role="dialog"][aria-label="Add"]')).toBeNull();
  }

  async function closeBy(method: Method) {
    if (method === "Escape") await act(async () => { triggerEscape(); });
    else if (method === "Back") await act(async () => { triggerUserBack(); });
    else await click(closeButton());
    await flush();
  }

  for (const phone of [false, true]) {
    const surface = phone ? "phone attach sheet" : "desktop + menu";
    for (const entry of phone ? PHONE_ENTRIES : DESKTOP_ENTRIES) {
      for (const [mode, method] of CASES) {
        it(`${surface} › ${entry} › ${mode} › closed with ${method}`, async () => {
          coarse = phone;
          const load = deferred<{ default: ComponentType<DialogProps> }>();
          const Lazy = createLazyUi(() => load.promise);
          if (mode === "loaded") {
            load.resolve({ default: TestDialog });
            await Lazy.preload();
          }

          const mounted = await mount(<Composer phone={phone} Dialog={Lazy} />);
          await openFromPlus(phone, entry);
          // ダイアログ 1 つにつき「戻る」の履歴は 1 件（スマホのシートの分は使い回す）。
          expect(historyIndex).toBe(1);

          if (mode === "loaded") {
            expect(openDialog()?.textContent).toContain("Close");
          } else if (mode !== "waiting") {
            await act(async () => { vi.advanceTimersByTime(LAZY_UI_INDICATOR_DELAY_MS); });
            expect(doc.querySelector('[role="status"]')?.textContent).toContain("Loading…");
            if (mode === "failed") {
              await act(async () => {
                load.reject(new Error("chunk failed"));
                await Promise.resolve();
              });
              expect(doc.querySelector('[role="alert"]')).not.toBeNull();
            } else if (mode === "arrives") {
              await act(async () => {
                load.resolve({ default: TestDialog });
                await Promise.resolve();
              });
              expect(doc.querySelector('[role="status"]')).toBeNull();
            }
          }
          // 何かが出ていればフォーカスはその中にある（150ms 未満でまだ何も出ていなければ「＋」に残ったまま）。
          if (mode !== "waiting") expect(doc.activeElement).not.toBe(plusButton());

          await closeBy(method);
          expect(openDialog()).toBeNull();
          expect(historyIndex).toBe(0);
          expect(doc.activeElement).toBe(plusButton());

          await mounted.unmount();
        });
      }
    }
  }

  it("desktop + menu › Add files or photos keeps focus on + while the file picker is open and after it closes", async () => {
    const mounted = await mount(<Composer phone={false} Dialog={TestDialog} />);
    await click(plusButton());
    await click(Array.from(doc.querySelectorAll<HTMLButtonElement>('[role="menu"] button'))
      .find((button) => button.textContent?.includes("Add files or photos")));
    expect(doc.querySelector('[role="menu"]')).toBeNull();
    expect(doc.activeElement).toBe(plusButton());
    await mounted.unmount();
  });

  it("phone attach sheet › Add files or photos returns focus to + when files are chosen and the sheet closes", async () => {
    const mounted = await mount(<Composer phone Dialog={TestDialog} />);
    await click(plusButton());
    const input = doc.querySelector<HTMLInputElement>('[role="dialog"] input[type="file"]');
    expect(input).not.toBeNull();
    input!.focus();
    await act(async () => {
      input!.dispatchEvent(makeEvent("change", { bubbles: true }));
    });
    await flush();
    expect(doc.querySelector('[role="dialog"][aria-label="Add"]')).toBeNull();
    expect(historyIndex).toBe(0);
    expect(doc.activeElement).toBe(plusButton());
    await mounted.unmount();
  });

  it("the real Create page dialog returns focus to + (desktop menu and phone sheet; Cancel, Escape, Back)", async () => {
    function RealCreatePage({ onClose }: DialogProps) {
      return <CreatePageDialog sessionId="session-1" model="luna" busy={false} onClose={onClose} />;
    }
    for (const phone of [false, true]) {
      coarse = phone;
      for (const method of ["Close", "Escape", "Back"] as Method[]) {
        const mounted = await mount(<Composer phone={phone} Dialog={RealCreatePage} />);
        await openFromPlus(phone, "Create page");
        expect(openDialog()?.classList.contains("create-page-dialog")).toBe(true);
        await closeBy(method);
        expect(openDialog()).toBeNull();
        expect(historyIndex).toBe(0);
        expect(doc.activeElement).toBe(plusButton());
        await mounted.unmount();
      }
    }
  });

  it("the real Attach pages dialog returns focus to + from the phone sheet (Cancel, Escape, Back)", async () => {
    function RealAttachPages({ onClose }: DialogProps) {
      return <AttachPageDialog initial={[]} onClose={onClose} onAttach={() => {}} />;
    }
    coarse = true;
    for (const method of ["Close", "Escape", "Back"] as Method[]) {
      const mounted = await mount(<Composer phone Dialog={RealAttachPages} />);
      await openFromPlus(true, "Attach pages");
      expect(openDialog()?.classList.contains("chat-project-settings")).toBe(true);
      await closeBy(method);
      expect(openDialog()).toBeNull();
      expect(historyIndex).toBe(0);
      expect(doc.activeElement).toBe(plusButton());
      await mounted.unmount();
    }
  });

  it("AttachMenu puts focus on + before it runs any dialog entry (also the page AI panel's Attach pages and Generate an image)", async () => {
    const seen: Record<string, Element | null> = {};
    const record = (name: string) => () => { seen[name] = doc.activeElement; };
    const mounted = await mount(
      <AttachMenu
        disabled={false}
        onFilesChange={() => {}}
        onAttachPages={record("Attach pages")}
        onGenerateImage={record("Generate an image")}
        onCreatePage={record("Create page")}
        onGenerateSlides={record("Generate slides")}
      />,
    );
    for (const entry of ["Attach pages", "Generate an image", "Create page", "Generate slides"]) {
      await click(plusButton());
      await click(rowButton(entry));
      expect(doc.querySelector('[role="menu"]')).toBeNull();
      expect(seen[entry]).toBe(plusButton());
    }
    await mounted.unmount();
  });

  it("useDialogFocusReturn returns focus to the opener, but not to a text field on a touch device (no keyboard popping up)", async () => {
    function Host({ show }: { show: boolean }) {
      return show ? <TestDialog onClose={() => {}} /> : null;
    }
    for (const [opener, touch, expected] of [
      ["button", false, "opener"],
      ["button", true, "opener"],
      ["textarea", false, "opener"],
      ["textarea", true, "body"],
    ] as const) {
      coarse = touch;
      const field = doc.createElement(opener);
      doc.body.appendChild(field);
      field.focus();
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => { root.render(<Host show />); });
      expect(openDialog()).not.toBeNull();
      expect(doc.activeElement).not.toBe(field);
      await act(async () => { root.render(<Host show={false} />); });
      expect(doc.activeElement).toBe(expected === "opener" ? field : doc.body);
      await act(async () => { root.unmount(); });
      await flush();
      container.remove();
      field.remove();
    }
  });
});
