import { describe, expect, it, vi } from "vitest";
import { NoteSaveQueue } from "./note-save-queue";
import { validateNoteContent } from "./note-document";
import { finishDetachedNoteImage, watchNoteImage } from "./note-image-uploads";
import { noteFileUrl } from "./note-file-keys";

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
    finishDetachedNoteImage(queue, 0, "old", image);
    expect(queue.content.blocks).toBe(before.blocks);
    finishDetachedNoteImage(queue, 0, "new", image);
    expect(queue.content.title).toBe("new title");
    expect(queue.content.blocks[0].children[0]).toMatchObject({ id: "new", props: image });
    expect(before.blocks[0].children[0]).toMatchObject({ props: { url: "" } });
    const after = queue.content;
    finishDetachedNoteImage(queue, 0, "new", null);
    expect(queue.content).toBe(after);
    queue.dispose();
  });

  it("restores only the original empty paragraph or removes only the failed insertion", () => {
    const queue = queueWith([placeholder("pasted"), paragraph("body"), placeholder("extra")]);
    const old = validateNoteContent({ title: "", blocks: [paragraph("empty")] }).blocks[0];
    finishDetachedNoteImage(queue, 0, "pasted", null, old);
    finishDetachedNoteImage(queue, 0, "extra", null);
    expect(queue.content.blocks).toEqual([paragraph("empty"), paragraph("body")]);
    queue.dispose();
  });

  it("cancels an undone transfer and skips its remaining files even after the editor detaches", () => {
    const queue = queueWith([paragraph("first", [placeholder("a"), placeholder("b")])]);
    const watch = watchNoteImage(queue, 0, "a")!;
    queue.edit({ ...queue.content, title: "Keep uploading during edits" });
    expect(watch.signal.aborted).toBe(false);
    queue.edit({ ...queue.content, blocks: [] });
    expect(watch.signal.aborted).toBe(true);
    expect(watchNoteImage(queue, 0, "b")).toBeNull();
    watch.stop();
    queue.dispose();
  });

  it("does not complete an old upload after the queue was replaced, locked, trashed or changed owners", () => {
    const queue = queueWith([placeholder("pending")]);
    queue.loadLatest(queue.page);
    finishDetachedNoteImage(queue, 0, "pending", image);
    queue.page = { ...queue.page, locked: true };
    finishDetachedNoteImage(queue, 1, "pending", image);
    queue.page = { ...queue.page, locked: false };
    queue.gone = true;
    finishDetachedNoteImage(queue, 1, "pending", image);
    queue.gone = false;
    queue.dispose();
    finishDetachedNoteImage(queue, 1, "pending", image);
    expect(queue.dirty).toBe(false);
    const other = new NoteSaveQueue(queue.page, vi.fn(), vi.fn(), undefined, { canAutoRetry: () => false });
    finishDetachedNoteImage(other, 0, "pending", image);
    expect(other.dirty).toBe(false);
  });
});
