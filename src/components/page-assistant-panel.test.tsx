import type { ReactNode } from "react";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/types/chat";

// ページの AI アシスタントの殻（page-assistant.tsx）と本体（page-assistant-panel.tsx）を実物で組み合わせ、
// 控え（page-assistant-cache.ts）から先に見せる会話と、送り先の決まり（page-assistant-target.ts）を確かめる。
// 送り先の決まり：送信は、サーバーがこのページについて確かめた会話（または新しい会話）にだけ届く。確かめる前に押した送信は預かり、
// 預けたときに画面に出ていた会話がそのまま確かめられたときだけ送る。画面が別の会話に替わったら送らない（本文は入力欄に残る）。
// 重い部品（回答の表示・添付・モデル選択など）は差し替え、サーバーへの読み書きはテストが 1 本ずつ答える。

vi.mock("@/lib/note-edit-bridge", () => ({ setAiPanelOpen: () => {} }));
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => key, tag: "en", dir: "ltr", locale: "en" }),
  useT: () => (key: string) => key,
}));
vi.mock("@/components/app-icon", () => ({ AppIcon: () => null }));
vi.mock("@/components/assistant-markdown", () => ({ ANSWER_RESIZED_EVENT: "notefable:answer-resized" }));
vi.mock("@/components/assistant-markdown-body", () => ({ AssistantMarkdownBody: () => null }));
const mockUploadChatFile = vi.hoisted(() => vi.fn(async () => ({ ticket: "ticket", path: "upload" })));
const mockCleanupClientUploads = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/components/attach-page-dialog", () => ({ AttachPageDialog: () => null }));
vi.mock("@/components/attach-sheet", () => ({
  AttachMenu: ({ onFilesChange, onAttachPages }: { onFilesChange?: (event: { target: { files: FileList | File[] | null; value: string } }) => void; onAttachPages?: () => void }) => (
    <>
      <input data-testid="assistant-file-input" type="file" onChange={(event) => onFilesChange?.(event)} />
      <button type="button" data-testid="assistant-attach-pages" onClick={() => onAttachPages?.()} />
    </>
  ),
}));
vi.mock("@/components/chat-message", () => ({
  ChatMessage: ({ message, renderAnswerActions }: { message: Message; renderAnswerActions?: (message: Message) => ReactNode }) =>
    <><p data-testid="message" data-role={message.role}>{message.content}</p>{renderAnswerActions?.(message)}</>,
}));
vi.mock("@/components/file-attachment", () => ({ FileTypeBadge: () => null, UploadProgressRing: () => null }));
vi.mock("@/components/model-controls", () => ({ ModelSelect: () => null }));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({ getModelOption: () => ({ supportsImageInput: false, provider: "openai" }) }),
}));
vi.mock("@/components/guest-limit-prompt", () => ({ GuestLimitPrompt: () => null, StorageLimitPrompt: () => null, UpgradePrompt: () => null }));
vi.mock("@/components/note-icon", () => ({ NoteIcon: () => null }));
vi.mock("@/components/page-kind-icon", () => ({ PageKindIcon: () => null }));
vi.mock("@/components/page-proposal", async () => {
  const { createContext } = await import("react");
  return { ProposalHostContext: createContext(null) };
});
vi.mock("@/lib/native-bridge", () => ({
  ensureNativeAiConsent: async () => true,
  nativeCanOpenPage: () => false,
  nativeCanShowSlidesWizard: () => false,
  nativeCanShowStorageLimit: () => false,
  nativeCanShowUsageLimit: () => false,
  postToNative: () => false,
}));
vi.mock("@/lib/draw-diagram-jobs", () => ({ drawNoteDiagram: () => {} }));
vi.mock("@/lib/slides-wizard-jobs", () => ({ openSlidesWizard: () => {} }));
vi.mock("@/lib/lazy-dialogs", () => ({
  AI_CREATION_INTENT_HANDLERS: {},
  LazyAttachPageDialog: ({ onAttach, onClose }: { onAttach: (pages: Array<{ id: string; title: string; kind: string; icon: null }>) => void; onClose: () => void }) => (
    <div data-testid="assistant-page-dialog">
      <button type="button" data-testid="assistant-pick-page" onClick={() => { onAttach([{ id: "ref-A", title: "Ref Page A", kind: "note", icon: null }]); onClose(); }}>Pick Ref A</button>
    </div>
  ),
}));
vi.mock("@/lib/client-chat-upload", () => ({
  cleanupClientUploads: mockCleanupClientUploads,
  uploadChatFile: mockUploadChatFile,
  uploadOptionalChatFile: async () => null,
}));

type Pending = { url: string; init?: RequestInit; answered: boolean; resolve: (response: Response) => void };

const chat = (id: string, title = id) => ({ id, title, updatedAt: "2026-12-10T00:00:00.000Z" });
const conversation = (text: string): Message[] => [
  { id: `${text}-q`, role: "USER", content: text },
  { id: `${text}-a`, role: "ASSISTANT", content: `answer: ${text}` },
];

