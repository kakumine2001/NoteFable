import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { Block } from "@blocknote/core";
import type { CanvasEditorProps } from "@/components/canvas-editors";
import type { NotePage, NotePageSummary } from "@/types/notes";
import { NoteSaveError, NoteSaveQueue, type NoteQueueHandle } from "@/lib/note-save-queue";
import { SLIDES_EVENTS } from "@/lib/slides/ai-context";
import type { useNotePages } from "@/lib/use-note-pages";

// 保存キューを購読するすべての UI 部品について、
// キュー変化後に新しい値が正しく表示され、かつ親コンポーネントが 1 回も再描画されないことを React 19 + linkedom で検証する。
const mocks = vi.hoisted(() => ({
  workspaceRenders: 0,
  noteEditorRenders: 0,
  noteEditorBlocks: null as Block[] | null,
  noteEditorOnChange: null as ((blocks: Block[]) => void) | null,
  canvasEditorRenders: 0,
  canvasEditorProps: null as CanvasEditorProps | null,
  pageAssistantRenders: 0,
  pageAssistantTitle: "",
  pageAssistantLocked: false,
  presentPlayerRenders: 0,
  presentPlayerTitle: "",
  presentPlayerBlocks: null as unknown,
  placeholderRenders: 0,
  placeholderTitle: "",
}));

vi.mock("@/lib/workspace-sections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace-sections")>();
  return {
    ...actual,
    resolveWorkspaceLoadPhase: (...args: Parameters<typeof actual.resolveWorkspaceLoadPhase>) => {
      mocks.workspaceRenders += 1;
      return actual.resolveWorkspaceLoadPhase(...args);
    },
  };
});

vi.mock("@/components/canvas-editors", () => ({
  CANVAS_EDITORS: {
    whiteboard: function StubWhiteboardEditor(props: CanvasEditorProps) {
      mocks.canvasEditorRenders += 1;
      mocks.canvasEditorProps = props;
      return <div data-stub-canvas="" data-status={props.saveStatus} data-title={props.title} data-version={String(props.version)} />;
    },
  },
  pageEditor: () => function StubNoteEditor(props: { blocks: Block[]; onChange: (blocks: Block[]) => void }) {
    mocks.noteEditorRenders += 1;
    mocks.noteEditorBlocks = props.blocks;
    mocks.noteEditorOnChange = props.onChange;
    return <div data-stub-note-editor="" data-block-count={String(props.blocks.length)} />;
  },
}));
vi.mock("@/components/page-assistant", () => ({
  PageAssistant: (props: { pageTitle: string; pageLocked?: boolean }) => {
    mocks.pageAssistantRenders += 1;
    mocks.pageAssistantTitle = props.pageTitle;
    mocks.pageAssistantLocked = Boolean(props.pageLocked);
    return <div data-stub-assistant="" data-title={props.pageTitle} data-locked={String(Boolean(props.pageLocked))} />;
  },
}));
vi.mock("@/components/note-backlinks", () => ({ NoteBacklinksSection: () => null }));
vi.mock("@/components/ai-generate-panel", () => ({ WorkspaceAiEntry: () => null }));
vi.mock("@/lib/lazy-dialogs", () => ({
  AI_CREATION_INTENT_HANDLERS: {},
  // 分割表示の「Find in page」（page-find-bar.tsx が中身を遅延読み込みする）。この試験では開かない。
  FIND_BARS_INTENT_HANDLERS: {},
  findBars: { load: () => new Promise(() => {}), preload: async () => null, peek: () => null },
  LazyCanvasPagePlaceholder: (props: { title: string }) => {
    mocks.placeholderRenders += 1;
    mocks.placeholderTitle = props.title;
    return <div data-stub-placeholder="" data-title={props.title} />;
  },
}));
vi.mock("next/dynamic", () => ({
  default: () => function StubNotePresentPlayer(props: { title: string; blocks: unknown }) {
    mocks.presentPlayerRenders += 1;
    mocks.presentPlayerTitle = props.title;
    mocks.presentPlayerBlocks = props.blocks;
    return <div data-stub-present="" data-title={props.title} />;
  },
}));

