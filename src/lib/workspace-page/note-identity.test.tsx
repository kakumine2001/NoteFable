import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { NoteContent, NotePage, NotePageSummary } from "@/types/notes";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import { resetDialogCaches } from "@/lib/dialog-cache";
import { resetPersistentCacheForTests } from "@/lib/persistent-cache";
import { resetWorkspacePageListForTests } from "@/lib/workspace-page-list";
import { resetPageListSyncForTests } from "@/lib/page-list-sync";
import { resetPageAssistantCacheForTests } from "@/lib/page-assistant-cache";
import { resetLeaveSaveBridgeForTests } from "@/lib/leave-page-save";
import { SPLIT_STORAGE_KEY } from "@/lib/split-view";
import { chatsTurns } from "@/lib/session-turns";
import { getAiGenerate, openAiGenerate, resetAiGenerate } from "@/lib/ai-generate-jobs";
import { drawNoteDiagram, getDiagramDialog, getDiagramJob, resetDiagramJobs } from "@/lib/draw-diagram-jobs";
import { getPptxImport, openPptxImport, resetPptxImport } from "@/lib/pptx-import-jobs";
import { getSlidesWizard, openSlidesWizard, resetSlidesWizard } from "@/lib/slides-wizard-jobs";

// Exercise real Home + real useNotePages + real useSplitView + real SplitNotePane + real NotesWorkspace + real NotesSidebar
// across cross-tab account switches (Workspace mode and Split View mode, including offline draft preservation & A -> B -> A recovery).
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ locale: "en", dir: "ltr", tag: "en-US", t: (key: string) => key }),
  useT: () => (key: string) => key,
}));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({ defaultModel: "test", options: [], getModelOption: () => ({ defaultReasoning: "medium", supportsImageInput: true }) }),
}));
vi.mock("@/components/account-button", () => ({ AccountButton: () => null, AccountLocaleSync: () => null, AccountAppIconSync: () => null }));
vi.mock("@/components/chat-recent-notes", () => ({ ChatRecentNotes: () => null }));
vi.mock("@/components/empty-conversation", () => ({ EmptyConversation: () => null, StarterPrompts: () => null }));
vi.mock("@/components/chat-icon", () => ({ ChatTitleIcon: () => null, ChatTopbarIcon: () => null }));
vi.mock("@/components/model-controls", () => ({ ModelSelect: () => null }));
vi.mock("@/components/quote-selection", () => ({ QuoteSelectionButton: () => null }));
vi.mock("@/components/voice-input-bar", () => ({ VoiceComposerActions: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/guest-limit-prompt", () => ({
  BillingReturnNotice: () => null, UpgradePrompt: () => null, GuestLimitPrompt: () => null, StorageLimitPrompt: () => null,
}));
vi.mock("@/lib/proposal-card-preload", () => ({ preloadProposalCard: () => {} }));
vi.mock("@/components/chat-sidebar", () => ({ ChatSidebar: () => null }));
vi.mock("@/components/workspace-page/workspace-message-list", () => ({ WorkspaceMessageList: () => null }));
vi.mock("@/components/attach-sheet", () => ({ AttachSheet: () => null, AttachMenu: () => null }));
vi.mock("@/components/file-attachment", () => ({ SubscribedComposerFileCard: () => null }));
vi.mock("@/components/note-backlinks", () => ({ NoteBacklinksSection: () => null }));
vi.mock("@/components/note-floating-toc", () => ({ NoteFloatingToc: () => null }));
vi.mock("@/components/page-assistant", () => ({ PageAssistant: () => null }));
vi.mock("@/components/note-page-header", () => ({
  NotePageHeader: ({ content, onPatch }: { content: NoteContent; onPatch: (patch: Partial<NoteContent>) => void }) => (
    <input
      data-testid="note-title-input"
      value={content.title}
      onChange={(event) => onPatch({ title: event.target.value })}
    />
  ),
}));
vi.mock("@/components/note-editor", () => ({
  default: ({ blocks, onChange }: { blocks: NoteContent["blocks"]; onChange: (next: NoteContent["blocks"]) => void }) => {
    const first = blocks[0] as { id?: string; content?: Array<{ text?: string }> } | undefined;
    const text = first?.content?.[0]?.text ?? "";
    return (
      <div className="bn-editor" data-testid="note-body-editor">
        <span>{text}</span>
        <button
          type="button"
          data-testid="edit-body-btn"
          onClick={() => onChange([{
            id: first?.id ?? "p1",
            type: "paragraph",
            props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
            content: [{ type: "text", text: `${text} retained personal note`, styles: {} }],
            children: [],
          }])}
        >
          Edit body
        </button>
      </div>
    );
  },
}));
vi.mock("@/lib/preload-editor", async (original) => ({
  ...await original<typeof import("@/lib/preload-editor")>(),
  preloadPageEditor: () => {},
  isPageEditorPreloaded: () => false,
}));
vi.mock("@/components/emoji-picker", async (original) => ({
  ...await original<typeof import("@/components/emoji-picker")>(),
  preloadEmojiPicker: () => Promise.resolve(),
}));
vi.mock("@/lib/lazy-dialogs", async (original) => ({
  ...await original<typeof import("@/lib/lazy-dialogs")>(),
  FIND_BARS_INTENT_HANDLERS: {},
  useIdlePreloadLazyDialogs: () => {},
  LazyNoteHistoryDialog: ({ noteId }: { noteId: string }) => <div data-testid="history-dialog">History {noteId}</div>,
  LazyNoteShareDialog: ({ pageId }: { pageId: string }) => <div data-testid="share-dialog">Share {pageId}</div>,
  LazyAttachPageDialog: () => null,
}));
vi.mock("@/lib/client-chat-upload", () => ({ uploadChatFile: vi.fn(async () => ({ ticket: "t", path: "p" })), cleanupClientUploads: async () => {} }));

