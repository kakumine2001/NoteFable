import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { answerSave, clearAnswerSaves } from "@/lib/answer-save-state";
import type { NotePage, NotePageSummary } from "@/types/notes";

// Lightweight synchronous React hook harness so we can exercise the real useNotePages hook in Node.
const hookRuntime = vi.hoisted(() => {
  type EffectRecord = { deps?: unknown[]; cleanup?: (() => void) | void; fn: () => (() => void) | void };
  type CallbackRecord = { deps?: unknown[]; fn: unknown };
  let states: unknown[] = [];
  let refs: { current: unknown }[] = [];
  let callbacks: CallbackRecord[] = [];
  let memos: CallbackRecord[] = [];
  let effects: EffectRecord[] = [];
  let pendingEffects: number[] = [];
  let stateIdx = 0;
  let refIdx = 0;
  let cbIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let renderFn: (() => unknown) | null = null;
  let currentResult: unknown;
  let rerenderScheduled = false;
  let generation = 0;
  let renders = 0;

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
    renders += 1;
    stateIdx = 0;
    refIdx = 0;
    cbIdx = 0;
    memoIdx = 0;
    effectIdx = 0;
    currentResult = renderFn();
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
      for (const rec of effects) {
        if (typeof rec.cleanup === "function") rec.cleanup();
      }
      states = [];
      refs = [];
      callbacks = [];
      memos = [];
      effects = [];
      pendingEffects = [];
      renderFn = null;
      currentResult = undefined;
      rerenderScheduled = false;
      renders = 0;
    },
    mount<T>(fn: () => T) {
      renders = 0;
      renderFn = fn;
      render();
      return {
        get current(): T { return currentResult as T; },
        get renderCount(): number { return renders; },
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
      if (!prev || depsChanged(prev.deps, deps)) {
        callbacks[idx] = { deps, fn };
      }
      return callbacks[idx].fn as T;
    },
    useMemo<T>(fn: () => T, deps?: unknown[]) {
      const idx = memoIdx++;
      const prev = memos[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        memos[idx] = { deps, fn: fn() };
      }
      return memos[idx].fn as T;
    },
    useEffect(fn: () => (() => void) | void, deps?: unknown[]) {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { deps, cleanup: prev?.cleanup, fn };
        pendingEffects.push(idx);
      }
    },
  };
});

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useCallback: hookRuntime.useCallback,
  useMemo: hookRuntime.useMemo,
  useEffect: hookRuntime.useEffect,
}));

vi.mock("@/lib/view-transition", () => ({
  runTransition: (update: () => void) => update(),
}));

const sheetCleanupMock = vi.hoisted(() => ({ isCleanup: false }));
const sheetHistory = vi.hoisted(() => ({ restoreSheetMarker: (() => {}) as () => void }));
vi.mock("@/lib/use-back-to-close", async () => {
  const { vi: mocks } = await import("vitest");
  const restoreSheetMarker = mocks.fn();
  sheetHistory.restoreSheetMarker = restoreSheetMarker;
  return {
    restoreSheetMarker,
    afterSheetHistory: (cb: () => void) => cb(),
    isSheetCleanupPopState: () => sheetCleanupMock.isCleanup,
    // 本物と同じく null で置き換えてから目印を積み直してもらう（積み直し自体は use-back-to-close.test.ts で確かめる）。
    replaceSheetUrl: (update: (url: URL) => boolean, after?: () => void) => {
      const url = new URL(window.location.href);
      if (!update(url)) return;
      window.history.replaceState(null, "", url);
      restoreSheetMarker();
      after?.();
    },
  };
});

const preloadPageEditor = vi.hoisted(() => vi.fn());
vi.mock("@/lib/preload-editor", () => ({
  preloadPageEditor,
}));

import { registerCanvasFlusher } from "@/lib/canvas-flush";
import { PAGES_TRASHED_EVENT, saveBeforePageChange } from "@/lib/proposal-sync";
import { createSlide } from "@/lib/slides/layouts";
import { DECK_FORMAT, normalizeDeck } from "@/lib/slides/model";
import { trackSlideUpload } from "@/lib/slides/upload-tracker";
import { NoteSaveQueue } from "./note-save-queue";
import { noteFileUrl } from "./note-file-keys";
import { finishDetachedNoteFile } from "./note-image-uploads";
import { INVALID_NOTE_BLOCK, MAX_NOTE_BYTES, validateNoteUpdate } from "./note-document";
import * as realCanvasDraftParser from "@/lib/canvas-draft-parser";
import { CANVAS_DRAFT_PREFIX } from "@/lib/canvas-save";
import { applyCanvasEditorChange, setCanvasDraftParserLoaderForTests, settledPageList, useNotePages, writePageList, type PageListWrites } from "./use-note-pages";
import {
  getCachedProjectDetail,
  getCachedWorkspacePages,
  PROJECTS_CHANGED_EVENT,
  resetDialogCaches,
  setCachedProjectDetail,
  type ProjectsChangedDetail,
} from "./dialog-cache";
import { hasEstablishedIdentity, IDENTITY_CHANGE_STORAGE_KEY, markAuthRedirectPending, markIdentityEstablished, resetWebIdentityForTests } from "./web-identity";
import { readLivePageTitle } from "./live-page-titles";
import { IDENTITY_HINT_KEY } from "./early-workspace";
import {
  cacheToken,
  flushPersistentCacheForTests,
  memoryCacheBackend,
  currentIdentityScope,
  NATIVE_CACHE_SCOPE_EVENT,
  PAGES_CACHE_KEY,
  pageCacheKey,
  readCached,
  resetPersistentCacheForTests,
  verifyPersistentCacheAccount,
  wipePersistentCache,
  writeCached,
} from "./persistent-cache";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "./workspace-page-list";
import { draftFingerprint, resetLeaveSaveBridgeForTests, type LeaveSaveDoneMessage } from "./leave-page-save";
import { recordUnconfirmedSave, UNCONFIRMED_SAVE_PREFIX } from "./unconfirmed-saves";
import { PAGE_LIST_SYNC_TIMING, receiveRemotePageListChangeForTests, resetPageListSyncForTests } from "./page-list-sync";

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makePage(id: string, title: string, version = 1): NotePage {
  return {
    id,
    kind: "note",
    title,
    icon: null,
    cover: null,
    coverPosition: null,
    blocks: [],
    version,
    groupId: null,
    parentId: null,
    position: 0,
    favoritedAt: null,
    fullWidth: false,
    smallText: false,
    font: "default",
    locked: false,
    updatedAt: "2026-11-23T00:00:00.000Z",
    createdAt: "2026-11-23T00:00:00.000Z",
  };
}

function makeSummary(page: NotePage): NotePageSummary {
  return {
    id: page.id,
    kind: page.kind,
    title: page.title,
    icon: page.icon,
    version: page.version,
    groupId: page.groupId,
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
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function createFakeBrowser(initialHref = "https://app.notefable.com/app?view=pages") {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  const docListeners = new Map<string, Set<(event: Event) => void>>();
  const storage = new Map<string, string>();
  const historyStack: { state: unknown; href: string }[] = [{ state: null, href: initialHref }];
  let historyIndex = 0;

  const location = {
    get href() { return historyStack[historyIndex].href; },
    set href(v: string) { historyStack[historyIndex].href = v; },
  };

  const history = {
    get state() { return historyStack[historyIndex].state; },
    pushState: vi.fn((state: unknown, _title: string, url?: string | URL | null) => {
      const href = url ? new URL(String(url), location.href).href : location.href;
      historyStack.splice(historyIndex + 1);
      historyStack.push({ state, href });
      historyIndex = historyStack.length - 1;
    }),
    replaceState: vi.fn((state: unknown, _title: string, url?: string | URL | null) => {
      const href = url ? new URL(String(url), location.href).href : location.href;
      historyStack[historyIndex] = { state, href };
    }),
  };

  const fakeWindow = {
    location,
    history,
    addEventListener: (type: string, cb: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (event: Event) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: vi.fn((event: Event) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event);
      return true;
    }),
  };

  const fakeDocument = {
    visibilityState: "visible",
    addEventListener: (type: string, cb: (event: Event) => void) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(cb);
    },
    removeEventListener: (type: string, cb: (event: Event) => void) => {
      docListeners.get(type)?.delete(cb);
    },
  };
  // タブを隠す・戻す（visibilitychange を送る）。
  const setDocumentVisibility = (state: "visible" | "hidden") => {
    fakeDocument.visibilityState = state;
    for (const cb of docListeners.get("visibilitychange") ?? []) cb(new Event("visibilitychange"));
  };

  const fakeStorage = {
    get length() { return storage.size; },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  };

  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("localStorage", fakeStorage);
  return { fakeWindow, history, storage, setDocumentVisibility };
}

