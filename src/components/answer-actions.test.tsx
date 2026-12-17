import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginAnswerHistory, markAnswerPagesUnavailable, restoreAnswerPage } from "@/lib/answer-save-state";
import { persistableMessages } from "@/lib/persistent-cache";
import * as realAnswerExport from "@/lib/answer-export";
import { zh } from "@/lib/i18n/messages/zh";
import { createTranslator } from "@/lib/i18n/translate";

const hookRuntime = vi.hoisted(() => {
  type EffectRecord = { deps?: unknown[]; cleanup?: (() => void) | void; fn: () => (() => void) | void };
  let states: unknown[] = [];
  let refs: { current: unknown }[] = [];
  let callbacks: { deps?: unknown[]; fn: unknown }[] = [];
  let effects: EffectRecord[] = [];
  let pendingEffects: number[] = [];
  let subs: Array<{ unsubscribe?: () => void }> = [];
  let stateIdx = 0;
  let refIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let subIdx = 0;
  let idIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let currentTree: unknown;
  let rerenderScheduled = false;
  let generation = 0;

  const depsChanged = (prev?: unknown[], next?: unknown[]) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));

  function flushEffects() {
    while (pendingEffects.length) {
      const idx = pendingEffects.shift()!;
      const rec = effects[idx];
      if (!rec) continue;
      if (typeof rec.cleanup === "function") rec.cleanup();
      rec.cleanup = rec.fn();
    }
  }

  function render() {
    if (!renderFn) return;
    stateIdx = 0;
    refIdx = 0;
    cbIdx = 0;
    effectIdx = 0;
    subIdx = 0;
    idIdx = 0;
    currentTree = renderFn();
    flushEffects();
  }

  function scheduleRender() {
    if (rerenderScheduled) return;
    rerenderScheduled = true;
    queueMicrotask(() => {
      rerenderScheduled = false;
      render();
    });
  }

  return {
    reset() {
      generation += 1;
      for (const rec of effects) if (typeof rec.cleanup === "function") rec.cleanup();
      for (const sub of subs) sub.unsubscribe?.();
      states = [];
      refs = [];
      callbacks = [];
      effects = [];
      pendingEffects = [];
      subs = [];
      renderFn = null;
      currentTree = undefined;
      rerenderScheduled = false;
    },
    mount(fn: () => unknown) {
      renderFn = fn;
      render();
      return {
        get tree() { return currentTree; },
        rerender() { render(); },
      };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateIdx++;
      const owner = generation;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
      const setState = (next: T | ((prev: T) => T)) => {
        if (owner !== generation) return;
        const value = typeof next === "function" ? (next as (prev: T) => T)(states[idx] as T) : next;
        if (!Object.is(states[idx], value)) {
          states[idx] = value;
          scheduleRender();
        }
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(initial: T) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) {
      const idx = cbIdx++;
      const prev = callbacks[idx];
      if (!prev || depsChanged(prev.deps, deps)) callbacks[idx] = { deps, fn };
      return callbacks[idx].fn as T;
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { deps, cleanup: prev?.cleanup, fn };
        pendingEffects.push(idx);
      }
    },
    useLayoutEffect: vi.fn(),
    useContext: () => false,
    useId: () => `id-${idIdx++}`,
    useSyncExternalStore<T>(subscribe: (listener: () => void) => () => void, getSnapshot: () => T) {
      const idx = subIdx++;
      const owner = generation;
      if (!subs[idx]) {
        subs[idx] = {
          unsubscribe: subscribe(() => {
            if (owner === generation) scheduleRender();
          }),
        };
      }
      return getSnapshot();
    },
  };
});

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useCallback: hookRuntime.useCallback,
  useEffect: hookRuntime.useEffect,
  useLayoutEffect: hookRuntime.useLayoutEffect,
  useContext: hookRuntime.useContext,
  useId: hookRuntime.useId,
  useSyncExternalStore: hookRuntime.useSyncExternalStore,
}));
vi.mock("react-dom", async (original) => ({
  ...await original<typeof import("react-dom")>(),
  createPortal: (node: unknown) => node,
}));
let t = createTranslator({});
vi.mock("@/components/i18n-provider", () => ({ useT: () => t }));
vi.mock("@/lib/use-back-to-close", () => ({
  useBackToClose: vi.fn(),
}));
vi.mock("@/components/draw-diagram-dialog", () => ({
  useDiagramJob: () => null,
}));