let act: typeof import("react").act;
let root: import("react-dom/client").Root;
let Home: typeof import("@/app/[locale]/app/page").default;

let activeAccount: "A" | "B";
let offlineA = false;
let splitViewport = false;
const storage = new Map<string, string>();
const url = new URL("https://app.example.test/app");
const patchLog: Array<{ account: string; path: string }> = [];
const held = new Map<string, Promise<Response>>();

function makePage(tag: "A" | "B"): NotePage {
  const iso = "2026-12-15T00:00:00.000Z";
  return {
    id: `note${tag}`,
    kind: "note",
    title: `Memo ${tag}`,
    icon: null,
    cover: null,
    coverPosition: null,
    fullWidth: false,
    smallText: false,
    font: "default",
    locked: false,
    version: 1,
    position: 0,
    groupId: null,
    projectId: null,
    parentId: null,
    favoritedAt: null,
    createdAt: iso,
    updatedAt: iso,
    blocks: [{
      id: `private-${tag}`,
      type: "paragraph",
      props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
      content: [{ type: "text", text: `Private content ${tag}`, styles: {} }],
      children: [],
    }],
  };
}

function makeSummary(page: NotePage): NotePageSummary {
  const { blocks: _blocks, ...summary } = page;
  void _blocks;
  return summary;
}

