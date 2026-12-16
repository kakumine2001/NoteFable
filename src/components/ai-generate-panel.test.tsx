import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ states: [] as unknown[], effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
    useId: () => "ai-gen-test-id",
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      const value = hooks.states.length ? hooks.states.shift() : typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [value, vi.fn()];
    },
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string, vars?: Record<string, unknown>) =>
    key.replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match)),
}));
vi.mock("@/lib/account-store", () => ({
  useAccount: () => ({ account: { configured: true, billing: true, user: null } }),
}));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: vi.fn() }));
const bridge = vi.hoisted(() => ({ canOpen: true, canShowAiGenerate: false, canShowUsageLimit: false, canShowStorageLimit: false, posted: [] as unknown[] }));
vi.mock("@/lib/native-bridge", () => ({
  nativeCanOpenPage: () => bridge.canOpen,
  nativeCanShowAiGenerate: () => bridge.canShowAiGenerate,
  nativeCanShowUsageLimit: () => bridge.canShowUsageLimit,
  nativeCanShowStorageLimit: () => bridge.canShowStorageLimit,
  postToNative: (message: unknown) => { bridge.posted.push(message); return true; },
}));

import { AiGenerateHost, WorkspaceAiEntry } from "./ai-generate-panel";
import { preloadAiCreationDialogs } from "@/lib/lazy-dialogs";
import {
  closeAiGenerate,
  getAiGenerate,
  openAiGenerate,
  resetAiGenerate,
  retryAiGenerateLoad,
  startOverAiGenerate,
  submitAiGenerate,
  updateAiGenerateDraft,
} from "@/lib/ai-generate-jobs";
import { fetchWorkspacePageList, resetWorkspacePageListForTests } from "@/lib/workspace-page-list";

type AnyElement = ReactElement<Record<string, unknown>>;

function elements(node: ReactNode): AnyElement[] {
  const found: AnyElement[] = [];
  const visit = (item: ReactNode) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) { item.forEach(visit); return; }
    const el = item as AnyElement;
    found.push(el);
    visit(el.props?.children as ReactNode);
  };
  visit(node);
  return found;
}
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  return textOf((node as AnyElement).props?.children as ReactNode);
}
const names = (tree: ReactNode) => elements(tree).map((el) => (typeof el.type === "function" ? el.type.name : ""));

function renderHost(embedded = false) {
  const host = AiGenerateHost({ embedded, kinds: ["note", "whiteboard", "slides"] }) as AnyElement | null;
  if (!host) return null;
  hooks.states = [];
  hooks.effects = [];
  const lazy = (host.type as (props: unknown) => AnyElement | null)(host.props);
  if (!lazy) return null;
  hooks.states = [];
  hooks.effects = [];
  return (lazy.type as (props: unknown) => ReactNode)(lazy.props);
}

const storage = new Map<string, string>();
const fetchMock = vi.fn();

