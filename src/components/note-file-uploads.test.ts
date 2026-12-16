import { BlockNoteEditor, removeAndInsertBlocks } from "@blocknote/core";
import { closeHistory, history, undoDepth } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushCanvasEditors, flushCanvasEditorsSync } from "@/lib/canvas-flush";
import { validateNoteContent } from "@/lib/note-document";
import { noteFileUrl } from "@/lib/note-file-keys";
import { NoteSaveQueue } from "@/lib/note-save-queue";
import { attachUploadEditor, noteUploadLabels, pasteNoteFiles, rollbackNotePaste, uploadNoteFiles } from "./note-file-uploads";
import { moveNoteBlocks } from "./note-columns";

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

function pasteEditor() {
  const requests = uploads();
  const editor = BlockNoteEditor.create({
    initialContent: [{ id: "p", type: "paragraph", content: "Before" }, { id: "q", type: "paragraph" }],
  });
  editor._tiptapEditor.registerPlugin(history());
  const queue = new NoteSaveQueue({
    ...validateNoteContent({ title: "Photo", blocks: editor.document }),
    id: "page", version: 1, createdAt: "", updatedAt: "", groupId: null,
  }, vi.fn(), vi.fn());
  const { prosemirrorPlugins } = noteUploadLabels(queue, "Uploading…")({ editor });
  editor._tiptapEditor.registerPlugin(prosemirrorPlugins![0]);
  const stop = editor.onChange(() => queue.edit(validateNoteContent({ title: "Photo", blocks: editor.document })));
  const detach = attachUploadEditor(queue, ({ id }, file, original) => {
    if (file) editor.updateBlock(id, { props: file });
    else editor.transact(tr => rollbackNotePaste(tr, id, original));
  }, editor);
  const paste = (ids: string[], replace = false, after = "p") => {
    const placeholders = ids.map(id => ({ id, type: "image" as const, props: { name: id + ".png" } }));
    const original = replace ? queue.content.blocks.find(block => block.id === "q") : undefined;
    return pasteNoteFiles(editor, queue, ids.map((id, i) => ({ ...job(id, id + ".png"), insertion: { original: i === 0 ? original : undefined } })), tr => {
      if (replace) removeAndInsertBlocks<typeof editor.schema.blockSchema, typeof editor.schema.inlineContentSchema, typeof editor.schema.styleSchema>(
        tr, ["q"], placeholders, { fixColumns: false },
      );
      else editor.insertBlocks(placeholders, after, "after");
    });
  };
  const close = () => { detach(); stop(); queue.dispose(); };
  return { editor, queue, requests, paste, close };
}