import { AnswerActions, resetAnswerSaveStateForTests, setAnswerExportLoaderForTests } from "./answer-actions";
import { isKeepingDraftsForReload, resetKeepDraftsForReloadForTests } from "@/lib/pending-draft";

type ElementLike = { type?: unknown; props?: Record<string, unknown> };

// Turbopack の実行時がチャンクをダウンロードできなかったときと同じ形の Error。
function chunkLoadError(message: string) {
  return Object.assign(new Error(message), { name: "ChunkLoadError" });
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as ElementLike).props;
    return props && "children" in props ? textOf(props.children) : "";
  }
  return "";
}

function findElement(node: unknown, predicate: (el: ElementLike) => boolean): ElementLike | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementLike;
  if (el.type && predicate(el)) return el;
  return el.props && "children" in el.props ? findElement(el.props.children, predicate) : null;
}

function findAll(node: unknown, predicate: (el: ElementLike) => boolean, found: ElementLike[] = []): ElementLike[] {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found);
    return found;
  }
  const el = node as ElementLike;
  if (el.type && predicate(el)) found.push(el);
  if (el.props && "children" in el.props) findAll(el.props.children, predicate, found);
  return found;
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function installBrowserStubs() {
  const dispatched: Event[] = [];
  const createdBlobs: Blob[] = [];
  const clickedLinks: Array<{ href: string; download: string }> = [];
  const fakeWindow = {
    location: { origin: "https://app.notefable.com" },
    dispatchEvent: vi.fn((event: Event) => {
      dispatched.push(event);
      return true;
    }),
    setTimeout: vi.fn(() => 1),
  };
  const fakeDocument = {
    body: {
      appendChild: vi.fn(),
    },
    createElement: vi.fn(() => {
      const link = {
        href: "",
        download: "",
        hidden: false,
        click: vi.fn(() => { clickedLinks.push({ href: link.href, download: link.download }); }),
        remove: vi.fn(),
      };
      return link;
    }),
  };
  const createObjectURL = vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
    createdBlobs.push(blob as Blob);
    return `blob:mock/${createdBlobs.length}`;
  });
  const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  return { fakeWindow, dispatched, createdBlobs, clickedLinks, createObjectURL, revokeObjectURL };
}

function openOptionsMenu(mounted: { tree: unknown }) {
  const triggerButton = findElement(mounted.tree, (el) => el.type === "button" && el.props?.["aria-label"] === t("More answer options"))!;
  const fakeTrigger = { getBoundingClientRect: () => ({ left: 0, right: 24, top: 0, bottom: 24 } as DOMRect) };
  (triggerButton.props?.onClick as (event: { currentTarget: unknown }) => void)({ currentTarget: fakeTrigger });
}

