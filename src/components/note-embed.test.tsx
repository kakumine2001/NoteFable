import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import type { Block } from "@blocknote/core";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import type { NotePage } from "@/types/notes";
import type { EmbedApi, NativeMessage } from "@/lib/native-bridge";

// NoteEditor / PageAssistant / バックリンク / 遅延ダイアログは本体テスト対象外なので軽量スタブに差し替え、
// NoteEmbed 本体のメッセージ橋渡し（ready / meta / saveState / flushed / missing）と描画回数だけを切り出して検証する。
const editorBridge = vi.hoisted(() => ({
  queue: null as NoteQueueHandle | null,
  onChange: null as ((blocks: Block[]) => void) | null,
  lastBlocks: null as Block[] | null,
  noteEmbedRenders: 0,
  noteEditorRenders: 0,
  pageAssistantRenders: 0,
  backlinksRenders: 0,
}));

vi.mock("@/components/canvas-editors", () => ({
  CANVAS_EDITORS: {},
  pageEditor: () => function StubNoteEditor(props: { uploadQueue: NoteQueueHandle; blocks: Block[]; onChange: (blocks: Block[]) => void }) {
    editorBridge.noteEditorRenders += 1;
    editorBridge.queue = props.uploadQueue;
    editorBridge.onChange = props.onChange;
    editorBridge.lastBlocks = props.blocks;
    return null;
  },
}));
vi.mock("@/components/page-assistant", () => ({
  PageAssistant: () => {
    editorBridge.pageAssistantRenders += 1;
    return null;
  },
}));
vi.mock("@/components/note-backlinks", () => ({
  NoteBacklinksSection: () => {
    editorBridge.backlinksRenders += 1;
    return null;
  },
}));
vi.mock("@/components/draw-diagram-dialog", () => ({ DrawDiagramHost: () => null }));
vi.mock("@/components/slides-wizard", () => ({ SlidesWizardHost: () => null }));
vi.mock("@/components/ai-generate-panel", () => ({ AiGenerateHost: () => null, WorkspaceAiEntry: () => null }));
vi.mock("@/components/pptx-import-dialog", () => ({ PptxImportHost: () => null }));
vi.mock("@/lib/lazy-dialogs", () => ({
  AI_CREATION_INTENT_HANDLERS: {},
  LazyCanvasPagePlaceholder: () => null,
  LazyNoteHistoryDialog: () => null,
  useIdlePreloadLazyDialogs: () => {
    editorBridge.noteEmbedRenders += 1;
  },
}));
vi.mock("@/lib/i18n/blocknote-locales", () => ({ loadBlockNoteDictionary: () => Promise.resolve() }));
vi.mock("@/lib/preload-editor", () => ({ preloadPageEditor: () => {} }));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let NoteEmbed: typeof import("./note-embed").NoteEmbed;

function makePage(id: string, title: string, version = 1, blocks: Block[] = []): NotePage {
  return {
    id,
    kind: "note",
    title,
    icon: null,
    cover: null,
    coverPosition: null,
    blocks,
    version,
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

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
    clear: () => { map.clear(); },
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() { return map.size; },
  };
}

