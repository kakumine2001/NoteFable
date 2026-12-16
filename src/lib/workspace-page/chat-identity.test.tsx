import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Message, Session } from "@/types/chat";
import { IDENTITY_HINT_KEY } from "@/lib/early-workspace";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import { chatsTurns, notePanelTurns } from "@/lib/session-turns";
import { StorageLimitError } from "@/lib/usage-plans";

// Exercise the workspace, composer, identity gate, caches and stream reader together.
// Network responses can arrive even after the caller aborted them.
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ locale: "en", dir: "ltr", t: (key: string) => key }),
}));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({ defaultModel: "test", options: [], getModelOption: () => ({ defaultReasoning: "medium", supportsImageInput: true }) }),
}));
vi.mock("@/lib/use-note-pages", () => ({
  useNotePages: () => ({ pages: [], setPageShown: () => {}, preloadList: () => {} }),
}));
vi.mock("@/components/notes-workspace", () => ({ NotesWorkspace: () => null }));
vi.mock("@/components/notes-sidebar", () => ({ NotesSidebar: () => null }));
vi.mock("@/components/split-note-pane", () => ({ SplitNotePane: () => null }));
vi.mock("@/components/workspace-page/workspace-dialogs", () => ({ WorkspaceDialogs: () => null }));
vi.mock("@/components/account-button", () => ({ AccountLocaleSync: () => null, AccountAppIconSync: () => null }));
vi.mock("@/components/chat-recent-notes", () => ({ ChatRecentNotes: () => null }));
vi.mock("@/components/empty-conversation", () => ({ EmptyConversation: () => null, StarterPrompts: () => null }));
vi.mock("@/components/chat-icon", () => ({ ChatTitleIcon: () => null, ChatTopbarIcon: () => null }));
vi.mock("@/components/model-controls", () => ({ ModelSelect: () => null }));
vi.mock("@/components/quote-selection", () => ({ QuoteSelectionButton: () => null }));
vi.mock("@/components/voice-input-bar", () => ({ VoiceComposerActions: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/guest-limit-prompt", () => ({
  BillingReturnNotice: () => null, StorageLimitPrompt: () => "No space",
  UpgradePrompt: ({ onBeforeUpgrade }: { onBeforeUpgrade: () => void }) => <button className="upgrade" onClick={onBeforeUpgrade}>Quota</button>,
  GuestLimitPrompt: () => "Guest quota",
}));
vi.mock("@/lib/proposal-card-preload", () => ({ preloadProposalCard: () => {} }));
vi.mock("@/components/chat-sidebar", () => ({
  ChatSidebar: ({ sessions, projects }: { sessions: Session[]; projects: { name: string }[] }) =>
    <aside>{sessions.map((item) => item.title)}{projects.map((item) => item.name)}</aside>,
}));
vi.mock("@/components/workspace-page/workspace-message-list", () => ({
  WorkspaceMessageList: ({ messages, turnActions, rejectedEdit }: {
    messages: Message[];
    turnActions: { showVersion: (id: string) => void; edit: (id: string, text: string) => void };
    rejectedEdit: { text: string } | null;
  }) => <article>{JSON.stringify(messages)}
    <button className="version" onClick={() => turnActions.showVersion("q")}>Version</button>
    <button className="rewrite" onClick={() => turnActions.edit("q", "My guest rewrite")}>Rewrite</button>
    {rejectedEdit && <span className="rejected">{rejectedEdit.text}</span>}
  </article>,
}));
vi.mock("@/lib/lazy-dialogs", async (original) => ({
  ...await original<typeof import("@/lib/lazy-dialogs")>(),
  FIND_BARS_INTENT_HANDLERS: {},
  LazyAttachPageDialog: ({ onAttach, onClose }: { onAttach: (pages: object[]) => void; onClose: () => void }) =>
    <button className="picker" onClick={() => { onAttach([{ id: "noteB", title: "Memo B", kind: "note" }]); onClose(); }}>Pick B</button>,
}));
vi.mock("@/components/attach-sheet", () => ({
  AttachSheet: () => null,
  AttachMenu: ({ onToggleImageMode }: { onToggleImageMode: () => void }) =>
    <button className="image-mode" type="button" onClick={onToggleImageMode} />,
}));
vi.mock("@/components/file-attachment", () => ({
  SubscribedComposerFileCard: ({ filename, onRemove }: { filename: string; onRemove: () => void }) =>
    <button type="button" className="remove-file" onClick={onRemove}>{filename}</button>,
}));
const upload = vi.hoisted(() => vi.fn(async () => ({ ticket: "ticket", path: "upload" })));
vi.mock("@/lib/client-chat-upload", () => ({ uploadChatFile: upload, cleanupClientUploads: async () => {} }));