describe("AnswerActions lazy answer-export loading", () => {
  beforeEach(() => {
    t = createTranslator({});
    hookRuntime.reset();
    resetAnswerSaveStateForTests();
    setAnswerExportLoaderForTests();
    vi.clearAllMocks();
  });

  afterEach(() => {
    hookRuntime.reset();
    resetAnswerSaveStateForTests();
    setAnswerExportLoaderForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the menu and report for an error without offering to copy or save it", async () => {
    installBrowserStubs();
    const actions = { regenerate: vi.fn(), branch: vi.fn(), edit: vi.fn(), dismissEditDraft: vi.fn(), showVersion: vi.fn(), drawDiagram: vi.fn() };
    const mounted = hookRuntime.mount(() => AnswerActions({
      sessionId: "s1", messageId: "c123456789012345678901", conversationTitle: "Chat", content: "",
      versions: { index: 2, total: 2, prevId: "previous", nextId: null }, actions,
    }));
    expect(findElement(mounted.tree, (el) => el.props?.onShow === actions.showVersion)).not.toBeNull();
    const row = mounted.tree;
    expect(findAll(row, (el) => el.type === "button").map(el => el.props?.["aria-label"])).toEqual(["More answer options"]);
    openOptionsMenu(mounted);
    await flushMicrotasks();
    expect(findElement(mounted.tree, (el) => el.props?.actions === actions)).not.toBeNull();
    expect(textOf(mounted.tree)).toContain("Report answer");
    expect(textOf(mounted.tree)).not.toContain("Generate whiteboard");
    expect(textOf(mounted.tree)).not.toContain("Save to page");
  });

  it("keeps Copy and More on the row and saves from the menu with a localized source", async () => {
    t = createTranslator(zh);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    const { dispatched } = installBrowserStubs();
    const loader = vi.fn(async () => realAnswerExport);
    setAnswerExportLoaderForTests(loader);

    const fetchMock = vi.fn().mockResolvedValue(Response.json({ page: { id: "page-42", title: "Rayleigh scattering" } }));
    vi.stubGlobal("fetch", fetchMock);

    const props = {
      messageId: "c123456789012345678901",
      content: "# Rayleigh scattering\n\nBlue light scatters more than red.",
      sessionId: "sess-1",
      conversationTitle: "Why is the sky blue?",
    };
    const mounted = hookRuntime.mount(() => AnswerActions(props));
    expect(loader).not.toHaveBeenCalled();

    const row = mounted.tree;
    expect(findAll(row, (el) => el.type === "button").map(el => el.props?.["aria-label"])).toEqual([
      t("Copy answer"), t("More answer options"),
    ]);
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const saveButton = findElement(mounted.tree, (el) => el.type === "button" && el.props?.role === "menuitem" && textOf(el) === t("Save to page"))!;
    (saveButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/pages",
      expect.objectContaining({ method: "POST" }),
    );
    const posted = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as { title: string; blocks: unknown[] };
    const expected = realAnswerExport.answerToNoteContent(props.content, {
      conversationTitle: props.conversationTitle,
      conversationUrl: realAnswerExport.answerConversationUrl("https://app.notefable.com", props.sessionId, props.messageId),
      savedAt: new Date("2026-12-10T09:00:00.000Z"),
    }, t);
    expect(posted).toMatchObject({ answerSource: { sessionId: props.sessionId, messageId: props.messageId } });
    expect(posted.title).toBe(expected.title);
    expect(posted.blocks.map((b) => ({ ...(b as Record<string, unknown>), id: "x" }))).toEqual(
      expected.blocks.map((b) => ({ ...b, id: "x" })),
    );
    expect(dispatched.map(event => event.type)).toEqual(["notefable:page-created"]);
    expect(findAll(mounted.tree, (el) => el.props?.role === "menuitem" && textOf(el) === t("Save to page"))).toHaveLength(0);
    expect(findElement(mounted.tree, (el) => el.type === "a" && el.props?.role === "menuitem" && textOf(el) === t("Open saved page"))).not.toBeNull();
  });

  it("restores saved links from cached history, preserves modified clicks and releases stale links on trash", async () => {
    const { dispatched } = installBrowserStubs();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const [message] = persistableMessages([{ id: "c123456789012345678901", content: "Plan", savedPageId: "note-one" }])!;
    const mounted = hookRuntime.mount(() => AnswerActions({
      ...message, sessionId: "s1", messageId: message.id, conversationTitle: "Plans",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const link = () => findElement(mounted.tree, (el) => el.type === "a" && el.props?.role === "menuitem" && textOf(el) === "Open saved page");
    expect(link()?.props?.href).toBe("/?view=pages&page=note-one");
    const click = link()?.props?.onClick as (event: object) => void;
    const preventDefault = vi.fn();
    click({ button: 0, metaKey: true, preventDefault });
    click({ button: 1, preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(0);
    click({ button: 0, preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({ type: "notefable:open-note", detail: { id: "note-one" } });
    expect(fetchMock).not.toHaveBeenCalled();

    openOptionsMenu(mounted);
    await flushMicrotasks();
    markAnswerPagesUnavailable(["other"]);
    await flushMicrotasks();
    expect(link()).not.toBeNull();
    markAnswerPagesUnavailable(["note-one"]);
    await flushMicrotasks();
    expect(link()).toBeNull();
    expect(findElement(mounted.tree, (el) => el.props?.role === "menuitem" && textOf(el) === "Save to page")).not.toBeNull();
    restoreAnswerPage("note-one");
    await flushMicrotasks();
    expect(link()).not.toBeNull();
  });

  it("opens the replacement from another device even if the old page is restored and a slow history arrives", async () => {
    const { dispatched } = installBrowserStubs();
    setAnswerExportLoaderForTests(async () => realAnswerExport);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ page: { id: "p1" } })));
    const id = "c123456789012345678909";
    const mounted = hookRuntime.mount(() => AnswerActions({
      sessionId: "s1", messageId: id, content: "Answer", conversationTitle: "Chat",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const save = findElement(mounted.tree, el => el.props?.role === "menuitem" && textOf(el) === "Save to page");
    (save?.props?.onClick as () => void)();
    await flushMicrotasks();
    const link = () => findElement(mounted.tree, el => el.type === "a" && el.props?.role === "menuitem" && textOf(el) === "Open saved page");
    expect(link()?.props?.href).toBe("/?view=pages&page=p1");
    const slow = beginAnswerHistory("s1");
    beginAnswerHistory("s1")([{ id, role: "ASSISTANT", content: "Answer", savedPageId: "p2" }]);
    restoreAnswerPage("p1");
    slow([{ id, role: "ASSISTANT", content: "Answer", savedPageId: "p1" }]);
    await flushMicrotasks();
    expect(link()?.props?.href).toBe("/?view=pages&page=p2");
    (link()?.props?.onClick as (event: object) => void)({ button: 0, preventDefault: vi.fn() });
    expect(dispatched.at(-1)).toMatchObject({ type: "notefable:open-note", detail: { id: "p2" } });
  });

  it("blocks double saves across reconciliation, omits temporary IDs and allows re-saving after trash", async () => {
    installBrowserStubs();
    setAnswerExportLoaderForTests(async () => realAnswerExport);
    let finish!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ page: { id: "p2" } }));
    vi.stubGlobal("fetch", fetchMock);
    const renderKey = "8c9a4bb2-f725-472e-b9ab-559806771910";
    let messageId = renderKey;
    function render() {
      return AnswerActions({ sessionId: "s1", content: "Plan", messageId, renderKey, conversationTitle: "C" });
    }
    let mounted = hookRuntime.mount(render);
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const save = () => findElement(mounted.tree, (el) => el.props?.role === "menuitem" && textOf(el) === "Save to page");
    const click = save()?.props?.onClick as () => void;
    click();
    click();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).not.toHaveProperty("answerSource");
    messageId = "c123456789012345678908";
    mounted.rerender();
    const busy = findElement(mounted.tree, (el) => el.props?.role === "menuitem" && textOf(el) === "Saving…");
    expect(busy?.props?.["aria-disabled"]).toBe(true);
    expect(busy?.props?.["aria-busy"]).toBe(true);
    hookRuntime.reset();
    mounted = hookRuntime.mount(render);
    openOptionsMenu(mounted);
    await flushMicrotasks();
    expect(save()).toBeNull();
    finish(Response.json({ page: { id: "p1" } }));
    await flushMicrotasks();
    expect(findElement(mounted.tree, (el) => el.type === "a")?.props?.href).toBe("/?view=pages&page=p1");
    markAnswerPagesUnavailable(["p1"]);
    await flushMicrotasks();
    (save()?.props?.onClick as () => void)();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(findElement(mounted.tree, (el) => el.type === "a")?.props?.href).toBe("/?view=pages&page=p2");
    const items = findAll(mounted.tree, (el) => el.props?.role === "menuitem").map(textOf);
    expect(items).toEqual(["Saved to page", "Open saved page", "Download conversation", "Report answer"]);
  });

  it("ignores a late save response after changing identity", async () => {
    const { dispatched } = installBrowserStubs();
    setAnswerExportLoaderForTests(async () => realAnswerExport);
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { finish = resolve; })));
    const mounted = hookRuntime.mount(() => AnswerActions({
      sessionId: "s1", content: "Plan", messageId: "c123456789012345678909", conversationTitle: "C",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const save = findElement(mounted.tree, (el) => el.props?.role === "menuitem" && textOf(el) === "Save to page");
    (save?.props?.onClick as () => void)();
    await flushMicrotasks();
    resetAnswerSaveStateForTests();
    finish(Response.json({ page: { id: "old-identity" } }));
    await flushMicrotasks();
    expect(dispatched).toHaveLength(0);
    expect(findElement(mounted.tree, (el) => el.type === "a")).toBeNull();
  });

  it("keeps a rejected save retryable in the menu and sends exactly one request per attempt", async () => {
    installBrowserStubs();
    setAnswerExportLoaderForTests(async () => realAnswerExport);
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({}, { status: 413 }))
      .mockResolvedValueOnce(Response.json({ page: { id: "retry-page" } }));
    vi.stubGlobal("fetch", fetchMock);
    const mounted = hookRuntime.mount(() => AnswerActions({
      sessionId: "s1", content: "Plan", messageId: "c123456789012345678909", conversationTitle: "C",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const click = async (label: string) => {
      const button = findElement(mounted.tree, el => el.props?.role === "menuitem" && textOf(el) === label);
      expect(button?.props?.role).toBe("menuitem");
      (button?.props?.onClick as () => void)();
      await flushMicrotasks();
    };
    await click("Save to page");
    expect(textOf(findElement(mounted.tree, el => el.props?.role === "alert"))).toBe("This answer is too large to save as a note.");
    await click("Retry saving to page");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(findElement(mounted.tree, el => el.props?.role === "alert")).toBeNull();
    expect(findElement(mounted.tree, el => el.type === "a")?.props?.href).toBe("/?view=pages&page=retry-page");
  });

  it("downloads the exact conversation Markdown file as before and loads answer-export in parallel with the history fetch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T09:00:00.000Z"));
    const { createdBlobs, clickedLinks } = installBrowserStubs();
    let resolveExport!: (mod: typeof realAnswerExport) => void;
    const loader = vi.fn(() => new Promise<typeof realAnswerExport>((resolve) => { resolveExport = resolve; }));
    setAnswerExportLoaderForTests(loader);

    const messages = [
      { role: "USER", content: "Why is the sky blue?" },
      { role: "ASSISTANT", content: "Because of Rayleigh scattering." },
    ];
    let resolveMessages!: (res: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveMessages = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    const props = {
      messageId: "c123456789012345678902",
      content: "Because of Rayleigh scattering.",
      sessionId: "sess-2",
      conversationTitle: "Sky / Color",
    };
    const mounted = hookRuntime.mount(() => AnswerActions(props));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    expect(loader).toHaveBeenCalledTimes(1);

    const downloadButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))!;
    (downloadButton.props?.onClick as () => void)();
    await flushMicrotasks();
    // すでにメニュー開閉で始まった読み込みを共有し、二重に要求しない。
    expect(loader).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/sessions/sess-2/messages", expect.objectContaining({ cache: "no-store" }));

    resolveExport(realAnswerExport);
    resolveMessages(Response.json({ messages }));
    await flushMicrotasks();

    expect(clickedLinks).toHaveLength(1);
    expect(clickedLinks[0].download).toBe(realAnswerExport.answerFileName("Sky / Color"));
    const expectedText = realAnswerExport.conversationToMarkdownFile(messages, {
      conversationTitle: "Sky / Color",
      conversationUrl: realAnswerExport.answerConversationUrl("https://app.notefable.com", "sess-2"),
      savedAt: new Date("2026-12-10T09:00:00.000Z"),
    });
    expect(await createdBlobs[0].text()).toBe(expectedText);
  });

  it("surfaces the existing save error when answer-export fails to load, then succeeds on retry", async () => {
    installBrowserStubs();
    const loader = vi.fn<() => Promise<typeof realAnswerExport>>()
      .mockRejectedValueOnce(new Error("offline on menu open"))
      .mockRejectedValueOnce(new Error("offline on save"))
      .mockResolvedValueOnce(realAnswerExport);
    setAnswerExportLoaderForTests(loader);

    const fetchMock = vi.fn().mockResolvedValue(Response.json({ page: { id: "page-retry" } }));
    vi.stubGlobal("fetch", fetchMock);

    const props = {
      messageId: "c123456789012345678903",
      content: "Retry body",
      sessionId: "sess-3",
      conversationTitle: "Retry Chat",
    };
    const mounted = hookRuntime.mount(() => AnswerActions(props));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    // メニュー先読みの失敗だけではエラー表示を出さない。
    expect(findElement(mounted.tree, (el) => el.props?.role === "alert")).toBeNull();
    expect(loader).toHaveBeenCalledTimes(1);

    const saveButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Save to page"))!;
    (saveButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
    const alert = findElement(mounted.tree, (el) => el.props?.role === "alert");
    expect(textOf(alert)).toBe("Could not save to page. Try again.");

    // 再試行すると読み込みがやり直され、そのまま保存が成功する。
    const retryButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Retry saving to page"))!;
    (retryButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(findElement(mounted.tree, (el) => el.props?.role === "alert")).toBeNull();
    expect(findElement(mounted.tree, (el) => el.type === "a" && textOf(el).includes("Open saved page"))).not.toBeNull();
  });

  it("keeps the save error when answer-export fails for another reason than a download", async () => {
    installBrowserStubs();
    // モジュールの実行中に投げられたエラー（コードの不具合）は、ダウンロードの失敗ではない。
    setAnswerExportLoaderForTests(() => Promise.reject(new TypeError("x is not a function")));
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ page: { id: "page-other" } }));
    vi.stubGlobal("fetch", fetchMock);
    const mounted = hookRuntime.mount(() => AnswerActions({
      messageId: "c123456789012345678905",
      content: "Other body",
      sessionId: "sess-5",
      conversationTitle: "Other Chat",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const saveButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Save to page"))!;
    (saveButton.props?.onClick as () => void)();
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(textOf(findElement(mounted.tree, (el) => el.props?.role === "alert"))).toBe("Could not save to page. Try again.");
  });

  it("surfaces the existing download error when answer-export fails to load, then succeeds on retry", async () => {
    const { clickedLinks } = installBrowserStubs();
    const loader = vi.fn<() => Promise<typeof realAnswerExport>>()
      .mockRejectedValueOnce(new Error("offline on menu open"))
      .mockRejectedValueOnce(new Error("offline on download"))
      .mockResolvedValueOnce(realAnswerExport);
    setAnswerExportLoaderForTests(loader);

    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      messages: [{ role: "USER", content: "Hi" }, { role: "ASSISTANT", content: "Hello" }],
    })));
    vi.stubGlobal("fetch", fetchMock);

    const props = {
      messageId: "c123456789012345678904",
      content: "Hello",
      sessionId: "sess-4",
      conversationTitle: "Greeting",
    };
    const mounted = hookRuntime.mount(() => AnswerActions(props));
    openOptionsMenu(mounted);
    await flushMicrotasks();

    const downloadButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))!;
    (downloadButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(2);
    expect(clickedLinks).toHaveLength(0);
    const alert = findElement(mounted.tree, (el) => el.props?.role === "alert");
    expect(textOf(alert)).toBe("Could not download the conversation. Try again.");

    // 再度押すとモジュール読み込みをやり直し、ダウンロードが成功する。
    const retryDownload = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))!;
    (retryDownload.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(loader).toHaveBeenCalledTimes(3);
    expect(clickedLinks).toHaveLength(1);
    expect(clickedLinks[0].download).toBe("Greeting.md");
  });

  it("asks to reload and offers Reload page instead of the save retry when answer-export fails to download", async () => {
    const { fakeWindow } = installBrowserStubs();
    const reload = vi.fn();
    Object.assign(fakeWindow.location, { reload });
    resetKeepDraftsForReloadForTests();
    setAnswerExportLoaderForTests(() => Promise.reject(chunkLoadError("Failed to load chunk /_next/static/chunks/x.js")));
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ page: { id: "page-x" } }));
    vi.stubGlobal("fetch", fetchMock);
    const mounted = hookRuntime.mount(() => AnswerActions({
      messageId: "c123456789012345678906",
      content: "Chunk body",
      sessionId: "sess-6",
      conversationTitle: "Chunk Chat",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const saveButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Save to page"))!;
    (saveButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(fetchMock).not.toHaveBeenCalled();
    // 実行時は失敗したチャンクを覚えたままにするので、やり直しではなく再読み込みを勧める（英語のエラー文は出さない）。
    expect(textOf(findElement(mounted.tree, (el) => el.props?.role === "alert"))).toBe("Check your connection, then reload the page.");
    expect(findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Retry saving to page"))).toBeNull();
    expect(findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Save to page"))).toBeNull();
    // 再読み込みを勧めたので、入力欄の本文は再読み込みの間だけ預ける。
    expect(isKeepingDraftsForReload()).toBe(true);
    const reloadButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el) === "Reload page")!;
    expect(reloadButton.props?.role).toBe("menuitem");
    (reloadButton.props?.onClick as () => void)();
    expect(reload).toHaveBeenCalledTimes(1);
    // 会話のダウンロードは失敗していないので、そのまま出ている（「ページを再読み込み」は 1 つだけ）。
    expect(findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))).not.toBeNull();
    expect(findAll(mounted.tree, (el) => el.type === "button" && textOf(el) === "Reload page")).toHaveLength(1);
  });

  it("offers Reload page instead of downloading again when answer-export fails to download on download", async () => {
    const { fakeWindow, clickedLinks } = installBrowserStubs();
    const reload = vi.fn();
    Object.assign(fakeWindow.location, { reload });
    setAnswerExportLoaderForTests(() => Promise.reject(chunkLoadError("Failed to load chunk /_next/static/chunks/x.js")));
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(Response.json({
      messages: [{ role: "USER", content: "Hi" }, { role: "ASSISTANT", content: "Hello" }],
    }))));
    const mounted = hookRuntime.mount(() => AnswerActions({
      messageId: "c123456789012345678907",
      content: "Hello",
      sessionId: "sess-7",
      conversationTitle: "Greeting",
    }));
    openOptionsMenu(mounted);
    await flushMicrotasks();
    const downloadButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))!;
    (downloadButton.props?.onClick as () => void)();
    await flushMicrotasks();

    expect(clickedLinks).toHaveLength(0);
    expect(textOf(findElement(mounted.tree, (el) => el.props?.role === "alert"))).toBe("Check your connection, then reload the page.");
    expect(findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Download conversation"))).toBeNull();
    // 保存はまだ失敗していないので、そのまま出ている。
    expect(findElement(mounted.tree, (el) => el.type === "button" && textOf(el).includes("Save to page"))).not.toBeNull();
    const reloadButton = findElement(mounted.tree, (el) => el.type === "button" && textOf(el) === "Reload page")!;
    (reloadButton.props?.onClick as () => void)();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
