import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { Message } from "@/types/chat";

// 長い会話の段階的な組み立てと、返答中かどうかの切り分けを、実際に DOM へ描いて確かめる。
// 発言の中身は確かめないので、描いた回数と「編集」ボタンの押せる・押せないだけを残す軽い部品に替える。
const messageRenders = new Map<string, number>();
vi.mock("@/components/chat-message", async () => {
  const { memo } = await import("react");
  const { useTurnBusy } = await import("@/components/turn-actions");
  function EditProbe() {
    const busy = useTurnBusy();
    return <button type="button" className="edit-probe" disabled={busy}>edit</button>;
  }
  return {
    ChatMessage: memo(function ChatMessage({ message }: { message: Message }) {
      messageRenders.set(message.id, (messageRenders.get(message.id) ?? 0) + 1);
      return <article data-message-id={message.id}>{message.content}{message.role === "USER" && <EditProbe />}</article>;
    }),
  };
});

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let WorkspaceMessageList: typeof import("./workspace-message-list").WorkspaceMessageList;
let requestChatHistory: typeof import("@/lib/chat-history-request").requestChatHistory;
let createChatStreamStore: typeof import("@/lib/chat-stream-store").createChatStreamStore;
let windowRef: Window & typeof globalThis;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  windowRef = dom.window as unknown as Window & typeof globalThis;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
    // スクロール領域の目印（.scroller）だけをスクロールできる要素として扱う。
    getComputedStyle: (element: Element) => ({ overflowY: element.classList?.contains("scroller") ? "auto" : "visible" }),
    CSS: { supports: () => true },
  });
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ WorkspaceMessageList } = await import("./workspace-message-list"));
  ({ requestChatHistory } = await import("@/lib/chat-history-request"));
  ({ createChatStreamStore } = await import("@/lib/chat-stream-store"));
});

function chat(prefix: string, turns: number): Message[] {
  return Array.from({ length: turns }, (_, turn) => [
    { id: `${prefix}-u${turn}`, role: "USER" as const, content: `Question ${turn}` },
    { id: `${prefix}-a${turn}`, role: "ASSISTANT" as const, content: `Answer ${turn} ${"x".repeat(600)}` },
  ]).flat();
}

const turnActions = { regenerate: vi.fn(), edit: vi.fn(), dismissEditDraft: vi.fn(), showVersion: vi.fn(), branch: vi.fn(), drawDiagram: vi.fn() };

function mount() {
  const container = document.createElement("div");
  container.className = "scroller";
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: (node: ReactNode) => act(() => root.render(node)),
    unmount: () => act(() => root.unmount()),
  };
}

const mountedIds = (container: HTMLElement) =>
  [...container.querySelectorAll("article")].map((element) => element.getAttribute("data-message-id"));