const text = () => document.body.textContent ?? "";
const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeAll(async () => {
  const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
  Object.defineProperty(document, "oninput", { value: null });
  Object.assign(window.HTMLElement.prototype, {
    showModal(this: HTMLElement) { this.setAttribute("open", ""); },
    close(this: HTMLElement) { this.removeAttribute("open"); },
  });
  Object.assign(window, {
    location: url,
    history: {
      state: null as unknown,
      replaceState(state: unknown, _title: string, next?: URL | string | null) {
        this.state = state;
        if (next) url.href = typeof next === "string" ? new URL(next, url).href : next.href;
      },
      pushState(state: unknown, _title: string, next?: URL | string | null) {
        this.state = state;
        if (next) url.href = typeof next === "string" ? new URL(next, url).href : next.href;
      },
      back: () => {},
    },
    matchMedia: (query: string) => ({
      matches: query.includes("68.75rem") ? splitViewport : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  });
  for (const [name, value] of Object.entries({
    window, document, HTMLElement: window.HTMLElement, Node: window.Node, CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: (): { fontSize: string; direction: string } => ({ fontSize: "16px", direction: "ltr" }),
    requestAnimationFrame: (): number => 1,
    cancelAnimationFrame: () => {},
    navigator: { onLine: true, userAgent: "", connection: { saveData: true } },
  })) vi.stubGlobal(name, value);
  ({ act } = await import("react"));
  ({ default: Home } = await import("@/app/[locale]/app/page"));
}, 60_000);

beforeEach(async () => {
  resetWebIdentityForTests();
  resetDialogCaches();
  resetPersistentCacheForTests({ backend: null });
  resetWorkspacePageListForTests();
  resetPageListSyncForTests();
  resetPageAssistantCacheForTests();
  resetLeaveSaveBridgeForTests();
  resetDiagramJobs();
  resetSlidesWizard();
  resetAiGenerate();
  resetPptxImport();
  activeAccount = "A";
  offlineA = false;
  splitViewport = false;
  patchLog.length = 0;
  held.clear();
  storage.clear();
  storage.set("notefable:onboarding-seen", "1");
  url.href = "https://app.example.test/app";

  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  });

  vi.stubGlobal("fetch", vi.fn(async (input: string, init: RequestInit = {}) => {
    const path = String(input);
    const method = (init.method ?? "GET").toUpperCase();
    const tag = activeAccount;
    const heldKey = `${method} ${path}`;
    if (held.has(heldKey)) return held.get(heldKey)!;
    if (path === "/api/sessions") return Response.json({ sessions: [] });
    if (path === "/api/chat-projects") return Response.json({ projects: [] });
    if (path === "/api/pages" && method === "GET") return Response.json({ pages: [makeSummary(makePage(tag))], groups: [] });
    if (path.startsWith("/api/pages?include=") && method === "GET") {
      const id = new URL(path, "https://app.example.test").searchParams.get("include");
      const page = makePage(tag);
      return Response.json({ pages: [makeSummary(page)], groups: [], ...(id === page.id ? { page } : {}) });
    }
    if (path.startsWith("/api/pages/note") && method === "GET") {
      const page = makePage(tag);
      if (path === `/api/pages/${page.id}`) return Response.json({ page });
      return Response.json({ error: "Page not found." }, { status: 404 });
    }
    if (path === "/api/pages/generate" && method === "GET") return Response.json({ scope: `scope-${tag}` });
    if (path === "/api/pages/slides/outline" && method === "GET") return Response.json({ scope: `scope-${tag}` });
    if (path === "/api/pages/diagram" && method === "POST") {
      return Response.json({ page: makeSummary({ ...makePage(tag), id: `diag-${tag}`, title: `Diagram ${tag}` }) });
    }
    if (path.startsWith("/api/pages/note") && method === "PATCH") {
      patchLog.push({ account: tag, path });
      if (path === "/api/pages/noteA" && tag === "A" && offlineA) throw new TypeError("Failed to fetch");
      if (path !== `/api/pages/note${tag}`) return Response.json({ error: "Page not found." }, { status: 404 });
      const page = makePage(tag);
      return Response.json({ version: 2, page: makeSummary({ ...page, version: 2 }) });
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }));

  const { createRoot } = await import("react-dom/client");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root.unmount());
  document.body.innerHTML = "";
  chatsTurns.clear();
});

