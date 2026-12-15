import { describe, expect, it, vi } from "vitest";
import { NoteSaveQueue } from "./note-save-queue";
import { validateNoteContent } from "./note-document";
import { finishDetachedNoteFile } from "./note-image-uploads";
import { flushCanvasEditors, flushCanvasEditorsSync } from "./canvas-flush";
import { noteFileUrl } from "./note-file-keys";

const target = (id: string) => ({ id, type: "image" as const, url: "" });

const image = { name: "uploaded.png", url: noteFileUrl("note-files/user1/00000000-0000-0000-0000-000000000000.png", "uploaded.png") };
const placeholder = (id: string) => ({ id, type: "image", props: { url: "", name: "pasted.png" }, children: [] });
const paragraph = (id: string, children: unknown[] = []) => ({ id, type: "paragraph", props: {}, content: [], children });
const queueWith = (blocks: unknown[]) => new NoteSaveQueue({
  ...validateNoteContent({ title: "note", blocks }), id: "note", version: 2, createdAt: "", updatedAt: "", groupId: null,
}, vi.fn(), vi.fn());

describe("image transfers after navigating away from a note", () => {
  it("patches only the new placeholder and keeps later edits and nested structure", () => {
    const queue = queueWith([paragraph("root", [placeholder("new")])]);
    const before = queue.content;
    queue.edit({ ...before, title: "new title" });
    finishDetachedNoteFile(queue, 0, target("old"), image);
    expect(queue.content.blocks).toBe(before.blocks);
    finishDetachedNoteFile(queue, 0, target("new"), image);
    expect(queue.content.title).toBe("new title");
    expect(queue.content.blocks[0].children[0]).toMatchObject({ id: "new", props: image });
    expect(before.blocks[0].children[0]).toMatchObject({ props: { url: "" } });
    const after = queue.content;
    finishDetachedNoteFile(queue, 0, target("new"), null);
    expect(queue.content).toBe(after);
    queue.dispose();
  });

  it("restores only the original empty paragraph or removes only the failed insertion", () => {
    const queue = queueWith([placeholder("pasted"), paragraph("body"), placeholder("extra")]);
    const old = validateNoteContent({ title: "", blocks: [paragraph("empty")] }).blocks[0];
    finishDetachedNoteFile(queue, 0, target("pasted"), null, old);
    finishDetachedNoteFile(queue, 0, target("extra"), null);
    expect(queue.content.blocks).toEqual([paragraph("empty"), paragraph("body")]);
    queue.dispose();
  });

  it("cancels an undone transfer and skips its remaining files even after the editor detaches", () => {
    const queue = queueWith([paragraph("first", [placeholder("a"), placeholder("b")])]);
    const watch = queue.uploads.begin(target("a"), 0)!;
    queue.edit({ ...queue.content, title: "Keep uploading during edits" });
    expect(watch.signal.aborted).toBe(false);
    queue.edit({ ...queue.content, blocks: [] });
    expect(watch.signal.aborted).toBe(true);
    expect(queue.uploads.begin(target("b"), 0)).toBeNull();
    expect(flushCanvasEditorsSync(queue.pageId)).toBe(false);
    queue.dispose();
  });

  it("counts uploads separately from saved text, draft recovery and save failures", async () => {
    const page = queueWith([placeholder("a"), placeholder("b")]).page;
    const save = vi.fn(async (content, version) => ({ ...page, ...content, version: version + 1 }));
    const queue = new NoteSaveQueue(page, save, vi.fn());
    const first = queue.uploads.begin(target("a"), 0)!;
    const last = queue.uploads.begin(target("b"), 0)!;
    expect(queue.readCurrent()).toMatchObject({ status: "pending", dirty: false });
    expect(await queue.flush()).toBe(false);
    expect(save).not.toHaveBeenCalled();
    queue.edit({ ...queue.content, title: "Edited while uploading" });
    expect(await queue.flush()).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(queue.readCurrent()).toMatchObject({ status: "pending", dirty: false, version: 3 });
    expect(queue.draft).not.toHaveProperty("uploadIds");
    const ready = flushCanvasEditors(queue.pageId);
    first.finish(true, () => finishDetachedNoteFile(queue, 0, target("a"), image));
    expect(queue.readCurrent().uploadIds).toEqual(new Set(["b"]));
    save.mockRejectedValueOnce(new Error("offline"));
    expect(await queue.flush()).toBe(false);
    expect(queue.status).toBe("error");
    last.finish(false);
    expect(await ready).toBe(false);
    expect(queue.status).toBe("error");
    expect(await queue.flush()).toBe(true);
    expect(queue.status).toBe("saved");
    expect(await flushCanvasEditors(queue.pageId)).toBe(true);
    queue.dispose();
  });

  it.each(["dispose", "replace", "lock", "remove"] as const)("aborts immediately on %s without touching the new version", async (action) => {
    const queue = queueWith([placeholder("a")]);
    const task = queue.uploads.begin(target("a"), 0)!;
    const flush = flushCanvasEditors(queue.pageId);
    if (action === "dispose") queue.dispose();
    if (action === "replace") queue.loadLatest(queue.page);
    if (action === "lock") { queue.page = { ...queue.page, locked: true }; queue.notify(); }
    if (action === "remove") { queue.gone = true; queue.notify(); }
    expect(task.signal.aborted).toBe(true);
    expect(await flush).toBe(false);
    expect(queue.uploadIds.size).toBe(0);
    expect(flushCanvasEditorsSync(queue.pageId)).toBe(false);
    const late = vi.fn();
    task.finish(true, late);
    expect(late).not.toHaveBeenCalled();
    queue.dispose();
  });

  it("does not complete an old upload after the queue was replaced, locked, trashed or changed owners", () => {
    const queue = queueWith([placeholder("pending")]);
    queue.loadLatest(queue.page);
    finishDetachedNoteFile(queue, 0, target("pending"), image);
    queue.page = { ...queue.page, locked: true };
    finishDetachedNoteFile(queue, 1, target("pending"), image);
    queue.page = { ...queue.page, locked: false };
    queue.gone = true;
    finishDetachedNoteFile(queue, 1, target("pending"), image);
    queue.gone = false;
    queue.dispose();
    finishDetachedNoteFile(queue, 1, target("pending"), image);
    expect(queue.dirty).toBe(false);
    const other = new NoteSaveQueue(queue.page, vi.fn(), vi.fn(), undefined, { canAutoRetry: () => false });
    finishDetachedNoteFile(other, 0, target("pending"), image);
    expect(other.dirty).toBe(false);
  });
});
