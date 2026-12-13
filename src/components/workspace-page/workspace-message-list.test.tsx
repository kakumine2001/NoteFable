import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { Message } from "@/types/chat";

// 回答の Markdown の描き手がまだ届いていないときの一覧の動き（会話を開いた直後だけ待つ・待ちすぎない・一度出した会話は隠さない）。
const bodyGate = vi.hoisted(() => {
  let open = () => {};
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open: () => open() };
});
vi.mock("@/components/assistant-markdown-body", async () => {
  await bodyGate.ready;
  return { AssistantMarkdownBody: () => null };
});
vi.mock("@/components/chat-message", () => ({
  ChatMessage: ({ message }: { message: Message }) => <article data-message-id={message.id}>{message.content}</article>,
}));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let WorkspaceMessageList: typeof import("./workspace-message-list").WorkspaceMessageList;
let loader: typeof import("@/lib/assistant-markdown-loader");

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ WorkspaceMessageList } = await import("./workspace-message-list"));
  loader = await import("@/lib/assistant-markdown-loader");
});

const question: Message = { id: "u1", role: "USER", content: "Question" };
const answer: Message = { id: "a1", role: "ASSISTANT", content: "**Answer**" };
const waiting: Message = { id: "a1", role: "ASSISTANT", content: "" };

function list(messages: Message[], sessionId: string | null) {
  return (
    <WorkspaceMessageList
      messages={messages}
      isActiveSessionStreaming={false}
      activeStreamStartedAt={undefined}
      liveReplyId={null}
      activeSessionId={sessionId}
      activeTitle="Chat"
      turnActions={{} as never}
      rejectedEdit={null}
      activeReplyCharacterState="idle"
      isActiveSessionBusy={false}
      chatStream={{ store: undefined } as never}
    />
  );
}

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const resized = vi.fn();
  window.addEventListener(loader.ANSWER_RESIZED_EVENT, resized);
  return {
    container,
    resized,
    turns: () => [...container.querySelectorAll("article")].map((turn) => turn.getAttribute("data-message-id")),
    busy: () => container.querySelector(".chat-message-list")?.getAttribute("aria-busy") ?? null,
    render: (node: ReactNode) => act(() => root.render(node)),
    unmount: async () => {
      window.removeEventListener(loader.ANSWER_RESIZED_EVENT, resized);
      await act(() => root.unmount());
    },
  };
}

describe("WorkspaceMessageList while the Markdown renderer is loading", () => {
  beforeEach(() => {
    loader.resetAssistantMarkdownForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("does not hold a conversation without answer text, and never hides it once shown", async () => {
    const view = mount();
    // 最初の発言を送った直後：回答はまだ空なので、そのまま出す。
    await view.render(list([question, waiting], null));
    expect(view.turns()).toEqual(["u1", "a1"]);
    // 会話の ID が付き、回答が書き終わっても（描き手はまだ）、一度出した会話は隠さない。
    await view.render(list([question, waiting], "s1"));
    await view.render(list([question, answer], "s1"));
    expect(loader.peekAssistantMarkdownBody()).toBeNull();
    expect(view.turns()).toEqual(["u1", "a1"]);
    expect(view.busy()).toBeNull();
    await view.unmount();
  });

  it("does not hide a new chat when its ID arrives after the first answer text", async () => {
    const view = mount();
    await view.render(list([question, waiting], null));
    await view.render(list([question, answer], null));
    await view.render(list([question, answer], "s1"));
    expect(view.turns()).toEqual(["u1", "a1"]);
    expect(view.busy()).toBeNull();
    await view.unmount();
  });

  it("holds an opened conversation until the wait runs out, then shows it", async () => {
    vi.useFakeTimers();
    const view = mount();
    await view.render(list([question, answer], "s1"));
    expect(view.turns()).toEqual([]);
    expect(view.busy()).toBe("true");
    await act(async () => {
      vi.advanceTimersByTime(loader.ASSISTANT_MARKDOWN_PATIENCE_MS - 1);
    });
    expect(view.turns()).toEqual([]);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(view.turns()).toEqual(["u1", "a1"]);
    expect(view.busy()).toBeNull();
    expect(view.resized).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it("does not hold while offline (the renderer cannot arrive)", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    try {
      const view = mount();
      await view.render(list([question, answer], "s1"));
      expect(view.turns()).toEqual(["u1", "a1"]);
      await view.unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("holds an opened conversation only until the renderer arrives, then shows all of it in one go", async () => {
    const view = mount();
    await view.render(list([question, answer], "s1"));
    expect(view.turns()).toEqual([]);
    await act(async () => {
      bodyGate.open();
      await loader.ensureAssistantMarkdownForTests();
    });
    expect(view.turns()).toEqual(["u1", "a1"]);
    // 出した直後（画面に出る前）に、最下部を見ているなら最下部へ寄せる合図を 1 回だけ出す。
    expect(view.resized).toHaveBeenCalledTimes(1);
    // 別の会話へ移っても、描き手が揃っていれば待たない。
    await view.render(list([{ ...question, id: "u2" }, { ...answer, id: "a2" }], "s2"));
    expect(view.turns()).toEqual(["u2", "a2"]);
    expect(view.resized).toHaveBeenCalledTimes(1);
    await view.unmount();
  });
});
