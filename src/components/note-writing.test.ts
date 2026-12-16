import { BlockNoteEditor } from "@blocknote/core";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { describe, expect, it } from "vitest";
import { focusNoteEnd } from "./note-editor-tail";

describe("continuing below the note", () => {
  it.each(["paragraph", "toggleListItem", "bulletListItem", "numberedListItem"] as const)(
    "appends outside a %s even if its last child is a blank paragraph", (type) => {
      const editor = BlockNoteEditor.create({
        initialContent: [{ id: "root", type, content: "Keep", children: [{ id: "child", type: "paragraph" }] }],
      });
      editor._tiptapEditor.registerPlugin(history());
      const before = editor.document;
      focusNoteEnd(editor);
      const next = editor.document.at(-1)!;
      expect(editor.document).toEqual([...before, expect.objectContaining({ type: "paragraph", content: [], children: [] })]);
      expect(editor.getTextCursorPosition().block.id).toBe(next.id);
      focusNoteEnd(editor);
      expect(editor.document).toHaveLength(2);
      expect(undoDepth(editor.prosemirrorState)).toBe(1);
      expect(editor.exec(undo)).toBe(true);
      expect(editor.document).toEqual(before);
    },
  );

  it("does not replace a selection, add to an empty paragraph, or edit while locked", () => {
    const editor = BlockNoteEditor.create({ initialContent: [
      { id: "first", type: "paragraph", content: "Keep" }, { id: "end", type: "paragraph" },
    ] });
    const before = editor.document;
    editor.setSelection("first", "end");
    focusNoteEnd(editor);
    expect(editor.document).toEqual(before);
    expect(editor.getTextCursorPosition().block.id).toBe("end");
    editor.setTextCursorPosition("first");
    editor.isEditable = false;
    focusNoteEnd(editor);
    expect(editor.getTextCursorPosition().block.id).toBe("first");
    expect(editor.document).toEqual(before);
  });
});
