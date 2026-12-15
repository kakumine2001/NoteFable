import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "@tiptap/pm/state";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { noteCaretPosition, readNoteCaret } from "./note-caret";
import { focusNewNoteTitle, requestNoteTitleFocus, trackNotePosition, type NoteEditorConnection } from "./note-position";
import { NoteSaveQueue } from "./note-save-queue";

afterEach(() => vi.unstubAllGlobals());

it("addresses a collapsed caret within its nested block across inserts, never a range or a missing block", () => {
  const editor = BlockNoteEditor.create({ initialContent: [
    { id: "parent", type: "paragraph", children: [{ id: "child", type: "paragraph", content: ["散歩", { type: "text", text: "🌸", styles: { bold: true } }, "記録"] }] },
  ] });
  editor.setTextCursorPosition("child", "start");
  const pos = editor.prosemirrorState.selection.from + 4;
  editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, pos)));
  const caret = readNoteCaret(editor.prosemirrorState)!;
  expect(caret).toEqual({ blockId: "child", offset: 4 });
  editor.insertBlocks([{ type: "paragraph", content: "An earlier paragraph" }], "parent", "before");
  const next = noteCaretPosition(editor.prosemirrorState, caret)!;
  expect(next).toBeGreaterThan(pos);
  expect(editor.prosemirrorState.doc.resolve(next).parentOffset).toBe(4);
  editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, next, next + 1)));
  expect(readNoteCaret(editor.prosemirrorState)).toBeNull();
  editor.updateBlock("child", { content: "x" });
  expect(noteCaretPosition(editor.prosemirrorState, caret)).toBeNull();
  editor.removeBlocks(["child"]);
  expect(noteCaretPosition(editor.prosemirrorState, caret)).toBeNull();
});

const page = { id: "a", title: "Untitled", icon: null, cover: null, coverPosition: null, blocks: [], version: 0, groupId: null, createdAt: "", updatedAt: "" };
function queueFor(isCurrent = () => true) {
  return new NoteSaveQueue(page, async (content, version) => ({ ...page, ...content, version: version + 1 }), () => {}, undefined, { canAutoRetry: isCurrent });
}

function mount(queue: NoteSaveQueue, embedded = false) {
  const { document, window } = parseHTML('<html><body><input><div class="notes-workspace"><textarea></textarea><div class="bn-editor"></div></div></body></html>');
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  const title = document.querySelector("textarea")!;
  const root = title.parentElement!;
  Object.defineProperty(root, "clientHeight", { value: 600 });
  root.scrollTop = 0;
  const editor = { readCaret: () => ({ blockId: "b", offset: 42, top: 33 }), restoreCaret: vi.fn(), focusStart: vi.fn(), locating: vi.fn(() => false) };
  const connection: NoteEditorConnection = { current: editor };
  const leave = trackNotePosition(queue, queue.generation, title, connection, embedded)!;
  const ready = () => connection.ready?.(editor);
  const write = () => root.querySelector(".bn-editor")!.dispatchEvent(new window.Event("focusin", { bubbles: true }));
  return { title, root, editor, leave, ready, write, document };
}

describe("note visits", () => {
  it("waits for the new title to become editable, focuses once, and yields if the user moved elsewhere", () => {
    const queue = queueFor();
    const { title, document } = mount(queue);
    const focus = vi.spyOn(title, "focus");
    requestNoteTitleFocus(queue, null);
    title.disabled = true;
    focusNewNoteTitle(queue, title, false);
    expect(focus).not.toHaveBeenCalled();
    title.disabled = false;
    focusNewNoteTitle(queue, title, false);
    focusNewNoteTitle(queue, title, false);
    expect(focus).toHaveBeenCalledOnce();
    requestNoteTitleFocus(queue, null);
    Object.defineProperty(document, "activeElement", { value: document.querySelector("input") });
    focusNewNoteTitle(queue, title, false);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("keeps positions across autosave and rapid visits, with no focus in an embedded editor", async () => {
    const queue = queueFor();
    const first = mount(queue);
    first.write();
    first.root.scrollTop = 920;
    first.leave();
    queue.edit({ ...queue.content, title: "Typing" });
    await queue.flush();
    mount(queue).leave(); // switched away before the editor loaded
    const desktop = mount(queue);
    desktop.ready();
    expect(desktop.root.scrollTop).toBe(920);
    expect(desktop.editor.restoreCaret).toHaveBeenCalledWith({ blockId: "b", offset: 42, top: 33 }, expect.anything());
    const embed = mount(queue, true);
    embed.ready();
    expect(embed.root.scrollTop).toBe(920);
    expect(embed.editor.restoreCaret).not.toHaveBeenCalled();
  });

  it("uses the latest position when chat keeps the original editor mounted, unless another action already won", async () => {
    const queue = queueFor();
    const first = mount(queue);
    first.write();
    first.root.scrollTop = 744;
    first.leave();
    const returned = mount(queue);
    await Promise.resolve();
    expect(returned.root.scrollTop).toBe(744);
    expect(returned.editor.restoreCaret).toHaveBeenCalledOnce();
    returned.ready();
    expect(returned.editor.restoreCaret).toHaveBeenCalledOnce();
    const interrupted = mount(queue);
    interrupted.root.dispatchEvent(new window.Event("pointerdown"));
    await Promise.resolve();
    expect(interrupted.root.scrollTop).toBe(0);
  });

  it.each(["search", "scroll", "pointer", "dialog", "workspace", "identity", "deleted", "replaced"])("yields to %s", (reason) => {
    let current = true;
    const queue = queueFor(() => current);
    const first = mount(queue);
    first.write();
    first.root.scrollTop = 980;
    first.leave();
    const next = mount(reason === "workspace" ? queueFor() : queue);
    if (reason === "search") next.editor.locating.mockReturnValue(true);
    if (reason === "scroll") next.root.scrollTop = 84;
    if (reason === "pointer") next.root.dispatchEvent(new window.Event("pointerdown"));
    if (reason === "dialog") next.document.body.insertAdjacentHTML("beforeend", "<dialog open></dialog>");
    if (reason === "identity") current = false;
    if (reason === "deleted") queue.dispose();
    if (reason === "replaced") queue.loadLatest({ ...page, version: 2 });
    next.ready();
    expect(next.root.scrollTop).toBe(reason === "scroll" ? 84 : 0);
    expect(next.editor.restoreCaret).not.toHaveBeenCalled();
  });
});