describe("useNotePages instant switching & prefetch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    resetDialogCaches();
    resetWebIdentityForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function openUploadNote() {
    const { fakeWindow } = createFakeBrowser();
    const target = { id: "media", type: "file" as const, url: "" };
    const pageA = makePage("a", "Alpha");
    pageA.blocks = [{ id: target.id, type: target.type, props: { url: "", backgroundColor: "default", name: "", caption: "" }, content: undefined, children: [] }];
    const pageB = makePage("b", "Beta");
    const patch = vi.fn(async (sent: NotePage) => {
      Object.assign(pageA, sent, { version: sent.version + 1 });
      return jsonResponse({ page: makeSummary(pageA), version: pageA.version });
    });
    const download = vi.fn(async () => jsonResponse({ markdown: "saved" }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] });
      if (url === "/api/pages/a/export") return download();
      if (url === "/api/pages/a" && init?.method === "PATCH") return patch(JSON.parse(String(init.body)));
      if (url === "/api/pages/a") return jsonResponse({ page: { ...pageA } });
      if (url === "/api/pages/b") return jsonResponse({ page: pageB });
      throw new Error("Unexpected request " + url);
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const queue = hook.current.active!;
    const guarded = () => {
      const event = new Event("beforeunload", { cancelable: true });
      fakeWindow.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return { hook, queue, target, patch, download, guarded };
  }

  it("keeps beforeunload guarded after the placeholder saves and after a page switch, through the final PATCH", async () => {
    const { hook, queue, target, patch, guarded } = await openUploadNote();
    expect(guarded()).toBe(false);
    const task = queue.uploads.begin(target, 0)!;
    queue.edit({ ...queue.readCurrent().content, title: "edited" });
    await vi.advanceTimersByTimeAsync(1100);
    expect(patch).toHaveBeenCalledOnce();
    expect(queue.readCurrent()).toMatchObject({ dirty: false, status: "pending" });
    expect(guarded()).toBe(true);
    await hook.current.select("b", "push");
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().status).toBe("saved");
    expect(guarded()).toBe(true);
    const file = { name: "resume.pdf", url: noteFileUrl("note-files/u/00000000-0000-0000-0000-000000000000.pdf", "resume.pdf") };
    task.finish(true, () => finishDetachedNoteFile(queue, 0, target, file));
    expect(guarded()).toBe(true);
    await vi.advanceTimersByTimeAsync(1100);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch.mock.calls[1][0]).toMatchObject({ title: "edited", version: 2, blocks: [{ props: file }] });
    expect(guarded()).toBe(false);
  });

  it("exports only after the chooser result has been written back to the server", async () => {
    const { hook, queue, target, patch, download } = await openUploadNote();
    const click = vi.fn();
    Object.assign(document, { createElement: () => ({ click, style: {}, remove: vi.fn() }), body: { append: vi.fn() } });
    Object.assign(window, { setTimeout });
    const task = queue.uploads.begin(target, 0)!;
    const result = hook.current.exportPage("a");
    await flushMicrotasks();
    expect(download).not.toHaveBeenCalled();
    const file = { name: "doc.pdf", url: noteFileUrl("note-files/u/00000000-0000-0000-0000-000000000000.pdf", "doc.pdf") };
    task.finish(true, () => finishDetachedNoteFile(queue, 0, target, file));
    expect(await result).toBe(true);
    expect(patch).toHaveBeenCalledBefore(download);
    expect(patch.mock.calls[0][0]).toMatchObject({ blocks: [{ props: file }] });
    expect(click).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_001);
  });

  it("stops export after the upload deadline, then clears the warning on recovery", async () => {
    const { hook, queue, target, download, guarded } = await openUploadNote();
    const task = queue.uploads.begin(target, 0)!;
    const result = hook.current.exportPage("a");
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await result).toBe(false);
    expect(download).not.toHaveBeenCalled();
    expect(hook.current.actionError).toBe("Wait for images to finish uploading, then try again.");
    expect(guarded()).toBe(true);
    task.finish(true);
    await flushMicrotasks();
    expect(hook.current.actionError).toBe("");
    expect(guarded()).toBe(false);
  });

  it("does not download a saved placeholder on failure or report a late export error on another page", async () => {
    const { hook, queue, target, download } = await openUploadNote();
    const first = queue.uploads.begin(target, 0)!;
    const failed = hook.current.exportPage("a");
    first.finish(false);
    expect(await failed).toBe(false);
    await flushMicrotasks();
    expect(hook.current.actionError).toBe("Upload failed. Try again.");
    hook.current.reportActionError("", queue);
    await flushMicrotasks();
    expect(hook.current.actionError).toBe("");
    const second = queue.uploads.begin(target, 0)!;
    const secondExport = hook.current.exportPage("a");
    await hook.current.select("b", "push");
    await flushMicrotasks();
    second.finish(false);
    expect(await secondExport).toBe(false);
    await flushMicrotasks();
    expect(hook.current.actionError).toBe("");
    expect(download).not.toHaveBeenCalled();
  });

  it("dismisses a blocked export once online retry saves the page", async () => {
    const { hook, queue, patch, download } = await openUploadNote();
    patch.mockRejectedValueOnce(new TypeError("offline"));
    queue.edit({ ...queue.readCurrent().content, title: "offline" });
    expect(await hook.current.exportPage("a")).toBe(false);
    await flushMicrotasks();
    expect(hook.current.actionError).toBe("Resolve the unsaved draft before exporting this page.");
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(queue.readCurrent().status).toBe("saved");
    expect(hook.current.actionError).toBe("");
    expect(download).not.toHaveBeenCalled();
  });

  it("removes unload and export guards on identity invalidation without accepting old results", async () => {
    const { hook, queue, target, patch, guarded } = await openUploadNote();
    const task = queue.uploads.begin(target, 0)!;
    const exporting = hook.current.exportPage("a");
    window.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(task.signal.aborted).toBe(true);
    expect(await exporting).toBe(false);
    expect(guarded()).toBe(false);
    expect(hook.current.actionError).toBe("");
    task.finish(true, () => queue.edit({ ...queue.readCurrent().content, title: "stale" }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(patch).not.toHaveBeenCalled();
  });

  it("switches to a previously visited page immediately from cache without loading flash, then revalidates in background", async () => {
    const { history } = createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const revalA = deferred<Response>();
    let aFetchCount = 0;

    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        if (aFetchCount === 1) return Promise.resolve(jsonResponse({ page: pageA }));
        return revalA.promise;
      }
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: pageB }));
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.pages).toHaveLength(2);

    // Open A then B so both are cached.
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    await hook.current.select("b", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");

    // Switch back to A: should resolve immediately from cache BEFORE revalA settles.
    const opened = await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(opened).toBe(true);
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha");
    expect(hook.current.loading).toBe(false);
    expect(hook.current.openingId).toBeNull();
    expect(history.pushState).toHaveBeenLastCalledWith(null, "", expect.objectContaining({ search: "?view=pages&page=a" }));
    const epochBefore = hook.current.editorEpoch;

    // Background revalidation returns newer version 2 -> updates silently and bumps editorEpoch.
    revalA.resolve(jsonResponse({ page: makePage("a", "Alpha v2", 2) }));
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha v2");
    expect(hook.current.active?.readCurrent().version).toBe(2);
    expect(hook.current.editorEpoch).toBe(epochBefore + 1);
  });

  it("ignores stale background revalidation responses older than the local version", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha v3", 3);
    const pageB = makePage("b", "Beta", 1);
    const staleRevalA = deferred<Response>();
    let aFetchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        return aFetchCount === 1 ? Promise.resolve(jsonResponse({ page: pageA })) : staleRevalA.promise;
      }
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: pageB }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await hook.current.select("b", "push");
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const epochBefore = hook.current.editorEpoch;

    // Stale version 2 arrives late -> must NOT overwrite local version 3.
    staleRevalA.resolve(jsonResponse({ page: makePage("a", "Stale v2", 2) }));
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha v3");
    expect(hook.current.active?.readCurrent().version).toBe(3);
    expect(hook.current.editorEpoch).toBe(epochBefore);
  });

  it("marks conflict without discarding unsaved edits when background revalidation sees a newer version", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const revalA = deferred<Response>();
    let aFetchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        return aFetchCount === 1 ? Promise.resolve(jsonResponse({ page: pageA })) : revalA.promise;
      }
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: pageB }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Unsaved local edit" });
    await flushMicrotasks();
    await hook.current.select("b", "push");
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    revalA.resolve(jsonResponse({ page: makePage("a", "Other tab edit", 2) }));
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(hook.current.active?.readCurrent().content.title).toBe("Unsaved local edit");
  });

  it("keeps cached page visible on transient offline error, and handles 404 safely for clean vs dirty pages", async () => {
    const { fakeWindow } = createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    let aFetchCount = 0;
    let bFetchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        if (aFetchCount === 1) return Promise.resolve(jsonResponse({ page: pageA }));
        if (aFetchCount === 2) return Promise.reject(new Error("Network down"));
        return Promise.resolve(jsonResponse({ error: "Not found" }, 404));
      }
      if (url === "/api/pages/b") {
        bFetchCount += 1;
        if (bFetchCount === 1) return Promise.resolve(jsonResponse({ page: pageB }));
        return Promise.resolve(jsonResponse({ error: "Not found" }, 404));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await hook.current.select("b", "push");
    await flushMicrotasks();
    // Make B dirty while open so its next background revalidation 404 preserves the draft.
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "My unsaved B" });
    await flushMicrotasks();

    // 1. Offline error during background revalidation of A -> keeps A visible with no error banner.
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.error).toBe("");

    // 2. Dirty page B gets 404 during background revalidation -> preserves draft and marks gone/error.
    await hook.current.select("b", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
    expect(hook.current.active?.readCurrent().content.title).toBe("My unsaved B");
    expect(hook.current.active?.readCurrent().gone).toBe(true);
    expect(hook.current.active?.readCurrent().status).toBe("error");

    // 3. Clean page A gets 404 on third fetch -> removed from list & URL stripped.
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["b"]);
    expect(hook.current.activeId).toBeNull();
    expect(fakeWindow.location.href).toBe("https://app.notefable.com/app?view=pages");
    expect(fakeWindow.dispatchEvent).toHaveBeenCalled();
  });

  it("keeps current page rendered while opening an uncached page (keepCurrent: true) and clears when keepCurrent: false", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const pageC = makePage("c", "Gamma", 1);
    const fetchB = deferred<Response>();
    const fetchC = deferred<Response>();

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB), makeSummary(pageC)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/b") return fetchB.promise;
      if (url === "/api/pages/c") return fetchC.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    // Desktop switch to uncached B keeps A visible and does not set blocking loading.
    const openB = hook.current.select("b", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.openingId).toBe("b");
    expect(hook.current.loading).toBe(false);

    fetchB.resolve(jsonResponse({ page: pageB }));
    await openB;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
    expect(hook.current.openingId).toBeNull();

    // Mobile Home -> uncached C with keepCurrent: false clears stale B and shows loading.
    const openC = hook.current.select("c", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.openingId).toBe("c");
    expect(hook.current.loading).toBe(true);

    fetchC.resolve(jsonResponse({ page: pageC }));
    await openC;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("c");
    expect(hook.current.loading).toBe(false);
  });

  it("prefetches on hover after delay, deduplicates in-flight fetches, and opens prefetched pages in 0ms", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const fetchB = deferred<Response>();

    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/b") return fetchB.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Hover and cancel before 65ms -> no fetch.
    hook.current.prefetch("a", false);
    vi.advanceTimersByTime(30);
    hook.current.cancelPrefetch("a");
    vi.advanceTimersByTime(100);
    expect(fetchMock).not.toHaveBeenCalledWith("/api/pages/a", expect.anything());

    // Hover for >= 65ms -> prefetches A.
    hook.current.prefetch("a", false);
    vi.advanceTimersByTime(70);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledWith("/api/pages/a", expect.anything());
    expect(hook.current.hasCached("a")).toBe(true);

    // Selecting freshly prefetched A opens synchronously without firing a second GET.
    const callsBefore = fetchMock.mock.calls.filter(([u]) => u === "/api/pages/a").length;
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/pages/a").length).toBe(callsBefore);

    // Immediate prefetch on B followed by clicking B while still in flight -> reuses single fetch!
    hook.current.prefetch("b", true);
    const selectB = hook.current.select("b", "push");
    await flushMicrotasks();
    expect(fetchMock.mock.calls.filter(([u]) => u === "/api/pages/b").length).toBe(1);
    fetchB.resolve(jsonResponse({ page: pageB }));
    await selectB;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
  });

  it("invalidates prefetched cache on notefable:page-updated and handles rapid clicks / cancelPending", async () => {
    const { fakeWindow, history } = createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const fetchA = deferred<Response>();
    const fetchB = deferred<Response>();
    let aCalls = 0;

    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/a") {
        aCalls += 1;
        return aCalls === 1 ? Promise.resolve(jsonResponse({ page: pageA })) : fetchA.promise;
      }
      if (url === "/api/pages/b") return fetchB.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Prefetch A, then invalidate via page-updated event.
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("a")).toBe(true);
    fakeWindow.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: makePage("a", "Alpha v2", 2) }));
    expect(hook.current.hasCached("a")).toBe(false);

    // Start opening A (now uncached), then cancelPending -> resolving A must NOT switch activeId or URL,
    // but caches A so clicking it next is instant!
    const openA = hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.openingId).toBe("a");
    hook.current.cancelPending();
    await flushMicrotasks();
    expect(hook.current.openingId).toBeNull();

    fetchA.resolve(jsonResponse({ page: makePage("a", "Alpha v2", 2) }));
    await openA;
    await flushMicrotasks();
    expect(hook.current.activeId).toBeNull();
    expect(history.pushState).not.toHaveBeenCalled();
    expect(hook.current.hasCached("a")).toBe(true);

    // Returning from Home to previously active A pushes ?page=a back onto URL.
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    fakeWindow.location.href = "https://app.notefable.com/app?view=pages";
    history.pushState.mockClear();

    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(history.pushState).toHaveBeenCalledWith(null, "", expect.objectContaining({ search: "?view=pages&page=a" }));
  });

  it("preloads editor chunks and switches whiteboard and slide pages instantaneously, and clears cache on AI trash undo", async () => {
    const { fakeWindow } = createFakeBrowser();
    const slidePage: NotePage = { ...makePage("s1", "Deck 1", 1), kind: "slides", data: { format: 1, theme: { id: "light", mode: "light" }, slides: [] } };
    const wbPage: NotePage = { ...makePage("w1", "Board 1", 1), kind: "whiteboard", data: { elements: [] } };
    const revalWb = deferred<Response>();
    let wbCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(slidePage), makeSummary(wbPage)], groups: [] }));
      if (url === "/api/pages/s1") return Promise.resolve(jsonResponse({ page: slidePage }));
      if (url === "/api/pages/w1") {
        wbCalls += 1;
        return wbCalls === 1 ? Promise.resolve(jsonResponse({ page: wbPage })) : revalWb.promise;
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Prefetching a slide deck and whiteboard triggers kind-specific editor chunk preloads.
    hook.current.prefetch("s1", true);
    hook.current.prefetch("w1", true);
    await flushMicrotasks();
    expect(preloadPageEditor).toHaveBeenCalledWith("slides");
    expect(preloadPageEditor).toHaveBeenCalledWith("whiteboard");
    expect(hook.current.hasCached("s1")).toBe(true);
    expect(hook.current.hasCached("w1")).toBe(true);

    // Switching from whiteboard -> slides -> whiteboard is synchronous from cache with no loading flash.
    await hook.current.select("w1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("w1");
    await hook.current.select("s1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("s1");
    await hook.current.select("w1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("w1");
    expect(hook.current.loading).toBe(false);
    expect(hook.current.openingId).toBeNull();
    revalWb.resolve(jsonResponse({ page: wbPage }));
    await flushMicrotasks();

    // AI undo trashing a page invalidates cache and clears active page.
    fakeWindow.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["w1"] } }));
    await flushMicrotasks();
    expect(hook.current.hasCached("w1")).toBe(false);
    expect(hook.current.activeId).toBeNull();
  });

  it("ignores tablet drawer cleanup popstate while keeping real Back cancellation, and flushes pending whiteboard strokes before revalidation", async () => {
    const { fakeWindow } = createFakeBrowser();
    const wbV1: NotePage = { ...makePage("w1", "Board", 1), kind: "whiteboard", data: { elements: [] } };
    const wbV2: NotePage = { ...makePage("w1", "Board v2", 2), kind: "whiteboard", data: { elements: [{ id: "remote", type: "rectangle" }] } };
    const pageB = makePage("b", "Beta", 1);
    const fetchB = deferred<Response>();
    const revalWb = deferred<Response>();
    let wbCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wbV1), makeSummary(pageB)], groups: [] }));
      if (url === "/api/pages/w1") {
        wbCalls += 1;
        return wbCalls === 1 ? Promise.resolve(jsonResponse({ page: wbV1 })) : revalWb.promise;
      }
      if (url === "/api/pages/b") return fetchB.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("w1", "push");
    await flushMicrotasks();

    // Start opening uncached B, then simulate tablet drawer cleanup popstate -> must NOT cancel B!
    const openB = hook.current.select("b", "push");
    await flushMicrotasks();
    expect(hook.current.openingId).toBe("b");
    sheetCleanupMock.isCleanup = true;
    fakeWindow.dispatchEvent(new Event("popstate"));
    sheetCleanupMock.isCleanup = false;
    await flushMicrotasks();
    expect(hook.current.openingId).toBe("b");

    fetchB.resolve(jsonResponse({ page: pageB }));
    await openB;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");

    // Switch back to cached whiteboard w1; register a pending 400ms stroke via sync flusher.
    await hook.current.select("w1", "push");
    await flushMicrotasks();
    const off = registerCanvasFlusher(
      () => true,
      () => {
        hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, data: { elements: [{ id: "local-stroke", type: "freedraw" }] } });
        return false;
      },
    );
    try {
      revalWb.resolve(jsonResponse({ page: wbV2 }));
      await flushMicrotasks();
      // Pending stroke was flushed synchronously before loadLatest -> conflict raised instead of silently discarding!
      expect(hook.current.active?.readCurrent().status).toBe("conflict");
      expect(hook.current.active?.readCurrent().content.data).toEqual({ elements: [{ id: "local-stroke", type: "freedraw" }] });
    } finally {
      off();
    }
  });

  it("preserves newer lock/favorite settings on cached open and refetches invalidated in-flight prefetches", async () => {
    const { fakeWindow, history } = createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB1 = makePage("b", "Beta v1", 1);
    const pageB2 = makePage("b", "Beta v2", 2);
    const prefetchB1 = deferred<Response>();
    let bCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB1)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/a/settings" && init?.method === "PUT") {
        return Promise.resolve(jsonResponse({ page: { ...makeSummary(pageA), locked: true } }));
      }
      if (url === "/api/pages/b") {
        bCalls += 1;
        return bCalls === 1 ? prefetchB1.promise : Promise.resolve(jsonResponse({ page: pageB2 }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // 1. Prefetch A (locked: false), then lock A from sidebar -> opening A must keep locked: true!
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    await hook.current.updateSettings("a", { locked: true });
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "a")?.locked).toBe(true);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "a")?.locked).toBe(true);

    // 2. Click joins in-flight prefetch of B1; AI update arrives mid-flight -> select must refetch B2!
    hook.current.prefetch("b", true);
    const selectB = hook.current.select("b", "push");
    await flushMicrotasks();
    fakeWindow.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: pageB2 }));
    prefetchB1.resolve(jsonResponse({ page: pageB1 }));
    await selectB;
    await flushMicrotasks();
    expect(bCalls).toBe(2);
    expect(hook.current.activeId).toBe("b");
    expect(hook.current.active?.readCurrent().content.title).toBe("Beta v2");
    expect(hook.current.active?.readCurrent().version).toBe(2);

    // 3. Reselecting displayed B when URL points elsewhere restores URL back to ?page=b.
    fakeWindow.location.href = "https://app.notefable.com/app?view=pages&page=other";
    history.pushState.mockClear();
    await hook.current.select("b", "push");
    await flushMicrotasks();
    expect(history.pushState).toHaveBeenCalledWith(null, "", expect.objectContaining({ search: "?view=pages&page=b" }));
  });

  it("supports deactivate() + instant reopen and caps clean embedded queues at 8 while keeping dirty queues", async () => {
    createFakeBrowser("https://app.notefable.com/note-embed?page=p1");
    const pages = Array.from({ length: 10 }, (_, i) => makePage(`p${i + 1}`, `Page ${i + 1}`, 1));
    const revalP1 = deferred<Response>();
    let p1Calls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const match = /^\/api\/pages\/(p\d+)$/.exec(url);
      if (match) {
        const id = match[1];
        const page = pages.find((p) => p.id === id)!;
        if (id === "p1") {
          p1Calls += 1;
          return p1Calls === 1 ? Promise.resolve(jsonResponse({ page })) : revalP1.promise;
        }
        return Promise.resolve(jsonResponse({ page }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();

    // Open p1 and deactivate (native went back to Home): active clears, cache stays warm.
    await hook.current.select("p1", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("p1");
    hook.current.deactivate();
    await flushMicrotasks();
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.hasCached("p1")).toBe(true);

    // Reopen p1 immediately from cache BEFORE revalP1 resolves.
    await hook.current.select("p1", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("p1");
    expect(hook.current.loading).toBe(false);
    revalP1.resolve(jsonResponse({ page: pages[0] }));
    await flushMicrotasks();

    // Make p2 dirty; then open p3..p10 (10 pages total > cap of 8).
    // Oldest clean page (p1) is evicted, while dirty p2 and recent p3..p10 stay cached.
    await hook.current.select("p2", "none", { keepCurrent: false });
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Dirty p2" });
    await flushMicrotasks();
    for (let i = 3; i <= 10; i++) {
      await hook.current.select(`p${i}`, "none", { keepCurrent: false });
      await flushMicrotasks();
    }
    expect(hook.current.hasCached("p1")).toBe(false);
    expect(hook.current.hasCached("p2")).toBe(true);
    expect(hook.current.hasCached("p10")).toBe(true);
  });

  it("prefetches the pages the app lists, one at a time, and opens them without waiting", async () => {
    createFakeBrowser();
    const pages = ["a", "b"].map((id) => makePage(id, `Page ${id}`, 1));
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      calls.push(url);
      const page = pages.find((entry) => url === `/api/pages/${entry.id}`);
      return page ? Promise.resolve(jsonResponse({ page })) : Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();
    await hook.current.prefetchPages([{ id: "a", kind: "note" }, { id: "b" }]);
    expect(calls).toEqual(["/api/pages/a", "/api/pages/b"]);
    expect(hook.current.hasCached("a")).toBe(true);

    // Asking again right away does not fetch again.
    await hook.current.prefetchPages([{ id: "a" }, { id: "b" }]);
    expect(calls).toHaveLength(2);

    // Opening a prefetched page shows it straight away (a fresh prefetch needs no second request).
    const opening = hook.current.select("a", "none", { keepCurrent: false });
    expect(hook.current.loading).toBe(false);
    await opening;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    expect(calls).toHaveLength(2);
  });

  it("drops a prefetched page when the app changes its settings, so it opens with the new ones", async () => {
    createFakeBrowser();
    let locked = false;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      calls.push(url);
      return Promise.resolve(jsonResponse({ page: { ...makePage("a", "Alpha", 1), locked } }));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();
    await hook.current.prefetchPages([{ id: "a" }]);
    expect(hook.current.hasCached("a")).toBe(true);

    locked = true;
    window.dispatchEvent(new CustomEvent("notefable:page-meta", { detail: { ...makeSummary(makePage("a", "Alpha", 1)), locked: true } }));
    expect(hook.current.hasCached("a")).toBe(false);

    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(hook.current.active?.readCurrent().page.locked).toBe(true);
  });

  it("does not keep a prefetched copy of a page that was opened while its prefetch was in flight", async () => {
    createFakeBrowser();
    const first = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages/a") return first.promise;
      return Promise.resolve(jsonResponse({ page: makePage(url.split("/").pop()!, "Other", 1) }));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();
    const prefetching = hook.current.prefetchPages([{ id: "a" }]);
    const opening = hook.current.select("a", "none", { keepCurrent: false });
    first.resolve(jsonResponse({ page: makePage("a", "Alpha", 1) }));
    await prefetching;
    await opening;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");

    // Open enough other pages to evict a's queue (cap 8): nothing stale may be left to open it from.
    for (let i = 1; i <= 9; i++) {
      await hook.current.select(`p${i}`, "none", { keepCurrent: false });
      await flushMicrotasks();
    }
    expect(hook.current.hasCached("a")).toBe(false);
  });

  it("uses the page request the embed HTML started early, once, and only for that page", async () => {
    const browser = createFakeBrowser().fakeWindow;
    const page = makePage("a", "Early", 3);
    const other = makePage("b", "Other", 1);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      calls.push(url);
      return Promise.resolve(jsonResponse({ page: url.endsWith("/a") ? { ...page, version: 4 } : other }));
    }));
    (browser as unknown as { __nfEarlyPage?: unknown }).__nfEarlyPage = { id: "a", at: Date.now(), response: Promise.resolve(jsonResponse({ page })) };

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().version).toBe(3);
    expect(calls).toEqual([]);
    expect((browser as unknown as { __nfEarlyPage?: unknown }).__nfEarlyPage).toBeNull();

    await hook.current.select("b", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(calls).toEqual(["/api/pages/b"]);
  });

  it("falls back to a normal request when the early page request failed", async () => {
    const browser = createFakeBrowser().fakeWindow;
    const page = makePage("a", "Late", 2);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => { calls.push(url); return Promise.resolve(jsonResponse({ page })); }));
    (browser as unknown as { __nfEarlyPage?: unknown }).__nfEarlyPage = { id: "a", at: Date.now(), response: Promise.resolve(null) };

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().version).toBe(2);
    expect(calls).toEqual(["/api/pages/a"]);
  });

  it("keeps saved answer links on network errors, clears missing pages and re-enables restored links", async () => {
    createFakeBrowser();
    clearAnswerSaves();
    vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(jsonResponse({ error: "Unavailable" }, url === "/api/pages/gone" ? 404 : 503))));
    const hook = hookRuntime.mount(() => useNotePages(false));
    await flushMicrotasks();
    await hook.current.select("offline", "none");
    expect(answerSave("s1", "offline")).toBe("offline");
    await hook.current.select("gone", "none");
    expect(answerSave("s1", "gone")).toBeUndefined();
    window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: makePage("gone", "Restored", 2) }));
    expect(answerSave("s1", "gone")).toBe("gone");
    window.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["gone"] } }));
    expect(answerSave("s1", "gone")).toBeUndefined();
    clearAnswerSaves();
  });

  it("notifies onMissing when a clean cached note revalidates as 404 and retries failed cached drafts on reopen", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    let aFetchCount = 0;
    let bPatchCount = 0;
    const missing: string[] = [];

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        return aFetchCount === 1
          ? Promise.resolve(jsonResponse({ page: pageA }))
          : Promise.resolve(jsonResponse({ error: "Not found" }, 404));
      }
      if (url === "/api/pages/b" && init?.method === "PATCH") {
        bPatchCount += 1;
        if (bPatchCount === 1) return Promise.resolve(jsonResponse({ error: "Temporary outage" }, 503));
        return Promise.resolve(jsonResponse({ page: makePage("b", "Unsaved B", 2) }));
      }
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: pageB }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true, onMissing: (id) => { missing.push(id); } }));
    await flushMicrotasks();

    // 1. Open A, deactivate, reopen A -> background 404 must notify onMissing("a").
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    hook.current.deactivate();
    await flushMicrotasks();
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(missing).toEqual(["a"]);
    expect(hook.current.activeId).toBeNull();

    // 2. Open B, make an edit whose save fails (503), leave, reopen B -> revalidation confirms v1 and retries save.
    await hook.current.select("b", "none", { keepCurrent: false });
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Unsaved B" });
    await hook.current.active!.flush();
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().status).toBe("error");
    hook.current.deactivate();
    await flushMicrotasks();

    await hook.current.select("b", "none", { keepCurrent: false });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(bPatchCount).toBe(2);
    expect(hook.current.active?.readCurrent().status).toBe("saved");
    expect(hook.current.active?.readCurrent().version).toBe(2);
  });

  it("preserves unsaved drafts on native pageTrashed and recovers them when restored", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    let patchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages/a" && init?.method === "PATCH") {
        patchCount += 1;
        return patchCount === 1
          ? Promise.resolve(jsonResponse({ error: "Temporary outage" }, 503))
          : Promise.resolve(jsonResponse({ page: makePage("a", "Unsaved draft", 2) }));
      }
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();

    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Unsaved draft" });
    await hook.current.active!.flush();
    await flushMicrotasks();
    expect(localStorage.getItem("notefable:page-draft:v1:a")).toContain("Unsaved draft");

    // Native trashes the page from the list: evicts warm queue, preserves localStorage draft.
    window.dispatchEvent(new CustomEvent("notefable:pages-trashed", { detail: { ids: ["a"], preserveDrafts: true } }));
    await flushMicrotasks();
    expect(hook.current.hasCached("a")).toBe(false);
    expect(localStorage.getItem("notefable:page-draft:v1:a")).toContain("Unsaved draft");

    // Page is restored and reopened: draft is recovered on top of v1.
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().content.title).toBe("Unsaved draft");
    expect(hook.current.active?.readCurrent().dirty).toBe(true);
  });

  it.each(["kept", "missing", "other tab"])("revalidates a gone queue and retains its live edit after restore (backup %s)", async (backup) => {
    const { storage } = createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    let getCount = 0;
    let patchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages/a" && init?.method === "PATCH") {
        patchCount += 1;
        return Promise.resolve(jsonResponse({ page: makePage("a", "Dirty after restore", 2) }));
      }
      if (url === "/api/pages/a") {
        getCount += 1;
        if (getCount === 2) return Promise.resolve(jsonResponse({ error: "Not found" }, 404));
        return Promise.resolve(jsonResponse({ page: pageA }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await flushMicrotasks();

    // Open A, edit it locally (dirty), then revalidate while trashed -> marks queue.gone = true.
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Dirty after restore" });
    hook.current.deactivate();
    await flushMicrotasks();
    await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().gone).toBe(true);

    // Restore A on the server, leave, and reopen -> must revalidate from server, clear gone, and keep draft.
    hook.current.deactivate();
    await flushMicrotasks();
    const key = "notefable:page-draft:v1:a";
    if (backup === "missing") storage.delete(key);
    if (backup === "other tab") storage.set(key, JSON.stringify({ title: "Other tab", version: 1, blocks: [] }));
    const opened = await hook.current.select("a", "none", { keepCurrent: false });
    await flushMicrotasks();
    expect(opened).toBe(true);
    expect(hook.current.active?.readCurrent().gone).toBe(false);
    expect(hook.current.active?.readCurrent().content.title).toBe("Dirty after restore");
    expect(patchCount).toBe(0);
    if (backup === "other tab") expect(storage.get(key)).toContain("Other tab");
  });

  it("keeps a newer pending navigation alive when the previously displayed cached page returns 404", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    let aFetchCount = 0;
    const revalA = deferred<Response>();
    const fetchB = deferred<Response>();

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [pageA, pageB], groups: [] }));
      if (url === "/api/pages/a") {
        aFetchCount += 1;
        return aFetchCount === 1 ? Promise.resolve(jsonResponse({ page: pageA })) : revalA.promise;
      }
      if (url === "/api/pages/b") return fetchB.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Cache A first, then reopen A so background revalidation is in flight.
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await hook.current.select("a", "replace");
    await flushMicrotasks();

    // Start navigating to uncached B while A is still displayed.
    const openingB = hook.current.select("b", "push");
    await flushMicrotasks();

    // A's background revalidation returns 404 before B resolves.
    revalA.resolve(jsonResponse({ error: "Not found" }, 404));
    await flushMicrotasks();

    // B resolves and must still become active (not cancelled by A's 404 cleanup).
    fetchB.resolve(jsonResponse({ page: pageB }));
    await openingB;
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
    expect(hook.current.active?.readCurrent().content.title).toBe("Beta");
  });

  it("applies fresh settings from a prefetched page when no newer local metadata change happened", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const listSummary = { ...makePage("a", "Alpha", 1), locked: false };
    const prefetchedLocked = { ...makePage("a", "Alpha", 1), locked: true };

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [listSummary], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: prefetchedLocked }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.pages[0]?.locked).toBe(false);

    // Prefetch gets locked=true from another device, then user clicks immediately within 5s.
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(hook.current.pages[0]?.locked).toBe(true);
  });

  it("keeps a failed trash out of the list-load error and does not close anything", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "DELETE") return Promise.resolve(jsonResponse({ error: "Trash is unavailable." }, 503));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(await hook.current.remove("a")).toBe(false);
    await flushMicrotasks();
    expect(hook.current.trashError).toBe("Trash is unavailable.");
    // 一覧の読み込み失敗（「再試行」で一覧を読み直す帯）には出さない。
    expect(hook.current.error).toBe("");
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.pages.map((page) => page.id)).toEqual(["a"]);
    hook.current.clearTrashError();
    await flushMicrotasks();
    expect(hook.current.trashError).toBe("");
  });

  it("requires explicit confirmation to trash a rejected note and preserves its draft until deletion succeeds", async () => {
    const { storage } = createFakeBrowser();
    const page = makePage("a", "Alpha", 1);
    const trash = vi.fn().mockResolvedValueOnce(jsonResponse({ error: "Unavailable" }, 503)).mockResolvedValueOnce(jsonResponse({ ids: ["a"] }));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(page)], groups: [] });
      if (init?.method === "DELETE") return trash(url);
      if (init?.method === "PATCH") return jsonResponse({ error: INVALID_NOTE_BLOCK }, 400);
      return jsonResponse({ page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const active = hook.current.active!;
    const key = "notefable:page-draft:v1:a";
    active.edit({ ...active.readCurrent().content, title: "Rejected edit" });
    expect(await hook.current.remove("a")).toBe(false);
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    expect(await hook.current.remove("a", confirm)).toBe(false);
    expect(trash).not.toHaveBeenCalled();
    expect(storage.get(key)).toContain("Rejected edit");
    expect(await hook.current.remove("a", confirm)).toBe(false);
    expect(trash).toHaveBeenCalledOnce();
    expect(active.readCurrent().dirty).toBe(true);
    expect(storage.get(key)).toContain("Rejected edit");
    expect(await hook.current.remove("a", confirm)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(trash).toHaveBeenLastCalledWith("/api/pages/a?version=1");
    expect(storage.has(key)).toBe(false);
    expect(hook.current.activeId).toBeNull();
  });

  it.each([
    [400, "This note refers to a file that is not yours."],
    [403, "Permission denied"],
    [409, "Conflict"],
    [503, INVALID_NOTE_BLOCK],
    [0, "Offline"],
  ] as const)("does not offer draft loss on unrelated save failures (%i)", async (status, error) => {
    const { storage } = createFakeBrowser();
    const page = makePage("a", "Alpha", 1);
    const trash = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(page)], groups: [] });
      if (init?.method === "DELETE") return trash();
      if (init?.method === "PATCH") {
        if (!status) throw new TypeError(error);
        return jsonResponse({ error, page }, status);
      }
      return jsonResponse({ page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const active = hook.current.active!;
    active.edit({ ...active.readCurrent().content, title: "Still unsaved" });
    const confirm = vi.fn(() => true);
    expect(await hook.current.remove("a", confirm)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
    expect(active.readCurrent().dirty).toBe(true);
    expect(storage.get("notefable:page-draft:v1:a")).toContain("Still unsaved");
  });

  it("never discards a child draft when the parent is moved to Trash", async () => {
    const { storage } = createFakeBrowser();
    const parent = makePage("a", "Parent", 1);
    const child = { ...makePage("b", "Child", 1), parentId: "a" };
    const trash = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(parent), makeSummary(child)], groups: [] });
      if (init?.method === "DELETE") return trash();
      if (init?.method === "PATCH") return jsonResponse({ error: INVALID_NOTE_BLOCK }, 400);
      return jsonResponse({ page: url.endsWith("/b") ? child : parent });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("b", "push");
    await flushMicrotasks();
    const active = hook.current.active!;
    active.edit({ ...active.readCurrent().content, title: "Unsaved child" });
    const confirm = vi.fn(() => true);
    expect(await hook.current.remove("a", confirm)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(trash).not.toHaveBeenCalled();
    expect(storage.get("notefable:page-draft:v1:b")).toContain("Unsaved child");
  });

  it("protects unopened child drafts and concurrent changes during rejected-draft deletion", async () => {
    const { storage } = createFakeBrowser();
    const page = makePage("a", "Parent", 5);
    const child = { ...makePage("b", "Child", 1), parentId: "a" };
    const deleting = deferred<Response>();
    const trash = vi.fn(() => deleting.promise);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(page), makeSummary(child)], groups: [] });
      if (init?.method === "DELETE") return trash();
      if (init?.method === "PATCH") return jsonResponse({ error: INVALID_NOTE_BLOCK }, 400);
      return jsonResponse({ page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const active = hook.current.active!;
    const key = "notefable:page-draft:v1:";
    active.edit({ ...active.readCurrent().content, title: "Rejected" });
    const confirm = vi.fn(() => true);
    storage.set(key + "b", "unopened");
    expect(await hook.current.remove("a", confirm)).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(storage.get(key + "b")).toBe("unopened");
    storage.delete(key + "b");
    expect(await hook.current.remove("a", () => {
      active.edit({ ...active.readCurrent().content, title: "A different draft" });
      return true;
    })).toBe(false);
    expect(trash).not.toHaveBeenCalled();
    const removed = hook.current.remove("a", confirm);
    await flushMicrotasks();
    expect(trash).toHaveBeenCalledOnce();
    storage.set(key + "a", "another tab");
    storage.set(key + "b", "new child draft");
    deleting.resolve(jsonResponse({ ids: ["a", "b"] }));
    expect(await removed).toBe(true);
    expect(storage.get(key + "a")).toBe("another tab");
    expect(storage.get(key + "b")).toBe("new child draft");
  });

  it("can explicitly reload a rejected embedded note and never discards edits made during the read", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/note-embed?page=a");
    const page = makePage("a", "Original", 1);
    const read = deferred<Response>();
    let waiting = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return jsonResponse({ error: INVALID_NOTE_BLOCK }, 400);
      return waiting ? read.promise : jsonResponse({ page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(false, { embedded: true }));
    await hook.current.select("a", "none");
    await flushMicrotasks();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Unsaveable" });
    expect(await queue.flush()).toBe(false);
    expect(queue.readCurrent().hasRejectedBlocks).toBe(true);
    waiting = true;
    const pending = hook.current.loadLatest();
    queue.edit({ ...queue.readCurrent().content, title: "New edit" });
    read.resolve(jsonResponse({ page }));
    await pending;
    expect(queue.readCurrent().content.title).toBe("New edit");
    expect(await queue.flush()).toBe(false);
    await hook.current.loadLatest();
    expect(queue.readCurrent()).toMatchObject({ dirty: false, content: { title: "Original" }, status: "saved" });
    expect(storage.has("notefable:page-draft:v1:a")).toBe(false);
  });

  it.each(["load", "trash"])("allows confirmed %s when the current draft could not be backed up, preserving an older backup", async (action) => {
    const { storage } = createFakeBrowser();
    const page = makePage("a", "Remote", 3);
    const key = "notefable:page-draft:v1:a";
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(page)], groups: [] });
      if (init?.method === "DELETE") return jsonResponse({ ids: ["a"] });
      if (init?.method === "PATCH") return jsonResponse({ error: INVALID_NOTE_BLOCK }, 400);
      return jsonResponse({ page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const active = hook.current.active!;
    storage.set(key, "previous backup");
    vi.stubGlobal("localStorage", { ...globalThis.localStorage, setItem: () => { throw new Error("Quota exceeded"); } });
    active.edit({ ...active.readCurrent().content, title: "Rejected edit" });
    expect(await active.flush()).toBe(false);
    if (action === "load") {
      await hook.current.loadLatest();
      expect(active.readCurrent()).toMatchObject({ dirty: false, status: "saved", content: { title: "Remote" } });
    } else {
      expect(await hook.current.remove("a", () => true)).toBe(true);
    }
    expect(storage.get(key)).toBe("previous backup");
  });

  it("keeps pages created or renamed while a trash request is in flight", async () => {
    createFakeBrowser();
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    const pageChild = { ...makePage("c", "Child", 1), parentId: "a" };
    const deleteA = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB), makeSummary(pageChild)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "DELETE") return deleteA.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    const removing = hook.current.remove("a");
    await flushMicrotasks();
    // 待っている間に、チャットから新しいページが作られ、別のページの名前が変わった。
    window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: { ...makePage("n", "New", 1), projectId: "pr" } }));
    window.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: makePage("b", "Beta renamed", 2) }));
    await flushMicrotasks();
    deleteA.resolve(jsonResponse({ ids: ["c"] }));
    expect(await removing).toBe(true);
    await flushMicrotasks();
    const byId = new Map(hook.current.pages.map((page) => [page.id, page]));
    expect([...byId.keys()].sort()).toEqual(["b", "n"]);
    expect(byId.get("b")?.title).toBe("Beta renamed");
    expect(byId.get("n")).toMatchObject({ projectId: "pr", groupId: "pr" });
  });

  it("removes the trashed note from the URL without dropping the drawer's Back marker", async () => {
    const { history } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const pageA = makePage("a", "Alpha", 1);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=a") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "DELETE") return Promise.resolve(jsonResponse({ ids: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    // モバイルのドロワーが開いている（目印の履歴にいる）。
    history.pushState({ notefableSheet: true }, "");
    vi.mocked(sheetHistory.restoreSheetMarker).mockClear();

    expect(await hook.current.remove("a")).toBe(true);
    await flushMicrotasks();
    expect(hook.current.activeId).toBeNull();
    expect(window.location.href).toBe("https://app.notefable.com/app?view=pages");
    expect(sheetHistory.restoreSheetMarker).toHaveBeenCalledTimes(1);
  });

  it("restores the sheet marker when AI-undo trashing or a missing note cleans the URL", async () => {
    const { history } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=gone");
    const pageA = makePage("a", "Alpha", 1);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages" || url === "/api/pages?include=gone") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [], page: null }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    history.pushState({ notefableSheet: true }, "");
    vi.mocked(sheetHistory.restoreSheetMarker).mockClear();
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    // 一覧に無いノートを指す URL：page= を外し、目印は積み直してもらう。
    expect(window.location.href).toBe("https://app.notefable.com/app?view=pages");
    expect(sheetHistory.restoreSheetMarker).toHaveBeenCalledTimes(1);

    await hook.current.select("a", "push");
    await flushMicrotasks();
    history.pushState({ notefableSheet: true }, "");
    vi.mocked(sheetHistory.restoreSheetMarker).mockClear();
    window.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["a"] } }));
    await flushMicrotasks();
    expect(window.location.href).toBe("https://app.notefable.com/app?view=pages");
    expect(sheetHistory.restoreSheetMarker).toHaveBeenCalledTimes(1);
  });

  it("syncs locked metadata onto both pages and active queue.page from updateSettings and notefable:page-meta", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const pageA = makePage("a", "Alpha", 1);
    const updatedSummaryLocked = { ...makeSummary(pageA), locked: true };
    const externalUnlocked = { ...makeSummary(pageA), locked: false };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=a") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/a/settings" && init?.method === "PUT") {
        return Promise.resolve(jsonResponse({ page: updatedSummaryLocked }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().page.locked).toBe(false);

    expect(await hook.current.updateSettings("a", { locked: true })).toBe(true);
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "a")?.locked).toBe(true);
    expect(hook.current.active?.readCurrent().page.locked).toBe(true);

    // Cross-view metadata update from embed/panel must also sync active queue.page.locked immediately.
    window.dispatchEvent(new CustomEvent("notefable:page-meta", { detail: externalUnlocked }));
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "a")?.locked).toBe(false);
    expect(hook.current.active?.readCurrent().page.locked).toBe(false);
  });

  it("asks for a slim save response and keeps the blocks it sent", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const pageA = makePage("a", "Alpha", 1);
    const patches: RequestInit[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=a") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "PATCH") {
        patches.push(init);
        return Promise.resolve(jsonResponse({ version: 2, page: { ...makeSummary(pageA), title: "Renamed", version: 2 } }));
      }
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "hello", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: " Renamed ", blocks });
    await hook.current.active!.flush();
    await flushMicrotasks();

    expect(patches).toHaveLength(1);
    expect((patches[0].headers as Record<string, string>).Prefer).toBe("return=minimal");
    expect(JSON.parse(String(patches[0].body))).toMatchObject({ title: " Renamed ", blocks, version: 1 });
    const active = hook.current.active!.readCurrent();
    expect(active.status).toBe("saved");
    expect(active.dirty).toBe(false);
    expect(active.version).toBe(2);
    expect(active.page.version).toBe(2);
    // 本文は送り返されないので、送ったものがそのまま保存済みの本文になる。題名は、サーバーが前後の空白を除いただけなので
    // 入力欄には打ったまま残し（入力中の空白を消さない）、一覧はサーバーが整えた値。
    expect(active.page.blocks).toBe(blocks);
    expect(active.content.blocks).toBe(blocks);
    expect(active.content.title).toBe(" Renamed ");
    expect(hook.current.pages.find((page) => page.id === "a")?.title).toBe("Renamed");
    expect(hook.current.pages.find((page) => page.id === "a")?.version).toBe(2);
  });

  it("uses the page list the /app HTML already started for a cold ?view=pages&page= link", async () => {
    const { fakeWindow } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const pageA = makePage("a", "Alpha", 1);
    const at = Date.now();
    const sessions = Promise.resolve(jsonResponse({ sessions: [] }));
    const list = Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [], page: pageA }));
    Object.assign(fakeWindow, {
      __nfEarlyWorkspace: { at, identity: sessions, requests: [{ url: "/api/sessions", at, response: sessions }, { url: "/api/pages?include=a", at, response: list }] },
    });
    const fetchMock = vi.fn((url: string) => url === "/api/pages/a"
      ? Promise.resolve(jsonResponse({ page: pageA }))
      : Promise.reject(new Error(`unexpected ${url}`)));
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.active?.readCurrent().page.title).toBe("Alpha");
    expect(hook.current.pages.map((page) => page.id)).toEqual(["a"]);
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/pages?include=a");
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/pages");
  });

  it("merges detached functional updates onto latest queue data while guarding generation, locked, gone, conflict, and deleted targets", () => {
    const initialDeck = normalizeDeck({
      format: DECK_FORMAT,
      theme: { id: "simple", mode: "light" },
      slides: [
        { ...createSlide("bullets", { title: "Slide 1" }), id: "s1" },
        { ...createSlide("bullets", { title: "Slide 2" }), id: "s2" },
      ],
    });
    const newerDeck = normalizeDeck({
      ...initialDeck,
      slides: [
        { ...createSlide("bullets", { title: "Edited After Reopen" }), id: "s1" },
        initialDeck.slides[1],
      ],
    });

    const page: NotePage = {
      ...makePage("sl1", "Deck", 1),
      kind: "slides",
      data: initialDeck as unknown as NotePage["data"],
    };
    const save = vi.fn(async (content) => ({ ...page, ...content, version: 2 }));
    const changed = vi.fn();
    const queue = new NoteSaveQueue(page, save, changed);
    // Simulate newer edit made after reopening the deck on the same queue generation.
    queue.edit({ ...queue.content, data: newerDeck as unknown as NotePage["data"] });

    // Functional updater merges an image element onto s2 using latest queue.content.data, preserving s1's newer title.
    const merged = applyCanvasEditorChange(queue, 0, false, (latest) => {
      const d = normalizeDeck(latest);
      if (!d.slides.some((s) => s.id === "s2")) return null;
      return {
        ...d,
        slides: d.slides.map((s) => (s.id === "s2" ? { ...s, notes: "Attached later" } : s)),
      } as unknown as typeof latest;
    });
    expect(merged).toBe(true);
    const savedDeck = normalizeDeck(queue.content.data);
    expect(savedDeck.slides[0].elements.find((e) => e.type === "text" && e.role === "title")?.type === "text").toBe(true);
    expect(savedDeck.slides[1].notes).toBe("Attached later");
    expect((savedDeck.slides[0].elements[0] as { doc: { content: Array<{ content?: Array<{ text?: string }> }> } }).doc.content[0]?.content?.[0]?.text).toBe("Edited After Reopen");

    // Returns false when updater returns null (e.g. target slide was deleted).
    const beforeNullEdit = queue.content.data;
    expect(applyCanvasEditorChange(queue, 0, false, () => null)).toBe(false);
    expect(queue.content.data).toBe(beforeNullEdit);

    // Guards against locked page, gone queue, and generation mismatch; allows merging into a conflict draft without scheduling overwrite saves.
    expect(applyCanvasEditorChange(queue, 0, true, (latest) => latest)).toBe(false);
    expect(applyCanvasEditorChange(queue, 1, false, (latest) => latest)).toBe(false);
    queue.gone = true;
    expect(applyCanvasEditorChange(queue, 0, false, (latest) => latest)).toBe(false);
    queue.gone = false;
    queue.status = "conflict";
    const mergedDuringConflict = applyCanvasEditorChange(queue, 0, false, (latest) => {
      const d = normalizeDeck(latest);
      return {
        ...d,
        slides: d.slides.map((s) => (s.id === "s2" ? { ...s, notes: "Uploaded during conflict" } : s)),
      } as unknown as typeof latest;
    });
    expect(mergedDuringConflict).toBe(true);
    expect(queue.status).toBe("conflict");
    expect(normalizeDeck(queue.content.data).slides[1].notes).toBe("Uploaded during conflict");
  });

  it("flushes pending canvas edits before locking, syncs locked state from 423 PAGE_LOCKED without false conflict, and marks queues gone on manual Trash", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=sl1");
    const initialDeck = normalizeDeck({
      format: DECK_FORMAT,
      theme: { id: "simple", mode: "light" },
      slides: [{ ...createSlide("bullets", { title: "Deck" }), id: "s1" }],
    });
    const page: NotePage = {
      ...makePage("sl1", "Deck", 1),
      kind: "slides",
      data: initialDeck as unknown as NotePage["data"],
    };
    const lockedSummary = { ...makeSummary(page), locked: true };
    const callOrder: string[] = [];
    let rejectPatchAsLocked = false;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=sl1") return Promise.resolve(jsonResponse({ pages: [makeSummary(page)], groups: [] }));
      if (url === "/api/pages/sl1" && (!init?.method || init.method === "GET")) return Promise.resolve(jsonResponse({ page }));
      if (url === "/api/pages/sl1" && init?.method === "PATCH") {
        callOrder.push("PATCH");
        if (rejectPatchAsLocked) {
          return Promise.resolve(jsonResponse({ error: "This page is locked.", code: "PAGE_LOCKED", page: lockedSummary }, 423));
        }
        return Promise.resolve(jsonResponse({ version: 2, page: { ...makeSummary(page), title: "Saved before lock", version: 2 } }));
      }
      if (url === "/api/pages/sl1/settings" && init?.method === "PUT") {
        callOrder.push("PUT /settings");
        return Promise.resolve(jsonResponse({ page: { ...lockedSummary, version: 2 } }));
      }
      if (url === "/api/pages/sl1" && init?.method === "DELETE") {
        return Promise.resolve(jsonResponse({ ids: [] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const queue = hook.current.active as NoteSaveQueue;
    expect(queue).toBeDefined();

    // Locking flushes pending edits first so PATCH lands before PUT /settings.
    queue.edit({ ...queue.content, title: "Saved before lock" });
    expect(await hook.current.updateSettings("sl1", { locked: true })).toBe(true);
    await flushMicrotasks();
    expect(callOrder).toEqual(["PATCH", "PUT /settings"]);
    expect(queue.status).toBe("saved");
    expect(queue.page.locked).toBe(true);

    // A 423 PAGE_LOCKED rejection keeps the draft in "error" (not false "conflict") and syncs locked: true.
    rejectPatchAsLocked = true;
    queue.page = { ...queue.page, locked: false };
    queue.edit({ ...queue.content, title: "Edited while locked remotely" });
    expect(await queue.flush()).toBe(false);
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "sl1")?.locked).toBe(true);
    expect(queue.page.locked).toBe(true);
    expect(queue.status).toBe("error");
    expect(queue.error).toBe("This page is locked.");

    // Load latest resolved version, then verify manual Trash marks queue gone
    // and prevents late detached callbacks from writing or reinserting the page.
    queue.loadLatest(page);
    expect(await hook.current.remove("sl1")).toBe(true);
    await flushMicrotasks();
    expect(queue.gone).toBe(true);
    expect(hook.current.pages).toEqual([]);
    expect(applyCanvasEditorChange(queue, queue.generation, false, (latest) => latest)).toBe(false);
    expect(localStorage.getItem("notefable:canvas-draft:v1:sl1")).toBeNull();
  });

  it("waits for detached slide uploads on PAGES_WILL_CHANGE and avoids loadLatest overwrite on background page updates", async () => {
    const { fakeWindow } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=sl1");
    const initialDeck = normalizeDeck({
      format: DECK_FORMAT,
      theme: { id: "simple", mode: "light" },
      slides: [{ ...createSlide("bullets", { title: "Deck" }), id: "s1" }],
    });
    const sl1: NotePage = {
      ...makePage("sl1", "Deck", 1),
      kind: "slides",
      data: initialDeck as unknown as NotePage["data"],
    };
    const sl1v2: NotePage = {
      ...sl1,
      title: "Deck v2",
      version: 2,
    };
    const otherNote = makePage("n2", "Other Note", 1);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages" || url === "/api/pages?include=sl1") return Promise.resolve(jsonResponse({ pages: [makeSummary(sl1), makeSummary(otherNote)], groups: [] }));
      if (url === "/api/pages/sl1") return Promise.resolve(jsonResponse({ page: sl1 }));
      if (url === "/api/pages/n2") return Promise.resolve(jsonResponse({ page: otherNote }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const slQueue = hook.current.active!;
    expect(slQueue.pageId).toBe("sl1");

    const upload1 = deferred<void>();
    trackSlideUpload("sl1", upload1.promise, 5000);
    await hook.current.select("n2", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("n2");

    // 1. PAGES_WILL_CHANGE waits for the detached upload on sl1 even while n2 is displayed.
    let changeReady = false;
    const waiting = saveBeforePageChange(["sl1"]).then((ok) => {
      changeReady = true;
      return ok;
    });
    await flushMicrotasks();
    expect(changeReady).toBe(false);
    upload1.resolve();
    expect(await waiting).toBe(true);

    // 2. Background page-updated while another detached upload is still running flags conflict instead of loadLatest().
    const upload2 = deferred<void>();
    trackSlideUpload("sl1", upload2.promise, 5000);
    try {
      fakeWindow.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: sl1v2 }));
      await flushMicrotasks();
      expect(slQueue.readCurrent().status).toBe("conflict");
      expect(slQueue.readCurrent().generation).toBe(0);
      expect(slQueue.readCurrent().latest?.version).toBe(2);
    } finally {
      upload2.resolve();
      await flushMicrotasks();
    }
  });

  it("keeps a page created while the initial list load is still in flight", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const existing = makePage("old", "Old", 1);
    const created = makePage("fresh", "Untitled", 1);
    const listFetch = deferred<Response>();

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) return listFetch.promise;
      if (url === "/api/pages" && init?.method === "POST") return Promise.resolve(jsonResponse({ page: created }, 201));
      return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.listLoading).toBe(true);

    // User clicks New note before GET /api/pages finishes.
    await hook.current.create(false, null, "note", null);
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("fresh");
    expect(window.location.href).toContain("page=fresh");

    // Now the older GET /api/pages resolves without "fresh".
    listFetch.resolve(jsonResponse({ pages: [existing], groups: [] }));
    await flushMicrotasks();

    expect(hook.current.activeId).toBe("fresh");
    expect(hook.current.active?.readCurrent().page.id).toBe("fresh");
    expect(hook.current.pages.map((p) => p.id)).toContain("fresh");
    expect(window.location.href).toContain("page=fresh");
  });

  it("does not resurrect a page created and trashed during initial load, and keeps sidebar updates made before load finishes", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=old");
    const existing = makePage("old", "Old", 1);
    const trashed = makePage("temp", "Temp", 1);
    const kept = makePage("kept", "Untitled", 1);
    const listFetch = deferred<Response>();
    let createCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if ((url === "/api/pages" || url === "/api/pages?include=old") && (!init?.method || init.method === "GET")) return listFetch.promise;
      if (url === "/api/pages" && init?.method === "POST") {
        createCount += 1;
        return Promise.resolve(jsonResponse({ page: createCount === 1 ? trashed : kept }, 201));
      }
      if (url === "/api/pages/temp" && init?.method === "DELETE") {
        return Promise.resolve(jsonResponse({ ids: ["temp"] }));
      }
      if (url === "/api/pages/kept/favorite" && init?.method === "PUT") {
        return Promise.resolve(jsonResponse({ page: { ...kept, favoritedAt: "2026-11-26T00:00:00.000Z" } }));
      }
      return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Create "temp" and trash it before GET /api/pages finishes.
    await hook.current.create(false, null, "note", null);
    await flushMicrotasks();
    await hook.current.remove("temp");
    await flushMicrotasks();

    // Create "kept" and favorite it before GET /api/pages finishes; also leave URL pointing at "old"
    // (simulating deferred syncPageUrl waiting on sheet cleanup).
    await hook.current.create(false, null, "note", null);
    await flushMicrotasks();
    await hook.current.setFavorite("kept", true);
    await flushMicrotasks();
    window.history.replaceState(null, "", "https://app.notefable.com/app?view=pages&page=old");

    // Resolve initial GET /api/pages with only "old".
    listFetch.resolve(jsonResponse({ pages: [existing], groups: [] }));
    await flushMicrotasks();

    // "temp" must not come back; "kept" must retain its favorite and remain active instead of reverting to "old".
    expect(hook.current.pages.map((p) => p.id).sort()).toEqual(["kept", "old"]);
    expect(hook.current.pages.find((p) => p.id === "kept")?.favoritedAt).toBe("2026-11-26T00:00:00.000Z");
    expect(hook.current.activeId).toBe("kept");
  });

  it("gates idle preloadList on in-memory identity, opens Workspace immediately once loaded, shares an in-flight preload, and recovers from silent error", async () => {
    createFakeBrowser("https://app.notefable.com/app");
    const pageA = makePage("a", "Alpha", 1);
    let listCalls = 0;
    const inflight = deferred<Response>();

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
        if (listCalls === 2) return inflight.promise;
        if (listCalls === 3) return Promise.reject(new Error("Offline during idle"));
        return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    // 1. Before any API response succeeds in this page load: preloadList() is a no-op.
    let enabled = false;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await hook.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(0);

    // 2. Once identity is established, preloadList() runs the existing one-time load silently;
    // entering Workspace renders immediately with listLoading=false and zero extra GET /api/pages.
    markIdentityEstablished();
    await hook.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(1);
    expect(hook.current.pages.map((p) => p.id)).toEqual(["a"]);
    expect(hook.current.listLoading).toBe(false);

    enabled = true;
    hook.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(1);
    expect(hook.current.listLoading).toBe(false);
    expect(hook.current.pages.map((p) => p.id)).toEqual(["a"]);

    // 3. Entering Workspace while preloadList() is still in flight shows listLoading and finishes without a duplicate GET.
    hookRuntime.reset();
    resetWebIdentityForTests();
    markIdentityEstablished();
    enabled = false;
    const hook2 = hookRuntime.mount(() => useNotePages(enabled));
    const preloadPromise = hook2.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(2);
    expect(hook2.current.listLoading).toBe(false);

    enabled = true;
    hook2.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(2);
    expect(hook2.current.listLoading).toBe(true);

    inflight.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
    await preloadPromise;
    await flushMicrotasks();
    expect(hook2.current.listLoading).toBe(false);
    expect(hook2.current.pages.map((p) => p.id)).toEqual(["a"]);

    // 4. Silent failure during preloadList() leaves error empty and lets entering Workspace run a normal load().
    hookRuntime.reset();
    resetWebIdentityForTests();
    markIdentityEstablished();
    enabled = false;
    const hook3 = hookRuntime.mount(() => useNotePages(enabled));
    await hook3.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(3);
    expect(hook3.current.error).toBe("");

    enabled = true;
    hook3.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(4);
    expect(hook3.current.pages.map((p) => p.id)).toEqual(["a"]);
  });

  it("loads cold deep links via one combined GET /api/pages?include=<id>, recovers drafts, guards against deleted/stale bodies, and keeps main error+Retry on failure", async () => {
    // 1. Cold deep link: ONE combined request opens immediately with draft recovery and locale-aware editor preload.
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const pageA1 = makePage("a", "Alpha v1", 1);
    const pageA2 = makePage("a", "Alpha v2", 2);
    const pageB = makePage("b", "Beta", 1);
    storage.set("notefable:page-draft:v1:a", JSON.stringify({
      title: "Recovered local draft",
      icon: null,
      cover: null,
      coverPosition: null,
      blocks: [],
      version: 1,
    }));
    const calls1: string[] = [];

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      calls1.push(url);
      if (url === "/api/pages?include=a") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA1)], groups: [], page: pageA1 }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook1 = hookRuntime.mount(() => useNotePages(true, { locale: "ja" }));
    await flushMicrotasks();
    await flushMicrotasks();

    expect(calls1).toEqual(["/api/pages?include=a"]);
    expect(hasEstablishedIdentity()).toBe(true);
    expect(preloadPageEditor).toHaveBeenCalledWith("note", "ja");
    expect(hook1.current.activeId).toBe("a");
    expect(hook1.current.active?.readCurrent().content.title).toBe("Recovered local draft");
    expect(hook1.current.active?.readCurrent().dirty).toBe(true);

    // 2. Deleted page (missing from list even if included page raced): never shown or cached, URL cleaned.
    hookRuntime.reset();
    resetWebIdentityForTests();
    const { fakeWindow: winDel } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages?include=a") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(pageB)], groups: [], page: pageA1 }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hookDel = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(hookDel.current.activeId).toBeNull();
    expect(hookDel.current.hasCached("a")).toBe(false);
    expect(winDel.location.href).toBe("https://app.notefable.com/app?view=pages");

    // 3. Stale included body (page.version < summary.version): discards stale v1 and fetches v2.
    hookRuntime.reset();
    resetWebIdentityForTests();
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const callsStale: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      callsStale.push(url);
      if (url === "/api/pages?include=a") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA2)], groups: [], page: pageA1 }));
      }
      if (url === "/api/pages/a") {
        return Promise.resolve(jsonResponse({ page: pageA2 }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hookStale = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(callsStale).toEqual(["/api/pages?include=a", "/api/pages/a"]);
    expect(hookStale.current.activeId).toBe("a");
    expect(hookStale.current.active?.readCurrent().version).toBe(2);
    expect(hookStale.current.active?.readCurrent().content.title).toBe("Alpha v2");

    // 4. Failed cold deep link keeps ?page= in the URL and surfaces error so Retry (load()) recovers.
    hookRuntime.reset();
    resetWebIdentityForTests();
    const { fakeWindow: winFail } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages?include=a") {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(new Error("Network down"))
          : Promise.resolve(jsonResponse({ pages: [makeSummary(pageA1)], groups: [], page: pageA1 }));
      }
      // The list-only fallback after a failed combined request fails too while the network is down.
      if (url === "/api/pages") return Promise.reject(new Error("Network down"));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hookFail = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(winFail.location.href).toBe("https://app.notefable.com/app?view=pages&page=a");
    expect(hookFail.current.error).toBe("Network down");

    await hookFail.current.load();
    await flushMicrotasks();
    expect(hookFail.current.error).toBe("");
    expect(hookFail.current.activeId).toBe("a");

    // 5. Only the combined request fails (e.g. response too large): falls back to the list alone, then opens the page as main does.
    hookRuntime.reset();
    resetWebIdentityForTests();
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    const callsFallback: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      callsFallback.push(url);
      if (url === "/api/pages?include=a") return Promise.reject(new Error("Too large"));
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA1)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hookFallback = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await flushMicrotasks();
    expect(callsFallback).toEqual(["/api/pages?include=a", "/api/pages", "/api/pages/a"]);
    expect(hookFallback.current.error).toBe("");
    expect(hookFallback.current.activeId).toBe("a");
  });

  it("does not idle-preload after the Workspace was used, and reloads a preloaded list that went stale before first use", async () => {
    createFakeBrowser("https://app.notefable.com/app");
    const pageA = makePage("a", "Alpha", 1);
    const pageB = makePage("b", "Beta", 1);
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") {
        listCalls += 1;
        if (listCalls === 1) return Promise.reject(new Error("Network down"));
        if (listCalls === 2) return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
        return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA), makeSummary(pageB)], groups: [] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    // 1. A visible load failed; back in Chat the idle preload must not run (it would load the list under the stale error banner).
    markIdentityEstablished();
    let enabled = true;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await flushMicrotasks();
    expect(hook.current.error).toBe("Network down");
    enabled = false;
    hook.rerender();
    await hook.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(1);
    // Re-entering the Workspace loads as on main and clears the error.
    enabled = true;
    hook.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(2);
    expect(hook.current.error).toBe("");
    expect(hook.current.pages.map((p) => p.id)).toEqual(["a"]);

    // 2. A list preloaded long before the first Workspace entry is discarded and loaded fresh.
    hookRuntime.reset();
    resetWebIdentityForTests();
    markIdentityEstablished();
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);
    enabled = false;
    const hook2 = hookRuntime.mount(() => useNotePages(enabled));
    await hook2.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(3);
    now.mockReturnValue(1_000_000 + 6 * 60_000);
    enabled = true;
    hook2.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(4);
    expect(hook2.current.listLoading).toBe(false);
    expect(hook2.current.pages.map((p) => p.id).sort()).toEqual(["a", "b"]);
    now.mockRestore();
  });

  it("clears both idle-preloaded and visited workspace on cross-tab auth change, keeps local drafts, and reloads for the new identity", async () => {
    const { fakeWindow, storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const anonPage = makePage("anon1", "Anon Note", 1);
    const alicePage = makePage("alice1", "Alice Note", 1);
    const bobPage = makePage("bob1", "Bob Note", 1);
    const inflightPreload = deferred<Response>();
    const bobList = deferred<Response>();
    let listCalls = 0;
    const patchCalls: { url: string; account: string }[] = [];
    let account: "anon" | "alice" | "bob" = "anon";

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(jsonResponse({ pages: [makeSummary(anonPage)], groups: [] }));
        if (listCalls === 2) return inflightPreload.promise;
        if (listCalls === 3) return Promise.resolve(jsonResponse({ pages: [makeSummary(alicePage)], groups: [] }));
        if (listCalls === 4) return bobList.promise;
        return Promise.resolve(jsonResponse({ pages: [makeSummary(alicePage)], groups: [] }));
      }
      if (url === "/api/pages/alice1" && method === "GET") {
        return account === "alice"
          ? Promise.resolve(jsonResponse({ page: alicePage }))
          : Promise.resolve(jsonResponse({ error: "Page not found." }, 404));
      }
      if (url === "/api/pages/bob1" && method === "GET") {
        return Promise.resolve(jsonResponse({ page: bobPage }));
      }
      if (url.startsWith("/api/pages/") && method === "PATCH") {
        patchCalls.push({ url, account });
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    // 1. Unused idle preload in Chat view -> cross-tab auth change drops it so next Workspace entry loads fresh.
    markIdentityEstablished();
    let enabled = false;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await hook.current.preloadList();
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["anon1"]);

    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    await flushMicrotasks();
    expect(hook.current.pages).toEqual([]);
    expect(hasEstablishedIdentity()).toBe(false);

    // 2. An unused idle preload still in flight when cross-tab auth changes is ignored when it resolves.
    markIdentityEstablished();
    const latePreload = hook.current.preloadList();
    await flushMicrotasks();
    expect(listCalls).toBe(2);
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    inflightPreload.resolve(jsonResponse({ pages: [makeSummary(anonPage)], groups: [] }));
    await latePreload;
    await flushMicrotasks();
    expect(hook.current.pages).toEqual([]);

    // 3. Entering Workspace now loads fresh for Alice.
    account = "alice";
    enabled = true;
    hook.rerender();
    await flushMicrotasks();
    expect(listCalls).toBe(3);
    expect(hook.current.pages.map((p) => p.id)).toEqual(["alice1"]);

    // 4. Alice opens her note and makes an offline unsaved edit -> cross-tab switch to Bob exits immediately,
    // preserves Alice's local draft, clears live title & URL ?page=, and loads Bob's workspace cleanly.
    await hook.current.select("alice1", "push");
    await flushMicrotasks();
    expect(new URL(fakeWindow.location.href).searchParams.get("page")).toBe("alice1");
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Unsaved Alice Edit" });
    await flushMicrotasks();
    expect(readLivePageTitle("alice1")).toBe("Unsaved Alice Edit");
    expect(storage.get("notefable:page-draft:v1:alice1")).toContain("Unsaved Alice Edit");

    account = "bob";
    storage.set(IDENTITY_CHANGE_STORAGE_KEY, "bob");
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    hook.rerender();
    // Immediately (before Bob's list resolves): Alice's list, active page, live title, URL, and unload guard are cleared.
    expect(hook.current.pages).toEqual([]);
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.active).toBeUndefined();
    expect(readLivePageTitle("alice1")).toBeUndefined();
    expect(new URL(fakeWindow.location.href).searchParams.get("page")).toBeNull();
    expect(storage.get("notefable:page-draft:v1:alice1")).toContain("Unsaved Alice Edit");
    const unloadEvent = new Event("beforeunload", { cancelable: true });
    fakeWindow.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(false);

    // Flush microtasks -> Bob's list fetch starts and resolves with Bob's note only.
    await flushMicrotasks();
    expect(listCalls).toBe(4);
    bobList.resolve(jsonResponse({ pages: [makeSummary(bobPage)], groups: [] }));
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["bob1"]);
    expect(hook.current.activeId).toBeNull();
    expect(patchCalls).toEqual([]);

    await hook.current.select("bob1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("bob1");
    expect(hook.current.active?.readCurrent().content.title).toBe("Bob Note");

    // 5. Switching back to Alice clears Bob immediately and restores Alice's preserved local draft on revisit.
    account = "alice";
    storage.set(IDENTITY_CHANGE_STORAGE_KEY, "alice-2");
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["alice1"]);
    expect(hook.current.activeId).toBeNull();
    await hook.current.select("alice1", "push");
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent().content.title).toBe("Unsaved Alice Edit");
    expect(hook.current.active?.readCurrent().dirty).toBe(true);
    expect(patchCalls.some((call) => call.account === "bob")).toBe(false);
  });

  it("replaces dialog cache with only the new account's pages after a cross-tab identity change", async () => {
    const { fakeWindow, storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const userXPage = makePage("x1", "User X Note", 1);
    const createdPage = makePage("y1", "Created Under Y", 1);
    const userYList = deferred<Response>();
    let listCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(jsonResponse({ pages: [makeSummary(userXPage)], groups: [] }));
        return userYList.promise;
      }
      if (url === "/api/pages" && init?.method === "POST") {
        return Promise.resolve(jsonResponse({ page: createdPage }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["x1"]);
    expect(getCachedWorkspacePages()?.map((p) => p.id)).toEqual(["x1"]);

    // Another tab switches accounts -> both dialog cache and active workspace list clear immediately.
    storage.set(IDENTITY_CHANGE_STORAGE_KEY, "y");
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(getCachedWorkspacePages()).toBeNull();
    hook.rerender();
    expect(hook.current.pages).toEqual([]);
    await flushMicrotasks();
    expect(listCalls).toBe(2);

    // User Y's empty list resolves, then Y creates a page -> neither hook.pages nor dialog cache ever contains X's page.
    userYList.resolve(jsonResponse({ pages: [], groups: [] }));
    await flushMicrotasks();
    expect(hook.current.pages).toEqual([]);
    expect(getCachedWorkspacePages()).toEqual([]);

    await hook.current.create();
    await flushMicrotasks();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["y1"]);
    expect(getCachedWorkspacePages()?.map((p) => p.id)).toEqual(["y1"]);
  });

  it("keeps groupId and projectId in sync when a stale list reload overlaps a cross-project move", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const initialSummary = { ...makeSummary(makePage("p1", "Spec", 1)), groupId: "proj-a", projectId: "proj-a" };
    const staleReload = deferred<Response>();
    let listCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve(jsonResponse({
            pages: [initialSummary],
            groups: [
              { id: "proj-a", name: "Alpha", position: 0 },
              { id: "proj-b", name: "Beta", position: 1 },
            ],
          }));
        }
        return staleReload.promise;
      }
      if (url === "/api/pages/p1/group" && init?.method === "PUT") {
        return Promise.resolve(jsonResponse({ id: "p1", groupId: "proj-b", projectId: "proj-b", parentId: null, ids: ["p1"] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.pages[0]).toMatchObject({ id: "p1", groupId: "proj-a", projectId: "proj-a" });

    // Start a reload, then finish a cross-project move while that reload is still in flight.
    const reloadPromise = hook.current.load();
    await hook.current.moveNote("p1", "proj-b");
    await flushMicrotasks();
    expect(hook.current.pages[0]).toMatchObject({ id: "p1", groupId: "proj-b", projectId: "proj-b" });

    // Stale reload returns the old project on both fields; reconcile must preserve proj-b on BOTH.
    staleReload.resolve(jsonResponse({
      pages: [initialSummary],
      groups: [
        { id: "proj-a", name: "Alpha", position: 0 },
        { id: "proj-b", name: "Beta", position: 1 },
      ],
    }));
    await reloadPromise;
    await flushMicrotasks();
    expect(hook.current.pages[0]).toMatchObject({ id: "p1", groupId: "proj-b", projectId: "proj-b" });
    expect(getCachedWorkspacePages()?.[0]).toMatchObject({ id: "p1", groupId: "proj-b", projectId: "proj-b" });
  });

  it("detaches pages and invalidates cached project detail when a unified project is deleted via PROJECTS_CHANGED_EVENT", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const pageA = { ...makeSummary(makePage("p1", "Alpha Doc", 1)), groupId: "proj-a", projectId: "proj-a" };
    const pageB = { ...makeSummary(makePage("p2", "Beta Doc", 2)), groupId: "proj-b", projectId: "proj-b" };

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({
          pages: [pageA, pageB],
          groups: [
            { id: "proj-a", name: "Alpha", position: 0 },
            { id: "proj-b", name: "Beta", position: 1 },
          ],
        }));
      }
      return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${url}`));
    }));

    setCachedProjectDetail({
      id: "proj-a",
      name: "Alpha",
      instructions: "Stay concise",
      notes: [],
      pages: [{ id: "p1", kind: "note", title: "Alpha Doc", icon: null }],
      files: [],
    });

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(getCachedProjectDetail("proj-a")).not.toBeNull();

    window.dispatchEvent(new CustomEvent<ProjectsChangedDetail>(PROJECTS_CHANGED_EVENT, {
      detail: { source: "chat", action: "deleted", projectId: "proj-a" },
    }));
    await flushMicrotasks();

    expect(getCachedProjectDetail("proj-a")).toBeNull();
    expect(hook.current.pages.find((p) => p.id === "p1")).toMatchObject({ groupId: null, projectId: null });
    expect(hook.current.pages.find((p) => p.id === "p2")).toMatchObject({ groupId: "proj-b", projectId: "proj-b" });
  });
});

describe("useNotePages persistent cache (stale-while-revalidate)", () => {
  let backend = memoryCacheBackend();

  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    hookRuntime.reset();
    backend = memoryCacheBackend();
    resetPersistentCacheForTests({ backend });
  });

  afterEach(() => {
    hookRuntime.reset();
    resetDialogCaches();
    resetWebIdentityForTests();
    resetPersistentCacheForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function seed(key: string, value: unknown, version?: number) {
    await writeCached(key, value, cacheToken(), version === undefined ? {} : { version });
    await flushPersistentCacheForTests();
  }

  async function settle(rounds = 4) {
    for (let i = 0; i < rounds; i += 1) {
      await flushMicrotasks(20);
      await flushPersistentCacheForTests();
    }
  }

  it("shows the cached list and the cached page of a cold link before the server answers, then applies the newer version", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const pageA = makePage("a", "Alpha (cached)", 1);
    await seed(PAGES_CACHE_KEY, [makeSummary(pageA)]);
    await seed(pageCacheKey("a"), pageA, 1);
    const list = deferred<Response>();
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/pages?include=a") return list.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.pages.map((page) => page.id)).toEqual(["a"]);
    expect(hook.current.listLoaded).toBe(true);
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha (cached)");

    // The single include request doubles as the revalidation: no second GET for the page body.
    const fresh = makePage("a", "Alpha v2", 2);
    list.resolve(jsonResponse({ pages: [makeSummary(fresh)], groups: [], page: fresh }));
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha v2");
    expect(hook.current.active?.readCurrent().version).toBe(2);
    expect(hook.current.pages[0].version).toBe(2);
    vi.advanceTimersByTime(400);
    await settle();
    expect(await readCached(pageCacheKey("a"))).toMatchObject({ version: 2, title: "Alpha v2" });
    expect(await readCached(PAGES_CACHE_KEY)).toMatchObject([{ id: "a", version: 2 }]);
  });

  it("does not open a cached page when a local draft exists, so a recovered draft never shows a false conflict", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(pageCacheKey("a"), cached, 1);
    browser.storage.set("notefable:page-draft:v1:a", JSON.stringify({ title: "Draft", icon: null, blocks: [], version: 2 }));
    const server = makePage("a", "Alpha v2", 2);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(server)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: server }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("a", "push");
    await settle();
    expect(hook.current.active?.readCurrent().content.title).toBe("Draft");
    expect(hook.current.active?.readCurrent().status).not.toBe("conflict");
  });

  it("raises the existing conflict when the user edited a cached page that changed on another device", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(PAGES_CACHE_KEY, [makeSummary(cached)]);
    await seed(pageCacheKey("a"), cached, 1);
    const pageFetch = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return new Promise<Response>(() => undefined);
      if (url === "/api/pages/a") return pageFetch.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("a", "push");
    await settle();
    expect(hook.current.active?.readCurrent().content.title).toBe("Alpha (cached)");
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Edited locally" });
    pageFetch.resolve(jsonResponse({ page: makePage("a", "Changed elsewhere", 2) }));
    await settle();
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(hook.current.active?.readCurrent().content.title).toBe("Edited locally");
  });

  it("evicts a cached page the server reports missing (404)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(pageCacheKey("a"), cached, 1);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(cached)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ error: "Page not found." }, 404));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("a", "push");
    await settle();
    expect(hook.current.activeId).toBeNull();
    expect(backend.entries.has(pageCacheKey("a"))).toBe(false);
  });

  it("drops a cached list and an unconfirmed cached page when the account turns out to differ", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const cached = makePage("a", "Someone else's page", 1);
    await seed(PAGES_CACHE_KEY, [makeSummary(cached)]);
    await seed(pageCacheKey("a"), cached, 1);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.activeId).toBe("a");
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    expect(hook.current.pages).toEqual([]);
    expect(hook.current.activeId).toBeNull();
    expect(backend.entries.size).toBe(0);
  });

  it("opens a cached page with the list's current favorite, display, lock and share settings (they change without a version bump)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(pageCacheKey("a"), cached, 1);
    const summary: NotePageSummary = { ...makeSummary(cached), locked: true, fullWidth: true, favoritedAt: "2026-12-01T00:00:00.000Z", shareEnabled: true, shareExpiresAt: null };
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [summary], groups: [] }));
      if (url === "/api/pages/a") return new Promise<Response>(() => undefined);
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("a", "push");
    await settle();
    expect(hook.current.active?.readCurrent().page.title).toBe("Alpha (cached)");
    expect(hook.current.active?.readCurrent().page).toMatchObject({ locked: true, fullWidth: true, favoritedAt: "2026-12-01T00:00:00.000Z", shareEnabled: true });
    expect(hook.current.pages.find((page) => page.id === "a")).toMatchObject({ locked: true, fullWidth: true, favoritedAt: "2026-12-01T00:00:00.000Z", shareEnabled: true });
  });

  it("treats a page as opening while its cached copy is read, so Back cancels it", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(pageCacheKey("a"), cached, 1);
    let releaseRead = () => undefined as void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    resetPersistentCacheForTests({ backend: { ...backend, read: async (key) => { await readGate; return backend.read(key); } } });
    const pageFetch = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(cached)], groups: [] }));
      if (url === "/api/pages/a") return pageFetch.promise;
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const opening = hook.current.select("a", "push");
    await settle();
    expect(hook.current.openingId).toBe("a");
    hook.current.cancelPending();
    releaseRead();
    await opening;
    await settle();
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.openingId).toBeNull();
    pageFetch.resolve(jsonResponse({ page: cached }));
    await settle();
    expect(hook.current.activeId).toBeNull();
  });

  it("does not wait for a stalled cache read when the server answers first", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const server = makePage("a", "Alpha (server)", 2);
    resetPersistentCacheForTests({ backend: { ...backend, read: () => new Promise(() => undefined) } });
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(server)], groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: server }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await expect(hook.current.select("a", "push")).resolves.toBe(true);
    await settle();
    expect(hook.current.active?.readCurrent().page.title).toBe("Alpha (server)");
  });

  it("still revalidates a cold link opened from the cache when the list request fails", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages&page=a");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const cached = makePage("a", "Alpha (cached)", 1);
    await seed(PAGES_CACHE_KEY, [makeSummary(cached)]);
    await seed(pageCacheKey("a"), cached, 1);
    const fresh = makePage("a", "Alpha v2", 2);
    const listFailure = deferred<Response>();
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/pages?include=a" || url === "/api/pages") return listFailure.promise;
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: fresh }));
      return Promise.reject(new Error(`unexpected ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.active?.readCurrent().page.title).toBe("Alpha (cached)");
    listFailure.resolve(jsonResponse({ error: "Server error" }, 500));
    await settle(8);
    expect(fetchMock).toHaveBeenCalledWith("/api/pages/a", expect.anything());
    expect(hook.current.active?.readCurrent().page.title).toBe("Alpha v2");
    expect(hook.current.active?.readCurrent().version).toBe(2);
  });

  it("keeps the cache fresh after a save so reopening right away shows the saved version", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    browser.storage.set(IDENTITY_HINT_KEY, "1");
    const pageA = makePage("a", "Alpha", 1);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "PATCH") return Promise.resolve(jsonResponse({ version: 2, page: { ...makeSummary(pageA), title: "Renamed", version: 2 } }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("a", "push");
    await settle();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Renamed" });
    await vi.advanceTimersByTimeAsync(2000);
    await settle();
    expect(await readCached(pageCacheKey("a"))).toMatchObject({ version: 2, title: "Renamed" });
  });
});

