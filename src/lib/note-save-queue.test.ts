import { afterEach, describe, expect, it, vi } from "vitest";
import { draftSavedIn, EXTERNAL_SAVE_WAIT_MS, isNetworkSaveError, markNetworkSaveError, NoteSaveError, NoteSaveQueue, ONLINE_FOLLOW_UP_DELAYS_MS } from "./note-save-queue";
import type { NotePage } from "@/types/notes";
import { INVALID_NOTE_BLOCK } from "./note-document";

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

  it("sends a correction made while a bad block was being rejected instead of leaving it stuck", async () => {
    let rejectFirst!: (error: Error) => void;
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise<NotePage>((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ ...page, title: "Corrected", version: 1 });
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit({ ...queue.content, title: "Rejected" });
    const saving = queue.flush();
    queue.edit({ ...queue.content, title: "Corrected" });
    rejectFirst(new NoteSaveError(INVALID_NOTE_BLOCK, 400));
    expect(await saving).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Corrected" }), 0);
    expect(queue.hasRejectedBlocks).toBe(false);
    expect(queue.dirty).toBe(false);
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

  describe("a recovered draft the server already holds", () => {
    // 閉じる・再読み込みの直前に送った保存は届いたが、応答を受け取る前にタブが消えて、古い版の下書きだけが残った状態。
    const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: value, styles });
    const blocks = () => [
      { id: "h1", type: "heading", props: { textColor: "default", backgroundColor: "default", textAlignment: "left", level: 2 }, content: [text("Cells")], children: [] },
      { id: "p1", type: "paragraph", props: { textColor: "default", backgroundColor: "default", textAlignment: "left" }, content: [text("Bold ", { bold: true }), text("plain")], children: [] },
      { id: "l1", type: "bulletListItem", props: {}, content: [text("Parent")], children: [{ id: "l2", type: "bulletListItem", props: {}, content: [text("Child")], children: [] }] },
      { id: "c1", type: "checkListItem", props: { checked: true }, content: [text("Done")], children: [] },
      { id: "i1", type: "image", props: { url: "/api/pages/files/a.png", name: "a.png", caption: "Figure", previewWidth: 320 }, children: [] },
    ] as unknown as NotePage["blocks"];
    const saved: NotePage = { ...page, title: "Saved", icon: "📘", cover: "gradient-ocean", coverPosition: 40, blocks: blocks(), version: 3 };
    const draftOf = (source: NotePage, version: number) => ({ title: source.title, icon: source.icon, cover: source.cover, coverPosition: source.coverPosition, blocks: structuredClone(source.blocks), version });

    it("starts from the saved version instead of reporting a conflict, and keeps autosaving on top of it", async () => {
      const save = vi.fn(async (content, version) => ({ ...saved, ...content, version: version + 1 }));
      const changed = vi.fn();
      // JSONB はキーの順序を変える。題名の前後の空白はサーバーが保存時に除く。
      const reordered = draftOf(saved, 2);
      reordered.blocks = reordered.blocks.map((block) => Object.fromEntries(Object.entries(block).reverse())) as NotePage["blocks"];
      const queue = new NoteSaveQueue(saved, save, changed, { ...reordered, title: " Saved  " });
      expect(queue.draftAlreadySaved).toBe(true);
      expect(queue.status).toBe("saved");
      expect(queue.dirty).toBe(false);
      expect(queue.error).toBe("");
      expect(queue.latest).toBeUndefined();
      expect(queue.version).toBe(3);
      expect(queue.content).toEqual({ title: "Saved", icon: "📘", cover: "gradient-ocean", coverPosition: 40, blocks: saved.blocks });
      queue.schedule();
      expect(save).not.toHaveBeenCalled();
      queue.edit({ ...queue.content, title: "Saved again" });
      expect(await queue.flush()).toBe(true);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][1]).toBe(3);
      expect(queue.version).toBe(4);
    });

    it("does not resave a recovered draft that equals the page at the same version", async () => {
      vi.useFakeTimers();
      const save = vi.fn();
      const queue = new NoteSaveQueue(saved, save, () => {}, draftOf(saved, 3));
      queue.schedule();
      await vi.advanceTimersByTimeAsync(2000);
      expect(queue.status).toBe("saved");
      expect(save).not.toHaveBeenCalled();
    });

    it.each([
      ["inline formatting", (d: ReturnType<typeof draftOf>) => { (d.blocks[1].content as unknown as { styles: object }[])[1].styles = { italic: true }; }],
      ["block props", (d: ReturnType<typeof draftOf>) => { (d.blocks[3].props as Record<string, unknown>).checked = false; }],
      ["heading level", (d: ReturnType<typeof draftOf>) => { (d.blocks[0].props as Record<string, unknown>).level = 3; }],
      ["nesting", (d: ReturnType<typeof draftOf>) => { d.blocks.splice(3, 0, d.blocks[2].children.pop()!); }],
      ["block order", (d: ReturnType<typeof draftOf>) => { d.blocks.reverse(); }],
      ["block id", (d: ReturnType<typeof draftOf>) => { d.blocks[0].id = "h9"; }],
      ["attachment url", (d: ReturnType<typeof draftOf>) => { (d.blocks[4].props as Record<string, unknown>).url = "/api/pages/files/b.png"; }],
      ["attachment caption", (d: ReturnType<typeof draftOf>) => { (d.blocks[4].props as Record<string, unknown>).caption = "Figure 2"; }],
      ["removed attachment", (d: ReturnType<typeof draftOf>) => { d.blocks.pop(); }],
      ["title", (d: ReturnType<typeof draftOf>) => { d.title = "Saved!"; }],
      ["icon", (d: ReturnType<typeof draftOf>) => { d.icon = "📗"; }],
      ["cover", (d: ReturnType<typeof draftOf>) => { d.cover = null; }],
      ["cover position", (d: ReturnType<typeof draftOf>) => { d.coverPosition = 41; }],
    ])("keeps a recovered draft that differs only in %s (conflict on an old version, autosave on the current one)", (_name, mutate) => {
      const stale = draftOf(saved, 2);
      mutate(stale);
      const conflict = new NoteSaveQueue(saved, vi.fn(), () => {}, stale);
      expect(conflict.draftAlreadySaved).toBe(false);
      expect(conflict.status).toBe("conflict");
      expect(conflict.latest).toBe(saved);
      expect(conflict.content.blocks).toEqual(stale.blocks);
      expect(conflict.dirty).toBe(true);
      const pending = new NoteSaveQueue(saved, vi.fn(), () => {}, { ...stale, version: 3 });
      expect(pending.draftAlreadySaved).toBe(false);
      expect(pending.status).toBe("pending");
      expect(pending.dirty).toBe(true);
    });

    // 別のタブが v4 を保存してから、取り消しで v3 と同じ中身に戻した下書き（{version: 4}）。v3 のページは中身が同じでも、
    // 下書きの元の版より古いので「保存済み」の証拠にならない。下書きを残し、今までどおり衝突として守る。
    it("does not treat a page older than the draft's base version as proof, even with the same content", async () => {
      const save = vi.fn();
      const queue = new NoteSaveQueue(saved, save, () => {}, draftOf(saved, 4));
      expect(queue.draftAlreadySaved).toBe(false);
      expect(queue.status).toBe("conflict");
      expect(queue.dirty).toBe(true);
      expect(queue.latest).toBe(saved);
      expect(await queue.flush()).toBe(false);
      expect(save).not.toHaveBeenCalled();
    });

    it.each([
      ["a fractional draft version", { draft: 2.5, page: 3 }],
      ["a negative draft version", { draft: -1, page: 3 }],
      ["a non-numeric draft version", { draft: "2", page: 3 }],
      ["an unsafe page version", { draft: 2, page: Number.MAX_SAFE_INTEGER + 2 }],
      ["a missing page version", { draft: 2, page: undefined }],
    ])("does not treat a same-content page as proof with %s", (_name, versions) => {
      const queue = new NoteSaveQueue({ ...saved, version: versions.page as number }, vi.fn(), () => {}, { ...draftOf(saved, 0), version: versions.draft as number });
      expect(queue.draftAlreadySaved).toBe(false);
      expect(queue.dirty).toBe(true);
      expect(draftSavedIn({ ...draftOf(saved, 0), version: versions.draft as number }, { ...saved, version: versions.page as number })).toBe(false);
    });

    it("treats a same-content page at the draft's own or a newer version as proof", () => {
      expect(draftSavedIn(draftOf(saved, 3), saved)).toBe(true);
      expect(draftSavedIn(draftOf(saved, 0), saved)).toBe(true);
      expect(draftSavedIn(draftOf(saved, 4), saved)).toBe(false);
    });

    it("compares whiteboard and slide bodies too, not only the title", () => {
      const board: NotePage = { ...page, kind: "whiteboard", title: "Board", icon: "🧪", blocks: [], version: 5, data: { elements: [{ id: "e1", type: "rectangle", x: 1, y: 2, boundElements: null }], appState: { viewBackgroundColor: "#fff" } } };
      const canvasDraft = (data: Record<string, unknown>, title = "Board ") => ({ title, icon: "🧪", cover: null, coverPosition: null, blocks: [], data, version: 4 });
      const same = new NoteSaveQueue(board, vi.fn(), () => {}, canvasDraft({ appState: { viewBackgroundColor: "#fff" }, elements: [{ boundElements: null, y: 2, x: 1, type: "rectangle", id: "e1" }] }));
      expect(same.draftAlreadySaved).toBe(true);
      expect(same.status).toBe("saved");
      expect(same.version).toBe(5);
      const moved = new NoteSaveQueue(board, vi.fn(), () => {}, canvasDraft({ elements: [{ id: "e1", type: "rectangle", x: 1, y: 3, boundElements: null }], appState: { viewBackgroundColor: "#fff" } }));
      expect(moved.status).toBe("conflict");
      const background = new NoteSaveQueue(board, vi.fn(), () => {}, canvasDraft({ elements: [{ id: "e1", type: "rectangle", x: 1, y: 2, boundElements: null }], appState: { viewBackgroundColor: "#000" } }));
      expect(background.status).toBe("conflict");
      // 本体の無いページ（一覧の 1 件など）とは同じと言えないので、今まで通り衝突として残す。
      const withoutBody = new NoteSaveQueue({ ...board, data: undefined }, vi.fn(), () => {}, canvasDraft(board.data!));
      expect(withoutBody.status).toBe("conflict");
      // 値が null の別キー同士（{ boundElements: null } と { containerId: null }）を同じと誤認しない。
      const diffNullKey = new NoteSaveQueue(board, vi.fn(), () => {}, canvasDraft({ elements: [{ id: "e1", type: "rectangle", x: 1, y: 2, containerId: null }], appState: { viewBackgroundColor: "#fff" } }));
      expect(diffNullKey.status).toBe("conflict");
    });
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

  describe("a save that reached the server but lost its reply, followed by more typing", () => {
    const body = (title: string) => ({ title, icon: null, cover: null, coverPosition: null, blocks: [] });
    const cut = () => markNetworkSaveError(new TypeError("Failed to fetch"));

    it("recognises its own lost save on the 409 and saves the newer edit on top of it", async () => {
      const save = vi.fn()
        .mockRejectedValueOnce(cut())
        .mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("Lost"), version: 1 }))
        .mockImplementationOnce(async (content, version) => ({ ...page, ...content, version: version + 1 }));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit(body("Lost"));
      expect(await queue.flush()).toBe(false);
      expect(queue.status).toBe("error");
      queue.edit(body("Lost and more"));
      expect(await queue.flush()).toBe(true);
      expect(queue.status).toBe("saved");
      expect(queue.latest).toBeUndefined();
      expect(save).toHaveBeenCalledTimes(3);
      expect(save.mock.calls[1][1]).toBe(0);
      expect(save.mock.calls[2]).toEqual([body("Lost and more"), 1]);
      expect(queue.version).toBe(2);
      expect(queue.dirty).toBe(false);
    });

    it("matches the first of several failed sends, which is the one most likely to have arrived", async () => {
      const save = vi.fn()
        .mockRejectedValueOnce(cut()).mockRejectedValueOnce(cut()).mockRejectedValueOnce(cut())
        .mockRejectedValueOnce(cut()).mockRejectedValueOnce(cut()).mockRejectedValueOnce(cut())
        .mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("A1"), version: 1 }))
        .mockImplementationOnce(async (content, version) => ({ ...page, ...content, version: version + 1 }));
      const queue = new NoteSaveQueue(page, save, () => {});
      for (const title of ["A1", "A2", "A3", "A4", "A5", "A6"]) {
        queue.edit(body(title));
        expect(await queue.flush()).toBe(false);
      }
      queue.edit(body("A7"));
      expect(await queue.flush()).toBe(true);
      expect(save.mock.calls.at(-1)).toEqual([body("A7"), 1]);
    });

    it("keeps a real conflict when the server holds content this tab never sent", async () => {
      const conflictPage = vi.fn(async (error: NoteSaveError) => error.latest);
      const other = { ...page, ...body("Another tab"), version: 1 };
      const save = vi.fn().mockRejectedValueOnce(cut()).mockRejectedValueOnce(new NoteSaveError("changed", 409, other));
      const queue = new NoteSaveQueue(page, save, () => {}, undefined, { conflictPage });
      queue.edit(body("Mine"));
      await queue.flush();
      queue.edit(body("Mine, more"));
      expect(await queue.flush()).toBe(false);
      expect(queue.status).toBe("conflict");
      expect(queue.latest).toEqual(other);
      expect(queue.content.title).toBe("Mine, more");
      expect(save).toHaveBeenCalledTimes(2);
      expect(conflictPage).toHaveBeenCalledTimes(1);
    });

    it("keeps a conflict when the matching content is not exactly one version ahead, or nothing was lost", async () => {
      const conflictPage = vi.fn(async (error: NoteSaveError) => error.latest);
      // Same content, but another save happened after it.
      const save = vi.fn().mockRejectedValueOnce(cut()).mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("Lost"), version: 2 }));
      const queue = new NoteSaveQueue(page, save, () => {}, undefined, { conflictPage });
      queue.edit(body("Lost"));
      await queue.flush();
      queue.edit(body("Lost, more"));
      expect(await queue.flush()).toBe(false);
      expect(queue.status).toBe("conflict");
      expect(conflictPage).not.toHaveBeenCalled();

      // A 409 with no network failure before it never asks for the page.
      const plain = vi.fn().mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("Typed"), version: 1 }));
      const second = new NoteSaveQueue(page, plain, () => {}, undefined, { conflictPage });
      second.edit(body("Typed"));
      expect(await second.flush()).toBe(false);
      expect(second.status).toBe("conflict");
      expect(conflictPage).not.toHaveBeenCalled();
    });

    it("still recognises the lost save after a server error in between", async () => {
      const save = vi.fn()
        .mockRejectedValueOnce(cut())
        .mockRejectedValueOnce(new NoteSaveError("Internal error", 500))
        .mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("Lost"), version: 1 }))
        .mockImplementationOnce(async (content, version) => ({ ...page, ...content, version: version + 1 }));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit(body("Lost"));
      await queue.flush();
      queue.edit(body("Lost, more"));
      expect(await queue.flush()).toBe(false);
      expect(queue.status).toBe("error");
      queue.edit(body("Lost, more again"));
      expect(await queue.flush()).toBe(true);
      expect(save.mock.calls.at(-1)).toEqual([body("Lost, more again"), 1]);
    });

    it("forgets lost sends once the base version moves, and keeps a conflict when the page cannot be read", async () => {
      const conflictPage = vi.fn(async (): Promise<NotePage | undefined> => { throw cut(); });
      const save = vi.fn()
        .mockRejectedValueOnce(cut())
        .mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, title: "Lost", version: 1 }));
      const queue = new NoteSaveQueue(page, save, () => {}, undefined, { conflictPage });
      queue.edit(body("Lost"));
      await queue.flush();
      queue.edit(body("Lost, more"));
      expect(await queue.flush()).toBe(false);
      expect(queue.status).toBe("conflict");
      expect(queue.dirty).toBe(true);

      // After the latest version is loaded, an old lost send no longer counts.
      const later = vi.fn()
        .mockRejectedValueOnce(cut())
        .mockImplementationOnce(async (content, version) => ({ ...page, ...content, version: version + 1 }))
        .mockRejectedValueOnce(new NoteSaveError("changed", 409, { ...page, ...body("Gone"), version: 2 }));
      const third = new NoteSaveQueue(page, later, () => {});
      third.edit(body("Gone"));
      await third.flush();
      third.loadLatest({ ...page, ...body("Server"), version: 1 });
      third.edit(body("Next"));
      expect(await third.flush()).toBe(true);
      third.edit(body("After"));
      expect(await third.flush()).toBe(false);
      expect(third.status).toBe("conflict");
    });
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

