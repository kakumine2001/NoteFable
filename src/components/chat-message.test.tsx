import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { Message } from "@/types/chat";

// 生成中の回答の描き直し（届いた分は入れ物から読む）を、実際に DOM へ描いて確かめる。
// 重い部品は中身を確かめないので、描いた回数と渡された値だけを残す軽いものに替える。
const markdownRenders: string[] = [];
vi.mock("next/image", () => ({
  default: ({ alt, src, className }: { alt: string; src: string; className?: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt} src={src} className={className} />
  ),
}));
vi.mock("@/components/i18n-provider", () => ({ useT: () => (text: string) => text }));
vi.mock("@/components/models-provider", () => ({ useModels: () => ({ options: [] }) }));
vi.mock("@/components/app-icon", () => ({ AppIcon: () => null }));
vi.mock("@/components/assistant-markdown", () => ({
  AssistantMarkdown: ({ content }: { content: string }) => {
    markdownRenders.push(content);
    return <div className="md">{content}</div>;
  },
}));
vi.mock("@/components/chat-activity", () => ({
  ChatActivity: ({ isThinking, seconds }: { isThinking: boolean; seconds: number | null }) => (
    <p className="activity">{isThinking ? `thinking ${seconds}` : `done ${seconds}`}</p>
  ),
}));
vi.mock("@/components/answer-actions", () => ({
  AnswerActions: () => <div className="answer-actions-mock" />,
  ReportAnswerButton: () => null,
  isSavedMessageId: () => false,
}));
vi.mock("@/components/turn-actions", () => ({ UserMessageEditor: () => null, UserTurnActions: () => null, VersionNav: () => null }));
vi.mock("@/components/page-proposal", () => ({ PageProposal: () => null }));
vi.mock("@/components/file-attachment", () => ({ SentFileCard: () => null }));
vi.mock("@/components/image-viewer", () => ({ ImageViewer: () => null }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let ChatMessage: typeof import("./chat-message").ChatMessage;
let ChatStreamContext: typeof import("./chat-stream-context").ChatStreamContext;
let createChatStreamStore: typeof import("@/lib/chat-stream-store").createChatStreamStore;
let appendLiveReply: typeof import("@/lib/chat-stream-store").appendLiveReply;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ ChatMessage } = await import("./chat-message"));
  ({ ChatStreamContext } = await import("./chat-stream-context"));
  ({ createChatStreamStore, appendLiveReply } = await import("@/lib/chat-stream-store"));
});

const user: Message = { id: "u1", role: "USER", content: "Question" };
const earlier: Message = { id: "a0", role: "ASSISTANT", content: "Earlier answer" };
const reply: Message = { id: "a1", role: "ASSISTANT", content: "" };

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: (node: ReactNode) => act(() => root.render(node)),
    unmount: () => act(() => root.unmount()),
  };
}