afterAll(() => {
  resetWebIdentityForTests();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function mountHome() {
  await act(async () => root.render(<Home />));
  await settle();
}

async function switchAccount(next: "A" | "B", marker: string) {
  await act(async () => {
    activeAccount = next;
    localStorage.setItem(IDENTITY_CHANGE_STORAGE_KEY, marker);
    window.dispatchEvent(Object.assign(new window.Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
  });
  await settle();
}

it("immediately exits A's offline-edited workspace note on switch, strips ?page=noteA, loads B cleanly, and restores A's local draft on switch back", async () => {
  vi.useFakeTimers();
  url.href = "https://app.example.test/app?view=pages&page=noteA";
  await mountHome();

  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");
  expect((byTestId("note-title-input") as HTMLInputElement).value).toBe("Memo A");

  // Go offline and make an unsaved edit on noteA -> PATCH fails offline, draft stored locally, Retry save shown.
  offlineA = true;
  await act(async () => { byTestId("edit-body-btn")!.click(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
  expect(storage.get("notefable:page-draft:v1:noteA")).toContain("retained personal note");
  expect(text()).toContain("retained personal note");
  expect(text()).toContain("Retry save");

  // Hold B's GET /api/pages so we can assert immediate exit BEFORE B's network response returns.
  const bobPages = Promise.withResolvers<Response>();
  held.set("GET /api/pages", bobPages.promise);
  const patchesBeforeSwitch = patchLog.length;

  await switchAccount("B", "switch-B");
  expect(text()).not.toContain("Memo A");
  expect(text()).not.toContain("Private content A");
  expect(text()).not.toContain("retained personal note");
  expect(text()).not.toContain("Retry save");
  expect(byTestId("note-body-editor")).toBeNull();
  expect(url.searchParams.get("view")).toBe("pages");
  expect(url.searchParams.get("page")).toBeNull();
  expect(storage.get("notefable:page-draft:v1:noteA")).toContain("retained personal note");
  expect(patchLog.slice(patchesBeforeSwitch)).toEqual([]);

  // Resolve B's pages -> B sees Memo B and can open Private content B cleanly.
  held.delete("GET /api/pages");
  await act(async () => {
    bobPages.resolve(Response.json({ pages: [makeSummary(makePage("B"))], groups: [] }));
  });
  await settle();
  expect(text()).toContain("Memo B");
  expect(text()).not.toContain("Memo A");

  const openB = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("Memo B"));
  expect(openB).toBeTruthy();
  await act(async () => { openB!.click(); });
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content B");
  expect(url.searchParams.get("page")).toBe("noteB");

  // Switch back to A -> B exits immediately, A's Memo A loads, opening Memo A restores A's preserved local draft!
  await switchAccount("A", "switch-A-2");
  expect(text()).not.toContain("Memo B");
  expect(text()).not.toContain("Private content B");
  expect(url.searchParams.get("page")).toBeNull();
  expect(text()).toContain("Memo A");

  const openA = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("Memo A"));
  expect(openA).toBeTruthy();
  await act(async () => { openA!.click(); });
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("retained personal note");
  expect(patchLog.some((entry) => entry.account === "B" && entry.path === "/api/pages/noteA")).toBe(false);
});

it("resets Split View and its page picker on cross-tab switch and auto-opens B's note cleanly", async () => {
  splitViewport = true;
  storage.set(SPLIT_STORAGE_KEY, JSON.stringify({ open: true, pageId: "noteA", ratio: 0.45 }));
  url.href = "https://app.example.test/app";
  await mountHome();

  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");

  // Open the SplitNotePane "Switch page" picker under A.
  const switcher = document.querySelector<HTMLButtonElement>(".workspace-split-picker-trigger");
  expect(switcher).toBeTruthy();
  await act(async () => { switcher!.click(); });
  expect(document.querySelector(".workspace-split-picker")).not.toBeNull();

  // Hold B's GET /api/pages to verify A's split pane & picker exit immediately on switch.
  const bobPages = Promise.withResolvers<Response>();
  held.set("GET /api/pages", bobPages.promise);
  await switchAccount("B", "split-switch-B");
  expect(byTestId("note-body-editor")).toBeNull();
  expect(document.querySelector(".workspace-split-picker")).toBeNull();
  expect(text()).not.toContain("Memo A");
  expect(text()).not.toContain("Private content A");
  expect(JSON.parse(storage.get(SPLIT_STORAGE_KEY) ?? "{}").pageId).toBeNull();

  // Resolve B's pages -> Split View automatically loads B's note!
  held.delete("GET /api/pages");
  await act(async () => {
    bobPages.resolve(Response.json({ pages: [makeSummary(makePage("B"))], groups: [] }));
  });
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content B");
  expect(text()).toContain("Memo B");
  expect(text()).not.toContain("Memo A");
});

it("falls back to a live page when the remembered split page only exists in a stale list", async () => {
  splitViewport = true;
  storage.set(SPLIT_STORAGE_KEY, JSON.stringify({ open: true, pageId: "noteB", ratio: 0.45 }));
  held.set("GET /api/pages", Promise.resolve(Response.json({
    pages: [makeSummary(makePage("B")), makeSummary(makePage("A"))], groups: [],
  })));
  await mountHome();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");
  expect(text()).not.toContain("Page not found.");
});

it("keeps an explicit missing link visible instead of opening an unrelated recent page", async () => {
  splitViewport = true;
  await mountHome();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notefable:open-note", { detail: { id: "noteB" } }));
  });
  await settle();
  expect(document.querySelector(".workspace-split-empty [role=alert]")?.textContent).toContain("Page not found.");
  expect(byTestId("note-body-editor")).toBeNull();
});

it("retries a linked split page if neither the list nor the page loaded the first time", async () => {
  splitViewport = true;
  await mountHome();
  for (const path of ["/api/pages", "/api/pages/noteA"]) {
    held.set("GET " + path, Promise.resolve(Response.json({ error: "Unavailable" }, { status: 503 })));
  }
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notefable:open-note", { detail: { id: "noteA" } }));
  });
  await settle();
  expect(byTestId("note-body-editor")).toBeNull();
  held.clear();
  await act(async () => document.querySelector<HTMLButtonElement>(".workspace-split-empty .notion-error button")!.click());
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");
});

it("does not reopen a trashed split page while the browser delays the list transition", async () => {
  splitViewport = true;
  await mountHome();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notefable:open-note", { detail: { id: "noteA" } }));
  });
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");

  const transitions: Array<() => void> = [];
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: (update: () => void) => {
      const finished = Promise.withResolvers<void>();
      transitions.push(() => { update(); finished.resolve(); });
      return { ready: finished.promise, finished: finished.promise };
    },
  });
  const request = vi.mocked(fetch);
  request.mockClear();
  held.set("GET /api/pages/noteA", Promise.resolve(Response.json({ error: "Page not found." }, { status: 404 })));
  try {
    await act(async () => {
      window.dispatchEvent(new CustomEvent("notefable:pages-trashed", { detail: { ids: ["noteA"] } }));
    });
    await settle();
    expect(transitions).toHaveLength(1);
    expect(byTestId("note-body-editor")).toBeNull();
    expect(request.mock.calls.filter(([path]) => path === "/api/pages/noteA")).toHaveLength(0);
  } finally {
    Reflect.deleteProperty(document, "startViewTransition");
    await act(async () => { for (const apply of transitions) apply(); });
  }
  await settle();
  expect(document.querySelector(".notes-empty-new")).not.toBeNull();
  expect(text()).not.toContain("Page not found.");
  expect(text()).not.toContain("Memo A");

  // Restoring the page refreshes the picker, but does not take focus away from chat.
  held.delete("GET /api/pages/noteA");
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: makePage("A") }));
  });
  await settle();
  expect(text()).toContain("Memo A");
  expect(byTestId("note-body-editor")).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>("[data-close-split]")!.click());
  await act(async () => document.querySelector<HTMLButtonElement>("[data-split-view-toggle]")!.click());
  await settle();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");
});

