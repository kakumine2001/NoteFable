import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteSaveError, NoteSaveQueue } from "./note-save-queue";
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
});