let act: typeof import("react").act;
let root: import("react-dom/client").Root;
let Home: typeof import("@/app/[locale]/app/page").default;
let account: string;
const posts: { body: FormData; signal: AbortSignal; resolve: (response: Response) => void }[] = [];
const held = new Map<string, Promise<Response>>();
const url = new URL("https://app.example.test/app");
const query = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const input = () => query(".notion-composer textarea") as HTMLTextAreaElement;
const text = () => document.body.textContent;
const quota = () => Response.json({ error: "B rejected", code: "usage_limit", tier: "member", kind: "chat" }, { status: 429 });

beforeAll(async () => {
  const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
  Object.defineProperty(document, "oninput", { value: null });
  Object.assign(window, {
    location: url,
    history: { state: null, replaceState: (_state: unknown, _title: string, next: URL) => { url.href = next.href; } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  });
  for (const [name, value] of Object.entries({
    window, document, HTMLElement: window.HTMLElement, Node: window.Node, CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: (): { fontSize: string } => ({ fontSize: "16px" }), requestAnimationFrame: (): number => 1, cancelAnimationFrame: () => {},
    navigator: { onLine: true, userAgent: "", connection: { saveData: true } },
  })) vi.stubGlobal(name, value);
  ({ act } = await import("react"));
  ({ default: Home } = await import("@/app/[locale]/app/page"));
}, 60000);

beforeEach(async () => {
  resetWebIdentityForTests();
  account = "B";
  held.clear();
  posts.length = 0;
  upload.mockClear();
  url.search = "?lang=en";
  const storage = new Map([["notefable:onboarding-seen", "1"]]);
  const drafts = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => drafts.get(key) ?? null,
    setItem: (key: string, value: string) => drafts.set(key, value),
    removeItem: (key: string) => drafts.delete(key),
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    if (held.has(path)) return held.get(path);
    if (path === "/api/sessions") return Response.json({ sessions: [{ id: account, title: "Chat " + account }] });
    if (path === "/api/chat-projects") return Response.json({ projects: [{ id: account, name: "Project " + account }] });
    if (path.endsWith("/messages")) return Response.json({ messages: [{ id: "q", role: "USER", content: "Saved " + account }] });
    if (path === "/api/chat" || path === "/api/images") return new Promise<Response>((resolve) => {
      posts.push({ body: init.body as FormData, signal: init.signal!, resolve });
    });
    throw new Error("Unexpected request " + path);
  }));
  const { createRoot } = await import("react-dom/client");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  chatsTurns.clear();
  notePanelTurns.clear();
});
afterAll(() => { resetWebIdentityForTests(); vi.unstubAllGlobals(); });

