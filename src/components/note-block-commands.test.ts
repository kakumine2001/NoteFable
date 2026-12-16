import { BlockNoteEditor } from "@blocknote/core";
import { getDefaultSlashMenuItems, SuggestionMenu } from "@blocknote/core/extensions";
import { history, redoDepth, undoDepth } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { describe, expect, it, vi } from "vitest";
import { noteBlockCommands } from "./note-block-commands";

function setup() {
  const editor = BlockNoteEditor.create({
    extensions: [noteBlockCommands()],
    initialContent: [
      { id: "p", type: "paragraph", content: "前半後半" },
      { id: "q", type: "paragraph", content: "" },
    ],
  });
  // Headless Tiptap has no mounted view. Use the same transaction pipeline
  // and ProseMirror history the mounted editor uses.
  editor._tiptapEditor.registerPlugin(history());
  const dispatch = editor._tiptapEditor.extensionManager.dispatchTransaction((tr) => editor.prosemirrorView.dispatch(tr));
  const commands = editor.getExtension(noteBlockCommands)!;
  const saved = vi.fn();
  editor.onChange(saved);
  editor.setTextCursorPosition("p");
  const { doc, selection } = editor.prosemirrorState;
  dispatch(editor.prosemirrorState.tr.setSelection(TextSelection.create(doc, selection.from + 2)));
  const input = (text: string, time = 1000, replace = 0) => {
    const { tr, selection } = editor.prosemirrorState;
    dispatch(tr.insertText(text, selection.from - replace, selection.from).setTime(time));
  };
  const slash = () => {
    expect(commands.shouldOpen(editor.prosemirrorState.tr)).toBe(true);
    input("/");
  };
  const todo = getDefaultSlashMenuItems(editor).find((item) => item.key === "check_list")!.onItemClick;
  return { editor, commands, input, slash, todo, saved, dispatch };
}

describe("note block command history", () => {
  it.each([false, true])("records the provisional paragraph and the command together (above=%s)", (above) => {
    const { editor, commands, input, todo, saved } = setup();
    const before = editor.document;
    commands.add("p", above);
    input("待");
    input("办", 3000);
    expect(saved).not.toHaveBeenCalled();
    expect(undoDepth(editor.prosemirrorState)).toBe(0);
    input("", 5000, 2); // BlockNote clears the query before onItemClick.
    commands.accept(todo);
    const inserted = editor.document;
    expect(inserted[above ? 0 : 1]).toMatchObject({ type: "checkListItem", content: [] });
    expect(saved).toHaveBeenCalledTimes(1);
    expect(undoDepth(editor.prosemirrorState)).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.document).toEqual(before);
    expect(editor.redo()).toBe(true);
    expect(editor.document).toEqual(inserted);
  });

  it.each([1, 1200])("keeps edits on both sides of a mid-line command separate (%d ms between keys)", (delay) => {
    const { editor, commands, input, slash, todo, saved } = setup();
    const before = editor.document;
    input("字");
    const original = editor.document;
    slash();
    input("ちぇっく", 1000 + delay);
    input("チェック", 1000 + 2 * delay, 4);
    input("", 1000 + 3 * delay, 5);
    commands.accept(todo);
    const inserted = editor.document;
    expect(saved).toHaveBeenCalledTimes(2);
    expect(inserted[0]).toEqual(original[0]);
    expect(inserted[1]).toMatchObject({ type: "checkListItem", content: [] });
    input("次", Date.now());
    expect(undoDepth(editor.prosemirrorState)).toBe(3);
    for (const doc of [inserted, original, before]) {
      expect(editor.undo()).toBe(true);
      expect(editor.document).toEqual(doc);
    }
    editor.redo();
    editor.redo();
    expect(editor.document).toEqual(inserted);
  });

  it.each(["slash", "add", "empty"])("cancels %s without saving, using an undo step or dropping redo", (mode) => {
    const { editor, commands, input, slash, saved } = setup();
    const before = editor.document;
    input("字");
    const typed = editor.document;
    editor.undo();
    saved.mockClear();
    if (mode === "slash") slash();
    else commands.add(mode === "add" ? "p" : "q", false);
    input("待办");
    commands.cancel();
    expect(editor.document).toEqual(before);
    expect(saved).not.toHaveBeenCalled();
    expect(undoDepth(editor.prosemirrorState)).toBe(0);
    expect(redoDepth(editor.prosemirrorState)).toBe(1);
    editor.redo();
    expect(editor.document).toEqual(typed);
  });

  it("keeps unrelated saves clean if a change arrives while filtering", () => {
    const { editor, commands, input, dispatch } = setup();
    const before = editor.document;
    commands.add("p", false);
    input("待办");
    const { tr } = editor.prosemirrorState;
    dispatch(tr.setNodeAttribute(2, "textColor", "red"));
    expect(commands.documentForSave()).toEqual([
      { ...before[0], props: { ...before[0].props, textColor: "red" } }, before[1],
    ]);
    expect(commands.active()).toBe(true);
    dispatch(editor.prosemirrorState.tr.insertText("字", 3));
    expect(commands.active()).toBe(false);
    expect(editor.prosemirrorState.doc.textContent).toBe("字前半後半");
    expect(editor.document).toHaveLength(2);
  });

  it("leaves a normal replacement of a selection to the editor", () => {
    const { editor, commands } = setup();
    const { tr, doc, selection } = editor.prosemirrorState;
    tr.setSelection(TextSelection.create(doc, selection.from, selection.from + 1));
    expect(commands.shouldOpen(tr)).toBe(false);
    expect(commands.active()).toBe(false);
  });

  it("retains a literal slash and its undo when typing a path dismisses suggestions", async () => {
    const { editor, commands, input, slash, saved } = setup();
    const before = editor.document;
    const unmount = commands.mount({ dom: new EventTarget() as HTMLElement, signal: new AbortController().signal });
    slash();
    input("folder");
    editor.getExtension(SuggestionMenu)!.store.setState(undefined);
    await Promise.resolve();
    unmount();
    expect(editor.prosemirrorState.doc.textContent).toBe("前半/folder後半");
    expect(saved).toHaveBeenCalledTimes(1);
    editor.undo();
    expect(editor.document).toEqual(before);
  });
});