let React: typeof import("react");
let act: typeof import("react").act;
let Profiler: typeof import("react").Profiler;
let createRoot: typeof import("react-dom/client").createRoot;
let NoteSaveStatusBadge: typeof import("./note-topbar-status").NoteSaveStatusBadge;
let SubscribedPageTitleText: typeof import("./note-topbar-status").SubscribedPageTitleText;
let SubscribedTopbarPageTitle: typeof import("./topbar-page-title").SubscribedTopbarPageTitle;
let SubscribedPageTopbarIcon: typeof import("./note-topbar-status").SubscribedPageTopbarIcon;
let SubscribedSplitPickerLabel: typeof import("./split-note-pane").SubscribedSplitPickerLabel;
let NoteSaveWarnings: typeof import("./notes-workspace").NoteSaveWarnings;
let SubscribedNotePageHeader: typeof import("./notes-workspace").SubscribedNotePageHeader;
let SubscribedNoteFloatingToc: typeof import("./notes-workspace").SubscribedNoteFloatingToc;
let NotesWorkspace: typeof import("./notes-workspace").NotesWorkspace;

function makePage(id: string, title: string, overrides: Partial<NotePage> = {}): NotePage {
  return {
    id,
    kind: "note",
    title,
    icon: null,
    cover: null,
    coverPosition: null,
    blocks: [],
    version: 1,
    groupId: null,
    parentId: null,
    position: 0,
    favoritedAt: null,
    fullWidth: false,
    smallText: false,
    font: "default",
    locked: false,
    updatedAt: "2026-12-10T00:00:00.000Z",
    createdAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  };
}

function paragraph(id: string, text: string): Block {
  return {
    id,
    type: "paragraph",
    props: { textColor: "default", backgroundColor: "default", textAlignment: "left" },
    content: [{ type: "text", text, styles: {} }],
    children: [],
  } as unknown as Block;
}

function heading(id: string, text: string, level = 1): Block {
  return {
    id,
    type: "heading",
    props: { level, textColor: "default", backgroundColor: "default", textAlignment: "left", isToggleable: false },
    content: [{ type: "text", text, styles: {} }],
    children: [],
  } as unknown as Block;
}

function makeNotesResult(queue: NoteQueueHandle, page: NotePage): ReturnType<typeof useNotePages> {
  const summary: NotePageSummary = {
    id: page.id,
    kind: page.kind,
    title: page.title,
    icon: page.icon,
    cover: page.cover,
    coverPosition: page.coverPosition,
    version: page.version,
    groupId: page.groupId,
    projectId: page.groupId,
    parentId: page.parentId,
    position: page.position,
    favoritedAt: page.favoritedAt,
    fullWidth: page.fullWidth,
    smallText: page.smallText,
    font: page.font,
    locked: page.locked,
    updatedAt: page.updatedAt,
    createdAt: page.createdAt,
  };
  return {
    pages: [summary],
    groupError: "",
    reorder: async () => true,
    moveNote: async () => true,
    moveToPage: async () => true,
    setFavorite: async () => true,
    updateSettings: async () => true,
    applyShareMeta: () => {},
    flushSubtree: async () => true,
    duplicate: async () => true,
    changeIcon: async () => true,
    renamePage: async () => true,
    exportPage: async () => true,
    copyPageMarkdown: async () => true,
    importMarkdown: async () => [],
    checkImportFiles: () => true,
    ensureListLoaded: () => true,
    activeId: page.id,
    active: queue,
    loading: false,
    listLoading: false,
    listLoaded: true,
    openingId: null,
    busy: false,
    error: "",
    actionError: "",
    reportActionError: () => {},
    dismissActionError: () => {},
    trashError: "",
    clearTrashError: () => {},
    backupError: "",
    editorEpoch: 0,
    select: async () => true,
    prefetch: () => {},
    preloadList: async () => {},
    prefetchPages: async () => {},
    cancelPrefetch: () => {},
    hasCached: () => true,
    cancelPending: () => {},
    deactivate: () => {},
    setPageShown: () => {},
    create: async () => {},
    remove: async () => true,
    load: async () => {},
    loadLatest: async () => {},
  };
}

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 40 });
  dom.window.requestAnimationFrame = () => 1;
  dom.window.cancelAnimationFrame = () => {};
  dom.window.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    SVGElement: dom.window.SVGElement,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  Profiler = React.Profiler;
  ({ createRoot } = await import("react-dom/client"));
  ({ NoteSaveStatusBadge, SubscribedPageTitleText, SubscribedPageTopbarIcon } = await import("./note-topbar-status"));
  ({ SubscribedTopbarPageTitle } = await import("./topbar-page-title"));
  ({ SubscribedSplitPickerLabel } = await import("./split-note-pane"));
  ({ NoteSaveWarnings, SubscribedNotePageHeader, SubscribedNoteFloatingToc, NotesWorkspace } = await import("./notes-workspace"));
});

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: (next: ReactNode = node) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  };
}