describe("WorkspaceMessageList", () => {
  let chatStream: { store: ReturnType<typeof import("@/lib/chat-stream-store").createChatStreamStore> };
  const list = (messages: Message[], sessionId: string | null, busy = false) => (
    <WorkspaceMessageList
      messages={messages}
      isActiveSessionStreaming={false}
      activeStreamStartedAt={undefined}
      liveReplyId={null}
      activeSessionId={sessionId}
      activeTitle="Chat"
      turnActions={turnActions}
      rejectedEdit={null}
      activeReplyCharacterState="idle"
      isActiveSessionBusy={busy}
      chatStream={chatStream}
    />
  );

  beforeEach(() => {
    vi.useFakeTimers();
    messageRenders.clear();
    chatStream = { store: createChatStreamStore() };
    document.body.innerHTML = "";
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders a short chat in one pass", async () => {
    const view = mount();
    const messages = chat("s", 3);
    await view.render(list(messages, "s"));
    expect(mountedIds(view.container)).toEqual(messages.map((message) => message.id));
    await view.unmount();
  });

  it("shows the newest turns first and then adds every older turn above, without re-rendering mounted ones", async () => {
    const view = mount();
    const messages = chat("a", 31);
    await view.render(list(messages, "a"));
    const first = mountedIds(view.container);
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThan(messages.length);
    // 新しい側がそろっている（最後の発言まで、途中が抜けない）。
    expect(first).toEqual(messages.slice(messages.length - first.length).map((message) => message.id));
    expect(first[0]).toMatch(/-u\d+$/);

    for (let i = 0; i < 100 && mountedIds(view.container).length < messages.length; i += 1) {
      await act(async () => { vi.advanceTimersByTime(120); });
    }
    expect(mountedIds(view.container)).toEqual(messages.map((message) => message.id));
    // いちど組み立てた発言は描き直さない。
    for (const id of first) expect(messageRenders.get(id ?? "")).toBe(1);
    await view.unmount();
  });

  it("starts again from the newest turns of another chat and never shows the previous chat", async () => {
    const view = mount();
    const a = chat("a", 31);
    const b = chat("b", 31);
    await view.render(list(a, "a"));
    await view.render(list(b, "b"));
    const ids = mountedIds(view.container);
    expect(ids.every((id) => id?.startsWith("b-"))).toBe(true);
    expect(ids.length).toBeLessThan(b.length);
    expect(ids.at(-1)).toBe(b.at(-1)!.id);
    await view.unmount();
  });

  it("mounts progressively when a session transitions from empty to loaded messages", async () => {
    const view = mount();
    const messages = chat("cold", 31);
    await view.render(list([], "cold"));
    expect(mountedIds(view.container)).toEqual([]);
    await view.render(list(messages, "cold"));
    const first = mountedIds(view.container);
    expect(first.length).toBeGreaterThan(1);
    expect(first.length).toBeLessThan(messages.length);
    expect(first.at(-1)).toBe(messages.at(-1)!.id);
    await view.unmount();
  });

  it("mounts the whole history at once when find in chat asks for it and never shrinks on a queued backfill step", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const origMessageChannel = globalThis.MessageChannel;
    const portCallbacks: (() => void)[] = [];
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
    globalThis.MessageChannel = class {
      port1 = { onmessage: null as (() => void) | null };
      port2 = {
        postMessage: () => {
          const fn = this.port1.onmessage;
          if (fn) portCallbacks.push(fn);
        },
      };
    } as unknown as typeof MessageChannel;
    try {
      const view = mount();
      const messages = chat("f", 31);
      await view.render(list(messages, "f"));
      expect(mountedIds(view.container).length).toBeLessThan(messages.length);
      // 次の backfill step の MessageChannel までは積まれた状態にする（まだ走らせない）。
      rafQueue.splice(0).forEach((cb) => cb(16));
      expect(portCallbacks.length).toBeGreaterThan(0);
      // その状態で Find in chat が全部を要求し、直後に古い step のコールバックが走っても件数が戻らないこと。
      await act(async () => {
        requestChatHistory();
        portCallbacks.splice(0).forEach((fn) => fn());
      });
      expect(mountedIds(view.container)).toEqual(messages.map((message) => message.id));
      await view.unmount();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      globalThis.MessageChannel = origMessageChannel;
    }
  });

  it("mounts down to the turn a search result points at", async () => {
    const view = mount();
    const messages = chat("r", 31);
    await view.render(list(messages, "r"));
    await act(async () => { requestChatHistory("r-a10"); });
    const ids = mountedIds(view.container);
    // 質問と一緒に出し、それより新しい発言はすべてある。
    expect(ids[0]).toBe("r-u10");
    expect(ids).toEqual(messages.slice(20).map((message) => message.id));
    await view.unmount();
  });

  it("keeps a search target for a chat whose list appears later", async () => {
    const view = mount();
    const messages = chat("p", 31);
    requestChatHistory("p-u3");
    await view.render(list(messages, "p"));
    expect(mountedIds(view.container)[0]).toBe("p-u3");
    await view.unmount();
  });

  it("mounts everything before the browser's find opens", async () => {
    const view = mount();
    const messages = chat("k", 31);
    await view.render(list(messages, "k"));
    await act(async () => {
      const event = Object.assign(new windowRef.Event("keydown"), { ctrlKey: true, metaKey: false, altKey: false, key: "f", code: "KeyF" });
      windowRef.dispatchEvent(event);
    });
    expect(mountedIds(view.container)).toEqual(messages.map((message) => message.id));
    await view.unmount();
  });

  it("disables the edit buttons while busy without re-rendering any message", async () => {
    const view = mount();
    const messages = chat("e", 3);
    await view.render(list(messages, "e", false));
    const buttons = () => [...view.container.querySelectorAll<HTMLButtonElement>(".edit-probe")];
    expect(buttons().every((button) => !button.disabled)).toBe(true);
    const before = new Map(messageRenders);

    await view.render(list(messages, "e", true));
    expect(buttons().length).toBe(3);
    expect(buttons().every((button) => button.disabled)).toBe(true);
    await view.render(list(messages, "e", false));
    expect(buttons().every((button) => !button.disabled)).toBe(true);
    expect(messageRenders).toEqual(before);
    await view.unmount();
  });
});
