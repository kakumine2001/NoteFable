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
vi.mock("@/components/i18n-provider", async () => {
  const { createTranslator } = await import("@/lib/i18n/translate");
  return { useT: () => createTranslator({}) };
});
vi.mock("@/components/models-provider", () => ({ useModels: () => ({ options: [{id:"test-model",label:"Test model"}] }) }));
vi.mock("@/components/app-icon", () => ({ AppIcon: () => null }));
// 回答の Markdown の描き手の断片。開けるまで読み込みが終わらない（読み込み中の表示を確かめる）。
let bodyGate: { ready: Promise<void>; open: () => void };
function resetBodyGate() {
  let open = () => {};
  const ready = new Promise<void>((resolve) => { open = resolve; });
  bodyGate = { ready, open };
}
resetBodyGate();
vi.mock("@/components/assistant-markdown", async () => {
  const loader = await import("@/lib/assistant-markdown-loader");
  return {
    AssistantMarkdown: ({ content }: { content: string }) => {
      markdownRenders.push(content);
      return <div className="md">{content}</div>;
    },
    useAssistantMarkdownStatus: loader.useAssistantMarkdownStatus,
  };
});
vi.mock("@/components/chat-activity", () => ({
  ChatActivity: ({ isThinking, seconds }: { isThinking: boolean; seconds: number | null }) => (
    <p className="activity">{isThinking ? `thinking ${seconds}` : `done ${seconds}`}</p>
  ),
}));
vi.mock("@/components/answer-actions", () => ({
  AnswerActions: ({ sources, content, savedPageId }: { sources?: ReactNode; content: string; savedPageId?: string }) => (
    <div className="answer-actions-mock" data-content={content} data-saved={savedPageId}>{sources}</div>
  ),
  ReportAnswerButton: ({ navigation }: { navigation?: ReactNode }) => <>{navigation}<button>Report answer</button></>,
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
let markdownLoader: typeof import("@/lib/assistant-markdown-loader");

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
  markdownLoader = await import("@/lib/assistant-markdown-loader");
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
    // 描き手は読み込み済み（読み込み中の動きは下の別の describe で確かめる）。
    markdownLoader.resetAssistantMarkdownForTests();
    markdownLoader.provideAssistantMarkdownBody(() => null);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("passes a linked page only to the usual completed answer row", async () => {
    const view = mount();
    const message = { ...earlier, savedPageId: "note-one" };
    const row = () => view.container.querySelector(".answer-actions-mock");
    await view.render(<ChatMessage message={message} sessionId="s1" isStreaming={false} thinkingSeconds={0} />);
    expect(row()?.getAttribute("data-saved")).toBe("note-one");
    await view.render(<ChatMessage message={message} isStreaming={false} thinkingSeconds={0} />);
    expect(row()).toBeNull();
    for (const hidden of [{ ...message, failed: true }, { ...message, content: "" }, { ...message, isGeneratingImage: true }]) {
      await view.render(<ChatMessage message={hidden} sessionId="s1" isStreaming={false} thinkingSeconds={0} />);
      expect(row()).toBeNull();
    }
    await view.unmount();
  });

  it("keeps report alongside the note actions only when the panel reply is finished", async () => {
    const view = mount();
    const renderAnswerActions = () => <button>Insert into note</button>;
    const show = (streaming: boolean, panel: boolean) => view.render(<ChatMessage message={earlier} isStreaming={streaming}
      thinkingSeconds={0} renderAnswerActions={panel ? renderAnswerActions : undefined} />);
    await show(true, true);
    expect(view.container.textContent).not.toContain("Insert into note");
    await show(false, true);
    expect(view.container.textContent).toContain("Insert into note");
    expect(view.container.textContent).toContain("Report answer");
    await show(false, false);
    expect(view.container.textContent).not.toContain("Insert into note");
    await view.unmount();
  });

  it("keeps the visible error but sends only the partial Markdown to answer actions, before and after reload", async () => {
    const view = mount();
    const detail = "Response stream ended before completion. Please retry.";
    const body = "# 一次函数复习\n\n🦉\n\nSources:\n- [Docs](<https://example.org/a>)";
    const content = body + "\n\nRequest failed: " + detail;
    const failure = { id: "request-failure", kind: "failure" as const, offset: body.length + 2, detail };
    const show = (message: Message) => view.render(<ChatMessage message={message} sessionId="s1" isStreaming={false} thinkingSeconds={0} />);
    const copied = () => view.container.querySelector(".answer-actions-mock")?.getAttribute("data-content");
    for (const failed of [true, undefined]) {
      await show({ ...reply, content, failed, activity: [failure] });
      expect(copied()).toBe(body);
      expect(view.container.querySelector("[data-quotable]")?.textContent).toBe("# 一次函数复习\n\n🦉");
      expect(view.container.querySelectorAll(".answer-sources")).toHaveLength(1);
      expect(view.container.textContent).toContain(detail);
      await show({ ...reply, content: "Request failed: " + detail, failed, activity: [{ ...failure, offset: 0 }] });
      expect(copied()).toBeUndefined();
      expect(view.container.querySelector("[data-quotable]")).toBeNull();
    }
    await show({ ...reply, content });
    expect(copied()).toBe(content);
    const code = "```js\nconsole.log(42)";
    await show({ ...reply, content: code + "\n\nRequest failed: " + detail, activity: [{ ...failure, offset: code.length + 2 }] });
    expect(view.container.querySelector(".md")?.textContent).toBe(code);
    expect(view.container.textContent).toContain(detail);
    await view.unmount();
  });

  it("moves citations into one action without changing the content used by copy and save", async () => {
    const view = mount();
    const hosts = ["one", "one", "two", "three", "four"];
    const content = "Answer.\n\nSources:\n" + hosts.map((host, i) => `- [${i}](<https://${host}.com/${i}>)`).join("\n");
    const message = { ...reply, content };
    await view.render(<ChatMessage message={message} sessionId="s1" isStreaming={false} thinkingSeconds={0} />);
    expect(view.container.querySelector(".md")?.textContent).toBe("Answer.");
    expect(view.container.querySelector(".answer-actions-mock")?.getAttribute("data-content")).toBe(content);
    expect(view.container.querySelectorAll(".answer-sources")).toHaveLength(1);
    expect(view.container.querySelector(".answer-sources")?.textContent).toContain("Sources 5");
    expect(view.container.querySelectorAll(".source-stack img")).toHaveLength(3);
    await view.render(<ChatMessage message={{ ...message, role: "USER" }} isStreaming={false} thinkingSeconds={0} />);
    expect(view.container.querySelector(".answer-sources")).toBeNull();
    expect(view.container.textContent).toContain("Sources:");
    await view.unmount();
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

  it("collapses a live text header as one unit, keeps thought steps accessible and restores on failure", async () => {
    vi.useFakeTimers();
    const view = mount();
    const show = (patch:Partial<Message>) => view.render(<ChatMessage isStreaming={!patch.failed} thinkingSeconds={3}
      message={{...reply,model:"test-model",activity:[{id:"thought",kind:"thought",text:"Thinking"}],...patch}} />);
    await show({});
    expect(view.container.textContent).toContain("Test model");
    await show({isGeneratingImage:true});
    const label = () => view.container.querySelector(".notion-role-label");
    expect(label()?.closest("[inert]")?.getAttribute("aria-hidden")).toBe("true");
    expect(label()?.textContent).toContain("Test model");
    expect(view.container.querySelector(".paper-artist")).not.toBeNull();
    expect(view.container.querySelector(".activity")?.closest("[inert]")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(260); });
    expect(label()).toBeNull();
    expect(view.container.querySelector(".activity")).not.toBeNull();
    await show({isImageTurn:true,failed:true});
    expect(label()).not.toBeNull();
    expect(label()?.closest("[inert]")).toBeNull();
    expect(view.container.textContent).not.toContain("Test model");
    await view.unmount();
  });

  it("does not flash a header on manual generation or leave a ghost on reduced-motion transitions", async () => {
    vi.stubGlobal("matchMedia", () => ({matches:true}));
    const view = mount();
    const show = (image: boolean, content = "") => view.render(
      <ChatMessage isStreaming thinkingSeconds={1} message={{...reply,model:"test-model",content,isGeneratingImage:image}} />,
    );
    await show(true);
    expect(view.container.querySelector(".notion-role-label")).toBeNull();
    expect(view.container.querySelector(".paper-artist")?.getAttribute("data-artist")).toBe("quill");
    await show(false);
    expect(view.container.textContent).toContain("Test model");
    await show(true);
    expect(view.container.querySelector(".notion-role-label")).toBeNull();
    expect(view.container.querySelector(".activity")).toBeNull();
    await show(true,"Text");
    expect(view.container.querySelector(".notion-role-label")).not.toBeNull();
    await view.unmount();
  });

  it("keeps Loop's stroke-only inner seam out of the dark silhouette", async () => {
    const { CharacterGraphic } = await import("./character-avatar");
    const { getCharacterDefinition } = await import("@/lib/characters");
    vi.stubGlobal("MutationObserver", window.MutationObserver);
    const view = mount();
    document.documentElement.dataset.theme = "dark";
    try {
      await view.render(<CharacterGraphic characterId="loop" />);
      const loop = getCharacterDefinition("loop");
      const layers = [...loop.backAccentPaths, ...loop.bodyPaths, ...loop.frontAccentPaths];
      const rims = [...view.container.querySelectorAll('[stroke="#98ABC5"]')].map(p => p.getAttribute("d"));
      expect(rims).toEqual(layers.filter(layer => layer.fill).map(layer => layer.d));
      expect(rims).not.toContain(loop.bodyPaths.find(layer => !layer.fill)?.d);
    } finally {
      delete document.documentElement.dataset.theme;
      await view.unmount();
    }
  });

  it("keeps the delivered image through history sync and retries a failed read without regenerating", async () => {
    const view = mount();
    const show = (id?: string, dataUrl = "", modelLabel?: string) => view.render(
      <ChatMessage isStreaming={!id} thinkingSeconds={0} message={{
        id: "a", role: "ASSISTANT", content: "", isGeneratingImage: !id,
        generatedImages: id ? [{ id, dataUrl, modelLabel, mimeType: "image/png" }] : [],
      }} />,
    );
    await show();
    expect(view.container.querySelector('[role="status"]')?.textContent).toBe("Generating image");
    expect(view.container.querySelector(".activity")).toBeNull();
    const inline = "data:image/png;base64,abc";
    const credit = () => view.container.querySelector("figcaption")?.textContent;
    await show("pic", inline, "Nano Banana 3");
    expect(view.container.textContent).toContain("Report answer");
    expect(credit()).toBeUndefined();
    const image = () => view.container.querySelector(".generated-image")!;
    await act(async () => { image().dispatchEvent(new window.Event("load")); });
    expect(credit()).toBe("Generated by Nano Banana 3");
    await show("pic", "/api/attachments/pic/image");
    expect(credit()).toBe("Generated by Nano Banana 3");
    expect(image().getAttribute("src")).toBe(inline);
    expect(view.container.querySelector(".generated-image-download")?.getAttribute("href")).toBe(inline);
    expect(view.container.querySelector('.paper-artist[data-turning="true"]')).not.toBeNull();
    // A legacy response can have a temporary ID. Replacing it mid-turn must not
    // hide the result behind the drawing a second time.
    await show("other", "/api/attachments/other/image");
    expect(image().getAttribute("src")).toBe("/api/attachments/other/image");
    expect(view.container.querySelector(".paper-artist")).toBeNull();
    await act(async () => { image().dispatchEvent(new window.Event("load")); });
    expect(view.container.querySelector(".paper-artist")).toBeNull();
    expect(credit()).toBeUndefined();
    vi.useFakeTimers();
    await show("missing", "/api/attachments/missing/image", "GPT Image 2.6 Flare");
    expect(image().getAttribute("src")).toBe("/api/attachments/missing/image");
    await act(async () => { image().dispatchEvent(new window.Event("error")); });
    expect(image().getAttribute("loading")).toBe("lazy");
    for (const [delay, query] of [[500, "?retry=1"], [800, "?retry=2&direct=1"]] as const) {
      expect(view.container.querySelector(".image-load-retry")).toBeNull();
      await act(async () => { vi.advanceTimersByTime(delay); });
      expect(image().getAttribute("src")).toBe("/api/attachments/missing/image" + query);
      await act(async () => { image().dispatchEvent(new window.Event("error")); });
    }
    const retry = view.container.querySelector<HTMLButtonElement>(".image-load-retry")!;
    expect(retry.textContent).toBe("Retry");
    expect(credit()).toBeUndefined();
    await act(async () => { retry.click(); });
    expect(image().getAttribute("src")).toBe("/api/attachments/missing/image?retry=3&direct=1");
    await act(async () => { image().dispatchEvent(new window.Event("load")); });
    expect(credit()).toBe("Generated by GPT Image 2.6 Flare");
    expect(view.container.querySelector(".generated-image-download")?.getAttribute("href")).toBe(image().getAttribute("src"));
    await view.unmount();
  });

  it("keeps one drawing mounted from mid-chat generation through signed and direct attempts", async () => {
    vi.useFakeTimers();
    const store = createChatStreamStore();
    const view = mount();
    const show = (message: Message) => view.render(
      <ChatStreamContext.Provider value={{ store }}>
        <ChatMessage message={message} isStreaming={message === reply} thinkingSeconds={0} live />
      </ChatStreamContext.Provider>,
    );
    await show(reply);
    await act(async () => {
      store.update("s", reply.id, () => appendLiveReply({ content: "", activity: undefined, thinkingMs: undefined }, "", [], 500, true));
    });
    const drawing = view.container.querySelector(".paper-artist");
    expect(drawing).not.toBeNull();
    expect(view.container.querySelector('.activity')?.closest('[inert]')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(260); });
    expect(view.container.querySelector(".activity")).toBeNull();
    const url = "/api/attachments/pic/image";
    await show({ ...reply, id: "saved", content: "Caption", generatedImages: [{ id: "pic", dataUrl: url, mimeType: "image/png" }] });
    expect(view.container.querySelector(".md")?.textContent).toBe("Caption");
    const image = () => view.container.querySelector(".generated-image")!;
    for (const delay of [500, 800]) {
      expect(image().getAttribute("loading")).toBe("eager");
      await act(async () => { image().dispatchEvent(new window.Event("error")); });
      await act(async () => { vi.advanceTimersByTime(delay); });
      expect(view.container.querySelector(".paper-artist")).toBe(drawing);
      expect(view.container.querySelector(".image-load-retry")).toBeNull();
    }
    await act(async () => { image().dispatchEvent(new window.Event("load")); });
    expect(drawing?.getAttribute("data-turning")).toBe("true");
    expect(view.container.querySelector(".generated-image-download")?.getAttribute("href")).toBe(url + "?retry=2&direct=1");
    await act(async () => { vi.advanceTimersByTime(900); });
    expect(view.container.querySelector(".paper-artist")).toBeNull();
    await view.unmount();
  });

  it("cancels a queued retry when a different image replaces it and picks up an already loaded image", async () => {
    vi.useFakeTimers();
    const view = mount();
    const show = (id: string) => view.render(
      <ChatMessage isStreaming={false} thinkingSeconds={0} message={{
        ...reply, generatedImages: [{ id, dataUrl: `/api/attachments/${id}/image`, mimeType: "image/png" }],
      }} />,
    );
    await show("previous");
    const image = () => view.container.querySelector(".generated-image")!;
    await act(async () => { image().dispatchEvent(new window.Event("error")); });
    const prototype = Object.getPrototypeOf(image());
    const original = Object.getOwnPropertyDescriptors(prototype);
    try {
      Object.defineProperties(prototype, {
        complete: { configurable: true, value: true },
        naturalWidth: { configurable: true, value: 512 },
      });
      await show("cached");
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(view.container.querySelector(".generated-image-download")?.getAttribute("href")).toBe("/api/attachments/cached/image");
      expect(view.container.querySelector(".paper-artist")).toBeNull();
    } finally {
      for (const key of ["complete", "naturalWidth"]) {
        if (original[key]) Object.defineProperty(prototype, key, original[key]);
        else delete prototype[key];
      }
      await view.unmount();
    }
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

describe("ChatMessage while the Markdown renderer is loading", () => {
  beforeEach(() => {
    markdownRenders.length = 0;
    resetBodyGate();
    markdownLoader.setAssistantMarkdownImporterForTests(() => bodyGate.ready.then(() => ({ AssistantMarkdownBody: () => null })));
    markdownLoader.resetAssistantMarkdownForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  const streaming = (store: ReturnType<typeof createChatStreamStore>) => (
    <ChatStreamContext.Provider value={{ store }}>
      <ChatMessage message={reply} isStreaming thinkingSeconds={0} thinkingStartedAt={9_000} live isGenerating />
    </ChatStreamContext.Provider>
  );

  it("keeps the streamed answer in the waiting state, then shows it as text once the wait runs out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const store = createChatStreamStore();
    const view = mount();
    await view.render(streaming(store));
    await act(async () => {
      store.update("s1", "a1", () => ({ content: "**Hi**", activity: undefined, thinkingMs: 1_000 }));
    });
    // 書きかけの記号は出さず、待機表示のまま（操作の行の場所も取らない）。
    expect(view.container.querySelector(".activity")?.textContent).toMatch(/^thinking /);
    expect(view.container.querySelector(".md")).toBeNull();
    expect(view.container.querySelector(".answer-actions-placeholder")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(markdownLoader.ASSISTANT_MARKDOWN_PATIENCE_MS);
    });
    expect(view.container.querySelector(".activity")).toBeNull();
    expect(view.container.querySelector(".md")?.textContent).toBe("**Hi**");
    await view.unmount();
  });

  it("keeps an answer that finished before the renderer arrived waiting too, instead of showing text and re-rendering it", async () => {
    vi.useFakeTimers();
    const view = mount();
    await view.render(<ChatMessage message={{ ...earlier, thinkingMs: 2_400 }} isStreaming={false} thinkingSeconds={0} sessionId="s1" />);
    // 数え続けず、考えた時間を出す。操作の行も本文と一緒に出す。
    expect(view.container.querySelector(".activity")?.textContent).toBe("thinking 2");
    expect(view.container.querySelector(".md")).toBeNull();
    expect(view.container.querySelector(".answer-actions-mock")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(markdownLoader.ASSISTANT_MARKDOWN_PATIENCE_MS);
    });
    expect(view.container.querySelector(".activity")).toBeNull();
    expect(view.container.querySelector(".md")?.textContent).toBe("Earlier answer");
    expect(view.container.querySelector(".answer-actions-mock")).not.toBeNull();
    await view.unmount();
  });

  it("shows the streamed answer as soon as the renderer arrives", async () => {
    const store = createChatStreamStore();
    const view = mount();
    await view.render(streaming(store));
    await act(async () => {
      store.update("s1", "a1", () => ({ content: "Hi", activity: undefined, thinkingMs: 1_000 }));
    });
    expect(view.container.querySelector(".md")).toBeNull();
    await act(async () => {
      bodyGate.open();
      await markdownLoader.ensureAssistantMarkdownForTests();
    });
    expect(markdownLoader.peekAssistantMarkdownBody()).not.toBeNull();
    expect(view.container.querySelector(".activity")).toBeNull();
    expect(view.container.querySelector(".md")?.textContent).toBe("Hi");
    expect(view.container.querySelector(".answer-actions-placeholder")).not.toBeNull();
    await view.unmount();
  });


});