describe("useNotePages lazy canvas draft recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    setCanvasDraftParserLoaderForTests();
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    setCanvasDraftParserLoaderForTests();
    resetDialogCaches();
    resetWebIdentityForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const makeWhiteboard = (id: string, title: string, version = 1, elements: unknown[] = []): NotePage => ({
    ...makePage(id, title, version),
    kind: "whiteboard",
    data: { elements },
  });

  it("(a) recovers a crashed canvas draft exactly as before (both matching-version autosave and version-mismatch conflict) and starts parser load in parallel with fetch", async () => {
    const { storage } = createFakeBrowser();
    const wbV1 = makeWhiteboard("w1", "Server Board", 2, [{ id: "e0", type: "rectangle" }]);
    const wbV2 = makeWhiteboard("w2", "Conflict Board", 3, [{ id: "e0", type: "rectangle" }]);
    const draftData1 = { elements: [{ id: "e1", type: "rectangle", x: 10, y: 20 }] };
    const draftData2 = { elements: [{ id: "e2", type: "ellipse", x: 5, y: 5 }] };
    storage.set(
      CANVAS_DRAFT_PREFIX + "w1",
      JSON.stringify({ title: "Recovered Board", icon: "🎨", data: draftData1, version: 2, blocks: [], cover: null, coverPosition: null }),
    );
    storage.set(
      CANVAS_DRAFT_PREFIX + "w2",
      JSON.stringify({ title: "Stale Draft", icon: null, data: draftData2, version: 2, blocks: [], cover: null, coverPosition: null }),
    );
    // 旧形式のノート下書きが残っていても消えることを確認する。
    storage.set("notefable:page-draft:v1:w1", JSON.stringify({ title: "Old", blocks: [], version: 1 }));

    const fetchW1 = deferred<Response>();
    let savedPatchBody: unknown = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wbV1), makeSummary(wbV2)], groups: [] }));
      if (url === "/api/pages/w1" && init?.method === "PATCH") {
        savedPatchBody = JSON.parse(String(init.body));
        return Promise.resolve(jsonResponse({ version: 3, page: { ...makeSummary(wbV1), title: "Recovered Board", icon: "🎨", version: 3 } }));
      }
      if (url === "/api/pages/w1") return fetchW1.promise;
      if (url === "/api/pages/w2") return Promise.resolve(jsonResponse({ page: wbV2 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const parserLoader = vi.fn(async () => realCanvasDraftParser);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(parserLoader).not.toHaveBeenCalled();

    // GET /api/pages/w1 が完了する前に、並行してパーサーの読み込みが始まっている。
    const selectW1 = hook.current.select("w1", "push");
    expect(parserLoader).toHaveBeenCalledTimes(1);

    fetchW1.resolve(jsonResponse({ page: wbV1 }));
    await expect(selectW1).resolves.toBe(true);
    await flushMicrotasks();

    expect(hook.current.activeId).toBe("w1");
    expect(hook.current.active?.readCurrent().status).toBe("pending");
    expect(hook.current.active?.readCurrent().content.title).toBe("Recovered Board");
    expect(hook.current.active?.readCurrent().content.icon).toBe("🎨");
    expect(hook.current.active?.readCurrent().content.data).toEqual(draftData1);
    expect(storage.has("notefable:page-draft:v1:w1")).toBe(false);

    // 1 秒後の自動保存が完走すると localStorage の下書きが片付く。
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(savedPatchBody).toMatchObject({ title: "Recovered Board", icon: "🎨", data: draftData1, version: 2 });
    expect(hook.current.active?.readCurrent().status).toBe("saved");
    expect(storage.has(CANVAS_DRAFT_PREFIX + "w1")).toBe(false);

    // 版が古い下書き（w2: draft v2 vs server v3）は conflict として復元され、パーサーも再読込せずキャッシュを再利用する。
    await expect(hook.current.select("w2", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(parserLoader).toHaveBeenCalledTimes(1);
    expect(hook.current.activeId).toBe("w2");
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(hook.current.active?.readCurrent().content.title).toBe("Stale Draft");
    expect(hook.current.active?.readCurrent().content.data).toEqual(draftData2);
    expect(hook.current.active?.readCurrent().latest).toEqual(wbV2);
  });

  it.each([
    [new Error("Failed to fetch dynamically imported module"), "Failed to open page."],
    [Object.assign(new Error("Failed to load chunk /_next/static/chunks/parser.js"), { name: "ChunkLoadError" }), "Check your connection, then reload the page."],
  ])("(b) keeps a draft on a cold open when the parser rejects with %s and recovers on retry", async (failure, message) => {
    const { storage } = createFakeBrowser();
    const wb = makeWhiteboard("w1", "Server Board", 1);
    const rawDraft = JSON.stringify({
      title: "Unsaved Crash Draft",
      icon: null,
      data: { elements: [{ id: "e1", type: "rectangle" }] },
      version: 1,
      blocks: [],
      cover: null,
      coverPosition: null,
    });
    storage.set(CANVAS_DRAFT_PREFIX + "w1", rawDraft);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wb)], groups: [] }));
      if (url === "/api/pages/w1") return Promise.resolve(jsonResponse({ page: wb }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const parserLoader = vi.fn<() => Promise<typeof realCanvasDraftParser>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(realCanvasDraftParser);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // 1 回目: パーサー読み込み失敗 → localStorage は消さず、ページも開かず、既存のページ読み込みエラーを出す。
    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(parserLoader).toHaveBeenCalledTimes(1);
    expect(storage.get(CANVAS_DRAFT_PREFIX + "w1")).toBe(rawDraft);
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.active).toBeUndefined();
    expect(hook.current.error).toBe(message);
    expect(hook.current.openingId).toBeNull();

    // 2 回目（再試行）: 失敗した Promise を記憶していないので再読み込みし、残っていた下書きを復元する。
    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(parserLoader).toHaveBeenCalledTimes(2);
    expect(hook.current.error).toBe("");
    expect(hook.current.activeId).toBe("w1");
    expect(hook.current.active?.readCurrent().content.title).toBe("Unsaved Crash Draft");
    expect(hook.current.active?.readCurrent().status).toBe("pending");
  });

  it("(b2) preserves localStorage draft and errors cleanly when parser fails on a prefetched canvas page", async () => {
    const { storage } = createFakeBrowser();
    const wb = makeWhiteboard("w1", "Prefetched Board", 1);
    const rawDraft = JSON.stringify({
      title: "Prefetched Crash Draft",
      icon: null,
      data: { elements: [{ id: "e1", type: "rectangle" }] },
      version: 1,
      blocks: [],
      cover: null,
      coverPosition: null,
    });
    storage.set(CANVAS_DRAFT_PREFIX + "w1", rawDraft);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wb)], groups: [] }));
      if (url === "/api/pages/w1") return Promise.resolve(jsonResponse({ page: wb }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const parserLoader = vi.fn<() => Promise<typeof realCanvasDraftParser>>()
      .mockRejectedValueOnce(new Error("Chunk load failed"))
      .mockResolvedValueOnce(realCanvasDraftParser);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("w1", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("w1")).toBe(true);
    // 先読みだけではパーサーを読み込まない。
    expect(parserLoader).not.toHaveBeenCalled();

    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(storage.get(CANVAS_DRAFT_PREFIX + "w1")).toBe(rawDraft);
    expect(hook.current.activeId).toBeNull();
    // エラー自身の文（英語）は出さず、ページを開けなかったときの既存の文を出す。
    expect(hook.current.error).toBe("Failed to open page.");

    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(parserLoader).toHaveBeenCalledTimes(2);
    expect(hook.current.activeId).toBe("w1");
    expect(hook.current.active?.readCurrent().content.title).toBe("Prefetched Crash Draft");
  });

  it("(b3) asks to reload, not the raw chunk error, when the draft parser fails to download", async () => {
    const { storage } = createFakeBrowser();
    const wb = makeWhiteboard("w1", "Prefetched Board", 1);
    const rawDraft = JSON.stringify({
      title: "Prefetched Crash Draft",
      icon: null,
      data: { elements: [{ id: "e1", type: "rectangle" }] },
      version: 1,
      blocks: [],
      cover: null,
      coverPosition: null,
    });
    storage.set(CANVAS_DRAFT_PREFIX + "w1", rawDraft);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wb)], groups: [] }));
      if (url === "/api/pages/w1") return Promise.resolve(jsonResponse({ page: wb }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const parserLoader = vi.fn<() => Promise<typeof realCanvasDraftParser>>()
      .mockRejectedValueOnce(Object.assign(new Error("Failed to load chunk /_next/static/chunks/parser.js"), { name: "ChunkLoadError" }))
      .mockResolvedValueOnce(realCanvasDraftParser);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("w1", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("w1")).toBe(true);
    // 先読みだけではパーサーを読み込まない。
    expect(parserLoader).not.toHaveBeenCalled();

    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(storage.get(CANVAS_DRAFT_PREFIX + "w1")).toBe(rawDraft);
    expect(hook.current.activeId).toBeNull();
    // 同じページではダウンロードをやり直せないので、再読み込みを勧める（画面は「再試行」の代わりに「ページを再読み込み」を出す）。
    expect(hook.current.error).toBe("Check your connection, then reload the page.");

    await expect(hook.current.select("w1", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(parserLoader).toHaveBeenCalledTimes(2);
    expect(hook.current.activeId).toBe("w1");
    expect(hook.current.active?.readCurrent().content.title).toBe("Prefetched Crash Draft");
  });

  it("(c) does not install a stale page when the selection changes while the draft parser is loading", async () => {
    const { storage, history } = createFakeBrowser();
    const wb = makeWhiteboard("w1", "Slow Board", 1);
    const noteB = makePage("b", "Newer Note", 1);
    const rawDraft = JSON.stringify({
      title: "Draft for W1",
      icon: null,
      data: { elements: [{ id: "e1", type: "rectangle" }] },
      version: 1,
      blocks: [],
      cover: null,
      coverPosition: null,
    });
    storage.set(CANVAS_DRAFT_PREFIX + "w1", rawDraft);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(wb), makeSummary(noteB)], groups: [] }));
      if (url === "/api/pages/w1") return Promise.resolve(jsonResponse({ page: wb }));
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: noteB }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const pendingParser = deferred<typeof realCanvasDraftParser>();
    const parserLoader = vi.fn(() => pendingParser.promise);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // w1 を開き始める（fetch はすぐ返るがパーサー読み込みで待機）。
    const selectW1 = hook.current.select("w1", "push");
    await flushMicrotasks();
    expect(hook.current.openingId).toBe("w1");
    expect(hook.current.activeId).toBeNull();

    // パーサー読み込み中に別ページ b へ切り替える。
    await expect(hook.current.select("b", "push")).resolves.toBe(true);
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
    expect(history.pushState).toHaveBeenLastCalledWith(null, "", expect.objectContaining({ search: "?view=pages&page=b" }));

    // 遅れて w1 のパーサーが解決しても、古い選択 w1 は開かず b のまま保たれる。
    pendingParser.resolve(realCanvasDraftParser);
    await expect(selectW1).resolves.toBe(true);
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("b");
    expect(hook.current.active?.readCurrent().content.title).toBe("Newer Note");
    expect(storage.get(CANVAS_DRAFT_PREFIX + "w1")).toBe(rawDraft);
  });

  it("(d) never requests the dynamic canvas draft parser when no canvas draft exists in localStorage", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=w1");
    const wb = makeWhiteboard("w1", "Clean Board", 1);
    const slides: NotePage = { ...makePage("s1", "Clean Deck", 1), kind: "slides", data: { format: 1, theme: { id: "light", mode: "light" }, slides: [] } };
    const note = makePage("n1", "Clean Note", 1);

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages?include=w1") return Promise.resolve(jsonResponse({ pages: [makeSummary(wb), makeSummary(slides), makeSummary(note)], page: wb, groups: [] }));
      if (url === "/api/pages/w1") return Promise.resolve(jsonResponse({ page: wb }));
      if (url === "/api/pages/s1") return Promise.resolve(jsonResponse({ page: slides }));
      if (url === "/api/pages/n1") return Promise.resolve(jsonResponse({ page: note }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const parserLoader = vi.fn(async () => realCanvasDraftParser);
    setCanvasDraftParserLoaderForTests(parserLoader);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("w1");

    await hook.current.select("s1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("s1");

    await hook.current.select("n1", "push");
    await flushMicrotasks();
    expect(hook.current.activeId).toBe("n1");

    expect(parserLoader).not.toHaveBeenCalled();
  });
});

