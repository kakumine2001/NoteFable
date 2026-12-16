import { describe, expect, it } from "vitest";
import { validateNoteContent } from "./note-document";
import { blocksToMarkdown, markdownToBlocks } from "./note-markdown";
import { applyPageEdits } from "./page-edit";

describe("edits anchored to the original read", () => {
  const columns = { op: "columns", action: "create", block: 1, items: ["Left", "Right"] };

  it.each(["delete", "replace"])("rejects columns inside a block scheduled for %s in either order", op => {
    const original = markdownToBlocks("A\nB");
    const remove = { op, block: 1, markdown: op === "replace" ? "Updated" : null };
    for (const position of ["inside", "inside_start"]) {
      const create = { ...columns, position };
      for (const edits of [[create, remove], [remove, create]]) {
        expect(() => applyPageEdits(original, edits)).toThrow(/replaced or deleted/);
      }
    }
    expect(blocksToMarkdown(original)).toBe("A\nB");
  });

  it("keeps sibling placements around removed blocks unambiguous", () => {
    const original = markdownToBlocks("A\nB");
    const replace = { op: "replace", block: 1, markdown: "New" };
    expect(() => applyPageEdits(original, [replace, { ...columns, position: "before" }])).toThrow(/before block 1/);
    expect(blocksToMarkdown(applyPageEdits(original, [replace, columns]).blocks)).toBe("New\nLeft\nRight\nB");
    const duplicate = { op: "duplicate", block: 2, target: 1 };
    expect(blocksToMarkdown(applyPageEdits(original, [replace, duplicate]).blocks)).toBe("New\nB\nB");
    const edits = [{ op: "delete", block: 1 }, { ...columns, position: "before" }];
    expect(blocksToMarkdown(applyPageEdits(original, edits).blocks)).toBe("Left\nRight\nB");
  });

  it.each(["delete", "replace"])("keeps the child anchor on the original after %s and duplication", op => {
    const original = markdownToBlocks("Parent\n  Child\nSibling");
    const { blocks } = applyPageEdits(original, [
      { op, block: 2, markdown: op === "replace" ? "New" : null },
      { op: "duplicate", block: 1, target: 1, position: "before" },
      { op: "insert_after", block: 2, markdown: "Original only" },
    ]);
    validateNoteContent({ title: "Test", blocks });
    expect(blocks[1].id).toBe(original[0].id);
    const parent = op === "replace" ? "Parent\n  New" : "Parent";
    expect(blocksToMarkdown(blocks)).toBe(`${parent}\n${parent}\n  Original only\nSibling`);
  });

  it.each([
    ["A\nB\nC", 1, { op: "move", block: 1, target: 3, position: "inside" }, "x\nB\nC\n  A\n  y\n  z"],
    ["A\nB\nC", 2, { op: "move", block: 2, target: 1, position: "before" }, "B\ny\nz\nA\nx\nC"],
    ["A\nB\nC", 2, { op: "indent", block: 2 }, "A\n  B\n  y\n  z\nx\nC"],
    ["A\n  B\nC", 2, { op: "outdent", block: 2 }, "A\nB\n  x\ny\nz\nC"],
    ["A\nB\nC", 1, { op: "move", block: 2, target: 1, position: "beside_right" }, "A\ny\nz\nB\nx\nC"],
  ] as const)("keeps insertion order in %s after moving block %i with %o", (source, block, change, expected) => {
    const after = (markdown: string) => ({ op: "insert_after", block, markdown });
    const { blocks } = applyPageEdits(markdownToBlocks(source), [after("x"), change, after("y"), after("z")]);
    validateNoteContent({ title: "Test", blocks });
    expect(blocksToMarkdown(blocks)).toBe(expected);
  });
});
