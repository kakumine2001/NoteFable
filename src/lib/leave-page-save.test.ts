import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchLeavePageSave,
  draftFingerprint,
  initLeaveSaveBridge,
  KEEPALIVE_MAX_BYTES,
  LEAVE_SAVE_WARM_INTERVAL_MS,
  resetLeaveSaveBridgeForTests,
  warmLeaveSaveWorker,
  type LeaveSaveDoneMessage,
} from "./leave-page-save";
import { NoteSaveError, NoteSaveQueue } from "./note-save-queue";
import type { NotePage } from "@/types/notes";

function makePage(overrides: Partial<NotePage> = {}): NotePage {
  return {
    id: "p1",
    title: "Title",
    kind: "note",
    icon: null,
    cover: null,
    coverPosition: null,
    blocks: [],
    version: 0,
    position: 0,
    groupId: null,
    projectId: null,
    parentId: null,
    favoritedAt: null,
    fullWidth: false,
    smallText: false,
    font: "default",
    locked: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createSwHarness(fetchImpl: (url: string, init: RequestInit) => Promise<Response>) {
  const handlers = new Map<string, (event: unknown) => void>();
  const broadcasts: unknown[] = [];
  const waitUntils: Promise<unknown>[] = [];
  const script = readFileSync(path.join(process.cwd(), "public", "sw.js"), "utf8");
  const channels: { name: string; onmessage: ((event: { data: unknown }) => void) | null }[] = [];
  const selfMessages: unknown[] = [];
  class FakeBroadcastChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(public name: string) { channels.push(this); }
    postMessage() {}
    close() {}
  }
  runInNewContext(script, {
    BroadcastChannel: FakeBroadcastChannel,
    self: {
      // 自分宛ての message（BroadcastChannel で受けた保存の間、止められないようにする合図）。
      registration: { active: { postMessage: (data: unknown) => { selfMessages.push(data); } } },
      location: { href: "https://notefable.test/sw.js", origin: "https://notefable.test" },
      addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
      skipWaiting: () => {},
      clients: {
        claim: async () => {},
        matchAll: async () => [{ postMessage: (msg: unknown) => broadcasts.push(msg) }],
      },
    },
    fetch: fetchImpl,
    caches: { open: async () => ({}) },
    crypto: { randomUUID: () => "uuid" },
    Response,
    Blob,
    URL,
    Date,
    JSON,
    Number,
    Array,
    Set,
    Map,
    Promise,
  });

  function sendMessage(data: unknown) {
    let replyResolve!: (value: unknown) => void;
    const reply = new Promise<unknown>((resolve) => { replyResolve = resolve; });
    const port = { postMessage: (value: unknown) => replyResolve(value) };
    const handler = handlers.get("message");
    if (!handler) throw new Error("missing message handler");
    handler({
      data,
      ports: [port],
      waitUntil: (promise: Promise<unknown>) => waitUntils.push(promise),
    });
    return { reply, settle: () => Promise.all(waitUntils) };
  }

  // 文書が BFCache へ入るときに BroadcastChannel で送った離脱保存（SW は起きている）。
  function broadcast(data: unknown) {
    for (const channel of channels) if (channel.name === "notefable:leave-save") channel.onmessage?.({ data });
  }
  return { sendMessage, broadcast, selfMessages, waitUntils, broadcasts, settleAll: () => Promise.all(waitUntils) };
}

describe("draftFingerprint", () => {
  it("produces deterministic fingerprints and distinguishes different payloads", () => {
    const a = JSON.stringify({ title: "A", blocks: [{ id: "1" }], version: 0 });
    const b = JSON.stringify({ title: "B", blocks: [{ id: "1" }], version: 0 });
    expect(draftFingerprint(a)).toBe(draftFingerprint(a));
    expect(draftFingerprint(a)).not.toBe(draftFingerprint(b));
  });
});

describe("dispatchLeavePageSave", () => {
  const originalFetch = globalThis.fetch;
  const originalNavigator = globalThis.navigator;

  beforeEach(() => {
    resetLeaveSaveBridgeForTests();
  });

  afterEach(() => {
    resetLeaveSaveBridgeForTests();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "fetch", { value: originalFetch, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
  });

  it("uses keepalive fetch when SW is unavailable and body fits within 60 KiB, and drops keepalive above budget", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ version: 1, page: makePage({ version: 1 }) }), { status: 200 });
    });

    const budget = { value: KEEPALIVE_MAX_BYTES };
    const small = dispatchLeavePageSave(
      { pageId: "p1", url: "/api/pages/p1", body: JSON.stringify({ title: "Hi", version: 0 }), prefer: "return=minimal", draftKey: "k1" },
      budget,
    );
    expect(small.transport).toBe("keepalive");
    expect(await small.promise).toMatchObject({ ok: true, version: 1 });
    expect(calls[0].init.keepalive).toBe(true);
    expect((calls[0].init.headers as Record<string, string>).Prefer).toBe("return=minimal");

    const largeBody = JSON.stringify({ title: "Big", pad: "x".repeat(KEEPALIVE_MAX_BYTES + 1024), version: 0 });
    const large = dispatchLeavePageSave(
      { pageId: "p2", url: "/api/pages/p2", body: largeBody, draftKey: "k2" },
      budget,
    );
    expect(large.transport).toBe("fetch");
    expect(await large.promise).toMatchObject({ ok: true, version: 1 });
    expect(calls[1].init.keepalive).toBeUndefined();
  });

  it("uses SW transport for large payloads once controller responds to ping, and falls back when an older SW does not reply", async () => {
    const posted: unknown[] = [];
    const swListeners = new Map<string, Set<EventListener>>();
    const addEventListener = (type: string, fn: EventListener) => {
      let set = swListeners.get(type);
      if (!set) { set = new Set(); swListeners.set(type, set); }
      set.add(fn);
    };
    const removeEventListener = (type: string, fn: EventListener) => { swListeners.get(type)?.delete(fn); };

    const oldController = {
      postMessage: (msg: unknown) => { posted.push(msg); },
    } as unknown as ServiceWorker;

    const newController = {
      postMessage: (msg: { type?: string }, ports?: MessagePort[]) => {
        posted.push(msg);
        if (msg.type === "notefable:ping") {
          ports?.[0]?.postMessage({ type: "notefable:pong", capabilities: ["leave-save"] });
        } else if (msg.type === "notefable:leave-save") {
          ports?.[0]?.postMessage({ ok: true, status: 200, version: 2, page: makePage({ version: 2 }) });
        }
      },
    } as unknown as ServiceWorker;

    const swContainer: {
      controller: ServiceWorker | null;
      addEventListener: typeof addEventListener;
      removeEventListener: typeof removeEventListener;
    } = {
      controller: oldController,
      addEventListener,
      removeEventListener,
    };

    Object.defineProperty(globalThis, "navigator", { value: { serviceWorker: swContainer }, configurable: true });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ version: 1, page: makePage({ version: 1 }) }), { status: 200 }));

    const doneMessages: LeaveSaveDoneMessage[] = [];
    const off = initLeaveSaveBridge((msg) => doneMessages.push(msg));

    // Old SW did not reply to ping → must fall back to keepalive fetch.
    const fallback = dispatchLeavePageSave({
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ title: "Fallback", version: 0 }),
      draftKey: "k1",
    });
    expect(fallback.transport).toBe("keepalive");
    expect(await fallback.promise).toMatchObject({ ok: true, version: 1 });

    // Switch to new SW and fire controllerchange → ping/pong verifies capability.
    swContainer.controller = newController;
    for (const fn of swListeners.get("controllerchange") ?? []) fn(new Event("controllerchange"));
    await new Promise((resolve) => setTimeout(resolve, 10));

    const largeBody = JSON.stringify({ title: "Large", pad: "x".repeat(200 * 1024), version: 1 });
    const viaSw = dispatchLeavePageSave({
      pageId: "p1",
      url: "/api/pages/p1",
      body: largeBody,
      draftKey: "k1",
      draftFingerprint: draftFingerprint(largeBody),
      supersededFingerprint: "older-backup",
    });
    expect(viaSw.transport).toBe("sw");
    expect(posted).toContainEqual(expect.objectContaining({
      draftFingerprint: draftFingerprint(largeBody), supersededFingerprint: "older-backup",
    }));
    expect(await viaSw.promise).toMatchObject({ ok: true, version: 2 });

    // 未保存の編集の間の「起きていて」は、確かめた SW にだけ、間引いて送る。
    const warmCount = () => posted.filter((msg) => (msg as { type?: string }).type === "notefable:warm").length;
    warmLeaveSaveWorker(1_000_000);
    warmLeaveSaveWorker(1_000_000 + LEAVE_SAVE_WARM_INTERVAL_MS - 1);
    expect(warmCount()).toBe(1);
    warmLeaveSaveWorker(1_000_000 + LEAVE_SAVE_WARM_INTERVAL_MS);
    expect(warmCount()).toBe(2);

    // Broadcast message from SW reaches listener.
    const doneEvent = { data: { type: "notefable:leave-save-done", pageId: "p1", savedVersion: 2 } } as MessageEvent;
    for (const fn of swListeners.get("message") ?? []) fn(doneEvent);
    expect(doneMessages).toHaveLength(1);
    expect(doneMessages[0].pageId).toBe("p1");

    // On BFCache pagehide (persisted: true), <= 60 KiB uses keepalive fetch (not frozen by BFCache),
    // and > 60 KiB uses BroadcastChannel to reach the SW without being frozen.
    const bfSmall = dispatchLeavePageSave({
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ title: "BFSmall", version: 2 }),
      draftKey: "k1",
      persisted: true,
    });
    expect(bfSmall.transport).toBe("keepalive");
    expect(await bfSmall.promise).toMatchObject({ ok: true, version: 1 });

    const bcMessages: unknown[] = [];
    const origBC = globalThis.BroadcastChannel;
    class FakeBC {
      constructor(public name: string) {}
      postMessage(data: unknown) { bcMessages.push({ name: this.name, data }); }
      close() {}
    }
    vi.stubGlobal("BroadcastChannel", FakeBC);
    try {
      const bfLarge = dispatchLeavePageSave({
        pageId: "p1",
        url: "/api/pages/p1",
        body: largeBody,
        draftKey: "k1",
        persisted: true,
      });
      expect(bfLarge.transport).toBe("sw-bc");
      expect(bcMessages).toHaveLength(1);
      expect((bcMessages[0] as { name: string; data: { type: string } }).name).toBe("notefable:leave-save");
    } finally {
      Object.defineProperty(globalThis, "BroadcastChannel", { value: origBC, configurable: true, writable: true });
    }
    off();
  });

  it("handles 409 superseding in direct fallback when in-flight save committed first, and stops on real conflict", async () => {
    const bodies: Array<{ title: string; version: number }> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body)) as { title: string; version: number };
      bodies.push(parsed);
      if (parsed.title === "B" && parsed.version === 0) {
        return new Response(JSON.stringify({ error: "conflict", page: makePage({ title: "A", version: 1 }) }), { status: 409 });
      }
      if (parsed.title === "A" && parsed.version === 0) {
        return new Response(JSON.stringify({ version: 1, page: makePage({ title: "A", version: 1 }) }), { status: 200 });
      }
      if (parsed.title === "B" && parsed.version === 1) {
        return new Response(JSON.stringify({ version: 2, page: makePage({ title: "B", version: 2 }) }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "conflict", page: makePage({ title: "OtherTab", version: 1 }) }), { status: 409 });
    });

    const superseded = dispatchLeavePageSave({
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ title: "B", version: 0 }),
      inFlightBody: JSON.stringify({ title: "A", version: 0 }),
      draftKey: "k1",
    });
    expect(await superseded.promise).toMatchObject({ ok: true, version: 2 });
    expect(bodies).toEqual([
      { title: "B", version: 0 },
      { title: "A", version: 0 },
      { title: "B", version: 1 },
    ]);

    // Real conflict: another tab saved "OtherTab", so probing "X" also returns 409 and we do NOT overwrite.
    bodies.length = 0;
    const conflict = dispatchLeavePageSave({
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ title: "B", version: 0 }),
      inFlightBody: JSON.stringify({ title: "X", version: 0 }),
      draftKey: "k1",
    });
    expect(await conflict.promise).toMatchObject({ ok: false, status: 409 });
    expect(bodies).toEqual([
      { title: "B", version: 0 },
      { title: "X", version: 0 },
    ]);
  });
});