// 本体は大きく、初めて読み込むとき（変換）に時間がかかる。全部のテストを並べて走らせると 5 秒の既定では足りないことがある。
describe("page assistant conversations", { timeout: 30_000 }, () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let win: Window;
  let doc: Document;
  let activeEl: HTMLElement;
  let requests: Pending[];
  let touchPrimary = false;
  let session: Map<string, string>;
  let local: Map<string, string>;
  // 見張っている要素ごとの IntersectionObserver の知らせ先。
  let observers: Array<{ callback: IntersectionObserverCallback; elements: Set<Element>; disconnected: boolean }>;

  function makeEvent(type: string, init?: EventInit) {
    const WinEvent = (win as unknown as { Event: typeof Event }).Event;
    return new WinEvent(type, init);
  }

  function storage(map: () => Map<string, string>) {
    return {
      getItem: (key: string) => map().get(key) ?? null,
      setItem: (key: string, value: string) => { map().set(key, String(value)); },
      removeItem: (key: string) => { map().delete(key); },
      clear: () => map().clear(),
      key: () => null,
      get length() { return map().size; },
    };
  }

  beforeAll(async () => {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    win = dom.window as unknown as Window;
    doc = dom.document as unknown as Document;
    activeEl = doc.body as unknown as HTMLElement;
    session = new Map();
    local = new Map();
    Object.defineProperty(win, "history", {
      value: { state: null, length: 1, pushState: () => {}, replaceState: () => {}, back: () => {} },
      configurable: true,
    });
    Object.defineProperty(win, "location", { value: { origin: "https://app.notefable.test", href: "https://app.notefable.test/en/app", reload: () => {} }, configurable: true });
    Object.defineProperty(win, "sessionStorage", { value: storage(() => session), configurable: true });
    Object.defineProperty(win, "localStorage", { value: storage(() => local), configurable: true });
    Object.defineProperty(win, "matchMedia", {
      value: (query: string) => ({
        matches: query.includes("hover: none") ? touchPrimary : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
      configurable: true,
    });
    Object.defineProperty(doc, "readyState", { value: "loading", configurable: true });
    // react-dom は読み込み時に「input イベントがあるか」を document で調べる。無いと古いブラウザ向けの道（attachEvent）を通るので、あると知らせる。
    Object.defineProperty(doc, "oninput", { value: null, writable: true, configurable: true });
    Object.defineProperty(doc, "activeElement", { get: () => activeEl, configurable: true });
    Object.defineProperty(doc.documentElement, "clientWidth", { value: 1280, configurable: true });
    Object.defineProperty(doc.documentElement, "clientHeight", { value: 800, configurable: true });
    const proto = dom.window.HTMLElement.prototype as unknown as { focus?: () => void; setPointerCapture?: () => void };
    proto.focus = function focus() { activeEl = this as unknown as HTMLElement; };
    proto.setPointerCapture = () => {};

    vi.stubGlobal("window", win);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("getComputedStyle", () => ({ fontSize: "16px" }));
    vi.stubGlobal("navigator", { userAgent: "", onLine: true, connection: { saveData: false } });
    vi.stubGlobal("IntersectionObserver", class {
      private readonly entry: { callback: IntersectionObserverCallback; elements: Set<Element>; disconnected: boolean };
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, elements: new Set(), disconnected: false };
        observers.push(this.entry);
      }
      observe(element: Element) { this.entry.elements.add(element); }
      unobserve(element: Element) { this.entry.elements.delete(element); }
      disconnect() { this.entry.disconnected = true; this.entry.elements.clear(); }
      takeRecords() { return []; }
    });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
      requests.push({ url: String(url), init, answered: false, resolve });
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

    ({ act } = await import("react"));
    ({ createRoot } = await import("react-dom/client"));
    // 殻と本体を一度読み込んでおく（変換を済ませる。各テストでは読み直すだけなので速い）。
    await import("./page-assistant");
    await import("./page-assistant-panel");
  }, 120_000);

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.resetModules();
    mockUploadChatFile.mockClear();
    mockCleanupClientUploads.mockClear();
    doc.body.innerHTML = "";
    activeEl = doc.body as unknown as HTMLElement;
    requests = [];
    observers = [];
    touchPrimary = false;
    session.clear();
    local.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function flush() {
    await act(async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  }

  // まだ答えていない、URL に match を含む最初の要求に答える。
  async function answer(match: string, body: unknown, status = 200) {
    const request = requests.find((item) => !item.answered && item.url.includes(match));
    if (!request) throw new Error(`no pending request for ${match}; pending: ${pendingUrls().join(", ")}`);
    request.answered = true;
    request.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
    await flush();
  }

  function pendingUrls() {
    return requests.filter((item) => !item.answered).map((item) => item.url);
  }

  function chatRequests() {
    return requests.filter((item) => item.url === "/api/chat").map((item) => {
      const body = item.init?.body as FormData;
      return { sessionId: body.get("sessionId"), message: body.get("message") };
    });
  }

  async function mount(node: ReactNode) {
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => { root.render(node); });
    return {
      container,
      rerender: async (next: ReactNode) => { await act(async () => { root.render(next); }); },
      unmount: async () => {
        await act(async () => { root.unmount(); });
        container.remove();
      },
    };
  }

  const baseProps = { pageId: "page-1", pageTitle: "Notes", model: "gpt", reasoning: "medium", flush: async () => true };

  // 殻と本体（読み込み済み）と控えを、このテストのモジュールとして用意する。
  async function setup() {
    const shell = await import("./page-assistant");
    const cache = await import("@/lib/page-assistant-cache");
    const dialogCache = await import("@/lib/dialog-cache");
    await shell.preloadPageAssistantPanel();
    return { ...shell, cache, dialogCache };
  }

  // サーバーの応答で控えを作っておく（先読みや前に開いたときの分）。
  async function seed(cache: typeof import("@/lib/page-assistant-cache"), chats: ReturnType<typeof chat>[], messages: Record<string, Message[]>) {
    const list = cache.fetchNoteChats("page-1");
    await answer("/api/sessions?noteId=page-1", { sessions: chats });
    await list;
    for (const [id, rows] of Object.entries(messages)) {
      const loaded = cache.fetchSessionMessages(id);
      await answer(`/api/sessions/${id}/messages`, { messages: rows });
      await loaded;
    }
    requests = [];
  }

  const fab = (root: ParentNode) => root.querySelector<HTMLButtonElement>(".note-ai-fab")!;
  const messageTexts = () => Array.from(doc.querySelectorAll('[data-testid="message"]')).map((node) => node.textContent);
  const textarea = () => doc.querySelector<HTMLTextAreaElement>(".note-ai-input")!;
  const sendButton = () => doc.querySelector<HTMLButtonElement>(".note-ai-send")!;
  const title = () => doc.querySelector(".note-ai-title")?.textContent;

  async function click(element: Element) {
    await act(async () => { (element as HTMLElement).click(); });
    await flush();
  }

  // 入力欄に打ち込む（React の onChange を通す）。
  async function type(text: string) {
    const input = textarea();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
      setter?.call(input, text);
      input.dispatchEvent(makeEvent("input", { bubbles: true }));
    });
  }

  // 入力欄に打ち込み、Enter で送る。
  async function typeAndEnter(text: string) {
    const input = textarea();
    await type(text);
    await act(async () => {
      const event = makeEvent("keydown", { bubbles: true, cancelable: true });
      Object.defineProperties(event, { key: { value: "Enter" }, shiftKey: { value: false }, isComposing: { value: false }, keyCode: { value: 13 } });
      input.dispatchEvent(event);
    });
    await flush();
  }

  function setVisible(element: Element, visible: boolean) {
    for (const observer of observers) {
      if (observer.disconnected || !observer.elements.has(element)) continue;
      observer.callback([{ isIntersecting: visible, target: element } as unknown as IntersectionObserverEntry], observer as unknown as IntersectionObserver);
    }
  }

  const replyId = "cmgx9k2a00001abcd1234efgh";
  const insertButton = () => doc.querySelector<HTMLButtonElement>(".note-answer-insert");
  const copyButton = () => doc.querySelector<HTMLButtonElement>('[aria-label="Copy answer"]');
  const savedAnswer: Message = { id: replyId, role: "ASSISTANT", content: "# My answer" };

  it.each([true, false])("copies and inserts only a restored partial answer with its source (embedded: %s)", async (embedded) => {
    const { PageAssistant } = await setup();
    const noteEditor = { pageId: "page-1", capture: vi.fn(), insert: vi.fn(() => true) };
    const mounted = await mount(<PageAssistant {...baseProps} embedded={embedded} noteEditor={noteEditor} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [chat("s1")] });
    const markdown = "# 🦉\n\nSee [Docs](<https://example.org/a>)";
    const failure = { kind: "failure", id: "request-failure", offset: markdown.length + 2, detail: "Stream ended." };
    const error = "Request failed: " + failure.detail;
    await answer("/s1/messages", { messages: [
      { ...savedAnswer, content: markdown + "\n\n" + error, activity: [failure] },
      { ...savedAnswer, id: replyId + "a", content: error, activity: [{ ...failure, offset: 0 }] },
    ] });
    expect(doc.querySelectorAll(".note-answer-insert")).toHaveLength(1);
    expect(doc.querySelectorAll('[aria-label="Copy answer"]')).toHaveLength(1);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      await click(copyButton()!);
      expect(writeText).toHaveBeenCalledWith(markdown);
    } finally { Reflect.deleteProperty(navigator, "clipboard"); }
    await act(async () => {
      insertButton()!.click();
      await import("@/lib/answer-export");
    });
    expect(noteEditor.insert).toHaveBeenCalledTimes(1);
    const inserted = JSON.stringify(noteEditor.insert.mock.calls);
    expect(inserted).toContain("🦉");
    expect(inserted).toContain("https://example.org/a");
    expect(inserted).toContain("https://app.notefable.test/c/s1?message=" + replyId);
    expect(inserted).not.toContain(error);
    await mounted.unmount();
  });

  it("only allows ordinary confirmed note replies, keeps copy while locked, and cancels a pending insert across identities", async () => {
    const { PageAssistant, cache, dialogCache } = await setup();
    const noteEditor = { pageId: "page-1", capture: vi.fn(), insert: vi.fn(() => true) };
    const rows = [
      savedAnswer,
      { ...savedAnswer, id: crypto.randomUUID() },
      { ...savedAnswer, id: replyId + "a", failed: true },
      { ...savedAnswer, id: replyId + "b", content: " ", generatedImages: [{}] },
      { ...savedAnswer, id: replyId + "c", activity: [{ kind: "failure" }] },
      { ...savedAnswer, id: replyId + "d", activity: [{ kind: "create_proposal" }] },
      { ...savedAnswer, id: replyId + "e", proposals: [{ id: "proposal" }] },
      { ...savedAnswer, id: replyId + "f", content: "![Diagram](/api/attachments/a/image)" },
    ] as Message[];
    await seed(cache, [chat("s1")], { s1: rows });
    const mounted = await mount(<PageAssistant {...baseProps} noteEditor={noteEditor} />);
    await click(fab(mounted.container));
    expect(textarea().getAttribute("placeholder")).toBe("Ask a question or edit this note…");
    expect(insertButton()).toBeNull();
    await answer("?noteId=", { sessions: [chat("s1")] });
    await answer("/s1/messages", { messages: rows });
    expect(doc.querySelectorAll(".note-answer-insert")).toHaveLength(1);
    expect(doc.querySelectorAll('[aria-label="Copy answer"]')).toHaveLength(1);
    await mounted.rerender(<PageAssistant {...baseProps} pageLocked noteEditor={noteEditor} />);
    expect(textarea().getAttribute("placeholder")).toBe("Ask AI about this note");
    expect(insertButton()).toBeNull();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    try {
      await click(copyButton()!);
      expect(writeText).toHaveBeenCalledWith(savedAnswer.content);
    } finally { Reflect.deleteProperty(navigator, "clipboard"); }
    await mounted.rerender(<PageAssistant {...baseProps} noteEditor={{ ...noteEditor, pageId: "other" }} />);
    expect(insertButton()).toBeNull();
    await mounted.rerender(<PageAssistant {...baseProps} pageKind="whiteboard" noteEditor={noteEditor} />);
    expect(insertButton()).toBeNull();
    expect(copyButton()).toBeNull();
    await mounted.rerender(<PageAssistant {...baseProps} noteEditor={noteEditor} />);
    await act(async () => {
      insertButton()!.click();
      dialogCache.clearDialogCaches();
      await import("@/lib/answer-export");
    });
    expect(noteEditor.insert).not.toHaveBeenCalled();
    expect(insertButton()).toBeNull();
    await mounted.unmount();
  });

  it.each(["inactive", "proposal", "partial"])("never inserts a %s reply even if it has text and no activity card", async (reason) => {
    const { PageAssistant } = await setup();
    const noteEditor = { pageId: "page-1", capture: vi.fn(), insert: vi.fn(() => true) };
    const mounted = await mount(<PageAssistant {...baseProps} noteEditor={noteEditor} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter("explain");
    const done = { sessionId: "s1", userMessageId: "user", assistantMessageId: replyId, parentId: "root",
      active: reason !== "inactive", proposals: reason === "proposal" ? 1 : 0, title: "Plan", updatedAt: chat("s1").updatedAt };
    await act(async () => {
      const events = 'data: "Answer"\n\n' + (reason === "partial" ? "" : "data: " + JSON.stringify({ done }) + "\n\n");
      requests.find((request) => request.url === "/api/chat")!.resolve(new Response(events, { headers: { "X-Session-Id": "s1" } }));
    });
    expect(messageTexts()).toContain("Answer");
    expect(insertButton()).toBeNull();
    await mounted.unmount();
  });

  it.each([true, false])("inserts a completed reply once at the original selection and closes the panel (embedded: %s)", async (embedded) => {
    const { PageAssistant } = await setup();
    const anchor = { id: "b", type: "paragraph", children: [] };
    const noteEditor = { pageId: "page-1", capture: vi.fn(() => anchor), insert: vi.fn(() => true) };
    const mounted = await mount(<PageAssistant {...baseProps} embedded={embedded} noteEditor={noteEditor} selection={{ text: "Q", ids: ["a", "b"] }} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter("explain");
    expect(noteEditor.capture).toHaveBeenCalledWith(["a", "b"]);
    expect(insertButton()).toBeNull();
    const done = { sessionId: "s1", userMessageId: "user", assistantMessageId: replyId, parentId: "root",
      active: true, versions: false, attachments: false, proposals: 0, title: "Plan", updatedAt: chat("s1").updatedAt };
    await act(async () => {
      requests.find((request) => request.url === "/api/chat")!.resolve(new Response(
        'data: "# Heading"\n\ndata: ' + JSON.stringify({ done }) + '\n\n', { headers: { "X-Session-Id": "s1" } },
      ));
    });
    const insert = insertButton()!;
    expect(insert.textContent).toBe("Insert into note");
    await act(async () => {
      insert.click();
      insert.click();
      await import("@/lib/answer-export");
    });
    expect(noteEditor.insert).toHaveBeenCalledTimes(1);
    expect(noteEditor.insert).toHaveBeenCalledWith([
      expect.objectContaining({ type: "heading" }), expect.objectContaining({ type: "divider" }),
      expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ href: "https://app.notefable.test/c/s1?message=" + replyId })]) }),
    ], anchor, !embedded);
    expect(chatRequests()).toHaveLength(1);
    expect(requests.some(({ url }) => url.includes("/api/pages"))).toBe(false);
    expect(doc.querySelector(".note-ai-panel")).toBeNull();
    expect(fab(mounted.container).getAttribute("aria-expanded")).toBe("false");
    await mounted.unmount();
  });

  it.each([true, false])("follows a delayed answer only if the reader stayed at the bottom (%s)", async (follow) => {
    const loader = await import("@/lib/assistant-markdown-loader");
    loader.setAssistantMarkdownImporterForTests(() => new Promise(() => {}));
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("cached question") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    const list = doc.querySelector<HTMLElement>(".note-ai-list")!;
    Object.defineProperties(list, {
      clientHeight: { value: 200 },
      scrollHeight: { get: () => loader.getAssistantMarkdownStatus() === "loading" ? 500 : 1500 },
    });
    list.scrollTop = follow ? 300 : 20;
    await act(async () => { list.dispatchEvent(makeEvent("scroll", { bubbles: false })); });
    expect(loader.getAssistantMarkdownStatus()).toBe("loading");
    await act(async () => { loader.provideAssistantMarkdownBody(() => null); });
    // linkedom stores the assigned scrollTop without clamping it to the viewport.
    expect(list.scrollTop).toBe(follow ? 1500 : 20);
    await mounted.unmount();
  });

  it("shows the cached latest conversation on the first open, and sends a message pressed meanwhile once the server confirmed that conversation", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1", "Plan")], { s1: conversation("cached question") });
    const mounted = await mount(<PageAssistant {...baseProps} />);

    await click(fab(mounted.container));
    expect(messageTexts()).toEqual(["cached question", "answer: cached question"]);
    expect(doc.body.textContent).not.toContain("Loading…");
    expect(title()).toBe("Plan");
    // 一覧と直近の会話を並べて取り直す。
    expect(pendingUrls().sort()).toEqual(["/api/sessions/s1/messages", "/api/sessions?noteId=page-1"]);

    await typeAndEnter("follow up");
    expect(chatRequests()).toEqual([]);
    expect(sendButton().disabled).toBe(true);
    expect(textarea().value).toBe("follow up");

    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "Plan")] });
    expect(chatRequests()).toEqual([]);
    await answer("/api/sessions/s1/messages", { messages: conversation("fresh question") });
    expect(chatRequests()).toEqual([{ sessionId: "s1", message: "follow up" }]);
    expect(messageTexts().slice(0, 2)).toEqual(["fresh question", "answer: fresh question"]);
    expect(messageTexts()).toContain("follow up");
    await mounted.unmount();
  });

  it.each(["list", "messages"])("does not release a held send when Chats deletes the destination after the %s arrives", async (first) => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("cached") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("still here");
    const list = () => answer("?noteId=", { sessions: [chat("s1")] });
    const messages = () => answer("/s1/messages", { messages: conversation("stale") });
    await (first === "list" ? list() : messages());
    const event = makeEvent("notefable:note-chat-deleted");
    Object.defineProperty(event, "detail", { value: { id: "s1" } });
    await act(async () => { win.dispatchEvent(event); });
    await (first === "list" ? messages() : list());
    expect(chatRequests()).toEqual([]);
    expect(messageTexts()).toEqual([]);
    expect(textarea().value).toBe("still here");
    expect(sendButton().disabled).toBe(false);
    await mounted.unmount();
  });

  it("does not release a held new conversation send into another account even if both lists are empty", async () => {
    const { PageAssistant, cache, dialogCache } = await setup();
    await seed(cache, [], {});
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("not for the new account");
    await act(async () => { dialogCache.clearDialogCaches(); });
    await answer("?noteId=", { sessions: [] });
    if (pendingUrls().some((url) => url.includes("?noteId="))) await answer("?noteId=", { sessions: [] });
    expect(chatRequests()).toEqual([]);
    expect(textarea().value).toBe("not for the new account");
    expect(sendButton().disabled).toBe(false);
    await mounted.unmount();
  });

  it("removes already displayed content immediately on identity change", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1", "Old user")], { s1: conversation("old user text") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [chat("s1", "Old user")] });
    await answer("/s1/messages", { messages: conversation("private") });
    expect(messageTexts()).toContain("private");
    await act(async () => { cache.clearPageAssistantCache(); });
    expect(messageTexts()).toEqual([]);
    expect(title()).not.toBe("Old user");
    await mounted.unmount();
  });

  it("switches to the server's latest conversation before any send when the cached latest is stale, and keeps the typed text", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1", "Old")], { s1: conversation("old latest") });
    const mounted = await mount(<PageAssistant {...baseProps} />);

    await click(fab(mounted.container));
    expect(messageTexts()[0]).toBe("old latest");
    await typeAndEnter("question for old");
    expect(chatRequests()).toEqual([]);

    // サーバーでは、別の会話（Chats で続けた・別の端末で始めたなど）が直近になっていた。
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s2", "New"), chat("s1", "Old")] });
    expect(messageTexts()).toEqual([]);
    expect(doc.body.textContent).toContain("Loading…");
    expect(textarea().value).toBe("question for old");
    await answer("/api/sessions/s1/messages", { messages: conversation("old latest") });
    await answer("/api/sessions/s2/messages", { messages: conversation("new latest") });
    expect(messageTexts()).toEqual(["new latest", "answer: new latest"]);
    expect(title()).toBe("New");
    // 預かっていた送信は、どちらの会話にも送られていない。
    expect(chatRequests()).toEqual([]);
    expect(textarea().value).toBe("question for old");
    expect(sendButton().disabled).toBe(false);

    await typeAndEnter("question for new");
    expect(chatRequests()).toEqual([{ sessionId: "s2", message: "question for new" }]);
    await mounted.unmount();
  });

  it("switches to a cached copy of the server's latest conversation without sending what was addressed to the stale one", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1", "Old")], { s1: conversation("old latest"), s2: conversation("new latest") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("question for old");
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s2", "New"), chat("s1", "Old")] });
    expect(messageTexts()).toEqual(["new latest", "answer: new latest"]);
    // 画面が替わったので預かった送信は捨てた。替わった先もまだ確かめていないので、新しく押した送信は預かる。
    await typeAndEnter("question for new");
    expect(chatRequests()).toEqual([]);
    await answer("/api/sessions/s2/messages", { messages: conversation("new latest") });
    expect(chatRequests()).toEqual([{ sessionId: "s2", message: "question for new" }]);
    await mounted.unmount();
  });

  it("sends a message pressed on a cached empty page to a new conversation only after the server confirmed there is none", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [], {});
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    expect(doc.body.textContent).not.toContain("Loading…");
    await typeAndEnter("start something");
    expect(chatRequests()).toEqual([]);
    await answer("/api/sessions?noteId=page-1", { sessions: [] });
    expect(chatRequests()).toEqual([{ sessionId: null, message: "start something" }]);
    await mounted.unmount();
  });

  it("drops the cached view, says the conversation could not be loaded, and sends nothing when the list cannot be read", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("cached question") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("follow up");
    await answer("/api/sessions?noteId=page-1", { error: "down" }, 500);
    expect(messageTexts()).toEqual([]);
    expect(chatRequests()).toEqual([]);
    expect(textarea().value).toBe("follow up");
    // 見えていた会話が消える理由を知らせる（控えが無ければ今までどおり何も出さない）。
    expect(doc.body.textContent).toContain("Failed to load conversation.");
    await click(doc.querySelector('button[aria-label="Chats in this note"]')!);
    expect(doc.body.textContent).toContain("Could not load the history.");
    await mounted.unmount();
  });

  it.each([false, true, null])("only restores an explicitly unsaved question (turnStored=%s)", async (turnStored) => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("previous") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("previous") });
    const previous = messageTexts();
    await typeAndEnter("my question");
    const body = requests.find((item) => item.url === "/api/chat")?.init?.body as FormData;
    expect(body.get("restoreOnFailure")).toBe("1");
    await type("new text");
    await answer("/api/chat", { error: "Failed to send message.", turnStored }, 500);
    expect(textarea().value).toBe(turnStored === false ? "my question\n\nnew text" : "new text");
    if (turnStored === false) {
      expect(messageTexts()).toEqual(previous);
      expect(doc.body.textContent).toContain("Failed to send message.");
    } else {
      expect(messageTexts()).toContain("my question");
    }
    await mounted.unmount();
  });

  it("sends what the input holds when the server confirms: a text corrected while waiting goes out as corrected", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("cached question") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("fix teh intro");
    await type("fix the intro");
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("cached question") });
    expect(chatRequests()).toEqual([{ sessionId: "s1", message: "fix the intro" }]);
    expect(textarea().value).toBe("");
    await mounted.unmount();
  });

  it("sends nothing when the input was emptied while the send waited for the server", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("cached question") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await typeAndEnter("never mind");
    await type("");
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("cached question") });
    expect(chatRequests()).toEqual([]);
    expect(messageTexts()).toEqual(["cached question", "answer: cached question"]);
    await mounted.unmount();
  });

  it("keeps the quick actions unavailable until the server confirmed the cached view, as while loading", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [], {});
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    const summarize = () => Array.from(doc.querySelectorAll<HTMLButtonElement>(".note-ai-chip")).find((chip) => chip.textContent === "Summarize")!;
    expect(summarize().disabled).toBe(true);
    await answer("/api/sessions?noteId=page-1", { sessions: [] });
    expect(summarize().disabled).toBe(false);
    await mounted.unmount();
  });

  it("starts a new conversation and sends nothing when a history conversation without a copy fails to open before the first open was confirmed", async () => {
    const { PageAssistant, cache } = await setup();
    await seed(cache, [chat("s1", "First"), chat("s2", "Second")], { s1: conversation("first chat") });
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    expect(messageTexts()[0]).toBe("first chat");
    await typeAndEnter("for first");

    await click(doc.querySelector('button[aria-label="Chats in this note"]')!);
    const second = Array.from(doc.querySelectorAll<HTMLButtonElement>(".note-ai-history-item")).find((item) => item.textContent?.includes("Second"))!;
    await click(second);
    await answer("/api/sessions/s2/messages", { error: "down" }, 500);
    expect(doc.body.textContent).toContain("Failed to load conversation.");
    expect(messageTexts()).toEqual([]);
    // 止めた最初の確認の応答が遅れて届いても、何も変えない。
    for (const url of pendingUrls()) await answer(url, url.includes("noteId") ? { sessions: [chat("s1", "First"), chat("s2", "Second")] } : { messages: conversation("first chat") });
    expect(messageTexts()).toEqual([]);
    expect(chatRequests()).toEqual([]);

    // 送信は止まったままにならない：新しい会話へ送れる。
    await typeAndEnter("fresh start");
    expect(chatRequests()).toEqual([{ sessionId: null, message: "fresh start" }]);
    await mounted.unmount();
  });

  it("opens a history conversation from its prefetched copy at once and holds a send until the server confirmed it", async () => {
    const { PageAssistant } = await setup();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    expect(doc.body.textContent).toContain("Loading…");
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("first chat") });
    expect(messageTexts()[0]).toBe("first chat");

    await click(doc.querySelector('button[aria-label="Chats in this note"]')!);
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    const second = Array.from(doc.querySelectorAll<HTMLButtonElement>(".note-ai-history-item")).find((item) => item.textContent?.includes("Second"))!;
    // PC でポインターを乗せると、少し待ってから先読みする。
    await act(async () => {
      second.dispatchEvent(Object.assign(makeEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(pendingUrls()).toEqual(["/api/sessions/s2/messages"]);
    await answer("/api/sessions/s2/messages", { messages: conversation("second chat") });

    await click(second);
    expect(messageTexts()).toEqual(["second chat", "answer: second chat"]);
    expect(pendingUrls()).toEqual(["/api/sessions/s2/messages"]);
    await typeAndEnter("more on second");
    expect(chatRequests()).toEqual([]);
    await answer("/api/sessions/s2/messages", { messages: conversation("second chat") });
    expect(chatRequests()).toEqual([{ sessionId: "s2", message: "more on second" }]);
    await mounted.unmount();
  });

  it("returns to the previous conversation and sends nothing when the opened history conversation turns out deleted", async () => {
    const { PageAssistant, cache } = await setup();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("first chat") });
    const prefetched = cache.fetchSessionMessages("s2");
    await answer("/api/sessions/s2/messages", { messages: conversation("deleted chat") });
    await prefetched;

    await click(doc.querySelector('button[aria-label="Chats in this note"]')!);
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    await click(Array.from(doc.querySelectorAll(".note-ai-history-item")).find((item) => item.textContent?.includes("Second"))!);
    expect(messageTexts()[0]).toBe("deleted chat");
    await typeAndEnter("hello?");
    await answer("/api/sessions/s2/messages", { error: "not found" }, 404);
    expect(messageTexts()).toEqual(["first chat", "answer: first chat"]);
    expect(doc.body.textContent).toContain("Failed to load conversation.");
    expect(chatRequests()).toEqual([]);
    expect(textarea().value).toBe("hello?");
    expect(cache.getCachedSessionMessages("s2")).toBeNull();
    await mounted.unmount();
  });

  it("does not prefetch history conversations on a touch-first device", async () => {
    touchPrimary = true;
    const { PageAssistant } = await setup();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("first chat") });
    await click(doc.querySelector('button[aria-label="Chats in this note"]')!);
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1", "First"), chat("s2", "Second")] });
    const second = Array.from(doc.querySelectorAll<HTMLButtonElement>(".note-ai-history-item")).find((item) => item.textContent?.includes("Second"))!;
    await act(async () => {
      second.dispatchEvent(Object.assign(makeEvent("pointerover", { bubbles: true }), { pointerType: "mouse" }));
      second.dispatchEvent(makeEvent("focusin", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(pendingUrls()).toEqual([]);
    await mounted.unmount();
  });

  it("shows nothing from before an identity change: the first open loads instead", async () => {
    const { PageAssistant, cache, dialogCache } = await setup();
    await seed(cache, [chat("s1")], { s1: conversation("other account") });
    dialogCache.clearDialogCaches();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    expect(messageTexts()).toEqual([]);
    expect(doc.body.textContent).toContain("Loading…");
    expect(pendingUrls()).toEqual(["/api/sessions?noteId=page-1"]);
    await mounted.unmount();
  });

  it.each(["list", "messages"])("holds a send on reopen if a different tab deleted the conversation (%s first)", async (first) => {
    const { PageAssistant } = await setup();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [chat("s1")] });
    await answer("/s1/messages", { messages: conversation("old") });
    await click(fab(mounted.container));
    await click(fab(mounted.container));
    await typeAndEnter("do not send on delete");
    expect(chatRequests()).toEqual([]);
    const list = () => answer("?noteId=", { sessions: [] });
    const messages = () => answer("/s1/messages", { messages: conversation("before delete") });
    await (first === "list" ? list() : messages());
    expect(chatRequests()).toEqual([]);
    await (first === "list" ? messages() : list());
    expect(messageTexts()).toEqual([]);
    expect(chatRequests()).toEqual([]);
    expect(textarea().value).toBe("do not send on delete");
    expect(sendButton().disabled).toBe(false);
    await mounted.unmount();
  });

  it("re-syncs the conversation when the page shows again after split view replaced the button", async () => {
    const { PageAssistant } = await setup();
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("s1")] });
    await answer("/api/sessions/s1/messages", { messages: conversation("first chat") });
    const before = fab(mounted.container);
    await act(async () => { setVisible(before, true); });
    await click(before);
    expect(pendingUrls()).toEqual([]);

    // 分割表示で隠れて戻ると、丸いボタンは新しい要素になる。
    await mounted.rerender(<PageAssistant {...baseProps} hidden />);
    expect(fab(mounted.container)).toBeNull();
    await mounted.rerender(<PageAssistant {...baseProps} />);
    const after = fab(mounted.container);
    expect(after).not.toBe(before);

    // Chats へ行って戻ってきた（ページが隠れて、また見えた）。
    await act(async () => {
      setVisible(after, false);
      setVisible(after, true);
    });
    await flush();
    expect(pendingUrls().sort()).toEqual(["/api/sessions/s1/messages", "/api/sessions?noteId=page-1"]);
    await answer("/api/sessions/s1/messages", { messages: conversation("continued in chats") });
    await click(fab(mounted.container));
    expect(messageTexts()[0]).toBe("continued in chats");
    await mounted.unmount();
  });

  it("drops local files, attached pages, open picker and slow pastes on cross-tab identity change without re-uploading under the new account", async () => {
    const { PageAssistant } = await setup();
    const { IDENTITY_CHANGE_STORAGE_KEY } = await import("@/lib/web-identity");
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [] });

    // Attach a local file under account A -> eagerly uploaded once.
    const secretFile = new File(["account-a-secret"], "secret-a.txt", { type: "text/plain" });
    const fileInput = doc.querySelector<HTMLInputElement>('[data-testid="assistant-file-input"]')!;
    Object.defineProperty(fileInput, "files", { value: [secretFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(makeEvent("change", { bubbles: true }));
    });
    await flush();
    expect(mockUploadChatFile).toHaveBeenCalledTimes(1);
    expect(doc.body.textContent).toContain("secret-a.txt");

    // Attach a page and leave the page picker open as well.
    await click(doc.querySelector<HTMLButtonElement>('[data-testid="assistant-attach-pages"]')!);
    await click(doc.querySelector<HTMLButtonElement>('[data-testid="assistant-pick-page"]')!);
    expect(doc.body.textContent).toContain("Ref Page A");
    await click(doc.querySelector<HTMLButtonElement>('[data-testid="assistant-attach-pages"]')!);
    expect(doc.querySelector('[data-testid="assistant-page-dialog"]')).not.toBeNull();

    // Also start a slow clipboard paste under account A that resolves only after switching accounts.
    let resolvePaste!: (buf: ArrayBuffer) => void;
    const pastedFile = new File(["paste-a"], "pasted-a.txt", { type: "text/plain" });
    vi.spyOn(pastedFile, "arrayBuffer").mockReturnValue(new Promise<ArrayBuffer>((resolve) => { resolvePaste = resolve; }));
    await act(async () => {
      const pasteEvent = makeEvent("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(pasteEvent, "clipboardData", { value: { items: [], files: [pastedFile] } });
      textarea().dispatchEvent(pasteEvent);
    });

    // Cross-tab switch to account B: files, attached pages, and open picker clear immediately with ZERO re-upload.
    await act(async () => {
      local.set(IDENTITY_CHANGE_STORAGE_KEY, "account-b");
      const ev = makeEvent("storage");
      Object.defineProperty(ev, "key", { value: IDENTITY_CHANGE_STORAGE_KEY });
      win.dispatchEvent(ev);
    });
    await flush();
    expect(doc.body.textContent).not.toContain("secret-a.txt");
    expect(doc.body.textContent).not.toContain("Ref Page A");
    expect(doc.querySelector('[data-testid="assistant-page-dialog"]')).toBeNull();
    expect(mockUploadChatFile).toHaveBeenCalledTimes(1);

    // Late resolution of account A's clipboard paste must neither attach nor upload under account B.
    await act(async () => { resolvePaste(new ArrayBuffer(7)); });
    await flush();
    expect(doc.body.textContent).not.toContain("pasted-a.txt");
    expect(mockUploadChatFile).toHaveBeenCalledTimes(1);

    // Account B's fresh session list finishes loading and B can send cleanly without A's files/pages.
    await answer("/api/sessions?noteId=page-1", { sessions: [] });
    await typeAndEnter("Hello from B");
    const chats = requests.filter((req) => req.url === "/api/chat");
    expect(chats).toHaveLength(1);
    const body = chats[0].init?.body as FormData;
    expect(body.get("uploads")).toBeNull();
    expect(body.get("pages")).toBeNull();
    expect(body.get("message")).toBe("Hello from B");

    await mounted.unmount();
  });

  it("keeps only the handwritten refused question under the original page on cross-tab sign-in", async () => {
    const { PageAssistant } = await setup();
    const { IDENTITY_CHANGE_STORAGE_KEY } = await import("@/lib/web-identity");
    const { takePendingDraft, takePendingDraftSelection } = await import("@/lib/pending-draft");
    const mounted = await mount(<PageAssistant {...baseProps} selection={{ text: "private excerpt", ids: ["shape-a"] }} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter("Please summarize");
    await answer("/api/chat", { error: "Quota", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, 429);
    expect(textarea().value).toBe("Please summarize");
    await act(async () => {
      local.set(IDENTITY_CHANGE_STORAGE_KEY, "account-b");
      const event = makeEvent("storage");
      Object.defineProperty(event, "key", { value: IDENTITY_CHANGE_STORAGE_KEY });
      win.dispatchEvent(event);
    });
    await mounted.unmount();
    expect(takePendingDraft("note:page-1")).toBe("Please summarize");
    expect(takePendingDraftSelection("note:page-1")).toEqual([]);
    expect(takePendingDraft("note:other")).toBe("");
  });

  it("does not resurrect an erased question after a cancelled sign-in", async () => {
    const { PageAssistant, dialogCache } = await setup();
    const { markAuthRedirectPending } = await import("@/lib/web-identity");
    const { takePendingDraft } = await import("@/lib/pending-draft");
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter("Do not keep");
    await answer("/api/chat", { error: "Quota", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, 429);
    await act(async () => { dialogCache.clearDialogCaches(); markAuthRedirectPending(); });
    expect(textarea().value).toBe("Do not keep");
    await type("");
    await mounted.unmount();
    expect(takePendingDraft("note:page-1")).toBe("");
  });

  it("retains a new selection after the earlier sign-in attempt stayed on this page", async () => {
    const { PageAssistant, dialogCache } = await setup();
    const { takePendingDraft, takePendingDraftSelection } = await import("@/lib/pending-draft");
    const mounted = await mount(<PageAssistant {...baseProps} selection={{ text: "First", ids: ["old"] }} />);
    await click(fab(mounted.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter("Explain");
    await answer("/api/chat", { error: "Quota", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, 429);
    await act(async () => { dialogCache.clearDialogCaches(); });
    await answer("?noteId=", { sessions: [] });
    await mounted.rerender(<PageAssistant {...baseProps} selection={{ text: "Second", ids: ["new"] }} />);
    await typeAndEnter("Explain");
    await answer("/api/chat", { error: "Quota", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, 429);
    await mounted.unmount();
    expect(takePendingDraft("note:page-1")).toBe("> Second\n\nExplain");
    expect(takePendingDraftSelection("note:page-1")).toEqual(["new"]);
  });

  it.each([true, false])("strips only a generated quote on a restored refusal (selection %s)", async (selected) => {
    const { PageAssistant } = await setup();
    const { IDENTITY_CHANGE_STORAGE_KEY } = await import("@/lib/web-identity");
    const { takePendingDraft, takePendingDraftSelection } = await import("@/lib/pending-draft");
    const handwritten = selected ? "Summarize" : "> handwritten\n\nSummarize";
    const selectedText = "private excerpt";
    const first = await mount(<PageAssistant {...baseProps} selection={selected ? { text: selectedText } : null} />);
    await click(fab(first.container));
    await answer("?noteId=", { sessions: [] });
    await typeAndEnter(handwritten);
    await answer("/api/chat", { error: "Quota", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, 429);
    await first.unmount();
    const reopened = await mount(<PageAssistant {...baseProps} />);
    await flush();
    if (!textarea()) await click(fab(reopened.container));
    expect(textarea().value).toBe(selected ? "> private excerpt\n\nSummarize" : handwritten);
    await act(async () => {
      local.set(IDENTITY_CHANGE_STORAGE_KEY, "account-b");
      const event = makeEvent("storage");
      Object.defineProperty(event, "key", { value: IDENTITY_CHANGE_STORAGE_KEY });
      win.dispatchEvent(event);
    });
    await reopened.unmount();
    expect(takePendingDraft("note:page-1")).toBe(handwritten);
    expect(takePendingDraftSelection("note:page-1")).toEqual([]);
  });

  it("aborts an in-flight assistant stream on cross-tab switch and prevents late chunks or rejections from polluting the new account", async () => {
    const { PageAssistant } = await setup();
    const { IDENTITY_CHANGE_STORAGE_KEY } = await import("@/lib/web-identity");
    const { notePanelTurns } = await import("@/lib/session-turns");
    const mounted = await mount(<PageAssistant {...baseProps} />);
    await click(fab(mounted.container));
    await answer("/api/sessions?noteId=page-1", { sessions: [chat("sess-a", "A Thread")] });
    await answer("/api/sessions/sess-a/messages", { messages: conversation("old A") });

    // Start sending a message under account A.
    await typeAndEnter("Secret follow-up A");
    const reqA = requests.find((req) => req.url === "/api/chat");
    expect(reqA).toBeDefined();
    expect(notePanelTurns.has("sess-a")).toBe(true);
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const streamA = new ReadableStream<Uint8Array>({ start(c) { streamController = c; } });
    await act(async () => {
      reqA!.answered = true;
      reqA!.resolve(new Response(streamA, { status: 200, headers: { "X-Session-Id": "sess-a" } }));
    });
    await flush();

    // Cross-tab switch to account B while stream A is active.
    await act(async () => {
      local.set(IDENTITY_CHANGE_STORAGE_KEY, "account-b");
      const ev = makeEvent("storage");
      Object.defineProperty(ev, "key", { value: IDENTITY_CHANGE_STORAGE_KEY });
      win.dispatchEvent(ev);
    });
    await flush();
    expect(reqA!.init?.signal?.aborted).toBe(true);
    expect(notePanelTurns.has("sess-a")).toBe(false);
    expect(messageTexts()).toEqual([]);
    expect(title()).not.toBe("A Thread");

    // Account B loads and starts its own turn.
    await answer("/api/sessions?noteId=page-1", { sessions: [] });
    await typeAndEnter("Question from B");
    const reqB = requests.filter((req) => req.url === "/api/chat")[1];
    expect(reqB).toBeDefined();
    expect((reqB.init?.body as FormData).get("sessionId")).toBeNull();

    // Late chunks and close on A's old stream must NOT appear in B's messages or clear B's busy state.
    await act(async () => {
      streamController.enqueue(new TextEncoder().encode('data: "Leaked A reply"\n\n'));
      streamController.close();
    });
    await flush();
    expect(doc.body.textContent).not.toContain("Leaked A reply");
    expect(doc.body.textContent).not.toContain("Secret follow-up A");
    expect(doc.body.textContent).toContain("Question from B");
    expect(sendButton().disabled).toBe(true);

    await mounted.unmount();
  });
});