describe("page list write tracking (upsertSummary skips setPages only when every list write is committed)", () => {
  // React の useState の更新キューを写した最小の模型。set は更新を積むだけ（描画で計算）、setEager は積んだ時点で計算する
  // （React がファイバーに待ちが無いときに行う先行計算）。render はコミットまでの計算、commit は一覧の effect（committed への代入）。
  function model(initial: NotePageSummary[]) {
    let state = initial;
    const queue: Array<(current: NotePageSummary[]) => NotePageSummary[]> = [];
    const toUpdater = (action: NotePageSummary[] | ((current: NotePageSummary[]) => NotePageSummary[])) =>
      typeof action === "function" ? action : () => action;
    const writes = { current: { sent: 0, ran: 0, result: null, committed: null } as PageListWrites };
    return {
      writes,
      set: (action: NotePageSummary[] | ((current: NotePageSummary[]) => NotePageSummary[])) => { queue.push(toUpdater(action)); },
      setEager: (action: NotePageSummary[] | ((current: NotePageSummary[]) => NotePageSummary[])) => {
        const eager = toUpdater(action)(state);
        if (eager !== state) queue.push(() => eager);
      },
      render: () => { for (const update of queue.splice(0)) state = update(state); return state; },
      commit: (pages: NotePageSummary[]) => { writes.current.committed = pages; },
    };
  }
  const row = (title: string) => makeSummary(makePage("a", title, 1));

  it("is unsettled before the first commit, while a write is queued, and while a computed write is not committed yet", () => {
    const m = model([]);
    expect(settledPageList(m.writes.current)).toBeNull();
    const first = [row("A")];
    writePageList(m.set, m.writes, first);
    expect(settledPageList(m.writes.current)).toBeNull();
    const rendered = m.render();
    expect(settledPageList(m.writes.current)).toBeNull();
    m.commit(rendered);
    expect(settledPageList(m.writes.current)).toBe(first);
  });

  it("stays unsettled when the list effect of an older commit runs after a newer write was requested", () => {
    const m = model([]);
    writePageList(m.set, m.writes, [row("A")]);
    const committed = m.render();
    // コミットの後、一覧の effect より前に別の書き込みが頼まれた（fetch の続きなど）。
    writePageList(m.set, m.writes, (current) => current.map((entry) => ({ ...entry, title: "Server" })));
    m.commit(committed);
    expect(settledPageList(m.writes.current)).toBeNull();
    // 先行計算されて結果だけ先にできても、コミットされるまでは近道を使わない。
    writePageList(m.setEager, m.writes, (current) => current.map((entry) => ({ ...entry, title: "Eager" })));
    expect(settledPageList(m.writes.current)).toBeNull();
    const latest = m.render();
    expect(latest[0].title).toBe("Eager");
    m.commit(latest);
    expect(settledPageList(m.writes.current)).toBe(latest);
  });

  it("settles immediately when an eagerly computed write leaves the committed list unchanged", () => {
    const m = model([]);
    writePageList(m.set, m.writes, [row("A")]);
    const committed = m.render();
    m.commit(committed);
    writePageList(m.setEager, m.writes, (current) => current);
    expect(settledPageList(m.writes.current)).toBe(committed);
  });
});

describe("useNotePages render isolation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("causes 0 hook renders across 10 body edits and 0 hook renders on saving/saved queue transitions (1 setPages render when server bumps version/updatedAt)", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page1 = makePage("p1", "Body Test", 1);
    let patchDeferred: Deferred<Response> | null = null;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(page1)], groups: [], page: page1 }));
      }
      if (url === "/api/pages/p1" && init?.method === "PATCH") {
        patchDeferred = deferred<Response>();
        return patchDeferred.promise;
      }
      if (url === "/api/pages/p1") return Promise.resolve(jsonResponse({ page: page1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const active = hook.current.active!;
    expect(active).toBeDefined();

    const subscriberEvents: string[] = [];
    const unsubscribe = active.subscribe(() => {
      const snap = active.readCurrent();
      subscriberEvents.push(`${snap.status}:v${snap.version}`);
    });

    const rendersBeforeEdits = hook.renderCount;
    for (let i = 1; i <= 10; i += 1) {
      const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: `char-${i}`, styles: {} }], children: [] }] as unknown as NotePage["blocks"];
      active.edit({ ...active.readCurrent().content, blocks });
    }
    await flushMicrotasks();
    // 本文 10 回の編集で useNotePages 呼び出し元の再描画は 0 回。購読者には 10 回すべて届く。
    expect(hook.renderCount - rendersBeforeEdits).toBe(0);
    expect(subscriberEvents).toHaveLength(10);
    expect(active.readCurrent().status).toBe("pending");
    expect(active.readCurrent().dirty).toBe(true);

    // 1 秒後の自動保存開始（pending -> saving）：useNotePages の再描画は 0 回。
    const rendersBeforeSave = hook.renderCount;
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeSave).toBe(0);
    expect(active.readCurrent().status).toBe("saving");
    expect(subscriberEvents.at(-1)).toBe("saving:v1");

    // サーバー応答で version / updatedAt が進まない場合：saving -> saved サイクル全体の再描画は 0 回。
    patchDeferred!.resolve(jsonResponse({ version: 1, page: makeSummary(page1) }));
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeSave).toBe(0);
    expect(active.readCurrent().status).toBe("saved");
    expect(subscriberEvents.at(-1)).toBe("saved:v1");

    // 通常の保存（サーバーが version: 2 と新しい updatedAt を返す）：
    // saving 遷移は 0 回、saved 遷移は 0 回、pages 一覧を更新する upsertSummary(data.page) だけが 1 回再描画する。
    const blocksNext = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "saved-v2", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
    active.edit({ ...active.readCurrent().content, blocks: blocksNext });
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeSave).toBe(0);

    const flushPromise = active.flush();
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeSave).toBe(0);
    expect(active.readCurrent().status).toBe("saving");

    patchDeferred!.resolve(jsonResponse({
      version: 2,
      page: { ...makeSummary(page1), version: 2, updatedAt: "2026-12-10T00:01:00.000Z" },
    }));
    expect(await flushPromise).toBe(true);
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeSave).toBe(1);
    expect(hook.current.pages.find((p) => p.id === "p1")?.version).toBe(2);
    expect(active.readCurrent().status).toBe("saved");
    expect(active.readCurrent().version).toBe(2);

    unsubscribe();
  });

  it("causes 0 hook renders per title edit and publishes the live title instead (5 edits -> 0 page-list renders)", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page1 = makePage("p1", "Start", 1);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(page1)], groups: [], page: page1 }));
      }
      if (url === "/api/pages/p1") return Promise.resolve(jsonResponse({ page: page1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const active = hook.current.active!;
    const before = hook.renderCount;

    for (const title of ["A", "AB", "ABC", "ABCD", "ABCDE"]) {
      active.edit({ ...active.readCurrent().content, title });
      await flushMicrotasks();
    }
    // 一覧の行と違うのが題名だけなので一覧は書かず（一覧を持つ画面を描き直さない）、題名を出す部品が購読する題名だけを進める。
    expect(hook.renderCount - before).toBe(0);
    expect(readLivePageTitle("p1")).toBe("ABCDE");
    expect(active.readCurrent().content.title).toBe("ABCDE");
    // 別の理由で描き直したときに画面へ渡す一覧には、その時点の題名が重なっている（内部の一覧はまだ前の題名）。
    hook.rerender();
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("ABCDE");

    // 同じ描画サイクル内に外部更新（local: false）とローカル編集（コミット済みと同じ題名へ戻す）が連続しても、
    // pendingSummaryIds の追跡によりローカル編集の反映が取りこぼされない。
    window.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: makePage("p1", "Server Temp", 1) }));
    active.edit({ ...active.readCurrent().content, title: "ABCDE" });
    await flushMicrotasks();
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("ABCDE");
    // 一覧へ書いたので、先に出していた題名は要らない。
    expect(readLivePageTitle("p1")).toBeUndefined();
  });

  it("keeps a space typed at the end of the title when the autosave runs before the next word", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page1 = makePage("p1", "Untitled", 1);
    const sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") return Promise.resolve(jsonResponse({ pages: [makeSummary(page1)], groups: [], page: page1 }));
      if (url === "/api/pages/p1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}"));
        sent.push(body.title);
        // サーバーは前後の空白を除いて保存する。
        const saved = { ...makeSummary(page1), title: body.title.trim() || "Untitled", version: body.version + 1, updatedAt: "2026-12-10T00:05:00.000Z" };
        return Promise.resolve(jsonResponse({ version: saved.version, page: saved }));
      }
      if (url === "/api/pages/p1") return Promise.resolve(jsonResponse({ page: page1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const active = hook.current.active!;

    active.edit({ ...active.readCurrent().content, title: "Hello " });
    expect(await active.flush()).toBe(true);
    await flushMicrotasks();
    // The editor keeps the space; the list shows the saved (trimmed) title.
    expect(active.readCurrent().content.title).toBe("Hello ");
    expect(active.readCurrent().dirty).toBe(false);
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("Hello");
    expect(readLivePageTitle("p1")).toBeUndefined();

    active.edit({ ...active.readCurrent().content, title: `${active.readCurrent().content.title}world` });
    expect(await active.flush()).toBe(true);
    await flushMicrotasks();
    expect(sent).toEqual(["Hello ", "Hello world"]);
    expect(active.readCurrent().content.title).toBe("Hello world");
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("Hello world");
  });

  it("drops the typed-ahead title when a conflict copy discards the canvas page's unsaved edits", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=sl1");
    const deck = normalizeDeck({
      format: DECK_FORMAT,
      theme: { id: "simple", mode: "light" },
      slides: [{ ...createSlide("bullets", { title: "Deck" }), id: "s1" }],
    });
    const page: NotePage = { ...makePage("sl1", "Deck", 1), kind: "slides", data: deck as unknown as NotePage["data"] };
    // ホワイトボード・スライドの 409 は本体を含まない（一覧の 1 件だけ）。
    const serverRow = { ...makeSummary(page), title: "Renamed elsewhere", version: 2 };
    const copy: NotePage = { ...makePage("copy1", "Typed deck (copy)", 1), kind: "slides", data: deck as unknown as NotePage["data"] };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && init?.method === "POST") return Promise.resolve(jsonResponse({ page: copy }));
      if (url === "/api/pages" || url === "/api/pages?include=sl1") return Promise.resolve(jsonResponse({ pages: [makeSummary(page)], groups: [] }));
      if (url === "/api/pages/sl1" && init?.method === "PATCH") return Promise.resolve(jsonResponse({ error: "Conflict", page: serverRow }, 409));
      if (url === "/api/pages/sl1") return Promise.resolve(jsonResponse({ page }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const queue = hook.current.active as NoteSaveQueue;
    queue.edit({ ...queue.content, title: "Typed deck" });
    await flushMicrotasks();
    expect(readLivePageTitle("sl1")).toBe("Typed deck");
    expect(await queue.flush()).toBe(false);
    await flushMicrotasks();
    expect(queue.status).toBe("conflict");
    expect(readLivePageTitle("sl1")).toBe("Typed deck");

    await hook.current.create(true);
    await flushMicrotasks();
    // 元のページの編集は副本へ移して捨てた。保存されない題名を一覧に出し続けない。
    expect(readLivePageTitle("sl1")).toBeUndefined();
    expect(hook.current.pages.find((entry) => entry.id === "sl1")?.title).toBe("Renamed elsewhere");
    expect(getCachedWorkspacePages()?.find((entry) => entry.id === "sl1")?.title).toBe("Renamed elsewhere");
  });

  it("preserves live title across save errors and 409 conflicts, clears it on revert, save, loadLatest, and unmount", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page1 = makePage("p1", "Original", 1);
    let patchMode: "error" | "conflict" | "ok" = "error";
    const serverConflict = makePage("p1", "Server Version", 2);

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(page1)], groups: [], page: page1 }));
      }
      if (url === "/api/pages/p1" && init?.method === "PATCH") {
        if (patchMode === "error") return Promise.resolve(jsonResponse({ error: "Network error" }, 500));
        if (patchMode === "conflict") return Promise.resolve(jsonResponse({ error: "Conflict", page: serverConflict }, 409));
        const body = JSON.parse(String(init.body ?? "{}"));
        const saved = { ...makeSummary(page1), title: body.title, version: (body.version ?? 1) + 1, updatedAt: "2026-12-10T00:05:00.000Z" };
        return Promise.resolve(jsonResponse({ version: saved.version, page: saved }));
      }
      if (url === "/api/pages/p1") return Promise.resolve(jsonResponse({ page: patchMode === "conflict" ? serverConflict : page1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const active = hook.current.active!;
    const before = hook.renderCount;

    // 1. 題名を編集して元に戻すと、一覧を再描画せず live title とピッカー用キャッシュが元に戻る。
    active.edit({ ...active.readCurrent().content, title: "Temp Title" });
    await flushMicrotasks();
    expect(hook.renderCount - before).toBe(0);
    expect(readLivePageTitle("p1")).toBe("Temp Title");
    expect(getCachedWorkspacePages()?.find((p) => p.id === "p1")?.title).toBe("Temp Title");

    active.edit({ ...active.readCurrent().content, title: "Original" });
    await flushMicrotasks();
    expect(hook.renderCount - before).toBe(0);
    expect(readLivePageTitle("p1")).toBeUndefined();
    expect(getCachedWorkspacePages()?.find((p) => p.id === "p1")?.title).toBe("Original");

    // 2. 保存失敗でも未保存の題名は live title に残る。
    active.edit({ ...active.readCurrent().content, title: "Draft Title" });
    await flushMicrotasks();
    expect(await active.flush()).toBe(false);
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBe("Draft Title");

    // 3. 409 衝突でも loadLatest するまでは手元の題名が残り、loadLatest 後はサーバー版へ切り替わり live title が消える。
    patchMode = "conflict";
    expect(await active.flush()).toBe(false);
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBe("Draft Title");

    await hook.current.loadLatest();
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBeUndefined();
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("Server Version");

    // 4. 保存成功で一覧が追いつき、live title が消える。
    patchMode = "ok";
    active.edit({ ...active.readCurrent().content, title: "Saved Title" });
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBe("Saved Title");
    expect(await active.flush()).toBe(true);
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBeUndefined();
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("Saved Title");

    // 5. 未保存の題名を残したままアンマウントしても live title がリークしない。
    active.edit({ ...active.readCurrent().content, title: "Unsaved Before Unmount" });
    await flushMicrotasks();
    expect(readLivePageTitle("p1")).toBe("Unsaved Before Unmount");
    expect(getCachedWorkspacePages()?.find((p) => p.id === "p1")?.title).toBe("Unsaved Before Unmount");
    hookRuntime.reset();
    expect(readLivePageTitle("p1")).toBeUndefined();
    // ページを選ぶ小窓の写しにも、保存されていない題名を残さない。
    expect(getCachedWorkspacePages()?.find((p) => p.id === "p1")?.title).toBe("Saved Title");
  });

  it("causes 0 hook renders on save error, 1 setPages render on 409 conflict, sets/clears backupError, and notifies every queue subscriber on external page-updated conflict", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page1 = makePage("p1", "Error & Conflict", 1);
    let patchMode: "error" | "conflict" = "error";
    const serverLatest = makePage("p1", "Other Tab Title", 2);

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(page1)], groups: [], page: page1 }));
      }
      if (url === "/api/pages/p1" && init?.method === "PATCH") {
        if (patchMode === "error") {
          return Promise.resolve(jsonResponse({ error: "Temporary failure" }, 500));
        }
        return Promise.resolve(jsonResponse({ error: "Conflict", page: serverLatest }, 409));
      }
      if (url === "/api/pages/p1") return Promise.resolve(jsonResponse({ page: patchMode === "conflict" ? serverLatest : page1 }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const active = hook.current.active!;

    const seenA: string[] = [];
    const seenB: string[] = [];
    const unsubA = active.subscribe(() => { seenA.push(`${active.readCurrent().status}:${active.readCurrent().error}`); });
    const unsubB = active.subscribe(() => { seenB.push(`${active.readCurrent().status}:${active.readCurrent().latest?.version ?? ""}`); });

    const before = hook.renderCount;
    const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "draft", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
    active.edit({ ...active.readCurrent().content, blocks });
    await flushMicrotasks();

    // 1. 500 error -> 0 hook renders, both subscribers receive error state and message.
    expect(await active.flush()).toBe(false);
    await flushMicrotasks();
    expect(hook.renderCount - before).toBe(0);
    expect(active.readCurrent().status).toBe("error");
    expect(active.readCurrent().error).toBe("Temporary failure");
    expect(seenA.at(-1)).toBe("error:Temporary failure");
    expect(seenB.at(-1)).toBe("error:");

    // 2. 409 conflict (same meta, different version) -> both subscribers receive conflict + latest.
    // Note: 409 catch calls setPages(map(mergeSummaryMeta)) which updates pages reference once when caught.latest is present.
    const beforeConflict = hook.renderCount;
    patchMode = "conflict";
    expect(await active.flush()).toBe(false);
    await flushMicrotasks();
    expect(active.readCurrent().status).toBe("conflict");
    expect(active.readCurrent().latest).toEqual(serverLatest);
    expect(seenA.at(-1)).toBe("conflict:Conflict");
    expect(seenB.at(-1)).toBe("conflict:2");
    expect(hook.renderCount - beforeConflict).toBe(1);

    // 3. External notefable:page-updated while dirty -> 0 hook renders when list is not loaded or summary unchanged,
    // and subscribers receive conflict via queue.notify().
    const active2 = hook.current.active!;
    await hook.current.loadLatest();
    await flushMicrotasks();
    expect(active2.readCurrent().status).toBe("saved");

    const beforeExternal = hook.renderCount;
    const dirtyBlocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "dirty", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
    active2.edit({ ...active2.readCurrent().content, blocks: dirtyBlocks });
    await flushMicrotasks();
    expect(hook.renderCount - beforeExternal).toBe(0);

    // Same title/icon/version=3 triggers upsertSummary (1 setPages render for version 3), and queue.notify() notifies all subscribers without refresh.
    const externalV3 = makePage("p1", "Other Tab Title", 3);
    window.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: externalV3 }));
    await flushMicrotasks();
    expect(active2.readCurrent().status).toBe("conflict");
    expect(active2.readCurrent().latest).toEqual(externalV3);
    expect(seenB.at(-1)).toBe("conflict:3");

    // 4. Draft backup error sets backupError once when localStorage throws, and clears back to "" on the next successful backup.
    const originalSetItem = localStorage.setItem.bind(localStorage);
    let failStorage = true;
    localStorage.setItem = ((key: string, value: string) => {
      if (failStorage) throw new Error("QuotaExceededError");
      originalSetItem(key, value);
    }) as typeof localStorage.setItem;
    const beforeBackupErr = hook.renderCount;
    const moreBlocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "quota-hit", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
    active2.edit({ ...active2.readCurrent().content, blocks: moreBlocks });
    await flushMicrotasks();
    expect(hook.current.backupError).not.toBe("");
    expect(hook.renderCount - beforeBackupErr).toBe(1);
    // Repeated failure with same backupError causes 0 extra renders.
    active2.edit({ ...active2.readCurrent().content, blocks: dirtyBlocks });
    await flushMicrotasks();
    expect(hook.renderCount - beforeBackupErr).toBe(1);
    // Recovery clears backupError back to "" (1 render).
    failStorage = false;
    active2.edit({ ...active2.readCurrent().content, blocks: moreBlocks });
    await flushMicrotasks();
    expect(hook.current.backupError).toBe("");
    expect(hook.renderCount - beforeBackupErr).toBe(2);

    unsubA();
    unsubB();
  });
});