describe("public/sw.js leave-save handler", () => {
  it("responds to ping and rejects non-page or cross-origin URLs", async () => {
    const fetched: string[] = [];
    const sw = createSwHarness(async (url) => {
      fetched.push(url);
      return new Response("{}", { status: 200 });
    });

    expect(await sw.sendMessage({ type: "notefable:ping" }).reply).toEqual({
      type: "notefable:pong",
      capabilities: ["leave-save"],
      recentDone: [],
    });

    expect(await sw.sendMessage({
      type: "notefable:leave-save",
      pageId: "p1",
      url: "https://evil.test/api/pages/p1",
      body: "{}",
    }).reply).toEqual({ ok: false });

    expect(await sw.sendMessage({
      type: "notefable:leave-save",
      pageId: "p1",
      url: "/api/account",
      body: "{}",
    }).reply).toEqual({ ok: false });

    expect(fetched).toEqual([]);
  });

  it("saves large payloads, broadcasts leave-save-done, and supersedes in-flight edits without overwriting other tabs", async () => {
    let serverVersion = 0;
    let serverContent = "initial";
    const sw = createSwHarness(async (_url, init) => {
      const payload = JSON.parse(String(init.body)) as { content: string; version: number };
      if (payload.version === serverVersion) {
        serverVersion += 1;
        serverContent = payload.content;
        return new Response(JSON.stringify({ version: serverVersion, page: { id: "p1", version: serverVersion } }), { status: 200 });
      }
      if (payload.content === serverContent) {
        return new Response(JSON.stringify({ version: serverVersion, page: { id: "p1", version: serverVersion } }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "conflict", page: { id: "p1", version: serverVersion } }), { status: 409 });
    });

    // 1) Long content (> 150 KiB) saves cleanly.
    const longText = "L".repeat(160 * 1024);
    const r1 = sw.sendMessage({
      type: "notefable:leave-save",
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ content: longText, version: 0 }),
      draftKey: "notefable:canvas-draft:v1:p1",
      draftFingerprint: "fp1",
      supersededFingerprint: "fp0",
    });
    expect(await r1.reply).toMatchObject({ ok: true, version: 1 });
    await r1.settle();
    expect(serverVersion).toBe(1);
    expect(serverContent).toBe(longText);
    expect(sw.broadcasts).toHaveLength(1);
    expect(sw.broadcasts[0]).toMatchObject({
      type: "notefable:leave-save-done",
      pageId: "p1",
      draftKey: "notefable:canvas-draft:v1:p1",
      draftFingerprint: "fp1",
      supersededFingerprint: "fp0",
      savedVersion: 1,
    });
    // Subsequent ping from a newly navigated page receives recentDone so already-saved drafts are cleaned up.
    expect(await sw.sendMessage({ type: "notefable:ping" }).reply).toMatchObject({
      type: "notefable:pong",
      recentDone: [{ pageId: "p1", draftKey: "notefable:canvas-draft:v1:p1", draftFingerprint: "fp1", supersededFingerprint: "fp0", savedVersion: 1 }],
    });

    // 2) In-flight save (editA) already bumped server to v2; leaving with editB at v1 supersedes cleanly to v3.
    serverVersion = 2;
    serverContent = "editA";
    const r2 = sw.sendMessage({
      type: "notefable:leave-save",
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ content: "editB", version: 1 }),
      inFlightBody: JSON.stringify({ content: "editA", version: 1 }),
      draftKey: "notefable:canvas-draft:v1:p1",
      draftFingerprint: "fp2",
    });
    expect(await r2.reply).toMatchObject({ ok: true, version: 3 });
    await r2.settle();
    expect(serverVersion).toBe(3);
    expect(serverContent).toBe("editB");
    expect(sw.broadcasts).toHaveLength(2);

    // 3) Real conflict: another tab saved "otherTab" at v4; leaving with editC (inFlight was editB at v3) must NOT overwrite!
    serverVersion = 4;
    serverContent = "otherTab";
    const r3 = sw.sendMessage({
      type: "notefable:leave-save",
      pageId: "p1",
      url: "/api/pages/p1",
      body: JSON.stringify({ content: "editC", version: 3 }),
      inFlightBody: JSON.stringify({ content: "editB", version: 3 }),
      draftKey: "notefable:canvas-draft:v1:p1",
      draftFingerprint: "fp3",
    });
    expect(await r3.reply).toMatchObject({ ok: false, status: 409 });
    await r3.settle();
    expect(serverVersion).toBe(4);
    expect(serverContent).toBe("otherTab");
    expect(sw.broadcasts).toHaveLength(2); // No leave-save-done broadcast on conflict!
  });
});