describe("page autosave queue with leave saves sent outside the queue", () => {
  const content = (title: string) => ({ title, icon: null, cover: null, coverPosition: null, blocks: [] });

  it("lets its own save answer an out-of-order leave-save failure, and clears stale error/latest once saved", async () => {
    let finish!: (value: NotePage) => void;
    const save = vi.fn(() => new Promise<NotePage>((resolve) => { finish = resolve; }));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit(content("A"));
    const flight = queue.flush();
    queue.edit(content("AB"));
    // 遅れて届いた離脱保存の 409（保存中だった A が先に確定しただけ）を、キュー自身の答えより先に衝突として出さない。
    queue.applyExternalFailure(2, 409, "changed", { ...page, title: "A", version: 1 });
    expect(queue.status).not.toBe("conflict");
    finish({ ...page, title: "A", version: 1 });
    await Promise.resolve();
    await Promise.resolve();
    finish({ ...page, title: "AB", version: 2 });
    expect(await flight).toBe(true);
    expect(queue).toMatchObject({ status: "saved", error: "", latest: undefined, version: 2, dirty: false });
  });

  it("does not let an older leave-save failure replace a newer conflict, and a newer leave-save success lifts a stale one", async () => {
    const latest = { ...page, title: "Other tab", version: 5 };
    const save = vi.fn().mockRejectedValue(new NoteSaveError("Conflict", 409, latest));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit(content("A"));
    queue.edit(content("AB"));
    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("conflict");
    // 古いリビジョン（1）の離脱保存の失敗は、新しいリビジョン（2）の本当の衝突を上書きしない。
    queue.applyExternalFailure(1, 500, "Server error");
    expect(queue).toMatchObject({ status: "conflict", latest });
    // 古いリビジョンの離脱保存が成功しても、より新しい版の本当の衝突は解かない。
    queue.applyExternalSave(1, { ...page, title: "A", version: 1 });
    expect(queue).toMatchObject({ status: "conflict", latest, dirty: true });
  });

  it("resolves a conflict that only came from an older revision once a leave save of a newer revision is confirmed", async () => {
    const save = vi.fn().mockRejectedValueOnce(new NoteSaveError("Conflict", 409, { ...page, version: 1 }));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit(content("A"));
    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("conflict");
    queue.edit(content("AB"));
    queue.applyExternalSave(2, { ...page, title: "AB", version: 2 });
    expect(queue).toMatchObject({ status: "saved", latest: undefined, error: "", dirty: false, version: 2 });
  });

  it("waits for an attached leave save instead of sending the same revision, and falls back to sending after the wait limit", async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (next: { title: string }, version: number) => ({ ...page, ...next, version: version + 1 }));
    const queue = new NoteSaveQueue(page, save, () => {});
    queue.edit(content("A"));
    const never = new Promise<void>(() => {});
    queue.attachExternalSave(1, queue.content, 0, never);
    await vi.advanceTimersByTimeAsync(EXTERNAL_SAVE_WAIT_MS - 1);
    expect(save).not.toHaveBeenCalled();
    expect(queue.status).toBe("saving");
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue).toMatchObject({ status: "saved", dirty: false, version: 1 });
  });

  it("confirms a recovered draft that a closed tab's leave save committed after reopening, then saves the newer typing on top", async () => {
    // サーバー：閉じたタブの離脱保存（下書き A、版 0 基準）が、開き直した後で確定して版 1 になった。
    const server = { title: "A", version: 1 };
    const save = vi.fn(async (next: { title: string }, version: number) => {
      if (version === server.version) {
        server.title = next.title;
        server.version += 1;
        return { ...page, ...next, version: server.version };
      }
      if (next.title === server.title) return { ...page, ...next, version: server.version };
      throw new NoteSaveError("Conflict", 409, { ...page, title: server.title, version: server.version });
    });
    const queue = new NoteSaveQueue({ ...page, version: 0 }, save, () => {}, { ...content("A"), version: 0 });
    expect(queue.status).toBe("pending");
    queue.edit(content("AB"));
    expect(await queue.flush()).toBe(true);
    expect(save.mock.calls.map(([next, version]) => [next.title, version])).toEqual([["AB", 0], ["A", 0], ["AB", 1]]);
    expect(queue).toMatchObject({ status: "saved", version: 2, dirty: false });
    expect(server).toEqual({ title: "AB", version: 2 });
  });

  it("keeps both copies when the recovered draft was not what the server has (a real conflict)", async () => {
    const latest = { ...page, title: "Phone edit", version: 1 };
    const save = vi.fn().mockRejectedValue(new NoteSaveError("Conflict", 409, latest));
    const queue = new NoteSaveQueue({ ...page, version: 0 }, save, () => {}, { ...content("A"), version: 0 });
    queue.edit(content("AB"));
    expect(await queue.flush()).toBe(false);
    // 下書きの確認（A）も 409：本当に別の場所で書き換えられた。手元の AB と最新の両方を残す。
    expect(save).toHaveBeenCalledTimes(2);
    expect(queue).toMatchObject({ status: "conflict", latest, dirty: true });
    expect(queue.draft.title).toBe("AB");
  });

  it("never marks a newer-base draft as saved or rebased against an older page version even if content matches or matcher returns true", () => {
    const matchesUnconfirmedSave = vi.fn().mockReturnValue(true);
    const stalePage = { ...page, title: "First", version: 5 };
    const newerDraft = { ...content("First"), version: 6 };
    const queue = new NoteSaveQueue(stalePage, vi.fn(), () => {}, newerDraft, { matchesUnconfirmedSave });
    expect(queue.draftAlreadySaved).toBe(false);
    expect(queue.draftRebased).toBe(false);
    expect(queue.status).toBe("conflict");
    expect(queue.dirty).toBe(true);
    expect(matchesUnconfirmedSave).not.toHaveBeenCalled();

    // 不正な版（負数・非整数）でも保存済み扱い・付け替え扱いしない。
    for (const badVersion of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const badQueue = new NoteSaveQueue({ ...page, title: "First", version: 0 }, vi.fn(), () => {}, { ...content("First"), version: badVersion }, { matchesUnconfirmedSave });
      expect(badQueue.draftAlreadySaved).toBe(false);
      expect(badQueue.draftRebased).toBe(false);
      expect(badQueue.status).toBe("conflict");
    }
  });

  it("wakes waitForExternal immediately on loadLatest and ignores pre-loadLatest external save results", async () => {
    vi.useFakeTimers();
    try {
      const save = vi.fn(async (next: { title: string }, version: number) => ({ ...page, ...next, version: version + 1 }));
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit(content("Before reload"));
      const staleGen = queue.generation;
      const never = new Promise<void>(() => {});
      queue.attachExternalSave(1, queue.content, 0, never);
      expect(queue.status).toBe("saving");

      // loadLatest clears external wait immediately instead of blocking for 15 seconds.
      queue.loadLatest({ ...page, title: "Server Latest", version: 2 });
      expect(queue.externalRevision).toBeUndefined();
      // Late external save from the old generation must not clobber the reloaded page.
      queue.applyExternalSave(1, { ...page, title: "Before reload", version: 2 }, staleGen);
      queue.applyExternalFailure(1, 409, "stale", { ...page, title: "Other", version: 3 }, staleGen);
      expect(queue).toMatchObject({ status: "saved", version: 2, dirty: false });
      expect(queue.content.title).toBe("Server Latest");

      // Post-loadLatest edit saves immediately without waiting 15s for the old external promise.
      queue.edit(content("After reload"));
      const flushed = await queue.flush();
      expect(flushed).toBe(true);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ title: "After reload" }), 2);
      expect(queue).toMatchObject({ status: "saved", version: 3, dirty: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rebase a live queue on a lost response from another tab", () => {
    const otherTab = vi.fn(() => true);
    const queue = new NoteSaveQueue(page, vi.fn(), () => {}, undefined, { matchesUnconfirmedSave: otherTab });
    queue.edit(content("Independent draft"));
    expect(queue.reconcileServerPage({ ...page, title: "Other tab", version: 1 }, "conflict")).toBe("conflict");
    expect(queue.draft).toMatchObject({ title: "Independent draft", version: 0 });
    expect(otherTab).not.toHaveBeenCalled();
  });

  it("keeps one copy request through retries and reload, but replaces it when the user changes the draft", () => {
    const remote = { ...page, title: "Remote", version: 3 };
    const first = new NoteSaveQueue(remote, vi.fn(), () => {}, { ...content("Local"), version: 1 });
    const request = first.prepareCopy();
    expect(first.prepareCopy()).toBe(request);
    expect(first.draft.copyRequestId).toBe(request);
    expect(first.content).not.toHaveProperty("copyRequestId");
    const next = new NoteSaveQueue(remote, vi.fn(), () => {}, first.draft);
    expect(next.prepareCopy()).toBe(request);
    next.edit(content("Local + more"));
    expect(next.draft.copyRequestId).toBeUndefined();
    expect(next.prepareCopy()).not.toBe(request);
    next.dispose();
  });

  it.each(["Independent draft", "Older edit"])("keeps a newer conflict when a delayed revalidation contains %s", (title) => {
    const changed = vi.fn();
    const queue = new NoteSaveQueue(page, vi.fn(), changed);
    queue.edit(content("Independent draft"));
    const latest = { ...page, title: "Latest edit", version: 3 };
    expect(queue.reconcileServerPage(latest, "newest")).toBe("conflict");
    changed.mockClear();
    expect(queue.reconcileServerPage({ ...page, title, version: 2 }, "older")).toBe("ignored");
    queue.applyExternalFailure(1, 409, "delayed", { ...page, title, version: 2 });
    expect(changed).not.toHaveBeenCalled();
    expect(queue).toMatchObject({ status: "conflict", latest, dirty: true, error: "newest" });
    expect(queue.draft).toMatchObject({ title: "Independent draft", version: 0 });
  });

  it("reconcileServerPage adopts identical content, rebases own lost saves, and prevents stale external saves from clearing real conflicts", async () => {
    // 1. Exact content match -> adopted cleanly without conflict.
    const qAdopt = new NoteSaveQueue(page, vi.fn(), () => {});
    qAdopt.edit(content("Same title"));
    expect(qAdopt.reconcileServerPage({ ...page, title: "Same title", version: 1 }, "conflict")).toBe("adopted");
    expect(qAdopt).toMatchObject({ status: "saved", version: 1, dirty: false, latest: undefined });

    // 2. Own lost save (unconfirmed at v0 -> v1) with further edits -> rebased cleanly onto v1.
    let failOnce = true;
    const save = vi.fn(async (next: { title: string }, version: number) => {
      if (failOnce) {
        failOnce = false;
        throw markNetworkSaveError(new TypeError("offline"));
      }
      return { ...page, ...next, version: version + 1 };
    });
    const qRebase = new NoteSaveQueue(page, save, () => {});
    qRebase.edit(content("Part A"));
    expect(await qRebase.flush()).toBe(false);
    qRebase.edit(content("Part A + B"));
    expect(qRebase.reconcileServerPage({ ...page, title: "Part A", version: 1 }, "conflict")).toBe("rebased");
    expect(qRebase).toMatchObject({ status: "pending", version: 1, dirty: true, latest: undefined });
    expect(await qRebase.flush()).toBe(true);
    expect(qRebase).toMatchObject({ status: "saved", version: 2, dirty: false });

    // 3. Real conflict records failedRevision so out-of-order external save cannot wipe out the conflict.
    const qConflict = new NoteSaveQueue(page, vi.fn(), () => {});
    qConflict.edit(content("Draft 1"));
    qConflict.edit(content("Draft 2"));
    const remote = { ...page, title: "Other Tab", version: 3 };
    expect(qConflict.reconcileServerPage(remote, "Changed in another tab")).toBe("conflict");
    expect(qConflict).toMatchObject({ status: "conflict", latest: remote, dirty: true });
    // Older revision (1) AND same revision (2) with older server version (1 < 3) both keep the conflict intact.
    qConflict.applyExternalSave(1, { ...page, title: "Draft 1", version: 1 });
    expect(qConflict).toMatchObject({ status: "conflict", latest: remote, dirty: true });
    qConflict.applyExternalSave(2, { ...page, title: "Draft 2", version: 2 });
    expect(qConflict).toMatchObject({ status: "conflict", latest: remote, dirty: true });
  });

  it("continues saving a newer edited revision after an older in-flight 413 or 400 failure", async () => {
    for (const status of [413, 400]) {
      let rejectFirst!: (error: Error) => void;
      let calls = 0;
      const save = vi.fn((next: { title: string }, version: number) => {
        calls += 1;
        if (calls === 1) return new Promise<NotePage>((_res, rej) => { rejectFirst = rej; });
        return Promise.resolve({ ...page, ...next, version: version + 1 });
      });
      const queue = new NoteSaveQueue(page, save, () => {});
      queue.edit(content("Too large or invalid"));
      const flight = queue.flush();
      queue.edit(content("Fixed"));
      rejectFirst(new NoteSaveError("Rejected", status));
      expect(await flight).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
      expect(queue).toMatchObject({ status: "saved", version: 1, dirty: false });
      expect(queue.content.title).toBe("Fixed");
    }
  });
});