describe("useNotePages mutations detach shared workspace page list coalescing", () => {
  const settle = async (ticks = 6) => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  };

  afterEach(() => {
    resetWorkspacePageListForTests();
    hookRuntime.reset();
    vi.unstubAllGlobals();
  });

  function installListRouter(
    initialPages: NotePage[],
    mutationHandler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  ) {
    const preList = deferred<Response>();
    const postList = deferred<Response>();
    let listGets = 0;
    let initialListServed = false;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") {
        if (!initialListServed) {
          initialListServed = true;
          return Promise.resolve(jsonResponse({ pages: initialPages.map(makeSummary), groups: [] }));
        }
        listGets += 1;
        return listGets === 1 ? preList.promise : postList.promise;
      }
      return Promise.resolve(mutationHandler(url, init));
    });
    vi.stubGlobal("fetch", fetchMock);
    return { preList, postList, getListGets: () => listGets };
  }

  it("starts a fresh GET /api/pages after create, trash, move (group & parent), content save, favorite, settings, duplicate, reorder, import, icon, and rename", async () => {
    const base = makePage("p1", "Alpha", 1);
    const other = makePage("p2", "Beta", 1);
    const createdPage = makePage("p3", "Untitled", 1);
    const copyPage = makePage("p4", "Alpha (copy)", 1);
    const importedPage = makePage("p5", "Imported", 1);

    const cases: {
      name: string;
      run: (hook: ReturnType<typeof hookRuntime.mount<ReturnType<typeof useNotePages>>>) => Promise<unknown>;
      handler: (url: string, init?: RequestInit) => Response;
    }[] = [
      {
        name: "create (POST /api/pages)",
        run: (hook) => hook.current.create(),
        handler: (url, init) => {
          if (url === "/api/pages" && init?.method === "POST") return jsonResponse({ page: createdPage }, 201);
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "trash (DELETE /api/pages/:id)",
        run: (hook) => hook.current.remove("p1"),
        handler: (url, init) => {
          if (url === "/api/pages/p1" && init?.method === "DELETE") return jsonResponse({ ok: true, ids: ["p1"] });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "move to project (PUT /api/pages/:id/group)",
        run: (hook) => hook.current.moveNote("p1", "proj1"),
        handler: (url, init) => {
          if (url === "/api/pages/p1/group" && init?.method === "PUT") return jsonResponse({ ok: true, ids: ["p1"] });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "move to parent (PUT /api/pages/:id/parent)",
        run: (hook) => hook.current.moveToPage("p1", "p2"),
        handler: (url, init) => {
          if (url === "/api/pages/p1/parent" && init?.method === "PUT") return jsonResponse({ pages: [{ ...makeSummary(base), parentId: "p2" }] });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "content save (PATCH /api/pages/:id)",
        run: async (hook) => {
          await hook.current.select("p1", "none");
          await settle();
          hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Alpha edited" });
          await hook.current.active!.flush();
        },
        handler: (url, init) => {
          if (url === "/api/pages/p1" && (!init?.method || init.method === "GET")) return jsonResponse({ page: base });
          if (url === "/api/pages/p1" && init?.method === "PATCH") return jsonResponse({ version: 2, page: { ...makeSummary(base), title: "Alpha edited", version: 2 } });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "favorite (PUT /api/pages/:id/favorite)",
        run: (hook) => hook.current.setFavorite("p1", true),
        handler: (url, init) => {
          if (url === "/api/pages/p1/favorite" && init?.method === "PUT") return jsonResponse({ page: { ...makeSummary(base), favoritedAt: "2026-12-01T00:00:00.000Z" } });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "settings (PUT /api/pages/:id/settings)",
        run: (hook) => hook.current.updateSettings("p1", { fullWidth: true }),
        handler: (url, init) => {
          if (url === "/api/pages/p1/settings" && init?.method === "PUT") return jsonResponse({ page: { ...makeSummary(base), fullWidth: true } });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "duplicate (POST /api/pages/:id/duplicate)",
        run: (hook) => hook.current.duplicate("p1"),
        handler: (url, init) => {
          if (url === "/api/pages/p1/duplicate" && init?.method === "POST") return jsonResponse({ page: copyPage, pages: [makeSummary(copyPage)], items: [] });
          if (url === "/api/pages/p4") return jsonResponse({ page: copyPage });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "reorder (POST /api/pages/reorder)",
        run: (hook) => hook.current.reorder({ id: "p2", targetId: "p1", after: false }),
        handler: (url, init) => {
          if (url === "/api/pages/reorder" && init?.method === "POST") return jsonResponse({ items: [{ id: "p2", position: 0 }, { id: "p1", position: 1 }] });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "import markdown (POST /api/pages/import)",
        run: (hook) => hook.current.importMarkdown([new File(["# Imported\n\nBody"], "imported.md", { type: "text/markdown" })]),
        handler: (url, init) => {
          if (url === "/api/pages/import" && init?.method === "POST") return jsonResponse({ pages: [makeSummary(importedPage)] });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "icon (PUT /api/pages/:id/icon)",
        run: (hook) => hook.current.changeIcon("p1", "⭐"),
        handler: (url, init) => {
          if (url === "/api/pages/p1/icon" && init?.method === "PUT") return jsonResponse({ page: { ...base, icon: "⭐", version: 2 } });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
      {
        name: "rename (PUT /api/pages/:id/title)",
        run: (hook) => hook.current.renamePage("p1", "Renamed"),
        handler: (url, init) => {
          if (url === "/api/pages/p1/title" && init?.method === "PUT") return jsonResponse({ page: { ...base, title: "Renamed", version: 2 } });
          throw new Error(`unexpected ${init?.method} ${url}`);
        },
      },
    ];

    for (const tc of cases) {
      resetWorkspacePageListForTests();
      resetDialogCaches();
      resetWebIdentityForTests();
      resetPersistentCacheForTests();
      hookRuntime.reset();
      createFakeBrowser("https://app.notefable.com/app?view=pages");
      const router = installListRouter([base, other], tc.handler);
      const hook = hookRuntime.mount(() => useNotePages(true));
      await settle();

      // Pre-mutation read starts and stays in flight while the mutation runs.
      const preCall = fetchWorkspacePageList();
      expect(router.getListGets(), `${tc.name} pre-mutation fetch`).toBe(1);

      await tc.run(hook);

      // Post-mutation read must start a second GET /api/pages instead of joining the pre-mutation read.
      const postCall = fetchWorkspacePageList();
      expect(router.getListGets(), `${tc.name} post-mutation fetch`).toBe(2);

      const beforeRows = [makeSummary(base)];
      const afterRows = [makeSummary(base), makeSummary(createdPage)];
      router.preList.resolve(jsonResponse({ pages: beforeRows, groups: [] }));
      router.postList.resolve(jsonResponse({ pages: afterRows, groups: [] }));

      await expect(preCall, `${tc.name} pre-mutation caller receives its own list`).resolves.toEqual({ status: "ok", pages: beforeRows });
      await expect(postCall, `${tc.name} post-mutation caller receives fresh list`).resolves.toEqual({ status: "ok", pages: afterRows });
    }
  });

  it("still detaches in-flight coalescing when a mutation request rejects (network failure or HTTP error) while leaving GET reads coalesced", async () => {
    const base = makePage("p1", "Alpha", 1);

    for (const mode of ["network-reject", "http-500"] as const) {
      resetWorkspacePageListForTests();
      resetDialogCaches();
      resetWebIdentityForTests();
      resetPersistentCacheForTests();
      hookRuntime.reset();
      createFakeBrowser("https://app.notefable.com/app?view=pages");
      const router = installListRouter([base], (url, init) => {
        if (url === "/api/pages/p1" && (!init?.method || init.method === "GET")) return jsonResponse({ page: base });
        if (url === "/api/pages" && init?.method === "POST") {
          if (mode === "network-reject") return Promise.reject(new TypeError("Connection reset"));
          return jsonResponse({ error: "Server error" }, 500);
        }
        throw new Error(`unexpected ${init?.method} ${url}`);
      });
      const hook = hookRuntime.mount(() => useNotePages(true));
      await settle();

      const preCall = fetchWorkspacePageList();
      // A read-only GET through pageRequest must NOT detach coalescing.
      await hook.current.select("p1", "none");
      const coalesced = fetchWorkspacePageList();
      expect(router.getListGets(), `${mode} GET should not detach coalescing`).toBe(1);

      // A failing/rejected mutation MUST detach coalescing because the server may still have applied it.
      await hook.current.create();
      const postCall = fetchWorkspacePageList();
      expect(router.getListGets(), `${mode} rejected mutation must start a fresh fetch`).toBe(2);

      const beforeRows = [makeSummary(base)];
      const afterRows = [makeSummary(base), makeSummary(makePage("p-server", "Applied", 1))];
      router.preList.resolve(jsonResponse({ pages: beforeRows, groups: [] }));
      router.postList.resolve(jsonResponse({ pages: afterRows, groups: [] }));

      await expect(preCall).resolves.toEqual({ status: "ok", pages: beforeRows });
      await expect(coalesced).resolves.toEqual({ status: "ok", pages: beforeRows });
      await expect(postCall).resolves.toEqual({ status: "ok", pages: afterRows });
    }
  });

  it("flushes pending canvas editor edits on pagehide with keepalive and reconciles version on response", async () => {
    const { fakeWindow } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const wb = {
      ...makePage("wb1", "Board", 0),
      kind: "whiteboard" as const,
      data: { elements: [] },
    };
    const patches: Array<{ body: Record<string, unknown>; keepalive?: boolean }> = [];

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(wb)], groups: [] }));
      }
      if (url === "/api/pages/wb1" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ page: wb }));
      }
      if (url === "/api/pages/wb1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ body, keepalive: init.keepalive });
        return Promise.resolve(jsonResponse({ version: 1, page: makeSummary({ ...wb, version: 1 }) }));
      }
      return Promise.reject(new Error(`unexpected ${init?.method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("wb1", "push");
    await flushMicrotasks();

    // Simulate a whiteboard editor holding an unsubmitted stroke inside its 400ms debounce timer.
    let pushed = false;
    const off = registerCanvasFlusher(
      () => true,
      () => {
        if (!pushed) {
          pushed = true;
          const q = hook.current.active!;
          q.edit({ ...q.readCurrent().content, data: { elements: [{ id: "s1", type: "freedraw" }] } });
        }
        return false;
      },
      "wb1",
    );

    try {
      fakeWindow.dispatchEvent(new Event("pagehide"));
      await flushMicrotasks();
      expect(pushed).toBe(true);
      expect(patches).toHaveLength(1);
      expect(patches[0].keepalive).toBe(true);
      expect(patches[0].body.version).toBe(0);
      expect((patches[0].body.data as { elements: unknown[] }).elements).toHaveLength(1);
      expect(hook.current.active?.readCurrent().version).toBe(1);
      expect(hook.current.active?.readCurrent().dirty).toBe(false);
    } finally {
      off();
    }
  });

  it("recovers still-dirty queues on bfcache pageshow(persisted=true)", async () => {
    const { fakeWindow } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n1", "Memo", 0);
    let patchCount = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      }
      if (url === "/api/pages/n1" && (!init?.method || init.method === "GET")) {
        return Promise.resolve(jsonResponse({ page: note }));
      }
      if (url === "/api/pages/n1" && init?.method === "PATCH") {
        patchCount += 1;
        // 1: pagehide の keepalive、2: その失敗を受けたキュー自身の再送。どちらも凍結・切断で届かなかった。
        if (patchCount <= 2) return Promise.reject(new TypeError("offline during pagehide"));
        return Promise.resolve(jsonResponse({ version: 1, page: makeSummary({ ...note, title: "Updated", version: 1 }) }));
      }
      return Promise.reject(new Error(`unexpected ${init?.method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n1", "push");
    await flushMicrotasks();

    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Updated" });
    fakeWindow.dispatchEvent(new Event("pagehide"));
    await flushMicrotasks();
    expect(patchCount).toBe(2);
    expect(hook.current.active?.readCurrent().dirty).toBe(true);
    expect(hook.current.active?.readCurrent().status).toBe("error");

    // Restored from bfcache -> pageshow(persisted=true) flushes the still-dirty queue.
    fakeWindow.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await flushMicrotasks();
    expect(patchCount).toBe(3);
    expect(hook.current.active?.readCurrent().version).toBe(1);
    expect(hook.current.active?.readCurrent().dirty).toBe(false);
  });
});

describe("online auto-retry after offline save failures", () => {
  afterEach(() => {
    vi.useRealTimers();
    hookRuntime.reset();
    resetWebIdentityForTests();
    resetPersistentCacheForTests();
    resetDialogCaches();
    resetWorkspacePageListForTests();
  });

  function makeBoard(id: string, title: string, version = 1): NotePage {
    return {
      ...makePage(id, title, version),
      kind: "whiteboard",
      blocks: [],
      data: { elements: [] },
    };
  }

  function makeSlides(id: string, title: string, version = 1): NotePage {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "default", mode: "light" }, slides: [createSlide("title")] });
    return {
      ...makePage(id, title, version),
      kind: "slides",
      blocks: [],
      data: deck,
    };
  }

  it("auto-retries failed offline saves for note, whiteboard, and slides when online returns", async () => {
    vi.useFakeTimers();
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n1", "Note 1", 1);
    const board = makeBoard("w1", "Board 1", 1);
    const slides = makeSlides("s1", "Deck 1", 1);
    const pagesById = new Map<string, NotePage>([[note.id, note], [board.id, board], [slides.id, slides]]);
    let offline = false;
    const patchCounts = new Map<string, number>();

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") {
        return jsonResponse({ pages: [...pagesById.values()].map(makeSummary), groups: [] });
      }
      const match = /^\/api\/pages\/([^/?]+)$/.exec(url);
      if (match && method === "GET") {
        const page = pagesById.get(match[1]);
        return page ? jsonResponse({ page }) : jsonResponse({ error: "Not found" }, 404);
      }
      if (match && method === "PATCH") {
        const id = match[1];
        patchCounts.set(id, (patchCounts.get(id) ?? 0) + 1);
        if (offline) throw new TypeError("Failed to fetch");
        const body = JSON.parse(String(init?.body ?? "{}"));
        const prev = pagesById.get(id)!;
        const next: NotePage = {
          ...prev,
          title: body.title ?? prev.title,
          icon: body.icon !== undefined ? body.icon : prev.icon,
          blocks: body.blocks ?? prev.blocks,
          data: body.data ?? prev.data,
          version: prev.version + 1,
        };
        pagesById.set(id, next);
        return jsonResponse({ version: next.version, page: makeSummary(next) });
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();

    // Open all 3 page kinds while online so each has a live queue, then go offline and edit each.
    await hook.current.select(note.id, "none");
    await flushMicrotasks();
    const noteQueue = hook.current.active!;

    await hook.current.select(board.id, "none");
    await flushMicrotasks();
    const boardQueue = hook.current.active!;

    await hook.current.select(slides.id, "none");
    await flushMicrotasks();
    const slidesQueue = hook.current.active!;

    offline = true;
    noteQueue.edit({ ...noteQueue.readCurrent().content, title: "Note Offline Edit" });
    boardQueue.edit({ ...boardQueue.readCurrent().content, title: "Board Offline Edit", data: { elements: [{ id: "r1", type: "rectangle" }] } });
    slidesQueue.edit({ ...slidesQueue.readCurrent().content, title: "Deck Offline Edit", data: normalizeDeck({ format: DECK_FORMAT, theme: { id: "default", mode: "dark" }, slides: [createSlide("title")] }) });

    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();

    expect(noteQueue.readCurrent().status).toBe("error");
    expect(boardQueue.readCurrent().status).toBe("error");
    expect(slidesQueue.readCurrent().status).toBe("error");
    expect(storage.has("notefable:page-draft:v1:n1")).toBe(true);
    expect(storage.has(CANVAS_DRAFT_PREFIX + "w1")).toBe(true);
    expect(storage.has(CANVAS_DRAFT_PREFIX + "s1")).toBe(true);
    expect(patchCounts.get("n1")).toBe(1);
    expect(patchCounts.get("w1")).toBe(1);
    expect(patchCounts.get("s1")).toBe(1);

    // Network reconnects -> all 3 auto-retry once and persist to server.
    offline = false;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();

    expect(noteQueue.readCurrent().status).toBe("saved");
    expect(boardQueue.readCurrent().status).toBe("saved");
    expect(slidesQueue.readCurrent().status).toBe("saved");
    expect(patchCounts.get("n1")).toBe(2);
    expect(patchCounts.get("w1")).toBe(2);
    expect(patchCounts.get("s1")).toBe(2);
    expect(pagesById.get("n1")?.title).toBe("Note Offline Edit");
    expect(pagesById.get("w1")?.title).toBe("Board Offline Edit");
    expect(pagesById.get("s1")?.title).toBe("Deck Offline Edit");
    expect(storage.has("notefable:page-draft:v1:n1")).toBe(false);
    expect(storage.has(CANVAS_DRAFT_PREFIX + "w1")).toBe(false);
    expect(storage.has(CANVAS_DRAFT_PREFIX + "s1")).toBe(false);
  });

  it("retries once when online arrives before an in-flight PATCH rejects with a network error", async () => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n-race", "Initial", 1);
    const firstPatch = deferred<Response>();
    let patchCalls = 0;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/n-race" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/n-race" && method === "PATCH") {
        patchCalls += 1;
        if (patchCalls === 1) return firstPatch.promise;
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Promise.resolve(jsonResponse({ version: 2, page: makeSummary({ ...note, title: body.title, version: 2 }) }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n-race", "none");
    await flushMicrotasks();

    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Race Edit" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(1);
    expect(queue.readCurrent().status).toBe("saving");

    // online fires while the first PATCH is still hanging -> no duplicate PATCH yet.
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(patchCalls).toBe(1);

    // First PATCH now fails with a network error -> queue automatically retries once and succeeds.
    firstPatch.reject(new TypeError("Failed to fetch"));
    await flushMicrotasks();
    expect(patchCalls).toBe(2);
    expect(queue.readCurrent().status).toBe("saved");
    expect(queue.readCurrent().version).toBe(2);
  });

  it.each([
    [409, { error: "Conflict", page: makePage("n-err", "Other tab", 2) }, "conflict"],
    [404, { error: "Page not found." }, "error"],
    [401, { error: "Unauthorized" }, "error"],
    [403, { error: "Forbidden" }, "error"],
    [423, { error: "Page is locked." }, "error"],
    [500, { error: "Internal error" }, "error"],
  ] as const)("does not auto-retry HTTP %i failures on online, while keeping manual retry for 500", async (status, payload, expectedStatus) => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n-err", "Original", 1);
    let patchCalls = 0;
    let fail = true;

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/n-err" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/n-err" && method === "PATCH") {
        patchCalls += 1;
        if (fail) return Promise.resolve(jsonResponse(payload, status));
        return Promise.resolve(jsonResponse({ version: 2, page: makeSummary({ ...note, title: "Edited", version: 2 }) }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n-err", "none");
    await flushMicrotasks();

    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Edited" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(1);
    expect(queue.readCurrent().status).toBe(expectedStatus);

    // Online event must NOT replay non-network HTTP errors.
    fail = false;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(patchCalls).toBe(1);

    // Manual retry still works for retryable non-conflict errors like 500.
    if (status === 500) {
      await expect(queue.flush()).resolves.toBe(true);
      expect(patchCalls).toBe(2);
      expect(queue.readCurrent().status).toBe("saved");
    }
  });

  it.each([
    ["cross-tab identity change", () => {
      const ev = new Event("storage") as Event & { key?: string };
      ev.key = IDENTITY_CHANGE_STORAGE_KEY;
      window.dispatchEvent(ev);
    }],
    ["same-tab persistent cache wipe", () => {
      wipePersistentCache();
    }],
    ["native cacheScope change", () => {
      let scope = "scope-a";
      (window as unknown as { NoteFableNative?: { postMessage: () => void; cacheScope: () => string } }).NoteFableNative = {
        postMessage: () => {},
        cacheScope: () => scope,
      };
      scope = "scope-b";
      window.dispatchEvent(new Event(NATIVE_CACHE_SCOPE_EVENT));
    }],
  ] as const)("does not auto-retry offline save after %s", async (_label, triggerIdentityChange) => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n-id", "Original", 1);
    let offline = false;
    let patchCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(note)], groups: [] });
      if (url === "/api/pages/n-id" && method === "GET") return jsonResponse({ page: note });
      if (url === "/api/pages/n-id" && method === "PATCH") {
        patchCalls += 1;
        if (offline) throw new TypeError("Failed to fetch");
        return jsonResponse({ version: 2, page: makeSummary({ ...note, title: "Edited", version: 2 }) });
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n-id", "none");
    await flushMicrotasks();

    offline = true;
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Edited" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(1);
    expect(queue.readCurrent().status).toBe("error");

    triggerIdentityChange();
    offline = false;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();

    expect(patchCalls).toBe(1);
    expect(queue.readCurrent().status).toBe("error");
  });

  it("retries on online when a 200 save response body was cut off, but not when it was malformed", async () => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n-body", "Original", 1);
    let bodyFailure: "cut" | "malformed" | null = "cut";
    let patchCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(note)], groups: [] });
      if (url === "/api/pages/n-body" && method === "GET") return jsonResponse({ page: note });
      if (url === "/api/pages/n-body" && method === "PATCH") {
        patchCalls += 1;
        const failure = bodyFailure;
        if (failure === "cut") return { ok: true, status: 200, json: async () => { throw new TypeError("network error"); } };
        if (failure === "malformed") return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } };
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({ version: 2, page: makeSummary({ ...note, title: body.title, version: 2 }) });
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n-body", "none");
    await flushMicrotasks();

    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Cut" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(1);
    expect(queue.readCurrent().status).toBe("error");

    bodyFailure = null;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(patchCalls).toBe(2);
    expect(queue.readCurrent().status).toBe("saved");

    bodyFailure = "malformed";
    queue.edit({ ...queue.readCurrent().content, title: "Malformed" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(3);
    expect(queue.readCurrent().status).toBe("error");

    bodyFailure = null;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(patchCalls).toBe(3);
  });

  it("resends the whiteboard body after a lost title-only save so the server can recognise the replay", async () => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const board = makeBoard("w-lost", "Board", 1);
    const bodies: Record<string, unknown>[] = [];
    let cut = true;

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(board)], groups: [] });
      if (url === "/api/pages/w-lost" && method === "GET") return jsonResponse({ page: board });
      if (url === "/api/pages/w-lost" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        bodies.push(body);
        if (cut) { cut = false; return { ok: true, status: 200, json: async () => { throw new TypeError("network error"); } }; }
        return jsonResponse({ version: 2, page: makeSummary({ ...board, title: body.title, version: 2 }) });
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("w-lost", "none");
    await flushMicrotasks();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Renamed" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(queue.readCurrent().status).toBe("error");
    expect(bodies[0]).not.toHaveProperty("data");

    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ title: "Renamed", version: 1, data: board.data });
    expect(queue.readCurrent().status).toBe("saved");

    // Back to title-only bodies once a save went through.
    queue.edit({ ...queue.readCurrent().content, title: "Renamed again" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(bodies[2]).not.toHaveProperty("data");
  });

  // 切断の瞬間に送った保存はサーバーに届いたが応答が失われ、その後さらに入力した。次の保存の 409 の相手はこのタブ自身の保存。
  for (const kind of ["note", "whiteboard"] as const) {
    it(`saves the next ${kind} edit on top of its own lost save instead of reporting a conflict, but keeps another tab's change as a conflict`, async () => {
      vi.useFakeTimers();
      const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
      const initial = kind === "note" ? makePage("lost", "Start", 1) : makeBoard("lost", "Start", 1);
      let server: NotePage = initial;
      const patches: Record<string, unknown>[] = [];
      let gets = 0;
      let dropReply = true;
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(server)], groups: [] });
        if (url === "/api/pages/lost" && method === "GET") { gets += 1; return jsonResponse({ page: server }); }
        if (url === "/api/pages/lost" && method === "PATCH") {
          const body = JSON.parse(String(init?.body ?? "{}"));
          patches.push(body);
          if (body.version !== server.version) return jsonResponse({ error: "changed", page: kind === "note" ? server : makeSummary(server) }, 409);
          server = { ...server, title: body.title, ...(body.blocks ? { blocks: body.blocks } : {}), ...(body.data ? { data: body.data } : {}), version: server.version + 1 };
          if (dropReply) { dropReply = false; throw new TypeError("Failed to fetch"); }
          return jsonResponse({ version: server.version, page: makeSummary(server) });
        }
        throw new Error(`unexpected ${method} ${url}`);
      }));

      const hook = hookRuntime.mount(() => useNotePages(true));
      await flushMicrotasks();
      await hook.current.select("lost", "none");
      await flushMicrotasks();
      const queue = hook.current.active!;
      const getsAfterOpen = gets;
      queue.edit({ ...queue.readCurrent().content, title: "Typed before the cut" });
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      expect(queue.readCurrent().status).toBe("error");
      expect(server.version).toBe(2);

      queue.edit({ ...queue.readCurrent().content, title: "Typed after the cut" });
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      expect(queue.readCurrent().status).toBe("saved");
      expect(queue.readCurrent().latest).toBeUndefined();
      expect(patches.map((body) => [body.title, body.version])).toEqual([
        ["Typed before the cut", 1], ["Typed after the cut", 1], ["Typed after the cut", 2],
      ]);
      // Only a whiteboard/slide 409 lacks the body, so only it reads the page again.
      expect(gets - getsAfterOpen).toBe(kind === "note" ? 0 : 1);
      expect(server).toMatchObject({ title: "Typed after the cut", version: 3 });
      expect(storage.has((kind === "note" ? "notefable:page-draft:v1:" : CANVAS_DRAFT_PREFIX) + "lost")).toBe(false);

      // Another tab really changes it while this tab's next save is cut: no overwrite, conflict kept with the draft.
      dropReply = true;
      queue.edit({ ...queue.readCurrent().content, title: "Mine" });
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      server = { ...server, title: "Other tab", version: server.version + 1 };
      queue.edit({ ...queue.readCurrent().content, title: "Mine, more" });
      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks();
      expect(queue.readCurrent().status).toBe("conflict");
      expect(server).toMatchObject({ title: "Other tab", version: 5 });
      expect(queue.readCurrent().content.title).toBe("Mine, more");
      expect(storage.has((kind === "note" ? "notefable:page-draft:v1:" : CANVAS_DRAFT_PREFIX) + "lost")).toBe(true);
      const sent = patches.length;
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(20_000);
      await flushMicrotasks();
      expect(patches.length).toBe(sent);
    });
  }

  it("does not auto-retry on online after the page is trashed", async () => {
    vi.useFakeTimers();
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n-trash", "Original", 1);
    let offline = false;
    let patchCalls = 0;

    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(note)], groups: [] });
      if (url === "/api/pages/n-trash" && method === "GET") return jsonResponse({ page: note });
      if (url === "/api/pages/n-trash" && method === "PATCH") {
        patchCalls += 1;
        if (offline) throw new TypeError("Failed to fetch");
        return jsonResponse({ version: 2, page: makeSummary({ ...note, title: "Edited", version: 2 }) });
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("n-trash", "none");
    await flushMicrotasks();

    offline = true;
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Edited" });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patchCalls).toBe(1);

    window.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["n-trash"] } }));
    await flushMicrotasks();

    offline = false;
    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(patchCalls).toBe(1);
  });
});

