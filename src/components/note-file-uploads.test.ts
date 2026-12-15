import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushCanvasEditors, flushCanvasEditorsSync } from "@/lib/canvas-flush";
import { validateNoteContent } from "@/lib/note-document";
import { noteFileUrl } from "@/lib/note-file-keys";
import { NoteSaveQueue } from "@/lib/note-save-queue";
import { attachUploadEditor, noteUploadLabels, uploadNoteFiles } from "./note-file-uploads";

const image = (id: string, url = "") => ({ id, type: "image" as const, url });
const upload = (name: string) => ({
  name,
  url: noteFileUrl("note-files/user1/00000000-0000-0000-0000-000000000000.png", name),
});
const job = (id: string, name: string, url = "") => ({ file: new File(["data"], name), target: image(id, url) });
const queueWith = (...targets: ReturnType<typeof image>[]) => new NoteSaveQueue({
  ...validateNoteContent({ title: "A", blocks: targets.map(({ id, type, url }) => ({
    id, type, props: { url, caption: "Keep me" }, children: [],
  })) }), id: "page", version: 1, createdAt: "", updatedAt: "", groupId: null,
}, vi.fn(), vi.fn());

function uploads() {
  const requests: { signal: AbortSignal; resolve: (response: Response) => void; reject: (err: Error) => void }[] = [];
  vi.stubGlobal("fetch", vi.fn((_url, init) => new Promise<Response>((resolve, reject) => {
    requests.push({ signal: init.signal, resolve, reject });
  })));
  return requests;
}

afterEach(() => vi.unstubAllGlobals());

describe("note uploads from the file panel and clipboard", () => {
  it("decorates pending empty blocks with the localized label even on remount, without changing the document", async () => {
    const { window, document } = parseHTML("<html><body></body></html>");
    vi.stubGlobal("document", document);
    vi.stubGlobal("window", window);
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("getComputedStyle", () => ({ whiteSpace: "pre-wrap" }));
    const schema = new Schema({ nodes: {
      doc: { content: "blockContainer+" },
      blockContainer: { attrs: { id: { default: "" } }, content: "image", toDOM: () => ["div", 0] },
      image: { attrs: { url: { default: "" } }, toDOM: () => ["div", { "data-file-block": "" }] },
      text: {},
    } });
    const doc = schema.node("doc", null, ["a", "b"].map((id) => schema.node("blockContainer", { id }, schema.node("image"))));
    const queue = queueWith(image("a"), image("b"));
    const first = queue.uploads.begin(image("a"), 0)!;
    const { prosemirrorPlugins } = noteUploadLabels(queue, "正在上传…")({ editor: {} as never });
    const view = new EditorView(document.body, { state: EditorState.create({ doc, plugins: prosemirrorPlugins }) });
    try {
      const labels = () => [...view.dom.querySelectorAll("[data-note-upload]")].map((node) => node.getAttribute("aria-label"));
      expect(labels()).toEqual(["正在上传…"]);
      const second = queue.uploads.begin(image("b"), 0)!;
      await Promise.resolve();
      expect(labels()).toEqual(["正在上传…", "正在上传…"]);
      first.finish(true);
      second.finish(false);
      await Promise.resolve();
      expect(labels()).toEqual([]);
      expect(view.state.doc).toBe(doc);
    } finally {
      view.destroy();
      queue.dispose();
    }
  });

  it("finishes a chooser upload in the original queue after navigation and preserves later edits", async () => {
    const requests = uploads();
    const queue = queueWith(image("a"));
    const stale = vi.fn();
    const detach = attachUploadEditor(queue, stale);
    const result = uploadNoteFiles(queue, [job("a", "chosen.png")]);
    detach();
    queue.edit({ ...queue.content, title: "Latest" });
    requests[0].resolve(Response.json(upload("chosen.png"), { status: 201 }));
    expect(await result).toBe("uploaded");
    expect(stale).not.toHaveBeenCalled();
    expect(queue.content).toMatchObject({ title: "Latest", blocks: [{ props: { ...upload("chosen.png"), caption: "Keep me" } }] });
    expect(queue.uploadIds.size).toBe(0);
    expect(queue.dirty).toBe(true);
    queue.dispose();
  });

  it.each([true, false])("only commits the latest choice even when the old request finishes first=%s", async (oldFirst) => {
    const requests = uploads();
    const url = upload("initial.png").url;
    const queue = queueWith(image("a", url));
    const first = uploadNoteFiles(queue, [job("a", "old.png", url)]);
    const next = uploadNoteFiles(queue, [job("a", "new.png", url)]);
    expect(requests[0].signal.aborted).toBe(true);
    const finishOld = async () => {
      requests[0].resolve(Response.json(upload("old.png")));
      expect(await first).toBe("cancelled");
    };
    if (oldFirst) await finishOld();
    expect(queue.uploadIds.has("a")).toBe(true);
    requests[1].resolve(Response.json(upload("new.png")));
    expect(await next).toBe("uploaded");
    if (!oldFirst) await finishOld();
    expect(queue.content.blocks[0].props).toMatchObject({ ...upload("new.png"), caption: "Keep me" });
    expect(flushCanvasEditorsSync(queue.pageId)).toBe(false);
    queue.dispose();
  });

  it("does not pass a result to a different queue even if the block and page IDs match", async () => {
    const requests = uploads();
    const first = queueWith(image("a"));
    const second = queueWith(image("a"));
    const result = uploadNoteFiles(first, [job("a", "first.png")]);
    const other = uploadNoteFiles(second, [job("a", "second.png")]);
    const reopened = vi.fn();
    const detach = attachUploadEditor(first, reopened);
    requests[0].resolve(Response.json(upload("first.png")));
    await result;
    expect(reopened).toHaveBeenCalledWith(image("a"), upload("first.png"), undefined);
    expect(first.content.blocks[0].props).toMatchObject(upload("first.png"));
    expect(requests[1].signal.aborted).toBe(false);
    expect(second.uploadIds.has("a")).toBe(true);
    second.dispose();
    requests[1].resolve(Response.json(upload("second.png")));
    expect(await other).toBe("cancelled");
    detach();
    first.dispose();
  });

  it("skips queued replacements and rolls back just the failed paste while retaining the chooser block", async () => {
    const requests = uploads();
    const queue = queueWith(image("a"), image("b"), image("c"));
    const error = vi.fn();
    const batch = uploadNoteFiles(queue, ["a", "b", "c"].map((id) => ({ ...job(id, id + ".png"), insertion: {} })), error);
    expect(queue.uploadIds).toEqual(new Set(["a", "b", "c"]));
    const replacement = uploadNoteFiles(queue, [job("b", "replace.png")], error);
    const flush = flushCanvasEditors(queue.pageId);
    requests[1].reject(new TypeError("network"));
    await replacement;
    requests[0].reject(new TypeError("network"));
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(queue.uploadIds).toEqual(new Set(["c"]));
    requests[2].resolve(Response.json(upload("c.png")));
    await batch;
    expect(await flush).toBe(false);
    expect(error).toHaveBeenCalledWith("Upload failed. Try again.", queue);
    expect(queue.content.blocks).toMatchObject([{ id: "b", props: { url: "" } }, { id: "c", props: upload("c.png") }]);
    expect(await flushCanvasEditors(queue.pageId)).toBe(true);
    queue.dispose();
  });
});
