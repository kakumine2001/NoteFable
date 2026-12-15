import { BlockNoteEditor } from "@blocknote/core";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { describe, expect, it } from "vitest";
import { focusNoteEnd } from "./note-editor-tail";
import { noteWritingLayout } from "./note-writing-viewport";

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

describe("note writing viewport", () => {
  const viewport = { left: 0, top: 56, right: 390, bottom: 664 };
  const column = { ...viewport, left: 24, right: 366 };
  const fab = { left: 318, top: 592, width: 56, height: 56 };
  const lines = { top: 605, bottom: 647 };

  it.each([16, 318])("keeps both ends of a selection clear and settles in one step with the button at x=%i", (left) => {
    const button = { ...fab, left };
    const { scroll, x, y } = noteWritingLayout(viewport, column, lines, button, true);
    expect(lines.bottom - scroll).toBeLessThan(fab.top);
    expect(lines.top - scroll).toBeGreaterThan(viewport.top);
    expect([x, y]).toEqual([0, 0]);
    const after = { top: lines.top - scroll, bottom: lines.bottom - scroll };
    expect(noteWritingLayout(viewport, column, after, button, true)).toEqual({ x: 0, y: 0, scroll: 0 });
  });

  it("moves only the button during manual scroll or when dragged into the middle of the note", () => {
    const manual = noteWritingLayout(viewport, column, lines, fab, false);
    expect(manual.scroll).toBe(0);
    expect(fab.top + manual.y + fab.height).toBeLessThan(lines.top);
    const mid = { ...fab, top: 312 };
    const drag = noteWritingLayout(viewport, column, { top: 320, bottom: 360 }, mid, true);
    expect(drag.scroll).toBe(0);
    expect(mid.top + drag.y).toBeGreaterThan(360);
  });

  it("uses the visible area above the keyboard, including zoom offsets", () => {
    const small = { top: 92, left: 40, bottom: 350, right: 280 };
    const result = noteWritingLayout(small, column, lines, fab, true);
    expect(fab.left + result.x + fab.width).toBeLessThan(small.right);
    expect(fab.top + result.y + fab.height).toBeLessThan(small.bottom);
    expect(lines.bottom - result.scroll).toBeLessThan(fab.top + result.y);
  });

  it("leaves the desktop gutter and split view alone", () => {
    const desktop = { ...viewport, right: 1200 };
    for (const button of [null, { ...fab, left: 1120 }]) {
      expect(noteWritingLayout(desktop, column, lines, button, true)).toEqual({ scroll: 0, x: 0, y: 0 });
    }
  });
});