describe("ChatMessage live replies", () => {
  beforeEach(() => {
    markdownRenders.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("re-renders only the live message for each streamed frame", async () => {
    const store = createChatStreamStore();
    const onLiveRender = vi.fn();
    const context = { store, onLiveRender };
    const view = mount();
    const list = (messages: Message[], live: string | null) => (
      <ChatStreamContext.Provider value={context}>
        {messages.map((message) => (
          <ChatMessage key={message.id} message={message} isStreaming={message.id === live} thinkingSeconds={0} live={message.id === live} isGenerating={message.id === live} />
        ))}
      </ChatStreamContext.Provider>
    );
    await view.render(list([user, earlier, reply], "a1"));
    expect(markdownRenders).toEqual(["Earlier answer"]);

    for (const chunk of ["Hel", "lo", " world"]) {
      await act(async () => {
        store.update("s1", "a1", (current) => appendLiveReply(current ?? { content: "", activity: undefined, thinkingMs: undefined }, chunk, [], 1200));
      });
    }
    // 古い回答は描き直さず、生成中の回答だけが届いた分で描き直される。
    expect(markdownRenders).toEqual(["Earlier answer", "Hel", "Hello", "Hello world"]);
    expect(view.container.querySelector('[data-message-id="a1"] .md')?.textContent).toBe("Hello world");
    expect(onLiveRender).toHaveBeenCalledTimes(3);

    // 終わり：届いた分を発言へ移して画面に出してから、入れ物から消す。本文は途切れずに残る。
    const committed = { ...reply, content: "Hello world", thinkingMs: 1200 };
    await view.render(list([user, earlier, committed], "a1"));
    await act(async () => {
      store.remove("s1", "a1");
    });
    await view.render(list([user, earlier, committed], null));
    expect(view.container.querySelector('[data-message-id="a1"] .md')?.textContent).toBe("Hello world");
    expect(markdownRenders.filter((content) => content !== "Hello world")).toEqual(["Earlier answer", "Hel", "Hello"]);
    // 途中経過の無い回答は、終わったら待機表示を出さない。
    expect(view.container.querySelector('[data-message-id="a1"] .activity')).toBeNull();
    expect(onLiveRender).toHaveBeenCalledTimes(3);
    await view.unmount();
  });

  it("does not read the store for messages that are not live", async () => {
    const store = createChatStreamStore();
    store.update("s1", "a0", () => ({ content: "should not show", activity: undefined, thinkingMs: undefined }));
    const view = mount();
    await view.render(
      <ChatStreamContext.Provider value={{ store }}>
        <ChatMessage message={earlier} isStreaming={false} thinkingSeconds={0} />
      </ChatStreamContext.Provider>,
    );
    expect(view.container.querySelector(".md")?.textContent).toBe("Earlier answer");
    await view.unmount();
  });

  it("counts the waiting seconds inside the message and stops once text arrives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const store = createChatStreamStore();
    const view = mount();
    const element = (
      <ChatStreamContext.Provider value={{ store }}>
        <ChatMessage message={reply} isStreaming thinkingSeconds={0} thinkingStartedAt={9_000} live isGenerating />
      </ChatStreamContext.Provider>
    );
    await view.render(element);
    expect(view.container.querySelector(".activity")?.textContent).toBe("thinking 1");
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(view.container.querySelector(".activity")?.textContent).toBe("thinking 3");
    await act(async () => {
      store.update("s1", "a1", () => ({ content: "Hi", activity: undefined, thinkingMs: 3_000 }));
    });
    // 本文が届いたら待機表示は消え、途中経過も無いので何も出さない。
    expect(view.container.querySelector(".activity")).toBeNull();
    expect(view.container.querySelector(".md")?.textContent).toBe("Hi");
    await view.unmount();
  });

  it("renders user image attachments outside the text bubble and omits the bubble for image-only messages", async () => {
    const view = mount();
    const withText: Message = {
      id: "u-img-1",
      role: "USER",
      content: "What is this?",
      attachments: [
        {
          id: "att-1",
          filename: "puppy.jpg",
          mimeType: "image/jpeg",
          size: 4096,
          dataUrl: "/api/attachments/att-1/image",
        },
      ],
    };
    await view.render(<ChatMessage message={withText} isStreaming={false} thinkingSeconds={0} />);
    const turn = view.container.querySelector('[data-message-id="u-img-1"]');
    expect(turn?.className).toContain("is-user");
    const imagesContainer = turn?.querySelector(".user-image-attachments.is-single");
    const textBubble = turn?.querySelector(".notion-user-block");
    expect(imagesContainer).not.toBeNull();
    expect(textBubble).not.toBeNull();
    // 画像は吹き出しの内側には入れない。
    expect(textBubble?.querySelector(".user-image-thumb-trigger")).toBeNull();
    expect(imagesContainer?.querySelector(".user-image-thumb-trigger.is-single")).not.toBeNull();
    expect(textBubble?.textContent).toContain("What is this?");

    // 画像のみの発言は空のテキスト吹き出しを出さない。
    const imageOnly: Message = {
      id: "u-img-2",
      role: "USER",
      content: "",
      attachments: [
        { id: "att-2", filename: "a.png", mimeType: "image/png", size: 100, dataUrl: "/api/attachments/att-2/image" },
        { id: "att-3", filename: "b.png", mimeType: "image/png", size: 100, dataUrl: "/api/attachments/att-3/image" },
      ],
    };
    await view.render(<ChatMessage message={imageOnly} isStreaming={false} thinkingSeconds={0} />);
    const imageOnlyTurn = view.container.querySelector('[data-message-id="u-img-2"]');
    expect(imageOnlyTurn?.querySelector(".user-image-attachments.is-pair")).not.toBeNull();
    expect(imageOnlyTurn?.querySelector(".notion-user-block")).toBeNull();
    await view.unmount();
  });
});