// 閉じる・再読み込みの直前に送った保存は届いたが、そのタブが応答を受け取る前に消え、古い版の下書きだけが残った状態から開き直す。
describe("useNotePages recovered drafts the server already holds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    resetWorkspacePageListForTests();
    resetPageListSyncForTests();
    setCanvasDraftParserLoaderForTests(async () => realCanvasDraftParser);
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    setCanvasDraftParserLoaderForTests();
    resetWorkspacePageListForTests();
    resetPageListSyncForTests();
    resetDialogCaches();
    resetWebIdentityForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const NOTE_KEY = "notefable:page-draft:v1:a";
  const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: value, styles });
  const savedNote = (version: number): NotePage => ({
    ...makePage("a", "Alpha", version),
    icon: "📘",
    cover: "gradient-ocean",
    coverPosition: 40,
    blocks: [
      { id: "p1", type: "paragraph", props: { textColor: "default" }, content: [text("Bold ", { bold: true }), text("left1")], children: [] },
      { id: "l1", type: "bulletListItem", props: {}, content: [text("Parent")], children: [{ id: "l2", type: "bulletListItem", props: {}, content: [text("Child")], children: [] }] },
    ] as unknown as NotePage["blocks"],
  });
  // 下書きはエディターの JSON のまま（キーの順序が JSONB の読み戻しと違う）。
  const draftJson = (page: NotePage, version: number, mutate?: (blocks: NotePage["blocks"]) => void) => {
    const blocks = structuredClone(page.blocks).map((block) => Object.fromEntries(Object.entries(block).reverse())) as NotePage["blocks"];
    mutate?.(blocks);
    return JSON.stringify({ blocks, coverPosition: page.coverPosition, cover: page.cover, icon: page.icon, title: page.title, version });
  };

  function stubNoteServer(page: NotePage, onGet?: () => void) {
    const patches: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(page)], groups: [] }));
      if (url === "/api/pages/a" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        const version = (body.version as number) + 1;
        return Promise.resolve(jsonResponse({ version, page: { ...makeSummary(page), title: body.title, version } }));
      }
      if (url === "/api/pages/a") { onGet?.(); return Promise.resolve(jsonResponse({ page })); }
      if (url === "/api/pages/a/backlinks") return Promise.resolve(jsonResponse({ pages: [] }));
      return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${url}`));
    }));
    return patches;
  }

  it("repairs unsupported formatting in a local draft while preserving content and version checks", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(2);
    const heading = { id: "h", type: "heading", props: { level: 5, textColor: "rgb(44, 55, 66)" },
      content: [{ type: "link", href: "/c/1", content: [text("草稿", { bold: true, backgroundColor: "#ddd" })] }],
      children: [{ id: "n", type: "numberedListItem", props: { start: 0 }, content: [text("nested")], children: [] }] };
    const cell = { type: "tableCell", props: { backgroundColor: "rgba(0,0,0,0)", textAlignment: "start" }, content: [text("table", { textColor: "#000" })] };
    const table = { id: "t", type: "table", props: {}, content: { type: "tableContent", rows: [{ cells: [cell] }] }, children: [] };
    storage.set(NOTE_KEY, JSON.stringify({ version: 2, title: "Recovered", blocks: [heading, table] }));
    const patches = stubNoteServer(server);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1100);
    expect(patches).toHaveLength(1);
    expect(validateNoteUpdate(patches[0])).toMatchObject({
      version: 2, title: "Recovered", icon: server.icon,
      blocks: [
        { id: "h", props: { level: 3, textColor: "default" }, content: [text("草稿", { bold: true })], children: [{ id: "n", props: { start: 1 } }] },
        { id: "t", content: { rows: [{ cells: [{ props: { backgroundColor: "default", textAlignment: "left" }, content: [text("table")] }] }] } },
      ],
    });
    expect(storage.has(NOTE_KEY)).toBe(false);
  });

  it("keeps both versions when repairing an older draft, without uploading over a newer edit", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(3);
    const raw = draftJson(server, 2, (blocks) => {
      blocks[0].props = { textColor: "#333" } as typeof blocks[0]["props"];
    });
    storage.set(NOTE_KEY, raw);
    const patches = stubNoteServer(server);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await vi.advanceTimersByTimeAsync(1500);
    expect(hook.current.active?.readCurrent()).toMatchObject({ status: "conflict", latest: server, dirty: true });
    expect(patches).toEqual([]);
    expect(storage.get(NOTE_KEY)).toBe(raw);
    const active = hook.current.active!;
    active.edit({ ...active.readCurrent().content, title: "Edited in conflict" });
    const persisted = JSON.parse(storage.get(NOTE_KEY)!);
    expect(persisted.version).toBe(2);
    expect(active.readCurrent().version).toBe(3);
    const reopened = new NoteSaveQueue(server, vi.fn(), () => {}, persisted);
    expect(reopened.status).toBe("conflict");
    expect(await reopened.flush()).toBe(false);
    reopened.loadLatest(server);
    expect(reopened.draft.version).toBe(3);
  });

  it("opens on the saved version without a conflict, drops the leftover draft and autosaves new input on top", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(2);
    storage.set(NOTE_KEY, draftJson(server, 1));
    const patches = stubNoteServer(server);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await expect(hook.current.select("a", "push")).resolves.toBe(true);
    await flushMicrotasks();

    const opened = hook.current.active!.readCurrent();
    expect(opened.status).toBe("saved");
    expect(opened.dirty).toBe(false);
    expect(opened.error).toBe("");
    expect(opened.version).toBe(2);
    expect(opened.content.blocks).toEqual(server.blocks);
    expect(storage.has(NOTE_KEY)).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(patches).toEqual([]);

    hook.current.active!.edit({ ...opened.content, title: "Alpha after2" });
    expect(JSON.parse(storage.get(NOTE_KEY)!).version).toBe(2);
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ title: "Alpha after2", version: 2 });
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 3, dirty: false });
    expect(storage.has(NOTE_KEY)).toBe(false);
  });

  it("keeps a recovered note draft that differs only in formatting as a conflict and leaves it stored", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(2);
    const stale = draftJson(server, 1, (blocks) => { (blocks[0].content as unknown as { styles: object }[])[1].styles = { underline: true }; });
    storage.set(NOTE_KEY, stale);
    const patches = stubNoteServer(server);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);

    const opened = hook.current.active!.readCurrent();
    expect(opened.status).toBe("conflict");
    expect(opened.latest).toEqual(server);
    expect((opened.content.blocks[0].content as unknown as { styles: object }[])[1].styles).toEqual({ underline: true });
    expect(storage.get(NOTE_KEY)).toBe(stale);
    expect(patches).toEqual([]);
  });

  it("does not remove a different draft another tab wrote while this tab was opening the page", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(2);
    storage.set(NOTE_KEY, draftJson(server, 1));
    const newer = draftJson(server, 2, (blocks) => { (blocks[0].content as unknown as { text: string }[])[1].text = "left1 other tab"; });
    const local = globalThis.localStorage;
    let reads = -1;
    // ページの取得が返った後の読み取り（取得した本文が下書きより古くないかの確認、続いて復元）は同じ中身を返し、
    // 復元の直後に別のタブが新しい下書きを書いたことにする。
    vi.stubGlobal("localStorage", {
      ...local,
      getItem: (key: string) => {
        const value = local.getItem(key);
        if (reads >= 0 && key === NOTE_KEY && ++reads === 2) storage.set(NOTE_KEY, newer);
        return value;
      },
    });
    stubNoteServer(server, () => { reads = 0; });
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 2, dirty: false });
    expect(storage.get(NOTE_KEY)).toBe(newer);
  });

  it("does the same for a whiteboard draft whose body and title the server already holds", async () => {
    const { storage } = createFakeBrowser();
    const board: NotePage = { ...makePage("w", "Board", 3), kind: "whiteboard", icon: "🧪", data: { elements: [{ id: "e1", type: "rectangle", x: 10, y: 20, boundElements: null }] } };
    const draftKey = CANVAS_DRAFT_PREFIX + "w";
    // 題名の末尾の空白はサーバーが保存時に除く。本体のキーの順序も読み戻しと違う。
    storage.set(draftKey, JSON.stringify({ version: 2, data: { elements: [{ boundElements: null, y: 20, x: 10, type: "rectangle", id: "e1" }] }, icon: "🧪", title: "Board " }));
    const differs = { version: 2, title: "Board", icon: "🧪", data: { elements: [{ id: "e1", type: "rectangle", x: 10, y: 21, boundElements: null }] } };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(board), makeSummary({ ...board, id: "w2" })], groups: [] }));
      if (url === "/api/pages/w") return Promise.resolve(jsonResponse({ page: board }));
      if (url === "/api/pages/w2") return Promise.resolve(jsonResponse({ page: { ...board, id: "w2" } }));
      return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${url}`));
    }));
    storage.set(CANVAS_DRAFT_PREFIX + "w2", JSON.stringify(differs));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("w", "push");
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 3, dirty: false, error: "" });
    expect(hook.current.active!.readCurrent().content.data).toEqual(board.data);
    expect(storage.has(draftKey)).toBe(false);

    // 本体が 1 か所でも違えば、これまで通り衝突として残す。
    await hook.current.select("w2", "push");
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent().status).toBe("conflict");
    expect(storage.has(CANVAS_DRAFT_PREFIX + "w2")).toBe(true);
  });

  // 版を照合するサーバー。PATCH は送られた版が今の版と同じときだけ通し、違えば 409 と最新のページを返す。
  function stubVersionedServer(initial: NotePage, { offline }: { offline?: () => boolean } = {}) {
    const state = { page: initial, patches: [] as Record<string, unknown>[] };
    const url = `/api/pages/${initial.id}`;
    vi.stubGlobal("fetch", vi.fn((requested: string, init?: RequestInit) => {
      if (requested === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(state.page)], groups: [] }));
      if (requested === `${url}/backlinks`) return Promise.resolve(jsonResponse({ pages: [] }));
      if (requested !== url) return Promise.reject(new Error(`unexpected ${init?.method ?? "GET"} ${requested}`));
      if (offline?.()) return Promise.reject(new TypeError("Failed to fetch"));
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        state.patches.push(body);
        if (body.version !== state.page.version) return Promise.resolve(jsonResponse({ error: "conflict", page: state.page }, 409));
        const fields = { ...body };
        delete fields.version;
        state.page = { ...state.page, ...fields, version: state.page.version + 1 };
        return Promise.resolve(jsonResponse({ version: state.page.version, page: makeSummary(state.page) }));
      }
      return Promise.resolve(jsonResponse({ page: state.page }));
    }));
    return state;
  }

  const withText = (page: NotePage, value: string, version: number): NotePage => {
    const blocks = structuredClone(page.blocks);
    (blocks[0].content as unknown as { text: string }[])[1].text = value;
    return { ...page, blocks, version };
  };

  // 別のタブが P を v6（Y）として保存してから、取り消しで v5 と同じ X に戻した（未保存の下書き {version: 6, X} だけが残り、
  // そのタブは閉じた）。このタブは一覧の再照合より前に、その保存より前の v5（X）を先読みしていた。先読みの X は下書きと同じ中身でも、
  // 下書きが元にした版より古いので「保存済み」の証拠にならない。サーバーから読み直し、v6 の上に X を保存し直す（取り消しを失わない）。
  it.each([
    ["a prefetch still fresh enough to skip the background check", 100],
    ["a prefetch old enough to be checked in the background", 6000],
  ])("restores an undo draft on top of the newer version instead of trusting %s", async (_label, wait) => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("a")).toBe(true);

    server.page = withText(x, "Y from the other tab", 6);
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    await vi.advanceTimersByTimeAsync(wait);
    await expect(hook.current.select("a", "push")).resolves.toBe(true);
    await flushMicrotasks();

    const opened = hook.current.active!.readCurrent();
    expect(opened.content.blocks).toEqual(x.blocks);
    expect(opened).toMatchObject({ status: "pending", version: 6, dirty: true, error: "" });
    expect(storage.get(NOTE_KEY)).toBe(draft);
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.patches).toHaveLength(1);
    expect(server.patches[0]).toMatchObject({ version: 6, blocks: x.blocks });
    expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 7, dirty: false });
    expect(hook.current.active!.readCurrent().content.blocks).toEqual(x.blocks);
    expect(storage.has(NOTE_KEY)).toBe(false);
    // 後から届く裏の照合が、保存し直した X を v6 の Y で置き換えない。
    await vi.advanceTimersByTimeAsync(6000);
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent().content.blocks).toEqual(x.blocks);
  });

  it.each([false, true])("rechecks an in-flight prefetch before recovering a newer undo (response lost %s)", async lost => {
    const { storage } = createFakeBrowser();
    resetPersistentCacheForTests({ backend: memoryCacheBackend() });
    onTestFinished(() => resetPersistentCacheForTests());
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const serve = vi.mocked(fetch).getMockImplementation()!;
    const early = deferred<Response>();
    let gets = 0;
    vi.mocked(fetch).mockImplementation((url, init) => {
      if (url === "/api/pages/a" && (init?.method ?? "GET") === "GET" && ++gets === 1) return early.promise;
      return serve(url, init);
    });
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    server.page = withText(x, "Y from the other tab", 6);
    const draft = lost
      ? JSON.stringify({ ...JSON.parse(draftJson(x, 5)), recoveryId: "in-flight" })
      : draftJson(x, 6);
    if (lost) {
      expect(currentIdentityScope()).toBeTruthy();
      recordUnconfirmedSave(currentIdentityScope(), "a", 5, server.page, "in-flight");
      expect(storage.has(UNCONFIRMED_SAVE_PREFIX + "a:in-flight")).toBe(true);
    }
    storage.set(NOTE_KEY, draft);
    const opening = hook.current.select("a", "push");
    await flushMicrotasks();
    early.resolve(jsonResponse({ page: x }));
    await opening;
    await flushMicrotasks();
    expect(gets).toBe(2);
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    expect(JSON.parse(storage.get(NOTE_KEY)!)).toMatchObject({ version: 6, blocks: x.blocks });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
  });

  it("keeps the undo draft as a conflict when the server still has only an older version than the draft", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "conflict", dirty: true });
    expect(storage.get(NOTE_KEY)).toBe(draft);
    expect(server.patches).toEqual([]);
  });

  // 同じ場面で、このタブは先読みではなく、別のタブが保存する前に P を開いていた（保存済みのキューが残っている）。開き直したときの
  // 裏の照合が v6 の Y を読み込み、保存済みになったキューが別のタブの下書きを消していた。
  it("restores the undo draft instead of letting a page opened earlier in this tab load the newer version over it", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const serve = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => url === "/api/pages/b" ? Promise.resolve(jsonResponse({ page: makePage("b", "Beta", 1) })) : serve(url, init));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const earlier = hook.current.active!;
    await hook.current.select("b", "push");
    await flushMicrotasks();

    server.page = withText(x, "Y from the other tab", 6);
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    await vi.advanceTimersByTimeAsync(6000);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active).not.toBe(earlier);
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    expect(hook.current.active!.readCurrent().content.blocks).toEqual(x.blocks);
    expect(storage.get(NOTE_KEY)).toBe(draft);
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 7, dirty: false });
    expect(storage.has(NOTE_KEY)).toBe(false);
  });

  it("keeps using a page opened earlier when the stored draft is not newer, or when this tab has unsaved edits", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const serve = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => url === "/api/pages/b" ? Promise.resolve(jsonResponse({ page: makePage("b", "Beta", 1) })) : serve(url, init));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const earlier = hook.current.active!;
    await hook.current.select("b", "push");
    await flushMicrotasks();
    // 同じ版を元にした下書き（このタブが書いたもの・保存待ち）では、開いているキューを捨てない。
    storage.set(NOTE_KEY, draftJson(x, 5));
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active).toBe(earlier);

    // このタブに未保存の編集があれば、新しい版の下書きがあってもキューを捨てない（いつもの衝突の扱い）。
    earlier.edit({ ...earlier.readCurrent().content, title: "Alpha mine" });
    await hook.current.select("b", "push");
    await flushMicrotasks();
    server.page = withText(x, "Y from the other tab", 6);
    storage.set(NOTE_KEY, draftJson(x, 6));
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active).toBe(earlier);
  });

  it("keeps the undo draft stored and does not open the stale prefetch when the fresh read fails offline", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    let offline = false;
    const server = stubVersionedServer(x, { offline: () => offline });
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    server.page = withText(x, "Y from the other tab", 6);
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    offline = true;
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active).toBeUndefined();
    expect(hook.current.error).not.toBe("");
    expect(storage.get(NOTE_KEY)).toBe(draft);
    expect(server.patches).toEqual([]);

    // 通信が戻って開き直すと、v6 の上に下書きを戻して保存する。
    offline = false;
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
  });

  it("still drops a draft the stale prefetch already holds at the draft's own or a newer version", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    storage.set(NOTE_KEY, draftJson(x, 4));
    const gets = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => url === "/api/pages/a" && (init?.method ?? "GET") === "GET").length;
    const before = gets();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(gets()).toBe(before);
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 5, dirty: false, error: "" });
    expect(storage.has(NOTE_KEY)).toBe(false);
    expect(server.patches).toEqual([]);
  });

  it.each(["old-saved", "new-saved", "unreadable"])("checks the other tab's newer draft before using a prefetch (primary %s)", async (first) => {
    const { storage } = createFakeBrowser();
    const oldPage = savedNote(5);
    const server = stubVersionedServer(oldPage);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("a")).toBe(true);

    server.page = withText(oldPage, "Saved by the second tab", 6);
    const alternate = NOTE_KEY + ":tab:other";
    storage.set(NOTE_KEY, first === "unreadable" ? "{" : draftJson(first === "old-saved" ? oldPage : server.page, 5));
    storage.set(alternate, draftJson(oldPage, 6));
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent()).toMatchObject({ version: 6, status: "pending", dirty: true, content: { blocks: oldPage.blocks } });
    expect(storage.has(alternate)).toBe(true);
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.patches).toHaveLength(1);
    expect(server.patches[0]).toMatchObject({ version: 6, blocks: oldPage.blocks });
    expect(storage.has(alternate)).toBe(false);
    expect(storage.has(NOTE_KEY)).toBe(first === "unreadable");
  });

  it.each([false, true])("preserves an undo to the cached content after a lost acknowledgement (second slot %s)", async second => {
    const { storage } = createFakeBrowser();
    resetPersistentCacheForTests({ backend: memoryCacheBackend() });
    try {
      const x = savedNote(5);
      const server = stubVersionedServer(x);
      const hook = hookRuntime.mount(() => useNotePages(true));
      await flushMicrotasks();
      hook.current.prefetch("a", true);
      await flushMicrotasks();
      expect(hook.current.hasCached("a")).toBe(true);
      server.page = withText(x, "Save landed but the reply was lost", 6);
      const scope = currentIdentityScope();
      expect(scope).toBeTruthy();
      recordUnconfirmedSave(scope, "a", 5, server.page, "undo");
      storage.set(NOTE_KEY, JSON.stringify({ ...JSON.parse(draftJson(x, 5)), recoveryId: "undo" }));
      if (second) storage.set(NOTE_KEY + ":tab:other", draftJson(server.page, 6));
      await hook.current.select("a", "push");
      await flushMicrotasks();
      expect(hook.current.active!.readCurrent()).toMatchObject({ version: 6, status: "pending", content: { blocks: x.blocks } });
      await vi.advanceTimersByTimeAsync(1200);
      expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
    } finally { resetPersistentCacheForTests(); }
  });

  it.each(["", ":tab:other"])("can open a prefetched board offline despite an invalid higher draft (slot %s)", async suffix => {
    const { storage } = createFakeBrowser();
    const board: NotePage = { ...makePage("w", "Board", 5), kind: "whiteboard", data: { elements: [] } };
    stubVersionedServer(board);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("w", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("w")).toBe(true);
    const key = CANVAS_DRAFT_PREFIX + "w" + suffix;
    storage.set(key, JSON.stringify({ version: 6, title: "Board", data: null }));
    vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));
    await hook.current.select("w", "push");
    await flushMicrotasks();
    expect(hook.current.active?.readCurrent()).toMatchObject({ version: 5, status: "saved", dirty: false });
    expect(storage.has(key)).toBe(false);
  });

  it("keeps both tabs' work when neither backup matches a confirmed page", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    server.page = withText(x, "Changed on a third device", 6);
    const first = draftJson(withText(x, "Unsaved first tab", 5), 5);
    const second = draftJson(withText(x, "Unsaved second tab", 6), 6);
    storage.set(NOTE_KEY, first);
    storage.set(NOTE_KEY + ":tab:second", second);
    await hook.current.select("a", "push");
    await vi.advanceTimersByTimeAsync(1200);
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "conflict", version: 6, dirty: true });
    expect(server.patches).toEqual([]);
    expect(storage.get(NOTE_KEY)).toBe(first);
    expect(storage.get(NOTE_KEY + ":tab:second")).toBe(second);
  });

  it.each(["", ":tab:other", ":tab:after-empty"])("restores a whiteboard undo draft ahead of the prefetched body (slot %s)", async (suffix) => {
    const { storage } = createFakeBrowser();
    const x: NotePage = { ...makePage("w", "Board", 5), kind: "whiteboard", icon: "🧪", data: { elements: [{ id: "e1", type: "rectangle", x: 10, y: 20, boundElements: null }] } };
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("w", true);
    await flushMicrotasks();
    expect(hook.current.hasCached("w")).toBe(true);
    server.page = { ...x, data: { elements: [{ id: "e1", type: "rectangle", x: 10, y: 99, boundElements: null }] }, version: 6 };
    const primary = CANVAS_DRAFT_PREFIX + "w";
    const draftKey = primary + suffix;
    if (suffix) storage.set(primary, JSON.stringify({ version: 5, title: "Board", icon: "🧪", data: x.data }));
    if (suffix === ":tab:after-empty") storage.set(primary, "");
    const draft = JSON.stringify({ version: 6, title: "Board", icon: "🧪", data: x.data });
    storage.set(draftKey, draft);
    await hook.current.select("w", "push");
    await flushMicrotasks();

    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    expect(hook.current.active!.readCurrent().content.data).toEqual(x.data);
    expect(storage.get(draftKey)).toBe(draft);
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.patches[0]).toMatchObject({ version: 6, data: x.data });
    expect(server.page).toMatchObject({ version: 7, data: x.data });
    expect(storage.has(draftKey)).toBe(false);
  });

  it("does not pair a parsed whiteboard with another tab's later backup when cleaning up", async () => {
    const { storage } = createFakeBrowser();
    const board: NotePage = { ...makePage("w", "Board", 5), kind: "whiteboard", data: { elements: [] } };
    stubVersionedServer(board);
    const key = CANVAS_DRAFT_PREFIX + "w";
    const newer = JSON.stringify({ version: 5, title: "Newer sketch", data: board.data });
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("w", true);
    await flushMicrotasks();
    storage.set(key, JSON.stringify({ version: 5, title: "Board", data: board.data }));
    setCanvasDraftParserLoaderForTests(async () => ({
      parseCanvasDraft(...args) {
        const parsed = realCanvasDraftParser.parseCanvasDraft(...args);
        storage.set(key, newer);
        return parsed;
      },
    }));
    await hook.current.select("w", "push");
    await flushMicrotasks();
    expect(storage.get(key)).toBe(newer);
  });

  it("does not remove a same-content draft another tab rewrote at a newer version just before the cleanup", async () => {
    const { storage } = createFakeBrowser();
    const server = savedNote(2);
    storage.set(NOTE_KEY, draftJson(server, 1));
    // 中身は保存済みのページと同じだが、元にした版はページより新しい（別のタブが v3 を保存してから取り消した）。
    const newer = draftJson(server, 3);
    const local = globalThis.localStorage;
    let reads = -1;
    vi.stubGlobal("localStorage", {
      ...local,
      getItem: (key: string) => {
        const value = local.getItem(key);
        if (reads >= 0 && key === NOTE_KEY && ++reads === 2) storage.set(NOTE_KEY, newer);
        return value;
      },
    });
    stubNoteServer(server, () => { reads = 0; });
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 2, dirty: false });
    expect(storage.get(NOTE_KEY)).toBe(newer);
  });

  it("opens as a real conflict when the fresh server version is newer than the undo draft and differs in content", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    // Tab B saved v6 (Y) and left undo draft {version: 6, X}; Tab C then saved v7 (Z).
    server.page = withText(x, "Z from tab C", 7);
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const snap = hook.current.active!.readCurrent();
    expect(snap).toMatchObject({ status: "conflict", version: 7, dirty: true });
    expect(snap.content.blocks).toEqual(x.blocks);
    expect(snap.latest).toMatchObject({ version: 7, blocks: server.page.blocks });
    expect(storage.get(NOTE_KEY)).toBe(draft);
    expect(server.patches).toEqual([]);
  });

  it("drops a same-version same-content draft directly from a fresh prefetch without an extra GET", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    storage.set(NOTE_KEY, draftJson(x, 5));
    const gets = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => url === "/api/pages/a" && (init?.method ?? "GET") === "GET").length;
    const before = gets();
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(gets()).toBe(before);
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 5, dirty: false, error: "" });
    expect(storage.has(NOTE_KEY)).toBe(false);
    expect(server.patches).toEqual([]);
  });

  it("drops the draft cleanly when the fresh server version is newer than the draft and already has the same content", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();
    // Server already moved to v7 with the same content X (e.g. another tab saved the undo).
    server.page = { ...x, version: 7 };
    storage.set(NOTE_KEY, draftJson(x, 6));
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "saved", version: 7, dirty: false, error: "" });
    expect(storage.has(NOTE_KEY)).toBe(false);
    expect(server.patches).toEqual([]);
  });

  it("keeps the undo draft stored and refuses to open a stale clean in-memory queue when offline", async () => {
    const { storage } = createFakeBrowser();
    const x = savedNote(5);
    let offline = false;
    const server = stubVersionedServer(x, { offline: () => offline });
    const serve = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => url === "/api/pages/b" ? Promise.resolve(jsonResponse({ page: makePage("b", "Beta", 1) })) : serve(url, init));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await hook.current.select("a", "push");
    await flushMicrotasks();
    await hook.current.select("b", "push");
    await flushMicrotasks();

    server.page = withText(x, "Y from the other tab", 6);
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    offline = true;
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(hook.current.activeId).toBe("b");
    expect(hook.current.error).not.toBe("");
    expect(storage.get(NOTE_KEY)).toBe(draft);
    expect(server.patches).toEqual([]);

    offline = false;
    await hook.current.select("a", "push");
    await flushMicrotasks();
    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
    expect(storage.has(NOTE_KEY)).toBe(false);
  });

  it("restores and saves a title-only undo draft over a newer server title without losing it to a stale prefetch", async () => {
    const { storage } = createFakeBrowser();
    const x: NotePage = { ...savedNote(5), title: "Original Title" };
    const server = stubVersionedServer(x);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    hook.current.prefetch("a", true);
    await flushMicrotasks();

    server.page = { ...x, title: "Renamed Y", version: 6 };
    const draft = draftJson(x, 6);
    storage.set(NOTE_KEY, draft);
    await hook.current.select("a", "push");
    await flushMicrotasks();

    expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
    expect(hook.current.active!.readCurrent().content.title).toBe("Original Title");
    expect(hook.current.pages.find((p) => p.id === "a")?.title).toBe("Original Title");
    expect(storage.get(NOTE_KEY)).toBe(draft);

    await vi.advanceTimersByTimeAsync(1100);
    await flushMicrotasks();
    expect(server.page).toMatchObject({ version: 7, title: "Original Title" });
    expect(hook.current.pages.find((p) => p.id === "a")?.title).toBe("Original Title");
    expect(storage.has(NOTE_KEY)).toBe(false);
  });

  it("skips a stale persistent device-cached page when a newer-base undo draft exists", async () => {
    const backend = memoryCacheBackend();
    resetPersistentCacheForTests({ backend });
    try {
      const browser = createFakeBrowser();
      browser.storage.set(IDENTITY_HINT_KEY, "1");
      const x = savedNote(5);
      await writeCached(pageCacheKey("a"), x, cacheToken(), { version: 5 });
      await flushPersistentCacheForTests();

      const server = stubVersionedServer(withText(x, "Y from the other tab", 6));
      const draft = draftJson(x, 6);
      browser.storage.set(NOTE_KEY, draft);

      const hook = hookRuntime.mount(() => useNotePages(true));
      await flushMicrotasks(20);
      await hook.current.select("a", "push");
      await flushMicrotasks(20);

      expect(hook.current.active!.readCurrent()).toMatchObject({ status: "pending", version: 6, dirty: true });
      expect(hook.current.active!.readCurrent().content.blocks).toEqual(x.blocks);
      expect(browser.storage.get(NOTE_KEY)).toBe(draft);

      await vi.advanceTimersByTimeAsync(1100);
      await flushMicrotasks(20);
      expect(server.page).toMatchObject({ version: 7, blocks: x.blocks });
      expect(browser.storage.has(NOTE_KEY)).toBe(false);
    } finally {
      resetPersistentCacheForTests();
    }
  });
});