function installDom(initialHref: string) {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  const win = dom.window as unknown as Window & {
    NoteFableNative?: { postMessage: (json: string) => void };
    notefableEmbed?: EmbedApi;
    location: { href: string };
    history: { state: unknown; replaceState: (state: unknown, title: string, url?: string | URL | null) => void; pushState: (state: unknown, title: string, url?: string | URL | null) => void };
    localStorage: Storage;
    matchMedia: (query: string) => MediaQueryList;
  };
  let href = initialHref;
  const storage = createMemoryStorage();
  const history = {
    state: null as unknown,
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      history.state = state;
      if (url) href = new URL(String(url), href).href;
    },
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      history.state = state;
      if (url) href = new URL(String(url), href).href;
    },
  };
  Object.defineProperty(win, "location", {
    configurable: true,
    value: {
      get href() { return href; },
      set href(next: string) { href = next; },
      get origin() { return new URL(href).origin; },
      get pathname() { return new URL(href).pathname; },
      get search() { return new URL(href).search; },
      get host() { return new URL(href).host; },
      get protocol() { return new URL(href).protocol; },
    },
  });
  Object.defineProperty(win, "history", { configurable: true, value: history });
  Object.defineProperty(win, "localStorage", { configurable: true, value: storage });
  win.matchMedia = () => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false } as MediaQueryList);
  // linkedom の Element には scrollHeight の既定が無いため、title textarea の高さ合わせ用に補う。
  Object.defineProperty(dom.window.HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 40 });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.assign(globalThis, {
    window: win,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    SVGElement: dom.window.SVGElement,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return { win, dom, storage };
}

beforeAll(async () => {
  installDom("https://app.notefable.com/note-embed?page=p1");
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ NoteEmbed } = await import("./note-embed"));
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

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

describe("NoteEmbed native message sequence", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    editorBridge.queue = null;
    editorBridge.onChange = null;
    editorBridge.lastBlocks = null;
    editorBridge.noteEmbedRenders = 0;
    editorBridge.noteEditorRenders = 0;
    editorBridge.pageAssistantRenders = 0;
    editorBridge.backlinksRenders = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("shows an empty editor with a localized placeholder while sending the sentinel to native", async () => {
    vi.useFakeTimers();
    const { win } = installDom("https://app.notefable.com/note-embed?page=p1");
    const messages: NativeMessage[] = [];
    win.NoteFableNative = { postMessage: (json: string) => { messages.push(JSON.parse(json)); } };
    globalThis.fetch = vi.fn(async () => jsonResponse({ page: makePage("p1", "Untitled") }));
    const view = mount(<NoteEmbed />);
    await act(async () => {
      view.render();
      await flushMicrotasks();
    });
    const input = view.container.querySelector<HTMLTextAreaElement>("textarea.notes-title")!;
    expect(input.value).toBe("");
    expect(input.getAttribute("placeholder")).toBe("New page");
    expect(messages).toContainEqual(expect.objectContaining({ type: "ready", page: expect.objectContaining({ title: "Untitled" }) }));
    await view.unmount();
  });

  it("reports unsaved and never claims the pending file as a recoverable draft when flush times out", async () => {
    vi.useFakeTimers();
    const { win } = installDom("https://app.notefable.com/note-embed?page=p1");
    const messages: NativeMessage[] = [];
    win.NoteFableNative = { postMessage: (json: string) => { messages.push(JSON.parse(json)); } };
    const block = { id: "a", type: "image", props: { url: "" }, children: [] } as unknown as Block;
    globalThis.fetch = vi.fn(async () => jsonResponse({ page: makePage("p1", "Saved", 1, [block]) }));
    const view = mount(<NoteEmbed />);
    await act(async () => { view.render(); await flushMicrotasks(); });
    const queue = editorBridge.queue!;
    let task!: NonNullable<ReturnType<typeof queue.uploads.begin>>;
    await act(async () => { task = queue.uploads.begin({ id: "a", type: "image", url: "" }, 0)!; });
    expect(messages.at(-1)).toEqual({ type: "saveState", state: "unsaved" });
    await act(async () => {
      const result = win.notefableEmbed!.flush("uploading");
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await result).toBe(false);
    });
    expect(messages.at(-1)).toEqual({ type: "flushed", requestId: "uploading", ok: false, kept: false });
    await act(async () => { task.finish(true); });
    expect(messages.at(-1)).toEqual({ type: "saveState", state: "saved" });
    await view.unmount();
  });

  it("posts the exact native message sequence across load, body edit, autosave, title/icon edits, flush, error, conflict, and 404 gone", async () => {
    vi.useFakeTimers();
    const { win } = installDom("https://app.notefable.com/note-embed?page=p1");
    const messages: NativeMessage[] = [];
    win.NoteFableNative = {
      postMessage(json: string) {
        messages.push(JSON.parse(json) as NativeMessage);
      },
    };

    const initial = makePage("p1", "Hello", 1, [paragraph("b1", "init")]);
    let pageToRead = initial;
    let patchDeferred: Deferred<Response> | null = null;
    let nextPatchHandler: (body: Record<string, unknown>) => Promise<Response> = async (body) => {
      const nextVersion = Number(body.version) + 1;
      return jsonResponse({
        version: nextVersion,
        page: {
          ...initial,
          title: String(body.title ?? initial.title).trim() || "Untitled",
          icon: (body.icon as string | null) ?? null,
          version: nextVersion,
        },
      });
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url === "/api/pages/p1") {
        return jsonResponse({ page: pageToRead });
      }
      if (method === "PATCH" && url === "/api/pages/p1") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return nextPatchHandler(body);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const view = mount(<NoteEmbed />);
    await act(async () => {
      view.render();
      await flushMicrotasks();
    });

    const mark = () => {
      const slice = messages.slice();
      messages.length = 0;
      return slice;
    };

    const onLoad = mark();

    // 1. Body edit + deferred autosave (unsaved -> saving -> meta(v2) + saved)
    patchDeferred = deferred<Response>();
    nextPatchHandler = () => patchDeferred!.promise;
    await act(async () => {
      editorBridge.onChange?.([paragraph("b1", "body 1")]);
      await flushMicrotasks();
    });
    const afterBodyEdit1 = mark();

    await act(async () => {
      editorBridge.onChange?.([paragraph("b1", "body 2")]);
      await flushMicrotasks();
    });
    const afterBodyEdit2 = mark();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    });
    const duringSave = mark();

    await act(async () => {
      patchDeferred!.resolve(jsonResponse({
        version: 2,
        page: { ...initial, title: "Hello", icon: null, version: 2 },
      }));
      await flushMicrotasks();
    });
    const afterSave = mark();

    // 2. Title edit via textarea + icon edit via window.notefableEmbed.pageIcon + window.notefableEmbed.flush("req-1")
    patchDeferred = deferred<Response>();
    nextPatchHandler = () => patchDeferred!.promise;
    const titleInput = view.container.querySelector<HTMLTextAreaElement>("textarea.notes-title")!;
    await act(async () => {
      // linkedom の textarea は React の onChange 発火に native input + value 更新を使う。
      const propsKey = Object.keys(titleInput).find((key) => key.startsWith("__reactProps$"));
      const reactProps = propsKey ? (titleInput as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey] : undefined;
      titleInput.value = "Renamed";
      if (reactProps?.onChange) reactProps.onChange({ target: titleInput, currentTarget: titleInput });
      else titleInput.dispatchEvent(new Event("input", { bubbles: true }));
      await flushMicrotasks();
    });
    const afterTitleEdit = mark();

    await act(async () => {
      expect(win.notefableEmbed?.pageIcon("🚀", "p1")).toBe(true);
      await flushMicrotasks();
    });
    const afterIconEdit = mark();

    let flushPromise!: Promise<boolean>;
    await act(async () => {
      flushPromise = win.notefableEmbed!.flush("req-1");
      await flushMicrotasks();
    });
    const duringFlush = mark();

    await act(async () => {
      patchDeferred!.resolve(jsonResponse({
        version: 3,
        page: { ...initial, title: "Renamed", icon: "🚀", version: 3 },
      }));
      expect(await flushPromise).toBe(true);
      await flushMicrotasks();
    });
    const afterFlush = mark();

    // 3. Temporary save error -> error + flush kept: true
    nextPatchHandler = async () => jsonResponse({ error: "Server busy" }, 500);
    await act(async () => {
      editorBridge.onChange?.([paragraph("b1", "offline draft")]);
      await flushMicrotasks();
    });
    const afterEditBeforeError = mark();
    await act(async () => {
      expect(await win.notefableEmbed!.flush("req-err")).toBe(false);
      await flushMicrotasks();
    });
    const afterErrorFlush = mark();

    // 4. 409 Conflict -> saveState conflict
    nextPatchHandler = async () => jsonResponse({
      error: "Conflict",
      page: makePage("p1", "Server Title", 4, [paragraph("b1", "server")]),
    }, 409);
    await act(async () => {
      expect(await win.notefableEmbed!.flush("req-conflict")).toBe(false);
      await flushMicrotasks();
    });
    const afterConflictFlush = mark();

    // 5. Load latest -> clears conflict, then edit + 404 gone -> error + missing
    pageToRead = makePage("p1", "Server Title", 4, [paragraph("b1", "server")]);
    const loadLatestBtn = Array.from(view.container.querySelectorAll("button")).find((btn) => btn.textContent === "Load latest")!;
    win.confirm = () => true;
    await act(async () => {
      loadLatestBtn.click();
      await flushMicrotasks();
    });
    const afterLoadLatest = mark();
    pageToRead = initial;

    nextPatchHandler = async () => jsonResponse({ error: "Not found" }, 404);
    await act(async () => {
      editorBridge.onChange?.([paragraph("b1", "trashed draft")]);
      await flushMicrotasks();
    });
    const afterEditBeforeGone = mark();
    await act(async () => {
      expect(await win.notefableEmbed!.flush("req-404")).toBe(false);
      await flushMicrotasks();
    });
    const afterGoneFlush = mark();

    // 6. Close and reopen the same page via openPage -> must post ready + saveState again
    await act(async () => {
      expect(win.notefableEmbed?.close()).toBe(true);
      await flushMicrotasks();
    });
    const afterClose = mark();

    await act(async () => {
      expect(win.notefableEmbed?.openPage("p1")).toBe(true);
      await flushMicrotasks();
    });
    const afterReopen = mark();

    expect(onLoad).toEqual([
      { type: "ready", page: { id: "p1", title: "Hello", icon: null, kind: "note", version: 1 } },
      { type: "saveState", state: "saved" },
    ]);
    expect(afterBodyEdit1).toEqual([{ type: "saveState", state: "unsaved" }]);
    expect(afterBodyEdit2).toEqual([]);
    expect(duringSave).toEqual([{ type: "saveState", state: "saving" }]);
    expect(afterSave).toEqual([
      { type: "meta", title: "Hello", icon: null, version: 2 },
      { type: "saveState", state: "saved" },
    ]);
    expect(afterTitleEdit).toEqual([
      { type: "meta", title: "Renamed", icon: null, version: 2 },
      { type: "saveState", state: "unsaved" },
    ]);
    expect(afterIconEdit).toEqual([
      { type: "meta", title: "Renamed", icon: "🚀", version: 2 },
    ]);
    expect(duringFlush).toEqual([{ type: "saveState", state: "saving" }]);
    expect(afterFlush).toEqual([
      { type: "meta", title: "Renamed", icon: "🚀", version: 3 },
      { type: "flushed", requestId: "req-1", ok: true },
      { type: "saveState", state: "saved" },
    ]);
    expect(afterEditBeforeError).toEqual([{ type: "saveState", state: "unsaved" }]);
    expect(afterErrorFlush).toEqual([
      { type: "flushed", requestId: "req-err", ok: false, kept: true },
      { type: "saveState", state: "error" },
    ]);
    expect(afterConflictFlush).toEqual([
      { type: "flushed", requestId: "req-conflict", ok: false, kept: false },
      { type: "saveState", state: "conflict" },
    ]);
    expect(afterLoadLatest).toEqual([
      { type: "meta", title: "Server Title", icon: null, version: 4 },
      { type: "saveState", state: "saved" },
    ]);
    expect(afterEditBeforeGone).toEqual([{ type: "saveState", state: "unsaved" }]);
    expect(afterGoneFlush).toEqual([
      { type: "flushed", requestId: "req-404", ok: false, kept: true },
      { type: "saveState", state: "error" },
      { type: "missing", id: "p1" },
    ]);
    expect(afterClose).toEqual([]);
    // gone 状態のキューを閉じて開き直すと、サーバーから再取得して未保存下書きと照合し ready + saveState を送り直す。
    expect(afterReopen).toEqual([
      { type: "ready", page: { id: "p1", title: "Server Title", icon: null, kind: "note", version: 1 } },
      { type: "saveState", state: "conflict" },
    ]);

    await view.unmount();
  });

  it("posts conflict on external page-updated while dirty, updates locked state on page-meta, and posts ready for Save as new page", async () => {
    vi.useFakeTimers();
    const { win } = installDom("https://app.notefable.com/note-embed?page=p1");
    const messages: NativeMessage[] = [];
    win.NoteFableNative = {
      postMessage(json: string) {
        messages.push(JSON.parse(json) as NativeMessage);
      },
    };

    const initial = makePage("p1", "Draft Note", 1, [paragraph("b1", "init")]);
    const copyPage = makePage("p2", "Draft Note (copy)", 1, [paragraph("b1", "local edit")]);
    const { getAiGenerate, openAiGenerate } = await import("@/lib/ai-generate-jobs");

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url === "/api/pages/p1") {
        return jsonResponse({ page: initial });
      }
      if (method === "POST" && url === "/api/pages") {
        return jsonResponse({ page: copyPage }, 201);
      }
      if (method === "GET" && url === "/api/pages/generate") return jsonResponse({ scope: "local" });
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const view = mount(<NoteEmbed />);
    await act(async () => {
      view.render();
      await flushMicrotasks();
    });

    const mark = () => {
      const slice = messages.slice();
      messages.length = 0;
      return slice;
    };

    const onLoad = mark();

    // 外部（チャット等）からロック変更（notefable:page-meta）が来ると即座にタイトル入力が disabled になり pageIcon も拒否される。
    await act(async () => {
      win.dispatchEvent(new CustomEvent("notefable:page-meta", {
        detail: { ...initial, locked: true },
      }));
      await flushMicrotasks();
    });
    const titleInput = view.container.querySelector<HTMLTextAreaElement>("textarea.notes-title")!;
    expect(titleInput.disabled).toBe(true);
    expect(win.notefableEmbed?.pageIcon("🔒", "p1")).toBe(false);

    // ロック解除
    await act(async () => {
      win.dispatchEvent(new CustomEvent("notefable:page-meta", {
        detail: { ...initial, locked: false },
      }));
      await flushMicrotasks();
    });
    expect(titleInput.disabled).toBe(false);

    // 未保存の編集がある状態で外部から新しい版（notefable:page-updated）が届くと conflict になる。
    await act(async () => {
      editorBridge.onChange?.([paragraph("b1", "local edit")]);
      await flushMicrotasks();
    });
    const afterEdit = mark();

    await act(async () => {
      win.dispatchEvent(new CustomEvent("notefable:page-updated", {
        detail: makePage("p1", "Chat Updated", 2, [paragraph("b1", "from chat")]),
      }));
      await flushMicrotasks();
    });
    const afterExternalConflict = mark();

    // 「Save as new page」で副本を作ると新ページの ready + saveState が送られる。
    const saveCopyBtn = Array.from(view.container.querySelectorAll("button")).find((btn) => btn.textContent === "Save as new page")!;
    await act(async () => {
      saveCopyBtn.click();
      openAiGenerate({ parentId: "p1", prompt: "Original destination" });
      expect(getAiGenerate()).not.toBeNull();
      await flushMicrotasks();
    });
    const afterSaveCopy = mark();
    expect(getAiGenerate()).toBeNull();

    expect(onLoad).toEqual([
      { type: "ready", page: { id: "p1", title: "Draft Note", icon: null, kind: "note", version: 1 } },
      { type: "saveState", state: "saved" },
    ]);
    expect(afterEdit).toEqual([{ type: "saveState", state: "unsaved" }]);
    expect(afterExternalConflict).toEqual([{ type: "saveState", state: "conflict" }]);
    expect(afterSaveCopy).toEqual([
      { type: "ready", page: { id: "p2", title: "Draft Note (copy)", icon: null, kind: "note", version: 1 } },
      { type: "saveState", state: "saved" },
    ]);
    expect(win.location.href).toBe("https://app.notefable.com/note-embed?page=p2");

    await view.unmount();
  });

  it("causes 0 NoteEmbed renders across 10 body edits, saving start, and save error while still posting native messages", async () => {
    vi.useFakeTimers();
    const { win } = installDom("https://app.notefable.com/note-embed?page=p1");
    const messages: NativeMessage[] = [];
    win.NoteFableNative = {
      postMessage(json: string) {
        messages.push(JSON.parse(json) as NativeMessage);
      },
    };

    const initial = makePage("p1", "Isolated Embed", 1, [paragraph("b1", "init")]);
    let patchDeferred: Deferred<Response> | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url === "/api/pages/p1") {
        return jsonResponse({ page: initial });
      }
      if (method === "PATCH" && url === "/api/pages/p1") {
        patchDeferred = deferred<Response>();
        return patchDeferred.promise;
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const view = mount(<NoteEmbed />);
    await act(async () => {
      view.render();
      await flushMicrotasks();
    });
    messages.length = 0;
    const rendersAfterLoad = editorBridge.noteEmbedRenders;
    const assistantAfterLoad = editorBridge.pageAssistantRenders;
    const backlinksAfterLoad = editorBridge.backlinksRenders;

    // 1. 10 body edits -> 0 NoteEmbed / PageAssistant / NoteBacklinks renders, posts only one saveState: "unsaved".
    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        editorBridge.onChange?.([paragraph("b1", `text-${i}`)]);
        await flushMicrotasks();
      });
    }
    expect(editorBridge.noteEmbedRenders - rendersAfterLoad).toBe(0);
    expect(editorBridge.pageAssistantRenders - assistantAfterLoad).toBe(0);
    expect(editorBridge.backlinksRenders - backlinksAfterLoad).toBe(0);
    expect(messages).toEqual([{ type: "saveState", state: "unsaved" }]);
    messages.length = 0;

    // 2. Autosave starts (pending -> saving) -> 0 NoteEmbed renders, posts saveState: "saving".
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
    });
    expect(editorBridge.noteEmbedRenders - rendersAfterLoad).toBe(0);
    expect(messages).toEqual([{ type: "saveState", state: "saving" }]);
    messages.length = 0;

    // 3. Save fails (500) -> 0 NoteEmbed renders, posts saveState: "error" and renders warning alert.
    await act(async () => {
      patchDeferred!.resolve(jsonResponse({ error: "Offline" }, 500));
      await flushMicrotasks();
    });
    expect(editorBridge.noteEmbedRenders - rendersAfterLoad).toBe(0);
    expect(messages).toEqual([{ type: "saveState", state: "error" }]);
    expect(view.container.textContent).toContain("Offline");
    messages.length = 0;

    // 4. Retry succeeds with version 2 -> 1 NoteEmbed render (from upsertSummary(data.page) updating pages version/updatedAt),
    // posts meta(v2) + saveState: "saved", and clears warning alert.
    await act(async () => {
      const retryBtn = Array.from(view.container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Retry save"))!;
      retryBtn.click();
      await flushMicrotasks();
    });
    expect(editorBridge.noteEmbedRenders - rendersAfterLoad).toBe(0);
    expect(messages).toEqual([{ type: "saveState", state: "saving" }]);
    messages.length = 0;

    await act(async () => {
      patchDeferred!.resolve(jsonResponse({
        version: 2,
        page: { ...initial, version: 2, updatedAt: "2026-12-10T00:01:00.000Z" },
      }));
      await flushMicrotasks();
    });
    expect(editorBridge.noteEmbedRenders - rendersAfterLoad).toBe(1);
    expect(messages).toEqual([
      { type: "meta", title: "Isolated Embed", icon: null, version: 2 },
      { type: "saveState", state: "saved" },
    ]);
    expect(view.container.textContent).not.toContain("Offline");

    await view.unmount();
  });
});