async function mount() {
  await act(async () => root.render(<Home />));
}
async function switchToA() {
  await act(async () => {
    account = "A";
    localStorage.setItem(IDENTITY_CHANGE_STORAGE_KEY, account);
    window.dispatchEvent(Object.assign(new window.Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
  });
}
async function submit(message: string) {
  await act(async () => {
    input().value = message;
    query("form.notion-page-column").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
}
async function attach() {
  await act(async () => query(".composer-page-button").click());
  await act(async () => query(".picker").click());
  await act(async () => {
    const file = new File(["sample"], "local.txt", { type: "text/plain" });
    query(".notion-chat-workspace").parentElement!.dispatchEvent(Object.assign(new window.Event("drop", { bubbles: true }), {
      dataTransfer: { types: ["Files"], files: [file] },
    }));
  });
}

it("detaches the saved chat, project, unsent files and open page picker before a new user can send", async () => {
  url.searchParams.set("chat", "B");
  await mount();
  expect(text()).toContain("Saved B");
  expect(text()).toContain("Project B");
  await attach();
  await act(async () => query(".composer-page-button").click());
  expect(text()).toContain("Pick B");
  const projects = Promise.withResolvers<Response>();
  held.set("/api/chat-projects", projects.promise);
  await switchToA();
  expect(text()).not.toMatch(/Saved B|Project B|Chat B|Memo B|local.txt|Pick B/);
  await act(async () => projects.resolve(Response.json({ projects: [{ id: "A", name: "Project A" }] })));
  expect(text()).toContain("Chat A");
  expect(text()).toContain("Project A");
  expect(upload).toHaveBeenCalledTimes(1);
  await submit("A's question");
  expect(posts[0].body.get("sessionId")).toBeNull();
  expect(posts[0].body.get("projectId")).toBeNull();
  expect(posts[0].body.get("pages")).toBeNull();
  expect(posts[0].body.get("uploads")).toBe("[]");
});

async function typeDraft(value: string) {
  await act(async () => {
    const element = input();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
    element.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  expect(input().value).toBe(value);
}

it.each(["", "Newer draft"])("keeps an already refused guest edit across sign-in along with %s", async (draft) => {
  url.searchParams.set("chat", "B");
  await mount();
  await act(async () => query(".rewrite").click());
  expect(posts[0].body.get("edit")).toBe("q");
  await act(async () => posts[0].resolve(Response.json(
    { error: "Daily limit reached.", code: "usage_limit", tier: "guest", kind: "chat", turnStored: false }, { status: 429 },
  )));
  expect(query(".rejected").textContent).toBe("My guest rewrite");
  if (draft) await typeDraft(draft);
  await switchToA();
  expect(input().value).toBe(draft ? "My guest rewrite\n\nNewer draft" : "My guest rewrite");
  expect(text()).not.toMatch(/Saved B|Guest quota/);
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe(input().value);
});

it("discards a late refusal and its attachments without changing new typing or displaying a limit", async () => {
  await mount();
  await attach();
  await submit("B's old question");
  expect(posts[0].body.get("pages")).toBe('["noteB"]');
  expect(posts[0].body.get("uploads")).toBe('["ticket"]');
  expect(text()).toContain("B's old question");
  await switchToA();
  expect(posts[0].signal.aborted).toBe(true);
  expect(text()).not.toMatch(/Memo B|local.txt|B's old question/);
  await typeDraft("A typing");
  await act(async () => posts[0].resolve(quota()));
  expect(input().value).toBe("A typing");
  expect(text()).not.toMatch(/B rejected|Quota|Memo B|local.txt/);
  expect(upload).toHaveBeenCalledTimes(1);
});

it("still restores same-account rejections and fresh typing but drops files and errors at the next switch", async () => {
  await mount();
  await attach();
  await submit("My question");
  await typeDraft("and more");
  await act(async () => posts[0].resolve(quota()));
  expect(input().value).toBe("My question\n\nand more");
  expect(text()).toMatch(/Quota/);
  expect(text()).toContain("Memo B");
  expect(upload).toHaveBeenCalledTimes(2);
  await switchToA();
  expect(input().value).toBe("My question\n\nand more");
  expect(text()).not.toMatch(/B rejected|Quota|Memo B|local.txt/);
  expect(upload).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe("My question\n\nand more");
  await typeDraft("");
  await typeDraft("New private draft");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBeNull();
});

it("keeps a rewrite through a second refusal even when the error is no longer quota related", async () => {
  url.searchParams.set("chat", "B");
  await mount();
  await act(async () => query(".rewrite").click());
  await act(async () => posts[0].resolve(quota()));
  expect(query(".rejected").textContent).toBe("My guest rewrite");
  await act(async () => query(".rewrite").click());
  await act(async () => posts[1].resolve(Response.json({ error: "Not accepted", turnStored: false }, { status: 400 })));
  expect(query(".rejected").textContent).toBe("My guest rewrite");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe("My guest rewrite");
});

it("retires an explicit checkout backup if checkout is cancelled and the replacement is erased", async () => {
  await mount();
  await submit("First attempt");
  await act(async () => posts[0].resolve(quota()));
  await typeDraft("");
  await typeDraft("Replacement");
  await act(async () => query(".upgrade").click());
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe("Replacement");
  await typeDraft("");
  await typeDraft("Unrelated");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBeNull();
});

it("stops carrying drafts over after a refused message has been resubmitted", async () => {
  await mount();
  await submit("Please try again");
  await act(async () => posts[0].resolve(quota()));
  await switchToA();
  expect(input().value).toBe("Please try again");
  window.dispatchEvent(new window.Event("pagehide"));
  await submit(input().value);
  await act(async () => posts[1].resolve(new Response('data: {"type":"done"}\n\n', { headers: { "X-Session-Id": "A" } })));
  await typeDraft("Unrelated private text");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBeNull();
});

it.each(["chat", "image"])("never adopts a late %s id, even if a new send is running", async (kind) => {
  await mount();
  if (kind === "image") await act(async () => query(".image-mode").click());
  await submit("B private");
  await switchToA();
  expect(query(".image-mode-chip")).toBeNull();
  await submit("A private");
  expect(posts[1].body.get("message")).toBe("A private");
  expect(posts[1].body.get("sessionId")).toBeNull();
  await act(async () => posts[0].resolve(kind === "chat"
    ? new Response('data: "Old reply"\n\n', { headers: { "X-Session-Id": "successB" } })
    : Response.json({ sessionId: "successB", image: { id: "i", dataUrl: "private.png" } })));
  expect(url.search).toBe("?lang=en");
  expect(text()).not.toMatch(/B private|Old reply|private.png/);
  expect(text()).toContain("A private");
  expect(query('[aria-label="Stop generating"]')).toBeTruthy();
  expect(chatsTurns.size).toBe(1);
  await submit("duplicate");
  expect(posts).toHaveLength(2);
});

it("abandons an accepted stream, including its URL and late history refreshes", async () => {
  await mount();
  await submit("stream B");
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  await act(async () => posts[0].resolve(new Response(stream, { headers: { "X-Session-Id": "streamB" } })));
  expect(url.searchParams.get("chat")).toBe("streamB");
  expect(chatsTurns.has("streamB")).toBe(true);
  await switchToA();
  expect(url.search).toBe("?lang=en");
  const calls = vi.mocked(fetch).mock.calls.length;
  await act(async () => {
    // A stale event must not trigger the proposal reader's page refresh either.
    const activity = { type: "proposal", status: "applied", autoApplied: true, id: "late", pageId: "noteB" };
    controller.enqueue(new TextEncoder().encode(`data: "late B"\n\ndata: ${JSON.stringify({ activity })}\n\n`));
    controller.close();
  });
  expect(text()).not.toMatch(/stream B|late B/);
  expect(chatsTurns.size).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(calls);
});

it("ignores late lists and history, even if their requests ignore abort", async () => {
  const projects = Promise.withResolvers<Response>();
  const sessions = Promise.withResolvers<Response>();
  const history = Promise.withResolvers<Response>();
  localStorage.setItem(IDENTITY_HINT_KEY, "1");
  held.set("/api/chat-projects", projects.promise);
  held.set("/api/sessions", sessions.promise);
  held.set("/api/sessions/B/messages", history.promise);
  url.searchParams.set("chat", "B");
  await mount();
  expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining([...held.keys()]));
  held.clear();
  await switchToA();
  await act(async () => {
    sessions.resolve(Response.json({ sessions: [{ id: "B", title: "Chat B" }] }));
    projects.resolve(Response.json({ projects: [{ id: "B", name: "Project B" }] }));
    history.resolve(Response.json({ messages: [{ id: "q", role: "USER", content: "Saved B" }] }));
  });
  expect(text()).toContain("Chat A");
  expect(text()).toContain("Project A");
  expect(text()).not.toMatch(/Chat B|Project B|Saved B/);
});

it("still sends the first guest turn once the initial identity request completes", async () => {
  const first = Promise.withResolvers<Response>();
  held.set("/api/chat-projects", first.promise);
  await mount();
  await submit("guest");
  expect(posts).toHaveLength(0);
  await act(async () => first.resolve(Response.json({ projects: [] })));
  expect(posts).toHaveLength(1);
  expect(posts[0].body.get("message")).toBe("guest");
});

it.each(["keep", "erase", "undo", "empty before refusal"])("does not consume an earlier conversation's late refusal during a second send (%s)", async (action) => {
  url.searchParams.set("chat", "B");
  await mount();
  await submit("Still need help");
  await act(async () => query('[aria-label="New chat"]').click());
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const file = new File(["sample"], "source.txt", { type: "text/plain" });
  vi.spyOn(file, "arrayBuffer").mockReturnValue(bytes.promise);
  await act(async () => {
    input().dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true }), {
      clipboardData: { items: [], files: [file] },
    }));
  });
  const submitted = action === "empty before refusal" ? "Still need" : "Second question";
  await submit(submitted);
  expect(posts).toHaveLength(1);
  if (action === "empty before refusal") await typeDraft("");
  await act(async () => posts[0].resolve(quota()));
  expect(input().value).toContain("Still need help");
  const restored = input().value;
  if (action === "erase" || action === "undo") await typeDraft(submitted);
  if (action === "undo") await typeDraft(restored);
  const removed = action === "erase";
  await act(async () => bytes.resolve(new ArrayBuffer(6)));
  expect(posts).toHaveLength(2);
  expect(posts[1].body.get("message")).toBe(submitted);
  window.dispatchEvent(new window.Event("pagehide"));
  expect(input().value).toBe(removed ? "" : "Still need help");
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe(removed ? null : "Still need help");
});

it.each(["keep", "remove both", "remove file", "clear text"])("keeps only a remaining question after a new attachment is refused during a previous paste (%s)", async (action) => {
  await mount();
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const file = new File(["sample"], "source.txt", { type: "text/plain" });
  vi.spyOn(file, "arrayBuffer").mockReturnValue(bytes.promise);
  await act(async () => {
    input().dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true }), { clipboardData: { items: [], files: [file] } }));
  });
  await submit("Earlier question");
  if (action !== "remove both") await typeDraft("New question");
  upload.mockRejectedValueOnce(new StorageLimitError("No space", "member", 100, 100));
  const replacement = new File(["new"], "new.txt", { type: "text/plain" });
  await act(async () => {
    query(".notion-chat-workspace").parentElement!.dispatchEvent(Object.assign(new window.Event("drop", { bubbles: true }), {
      dataTransfer: { types: ["Files"], files: [replacement] },
    }));
  });
  expect(upload).toHaveBeenCalledTimes(1);
  if (action.startsWith("remove")) await act(async () => query(".remove-file").click());
  if (action === "clear text") {
    await typeDraft("");
    await typeDraft("Private text");
  }
  await act(async () => bytes.resolve(new ArrayBuffer(6)));
  expect(posts[0].body.get("message")).toBe("Earlier question");
  const keep = action === "keep" || action === "remove file";
  expect(input().value).toBe(keep ? "New question" : action === "clear text" ? "Private text" : "");
  if (action === "remove both") await typeDraft("Private text");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe(keep ? "New question" : null);
});

