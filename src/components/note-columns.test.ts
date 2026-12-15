import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { describe, expect, it } from "vitest";
import { normalizeBlockSelection, type SelectableBlock } from "@/lib/note-block-selection";
import { validateNoteContent } from "@/lib/note-document";
import { columnListSpec, columnSpec, moveBlocksBeside, moveNoteBlocks } from "./note-columns";

const schema = BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, columnList: columnListSpec, column: columnSpec } });
const paragraph = (id: string, content = id) => ({ id, type: "paragraph" as const, content });
const columns = (id: string) => ({
  id, type: "columnList" as const, children: [
    { id: id + "l", type: "column" as const, children: [paragraph(id + "1"), paragraph(id + "2")] },
    { id: id + "r", type: "column" as const, children: [paragraph(id + "3", "")] },
  ],
});
function setup() {
  const editor = BlockNoteEditor.create({ schema, initialContent: [paragraph("start"), columns("a"), paragraph("end"), columns("b"), paragraph("tail")] });
  editor._tiptapEditor.registerPlugin(history());
  return editor;
}

describe("moving note blocks around empty columns", () => {
  it("keeps an empty destination, defers cleanup across groups and undoes the whole move", () => {
    const editor = setup();
    const before = editor.document;
    const moving = [editor.getBlock("a1")!, editor.getBlock("b1")!];
    moveNoteBlocks(editor, ["a1", "b1"], () => editor.insertBlocks(moving, "a3", "before"));
    expect(editor.getBlock("ar")?.children.map((child) => child.id)).toEqual(["a1", "b1", "a3"]);
    expect(editor.getBlock("br")?.children.map((child) => child.id)).toEqual(["b3"]);
    expect(undoDepth(editor.prosemirrorState)).toBe(1);
    expect(editor.exec(undo)).toBe(true);
    expect(editor.document).toEqual(before);
  });

  it("removes a column emptied by the move only after placing its contents", () => {
    const editor = setup();
    const moving = editor.getBlock("al")!.children;
    moveNoteBlocks(editor, ["a1", "a2"], () => editor.insertBlocks(moving, "a3", "before"));
    expect(editor.document.map((b) => b.id)).toEqual(["start", "a1", "a2", "a3", "end", "b", "tail"]);
    expect(() => validateNoteContent({ title: "", blocks: JSON.parse(JSON.stringify(editor.document)) })).not.toThrow();
  });

  it("can create a column alongside an empty destination without losing the moved block", () => {
    const editor = setup();
    expect(moveBlocksBeside(editor, [editor.getBlock("a1")!], "a3", true)).toEqual(["a1"]);
    expect(editor.getBlock("a")?.children.map((c) => c.children.map((b) => b.id))).toEqual([["a2"], ["a1"], ["a3"]]);
  });

  it("moves the sole block of a column beside a later paragraph in one undo step", () => {
    const editor = setup();
    const before = editor.document;
    expect(moveBlocksBeside(editor, [editor.getBlock("a3")!], "end", true)).toEqual(["a3"]);
    expect(editor.getBlock("a3")).toBeDefined();
    expect(editor.getParentBlock("a3")?.type).toBe("column");
    expect(editor.exec(undo)).toBe(true);
    expect(editor.document).toEqual(before);
  });

  it("carries a complete column group inside a handle-dragged text selection", () => {
    const editor = setup();
    const selection = normalizeBlockSelection(editor.document as unknown as SelectableBlock[], ["start", "a", "a1", "end"], true);
    const ids = selection.map((b) => b.id);
    expect(ids).toEqual(["start", "a", "end"]);
    moveNoteBlocks(editor, ids, () => editor.insertBlocks(selection as never[], "tail", "after"));
    expect(editor.document.map((b) => b.id)).toEqual(["b", "tail", "start", "a", "end"]);
    expect(editor.getBlock("a")?.children).toHaveLength(2);
  });
});
