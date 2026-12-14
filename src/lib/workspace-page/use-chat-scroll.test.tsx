import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { RefObject } from "react";
import type { Message } from "@/types/chat";

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let useChatScrollEffects: typeof import("./use-chat-scroll").useChatScrollEffects;
type PinToBottomState = import("./use-chat-scroll").PinToBottomState;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  Object.assign(dom.window, {
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(16), 16) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: true }),
  });
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ useChatScrollEffects } = await import("./use-chat-scroll"));
});

// スクロール領域の代わり：高さ 10,000 のうち 800 が見えている。scrollTop は 0〜9,200 に収める。
function fakeScroller() {
  const element = document.createElement("div") as HTMLDivElement;
  let top = 0;
  Object.defineProperties(element, {
    scrollHeight: { get: () => 10_000 },
    clientHeight: { get: () => 800 },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(9_200, value)); } },
  });
  return element;
}

function Harness({
  scroller,
  pin,
  messages,
  input = null,
}: {
  scroller: HTMLDivElement;
  pin: RefObject<PinToBottomState>;
  messages: Message[];
  input?: HTMLTextAreaElement | null;
}) {
  const chatScrollRef = React.useRef<HTMLDivElement | null>(scroller);
  const followBottomRef = React.useRef(true);
  const followHoldRef = React.useRef(false);
  const inputRef = React.useRef<HTMLTextAreaElement | null>(input);
  useChatScrollEffects({
    chatScrollRef,
    pinToBottomRef: pin,
    followBottomRef,
    followHoldRef,
    setIsAtChatBottom: () => {},
    updateChatBottomState: () => {},
    messages,
    activeSessionKey: "s1",
    isActiveSessionStreaming: false,
    isNarrowScreen: true,
    workspaceView: "chat",
    inputRef,
  });
  return null;
}

const messages = [{ id: "m1", role: "USER", content: "hi" }, { id: "m2", role: "ASSISTANT", content: "hello" }] as Message[];

describe("useChatScrollEffects: pin to bottom right after opening a chat", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function open(pinFor = 2000) {
    const scroller = fakeScroller();
    document.body.appendChild(scroller);
    const pin = { current: { key: "s1", until: Date.now() + pinFor } as PinToBottomState };
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Harness scroller={scroller} pin={pin} messages={messages} />));
    return { scroller, pin, unmount: () => act(async () => root.unmount()) };
  }

  it("keeps pulling the view to the bottom while nobody touches it", async () => {
    const { scroller, unmount } = await open();
    expect(scroller.scrollTop).toBe(9_200);
    // 画像や Markdown の描画で上へずれたことにする。1 秒後の固定で最下部へ戻る。
    scroller.scrollTop = 5_000;
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(scroller.scrollTop).toBe(9_200);
    await unmount();
  });

  function touch(scroller: HTMLElement, type: string, y?: number) {
    const event = new window.Event(type) as Event & { touches: { clientY: number }[] };
    Object.defineProperty(event, "touches", { value: y === undefined ? [] : [{ clientY: y }] });
    scroller.dispatchEvent(event);
  }

  it("keeps pinning after a tap or a drag toward newer turns", async () => {
    const { scroller, pin, unmount } = await open();
    touch(scroller, "touchstart", 400);
    touch(scroller, "touchmove", 404);
    touch(scroller, "touchmove", 300);
    touch(scroller, "touchend");
    expect(pin.current).not.toBeNull();
    scroller.scrollTop = 5_000;
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(scroller.scrollTop).toBe(9_200);
    await unmount();
  });

  it("stops pinning once the user drags toward older turns (touch scrolling up is not pulled back)", async () => {
    const { scroller, pin, unmount } = await open();
    await act(async () => { vi.advanceTimersByTime(130); });
    touch(scroller, "touchstart", 300);
    touch(scroller, "touchmove", 340);
    scroller.scrollTop = 6_000;
    touch(scroller, "touchend");
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(pin.current).toBeNull();
    expect(scroller.scrollTop).toBe(6_000);
    await unmount();
  });

  it("stops pinning once the user wheels up, but not on a downward wheel", async () => {
    const { scroller, pin, unmount } = await open();
    const wheel = (deltaY: number) => {
      const event = new window.Event("wheel") as Event & { deltaY: number };
      Object.defineProperty(event, "deltaY", { value: deltaY });
      scroller.dispatchEvent(event);
    };
    wheel(120);
    expect(pin.current).not.toBeNull();
    wheel(-120);
    scroller.scrollTop = 7_000;
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(pin.current).toBeNull();
    expect(scroller.scrollTop).toBe(7_000);
    await unmount();
  });

  it("starts a new empty chat at the top after reading a long conversation", async () => {
    const scroller = fakeScroller();
    document.body.append(scroller);
    const pin = { current: null as PinToBottomState };
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness scroller={scroller} pin={pin} messages={messages} />));
    scroller.scrollTop = 9_200;
    await act(async () => root.render(<Harness scroller={scroller} pin={pin} messages={[]} />));
    expect(scroller.scrollTop).toBe(0);
    await act(async () => root.unmount());
  });

  it("keeps an empty chat scrolled to the top when composer layout runs", async () => {
    const scroller = fakeScroller();
    const input = document.createElement("textarea") as HTMLTextAreaElement;
    Object.defineProperties(input, {
      clientWidth: { get: () => 280 },
      scrollHeight: { get: () => 48 },
    });
    document.body.append(scroller, input);
    const pin = { current: null as PinToBottomState };
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Harness scroller={scroller} pin={pin} messages={[]} input={input} />));
    expect(scroller.scrollTop).toBe(0);
    await act(async () => root.unmount());
  });
});