describe("useNotePages keeps the page list in step with other tabs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    preloadPageEditor.mockClear();
    sheetCleanupMock.isCleanup = false;
    resetWebIdentityForTests();
    resetDialogCaches();
    resetWorkspacePageListForTests();
    resetPageListSyncForTests();
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.reset();
    resetWorkspacePageListForTests();
    resetPageListSyncForTests();
    resetDialogCaches();
    resetWebIdentityForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const ids = (pages: NotePageSummary[]) => pages.map((page) => page.id).sort();

  async function settleRead(ms: number = PAGE_LIST_SYNC_TIMING.debounceMs) {
    await vi.advanceTimersByTimeAsync(ms);
    await flushMicrotasks(24);
  }

  it("shows a page made in another tab when the Workspace opens again, without a loading state", async () => {
    createFakeBrowser("https://app.notefable.com/app");
    const alpha = makePage("a", "Alpha", 1);
    const made = makePage("b", "Made in tab B", 1);
    let server = [makeSummary(alpha)];
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") { listCalls += 1; return Promise.resolve(jsonResponse({ pages: server, groups: [] })); }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    markIdentityEstablished();
    let enabled = false;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await hook.current.preloadList();
    await flushMicrotasks();
    expect(ids(hook.current.pages)).toEqual(["a"]);
    expect(listCalls).toBe(1);

    // Tab B creates a page straight through the API: no notice reaches this tab.
    server = [makeSummary(made), makeSummary(alpha)];
    await vi.advanceTimersByTimeAsync(3000);
    enabled = true;
    hook.rerender();
    await flushMicrotasks();
    expect(hook.current.listLoading).toBe(false);
    expect(ids(hook.current.pages)).toEqual(["a"]);
    await settleRead();
    expect(listCalls).toBe(2);
    expect(ids(hook.current.pages)).toEqual(["a", "b"]);
    expect(hook.current.listLoading).toBe(false);
    expect(hook.current.error).toBe("");

    // Leaving and coming straight back does not read again.
    enabled = false;
    hook.rerender();
    enabled = true;
    hook.rerender();
    await settleRead(1000);
    expect(listCalls).toBe(2);
  });

  it("applies another tab's changes on its notice but keeps the open page, its unsaved edit and the selection", async () => {
    createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    const gamma = makePage("c", "Gamma", 1);
    let server = [alpha, beta].map(makeSummary);
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") { listCalls += 1; return Promise.resolve(jsonResponse({ pages: server, groups: [] })); }
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: alpha }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    const rendersBeforeTitleEdit = hook.renderCount;
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Typed here" });
    await flushMicrotasks();
    expect(hook.renderCount - rendersBeforeTitleEdit).toBe(0);
    expect(readLivePageTitle("a")).toBe("Typed here");
    expect(getCachedWorkspacePages()?.find((page) => page.id === "a")?.title).toBe("Typed here");

    // Another tab saved a, trashed b and created c.
    server = [{ ...makeSummary(alpha), title: "Saved elsewhere", version: 2 }, makeSummary(gamma)];
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(listCalls).toBe(2);
    expect(ids(hook.current.pages)).toEqual(["a", "c"]);
    expect(hook.current.pages.find((page) => page.id === "a")).toMatchObject({ title: "Typed here", version: 1 });
    expect(readLivePageTitle("a")).toBe("Typed here");
    expect(getCachedWorkspacePages()?.find((page) => page.id === "a")?.title).toBe("Typed here");
    expect(getCachedWorkspacePages()?.some((page) => page.id === "c")).toBe(true);
    expect(hook.current.activeId).toBe("a");
    expect(hook.current.active?.readCurrent().content.title).toBe("Typed here");
    expect(hook.current.active?.readCurrent().dirty).toBe(true);
    expect(new URL(window.location.href).searchParams.get("page")).toBe("a");
  });

  it("drops the typed-ahead title once the edit is replaced by the latest version, so a later rename in another tab shows", async () => {
    createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    const savedElsewhere = makePage("a", "Saved elsewhere", 2);
    let pageA: NotePage = alpha;
    let server = [alpha, beta].map(makeSummary);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: server, groups: [] }));
      // このタブの保存は一時的に失敗する（未保存の題名が残る）。
      if (url === "/api/pages/a" && method === "PATCH") return Promise.resolve(jsonResponse({ error: "Network error" }, 500));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/b") return Promise.resolve(jsonResponse({ page: beta }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    hook.current.active!.edit({ ...hook.current.active!.readCurrent().content, title: "Typed here" });
    await flushMicrotasks();
    expect(readLivePageTitle("a")).toBe("Typed here");
    await hook.current.select("b", "push");
    await flushMicrotasks(24);

    // Another tab saved a. Reopening it finds the newer version while the typed title is unsaved: conflict.
    pageA = savedElsewhere;
    server = [makeSummary(savedElsewhere), makeSummary(beta)];
    await hook.current.select("a", "push");
    await flushMicrotasks(24);
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(hook.current.pages.find((page) => page.id === "a")?.title).toBe("Typed here");

    // Load latest: the edit is replaced by the saved version.
    await hook.current.loadLatest();
    await flushMicrotasks(24);
    expect(hook.current.active?.readCurrent().content.title).toBe("Saved elsewhere");
    expect(hook.current.active?.readCurrent().dirty).toBe(false);
    expect(hook.current.pages.find((page) => page.id === "a")?.title).toBe("Saved elsewhere");
    expect(readLivePageTitle("a")).toBeUndefined();

    // Leave a; another tab renames it. The list shows that name (no stale typed-ahead title hides it).
    await hook.current.select("b", "push");
    await flushMicrotasks(24);
    await vi.advanceTimersByTimeAsync(2000);
    server = [{ ...makeSummary(savedElsewhere), title: "Renamed in B", version: 3 }, makeSummary(beta)];
    receiveRemotePageListChangeForTests();
    await settleRead();
    hook.rerender();
    expect(hook.current.pages.find((page) => page.id === "a")?.title).toBe("Renamed in B");
    expect(readLivePageTitle("a")).toBeUndefined();
    expect(getCachedWorkspacePages()?.find((page) => page.id === "a")?.title).toBe("Renamed in B");
  });

  it("keeps the open page in the list when another tab trashes it, and drops other trashed pages", async () => {
    createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    let server = [alpha, beta].map(makeSummary);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: server, groups: [] }));
      if (url === "/api/pages/a") return Promise.resolve(jsonResponse({ page: alpha }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    await hook.current.select("a", "push");
    await flushMicrotasks();
    server = [];
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(ids(hook.current.pages)).toEqual(["a"]);
    expect(hook.current.activeId).toBe("a");
  });

  it("keeps changes this tab made while the read was in flight", async () => {
    createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const created = makePage("n", "Untitled", 1);
    const pendingList = deferred<Response>();
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") {
        listCalls += 1;
        return listCalls === 1 ? Promise.resolve(jsonResponse({ pages: [makeSummary(alpha)], groups: [] })) : pendingList.promise;
      }
      if (url === "/api/pages" && method === "POST") return Promise.resolve(jsonResponse({ page: created }));
      if (url === "/api/pages/a/title") return Promise.resolve(jsonResponse({ page: { ...alpha, title: "Renamed here", version: 2 } }));
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(listCalls).toBe(2);
    await hook.current.create();
    await hook.current.renamePage("a", "Renamed here");
    await flushMicrotasks();
    // The read was answered before those changes reached the server.
    pendingList.resolve(jsonResponse({ pages: [makeSummary(alpha)], groups: [] }));
    await flushMicrotasks(24);
    expect(ids(hook.current.pages)).toEqual(["a", "n"]);
    expect(hook.current.pages.find((page) => page.id === "a")).toMatchObject({ title: "Renamed here", version: 2 });
    expect(hook.current.activeId).toBe("n");
  });

  it("ignores a stale revalidation read after cross-tab identity change and reloads cleanly for the new identity", async () => {
    const { fakeWindow, storage } = createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const staleOther = makePage("stale-a", "Stale Alpha", 1);
    const freshB = makePage("b", "Account B", 1);
    const freshBUpdated = makePage("b2", "Account B 2", 1);
    const pendingList = deferred<Response>();
    const nextAccountList = deferred<Response>();
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(jsonResponse({ pages: [makeSummary(alpha)], groups: [] }));
        if (listCalls === 2) return pendingList.promise;
        if (listCalls === 3) return nextAccountList.promise;
        return Promise.resolve(jsonResponse({ pages: [makeSummary(freshB), makeSummary(freshBUpdated)], groups: [] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    expect(ids(hook.current.pages)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(2000);
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(listCalls).toBe(2);

    storage.set(IDENTITY_CHANGE_STORAGE_KEY, "b");
    fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    // Old list clears immediately before the new identity's list arrives.
    hook.rerender();
    expect(ids(hook.current.pages)).toEqual([]);
    await flushMicrotasks();
    expect(listCalls).toBe(3);

    // Late resolution of A's revalidation read must be discarded.
    pendingList.resolve(jsonResponse({ pages: [makeSummary(staleOther)], groups: [] }));
    await settleRead(0);
    expect(ids(hook.current.pages)).toEqual([]);

    // New identity's list arrives cleanly and subsequent remote updates keep syncing for B.
    nextAccountList.resolve(jsonResponse({ pages: [makeSummary(freshB)], groups: [] }));
    await flushMicrotasks();
    expect(ids(hook.current.pages)).toEqual(["b"]);

    await vi.advanceTimersByTimeAsync(2000);
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(listCalls).toBe(4);
    expect(ids(hook.current.pages)).toEqual(["b", "b2"]);
  });

  it("keeps the list without an error banner when a read fails, and retries shortly after", async () => {
    createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve(jsonResponse({ pages: [makeSummary(alpha)], groups: [] }));
        if (listCalls === 2) return Promise.reject(new TypeError("Failed to fetch"));
        return Promise.resolve(jsonResponse({ pages: [alpha, beta].map(makeSummary), groups: [] }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    receiveRemotePageListChangeForTests();
    await settleRead();
    expect(listCalls).toBe(2);
    expect(ids(hook.current.pages)).toEqual(["a"]);
    expect(hook.current.error).toBe("");
    expect(hook.current.listLoading).toBe(false);
    await settleRead(PAGE_LIST_SYNC_TIMING.failureRetryMs[0]);
    expect(listCalls).toBe(3);
    expect(ids(hook.current.pages)).toEqual(["a", "b"]);
  });

  it("waits while the tab is hidden and reads once when it is shown again", async () => {
    const { setDocumentVisibility } = createFakeBrowser();
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    let server = [makeSummary(alpha)];
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") { listCalls += 1; return Promise.resolve(jsonResponse({ pages: server, groups: [] })); }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(2000);
    setDocumentVisibility("hidden");
    server = [alpha, beta].map(makeSummary);
    receiveRemotePageListChangeForTests();
    receiveRemotePageListChangeForTests();
    receiveRemotePageListChangeForTests();
    await settleRead(60_000);
    expect(listCalls).toBe(1);
    setDocumentVisibility("visible");
    await settleRead();
    expect(listCalls).toBe(2);
    expect(ids(hook.current.pages)).toEqual(["a", "b"]);
  });

  it("does not read the list while it is not shown, only once it is shown", async () => {
    createFakeBrowser("https://app.notefable.com/app");
    const alpha = makePage("a", "Alpha", 1);
    const beta = makePage("b", "Beta", 1);
    let server = [makeSummary(alpha)];
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") { listCalls += 1; return Promise.resolve(jsonResponse({ pages: server, groups: [] })); }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));
    let enabled = true;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await flushMicrotasks();
    enabled = false;
    hook.rerender();
    server = [alpha, beta].map(makeSummary);
    receiveRemotePageListChangeForTests();
    await settleRead(30_000);
    expect(listCalls).toBe(1);
    enabled = true;
    hook.rerender();
    await settleRead();
    expect(listCalls).toBe(2);
    expect(ids(hook.current.pages)).toEqual(["a", "b"]);
  });
});

describe("useNotePages leave-page save reliability", () => {
  let backend = memoryCacheBackend();
  const swListeners = new Map<string, Set<(event: MessageEvent) => void>>();

  beforeEach(() => {
    vi.useFakeTimers();
    resetWebIdentityForTests();
    resetDialogCaches();
    hookRuntime.reset();
    backend = memoryCacheBackend();
    resetPersistentCacheForTests({ backend });
    swListeners.clear();
    resetLeaveSaveBridgeForTests();
  });

  afterEach(() => {
    resetLeaveSaveBridgeForTests();
    hookRuntime.reset();
    resetDialogCaches();
    resetWebIdentityForTests();
    resetPersistentCacheForTests();
    resetWorkspacePageListForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // Service Worker からの完了通知（notefable:leave-save-done）を送れるようにする（制御中の SW は無い = keepalive 経路）。
  function stubServiceWorker() {
    vi.stubGlobal("navigator", {
      serviceWorker: {
        controller: null,
        addEventListener: (type: string, cb: (event: MessageEvent) => void) => {
          if (!swListeners.has(type)) swListeners.set(type, new Set());
          swListeners.get(type)!.add(cb);
        },
        removeEventListener: (type: string, cb: (event: MessageEvent) => void) => { swListeners.get(type)?.delete(cb); },
      },
    });
  }
  function sendDone(message: Omit<LeaveSaveDoneMessage, "type">) {
    for (const cb of swListeners.get("message") ?? []) cb({ data: { type: "notefable:leave-save-done", ...message } } as MessageEvent);
  }
  async function settle(rounds = 4) {
    for (let i = 0; i < rounds; i += 1) {
      await flushMicrotasks(20);
      await flushPersistentCacheForTests();
    }
  }
  const patchesOf = (fetchMock: ReturnType<typeof vi.fn>, id: string) => fetchMock.mock.calls
    .filter(([url, init]) => url === `/api/pages/${id}` && (init as RequestInit | undefined)?.method === "PATCH")
    .map(([, init]) => ({ body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>, keepalive: (init as RequestInit).keepalive }));

  it("does not send the queue's own save next to a slow hidden-tab leave save, and saves later edits on the confirmed version", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("n1", "Memo", 0);
    const leave = deferred<Response>();
    let patch = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/n1" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/n1" && method === "PATCH") {
        patch += 1;
        if (patch === 1) return leave.promise;
        const body = JSON.parse(String(init!.body)) as { title: string; version: number };
        // 版が合わない保存は 409（サーバーと同じ）。
        if (body.version !== 1) return Promise.resolve(jsonResponse({ error: "changed", page: { ...note, title: "A", version: 1 } }, 409));
        return Promise.resolve(jsonResponse({ version: 2, page: makeSummary({ ...note, title: body.title, version: 2 }) }));
      }
      return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("n1", "push");
    await settle();
    const queue = hook.current.active!;

    queue.edit({ ...queue.readCurrent().content, title: "A" });
    browser.setDocumentVisibility("hidden");
    await settle();
    expect(patchesOf(fetchMock, "n1")).toHaveLength(1);
    expect(patchesOf(fetchMock, "n1")[0]).toMatchObject({ keepalive: true, body: { title: "A", version: 0 } });
    // 1 秒の自動保存の時刻を過ぎても、同じ版の 2 本目を送らない（遅い回線で並べると片方が 409 になる）。
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(patchesOf(fetchMock, "n1")).toHaveLength(1);

    // 戻ってきて続けて入力する。離脱保存の応答がまだなので、その結果を待つ。
    browser.setDocumentVisibility("visible");
    queue.edit({ ...queue.readCurrent().content, title: "AB" });
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    expect(patchesOf(fetchMock, "n1")).toHaveLength(1);
    expect(queue.readCurrent()).toMatchObject({ status: "pending", dirty: true });

    leave.resolve(jsonResponse({ version: 1, page: makeSummary({ ...note, title: "A", version: 1 }) }));
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    const patches = patchesOf(fetchMock, "n1");
    expect(patches).toHaveLength(2);
    expect(patches[1].body).toMatchObject({ title: "AB", version: 1 });
    expect(queue.readCurrent()).toMatchObject({ status: "saved", dirty: false, version: 2, error: "", latest: undefined });
  });

  it("does not raise a false conflict for a whiteboard title-only edit that a leave save already committed", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const board = { ...makePage("wb1", "Board", 0), kind: "whiteboard" as const, data: { elements: [{ id: "s1" }] } };
    let serverVersion = 0;
    let serverTitle = "Board";
    const leave = deferred<void>();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return jsonResponse({ pages: [makeSummary(board)], groups: [] });
      if (url === "/api/pages/wb1" && method === "GET") return jsonResponse({ page: board });
      if (url === "/api/pages/wb1" && method === "PATCH") {
        const body = JSON.parse(String(init!.body)) as { title: string; version: number; data?: unknown };
        if (init?.keepalive) await leave.promise;
        if (body.version === serverVersion) {
          serverVersion += 1;
          serverTitle = body.title;
          return jsonResponse({ version: serverVersion, page: makeSummary({ ...board, title: serverTitle, version: serverVersion }) });
        }
        // サーバーと同じ：本体つきの再送だけ、題名と本体ハッシュがそろえば保存済み扱い。題名だけなら必ず 409。
        if (body.data !== undefined && body.title === serverTitle && JSON.stringify(body.data) === JSON.stringify(board.data)) {
          return jsonResponse({ version: serverVersion, page: makeSummary({ ...board, title: serverTitle, version: serverVersion }) });
        }
        return jsonResponse({ error: "changed", page: makeSummary({ ...board, title: serverTitle, version: serverVersion }), version: serverVersion }, 409);
      }
      return jsonResponse({ pages: [makeSummary(board)], groups: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("wb1", "push");
    await settle();
    const queue = hook.current.active!;

    queue.edit({ ...queue.readCurrent().content, title: "Board 2" });
    browser.setDocumentVisibility("hidden");
    await settle();
    await vi.advanceTimersByTimeAsync(3000);
    await settle();
    // 同じ題名だけの保存を並べて送らない。
    expect(patchesOf(fetchMock, "wb1")).toHaveLength(1);
    expect(patchesOf(fetchMock, "wb1")[0].body).not.toHaveProperty("data");
    leave.resolve();
    await settle();
    expect(queue.readCurrent()).toMatchObject({ status: "saved", dirty: false, version: 1 });

    // 結果が届かなかった（待ちの上限を過ぎた）別の離脱保存が先に確定していても、題名だけの 409 は本体つきで確かめて成功にする。
    serverVersion = 2;
    serverTitle = "Board 3";
    queue.edit({ ...queue.readCurrent().content, title: "Board 3" });
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    const patches = patchesOf(fetchMock, "wb1");
    expect(patches.at(-2)!.body).not.toHaveProperty("data");
    expect(patches.at(-1)!.body).toMatchObject({ title: "Board 3", version: 1, data: board.data });
    expect(queue.readCurrent()).toMatchObject({ status: "saved", dirty: false, version: 2 });
  });

  it("keeps a real whiteboard conflict when the confirmation with the body still disagrees", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const board = { ...makePage("wb1", "Board", 0), kind: "whiteboard" as const, data: { elements: [{ id: "s1" }] } };
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages/wb1" && method === "GET") return jsonResponse({ page: board });
      if (url === "/api/pages/wb1" && method === "PATCH") {
        return jsonResponse({ error: "changed", page: makeSummary({ ...board, title: "Other tab", version: 3 }), version: 3 }, 409);
      }
      return jsonResponse({ pages: [makeSummary(board)], groups: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("wb1", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Mine" });
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    expect(patchesOf(fetchMock, "wb1")).toHaveLength(2);
    expect(queue.readCurrent()).toMatchObject({ status: "conflict", dirty: true });
    expect(queue.readCurrent().content.title).toBe("Mine");
    expect(queue.readCurrent().latest?.title).toBe("Other tab");
  });

  it("applies a leave-save notice only to known rows, never with its older settings, and keeps cached bodies that are not older", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    stubServiceWorker();
    const note = { ...makePage("n1", "Memo", 1), favoritedAt: "2026-12-01T00:00:00.000Z", locked: true, font: "serif" as const };
    const other = makePage("n2", "Other", 1);
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return Promise.resolve(jsonResponse({ pages: [makeSummary(note), makeSummary(other)], groups: [] }));
      return Promise.resolve(jsonResponse({ pages: [], groups: [] }));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.pages.map((page) => page.id).sort()).toEqual(["n1", "n2"]);
    // 端末には同じ版（別のタブ・このタブの離脱保存の応答が残したもの）と、古い版がある。
    await writeCached(pageCacheKey("n1"), { ...note, version: 2 }, cacheToken(), { version: 2 });
    await writeCached(pageCacheKey("n2"), other, cacheToken(), { version: 1 });
    await flushPersistentCacheForTests();

    // 保存した時点の設定（お気に入り・ロック・フォントなし）を持つ通知が、設定を変えた後で届く（再生を含む）。
    const stale = makeSummary({ ...note, title: "Memo v2", version: 2, favoritedAt: null, locked: false, font: "default" });
    sendDone({ pageId: "n1", savedVersion: 2, page: stale });
    sendDone({ pageId: "n2", savedVersion: 2, page: makeSummary({ ...other, title: "Other v2", version: 2 }) });
    // 別の識別子の文書のページ（一覧に無い）は足さない。
    sendDone({ pageId: "foreign", savedVersion: 5, page: makeSummary(makePage("foreign", "Someone else's", 5)) });
    await settle();
    const row = hook.current.pages.find((page) => page.id === "n1")!;
    expect(row).toMatchObject({ title: "Memo v2", version: 2, favoritedAt: "2026-12-01T00:00:00.000Z", locked: true, font: "serif" });
    expect(hook.current.pages.map((page) => page.id).sort()).toEqual(["n1", "n2"]);
    expect(await readCached(pageCacheKey("n1"))).toMatchObject({ version: 2 });
    expect(await readCached(pageCacheKey("n2"))).toBeNull();

    // 同じ版の再生は、その後の一覧の値（設定）を戻さない。
    sendDone({ pageId: "n1", savedVersion: 2, page: stale });
    await settle();
    expect(hook.current.pages.find((page) => page.id === "n1")).toMatchObject({ favoritedAt: "2026-12-01T00:00:00.000Z", locked: true });
  });

  it("keeps the body the leave save just cached when its own done notice arrives", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    stubServiceWorker();
    const note = makePage("n1", "Memo", 0);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/n1" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/n1" && method === "PATCH") {
        return Promise.resolve(jsonResponse({ version: 1, page: makeSummary({ ...note, title: "Saved on leave", version: 1 }) }));
      }
      return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("n1", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Saved on leave" });
    browser.setDocumentVisibility("hidden");
    await settle();
    expect(queue.readCurrent()).toMatchObject({ dirty: false, version: 1 });
    expect(await readCached(pageCacheKey("n1"))).toMatchObject({ version: 1, title: "Saved on leave" });
    sendDone({ pageId: "n1", savedVersion: 1, page: makeSummary({ ...note, title: "Saved on leave", version: 1 }) });
    await settle();
    expect(await readCached(pageCacheKey("n1"))).toMatchObject({ version: 1, title: "Saved on leave" });
  });

  it("rebases unsaved follow-up edits on reopen after a lost save response for the same identity, page, and version + 1", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    let serverPage = makePage("p1", "Start", 1);
    let patchMode: "drop-after-commit" | "offline" | "online" = "drop-after-commit";
    const savedBodies: Array<{ title: string; version: number }> = [];

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" || url === "/api/pages?include=p1") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(serverPage)], groups: [], page: serverPage }));
      }
      if (url === "/api/pages/p1" && method === "GET") {
        return Promise.resolve(jsonResponse({ page: serverPage }));
      }
      if (url === "/api/pages/p1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; version: number };
        if (patchMode === "drop-after-commit") {
          patchMode = "offline";
          // サーバーは v1 -> v2 を確定したが、応答が通信断で失われた。
          serverPage = { ...serverPage, title: body.title, version: body.version + 1 };
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (patchMode === "offline") {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (body.version !== serverPage.version) {
          return Promise.resolve(jsonResponse({ error: "Conflict", page: serverPage }, 409));
        }
        serverPage = { ...serverPage, title: body.title, version: body.version + 1 };
        savedBodies.push({ title: body.title, version: body.version });
        return Promise.resolve(jsonResponse({ version: serverPage.version, page: makeSummary(serverPage) }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook1 = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const queue1 = hook1.current.active!;
    queue1.edit({ ...queue1.readCurrent().content, title: "Part A" });
    expect(await queue1.flush()).toBe(false);
    expect(queue1.readCurrent().status).toBe("error");
    expect(serverPage.version).toBe(2);
    expect(serverPage.title).toBe("Part A");

    // 応答喪失後にオフラインのまま続けて入力し、タブを閉じる（アンマウント）。
    queue1.edit({ ...queue1.readCurrent().content, title: "Part A + B" });
    await settle();
    hookRuntime.reset();
    await settle();
    expect(savedBodies).toEqual([]);

    // 通信復帰後に同一識別子で開き直す：サーバーは v2("Part A")、下書きは v1("Part A + B")。
    patchMode = "online";
    const hook2 = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const queue2 = hook2.current.active!;
    expect(queue2.readCurrent().status).toBe("pending");
    expect(queue2.readCurrent().version).toBe(2);
    expect(queue2.readCurrent().content.title).toBe("Part A + B");
    expect(await queue2.flush()).toBe(true);
    expect(queue2.readCurrent().status).toBe("saved");
    expect(queue2.readCurrent().version).toBe(3);
    expect(serverPage.title).toBe("Part A + B");
    expect(savedBodies).toEqual([{ title: "Part A + B", version: 2 }]);
  });

  it("still reports a real conflict on reopen when server content differs, version jumped past +1, or identity changed", async () => {
    for (const mode of ["different-content", "version-gap", "identity-changed"] as const) {
      createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
      resetPersistentCacheForTests({ backend: memoryCacheBackend() });
      let serverPage = makePage("p1", "Start", 1);
      let patchMode: "offline" | "online" = "offline";

      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" || url === "/api/pages?include=p1") {
          return Promise.resolve(jsonResponse({ pages: [makeSummary(serverPage)], groups: [], page: serverPage }));
        }
        if (url === "/api/pages/p1" && method === "GET") {
          return Promise.resolve(jsonResponse({ page: serverPage }));
        }
        if (url === "/api/pages/p1" && method === "PATCH") {
          if (patchMode === "offline") return Promise.reject(new TypeError("Failed to fetch"));
          return Promise.resolve(jsonResponse({ error: "Conflict", page: serverPage }, 409));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const hook1 = hookRuntime.mount(() => useNotePages(true));
      await settle();
      const queue1 = hook1.current.active!;
      queue1.edit({ ...queue1.readCurrent().content, title: "Part A" });
      expect(await queue1.flush()).toBe(false);
      queue1.edit({ ...queue1.readCurrent().content, title: "Part A + B" });
      await settle();
      hookRuntime.reset();
      await settle();

      patchMode = "online";
      if (mode === "different-content") {
        serverPage = makePage("p1", "Edited by another tab", 2);
      } else if (mode === "version-gap") {
        serverPage = makePage("p1", "Part A", 3);
      } else {
        serverPage = makePage("p1", "Part A", 2);
        wipePersistentCache();
      }

      const hook2 = hookRuntime.mount(() => useNotePages(true));
      await settle();
      const queue2 = hook2.current.active!;
      expect(queue2.readCurrent().status).toBe("conflict");
      expect(queue2.readCurrent().content.title).toBe("Part A + B");
      expect(queue2.readCurrent().latest?.title).toBe(serverPage.title);
      hookRuntime.reset();
    }
  });

  it("ignores a delayed leave-save response that resolves after loadLatest replaced the page (Bug 1a)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const note = makePage("p1", "Initial", 0);
    const leaveResp = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/p1" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/p1" && method === "PATCH") return leaveResp.promise;
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Stale Leave Draft" });
    browser.setDocumentVisibility("hidden");
    await settle(1);

    // While the leave save is still in flight, loadLatest replaces the page with v1 ("Restored").
    const restored = makePage("p1", "Restored", 1);
    (queue as NoteSaveQueue).loadLatest(restored);
    await settle();
    expect(queue.readCurrent()).toMatchObject({ version: 1, dirty: false });
    expect(queue.readCurrent().content.title).toBe("Restored");

    // Delayed leave-save response resolves with v1 ("Stale Leave Draft"). Must NOT overwrite "Restored"!
    leaveResp.resolve(jsonResponse({ version: 1, page: makeSummary(makePage("p1", "Stale Leave Draft", 1)) }));
    await settle();
    expect(queue.readCurrent().content.title).toBe("Restored");
    expect(queue.readCurrent().page.title).toBe("Restored");
    expect(hook.current.pages.find((p) => p.id === "p1")?.title).toBe("Restored");
  });

  it("rebases or adopts cleanly during background revalidation instead of reporting false conflicts for own lost saves (Bug 2a)", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    let serverP1 = makePage("p1", "Start", 1);
    const p2 = makePage("p2", "Other", 1);
    let patchMode: "drop-after-commit" | "online" = "drop-after-commit";
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(serverP1), makeSummary(p2)], groups: [] }));
      if (url === "/api/pages/p1" && method === "GET") return Promise.resolve(jsonResponse({ page: serverP1 }));
      if (url === "/api/pages/p2" && method === "GET") return Promise.resolve(jsonResponse({ page: p2 }));
      if (url === "/api/pages/p1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; version: number };
        if (patchMode === "drop-after-commit") {
          patchMode = "online";
          serverP1 = { ...serverP1, title: body.title, version: body.version + 1 };
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (body.version !== serverP1.version) return Promise.resolve(jsonResponse({ error: "Conflict", page: serverP1 }, 409));
        serverP1 = { ...serverP1, title: body.title, version: body.version + 1 };
        return Promise.resolve(jsonResponse({ version: serverP1.version, page: makeSummary(serverP1) }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "push");
    await settle();
    const q1 = hook.current.active!;
    q1.edit({ ...q1.readCurrent().content, title: "Part A" });
    expect(await q1.flush()).toBe(false);
    // User keeps editing after lost reply, switches to p2, then returns to p1 (triggers background GET revalidation).
    q1.edit({ ...q1.readCurrent().content, title: "Part A + B" });
    await hook.current.select("p2", "push");
    await settle();
    await hook.current.select("p1", "push");
    await settle();

    expect(q1.readCurrent().status).not.toBe("conflict");
    expect(q1.readCurrent().version).toBe(2);
    expect(await q1.flush()).toBe(true);
    expect(q1.readCurrent()).toMatchObject({ status: "saved", version: 3, dirty: false });
    expect(serverP1.title).toBe("Part A + B");
  });

  it("includes canvas data on a title-only leave-save redispatch during pagehide(persisted=true) so alreadySaved hash check succeeds (Bug 4a)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const boardData = { elements: [{ id: "e1", type: "text", text: "Hello" }] };
    const board: NotePage = { ...makePage("w1", "Board", 1), kind: "whiteboard", data: boardData };
    const inFlightPatch = deferred<Response>();
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(board)], groups: [] }));
      if (url === "/api/pages/w1" && method === "GET") return Promise.resolve(jsonResponse({ page: board }));
      if (url === "/api/pages/w1" && method === "PATCH") {
        if ((init as RequestInit | undefined)?.keepalive) {
          return Promise.resolve(jsonResponse({ version: 2, page: makeSummary({ ...board, title: "Renamed Board", version: 2 }) }));
        }
        return inFlightPatch.promise;
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("w1", "push");
    await settle();
    const queue = hook.current.active!;
    // Title-only change (data unchanged), start normal save in flight, then pagehide fires.
    queue.edit({ ...queue.readCurrent().content, title: "Renamed Board" });
    void queue.flush();
    await flushMicrotasks(2);
    browser.fakeWindow.dispatchEvent(new Event("pagehide"));
    await settle();

    const keepaliveCalls = patchesOf(fetchMock, "w1").filter((entry) => entry.keepalive);
    expect(keepaliveCalls).toHaveLength(1);
    expect(keepaliveCalls[0].body.data).toEqual(boardData);
    inFlightPatch.resolve(jsonResponse({ version: 2, page: makeSummary({ ...board, title: "Renamed Board", version: 2 }) }));
    await settle();
  });

  it("clears unconfirmed save storage when notefable:leave-save-done removes the matching draft (Bug 4c)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    stubServiceWorker();
    const note = makePage("p1", "Memo", 0);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/p1" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/p1" && method === "PATCH") return Promise.reject(new TypeError("offline"));
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Offline Edit" });
    expect(await queue.flush()).toBe(false);
    const draftKey = "notefable:page-draft:v1:p1";
    const rawDraft = browser.storage.get(draftKey)!;
    expect(rawDraft).toBeTruthy();
    const confirmation = UNCONFIRMED_SAVE_PREFIX + "p1:" + JSON.parse(rawDraft).recoveryId;
    expect(browser.storage.has(confirmation)).toBe(true);

    // Unmount and remount cleanly on the workspace root (no dirty queue in memory), then SW delivers leave-save-done for that exact draft.
    hookRuntime.reset();
    browser.fakeWindow.location.href = "https://app.notefable.com/app?view=pages";
    const hook2 = hookRuntime.mount(() => useNotePages(true));
    await settle();
    void hook2;
    sendDone({ pageId: "p1", draftKey, draftFingerprint: draftFingerprint(rawDraft), savedVersion: 1, page: makeSummary({ ...note, title: "Offline Edit", version: 1 }) });
    await settle();

    expect(browser.storage.has(draftKey)).toBe(false);
    expect(browser.storage.has(confirmation)).toBe(false);
  });

  it("routes changeIcon through a cached background queue instead of bypassing to PUT /icon and causing a self-inflicted 409 (Bug 5a)", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    let serverP1 = makePage("p1", "Page 1", 1);
    const p2 = makePage("p2", "Page 2", 1);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push(`${method} ${url}`);
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(serverP1), makeSummary(p2)], groups: [] }));
      if (url === "/api/pages/p1" && method === "GET") return Promise.resolve(jsonResponse({ page: serverP1 }));
      if (url === "/api/pages/p2" && method === "GET") return Promise.resolve(jsonResponse({ page: p2 }));
      if (url === "/api/pages/p1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; icon: string | null; version: number };
        serverP1 = { ...serverP1, title: body.title, icon: body.icon, version: body.version + 1 };
        return Promise.resolve(jsonResponse({ version: serverP1.version, page: makeSummary(serverP1) }));
      }
      if (url === "/api/pages/p1/icon" && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { icon: string | null };
        serverP1 = { ...serverP1, icon: body.icon, version: serverP1.version + 1 };
        return Promise.resolve(jsonResponse({ page: serverP1 }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "push");
    await settle();
    const q1 = hook.current.active!;
    q1.edit({ ...q1.readCurrent().content, title: "Unsaved Title" });
    // Switch away to p2 while p1 still has an unsaved edit in its cached queue.
    await hook.current.select("p2", "push");
    await settle();

    // Change p1's icon from the sidebar: should edit p1's cached queue, NOT call PUT /icon (which would bump version and conflict q1).
    expect(await hook.current.changeIcon("p1", "🚀")).toBe(true);
    await settle();
    expect(calls).not.toContain("PUT /api/pages/p1/icon");
    expect(q1.readCurrent().status).not.toBe("conflict");
    expect(q1.readCurrent().content).toMatchObject({ title: "Unsaved Title", icon: "🚀" });
  });

  it("continues saving an open note if the sign-in redirect never leaves this tab", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page = makePage("p1", "Initial");
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const saved = { ...page, ...JSON.parse(String(init.body)), version: 2 };
        return jsonResponse({ version: 2, page: makeSummary(saved) });
      }
      return jsonResponse({ pages: [makeSummary(page)], groups: [], page });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const queue = hook.current.active!;
    markAuthRedirectPending();
    queue.edit({ ...queue.readCurrent().content, title: "Still editing" });
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(queue.readCurrent()).toMatchObject({ status: "saved", version: 2, content: { title: "Still editing" } });
    expect(storage.has("notefable:page-draft:v1:p1")).toBe(false);
  });

  it("restarts a first workspace load when the account check rejects the cached owner", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const initial = deferred<Response>();
    const correct = makePage("new", "New account");
    const requests = vi.fn()
      .mockReturnValueOnce(initial.promise)
      .mockImplementation(async () => jsonResponse({ pages: [makeSummary(correct)], groups: [] }));
    vi.stubGlobal("fetch", requests);
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(requests).toHaveBeenCalledTimes(1);
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    initial.resolve(jsonResponse({ pages: [makeSummary(makePage("old", "Earlier owner"))], groups: [] }));
    await settle();
    expect(hook.current).toMatchObject({ listLoading: false, listLoaded: true, pages: [{ id: "new" }] });
    expect(requests).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("preserves the original bytes of a repaired conflict while verifying the owner (same as remote %s)", async (matches) => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const server = makePage("p1", "Server", 2);
    const original = JSON.stringify({ title: "Local", version: 1, blocks: [
      { id: "p", type: "paragraph", props: { textColor: "#333" }, content: [], children: [] },
    ] });
    if (matches) {
      server.title = "Local";
      server.blocks = [{ id: "p", type: "paragraph", props: { textColor: "default" }, content: [], children: [] }] as unknown as NotePage["blocks"];
    }
    const key = "notefable:page-draft:v1:p1";
    storage.set(key, original);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ pages: [makeSummary(server)], groups: [], page: server })));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
    expect(storage.get(key)).toBe(original);
  });

  it("reuses a copy ID created after repair but drops the one from the invalid input", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const server = makePage("p1", "Server", 2);
    const original = JSON.stringify({ title: "Local", version: 1, copyRequestId: "pre-repair", blocks: [
      { id: "p", type: "paragraph", props: { textColor: "#333" }, content: [], children: [] },
    ] });
    storage.set("notefable:page-draft:v1:p1", original);
    const copies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        copies.push(JSON.parse(String(init.body)).clientRequestId);
        throw new TypeError("Lost response");
      }
      return jsonResponse({ pages: [makeSummary(server)], groups: [], page: server });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.create(true);
    expect(copies).toHaveLength(1);
    expect(copies[0]).not.toBe("pre-repair");
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    await hook.current.create(true);
    expect(copies).toEqual([copies[0], copies[0]]);
  });

  it.each(["alternate", "oversize"])("retains the exact live %s draft on revalidation despite an unusable disk recovery path", async (mode) => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const page = makePage("p1", "Initial");
    const key = "notefable:page-draft:v1:p1";
    const blocked = deferred<Response>();
    let verifying = false;
    const listing = () => jsonResponse({ pages: [makeSummary(page)], groups: [], page });
    vi.stubGlobal("fetch", vi.fn(async () => verifying ? blocked.promise : listing()));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    if (mode === "alternate") storage.set(key, JSON.stringify({ title: "Other tab", version: 1, blocks: [] }));
    const q = hook.current.active!;
    const content = q.readCurrent().content;
    const blocks = mode === "oversize" ? [{ type: "paragraph", id: "large", props: {}, children: [],
      content: [{ type: "text", text: "a".repeat(MAX_NOTE_BYTES), styles: {} }] }] as unknown as NotePage["blocks"] : [];
    q.edit({ ...content, title: "My edit", blocks });
    await settle();
    const keys = [...storage.keys()].filter(k => k.startsWith(key));
    expect(keys).toHaveLength(mode === "alternate" ? 2 : 1);
    verifying = true;
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect.soft(leaving.defaultPrevented).toBe(true);
    blocked.resolve(listing());
    await settle();
    expect(hook.current.active?.readCurrent().content.title).toBe("My edit");
    expect(hook.current.active?.readCurrent().content.blocks.length).toBe(blocks.length);
    if (mode === "alternate") expect(storage.get(key)).toContain("Other tab");
  });

  it("preserves a newer undo even if it looks exactly like an older backup superseded by a leave save", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    stubServiceWorker();
    const key = "notefable:page-draft:v1:p1";
    const server = makePage("p1", "Initial", 1);
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "PATCH"
      ? jsonResponse({ error: "Undo not saved" }, 503)
      : jsonResponse({ pages: [makeSummary(server)], groups: [], page: server })));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const queue = hook.current.active!;
    const first = { ...queue.readCurrent().content, title: "A" };
    queue.edit(first);
    const old = storage.get(key)!;
    const write = localStorage.setItem;
    localStorage.setItem = (k, v) => {
      if (k === key) throw new Error("Full");
      write(k, v);
    };
    queue.edit({ ...first, title: "B" });
    const sent = JSON.stringify((queue as NoteSaveQueue).draft);
    localStorage.setItem = write;
    queue.edit(first);
    const undo = storage.get(key)!;
    hookRuntime.reset();
    hookRuntime.mount(() => useNotePages(false));
    await settle();
    expect(storage.get(key)).toBe(undo);
    sendDone({ pageId: "p1", savedVersion: 2, draftKey: key, draftFingerprint: draftFingerprint(sent), supersededFingerprint: draftFingerprint(old) });
    await settle();
    expect(undo).not.toEqual(old);
    expect(storage.get(key)).toBe(undo);
  });

  it.each([false, true])("removes exactly the disk predecessor of a confirmed unbacked save (replaced %s)", async (replaced) => {
    const { storage } = createFakeBrowser();
    stubServiceWorker();
    const key = "notefable:page-draft:v1:p1";
    hookRuntime.mount(() => useNotePages(false));
    await settle();
    const old = JSON.stringify({ title: "Older", blocks: [], version: 1 });
    const incoming = JSON.stringify({ title: "Newer", blocks: [], version: 1 });
    const other = JSON.stringify({ title: "Independent", blocks: [], version: 1 });
    storage.set(key, replaced ? other : old);
    sendDone({ pageId: "p1", savedVersion: 2, draftKey: key,
      draftFingerprint: draftFingerprint(incoming), supersededFingerprint: draftFingerprint(old) });
    await settle();
    expect(storage.get(key)).toBe(replaced ? other : undefined);
  });

  it("retires a confirmed background draft even during a delayed ownership check", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    storage.set(IDENTITY_HINT_KEY, "1");
    stubServiceWorker();
    verifyPersistentCacheAccount("user:0000000000000001");
    const page = makePage("p1", "Initial");
    const other = makePage("p2", "Second");
    const next = makePage("p1", "After confirmation", 3);
    const blocked = deferred<Response>();
    let verifying = false;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/pages/p1") return jsonResponse({ page: verifying ? next : page });
      if (url === "/api/pages/p2") return jsonResponse({ page: other });
      return verifying ? blocked.promise : jsonResponse({ pages: [page, other].map(makeSummary), groups: [] });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "none");
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Sent before revalidation" });
    await hook.current.select("p2", "none");
    const draftKey = "notefable:page-draft:v1:p1";
    const fp = draftFingerprint(storage.get(draftKey)!);
    verifying = true;
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    sendDone({ pageId: "p1", savedVersion: 2, draftKey, draftFingerprint: fp });
    await settle();
    blocked.resolve(jsonResponse({ pages: [next, other].map(makeSummary), groups: [] }));
    await settle();
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    await hook.current.select("p1", "none");
    await settle();
    expect(hook.current.active?.readCurrent()).toMatchObject({ status: "saved", content: { title: "After confirmation" } });
  });

  it.each(["same", "different", "conflict", "split"])("rechecks a %s page before restoring memory-only edits after a cache mismatch", async (mode) => {
    const split = mode === "split";
    const { storage } = createFakeBrowser("https://app.notefable.com/app" + (split ? "?chat=x" : "?view=pages&page=p1"));
    storage.set(IDENTITY_HINT_KEY, "1");
    verifyPersistentCacheAccount("user:0000000000000001");
    const before = makePage("p1", "Initial");
    const next = mode === "different" ? makePage("p2", "Another account")
      : mode === "conflict" ? makePage("p1", "Elsewhere", 2) : before;
    const blocked = deferred<Response>();
    let verifying = false;
    const writes: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        writes.push(url);
        return jsonResponse({ page: makeSummary({ ...before, title: "Memory only", version: 2 }), version: 2 });
      }
      if (url === "/api/pages/p1") return jsonResponse({ page: next });
      return verifying ? blocked.promise : jsonResponse({ pages: [makeSummary(before)], groups: [], page: before });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    if (split) await hook.current.select("p1", "none");
    const queue = hook.current.active!;
    const set = localStorage.setItem;
    localStorage.setItem = (key, value) => {
      if (key.includes("page-draft")) throw new Error("Storage full");
      set(key, value);
    };
    queue.edit({ ...queue.readCurrent().content, title: "Memory only" });
    await settle();
    expect(hook.current.backupError).toBeTruthy();
    verifying = true;
    expect(verifyPersistentCacheAccount("guest")).toBe(true);
    await settle();
    expect(hook.current.activeId).toBeNull();
    await vi.advanceTimersByTimeAsync(1500);
    expect(writes).toEqual([]);
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    blocked.resolve(jsonResponse({ pages: [makeSummary(next)], groups: [], page: next }));
    await settle();
    if (mode === "different") {
      expect(hook.current.activeId).toBeNull();
      expect(hook.current.pages.map((row) => row.title)).toEqual(["Another account"]);
    } else {
      expect(hook.current.active?.readCurrent().content.title).toBe("Memory only");
      expect(hook.current.backupError).toBeTruthy();
      if (split) expect(new URL(window.location.href).search).toBe("?chat=x");
      if (mode === "conflict") expect(hook.current.active?.readCurrent().status).toBe("conflict");
    }
    await vi.advanceTimersByTimeAsync(1500);
    expect(writes).toEqual(mode === "same" || split ? ["/api/pages/p1"] : []);
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(mode === "conflict");
  });

  it("restores a full size note when only the backup metadata crosses the limit", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page = makePage("p1", "Server", 2);
    const span = { type: "text", text: "", styles: {} };
    const draft = { title: "Offline", icon: null, cover: null, coverPosition: null, version: 1,
      blocks: [{ type: "paragraph", id: "p", props: {}, content: [span], children: [] }] };
    span.text = "x".repeat(MAX_NOTE_BYTES - JSON.stringify(draft).length - 5);
    expect(validateNoteUpdate(draft).title).toBe("Offline");
    storage.set("notefable:page-draft:v1:p1", JSON.stringify({ ...draft, recoveryId: "local-edit", copyRequestId: "conflict-copy" }));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ pages: [makeSummary(page)], groups: [], page })));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    expect(hook.current.active?.readCurrent().content.title).toBe("Offline");
    expect(hook.current.active?.readCurrent().status).toBe("conflict");
  });

  it("keeps the other editor's recovery data through AI undo and restore", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const page = makePage("p1", "Proposed");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ pages: [makeSummary(page)], groups: [], page })));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "none");
    const key = "notefable:page-draft:v1:p1:tab:other";
    const marker = UNCONFIRMED_SAVE_PREFIX + "p1:other";
    storage.set(key, JSON.stringify({ title: "Other editor", version: 1, blocks: [], recoveryId: "other" }));
    storage.set(marker, "other-editor-digest");
    window.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["p1"] } }));
    await settle();
    expect(storage.get(key)).toContain("Other editor");
    expect(storage.get(marker)).toBe("other-editor-digest");
    window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: page }));
    await hook.current.select("p1", "none");
    await settle();
    expect(hook.current.active?.readCurrent().content.title).toBe("Other editor");
  });

  it("does not replace a stroke drawn while the latest conflicting canvas was loading", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const board: NotePage = { ...makePage("w1", "Remote", 2), kind: "whiteboard", data: { elements: [] } };
    const latest = deferred<Response>();
    let reads = 0;
    storage.set(CANVAS_DRAFT_PREFIX + board.id, JSON.stringify({ title: "Earlier draft", version: 1, data: board.data }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(board)], groups: [] });
      return ++reads === 1 ? jsonResponse({ page: board }) : latest.promise;
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("w1", "none");
    const queue = hook.current.active!;
    expect(queue.readCurrent().status).toBe("conflict");
    const reading = hook.current.loadLatest();
    const stroke = { elements: [{ id: "late-stroke", type: "freedraw" }] };
    const unregister = registerCanvasFlusher(() => true, () => {
      queue.edit({ ...queue.readCurrent().content, data: stroke });
      return false;
    }, board.id);
    try {
      latest.resolve(jsonResponse({ page: { ...board, version: 3 } }));
      await reading;
      expect(queue.readCurrent()).toMatchObject({ status: "conflict", content: { data: stroke } });
      expect(storage.get(CANVAS_DRAFT_PREFIX + board.id)).toContain("late-stroke");
    } finally { unregister(); }
  });

  it("pairs the newer canvas draft with a recovery record created after the original reply was lost", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages");
    storage.set(IDENTITY_HINT_KEY, "1");
    const board: NotePage = { ...makePage("w1", "Original"), kind: "whiteboard", data: { elements: [] } };
    const reply = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages") return jsonResponse({ pages: [makeSummary(board)], groups: [] });
      if (init?.method === "PATCH") return reply.promise;
      return jsonResponse({ page: board });
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("w1", "none");
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "A" });
    const saving = queue.flush();
    await settle();
    queue.edit({ ...queue.readCurrent().content, title: "B" });
    reply.reject(new TypeError("Network error"));
    await saving;
    await settle();
    const backup = JSON.parse(storage.get(CANVAS_DRAFT_PREFIX + board.id)!);
    expect(backup).toMatchObject({ title: "B", recoveryId: expect.any(String) });
    expect(storage.has(UNCONFIRMED_SAVE_PREFIX + "w1:" + backup.recoveryId)).toBe(true);
  });

  it("fetches the latest note after a conflict, retaining both the draft and conflict on a failed or stale read", async () => {
    const { storage } = createFakeBrowser("https://app.notefable.com/app?view=pages&page=p1");
    const page = makePage("p1", "Original", 1);
    const known = makePage("p1", "Other edit", 2);
    let read: () => Promise<Response> = async () => jsonResponse({ page });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/pages" || url === "/api/pages?include=p1") return jsonResponse({ pages: [makeSummary(page)], groups: [], page });
      if (url === "/api/pages/p1" && init?.method === "PATCH") return jsonResponse({ error: "Conflict", page: known }, 409);
      if (url === "/api/pages/p1") return read();
      throw new Error("Unexpected request " + url);
    }));
    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "My draft" });
    expect(await queue.flush()).toBe(false);
    for (const response of [jsonResponse({ error: "offline" }, 503), jsonResponse({ page })]) {
      read = async () => response;
      await hook.current.loadLatest();
      expect(queue.readCurrent()).toMatchObject({ status: "conflict", latest: known, content: { title: "My draft" } });
      expect(storage.get("notefable:page-draft:v1:p1")).toContain("My draft");
    }
    const delayed = deferred<Response>();
    read = () => delayed.promise;
    const load = hook.current.loadLatest();
    queue.edit({ ...queue.readCurrent().content, title: "Even newer draft" });
    delayed.resolve(jsonResponse({ page: makePage("p1", "Next", 3) }));
    await load;
    expect(queue.readCurrent().content.title).toBe("Even newer draft");
    read = async () => jsonResponse({ page: makePage("p1", "Now latest", 4) });
    await hook.current.loadLatest();
    expect(queue.readCurrent()).toMatchObject({ status: "saved", version: 4, content: { title: "Now latest" } });
    expect(storage.has("notefable:page-draft:v1:p1")).toBe(false);
  });

  it("disposes conflicted canvas queue and retries conflict copy at top level when original parent was deleted (Bug 5b)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const boardData = { elements: [{ id: "e1", type: "text", text: "Mine" }] };
    const board: NotePage = { ...makePage("w1", "Board", 1), kind: "whiteboard", parentId: "gone-parent", data: boardData };
    const postBodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(board)], groups: [] }));
      if (url === "/api/pages/w1" && method === "GET") return Promise.resolve(jsonResponse({ page: board }));
      if (url === "/api/pages/w1" && method === "PATCH") {
        // Return 409 summary without data (standard canvas 409).
        return Promise.resolve(jsonResponse({ error: "Conflict", page: makeSummary({ ...board, title: "Remote", version: 5 }) }, 409));
      }
      if (url === "/api/pages" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postBodies.push(body);
        if (body.parentId === "gone-parent") {
          return Promise.resolve(jsonResponse({ error: "Page not found." }, 404));
        }
        return Promise.resolve(jsonResponse({ page: { ...board, id: "copy-1", title: String(body.title), parentId: null, version: 0 } }, 201));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("w1", "push");
    await settle();
    const q1 = hook.current.active!;
    q1.edit({ ...q1.readCurrent().content, title: "Conflicted Board" });
    expect(await q1.flush()).toBe(false);
    expect(q1.readCurrent().status).toBe("conflict");
    browser.storage.set(UNCONFIRMED_SAVE_PREFIX + "w1", JSON.stringify({ scope: "guest", pageId: "w1", version: 1, digests: ["x"] }));
    browser.storage.set(UNCONFIRMED_SAVE_PREFIX + "w1:second", "another tab");

    await hook.current.create(true);
    await settle();

    // Retried without parentId after 404 on gone-parent, rescuing the draft!
    expect(postBodies).toHaveLength(2);
    expect(postBodies[0].parentId).toBe("gone-parent");
    expect(postBodies[1].parentId).toBeUndefined();
    expect(postBodies[0].clientRequestId).toEqual(expect.any(String));
    expect(postBodies[1].clientRequestId).toBe(postBodies[0].clientRequestId);
    expect(hook.current.activeId).toBe("copy-1");
    expect(browser.storage.has(UNCONFIRMED_SAVE_PREFIX + "w1")).toBe(false);
    expect(browser.storage.get(UNCONFIRMED_SAVE_PREFIX + "w1:second")).toBe("another tab");
    // Old queue must be disposed (editing it is a no-op).
    const revBefore = q1.readCurrent().version;
    q1.edit({ ...q1.readCurrent().content, title: "After Dispose" });
    expect(q1.readCurrent().content.title).toBe("Conflicted Board");
    expect(q1.readCurrent().version).toBe(revBefore);
  });

  it("clears stale gone state and updates parentId/projectId when a trashed page is restored via notefable:page-created (Bug 11)", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    let trashed = true;
    const note: NotePage = { ...makePage("p1", "Child", 1), parentId: "old-parent", groupId: "proj-1", projectId: "proj-1" };
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(note)], groups: [] }));
      if (url === "/api/pages/p1" && method === "GET") return Promise.resolve(jsonResponse({ page: note }));
      if (url === "/api/pages/p1" && method === "PATCH") {
        if (trashed) return Promise.resolve(jsonResponse({ error: "Page not found." }, 404));
        const body = JSON.parse(String(init?.body ?? "{}")) as { title: string; version: number };
        return Promise.resolve(jsonResponse({ version: body.version + 1, page: makeSummary({ ...note, title: body.title, parentId: null, groupId: "proj-2", projectId: "proj-2", version: body.version + 1 }) }));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("p1", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Unsaved Draft" });
    expect(await queue.flush()).toBe(false);
    expect(queue.readCurrent().gone).toBe(true);

    // Page is restored from Trash (parent was still in trash -> moved to top level parentId: null, projectId: "proj-2").
    trashed = false;
    const restoredSummary: NotePageSummary = { ...makeSummary(note), parentId: null, groupId: "proj-2", projectId: "proj-2" };
    browser.fakeWindow.dispatchEvent(new CustomEvent("notefable:page-created", { detail: restoredSummary }));
    await settle();

    // Existing list entry must reflect restored parentId & projectId, and queue.gone must be cleared so edits save!
    const listed = hook.current.pages.find((p) => p.id === "p1");
    expect(listed?.parentId).toBeNull();
    expect(listed?.projectId).toBe("proj-2");
    expect(queue.readCurrent().gone).toBe(false);
    expect(await queue.flush()).toBe(true);
    expect(queue.readCurrent()).toMatchObject({ status: "saved", version: 2, dirty: false });
  });

  it("never saves a conflicted subpage copy into the new account's root before call, during flush, or on 404 parent retry", async () => {
    for (const phase of ["before-call", "during-flush", "before-404-retry"] as const) {
      const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
      const subpage: NotePage = { ...makePage("subA", "Private Child", 1), parentId: "parentA" };
      const serverConflict: NotePage = { ...subpage, title: "Server Child", version: 2 };
      const postBodies: Array<Record<string, unknown>> = [];
      const flushGate = deferred<boolean>();
      const firstPost = deferred<Response>();

      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(subpage)], groups: [] }));
        if (url === "/api/pages/subA" && method === "GET") return Promise.resolve(jsonResponse({ page: subpage }));
        if (url === "/api/pages/subA" && method === "PATCH") return Promise.resolve(jsonResponse({ error: "Conflict", page: serverConflict }, 409));
        if (url === "/api/pages" && method === "POST") {
          postBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          if (phase === "before-404-retry") return firstPost.promise;
          return Promise.resolve(jsonResponse({ page: { ...subpage, id: "leaked", parentId: null, version: 0 } }, 201));
        }
        return Promise.reject(new Error(`unexpected ${method} ${url}`));
      }));

      const hook = hookRuntime.mount(() => useNotePages(true));
      await settle();
      await hook.current.select("subA", "push");
      await settle();
      const q = hook.current.active!;
      q.edit({ ...q.readCurrent().content, title: "Private Conflicted Draft" });
      expect(await q.flush()).toBe(false);
      expect(q.readCurrent().status).toBe("conflict");

      let offFlusher: (() => void) | undefined;
      if (phase === "before-call") {
        // Another tab switched accounts before storage event even arrived in this tab.
        browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, `switch-${phase}`);
        await hook.current.create(true);
        expect(postBodies).toHaveLength(0);
      } else if (phase === "during-flush") {
        offFlusher = registerCanvasFlusher(() => flushGate.promise, () => false, "subA");
        const copying = hook.current.create(true);
        await settle();
        browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, `switch-${phase}`);
        browser.fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
        flushGate.resolve(true);
        await copying;
        expect(postBodies).toHaveLength(0);
      } else {
        const copying = hook.current.create(true);
        await settle();
        expect(postBodies).toHaveLength(1);
        expect(postBodies[0].parentId).toBe("parentA");
        // Cookie switched to B while first POST was in flight -> server returned 404 for parentA.
        // Must NOT retry POST with parentId: null into B's root!
        browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, `switch-${phase}`);
        firstPost.resolve(jsonResponse({ error: "Parent page not found." }, 404));
        await copying;
        expect(postBodies).toHaveLength(1);
      }
      offFlusher?.();
      hookRuntime.reset();
    }
  });

  it("keeps conflict copy at root when the page list explicitly has parentId: null instead of falling back to stale queue.page.parentId", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const child: NotePage = { ...makePage("child1", "Private Note", 1), parentId: "public-shared-parent" };
    const serverConflict: NotePage = { ...child, title: "Server Note", version: 2 };
    const postBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(child)], groups: [] }));
      if (url === "/api/pages/child1" && method === "GET") return Promise.resolve(jsonResponse({ page: child }));
      if (url === "/api/pages/child1/parent" && method === "PUT") {
        return Promise.resolve(jsonResponse({ pages: [{ ...makeSummary(child), parentId: null }] }));
      }
      if (url === "/api/pages/child1" && method === "PATCH") {
        return Promise.resolve(jsonResponse({ error: "Conflict", page: serverConflict }, 409));
      }
      if (url === "/api/pages" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postBodies.push(body);
        return Promise.resolve(jsonResponse({ page: { ...child, id: "copy-root", title: String(body.title), parentId: null, version: 0 } }, 201));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("child1", "push");
    await settle();

    // Move the page to root -> list entry now explicitly has parentId: null while queue.page.parentId is still "public-shared-parent".
    await hook.current.moveToPage("child1", null);
    await settle();
    expect(hook.current.pages.find((p) => p.id === "child1")?.parentId).toBeNull();

    // Trigger conflict and save as new page -> MUST save at root, NEVER back under "public-shared-parent"!
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Secret Draft" });
    expect(await queue.flush()).toBe(false);
    expect(queue.readCurrent().status).toBe("conflict");

    await hook.current.create(true);
    await settle();
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0].parentId).toBeUndefined();
  });

  it("flushes pending canvas strokes to localStorage on cross-tab switch without leaking to B, and isolates late responses and leave saves", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const boardA: NotePage = {
      ...makePage("wbA", "Board A", 1),
      kind: "whiteboard",
      data: { elements: [{ id: "e1", type: "rectangle" }] } as unknown as NotePage["data"],
    };
    const noteB = makePage("noteB", "Note B", 1);
    const latePatch = deferred<Response>();
    const lateSelect = deferred<Response>();
    const patchCalls: Array<{ url: string; account: string }> = [];
    let account: "A" | "B" = "A";

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") {
        return Promise.resolve(jsonResponse({ pages: [makeSummary(account === "A" ? boardA : noteB)], groups: [] }));
      }
      if (url === "/api/pages/wbA" && method === "GET") {
        return account === "A"
          ? Promise.resolve(jsonResponse({ page: boardA }))
          : Promise.resolve(jsonResponse({ error: "Page not found." }, 404));
      }
      if (url === "/api/pages/slowA" && method === "GET") return lateSelect.promise;
      if (url === "/api/pages/noteB" && method === "GET") return Promise.resolve(jsonResponse({ page: noteB }));
      if (url === "/api/pages/wbA" && method === "PATCH") {
        patchCalls.push({ url, account });
        return latePatch.promise;
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("wbA", "push");
    await settle();
    const queueA = hook.current.active!;
    // Register a pending 400ms whiteboard stroke that has not yet called queue.edit().
    const pendingCanvasData = { elements: [{ id: "e1", type: "rectangle" }, { id: "e2", type: "text", text: "Private stroke A" }] } as unknown as NotePage["data"];
    let flushedPending = false;
    const offCanvas = registerCanvasFlusher(
      () => true,
      () => {
        if (!flushedPending) {
          flushedPending = true;
          queueA.edit({ ...queueA.readCurrent().content, data: pendingCanvasData });
        }
        return false;
      },
      "wbA",
    );
    // Start a slow select of another A page as well.
    const slowOpen = hook.current.select("slowA", "push");
    await flushMicrotasks();

    // Cross-tab switch to B: pending canvas stroke is persisted into localStorage for A, old state exits, B loads Note B.
    account = "B";
    browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, "B");
    browser.fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    expect(flushedPending).toBe(true);
    expect(browser.storage.get(CANVAS_DRAFT_PREFIX + "wbA")).toContain("Private stroke A");
    hook.rerender();
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.pages).toEqual([]);
    await settle();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["noteB"]);

    // Pagehide / visibilitychange / online under B must NEVER dispatch a leave-save or PATCH for A's whiteboard.
    browser.setDocumentVisibility("hidden");
    browser.fakeWindow.dispatchEvent(new Event("pagehide"));
    browser.fakeWindow.dispatchEvent(new Event("online"));
    await settle();
    expect(patchCalls).toEqual([]);

    // Late resolution of A's slow select & late PATCH must not pollute B.
    lateSelect.resolve(jsonResponse({ page: makePage("slowA", "Stale Slow A", 1) }));
    latePatch.resolve(jsonResponse({ version: 2, page: makeSummary({ ...boardA, version: 2 }) }));
    await slowOpen;
    await settle();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["noteB"]);
    expect(hook.current.activeId).toBeNull();

    // Even if B opens A's old page id and gets 404, A's local draft stays preserved in localStorage!
    expect(await hook.current.select("wbA", "none")).toBe(false);
    expect(browser.storage.get(CANVAS_DRAFT_PREFIX + "wbA")).toContain("Private stroke A");

    offCanvas();
    // Switching back to A lets A recover the flushed canvas draft cleanly.
    account = "A";
    browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, "A-again");
    browser.fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    await settle();
    expect(hook.current.pages.map((p) => p.id)).toEqual(["wbA"]);
    await hook.current.select("wbA", "push");
    await settle();
    expect(JSON.stringify(hook.current.active?.readCurrent().content.data)).toContain("Private stroke A");
  });

  it("clears visited workspace silently when returning to Chat view before cross-tab switch, then loads cleanly when re-entering Workspace", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app");
    const pageA = makePage("pageA", "Page A", 1);
    const pageB = makePage("pageB", "Page B", 1);
    let listCalls = 0;
    let account: "A" | "B" = "A";

    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") {
        listCalls += 1;
        return Promise.resolve(jsonResponse({ pages: [makeSummary(account === "A" ? pageA : pageB)], groups: [] }));
      }
      if (url === "/api/pages/pageA") return Promise.resolve(jsonResponse({ page: pageA }));
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    let enabled = true;
    const hook = hookRuntime.mount(() => useNotePages(enabled));
    await settle();
    await hook.current.select("pageA", "none");
    await settle();
    expect(hook.current.activeId).toBe("pageA");

    // User switches back to Chat view (enabled=false), then another tab switches to Account B.
    enabled = false;
    hook.rerender();
    await settle();
    account = "B";
    browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, "B");
    browser.fakeWindow.dispatchEvent(Object.assign(new Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    await settle();
    expect(hook.current.pages).toEqual([]);
    expect(hook.current.activeId).toBeNull();
    expect(hook.current.active).toBeUndefined();
    // Must not eagerly fetch /api/pages while still in Chat view.
    expect(listCalls).toBe(1);

    // Entering Workspace later loads Account B's list cleanly.
    enabled = true;
    hook.rerender();
    await settle();
    expect(listCalls).toBe(2);
    expect(hook.current.pages.map((p) => p.id)).toEqual(["pageB"]);
  });

  it("blocks stale account A mutations and loadLatest during the pre-storage-event identity switch window", async () => {
    const browser = createFakeBrowser("https://app.notefable.com/app?view=pages");
    const pageA = makePage("pageA", "Page A", 1);
    const conflictPage = { ...pageA, title: "Server A", version: 2 };
    const writes: string[] = [];

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/pageA" && method === "GET") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/pageA" && method === "PATCH") return Promise.resolve(jsonResponse({ error: "Conflict", page: conflictPage }, 409));
      writes.push(`${method} ${url}`);
      return Promise.resolve(jsonResponse({ ok: true }));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("pageA", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Conflicted Draft A" });
    expect(await queue.flush()).toBe(false);
    expect(queue.readCurrent().status).toBe("conflict");

    // Another tab switches accounts (updates storage marker) before storage event arrives in this tab.
    browser.storage.set(IDENTITY_CHANGE_STORAGE_KEY, "pre-event-switch-B");

    expect(await hook.current.moveNote("pageA", "projB")).toBeNull();
    expect(await hook.current.moveToPage("pageA", "parentB")).toBeNull();
    expect(await hook.current.renamePage("pageA", "Hijacked")).toBeNull();
    expect(await hook.current.changeIcon("pageA", "🔥")).toBeNull();
    expect(await hook.current.reorder({ id: "pageA", targetId: "pageB", after: false })).toBe(false);
    expect(await hook.current.remove("pageA")).toBe(false);
    expect(await hook.current.duplicate("pageA")).toBe(false);
    await hook.current.loadLatest();
    expect(writes).toEqual([]);
    // Must not overwrite A's conflicted draft during stale loadLatest either.
    expect(queue.readCurrent().content.title).toBe("Conflicted Draft A");
  });

  it("aborts conflict copy if source queue generation changes while awaiting canvas flush", async () => {
    createFakeBrowser("https://app.notefable.com/app?view=pages");
    const pageA: NotePage = { ...makePage("subA", "Child A", 1), parentId: "parentA" };
    const conflictPage: NotePage = { ...pageA, title: "Server A", version: 2 };
    const postBodies: unknown[] = [];
    const flushGate = deferred<boolean>();

    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/pages" && method === "GET") return Promise.resolve(jsonResponse({ pages: [makeSummary(pageA)], groups: [] }));
      if (url === "/api/pages/subA" && method === "GET") return Promise.resolve(jsonResponse({ page: pageA }));
      if (url === "/api/pages/subA" && method === "PATCH") return Promise.resolve(jsonResponse({ error: "Conflict", page: conflictPage }, 409));
      if (url === "/api/pages" && method === "POST") {
        postBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return Promise.resolve(jsonResponse({ page: { ...pageA, id: "unexpected-copy", version: 0 } }, 201));
      }
      return Promise.reject(new Error(`unexpected ${method} ${url}`));
    }));

    const hook = hookRuntime.mount(() => useNotePages(true));
    await settle();
    await hook.current.select("subA", "push");
    await settle();
    const queue = hook.current.active!;
    queue.edit({ ...queue.readCurrent().content, title: "Conflicted Draft" });
    expect(await queue.flush()).toBe(false);
    expect(queue.readCurrent().status).toBe("conflict");

    const offFlusher = registerCanvasFlusher(() => flushGate.promise, () => false, "subA");
    const copying = hook.current.create(true);
    await settle();
    // Source queue is replaced/trashed while flushCanvasEditors is still pending.
    window.dispatchEvent(new CustomEvent(PAGES_TRASHED_EVENT, { detail: { ids: ["subA"] } }));
    flushGate.resolve(true);
    await copying;
    offFlusher();
    expect(postBodies).toHaveLength(0);
  });
});
