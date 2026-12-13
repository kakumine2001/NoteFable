import { type ReactNode, useState } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// 入力欄の上に出る上限の案内（ログイン・Pro・容量）を閉じたとき、フォーカスが <body> に落ちず、
// 案内に入る前の場所（入力欄）へ戻ることを確かめる。指で閉じたとき・指で使う端末・フォーカスが別の場所にあったときは動かさない。

const mockAccount = vi.hoisted(() => ({ current: { configured: true, billing: true, user: null } as Record<string, unknown> }));
vi.mock("@/lib/account-store", () => ({ useAccount: () => ({ account: mockAccount.current }) }));
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
  useI18n: () => ({ locale: "en", tag: "en", dir: "ltr", t: (key: string) => key }),
}));
vi.mock("@/components/sign-in-button", () => ({
  SignInButton: ({ className }: { className?: string }) => <button type="button" className={`signin-open-button ${className ?? ""}`}>Sign in</button>,
}));
vi.mock("@/components/app-icon", () => ({ AppIcon: () => null }));

describe("closing an inline limit prompt returns focus to the composer", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let prompts: typeof import("@/components/guest-limit-prompt");
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let coarse = false;
  const unmounts: Array<() => Promise<void>> = [];

  function event(type: string, props: Record<string, unknown> = {}) {
    const WinEvent = (win as unknown as { Event: typeof Event }).Event;
    const created = new WinEvent(type, { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries(props)) Object.defineProperty(created, key, { value });
    return created;
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    // ブラウザーと同じく input イベントがあることにする（無いと React が古い IE 向けの代わりを使い、focusin で壊れる）。
    Object.defineProperty(doc, "oninput", { value: null, configurable: true });
    Object.defineProperty(win, "matchMedia", {
      value: (query: string) => ({ matches: coarse && query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }),
      configurable: true,
    });
    // Chrome と同じく、フォーカス中の要素が DOM から外れたら body に落ちる。フォーカスが移るときは focusin（relatedTarget 付き）を出す。
    Object.defineProperty(doc, "activeElement", { get: () => (activeEl.isConnected ? activeEl : doc.body), configurable: true });
    const proto = dom.window.HTMLElement.prototype as unknown as { focus: () => void; getClientRects: () => unknown[] };
    proto.focus = function focus() {
      const element = this as unknown as HTMLElement;
      if (!element.isConnected) return;
      const previous = doc.activeElement;
      activeEl = element;
      element.dispatchEvent(event("focusin", { relatedTarget: previous === doc.body ? null : previous }));
    };
    proto.getClientRects = function getClientRects() {
      return (this as unknown as HTMLElement).closest("[hidden]") ? [] : [{}];
    };
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
    vi.stubGlobal("navigator", { userAgent: "" });
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
    prompts = await import("@/components/guest-limit-prompt");
  });

  afterAll(() => { vi.unstubAllGlobals(); });

  beforeEach(() => {
    vi.useFakeTimers();
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    coarse = false;
    mockAccount.current = { configured: true, billing: true, user: null };
  });

  afterEach(async () => {
    for (const unmount of unmounts.splice(0)) await unmount();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  let render: (node: ReactNode) => Promise<void>;

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    render = async (next) => { await act(async () => { root.render(next); }); };
    await render(node);
    unmounts.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  }

  type Prompt = (close: () => void) => ReactNode;
  // チャット画面と同じ並び: 案内、その下に入力欄（添付ボタン・入力欄・送信ボタン）。サイドバーの検索は別のまとまり。
  function Screen({ prompt, show }: { prompt: Prompt; show: boolean }) {
    const [closed, setClosed] = useState(false);
    return (
      <div>
        <aside><input aria-label="Search" /></aside>
        <section>
          {show && !closed && prompt(() => setClosed(true))}
          <form><button type="button" aria-label="Add">+</button><textarea aria-label="Message" /><button type="button" aria-label="Send">Send</button></form>
        </section>
      </div>
    );
  }

  const guest: Prompt = (close) => <prompts.GuestLimitPrompt kind="chat" onClose={close} />;
  const byLabel = (label: string) => doc.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
  const button = (selector: string) => doc.querySelector<HTMLButtonElement>(selector)!;
  const promptOpen = () => doc.querySelector(".guest-limit-prompt") !== null;

  // 入力欄で送って断られ、案内が出たところ（フォーカスは送った場所に残る）。
  async function hitLimit(prompt: Prompt = guest, from = "Message") {
    await mount(<Screen prompt={prompt} show={false} />);
    byLabel(from).focus();
    await render(<Screen prompt={prompt} show />);
    expect(promptOpen()).toBe(true);
  }

  // キーボードで押す: ボタンへフォーカスを移し、detail 0 の click（Enter / Space と同じ）。
  async function pressByKeyboard(selector: string) {
    button(selector).focus();
    await act(async () => { button(selector).dispatchEvent(event("click", { detail: 0 })); });
    await act(async () => { vi.runOnlyPendingTimers(); });
  }

  // マウス・指で押す: pointerdown（種類付き）→ フォーカス → detail 1 の click。
  async function pressByPointer(selector: string, pointerType: "mouse" | "touch" | "pen") {
    const target = button(selector);
    await act(async () => { target.dispatchEvent(event("pointerdown", { pointerType })); });
    target.focus();
    await act(async () => { target.dispatchEvent(event("click", { detail: 1 })); });
    await act(async () => { vi.runOnlyPendingTimers(); });
  }

  it("keyboard Not now goes back to the composer, even after tabbing in past the attach button", async () => {
    await hitLimit();
    byLabel("Add").focus();
    await pressByKeyboard(".guest-limit-later");
    expect(promptOpen()).toBe(false);
    expect(doc.activeElement).toBe(byLabel("Message"));
  });

  it("keyboard Close does the same", async () => {
    await hitLimit();
    await pressByKeyboard(".guest-limit-close");
    expect(promptOpen()).toBe(false);
    expect(doc.activeElement).toBe(byLabel("Message"));
  });

  it("sent with the Send button: still lands in the composer next to the prompt, not the sidebar search", async () => {
    await hitLimit(guest, "Send");
    await pressByKeyboard(".guest-limit-later");
    expect(doc.activeElement).toBe(byLabel("Message"));
  });

  it("a mouse click also returns to the composer", async () => {
    await hitLimit();
    await pressByPointer(".guest-limit-later", "mouse");
    expect(doc.activeElement).toBe(byLabel("Message"));
  });

  it("a finger or pen tap leaves focus alone (no on-screen keyboard)", async () => {
    for (const pointerType of ["touch", "pen"] as const) {
      await hitLimit();
      await pressByPointer(".guest-limit-later", pointerType);
      expect(promptOpen()).toBe(false);
      expect(doc.activeElement).toBe(doc.body);
      for (const unmount of unmounts.splice(0)) await unmount();
    }
  });

  it("on a touch-first device a keyboard close goes to the control it came from, never a text field", async () => {
    coarse = true;
    await hitLimit();
    byLabel("Add").focus();
    await pressByKeyboard(".guest-limit-later");
    expect(promptOpen()).toBe(false);
    expect(doc.activeElement).toBe(byLabel("Add"));
  });

  it("does not take focus from another place that grabbed it after closing", async () => {
    await hitLimit();
    button(".guest-limit-later").focus();
    await act(async () => { button(".guest-limit-later").dispatchEvent(event("click", { detail: 0 })); });
    byLabel("Search").focus();
    await act(async () => { vi.runOnlyPendingTimers(); });
    expect(doc.activeElement).toBe(byLabel("Search"));
  });

  it("does not move focus when the close came while focus was outside the prompt", async () => {
    await hitLimit();
    byLabel("Search").focus();
    await act(async () => { button(".guest-limit-later").dispatchEvent(event("click", { detail: 1 })); });
    await act(async () => { vi.runOnlyPendingTimers(); });
    expect(promptOpen()).toBe(false);
    expect(doc.activeElement).toBe(byLabel("Search"));
  });

  it("goes back to the text field the user most recently came in from", async () => {
    await hitLimit();
    byLabel("Search").focus();
    await pressByKeyboard(".guest-limit-close");
    expect(doc.activeElement).toBe(byLabel("Search"));
  });

  it("re-renders while open do not forget where the prompt was opened from", async () => {
    await hitLimit();
    byLabel("Add").focus();
    await render(<Screen prompt={(close) => <prompts.GuestLimitPrompt kind="image" onClose={close} />} show />);
    await pressByKeyboard(".guest-limit-later");
    expect(doc.activeElement).toBe(byLabel("Message"));
  });

  it("in a note, the fallback is the page body rather than the title", async () => {
    function Note() {
      const [open, setOpen] = useState(true);
      return (
        <section>
          {open && <prompts.StorageLimitPrompt limit={{ tier: "guest", used: 10, limit: 10 }} onClose={() => setOpen(false)} />}
          <textarea aria-label="Title" />
          <div aria-label="Body" />
        </section>
      );
    }
    await mount(<Note />);
    const body = byLabel("Body");
    // linkedom は contentEditable の属性名を小文字にしないので、ブラウザーと同じ形で付ける。
    body.setAttribute("contenteditable", "true");
    Object.defineProperty(body, "isContentEditable", { value: true });
    await pressByKeyboard(".guest-limit-close");
    expect(doc.activeElement).toBe(body);
  });

  it("covers the Pro and storage prompts too", async () => {
    mockAccount.current = { configured: true, billing: true, user: { id: "u" } };
    await hitLimit((close) => <prompts.UpgradePrompt kind="chat" onClose={close} />);
    await pressByKeyboard(".guest-limit-later");
    expect(doc.activeElement).toBe(byLabel("Message"));
    for (const unmount of unmounts.splice(0)) await unmount();

    mockAccount.current = { configured: true, billing: true, user: null };
    await hitLimit((close) => <prompts.StorageLimitPrompt limit={{ tier: "guest", used: 10, limit: 10 }} onClose={close} />);
    await pressByKeyboard(".guest-limit-close");
    expect(doc.activeElement).toBe(byLabel("Message"));
  });
});