describe("paste and drop history", () => {
  it("keeps a completed photo when undoing a nested deletion after the note was reopened", async () => {
    const { editor, requests, paste, queue, close } = pasteEditor();
    try {
      editor.updateBlock("p", { children: [{ id: "child", type: "paragraph", content: "Nested" }] });
      const pending = paste(["a"], false, "child");
      const reopened = BlockNoteEditor.create({ initialContent: structuredClone(editor.document) });
      reopened._tiptapEditor.registerPlugin(history());
      const { prosemirrorPlugins } = noteUploadLabels(queue, "Uploading…")({ editor: reopened });
      reopened._tiptapEditor.registerPlugin(prosemirrorPlugins![0]);
      const stop = reopened.onChange(() => queue.edit(validateNoteContent({ title: "Photo", blocks: reopened.document })));
      const detach = attachUploadEditor(queue, ({ id }, file, original) => {
        if (file) reopened.updateBlock(id, { props: file });
        else reopened.transact(tr => rollbackNotePaste(tr, id, original));
      }, reopened);
      try {
        reopened.removeBlocks(["child"]);
        requests[0].resolve(Response.json(upload("a.png")));
        await pending;
        expect(reopened.getBlock("a")?.props).toMatchObject(upload("a.png"));
        reopened.undo();
        await Promise.resolve();
        expect(reopened.getBlock("p")?.children.map(b => b.id)).toEqual(["child", "a"]);
        expect(reopened.getBlock("a")?.props).toMatchObject(upload("a.png"));
        expect(queue.content.blocks[0].children?.[1].props).toMatchObject(upload("a.png"));
        expect(requests).toHaveLength(1);
      } finally { detach(); stop(); }
    } finally { close(); }
  });

  it.each(["rejected", "undone"])("never resubmits a discarded photo after a replacement is %s", async outcome => {
    const { editor, requests, paste, queue, close } = pasteEditor();
    try {
      const initial = paste(["old"]);
      const replacement = uploadNoteFiles(queue, [job("old", "new.png")]);
      expect(requests[0].signal.aborted).toBe(true);
      if (outcome === "rejected") {
        requests[1].reject(new TypeError("offline"));
        await replacement;
        editor.removeBlocks(["old"]);
        editor.undo();
      } else {
        editor.undo();
        expect(requests[1].signal.aborted).toBe(true);
        editor.redo();
        requests[1].resolve(Response.json(upload("new.png")));
      }
      await Promise.resolve();
      // The abandoned response can arrive after the user has already redone the edit.
      requests[0].resolve(Response.json(upload("old.png")));
      await Promise.all([initial, replacement]);
      expect(requests).toHaveLength(2);
      expect(editor.getBlock("old")?.props).toMatchObject({ url: "" });
    } finally { close(); }
  });

  it.each([false, true])("keeps the final image when undoing a move made during upload (replace %s)", async replace => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      const done = paste(["a"], replace);
      const block = editor.getBlock("a")!;
      moveNoteBlocks(editor, ["a"], () => editor.insertBlocks([block], "p", "before"));
      requests[0].resolve(Response.json(upload("a.png")));
      await done;
      expect(editor.document[0].props).toMatchObject(upload("a.png"));
      editor.undo();
      await Promise.resolve();
      expect(editor.document[1].props).toMatchObject(upload("a.png"));
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      await Promise.resolve();
      expect(editor.document[1].props).toMatchObject(upload("a.png"));
      editor.redo();
      await Promise.resolve();
      expect(editor.document[0].props).toMatchObject(upload("a.png"));
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });

  it.each([false, true])("skips a failed paste beneath later typing in both directions (replace %s)", async replace => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      editor.updateBlock("p", { content: "First change" });
      const typed = editor.document;
      const done = paste(["a"], replace);
      editor.updateBlock("p", { content: "Second change" });
      requests[0].reject(new TypeError("offline"));
      await done;
      const after = editor.document;
      editor.undo();
      expect(editor.document).toEqual(typed);
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      expect(editor.document).toEqual(typed);
      editor.redo();
      expect(editor.document).toEqual(after);
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });

  it("skips a rolled-back insertion after ProseMirror trims the oldest history entries", async () => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      for (let i = 1; i <= 119; i++) {
        editor.transact(closeHistory);
        editor.updateBlock("p", { content: String(i) });
      }
      const done = paste(["a"]);
      expect(undoDepth(editor.prosemirrorState)).toBe(120);
      editor.updateBlock("q", { content: "after" });
      expect(undoDepth(editor.prosemirrorState)).toBe(100);
      requests[0].reject(new TypeError("offline"));
      await done;
      editor.undo();
      editor.undo();
      expect(editor.getBlock("p")?.content).toMatchObject([{ text: "118" }]);
    } finally { close(); }
  });

  it.each([false, true])("restores deleted nested text across a failed paste (later typing %s)", async typedLater => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      editor.updateBlock("p", { children: [{ id: "child", type: "paragraph", content: "Nested" }] });
      const done = paste(["a"], false, "child");
      editor.removeBlocks(["child"]);
      if (typedLater) {
        editor.transact(closeHistory);
        editor.updateBlock("q", { content: "Later" });
      }
      requests[0].reject(new TypeError("offline"));
      await done;
      expect(editor.getBlock("p")?.children).toEqual([]);
      expect(editor.document.map(block => block.id)).toEqual(["p", "q"]);
      if (typedLater) {
        editor.undo();
        await Promise.resolve();
        expect(editor.getBlock("p")?.children).toEqual([]);
        expect(editor.getBlock("q")?.content).toEqual([]);
      }
      editor.undo();
      await Promise.resolve();
      expect(editor.getBlock("p")?.children.map(child => child.id)).toEqual(["child"]);
      editor.redo();
      await Promise.resolve();
      expect(editor.getBlock("p")?.children).toEqual([]);
      if (typedLater) {
        editor.redo();
        await Promise.resolve();
        expect(editor.getBlock("q")?.content).toMatchObject([{ text: "Later" }]);
      }
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });

  it.each([true, false])("undoes the entire paste and redoes the completed image without uploading again (empty paragraph %s)", async replace => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      const done = paste(["a"], replace);
      requests[0].resolve(Response.json(upload("a.png")));
      await done;
      const after = editor.document;
      expect(editor.getBlock("a")?.props).toMatchObject(upload("a.png"));
      expect(undoDepth(editor.prosemirrorState)).toBe(1);
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      await Promise.resolve();
      expect(editor.document).toEqual(after);
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });

  it("keeps typing after a paste independently undoable when the URL arrives late", async () => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      const done = paste(["a"]);
      editor.updateBlock("p", { content: "Typed during upload" });
      requests[0].resolve(Response.json(upload("a.png")));
      await done;
      editor.undo();
      expect(editor.getBlock("a")?.props).toMatchObject(upload("a.png"));
      expect(editor.getBlock("p")).toEqual(before[0]);
      editor.undo();
      expect(editor.document).toEqual(before);
    } finally { close(); }
  });

  it.each([false, true])("does not consume the next undo or resurrect a failed paste (empty paragraph %s)", async replace => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      editor.updateBlock("p", { content: "Typed before the paste" });
      const typed = editor.document;
      const done = paste(["a"], replace);
      requests[0].reject(new TypeError("offline"));
      await done;
      expect(editor.document).toEqual(typed);
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      expect(editor.document).toEqual(typed);
      editor.redo();
      expect(editor.document).toEqual(typed);
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });

  it("restarts only unfinished files on explicit redo and ignores the abandoned upload", async () => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      const done = paste(["a", "b"]);
      requests[0].resolve(Response.json(upload("a.png")));
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      editor.undo();
      expect(requests[1].signal.aborted).toBe(true);
      expect(editor.document).toEqual(before);
      editor.redo();
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      requests[1].resolve(Response.json(upload("discarded.png")));
      await done;
      requests[2].resolve(Response.json(upload("b.png")));
      await vi.waitFor(() => expect(editor.getBlock("b")?.props).toMatchObject(upload("b.png")));
      expect(editor.getBlock("a")?.props).toMatchObject(upload("a.png"));
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      await Promise.resolve();
      expect(requests).toHaveLength(3);
    } finally { close(); }
  });

  it.each([0, 1])("undoes a partial batch without duplicating the original paragraph (failed index %s)", async failed => {
    const { editor, requests, paste, close } = pasteEditor();
    try {
      const before = editor.document;
      const ids = ["a", "b"];
      const done = paste(ids, true);
      for (const [index, id] of ids.entries()) {
        await vi.waitFor(() => expect(requests[index]).toBeDefined());
        if (index === failed) requests[index].reject(new TypeError("offline"));
        else requests[index].resolve(Response.json(upload(id + ".png")));
      }
      await done;
      const saved = editor.document;
      expect(editor.getBlock(ids[failed])).toBeUndefined();
      expect(editor.getBlock(ids[1 - failed])?.props).toMatchObject(upload(ids[1 - failed] + ".png"));
      editor.undo();
      expect(editor.document).toEqual(before);
      editor.redo();
      expect(editor.document).toEqual(saved);
    } finally { close(); }
  });

  it("does not restart an interrupted paste after the editor loses its owner", async () => {
    const { editor, requests, paste, queue, close } = pasteEditor();
    try {
      const pending = paste(["a"]);
      editor.undo();
      editor.redo();
      queue.dispose();
      requests[0].resolve(Response.json(upload("late.png")));
      await pending;
      expect(requests).toHaveLength(1);
    } finally { close(); }
  });
});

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
