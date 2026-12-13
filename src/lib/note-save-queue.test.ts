import { afterEach, describe, expect, it, vi } from "vitest";
import { isNetworkSaveError, markNetworkSaveError, NoteSaveError, NoteSaveQueue, ONLINE_FOLLOW_UP_DELAYS_MS } from "./note-save-queue";
import type { NotePage } from "@/types/notes";

const page: NotePage = { id: "page", title: "First", icon: null, cover: null, coverPosition: null, blocks: [], version: 0, groupId: null, createdAt: "2026-09-30", updatedAt: "2026-09-30" };
afterEach(() => { vi.useRealTimers(); });

describe("page autosave queue", () => {
  it("serializes edits during a save and acknowledges only the last revision", async () => {
    let resolveFirst!: (value: NotePage) => void;
    const save = vi.fn().mockImplementationOnce(() => new Promise<NotePage>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async (content, version) => ({ ...page, ...content, version: version + 1 }));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "Second", icon: null, cover: null, coverPosition: null, blocks: [] });
    const first = queue.flush();
    queue.edit({ title: "Third", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.flush()).toBe(first);
    resolveFirst({ ...page, title: "Second", version: 1 });
    expect(await first).toBe(true);
    expect(save.mock.calls[1]).toEqual([{ title: "Third", icon: null, cover: null, coverPosition: null, blocks: [] }, 1]);
    expect(queue.content.title).toBe("Third");
    expect(queue.dirty).toBe(false);
    expect(queue.version).toBe(2);
  });

  it("debounces typing and preserves a failed draft for retry", async () => {
    vi.useFakeTimers();
    const save = vi.fn().mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ ...page, title: "Second", version: 1 });
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "S", icon: null, cover: null, coverPosition: null, blocks: [] });
    await vi.advanceTimersByTimeAsync(700);
    queue.edit({ title: "Second", icon: null, cover: null, coverPosition: null, blocks: [] });
    await vi.advanceTimersByTimeAsync(999);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(queue.status).toBe("error");
    expect(queue.draft.title).toBe("Second");
    expect(queue.dirty).toBe(true);
    await queue.flush();
    expect(queue.status).toBe("saved");
  });

  it("does nothing more after it was dropped while a save was in flight", async () => {
    for (const outcome of ["resolve", "reject"] as const) {
      let finish!: () => void;
      const save = vi.fn(() => new Promise<NotePage>((resolve, reject) => {
        finish = () => (outcome === "resolve" ? resolve({ ...page, version: 1 }) : reject(new NoteSaveError("Not found", 404)));
      }));
      const changed = vi.fn();
      const queue = new NoteSaveQueue(page, save, changed);
      queue.edit({ title: "Mine", icon: null, cover: null, coverPosition: null, blocks: [] });
      const flight = queue.flush();
      // 送っている間にもう一度入力してから、ゴミ箱へ移る（キューを捨てる）。
      queue.edit({ title: "Mine 2", icon: null, cover: null, coverPosition: null, blocks: [] });
      queue.dispose();
      const calls = changed.mock.calls.length;
      finish();
      await flight;
      expect(changed.mock.calls.length).toBe(calls);
      expect(save).toHaveBeenCalledTimes(1);
    }
  });

  it("marks the queue gone when the note no longer exists and keeps the draft", async () => {
    const save = vi.fn().mockRejectedValue(new NoteSaveError("Not found", 404));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "Mine", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("error");
    expect(queue.gone).toBe(true);
    expect(queue.draft.title).toBe("Mine");
    expect(queue.dirty).toBe(true);
  });

  it("stops automatic writes after a conflict and can load the latest version", async () => {
    vi.useFakeTimers();
    const latest = { ...page, title: "Other tab", version: 2 };
    const save = vi.fn().mockRejectedValue(new NoteSaveError("Conflict", 409, latest));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "Mine", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(await queue.flush()).toBe(false);
    queue.edit({ title: "Mine again", icon: null, cover: null, coverPosition: null, blocks: [] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.content.title).toBe("Mine again");
    queue.loadLatest(latest);
    expect(queue.content.title).toBe("Other tab");
    expect(queue.dirty).toBe(false);
  });

  it("recovers drafts and protects a stale recovered draft", () => {
    const pending = new NoteSaveQueue(page, vi.fn(), () => {}, { title: "Recovered", icon: null, cover: null, coverPosition: null, blocks: [], version: 0 });
    expect(pending.status).toBe("pending");
    const stale = new NoteSaveQueue({ ...page, version: 1 }, vi.fn(), () => {}, { title: "Recovered", icon: null, cover: null, coverPosition: null, blocks: [], version: 0 });
    expect(stale.status).toBe("conflict");
    expect(stale.content.title).toBe("Recovered");
  });

  it("stops a pending autosave once the page was trashed elsewhere", async () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const changed = vi.fn();
    const queue = new NoteSaveQueue(page, save, changed);
    queue.edit({ title: "Second", icon: null, cover: null, coverPosition: null, blocks: [] });
    queue.dispose();
    await vi.advanceTimersByTimeAsync(2000);
    queue.edit({ title: "Third", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(await queue.flush()).toBe(true);
    expect(save).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("notifies subscribers once per changed after changed() completes, ignores unsubscribed listeners, and keeps snapshots referentially stable", async () => {
    const order: string[] = [];
    const save = vi.fn(async (content, version) => ({ ...page, ...content, version: version + 1 }));
    const changed = vi.fn(() => { order.push("changed"); });
    const queue = new NoteSaveQueue(page, save, changed);

    const s0 = queue.getSnapshot();
    const s0Again = queue.getSnapshot();
    expect(Object.is(s0, s0Again)).toBe(true);
    expect(Object.is(s0, queue.readCurrent())).toBe(true);
    expect(queue.pageId).toBe(page.id);
    expect(queue.kind).toBe("note");

    const listenerA = vi.fn(() => { order.push("listenerA"); });
    const listenerB = vi.fn(() => { order.push("listenerB"); });
    const unsubA = queue.subscribe(listenerA);
    const unsubB = queue.subscribe(listenerB);

    // 1. edit -> changed runs first, then each subscriber runs once; snapshot changes by Object.is.
    queue.edit({ title: "Edited", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(order).toEqual(["changed", "listenerA", "listenerB"]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);

    const s1 = queue.getSnapshot();
    expect(Object.is(s0, s1)).toBe(false);
    expect(Object.is(s1, queue.getSnapshot())).toBe(true);
    expect(s1.content.title).toBe("Edited");
    expect(s1.status).toBe("pending");
    expect(s1.dirty).toBe(true);

    // 2. Unsubscribe B -> B is not called on subsequent transitions.
    unsubB();
    order.length = 0;
    expect(await queue.flush()).toBe(true);
    // saving + saved = 2 changed callbacks, 2 notifications to A, 0 to B.
    expect(order).toEqual(["changed", "listenerA", "changed", "listenerA"]);
    expect(changed).toHaveBeenCalledTimes(3);
    expect(listenerA).toHaveBeenCalledTimes(3);
    expect(listenerB).toHaveBeenCalledTimes(1);

    const s2 = queue.getSnapshot();
    expect(Object.is(s1, s2)).toBe(false);
    expect(Object.is(s2, queue.getSnapshot())).toBe(true);
    expect(s2.status).toBe("saved");
    expect(s2.version).toBe(1);
    expect(s2.dirty).toBe(false);

    // 3. notify() after external field mutation updates snapshot and notifies once; without mutation keeps same snapshot reference.
    queue.notify();
    expect(Object.is(s2, queue.getSnapshot())).toBe(true);
    expect(listenerA).toHaveBeenCalledTimes(4);

    queue.status = "conflict";
    queue.error = "Changed elsewhere";
    queue.notify();
    const s3 = queue.getSnapshot();
    expect(Object.is(s2, s3)).toBe(false);
    expect(s3.status).toBe("conflict");
    expect(s3.error).toBe("Changed elsewhere");
    expect(listenerA).toHaveBeenCalledTimes(5);

    queue.latest = { ...page, title: "Remote Latest", version: 2 };
    queue.notify();
    const s3Latest = queue.getSnapshot();
    expect(Object.is(s3, s3Latest)).toBe(false);
    expect(s3Latest.latest?.version).toBe(2);

    queue.gone = true;
    queue.notify();
    const s3Gone = queue.getSnapshot();
    expect(Object.is(s3Latest, s3Gone)).toBe(false);
    expect(s3Gone.gone).toBe(true);
    expect(listenerA).toHaveBeenCalledTimes(7);

    // 4. Unsubscribing another listener during notification prevents it from firing in the same cycle.
    const lateListener = vi.fn();
    let unsubLate: () => void = () => {};
    const unsubFirst = queue.subscribe(() => { unsubLate(); });
    unsubLate = queue.subscribe(lateListener);
    queue.loadLatest({ ...page, title: "Latest", version: 2 });
    expect(lateListener).not.toHaveBeenCalled();

    const s4 = queue.getSnapshot();
    expect(Object.is(s3Gone, s4)).toBe(false);
    expect(s4.generation).toBe(1);
    expect(s4.version).toBe(2);
    expect(s4.status).toBe("saved");

    unsubFirst();
    unsubA();
    queue.edit({ title: "After unsub", icon: null, cover: null, coverPosition: null, blocks: [] });
    expect(listenerA).toHaveBeenCalledTimes(8);
  });

  it("auto-retries once on handleOnline after a network failure without looping", async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(markNetworkSaveError(new TypeError("Failed to fetch")))
      .mockRejectedValueOnce(markNetworkSaveError(new TypeError("Failed to fetch")))
      .mockResolvedValueOnce({ ...page, title: "Saved", version: 1 });
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "Saved", icon: null, cover: null, coverPosition: null, blocks: [] });

    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("error");
    expect(queue.dirty).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);

    // First online event retries once; when that also fails, it stops instead of looping infinitely.
    queue.handleOnline();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(queue.status).toBe("error"));
    expect(queue.dirty).toBe(true);

    // A subsequent online event retries again and succeeds.
    queue.handleOnline();
    await vi.waitFor(() => expect(queue.status).toBe("saved"));
    expect(save).toHaveBeenCalledTimes(3);
    expect(queue.dirty).toBe(false);
    expect(queue.version).toBe(1);
  });

  it("handles online arriving before an in-flight network save fails without duplicate requests", async () => {
    let rejectFirst!: (error: unknown) => void;
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise<NotePage>((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ ...page, title: "Recovered", version: 1 });
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "Recovered", icon: null, cover: null, coverPosition: null, blocks: [] });

    const flight = queue.flush();
    expect(save).toHaveBeenCalledTimes(1);

    // Multiple online events while in flight must not spawn duplicate concurrent requests.
    queue.handleOnline();
    queue.handleOnline();
    expect(save).toHaveBeenCalledTimes(1);

    // Once the stale in-flight request fails with a network error, the queue retries once and saves.
    rejectFirst(markNetworkSaveError(new TypeError("Failed to fetch")));
    expect(await flight).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(queue.status).toBe("saved");
    expect(queue.version).toBe(1);
  });

  it("does not immediately retry after online-during-flight if the browser went offline again", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    try {
      let rejectFirst!: (error: unknown) => void;
      const save = vi.fn()
        .mockImplementationOnce(() => new Promise<NotePage>((_resolve, reject) => { rejectFirst = reject; }))
        .mockResolvedValueOnce({ ...page, title: "Later", version: 1 });
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit({ title: "Later", icon: null, cover: null, coverPosition: null, blocks: [] });

      const flight = queue.flush();
      queue.handleOnline();
      rejectFirst(markNetworkSaveError(new TypeError("Failed to fetch")));
      expect(await flight).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
      expect(queue.status).toBe("error");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["409 conflict", () => new NoteSaveError("Conflict", 409, { ...page, version: 2 }), "conflict"],
    ["404 deleted", () => new NoteSaveError("Not found", 404), "error"],
    ["401 unauthorized", () => new NoteSaveError("Unauthorized", 401), "error"],
    ["403 forbidden", () => new NoteSaveError("Forbidden", 403), "error"],
    ["423 locked", () => new NoteSaveError("Locked", 423), "error"],
    ["500 server error", () => new NoteSaveError("Internal error", 500), "error"],
    ["AbortError", () => markNetworkSaveError(new DOMException("Aborted", "AbortError")), "error"],
    ["unmarked error", () => new Error("Unexpected"), "error"],
  ] as const)("never auto-retries on handleOnline for %s", async (_label, makeError, expectedStatus) => {
    let rejectFirst!: (error: unknown) => void;
    const save = vi.fn().mockImplementationOnce(() => new Promise<NotePage>((_resolve, reject) => { rejectFirst = reject; }));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ title: "NoAuto", icon: null, cover: null, coverPosition: null, blocks: [] });

    const flight = queue.flush();
    // Even if online arrives during flight, non-network failures must not auto-retry.
    queue.handleOnline();
    rejectFirst(makeError());
    expect(await flight).toBe(false);
    expect(queue.status).toBe(expectedStatus);
    expect(save).toHaveBeenCalledTimes(1);

    // Subsequent online events must also not replay it.
    queue.handleOnline();
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("marks only fetch transport failures (TypeError) as network errors", () => {
    expect(isNetworkSaveError(markNetworkSaveError(new TypeError("Failed to fetch")))).toBe(true);
    expect(isNetworkSaveError(markNetworkSaveError(new DOMException("Timed out", "TimeoutError")))).toBe(false);
    expect(isNetworkSaveError(markNetworkSaveError(new Error("Unexpected")))).toBe(false);
    expect(isNetworkSaveError(new TypeError("never marked"))).toBe(false);
  });

  it("spaces out a bounded number of follow-up retries when the retry right after online still fails", async () => {
    vi.useFakeTimers();
    try {
      const network = () => markNetworkSaveError(new TypeError("Failed to fetch"));
      const save = vi.fn().mockImplementation(() => Promise.reject(network()));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit({ title: "Flaky", icon: null, cover: null, coverPosition: null, blocks: [] });
      expect(await queue.flush()).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);

      queue.handleOnline();
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(ONLINE_FOLLOW_UP_DELAYS_MS[0] - 1);
      expect(save).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(ONLINE_FOLLOW_UP_DELAYS_MS[1]);
      expect(save).toHaveBeenCalledTimes(4);
      // Budget spent: nothing more until the next online event or a manual retry.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(save).toHaveBeenCalledTimes(4);
      expect(queue.status).toBe("error");
      expect(queue.dirty).toBe(true);

      save.mockResolvedValueOnce({ ...page, title: "Flaky", version: 1 });
      queue.handleOnline();
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledTimes(5);
      expect(queue.status).toBe("saved");
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(save).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops pending follow-up retries on a new edit, an identity change, or when the browser is offline again", async () => {
    vi.useFakeTimers();
    try {
      let sameIdentity = true;
      const save = vi.fn().mockImplementation(() => Promise.reject(markNetworkSaveError(new TypeError("Failed to fetch"))));
      const queue = new NoteSaveQueue(page, save, () => {}, undefined, { canAutoRetry: () => sameIdentity });
      queue.edit({ title: "One", icon: null, cover: null, coverPosition: null, blocks: [] });
      await queue.flush();
      queue.handleOnline();
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledTimes(2);

      // A new edit replaces the follow-up with the normal 1 s autosave.
      queue.edit({ title: "Two", icon: null, cover: null, coverPosition: null, blocks: [] });
      await vi.advanceTimersByTimeAsync(1000);
      expect(save).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(save).toHaveBeenCalledTimes(3);

      // Identity change while a follow-up is waiting: it never fires.
      queue.handleOnline();
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledTimes(4);
      sameIdentity = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(save).toHaveBeenCalledTimes(4);

      // Offline again when the retry fails: wait for the next online event instead.
      sameIdentity = true;
      vi.stubGlobal("navigator", { onLine: true });
      queue.handleOnline();
      vi.stubGlobal("navigator", { onLine: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(save).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("blocks auto-retry when identity changes (canAutoRetry becomes false)", async () => {
    let sameIdentity = true;
    const save = vi.fn().mockRejectedValueOnce(markNetworkSaveError(new TypeError("Failed to fetch")));
    const queue = new NoteSaveQueue(page, save, () => {}, undefined, { canAutoRetry: () => sameIdentity });
    queue.edit({ title: "Private", icon: null, cover: null, coverPosition: null, blocks: [] });

    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("error");

    sameIdentity = false;
    queue.handleOnline();
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("ignores stale in-flight resolve or reject after loadLatest discards the draft", async () => {
    for (const outcome of ["resolve", "reject"] as const) {
      let finish!: () => void;
      const save = vi.fn(() => new Promise<NotePage>((resolve, reject) => {
        finish = () => (outcome === "resolve"
          ? resolve({ ...page, title: "Stale", version: 1 })
          : reject(markNetworkSaveError(new TypeError("Failed to fetch"))));
      }));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit({ title: "Stale", icon: null, cover: null, coverPosition: null, blocks: [] });

      const flight = queue.flush();
      queue.handleOnline();
      const latest = { ...page, title: "Server Latest", version: 3 };
      queue.loadLatest(latest);
      finish();
      await flight;

      expect(save).toHaveBeenCalledTimes(1);
      expect(queue.status).toBe("saved");
      expect(queue.version).toBe(3);
      expect(queue.content.title).toBe("Server Latest");
      expect(queue.dirty).toBe(false);
    }
  });
});