describe("NoteSaveQueue external leave-save reconciliation", () => {
  it("tracks inFlight state and ignores stale in-flight failure after applyExternalSave commits a newer revision", async () => {
    let rejectInFlight!: (err: Error) => void;
    const page = makePage({ version: 0 });
    const queue = new NoteSaveQueue(
      page,
      () => new Promise<NotePage>((_resolve, reject) => { rejectInFlight = reject; }),
      () => {},
    );

    queue.edit({ title: "A", icon: null, cover: null, coverPosition: null, blocks: [] });
    const flushPromise = queue.flush();
    expect(queue.inFlight).toMatchObject({ revision: 1, version: 0, content: { title: "A" } });

    // User edits again while A is in flight.
    queue.edit({ title: "B", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(queue.currentRevision).toBe(2);
    expect(queue.dirty).toBe(true);

    // Leave-save commits B directly to v1.
    queue.applyExternalSave(2, makePage({ title: "B", version: 1 }));
    expect(queue.version).toBe(1);
    expect(queue.dirty).toBe(false);
    expect(queue.status).toBe("saved");

    // Stale in-flight A now fails with 409 (or abort) — must NOT clobber saved state!
    rejectInFlight(new NoteSaveError("conflict", 409, makePage({ title: "B", version: 1 })));
    await flushPromise;
    expect(queue.status).toBe("saved");
    expect(queue.version).toBe(1);
    expect(queue.dirty).toBe(false);
    expect(queue.inFlight).toBeUndefined();
  });

  it("keeps dirty and schedules next save when user edits again after leave-save started", () => {
    vi.useFakeTimers();
    try {
      const page = makePage({ version: 0 });
      const save = vi.fn(async (_c, v) => makePage({ version: v + 1 }));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit({ title: "A", icon: null, cover: null, coverPosition: null, blocks: [] });
      queue.edit({ title: "B", icon: null, cover: null, coverPosition: null, blocks: [] });
      // Leave-save for rev 1 finishes while rev 2 is pending.
      queue.applyExternalSave(1, makePage({ title: "A", version: 1 }));
      expect(queue.version).toBe(1);
      expect(queue.dirty).toBe(true);
      expect(queue.status).toBe("pending");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("public/sw.js BroadcastChannel leave saves", () => {
  it("accepts the warm-up message, and holds itself alive with a self message until a broadcast leave save finishes", async () => {
    let finish!: (response: Response) => void;
    const fetched: string[] = [];
    const sw = createSwHarness((url) => {
      fetched.push(url);
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    // 起こすだけの合図には何もしない（返事も送信もしない）。
    sw.sendMessage({ type: "notefable:warm" });
    expect(fetched).toEqual([]);
    expect(sw.waitUntils).toHaveLength(0);

    sw.broadcast({ type: "notefable:leave-save", pageId: "p1", url: "/api/pages/p1", body: JSON.stringify({ title: "Long", version: 0 }), draftKey: "k" });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(fetched).toEqual(["https://notefable.test/api/pages/p1"]);
    expect(sw.selfMessages).toEqual([{ type: "notefable:hold" }]);
    // 自分宛ての合図を受けると、送っている保存が終わるまで waitUntil で延ばす。
    sw.sendMessage(sw.selfMessages[0]);
    expect(sw.waitUntils).toHaveLength(1);
    let held = true;
    void sw.waitUntils[0].then(() => { held = false; });
    await Promise.resolve();
    expect(held).toBe(true);
    finish(new Response(JSON.stringify({ version: 1, page: { id: "p1", version: 1 } }), { status: 200 }));
    await sw.settleAll();
    expect(held).toBe(false);
    expect(sw.broadcasts).toEqual([expect.objectContaining({ type: "notefable:leave-save-done", pageId: "p1", savedVersion: 1 })]);
  });

  it("preserves the original 409 conflict and latest page when probing a stale inFlightBody fails with 400 or 500", async () => {
    const latest = makePage({ title: "Other Tab", version: 5 });
    for (const probeStatus of [400, 500]) {
      // 1. Direct keepalive path (leave-page-save.ts)
      let call = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          call += 1;
          if (call === 1) {
            return new Response(JSON.stringify({ error: "Changed in another tab", page: latest }), { status: 409 });
          }
          return new Response(JSON.stringify({ error: "Stale in-flight body rejected" }), { status: probeStatus });
        }),
      );
      const { dispatchLeavePageSave } = await import("./leave-page-save");
      const direct = dispatchLeavePageSave({
        pageId: "p1",
        url: "/api/pages/p1",
        body: JSON.stringify({ title: "Fixed", version: 1 }),
        inFlightBody: JSON.stringify({ title: "Broken", version: 1 }),
        draftKey: "k",
        persisted: true,
      });
      const directOutcome = await direct.promise;
      expect(directOutcome).toMatchObject({ ok: false, status: 409, latest });

      // 2. Service Worker path (public/sw.js)
      let swCall = 0;
      const sw = createSwHarness(async () => {
        swCall += 1;
        if (swCall === 1) {
          return new Response(JSON.stringify({ error: "Changed in another tab", page: latest }), { status: 409 });
        }
        return new Response(JSON.stringify({ error: "Stale in-flight body rejected" }), { status: probeStatus });
      });
      const swMessage = sw.sendMessage({
        type: "notefable:leave-save",
        pageId: "p1",
        url: "/api/pages/p1",
        body: JSON.stringify({ title: "Fixed", version: 1 }),
        inFlightBody: JSON.stringify({ title: "Broken", version: 1 }),
        draftKey: "k",
      });
      await swMessage.settle();
      expect(await swMessage.reply).toMatchObject({ ok: false, status: 409, latest });
    }
  });
});