beforeEach(async () => {
  hooks.states = [];
  hooks.effects = [];
  bridge.canOpen = true;
  bridge.canShowAiGenerate = false;
  bridge.canShowUsageLimit = false;
  bridge.canShowStorageLimit = false;
  bridge.posted = [];
  storage.clear();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", {
    dispatchEvent: vi.fn(),
    matchMedia: () => ({ matches: false }),
  });
  vi.stubGlobal("localStorage", {
    get length() { return storage.size; },
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  await preloadAiCreationDialogs();
  resetAiGenerate();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const limitResponse = () => Response.json({ error: "Limit reached", code: "usage_limit", tier: "guest" }, { status: 429 });

async function openWithScope(entry: Parameters<typeof openAiGenerate>[0] = {}, scope = "scope-1", result?: Response | Error, signedIn = false) {
  fetchMock.mockResolvedValueOnce(Response.json({ scope, signedIn }));
  if (result instanceof Error) fetchMock.mockRejectedValueOnce(result);
  else if (result) fetchMock.mockResolvedValueOnce(result);
  openAiGenerate(entry);
  await flushMicrotasks();
  if (result) await flushMicrotasks();
}

async function rejectEmbeddedDraft() {
  Object.assign(window, { localStorage });
  await openWithScope({ kind: "note", prompt: "Optics" });
  fetchMock.mockResolvedValueOnce(limitResponse());
  await submitAiGenerate({ embedded: true });
  expect(getAiGenerate()).toMatchObject({ job: { state: "error", limit: { tier: "guest" } } });
  return JSON.parse(fetchMock.mock.calls[1][1].body).clientRequestId;
}

describe("AiGenerateHost & ai-generate-jobs", () => {
  it.each(["memory", "reload"])("keeps the outline active when the next prompt is submitted a second time (%s)", async (source) => {
    const second = { kind: "note" as const, prompt: "Waiting", autoStart: true };
    await openWithScope({ kind: "slides", prompt: "First" });
    const held = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(held.promise);
    const sending = submitAiGenerate();
    closeAiGenerate();
    await openWithScope(second);
    const outline = { title: "Preserve me", slides: [{ title: "First", points: [] }] };
    held.resolve(Response.json({ outline }));
    await sending;
    closeAiGenerate();
    if (source === "reload") resetAiGenerate();
    await openWithScope({ kind: "note" });
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "slides", slidesOutline: outline, prompt: "First" } });
    closeAiGenerate();
    await openWithScope(second);
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "slides", slidesOutline: outline, prompt: "First" } });
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
    startOverAiGenerate();
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: second.prompt }, job: { state: "idle" } });
  });

  it("does not remove independent or replaced disk records on a late success in another tab", async () => {
    await openWithScope({ kind: "note", prompt: "Tab A" });
    const held = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(held.promise);
    const sending = submitAiGenerate();
    closeAiGenerate();
    const primary = "notefable:ai-generate:v1:scope-1:root";
    const waiting = "notefable:ai-generate:v1:scope-1:waiting:root";
    const elsewhere = { ...JSON.parse(storage.get(primary)!), prompt: "Tab B" };
    storage.set(primary, JSON.stringify(elsewhere));
    storage.set(waiting, JSON.stringify({ ...elsewhere, prompt: "Tab B queued" }));
    held.resolve(Response.json({ page: { id: "done" } }));
    await sending;
    expect(storage.get(primary)).toContain("Tab B");
    expect(storage.get(waiting)).toContain("Tab B queued");
  });
  it("keeps the completed deck and its image controls on a kind-only reopen", async () => {
    const images = await import("@/lib/slides-image-jobs-client");
    const working = vi.spyOn(images, "isSlideImageJobWorkingOnUse").mockImplementation(id => id === "deck");
    try {
      const outline = { title: "Slides", slides: [{ title: "First", points: ["Point"] }] };
      await openWithScope({ kind: "slides", prompt: "Outline", autoStart: true }, "scope-1", Response.json({ outline }));
      fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "deck", title: "Slides" } }));
      await submitAiGenerate();
      closeAiGenerate();
      await openWithScope({ kind: "slides" });
      expect(getAiGenerate()).toMatchObject({ job: { state: "done", page: { id: "deck" } } });
    } finally { working.mockRestore(); }
  });

  it.each(["review", "retry", "restart"])("retains the earlier request while the next prompt waits (%s)", async (path) => {
    const first = { kind: "slides" as const, prompt: "First outline" };
    const second = { kind: "note" as const, prompt: "Next note" };
    const held = Promise.withResolvers<Response>();
    await openWithScope(first);
    fetchMock.mockReturnValueOnce(held.promise);
    const saving = submitAiGenerate();
    const original = JSON.parse(fetchMock.mock.calls[1][1].body);
    closeAiGenerate();
    await openWithScope({ ...second, autoStart: true, openId: "opening-next" });
    if (path === "restart") {
      resetAiGenerate();
      await openWithScope();
    }
    const outline = { title: "First outline", slides: [{ title: "Physics", points: ["Introduction"] }] };
    held.resolve(path === "review" ? Response.json({ outline }) : Response.json({}, { status: 503 }));
    await saving;
    if (path !== "review") {
      expect(getAiGenerate()).toMatchObject({
        draft: { ...first, request: { clientRequestId: original.clientRequestId } },
        job: { state: path === "retry" ? "error" : "idle" },
      });
      fetchMock.mockResolvedValueOnce(Response.json({ outline }));
      await submitAiGenerate();
      expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body).clientRequestId).toBe(original.clientRequestId);
    }
    expect(getAiGenerate()).toMatchObject({ draft: { ...first, slidesStep: "outline", slidesOutline: outline } });
    fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "slides" } }));
    await submitAiGenerate();
    expect(getAiGenerate()).toMatchObject({ draft: second, job: { state: "idle" } });
    expect(fetchMock.mock.calls.filter(([path, init]) => init.method === "POST" && path === "/api/pages/generate")).toHaveLength(0);
  });

  it.each(["reset", "submit"])("retires the waiting slot after a failed promotion write and explicit %s", async (action) => {
    await openWithScope({ kind: "note", prompt: "First" });
    const held = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(held.promise);
    const saving = submitAiGenerate();
    closeAiGenerate();
    await openWithScope({ kind: "whiteboard", prompt: "Second", openId: "waiting-1" });
    const blocked = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    held.resolve(Response.json({ page: { id: "one" } }));
    await saving;
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Second" } });
    if (action === "reset") startOverAiGenerate();
    else {
      fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "two" } }));
      await submitAiGenerate();
    }
    blocked.mockRestore();
    resetAiGenerate();
    await openWithScope();
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "" } });
  });

  it("compares a newer guest handoff with an older rejected member draft", async () => {
    Object.assign(window, { localStorage });
    await openWithScope({ kind: "note", prompt: "Old member" }, "member", undefined, true);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Limit", code: "usage_limit", tier: "member" }, { status: 429 }));
    await submitAiGenerate({ embedded: true });
    resetAiGenerate();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    await rejectEmbeddedDraft();
    resetAiGenerate();
    await openWithScope({}, "member", undefined, true);
    clock.mockRestore();
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Optics" }, job: { state: "idle" } });
  });
  it("never adopts a member's rejected prompt in another account or destination", async () => {
    Object.assign(window, { localStorage });
    await openWithScope({ kind: "note", groupId: "private", prompt: "Confidential" }, "account-a", undefined, true);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "Limit", code: "usage_limit", tier: "member" }, { status: 429 }));
    await submitAiGenerate({ embedded: true });
    expect(getAiGenerate()).toMatchObject({ job: { state: "error" } });
    for (const [owner, groupId] of [["account-b", "private"], ["account-a", "another"], ["account-b", "private"]]) {
      resetAiGenerate();
      await openWithScope({ groupId }, owner, undefined, true);
      expect(getAiGenerate()).toMatchObject({ draft: { prompt: "", notes: [], slidesOutline: null } });
    }
    resetAiGenerate();
    await openWithScope({ groupId: "private" }, "account-a", undefined, true);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Confidential" } });
  });

  it("retains a guest handoff through failed retries and unrelated destinations, only for sign-in", async () => {
    await rejectEmbeddedDraft();
    fetchMock.mockRejectedValueOnce(new TypeError("Interrupted"));
    await submitAiGenerate({ embedded: true });
    resetAiGenerate();
    await openWithScope({ groupId: "elsewhere" }, "member", undefined, true);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "" } });
    resetAiGenerate();
    await openWithScope({}, "second-guest");
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "" } });
    resetAiGenerate();
    await openWithScope({}, "member", undefined, true);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Optics" }, job: { state: "idle" } });
    resetAiGenerate();
    await openWithScope({}, "another-member", undefined, true);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "" } });
  });

  it("opens editable Options for a prompt whose previous job completed in the background", async () => {
    const slow = Promise.withResolvers<Response>();
    const entry = { kind: "note" as const, prompt: "Optics" };
    await openWithScope(entry);
    fetchMock.mockReturnValueOnce(slow.promise);
    const sending = submitAiGenerate();
    closeAiGenerate();
    slow.resolve(Response.json({ page: { id: "finished" } }));
    await sending;
    await openWithScope(entry);
    expect(getAiGenerate()).toMatchObject({ draft: entry, job: { state: "idle" } });
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });

  it("keeps a second native input recoverable while the prior job completes", async () => {
    bridge.canShowAiGenerate = true;
    const slow = Promise.withResolvers<Response>();
    await openWithScope({ kind: "note", prompt: "First" });
    fetchMock.mockReturnValueOnce(slow.promise);
    const sending = submitAiGenerate();
    closeAiGenerate();
    const entry = { kind: "whiteboard" as const, prompt: "Second" };
    await openWithScope({ ...entry, autoStart: true, openId: "new-opening" });
    const ready = { type: "aiGenerateReady", openId: "new-opening" };
    if (bridge.posted.some((value) => (value as { type: string }).type === ready.type)) {
      expect([...storage.values()].some(raw => JSON.parse(raw).prompt === entry.prompt)).toBe(true);
    }
    slow.resolve(Response.json({ page: { id: "first-page" } }));
    await sending;
    expect(getAiGenerate()).toMatchObject({ draft: entry, job: { state: "idle" } });
    expect(bridge.posted).toContainEqual(ready);
    resetAiGenerate();
    await openWithScope();
    expect(getAiGenerate()).toMatchObject({ draft: entry });
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });

  it("lets an interrupted opening recover over untouched default options", async () => {
    await openWithScope({ openId: "only-kind", kind: "note" });
    resetAiGenerate();
    const fallback = { kind: "slides" as const, prompt: "Typed before the load" };
    await openWithScope({ openId: "fresh-opening", fallback });
    expect(getAiGenerate()).toMatchObject({ draft: fallback, job: { state: "idle" } });
  });

  it("retires the original native input after Start over even with full storage", async () => {
    bridge.canShowAiGenerate = true;
    const save = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
    await openWithScope({ openId: "erase-open", prompt: "Erase" });
    expect(bridge.posted).toEqual([]);
    startOverAiGenerate();
    expect(bridge.posted).toEqual([{ type: "aiGenerateReady", openId: "erase-open" }]);
    save.mockRestore();
  });
  it("recovers an interrupted native opening once without generating or overriding a later edit", async () => {
    bridge.canShowAiGenerate = true;
    const openId = "opening-1";
    const fallback = { kind: "slides" as const, prompt: "Prepared on the phone" };
    const held = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(held.promise);
    openAiGenerate({ openId, ...fallback, autoStart: true });
    expect(bridge.posted).toEqual([]);
    expect(storage.size).toBe(0);
    resetAiGenerate();
    await openWithScope({ openId, fallback });
    expect(getAiGenerate()).toMatchObject({ phase: "ready", draft: fallback, job: { state: "idle" } });
    expect(bridge.posted).toEqual([{ type: "aiGenerateReady", openId }]);
    expect(storage.size).toBe(1);
    held.resolve(Response.json({ scope: "stale-owner" }));
    await flushMicrotasks();
    updateAiGenerateDraft(draft => ({ ...draft, kind: "whiteboard", prompt: "Newer edit" }));
    resetAiGenerate();
    await openWithScope({ openId, fallback });
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "whiteboard", prompt: "Newer edit" } });
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  });

  it("does not release the phone's fallback on a scope or disk failure", async () => {
    bridge.canShowAiGenerate = true;
    const openId = "opening-2";
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    openAiGenerate({ openId, kind: "note", prompt: "Important", autoStart: true });
    await flushMicrotasks();
    expect(bridge.posted).toEqual([]);
    const save = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "me" }));
    retryAiGenerateLoad();
    await flushMicrotasks();
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "note", prompt: "Important" }, job: { state: "idle" } });
    expect(bridge.posted).toEqual([]);
    save.mockRestore();
    updateAiGenerateDraft(draft => ({ ...draft, prompt: "Written to disk" }));
    expect(bridge.posted).toEqual([{ type: "aiGenerateReady", openId }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each(["memory", "storage"])("requires confirmation before using an edited slides outline from %s", async (source) => {
    const entry = { kind: "slides", prompt: "Our planets", autoStart: true } as const;
    const outline = { title: "Planets", slides: [{ title: "Earth", points: ["Water"] }] };
    await openWithScope(entry, "scope-1", Response.json({ outline }));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/pages/generate", "/api/pages/slides/outline"]);
    const edited = { ...outline, title: "Our planet" };
    updateAiGenerateDraft((draft) => ({ ...draft, slidesOutline: edited }));
    closeAiGenerate();
    if (source === "storage") resetAiGenerate();

    fetchMock.mockClear();
    await openWithScope({ ...entry, prompt: source === "memory" ? entry.prompt : "Our\nplanets" });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/pages/generate"]);
    expect(getAiGenerate()).toMatchObject({
      draft: { slidesStep: "outline", slidesOutline: edited }, job: { state: "idle" },
    });
    fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "deck" } }));
    await submitAiGenerate({ stageOverride: "slides-deck" });
    expect(fetchMock.mock.calls[1][0]).toBe("/api/pages/slides/deck");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).outline).toEqual(edited);
  });

  it.each(["note", "whiteboard", "slides"] as const)("keeps the %s request ID for explicit retry only", async (kind) => {
    const entry = { kind, prompt: "Optics", autoStart: true };
    await openWithScope(entry, "scope-1", new TypeError("Lost response"));
    const original = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(original.clientRequestId).toEqual(expect.any(String));
    if (kind === "slides") expect(original.source).toEqual({ type: "topic", topic: entry.prompt });
    else expect(original).toMatchObject({ kind, prompt: entry.prompt });
    closeAiGenerate();
    if (kind === "whiteboard") resetAiGenerate();

    fetchMock.mockClear();
    await openWithScope(entry);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getAiGenerate()).toMatchObject({ job: { state: "idle" }, draft: { request: { clientRequestId: original.clientRequestId } } });
    fetchMock.mockResolvedValueOnce(Response.json(kind === "slides"
      ? { outline: { title: "Optics", slides: [{ title: "Lenses", points: [] }] } }
      : { page: { id: "page" } }));
    await submitAiGenerate();
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual(original);
  });

  it.each(["start over", "successful retry"])("does not restore a rejected copy after %s", async (action) => {
    await rejectEmbeddedDraft();
    if (action === "start over") startOverAiGenerate();
    else {
      fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "new-page" } }));
      await submitAiGenerate({ embedded: true });
    }
    resetAiGenerate();
    await openWithScope();
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "" }, job: { state: "idle" } });
  });

  it.each(["scope-1", "signed-in"])("keeps later edits when a rejected WebView draft reopens in %s", async (scope) => {
    const requestId = await rejectEmbeddedDraft();
    updateAiGenerateDraft((draft) => ({ ...draft, kind: "slides", prompt: "Earth" }));
    resetAiGenerate();

    await openWithScope({}, scope, undefined, scope === "signed-in");
    expect(getAiGenerate()).toMatchObject({
      draft: { kind: "slides", prompt: "Earth", request: { clientRequestId: requestId } }, job: { state: "idle" },
    });
  });

  it.each(["note", "slides"] as const)("does not replay an earlier %s request over a later edit", async (kind) => {
    const entry = { kind, prompt: "Optics\nand lenses", autoStart: true };
    await openWithScope(entry, "scope-1", new TypeError("Lost response"));
    updateAiGenerateDraft((draft) => ({ ...draft, kind: "whiteboard", prompt: "Lenses" }));
    resetAiGenerate();
    await openWithScope(entry);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "whiteboard", prompt: "Lenses" }, job: { state: "idle" } });
  });

  it("keeps a native one-click draft across sign-in and a second WebView restart without resending", async () => {
    bridge.canShowAiGenerate = true;
    Object.assign(window, { localStorage });
    const { parseAiGenerateRequest } = await vi.importActual<typeof import("@/lib/native-bridge")>("@/lib/native-bridge");
    const command = parseAiGenerateRequest({ action: "open", kind: "whiteboard", prompt: "Optics", autoStart: true });
    if (command?.action !== "open") throw new Error("Bad native request");
    await openWithScope({ ...command, model: "test" }, "guest", limitResponse());
    expect(getAiGenerate()).toMatchObject({ job: { state: "error", limit: { tier: "guest" } } });
    const requestId = JSON.parse(fetchMock.mock.calls[1][1].body).clientRequestId;
    for (let i = 0; i < 2; i++) {
      resetAiGenerate();
      await openWithScope({ model: "test" }, "member", undefined, true);
      expect(getAiGenerate()).toMatchObject({
        draft: { kind: "whiteboard", prompt: "Optics", request: { clientRequestId: requestId } }, job: { state: "idle" },
      });
    }
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });

  it("only retries loading after an entry launch fails, keeping the new prompt for confirmation", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Offline"));
    openAiGenerate({ kind: "note", prompt: "Study guide", autoStart: true });
    await flushMicrotasks();
    expect(getAiGenerate()?.phase).toBe("failed");
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    retryAiGenerateLoad();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Study guide" }, job: { state: "idle" } });
    fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "note" } }));
    await submitAiGenerate();
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toMatchObject({ kind: "note", prompt: "Study guide" });
  });

  it("requires confirmation before attaching notes from a previous draft to new input", async () => {
    const notes = [{ id: "n1", title: "Journal", icon: null }];
    await openWithScope({ kind: "note" });
    updateAiGenerateDraft((draft) => ({ ...draft, notes }));
    resetAiGenerate();
    await openWithScope({ kind: "note", prompt: "Study guide", autoStart: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAiGenerate()).toMatchObject({ draft: { prompt: "Study guide", notes }, job: { state: "idle" } });
    const flush = vi.fn(async () => true);
    fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "page" } }));
    await submitAiGenerate({ flush });
    expect(flush).toHaveBeenCalledWith(["n1"]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).noteIds).toEqual(["n1"]);
  });

  it("never infers permission to send from a restored prompt, but sends a distinct new prompt once", async () => {
    await openWithScope({ kind: "whiteboard", prompt: "Old topic" });
    closeAiGenerate();
    resetAiGenerate();
    await openWithScope({ autoStart: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAiGenerate()).toMatchObject({ draft: { kind: "whiteboard", prompt: "Old topic" } });
    closeAiGenerate();

    fetchMock.mockImplementation(async (_url, init) => init.method === "POST"
      ? Response.json({ page: { id: "page" } }) : Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "note", prompt: "New topic", autoStart: true });
    await flushMicrotasks();
    const posts = fetchMock.mock.calls.filter(([, init]) => init.method === "POST");
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0][1].body)).toMatchObject({ kind: "note", prompt: "New topic" });
  });

  it("opens unified panel in Note -> Whiteboard -> Slides order with zero Sparkles icons", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "whiteboard", prompt: "Map photosynthesis" });
    await flushMicrotasks();

    const tree = renderHost();
    expect(tree).not.toBeNull();
    expect(names(tree)).not.toContain("Sparkles");
    const compose = elements(tree).find((el) => typeof el.type === "function" && el.type.name === "ComposeView")!;
    const body = (compose.type as (props: unknown) => ReactNode)(compose.props);
    expect(textOf(body)).toContain("Drawings, diagrams, and boards");
    expect(elements(body).some((el) => el.type === "select")).toBe(false);
    expect(elements(body).find((el) => el.type === "textarea")?.props.placeholder).toContain("What should AI draw or organize");
    const options = elements(body).find((el) => el.props.className === "ai-gen-options-grid is-single")!;
    expect(names(options).filter(Boolean)).toEqual(["LanguageSelect"]);

    const view = getAiGenerate();
    expect(view?.phase).toBe("ready");
    if (view?.phase === "ready") {
      expect(view.draft.kind).toBe("whiteboard");
      expect(view.draft.prompt).toBe("Map photosynthesis");
    }

    // Switching kind keeps the typed prompt intact.
    updateAiGenerateDraft((draft) => ({ ...draft, kind: "slides" }));
    const afterSwitch = getAiGenerate();
    expect(afterSwitch?.phase === "ready" && afterSwitch.draft.prompt).toBe("Map photosynthesis");
  });

  it("sends a freeform whiteboard request without a structure preference", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "whiteboard", prompt: "Draw a person" });
    await flushMicrotasks();
    fetchMock.mockResolvedValueOnce(Response.json({ page: { id: "cwb1", kind: "whiteboard", title: "Person" } }, { status: 201 }));
    await submitAiGenerate();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/pages/generate");
    const payload = JSON.parse(init.body);
    expect(payload).toMatchObject({ kind: "whiteboard", prompt: "Draw a person", language: "auto" });
    expect(payload).not.toHaveProperty("whiteboardStructure");
  });

  it("generates a note via /api/pages/generate and prevents duplicate submit while working", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "note", prompt: "Study guide for optics" });
    await flushMicrotasks();

    let resolvePost!: (res: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePost = resolve; }));

    const first = submitAiGenerate();
    const second = submitAiGenerate(); // double-submit while working must be ignored
    expect(fetchMock).toHaveBeenCalledTimes(2); // 1 GET scope + 1 POST generate

    resolvePost(Response.json({ page: { id: "cnote1", kind: "note", title: "Optics Guide" } }, { status: 201 }));
    await Promise.all([first, second]);

    const view = getAiGenerate();
    expect(view?.phase).toBe("ready");
    if (view?.phase === "ready") {
      expect(view.job).toMatchObject({ state: "done", kind: "note", page: { id: "cnote1", title: "Optics Guide" } });
    }
  });

  it("reuses slides outline and deck routes without losing user prompt text", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "slides", prompt: "Solar system exploration" });
    await flushMicrotasks();

    fetchMock.mockResolvedValueOnce(Response.json({
      outline: { title: "Solar System", slides: [{ title: "Inner Planets", points: ["Mercury to Mars"] }] },
    }));
    await submitAiGenerate();

    const afterOutline = getAiGenerate();
    expect(afterOutline?.phase).toBe("ready");
    if (afterOutline?.phase === "ready") {
      expect(afterOutline.draft.slidesStep).toBe("outline");
      expect(afterOutline.draft.prompt).toBe("Solar system exploration");
      expect(afterOutline.draft.slidesOutline?.title).toBe("Solar System");
    }

    fetchMock.mockResolvedValueOnce(Response.json({
      page: { id: "cslide1", kind: "slides", title: "Solar System" },
    }, { status: 201 }));
    await submitAiGenerate();

    const afterDeck = getAiGenerate();
    expect(afterDeck?.phase).toBe("ready");
    if (afterDeck?.phase === "ready") {
      expect(afterDeck.job).toMatchObject({ state: "done", kind: "slides", page: { id: "cslide1" } });
    }
    closeAiGenerate();
  });

  it("preserves a rejected limit draft kind when reopened without a new prompt", async () => {
    const session = new Map<string, string>();
    const sessionStorageMock = {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => { session.set(key, value); },
      removeItem: (key: string) => { session.delete(key); },
    };
    vi.stubGlobal("sessionStorage", sessionStorageMock);
    (window as unknown as Record<string, unknown>).sessionStorage = sessionStorageMock;
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-1" }));
    openAiGenerate({ kind: "whiteboard", prompt: "TCP handshake" });
    await flushMicrotasks();

    fetchMock.mockResolvedValueOnce(Response.json({ error: "Limit reached", code: "usage_limit", tier: "guest" }, { status: 429 }));
    await submitAiGenerate();

    // Simulate reload / post-sign-in reopen with default kind="note" and no new prompt.
    resetAiGenerate();
    fetchMock.mockResolvedValueOnce(Response.json({ scope: "scope-2", signedIn: true }));
    openAiGenerate({ kind: "note" });
    await flushMicrotasks();

    const recovered = getAiGenerate();
    expect(recovered?.phase).toBe("ready");
    if (recovered?.phase === "ready") {
      expect(recovered.draft.kind).toBe("whiteboard");
      expect(recovered.draft.prompt).toBe("TCP handshake");
    }
  });

  it("renders WorkspaceAiEntry with static locked indicator on a type tab, interactive kind menu under All, honest disabled send, and zero Sparkles icons", () => {
    const onOpen = vi.fn();
    const lockedTree = WorkspaceAiEntry({
      kinds: ["note", "slides", "whiteboard"],
      activeFilter: "whiteboard",
      busy: false,
      onOpen,
    });
    expect(names(lockedTree)).not.toContain("Sparkles");
    const lockedEls = elements(lockedTree);
    expect(lockedEls.find((el) => el.type === "textarea")?.props.placeholder).toBe("Create a whiteboard with AI…");
    expect(lockedEls.filter((el) => el.props.className?.toString().includes("ws-ai-kind-plain")).map((el) => textOf(el).trim())).toEqual(["Whiteboard"]);
    expect(lockedEls.filter((el) => el.props.className?.toString().includes("ws-ai-kind-chip"))).toHaveLength(0);
    expect(lockedEls.find((el) => el.props.className === "ws-ai-send-btn")?.props.disabled).toBe(true);

    // Under All with menu open and text entered: menu lists Note -> Whiteboard -> Slides with current checked, and send is enabled.
    const anchor = { left: 20, right: 120, top: 200, bottom: 236, width: 100, height: 36 } as DOMRect;
    hooks.states = ["slides", "Explain mitosis", { anchor, trigger: {} as HTMLButtonElement, focusLast: false }, false];
    const allTree = WorkspaceAiEntry({
      kinds: ["note", "slides", "whiteboard"],
      activeFilter: null,
      busy: false,
      onOpen,
    });
    const allEls = elements(allTree);
    expect(allEls.find((el) => el.type === "textarea")?.props.placeholder).toBe("Create slides with AI…");
    expect(allEls.find((el) => el.props.className === "ws-ai-send-btn")?.props.disabled).toBe(false);
    const radios = allEls.filter((el) => el.props?.role === "menuitemradio");
    expect(radios.map((el) => textOf(el).trim())).toEqual(["Note", "Whiteboard", "Slides"]);
    expect(radios[2].props["aria-checked"]).toBe(true);
  });

  it("detaches in-flight workspace page list reads on note/whiteboard/slides-deck generation (fulfilled or rejected) but not on slides-outline", async () => {
    vi.stubGlobal("window", {
      dispatchEvent: vi.fn(),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    for (const stage of ["note", "whiteboard", "slides-deck"] as const) {
      for (const outcome of ["ok", "reject"] as const) {
        resetAiGenerate();
        resetWorkspacePageListForTests();
        const listResolvers: ((res: Response) => void)[] = [];
        const kind = stage === "slides-deck" ? "slides" : stage;
        fetchMock.mockImplementation((url: unknown, init?: RequestInit) => {
          if (url === "/api/pages/generate" && (!init?.method || init.method === "GET")) {
            return Promise.resolve(Response.json({ scope: `scope-${stage}-${outcome}` }));
          }
          if (url === "/api/pages" && (!init?.method || init.method === "GET")) {
            return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
          }
          if (url === "/api/pages/slides/outline" && init?.method === "POST") {
            return Promise.resolve(Response.json({
              outline: { title: "Deck", slides: [{ title: "S1", points: ["A"] }, { title: "S2", points: ["B"] }] },
            }));
          }
          if (url === "/api/pages/generate" || url === "/api/pages/slides/deck") {
            if (outcome === "ok") {
              return Promise.resolve(Response.json({
                page: { id: `p-${stage}`, kind, title: "Generated", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" },
              }, { status: 201 }));
            }
            return Promise.reject(new TypeError("Connection lost"));
          }
          return Promise.reject(new Error(`unexpected fetch ${String(url)}`));
        });

        openAiGenerate({ kind, prompt: "Generate something useful" });
        await flushMicrotasks();

        if (stage === "slides-deck") {
          // Outline stage does not mutate pages, so coalescing stays intact.
          const beforeOutline = fetchWorkspacePageList();
          await submitAiGenerate();
          const coalescedAfterOutline = fetchWorkspacePageList();
          expect(listResolvers, `outline should not detach (${outcome})`).toHaveLength(1);
          listResolvers[0](Response.json({ pages: [] }));
          await expect(beforeOutline).resolves.toEqual({ status: "ok", pages: [] });
          await expect(coalescedAfterOutline).resolves.toEqual({ status: "ok", pages: [] });
          listResolvers.length = 0;
        }

        const preCall = fetchWorkspacePageList();
        expect(listResolvers).toHaveLength(1);
        await submitAiGenerate();
        const postCall = fetchWorkspacePageList();
        expect(listResolvers, `${stage} (${outcome}) must start a fresh GET /api/pages`).toHaveLength(2);

        const preRows = [{ id: "p-old", kind: "note", title: "Old", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }];
        const postRows = [...preRows, { id: `p-${stage}`, kind, title: "Generated", icon: null, version: 1, updatedAt: "2026-12-01T00:01:00.000Z" }];
        listResolvers[0](Response.json({ pages: preRows }));
        listResolvers[1](Response.json({ pages: postRows }));
        await expect(preCall).resolves.toEqual({ status: "ok", pages: preRows });
        await expect(postCall).resolves.toEqual({ status: "ok", pages: postRows });
      }
    }
    resetWorkspacePageListForTests();
  });
});