it("immediately closes open note history/share dialogs on cross-tab switch", async () => {
  splitViewport = true;
  storage.set(SPLIT_STORAGE_KEY, JSON.stringify({ open: true, pageId: "noteA", ratio: 0.45 }));
  url.href = "https://app.example.test/app";
  await mountHome();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");

  // Open Version history from the split pane page menu.
  const menuBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Page options"]');
  expect(menuBtn).toBeTruthy();
  await act(async () => { menuBtn!.click(); });
  const historyBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((btn) => btn.textContent?.includes("Version history"));
  expect(historyBtn).toBeTruthy();
  await act(async () => { historyBtn!.click(); });
  await settle();
  expect(byTestId("history-dialog")?.textContent).toContain("History noteA");

  // Cross-tab switch to B immediately closes the history dialog along with A's note.
  await switchAccount("B", "dialog-switch-B");
  expect(byTestId("history-dialog")).toBeNull();
  expect(text()).not.toContain("History noteA");
  expect(text()).not.toContain("Private content A");
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content B");
});

it("clears queued workspace generation/import jobs on cross-tab switch and discards their late responses", async () => {
  url.href = "https://app.example.test/app?view=pages&page=noteA";
  await mountHome();
  expect(byTestId("note-body-editor")?.textContent).toContain("Private content A");

  const lateDiagram = Promise.withResolvers<Response>();
  held.set("POST /api/pages/diagram", lateDiagram.promise);

  await act(async () => {
    void drawNoteDiagram("noteA", "test", async () => true);
    openSlidesWizard({ entry: { type: "note", pageId: "noteA", title: "Memo A", icon: null }, model: "test" });
    openAiGenerate({ kind: "note", model: "test" });
    openPptxImport();
  });
  await settle();
  expect(getDiagramDialog()).not.toBeNull();
  expect(getDiagramJob("note:noteA")?.status).toBe("working");
  expect(getSlidesWizard()).not.toBeNull();
  expect(getAiGenerate()).not.toBeNull();
  expect(getPptxImport()).not.toBeNull();

  await switchAccount("B", "jobs-switch-B");
  expect(getDiagramDialog()).toBeNull();
  expect(getDiagramJob("note:noteA")).toBeNull();
  expect(getSlidesWizard()).toBeNull();
  expect(getAiGenerate()).toBeNull();
  expect(getPptxImport()).toBeNull();
  expect(text()).toContain("Memo B");
  expect(text()).not.toContain("Memo A");

  // Late diagram response from Account A must NEVER inject into Account B's list or job state.
  held.delete("POST /api/pages/diagram");
  await act(async () => {
    lateDiagram.resolve(Response.json({
      page: makeSummary({ ...makePage("A"), id: "diag-A", title: "Private Diagram A" }),
    }));
  });
  await settle();
  expect(getDiagramJob("note:noteA")).toBeNull();
  expect(text()).not.toContain("Private Diagram A");
  expect(text()).toContain("Memo B");
});