it("does not persist private replacement text typed while a refused question is resending", async () => {
  await mount();
  await submit("Retry this");
  await act(async () => posts[0].resolve(quota()));
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const file = new File(["sample"], "source.txt", { type: "text/plain" });
  vi.spyOn(file, "arrayBuffer").mockReturnValue(bytes.promise);
  await act(async () => {
    input().dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true }), { clipboardData: { items: [], files: [file] } }));
  });
  await submit("Retry this");
  await typeDraft("Private replacement");
  await act(async () => bytes.resolve(new ArrayBuffer(6)));
  expect(posts[1].body.get("message")).toBe("Retry this");
  expect(input().value).toBe("Private replacement");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBeNull();
});

it("prefers the refused rewrite to a blank composer through an abandoned checkout", async () => {
  url.searchParams.set("chat", "B");
  await mount();
  await act(async () => query(".rewrite").click());
  await act(async () => posts[0].resolve(quota()));
  await typeDraft("  ");
  await act(async () => query(".upgrade").click());
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe("My guest rewrite");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(sessionStorage.getItem("notefable-pending-draft:chat")).toBe("My guest rewrite");
});

it("does not upload or wait for clipboard files from the previous account", async () => {
  await mount();
  const bytes = Promise.withResolvers<ArrayBuffer>();
  const file = new File(["private"], "from-B.txt", { type: "text/plain" });
  vi.spyOn(file, "arrayBuffer").mockReturnValue(bytes.promise);
  await act(async () => {
    input().dispatchEvent(Object.assign(new window.Event("paste", { bubbles: true }), {
      clipboardData: { items: [], files: [file] },
    }));
  });
  expect(file.arrayBuffer).toHaveBeenCalled();
  await submit("waiting B");
  expect(posts).toHaveLength(0);
  await switchToA();
  await submit("A only");
  expect(posts[0].body.get("message")).toBe("A only");
  await act(async () => bytes.resolve(new ArrayBuffer(7)));
  expect(posts).toHaveLength(1);
  expect(upload).not.toHaveBeenCalled();
  expect(text()).not.toContain("from-B.txt");
});

it("keeps the draft and attachments if the page panel takes the conversation during send preparation", async () => {
  url.searchParams.set("chat", "B");
  await mount();
  await attach();
  const { EagerUploads } = await import("@/lib/eager-uploads");
  const original = EagerUploads.prototype.prepareSend;
  const spy = vi.spyOn(EagerUploads.prototype, "prepareSend").mockImplementationOnce(async function (this: InstanceType<typeof EagerUploads>, ids) {
    const prepared = await original.call(this, ids);
    notePanelTurns.add("B");
    return prepared;
  });
  try {
    await typeDraft("Continue");
    await submit("Continue");
    expect(posts).toHaveLength(0);
    expect(input().value).toBe("Continue");
    expect(text()).toContain("local.txt");
    expect(text()).toContain("Wait for the current reply to finish.");
    await act(async () => query(".version").click());
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).endsWith("/versions"))).toBe(false);
    notePanelTurns.clear();
    await submit("Continue");
    expect(posts).toHaveLength(1);
    expect(posts[0].body.get("uploads")).toBe('["ticket"]');
  } finally {
    spy.mockRestore();
  }
});