describe("note save-queue subscribed reader isolation", () => {
  beforeEach(() => {
    mocks.workspaceRenders = 0;
    mocks.noteEditorRenders = 0;
    mocks.noteEditorBlocks = null;
    mocks.noteEditorOnChange = null;
    mocks.canvasEditorRenders = 0;
    mocks.canvasEditorProps = null;
    mocks.pageAssistantRenders = 0;
    mocks.pageAssistantTitle = "";
    mocks.pageAssistantLocked = false;
    mocks.presentPlayerRenders = 0;
    mocks.presentPlayerTitle = "";
    mocks.presentPlayerBlocks = null;
    mocks.placeholderRenders = 0;
    mocks.placeholderTitle = "";
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("labels pending uploads and keeps the conflict warning ahead of progress", async () => {
    const media = { id: "a", type: "image", props: { url: "" }, children: [] } as unknown as Block;
    const page = makePage("p1", "Title", { blocks: [media] });
    const queue = new NoteSaveQueue(page, vi.fn(), vi.fn());
    const view = mount(<NoteSaveStatusBadge queue={queue} />);
    await view.render();
    await act(async () => { queue.uploads.begin({ id: "a", type: "image", url: "" }, 0); });
    expect(view.container.textContent).toBe("Uploading…");
    expect(view.container.querySelector(".notes-save-status")?.getAttribute("data-status")).toBe("pending");
    await act(async () => { queue.markConflict(page, "Conflict"); });
    expect(view.container.textContent).toBe("Conflict");
    await act(async () => { queue.loadLatest(page); });
    expect(view.container.textContent).toBe("Saved");
    await view.unmount();
  });

  it("NoteSaveStatusBadge updates across saved/pending/saving/error/conflict without re-rendering its parent or on repeated body edits", async () => {
    vi.useFakeTimers();
    let rejectSave: ((err: unknown) => void) | null = null;
    const page = makePage("p1", "Title", { blocks: [paragraph("b1", "init")] });
    const queue = new NoteSaveQueue(
      page,
      () => new Promise<NotePage>((_, rej) => { rejectSave = rej; }),
      () => {},
    );

    let parentRenders = 0;
    let badgeRenders = 0;
    function Parent() {
      parentRenders += 1;
      return (
        <header>
          <Profiler id="badge" onRender={() => { badgeRenders += 1; }}>
            <NoteSaveStatusBadge queue={queue} />
          </Profiler>
        </header>
      );
    }

    const view = mount(<Parent />);
    await view.render();
    const badge = () => view.container.querySelector<HTMLElement>(".notes-save-status")!;
    expect(parentRenders).toBe(1);
    expect(badgeRenders).toBe(1);
    expect(badge().getAttribute("data-status")).toBe("saved");
    expect(badge().textContent).toBe("Saved");

    // 10 回本文を編集しても親は 0 回、バッジは saved -> pending の 1 回だけ再描画する。
    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        queue.edit({ ...queue.content, blocks: [paragraph("b1", `step-${i}`)] });
      });
    }
    expect(parentRenders).toBe(1);
    expect(badgeRenders).toBe(2);
    expect(badge().getAttribute("data-status")).toBe("pending");
    expect(badge().textContent).toBe("Saving…");

    // saving -> error -> conflict -> saved
    let flushPromise!: Promise<boolean>;
    await act(async () => { flushPromise = queue.flush(); });
    expect(parentRenders).toBe(1);
    expect(badge().getAttribute("data-status")).toBe("saving");
    expect(badge().textContent).toBe("Saving…");

    await act(async () => {
      rejectSave!(new Error("Offline"));
      await flushPromise;
    });
    expect(parentRenders).toBe(1);
    expect(badge().getAttribute("data-status")).toBe("error");
    expect(badge().classList.contains("has-error")).toBe(true);
    expect(badge().textContent).toBe("Not saved");

    await act(async () => {
      flushPromise = queue.flush();
      rejectSave!(new NoteSaveError("Conflict", 409, makePage("p1", "Server", { version: 2 })));
      await flushPromise;
    });
    expect(parentRenders).toBe(1);
    expect(badge().getAttribute("data-status")).toBe("conflict");
    expect(badge().classList.contains("has-error")).toBe(true);
    expect(badge().textContent).toBe("Conflict");

    await act(async () => { queue.loadLatest(makePage("p1", "Server", { version: 2 })); });
    expect(parentRenders).toBe(1);
    expect(badge().getAttribute("data-status")).toBe("saved");
    expect(badge().textContent).toBe("Saved");

    await view.unmount();
  });

  it("SubscribedPageTitleText, SubscribedTopbarPageTitle, SubscribedPageTopbarIcon, and SubscribedSplitPickerLabel update on title/icon/lock changes with 0 parent renders and 0 renders on body edits", async () => {
    const page = makePage("wb1", "Board One", { kind: "whiteboard", icon: "🎨", blocks: [paragraph("b1", "init")] });
    const queue = new NoteSaveQueue(page, async (c, v) => ({ ...page, ...c, version: v + 1 }), () => {});

    let parentRenders = 0;
    let titleTextRenders = 0;
    let topbarTitleRenders = 0;
    let topbarIconRenders = 0;
    let splitLabelRenders = 0;

    function Parent() {
      parentRenders += 1;
      return (
        <div>
          <span data-title-text="">
            <Profiler id="title-text" onRender={() => { titleTextRenders += 1; }}>
              <SubscribedPageTitleText queue={queue} kind="whiteboard" />
            </Profiler>
          </span>
          <div data-wb-title="">
            <Profiler id="wb-title" onRender={() => { topbarTitleRenders += 1; }}>
              <SubscribedTopbarPageTitle queue={queue} kind="whiteboard" busy={false} />
            </Profiler>
          </div>
          <div data-icon="">
            <Profiler id="topbar-icon" onRender={() => { topbarIconRenders += 1; }}>
              <SubscribedPageTopbarIcon queue={queue} kind="note" onChange={() => {}} />
            </Profiler>
          </div>
          <div data-split-label="">
            <Profiler id="split-label" onRender={() => { splitLabelRenders += 1; }}>
              <SubscribedSplitPickerLabel queue={queue} fallbackTitle="Workspace" fallbackIcon={null} kind="note" />
            </Profiler>
          </div>
        </div>
      );
    }

    const view = mount(<Parent />);
    await view.render();
    expect(parentRenders).toBe(1);
    expect(view.container.querySelector("[data-title-text]")!.textContent).toBe("Board One");
    expect(view.container.querySelector<HTMLInputElement>("[data-wb-title] input")!.value).toBe("Board One");
    expect(view.container.querySelector("[data-icon] button [data-emoji]")!.getAttribute("data-emoji")).toBe("🎨");
    expect(view.container.querySelector("[data-split-label] [data-emoji]")!.getAttribute("data-emoji")).toBe("🎨");
    expect(view.container.querySelector("[data-split-label]")!.textContent).toBe("Board One");

    // 本文編集では 4 部品とも再描画しない（親も 0 回）。
    await act(async () => {
      queue.edit({ ...queue.content, blocks: [paragraph("b1", "body change")] });
    });
    expect(parentRenders).toBe(1);
    expect(titleTextRenders).toBe(1);
    expect(topbarTitleRenders).toBe(1);
    expect(topbarIconRenders).toBe(1);
    expect(splitLabelRenders).toBe(1);

    // タイトル変更 -> title を読む 3 部品だけが更新し、アイコン部品と親は再描画しない。
    // （TopbarPageTitle は内部 draft 同期の useEffect で +1 描画するため合計 3 回）
    await act(async () => {
      queue.edit({ ...queue.content, title: "Renamed Board" });
    });
    expect(parentRenders).toBe(1);
    expect(titleTextRenders).toBe(2);
    expect(topbarTitleRenders).toBe(3);
    expect(topbarIconRenders).toBe(1);
    expect(splitLabelRenders).toBe(2);
    expect(view.container.querySelector("[data-title-text]")!.textContent).toBe("Renamed Board");
    expect(view.container.querySelector<HTMLInputElement>("[data-wb-title] input")!.value).toBe("Renamed Board");
    expect(view.container.querySelector("[data-split-label] [data-emoji]")!.getAttribute("data-emoji")).toBe("🎨");
    expect(view.container.querySelector("[data-split-label]")!.textContent).toBe("Renamed Board");

    // アイコン変更 -> icon を読む部品だけが更新し、title テキストと親は再描画しない。
    await act(async () => {
      queue.edit({ ...queue.content, icon: "🚀" });
    });
    expect(parentRenders).toBe(1);
    expect(titleTextRenders).toBe(2);
    expect(topbarTitleRenders).toBe(4);
    expect(topbarIconRenders).toBe(2);
    expect(splitLabelRenders).toBe(3);
    expect(view.container.querySelector("[data-icon] button [data-emoji]")!.getAttribute("data-emoji")).toBe("🚀");
    expect(view.container.querySelector("[data-split-label] [data-emoji]")!.getAttribute("data-emoji")).toBe("🚀");
    expect(view.container.querySelector("[data-split-label]")!.textContent).toBe("Renamed Board");

    await act(async () => { queue.edit({ ...queue.content, title: "Untitled" }); });
    expect(view.container.querySelector("[data-title-text] .is-untitled")?.textContent).toBe("New whiteboard");
    expect(view.container.querySelector("[data-split-label] .is-untitled")?.textContent).toBe("New page");
    const input = view.container.querySelector<HTMLInputElement>("[data-wb-title] input")!;
    expect(input.value).toBe("");
    expect(input.getAttribute("placeholder")).toBe("New whiteboard");
    expect(queue.content.title).toBe("Untitled");

    // fallback の page.locked 変化 -> ロック状態を読む 2 部品が更新し、親は再描画しない。
    await act(async () => {
      queue.page = { ...queue.page, locked: true };
      queue.notify();
    });
    expect(parentRenders).toBe(1);
    expect(view.container.querySelector<HTMLButtonElement>("[data-icon] button")!.disabled).toBe(true);
    expect(view.container.querySelector<HTMLButtonElement>("[data-wb-title] button.topbar-page-icon")!.disabled).toBe(true);

    await view.unmount();
  });

  it("keeps inline actions in the embedded note header and none on locked notes", async () => {
    const page = makePage("n1", "Doc");
    const queue = new NoteSaveQueue(page, async () => page, () => {});
    const notes = makeNotesResult(queue, page);
    const screen = () => <NotesWorkspace notes={notes} listMode={false} embedded model="gpt-6-luna" reasoning="medium"
      onOpen={() => {}} onCreate={() => {}} onWorkspaceChange={() => {}} />;
    const view = mount(screen());
    const controls = () => Array.from(view.container.querySelectorAll(".notes-header-controls button"), (el) => el.textContent);
    try {
      await view.render();
      expect(controls()).toEqual(["Add icon", "Add cover"]);
      vi.stubGlobal("NoteFableNative", { postMessage: vi.fn(), canEditPageMeta: () => true });
      await view.render(screen());
      expect(controls()).toEqual(["Add icon", "Add cover"]);
      notes.pages = [{ ...page, locked: true }];
      await view.render(screen());
      expect(controls()).toEqual([]);
    } finally {
      await view.unmount();
      vi.unstubAllGlobals();
      queue.dispose();
    }
  });

  it("NoteSaveWarnings, SubscribedNotePageHeader, and SubscribedNoteFloatingToc update from queue changes without re-rendering their parent", async () => {
    const page = makePage("n1", "Doc", { blocks: [heading("h1", "Intro")] });
    const queue = new NoteSaveQueue(
      page,
      async () => { throw new NoteSaveError("Network down", 500); },
      () => {},
    );
    const notes = makeNotesResult(queue, page);
    const titleRef = { current: null as HTMLTextAreaElement | null };
    const editorRef = { current: null };
    const scrollRootRef = { current: null as HTMLElement | null };

    let parentRenders = 0;
    let warningsRenders = 0;
    let headerRenders = 0;
    let tocRenders = 0;

    function Parent() {
      parentRenders += 1;
      return (
        <div>
          <Profiler id="warnings" onRender={() => { warningsRenders += 1; }}>
            <NoteSaveWarnings notes={notes} />
          </Profiler>
          <Profiler id="header" onRender={() => { headerRenders += 1; }}>
            <SubscribedNotePageHeader queue={queue} editable titleRef={titleRef} editorRef={editorRef} />
          </Profiler>
          <Profiler id="toc" onRender={() => { tocRenders += 1; }}>
            <SubscribedNoteFloatingToc queue={queue} scrollRootRef={scrollRootRef} activeId="n1" />
          </Profiler>
        </div>
      );
    }

    const view = mount(<Parent />);
    await view.render();
    expect(parentRenders).toBe(1);
    expect(warningsRenders).toBe(1);
    expect(headerRenders).toBe(1);
    expect(tocRenders).toBe(1);
    const titleInput = () => {
      const el = view.container.querySelector<HTMLTextAreaElement>("textarea.notes-title")!;
      // linkedom では React の初回マウントが textarea.defaultValue に書き、更新時は textarea.value に書く。
      return el.value || el.defaultValue;
    };
    expect(view.container.querySelector(".notion-warning")).toBeNull();
    expect(titleInput()).toBe("Doc");
    expect(view.container.querySelector(".notes-floating-toc")!.textContent).toContain("Intro");

    // 見出しブロックの編集 -> TOC のみ更新し、親・warnings・header は再描画しない。
    await act(async () => {
      queue.edit({ ...queue.content, blocks: [heading("h1", "Intro"), heading("h2", "Details", 2)] });
    });
    expect(parentRenders).toBe(1);
    expect(warningsRenders).toBe(1);
    expect(headerRenders).toBe(1);
    expect(tocRenders).toBe(2);
    expect(view.container.querySelector(".notes-floating-toc")!.textContent).toContain("Details");

    // タイトル・アイコン変更 -> header のみ更新し、親・warnings・TOC は再描画しない。
    await act(async () => {
      queue.edit({ ...queue.content, title: "Updated Doc", icon: "📝" });
    });
    expect(parentRenders).toBe(1);
    expect(warningsRenders).toBe(1);
    expect(headerRenders).toBe(2);
    expect(tocRenders).toBe(2);
    expect(titleInput()).toBe("Updated Doc");
    expect(view.container.querySelector(".notes-icon [data-emoji]")!.getAttribute("data-emoji")).toBe("📝");

    // 保存失敗 -> warnings のみ更新し、親・header・TOC は再描画しない。
    await act(async () => { await queue.flush(); });
    expect(parentRenders).toBe(1);
    expect(warningsRenders).toBe(2);
    expect(headerRenders).toBe(2);
    expect(tocRenders).toBe(2);
    expect(view.container.querySelector(".notion-warning")!.textContent).toContain("Network down");

    // 外部衝突 -> warnings が Conflict の 2 ボタンへ切り替わり、親は再描画しない。
    await act(async () => {
      queue.status = "conflict";
      queue.error = "Changed in another tab";
      queue.latest = makePage("n1", "Other", { version: 2 });
      queue.notify();
    });
    expect(parentRenders).toBe(1);
    expect(view.container.querySelector(".notion-warning")!.textContent).toContain("Save as new page");
    expect(view.container.querySelector(".notion-warning")!.textContent).toContain("Load latest");

    await view.unmount();
  });

  it("NotesWorkspace does not re-render itself, Parent, PageAssistant, or NotePageHeader on note body edits, canvas edits, placeholder edits, or presentation", async () => {
    // 1. ノートページ
    const notePage = makePage("n1", "Note One", { blocks: [paragraph("b1", "start")] });
    const noteQueue = new NoteSaveQueue(notePage, async (c, v) => ({ ...notePage, ...c, version: v + 1 }), () => {});
    const noteNotes = makeNotesResult(noteQueue, notePage);

    let parentRenders = 0;
    function NoteHost() {
      parentRenders += 1;
      return (
        <NotesWorkspace
          notes={noteNotes}
          listMode={false}
          model="gpt-6-luna"
          reasoning="medium"
          onOpen={() => {}}
          onCreate={() => {}}
          onWorkspaceChange={() => {}}
        />
      );
    }
    const view = mount(<NoteHost />);
    await view.render();
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.noteEditorRenders).toBe(1);
    expect(mocks.pageAssistantRenders).toBe(1);
    expect(mocks.presentPlayerRenders).toBe(0);

    // 本文 10 回編集 -> Parent・NotesWorkspace・PageAssistant・PresentPlayer は 0 回再描画、NoteEditor は最新 blocks を受け取る。
    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        mocks.noteEditorOnChange?.([paragraph("b1", `line-${i}`)]);
      });
    }
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.pageAssistantRenders).toBe(1);
    expect(mocks.presentPlayerRenders).toBe(0);
    expect(mocks.noteEditorRenders).toBe(11);
    expect(mocks.noteEditorBlocks).toEqual([paragraph("b1", "line-10")]);

    // タイトル変更 -> PageAssistant は最新 title を受け取り、Parent・NotesWorkspace は再描画しない
    // （題名の高さ合わせは題名を購読する SubscribedNotePageHeader が行い、アプリでも題名の入力で一覧を書き直さない）。
    await act(async () => {
      noteQueue.edit({ ...noteQueue.content, title: "Note Renamed" });
    });
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.pageAssistantRenders).toBe(2);
    expect(mocks.pageAssistantTitle).toBe("Note Renamed");

    // 放映開始 -> SubscribedNotePresentPlayer がマウントされて最新の title / blocks を受け取り、編集でも追従する。
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SLIDES_EVENTS.command, { detail: { action: "present" } }));
    });
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.presentPlayerRenders).toBe(1);
    expect(mocks.presentPlayerTitle).toBe("Note Renamed");

    await act(async () => {
      noteQueue.edit({ ...noteQueue.content, blocks: [paragraph("b1", "presenting body")] });
    });
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.presentPlayerBlocks).toEqual([paragraph("b1", "presenting body")]);

    await act(async () => {
      noteQueue.edit({ ...noteQueue.content, title: "Presenting Live" });
    });
    expect(parentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.presentPlayerTitle).toBe("Presenting Live");

    await view.unmount();

    // 2. キャンバス（ホワイトボード）ページ
    mocks.workspaceRenders = 0;
    const wbPage = makePage("wb1", "Board", {
      kind: "whiteboard",
      data: { elements: [{ id: "e1", type: "rectangle" }] } as NotePage["data"],
    });
    const wbQueue = new NoteSaveQueue(wbPage, async (c, v) => ({ ...wbPage, ...c, version: v + 1 }), () => {});
    const wbNotes = makeNotesResult(wbQueue, wbPage);

    let wbParentRenders = 0;
    function WhiteboardHost() {
      wbParentRenders += 1;
      return (
        <NotesWorkspace
          notes={wbNotes}
          listMode={false}
          model="gpt-6-luna"
          reasoning="medium"
          onOpen={() => {}}
          onCreate={() => {}}
          onWorkspaceChange={() => {}}
        />
      );
    }
    const wbView = mount(<WhiteboardHost />);
    await wbView.render();
    expect(wbParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.canvasEditorRenders).toBe(1);
    expect(mocks.canvasEditorProps?.saveStatus).toBe("saved");

    await act(async () => {
      mocks.canvasEditorProps?.onChange({ elements: [{ id: "e1", type: "rectangle" }, { id: "e2", type: "text" }] });
    });
    expect(wbParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.canvasEditorRenders).toBe(2);
    expect(mocks.canvasEditorProps?.saveStatus).toBe("pending");

    await act(async () => { await wbQueue.flush(); });
    expect(wbParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.canvasEditorProps?.saveStatus).toBe("saved");
    expect(mocks.canvasEditorProps?.version).toBe(2);

    await wbView.unmount();

    // 3. キャンバス仮画面（SubscribedCanvasPagePlaceholder：本体データ未到着時）
    mocks.workspaceRenders = 0;
    mocks.placeholderRenders = 0;
    mocks.placeholderTitle = "";
    const emptyWbPage = makePage("wb2", "Placeholder Board", { kind: "whiteboard" });
    const emptyWbQueue = new NoteSaveQueue(emptyWbPage, async (c, v) => ({ ...emptyWbPage, ...c, version: v + 1 }), () => {});
    const emptyWbNotes = makeNotesResult(emptyWbQueue, emptyWbPage);

    let placeholderParentRenders = 0;
    function PlaceholderHost() {
      placeholderParentRenders += 1;
      return (
        <NotesWorkspace
          notes={emptyWbNotes}
          listMode={false}
          model="gpt-6-luna"
          reasoning="medium"
          onOpen={() => {}}
          onCreate={() => {}}
          onWorkspaceChange={() => {}}
        />
      );
    }
    const phView = mount(<PlaceholderHost />);
    await phView.render();
    expect(placeholderParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.placeholderRenders).toBe(1);
    expect(mocks.placeholderTitle).toBe("Placeholder Board");

    await act(async () => {
      emptyWbQueue.edit({ ...emptyWbQueue.content, title: "Updated Placeholder" });
    });
    expect(placeholderParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(1);
    expect(mocks.placeholderRenders).toBe(2);
    expect(mocks.placeholderTitle).toBe("Updated Placeholder");

    // 4. loadLatest で本体 data が到着 -> NotesWorkspace の hasCanvasData 購読が切り替わり、親は 0 回再描画のまま CanvasEditor へ移行する。
    mocks.canvasEditorRenders = 0;
    await act(async () => {
      emptyWbQueue.loadLatest({
        ...emptyWbPage,
        title: "Hydrated Board",
        version: 2,
        data: { elements: [{ id: "e1", type: "rectangle" }] } as NotePage["data"],
      });
    });
    expect(placeholderParentRenders).toBe(1);
    expect(mocks.workspaceRenders).toBe(2);
    expect(mocks.canvasEditorRenders).toBe(1);
    expect(mocks.canvasEditorProps?.title).toBe("Hydrated Board");

    await phView.unmount();
  });
});
