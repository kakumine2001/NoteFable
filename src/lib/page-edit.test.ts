import { describe, expect, it } from "vitest";
import { validateNoteContent } from "./note-document";
import { createTranslator } from "./i18n/translate";
import { blocksToMarkdown, markdownToBlocks, type NoteBlock } from "./note-markdown";
import { applyPageEdits, MAX_EDITS, PageEditError } from "./page-edit";

// 番号: [1] Title [2] intro [3] a [4] a1 [5] b [6] last
const page = () => markdownToBlocks("# Title\nintro\n- a\n  - a1\n- b\nlast") as NoteBlock[];
const md = (blocks: NoteBlock[]) => blocksToMarkdown(blocks);

describe("applyPageEdits", () => {
  it.each(["paragraph", "table"])("keeps emoji intact in a %s formatting proposal at the excerpt boundary", kind => {
    const match = "字".repeat(38) + "🦉问题";
    const isTable = kind === "table";
    const input = markdownToBlocks(isTable ? `| Name | Value |\n| --- | --- |\n| A | ${match} |` : match);
    const { blocks, changes } = applyPageEdits(input, [{
      op: "edit_inline", block: 1, ...(isTable ? { row: 2, col: 2 } : {}), match, addStyles: ["bold"],
    }]);
    expect(md(blocks)).toContain(`**${match}**`);
    expect(changes[0].after?.isWellFormed()).toBe(true);
  });

  it("bounds the UTF-8 approval excerpt around each small change without clipping the submitted text", () => {
    const body = "x".repeat(499_999);
    const edits = Array.from("abcdef", (letter, i) => ({
      op: "edit_inline", block: 1, match: i === 0 ? "原" : "abcdef"[i - 1], markdown: letter,
    }));
    const { changes, blocks } = applyPageEdits(markdownToBlocks(body + "原"), edits);
    expect(Buffer.byteLength(JSON.stringify(changes))).toBeLessThanOrEqual(64 * 1024);
    expect(changes[0].before).toMatch(/…x+原$/);
    expect(changes[0].after).toMatch(/…x+a$/);
    expect(md(blocks)).toBe(body + "f");
    const repeated = applyPageEdits(markdownToBlocks("🙂\\\"".repeat(2200)), Array.from({ length: MAX_EDITS }, (_, i) => ({
      op: "update_block", block: 1, textAlignment: i % 2 ? "left" : "right",
    })));
    expect(Buffer.byteLength(JSON.stringify(repeated.changes))).toBeLessThanOrEqual(64 * 1024);
    expect(repeated.changes).toHaveLength(MAX_EDITS);
    for (const change of repeated.changes) {
      expect(change.after?.isWellFormed()).toBe(true);
      expect(change.before).not.toEqual(change.after);
    }
  });

  it("keeps the modified text on both sides after a second budget cut with unequal lengths", () => {
    const paragraphs = Array.from({ length: 15 }, (_, i) => i + "0123中🙂".repeat(1_200) + " TARGET here");
    const { changes } = applyPageEdits(markdownToBlocks(paragraphs.join("\n")), paragraphs.map((_, i) => ({
      op: "edit_inline", block: i + 1, match: "TARGET", markdown: "FIX",
    })));
    expect(changes).toHaveLength(15);
    expect(Buffer.byteLength(JSON.stringify(changes))).toBeLessThanOrEqual(64 * 1024);
    for (const change of changes) {
      expect(change.before).toContain("TARGET here");
      expect(change.after).toContain("FIX here");
      expect(change.before?.isWellFormed() && change.after?.isWellFormed()).toBe(true);
    }
  });

  it.each(["delete", "replace"])("rejects an indent that would lose the new child on %s", op => {
    const original = markdownToBlocks("Parent\nKeep this\nTail");
    expect(() => applyPageEdits(original, [
      { op: "indent", block: 2 },
      { op, block: 1, markdown: op === "replace" ? "Updated" : null },
    ])).toThrow(/replaced or deleted/);
    expect(md(original)).toBe("Parent\nKeep this\nTail");
  });

  it("uses the last selected root as the implicit duplicate anchor, even when a child is selected too", () => {
    const result = applyPageEdits(page(), [{ op: "duplicate", block: 3, blocks: [3, 4] }]);
    expect(md(result.blocks)).toBe("# Title\nintro\n- a\n  - a1\n- a\n  - a1\n- b\nlast");
    expect(result.changes[0]).toMatchObject({ block: 3, op: "add" });
    expect(result.blocks[2].children).toHaveLength(1);
  });

  it("outdents like Shift-Tab, keeping trailing siblings after the lifted item's own children", () => {
    const original = markdownToBlocks("- P\n  - a\n  - b\n    - b1\n  - c\n  - d\n- Q");
    const single = applyPageEdits(original, [{ op: "outdent", block: 3 }]);
    expect(md(single.blocks)).toBe("- P\n  - a\n- b\n  - b1\n  - c\n  - d\n- Q");
    const multi = applyPageEdits(original, [{ op: "outdent", block: 2, blocks: [2, 3] }]);
    expect(md(multi.blocks)).toBe("- P\n- a\n- b\n  - b1\n  - c\n  - d\n- Q");
    expect(() => validateNoteContent({ title: "Test", blocks: multi.blocks })).not.toThrow();
  });

  it.each(["insert_after", "insert_before"])("keeps a deleted sibling as a legal %s anchor after lifting a table", op => {
    const input = markdownToBlocks("Parent\nLast");
    input[0].children = markdownToBlocks("| Item | Qty |\n| --- | --- |\n| A | 2 |\nDeleted");
    const { blocks } = applyPageEdits(input, [
      { op: "delete", block: 3 }, { op: "outdent", block: 2 }, { op, block: 3, markdown: "New" },
    ]);
    validateNoteContent({ title: "Lift", blocks });
    expect(blocks.map(b => b.type)).toEqual(["paragraph", "table", "paragraph", "paragraph"]);
    expect(blocks[1].children).toEqual([]);
    expect(md(blocks.slice(2))).toBe("New\nLast");
  });

  it("replaces, inserts and deletes against the numbering of the original read", () => {
    const { blocks, changes } = applyPageEdits(page(), [
      { op: "replace", block: 2, markdown: "**new intro**" },
      { op: "delete", block: 5, markdown: null },
      { op: "insert_after", block: 6, markdown: "- appended" },
      { op: "insert_after", block: 0, markdown: "> first" },
    ]);
    expect(md(blocks)).toBe("> first\n# Title\n**new intro**\n- a\n  - a1\nlast\n- appended");
    expect(changes).toEqual([
      { op: "replace", block: 2, before: "intro", after: "**new intro**" },
      { op: "delete", block: 5, before: "- b" },
      { op: "insert_after", block: 6, after: "- appended" },
      { op: "insert_after", block: 0, after: "> first" },
    ]);
    expect(() => validateNoteContent({ title: "t", blocks })).not.toThrow();
  });

  it("replaces a block together with its children and keeps untouched ids", () => {
    const original = page();
    const { blocks } = applyPageEdits(original, [{ op: "replace", block: 3, markdown: "- only" }]);
    expect(md(blocks)).toBe("# Title\nintro\n- only\n- b\nlast");
    expect(blocks[0].id).toBe(original[0].id);
  });

  it("inserts a nested block as a sibling at the same level and keeps the order of several inserts", () => {
    const { blocks } = applyPageEdits(page(), [
      { op: "insert_after", block: 4, markdown: "- a2" },
      { op: "insert_after", block: 4, markdown: "- a3" },
    ]);
    expect(md(blocks)).toBe("# Title\nintro\n- a\n  - a1\n  - a2\n  - a3\n- b\nlast");
  });

  it("rejects bad numbers, ops and markdown with messages the model can act on", () => {
    const run = (edits: unknown) => () => applyPageEdits(page(), edits);
    expect(run("nope")).toThrow(PageEditError);
    expect(run([{ op: "replace", block: 0, markdown: "x" }])).toThrow(/block number from read_note \(1-6\)/);
    expect(run([{ op: "replace", block: 7, markdown: "x" }])).toThrow(/1-6/);
    expect(run([{ op: "insert_after", block: 7, markdown: "x" }])).toThrow(/0 for the start/);
    expect(run([{ op: "rename", block: 1, markdown: "x" }])).toThrow(/op must be one of/);
    expect(run([{ op: "replace", block: 1, markdown: "  " }])).toThrow(/markdown is required/);
    expect(run([{ op: "replace", block: 1, markdown: "x".repeat(20_001) }])).toThrow(/longer than/);
    expect(run(Array.from({ length: 4 }, () => ({ op: "insert_after", block: 1, markdown: "x".repeat(19_000) })))).toThrow(/in total/);
    expect(run(Array.from({ length: MAX_EDITS + 1 }, () => ({ op: "delete", block: 1, markdown: null })))).toThrow(/At most/);
  });

  it("rejects conflicting edits", () => {
    const run = (edits: unknown) => () => applyPageEdits(page(), edits);
    expect(run([{ op: "replace", block: 2, markdown: "x" }, { op: "delete", block: 2, markdown: null }])).toThrow(/more than once/);
    expect(run([{ op: "delete", block: 3, markdown: null }, { op: "replace", block: 4, markdown: "x" }])).toThrow(/inside a block/);
    expect(run([{ op: "replace", block: 3, markdown: "x" }, { op: "insert_after", block: 4, markdown: "y" }])).toThrow(/inside a block/);
  });

  it("allows inserting after a block that is replaced or deleted", () => {
    const { blocks } = applyPageEdits(page(), [
      { op: "delete", block: 2, markdown: null },
      { op: "insert_after", block: 2, markdown: "after deleted" },
    ]);
    expect(md(blocks)).toBe("# Title\nafter deleted\n- a\n  - a1\n- b\nlast");
  });

  it("keeps block colors and alignment when one block is replaced by the same type, and warns about lost inline formatting", () => {
    const blocks = markdownToBlocks("plain\nfancy") as NoteBlock[];
    blocks[1].props = { textColor: "red", textAlignment: "center" };
    blocks[1].content = [{ type: "text", text: "fancy", styles: { underline: true } }];
    const { blocks: next, changes } = applyPageEdits(blocks, [{ op: "replace", block: 2, markdown: "fancier" }, { op: "replace", block: 1, markdown: "# now a heading" }]);
    expect(next[1].props).toEqual({ textColor: "red", textAlignment: "center" });
    expect(next[0].type).toBe("heading");
    expect(changes[0].dropsFormatting).toBe(true);
    expect(changes[1].dropsFormatting).toBeUndefined();
    expect(() => validateNoteContent({ title: "t", blocks: next })).not.toThrow();
  });

  it("warns when a replaced block's children carry colors that cannot be kept", () => {
    const blocks = markdownToBlocks("- parent\n  - child") as NoteBlock[];
    ((blocks[0].children as NoteBlock[])[0]).props = { backgroundColor: "yellow" };
    expect(applyPageEdits(blocks, [{ op: "replace", block: 1, markdown: "- parent" }]).changes[0].dropsFormatting).toBe(true);
  });

  it("keeps a table's header settings and column widths when it is replaced by a table, and warns about cell formatting", () => {
    type Table = { headerRows?: number; headerCols?: number; columnWidths: unknown[]; rows: { cells: { props: Record<string, unknown> }[] }[] };
    const table = () => {
      const blocks = markdownToBlocks("| a | b |\n| --- | --- |\n| c | d |\n| e | f |") as NoteBlock[];
      const content = blocks[0].content as Table;
      delete content.headerRows;
      content.headerCols = 1;
      content.columnWidths = [120, 300];
      return { blocks, content };
    };
    const plain = table();
    const edited = applyPageEdits(plain.blocks, [{ op: "replace", block: 1, markdown: "| a | b |\n| --- | --- |\n| c | D |" }]);
    expect(edited.blocks[0].content).toMatchObject({ headerCols: 1, columnWidths: [120, 300] });
    expect(edited.blocks[0].content).not.toHaveProperty("headerRows");
    expect(edited.changes[0].dropsFormatting).toBeUndefined();
    expect(() => validateNoteContent({ title: "t", blocks: edited.blocks })).not.toThrow();
    // 列数が変わったら列幅は引き継がない。
    const wider = applyPageEdits(table().blocks, [{ op: "replace", block: 1, markdown: "| a | b | c |\n| --- | --- | --- |" }]);
    expect(wider.blocks[0].content).toMatchObject({ headerCols: 1, columnWidths: [null, null, null] });
    // セルの色や結合は Markdown で表せないので警告する。
    const colored = table();
    colored.content.rows[1].cells[0].props.backgroundColor = "yellow";
    expect(applyPageEdits(colored.blocks, [{ op: "replace", block: 1, markdown: "| a | b |\n| --- | --- |" }]).changes[0].dropsFormatting).toBe(true);
  });

  it("does not modify the input blocks", () => {
    const original = page();
    const snapshot = JSON.stringify(original);
    applyPageEdits(original, [{ op: "delete", block: 1, markdown: null }]);
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it("edits math blocks and inline math without false formatting warnings and carries mathBlock colors", () => {
    const blocks = markdownToBlocks("Formula $x^2$\n$$\na + b\n$$") as NoteBlock[];
    blocks[1].props = { ...blocks[1].props, backgroundColor: "blue" };
    const edited = applyPageEdits(blocks, [
      { op: "replace", block: 1, markdown: "Formula $x^3$" },
      { op: "replace", block: 2, markdown: "$$\nc + d\n$$" },
    ]);
    expect(edited.changes[0].dropsFormatting).toBeUndefined();
    expect(edited.changes[1].dropsFormatting).toBeUndefined();
    expect(edited.blocks[1].props).toEqual({ latex: "c + d", backgroundColor: "blue" });
    expect(() => validateNoteContent({ title: "Math", blocks: edited.blocks })).not.toThrow();
  });

  it("supports insert_before and insert_inside (append & prepend) while rejecting children on tables", () => {
    const blocks = markdownToBlocks("▸ Details\n| a | b |\n| --- | --- |") as NoteBlock[];
    const edited = applyPageEdits(blocks, [
      { op: "insert_before", block: 1, markdown: "# Top" },
      { op: "insert_inside", block: 1, markdown: "- second" },
      { op: "insert_inside", block: 1, position: "inside_start", markdown: "- first" },
    ]);
    expect(md(edited.blocks)).toBe("# Top\n▸ Details\n  - first\n  - second\n| a | b |\n| --- | --- |");
    expect(() => validateNoteContent({ title: "t", blocks: edited.blocks })).not.toThrow();

    expect(() => applyPageEdits(blocks, [{ op: "insert_inside", block: 2, markdown: "nope" }]))
      .toThrow(/table block 2 cannot have child blocks/);
  });

  it("updates block colors, alignment, and type-specific props non-destructively while keeping inline formatting and children", () => {
    const blocks = [
      ...(markdownToBlocks("# Intro\n- [ ] Task\n  - nested\n1. Step\n> [!💡] Note\n```js\n1+1\n```\n$$\nx^2\n$$\n[TOC]") as NoteBlock[]),
      { id: "img1", type: "image", props: { url: "/api/pages/files?key=note-files/u1/00000000-0000-0000-0000-000000000000.png&name=a.png", name: "a.png", caption: "old", showPreview: true }, children: [] },
      { id: "file1", type: "file", props: { url: "/api/pages/files?key=note-files/u1/00000000-0000-0000-0000-000000000001.pdf&name=doc.pdf", name: "doc.pdf", caption: "" }, children: [] },
      { id: "wb1", type: "whiteboard", props: { pageId: "board1", frameId: "" }, children: [] },
    ] as NoteBlock[];
    // Give heading rich inline underline to verify update_block never touches inline content.
    blocks[0].content = [{ type: "text", text: "Intro", styles: { underline: true, textColor: "purple" } }];

    // Numbers: [1] heading [2] checklist [3] nested [4] numbered [5] callout [6] code [7] math [8] toc [9] image [10] file [11] whiteboard
    const edited = applyPageEdits(blocks, [
      { op: "update_block", block: 1, textColor: "blue", textAlignment: "center", props: [{ key: "level", value: "2" }, { key: "isToggleable", value: "true" }] },
      { op: "update_block", block: 2, props: [{ key: "checked", value: "true" }] },
      { op: "update_block", block: 4, props: [{ key: "start", value: "5" }] },
      { op: "update_block", block: 5, backgroundColor: "yellow", props: [{ key: "emoji", value: "⚠️" }] },
      { op: "update_block", block: 6, props: [{ key: "language", value: "typescript" }] },
      { op: "update_block", block: 7, backgroundColor: "gray", props: [{ key: "latex", value: "y = mx + b" }] },
      { op: "update_block", block: 8, textColor: "gray" },
      { op: "update_block", block: 9, textAlignment: "center", props: [{ key: "caption", value: "Updated" }, { key: "previewWidth", value: "480" }, { key: "showPreview", value: "false" }] },
      { op: "update_block", block: 10, backgroundColor: "blue", props: [{ key: "name", value: "renamed.pdf" }, { key: "caption", value: "Spec" }] },
      { op: "update_block", block: 11, props: [{ key: "frameId", value: "frame-1" }] },
    ]);

    expect(edited.blocks[0].props).toEqual({ level: 2, isToggleable: true, textColor: "blue", textAlignment: "center" });
    expect(edited.blocks[0].content).toEqual([{ type: "text", text: "Intro", styles: { underline: true, textColor: "purple" } }]);
    expect(edited.blocks[1].props).toMatchObject({ checked: true });
    expect((edited.blocks[1].children as NoteBlock[])).toHaveLength(1);
    expect(edited.blocks[2].props).toMatchObject({ start: 5 });
    expect(edited.blocks[3].props).toMatchObject({ emoji: "⚠️", backgroundColor: "yellow" });
    expect(edited.blocks[4].props).toMatchObject({ language: "typescript" });
    expect(edited.blocks[5].props).toMatchObject({ latex: "y = mx + b", backgroundColor: "gray" });
    expect(edited.blocks[6].props).toMatchObject({ textColor: "gray" });
    expect(edited.blocks[7].props).toMatchObject({ caption: "Updated", previewWidth: 480, showPreview: false, textAlignment: "center" });
    expect(edited.blocks[8].props).toMatchObject({ name: "renamed.pdf", caption: "Spec", backgroundColor: "blue" });
    expect(edited.blocks[9].props).toEqual({ pageId: "board1", frameId: "frame-1" });
    expect(() => validateNoteContent({ title: "Rich", blocks: edited.blocks })).not.toThrow();

    // Clearing previewWidth with "" removes the property cleanly.
    const clearedWidth = applyPageEdits(edited.blocks, [
      { op: "update_block", block: 9, props: [{ key: "previewWidth", value: "" }] },
    ]);
    expect(clearedWidth.blocks[7].props).not.toHaveProperty("previewWidth");
    expect(() => validateNoteContent({ title: "Rich", blocks: clearedWidth.blocks })).not.toThrow();

    // Rejects unsupported props per block type and invalid values.
    const divider = markdownToBlocks("---") as NoteBlock[];
    expect(() => applyPageEdits(divider, [{ op: "update_block", block: 1, textColor: "red" }])).toThrow(/not supported on divider/);
    expect(() => applyPageEdits(blocks, [{ op: "update_block", block: 6, textColor: "red" }])).toThrow(/not supported on codeBlock/);
    expect(() => applyPageEdits(blocks, [{ op: "update_block", block: 10, props: [{ key: "showPreview", value: "true" }] }])).toThrow(/not supported on file/);
    expect(() => applyPageEdits(blocks, [{ op: "update_block", block: 11, props: [{ key: "pageId", value: "" }, { key: "frameId", value: "f1" }] }])).toThrow(/without a non-empty pageId/);
    expect(() => applyPageEdits(blocks, [{ op: "update_block", block: 5, props: [{ key: "emoji", value: "not-emoji" }] }])).toThrow(/single emoji/);
    expect(() => applyPageEdits(blocks, [{ op: "update_block", block: 9, props: [{ key: "previewWidth", value: "8" }] }])).toThrow(/between 16 and 4000/);

    // Semantic no-op (setting default textColor on a block with unset textColor) produces no change.
    const noop = applyPageEdits(markdownToBlocks("plain") as NoteBlock[], [{ op: "update_block", block: 1, textColor: "default" }]);
    expect(noop.changes).toEqual([]);
  });

  it("converts block types non-destructively while preserving children, inline formatting, and callout gray convention", () => {
    const blocks = markdownToBlocks("Plain\n  - child\n> [!💡] Tip\n$$\na+b\n$$\n| x |\n| --- |") as NoteBlock[];
    blocks[0].content = [{ type: "text", text: "Plain", styles: { underline: true, textColor: "red" } }];
    // [1] Plain, [2] child, [3] callout, [4] math, [5] table
    const edited = applyPageEdits(blocks, [
      { op: "convert", block: 1, blockType: "callout", props: [{ key: "emoji", value: "🔥" }] },
      { op: "convert", block: 3, blockType: "heading", props: [{ key: "level", value: "2" }, { key: "isToggleable", value: "true" }] },
      { op: "convert", block: 4, blockType: "paragraph" },
    ]);

    expect(edited.blocks[0].id).toBe(blocks[0].id);
    expect(edited.blocks[0].type).toBe("callout");
    expect(edited.blocks[0].props).toMatchObject({ emoji: "🔥", backgroundColor: "gray" });
    expect(edited.blocks[0].content).toEqual([{ type: "text", text: "Plain", styles: { underline: true, textColor: "red" } }]);
    expect((edited.blocks[0].children as NoteBlock[])).toHaveLength(1);
    expect(edited.changes[0].dropsFormatting).toBeUndefined();

    // Callout with default gray background resets to default when converted to heading.
    expect(edited.blocks[1].type).toBe("heading");
    expect(edited.blocks[1].props).toMatchObject({ level: 2, isToggleable: true });

    // Math block converted to paragraph preserves LaTeX source as plain text.
    expect(edited.blocks[2].type).toBe("paragraph");
    expect(edited.blocks[2].content).toEqual([{ type: "text", text: "a+b", styles: {} }]);
    expect(() => validateNoteContent({ title: "Convert", blocks: edited.blocks })).not.toThrow();

    // Converting rich inline paragraph to codeBlock or mathBlock flattens content and flags dropsFormatting.
    const toCode = applyPageEdits(blocks, [{ op: "convert", block: 1, blockType: "codeBlock", props: [{ key: "language", value: "ts" }] }]);
    expect(toCode.blocks[0].type).toBe("codeBlock");
    expect(toCode.blocks[0].content).toEqual([{ type: "text", text: "Plain", styles: {} }]);
    expect(toCode.changes[0].dropsFormatting).toBe(true);
    expect(() => validateNoteContent({ title: "Code", blocks: toCode.blocks })).not.toThrow();

    const toMath = applyPageEdits(blocks, [{ op: "convert", block: 1, blockType: "mathBlock" }]);
    expect(toMath.blocks[0].type).toBe("mathBlock");
    expect(toMath.blocks[0].props).toMatchObject({ latex: "Plain" });
    expect(toMath.blocks[0].content).toBeUndefined();
    expect(toMath.changes[0].dropsFormatting).toBe(true);
    expect(() => validateNoteContent({ title: "Math", blocks: toMath.blocks })).not.toThrow();

    // Non-convertible blocks (table, divider, image, etc.) are rejected cleanly.
    expect(() => applyPageEdits(blocks, [{ op: "convert", block: 5, blockType: "paragraph" }])).toThrow(/cannot be converted/);
  });

  it("composes edit_inline, update_block, and move on the same block in a single call", () => {
    const blocks = markdownToBlocks("# Heading\nImportant deadline: May 5\nFooter") as NoteBlock[];
    const origId = blocks[1].id;
    const edited = applyPageEdits(blocks, [
      { op: "edit_inline", block: 2, match: "Important", addStyles: ["bold"], textColor: "red" },
      { op: "edit_inline", block: 2, match: "May 5", addStyles: ["underline"], backgroundColor: "yellow", link: "https://example.com" },
      { op: "update_block", block: 2, textAlignment: "center" },
      { op: "move", block: 2, target: 3, position: "after" },
    ]);
    expect(edited.blocks[2].id).toBe(origId);
    expect(edited.blocks[2].props).toMatchObject({ textAlignment: "center" });
    expect(edited.blocks[2].content).toEqual([
      { type: "text", text: "Important", styles: { bold: true, textColor: "red" } },
      { type: "text", text: " deadline: ", styles: {} },
      { type: "link", href: "https://example.com", content: [{ type: "text", text: "May 5", styles: { underline: true, backgroundColor: "yellow" } }] },
    ]);
    expect(() => validateNoteContent({ title: "Composed", blocks: edited.blocks })).not.toThrow();
  });

  it("moves, duplicates, indents, and outdents single and multiple blocks while enforcing cycle, table, and depth limits", () => {
    const original = page();
    // [1] # Title, [2] intro, [3] - a, [4] - a1, [5] - b, [6] last
    const moved = applyPageEdits(original, [
      { op: "move", block: 5, target: 2, position: "before" },
      { op: "duplicate", block: 3, blocks: [3, 4], target: 6, position: "after" },
    ]);
    expect(md(moved.blocks)).toBe("# Title\n- b\nintro\n- a\n  - a1\nlast\n- a\n  - a1");
    // Duplicated subtree gets brand-new IDs (indices: 0 Title, 1 b, 2 intro, 3 a, 4 last, 5 duplicated a).
    expect(moved.blocks[5].id).not.toBe(moved.blocks[3].id);
    expect(((moved.blocks[5].children as NoteBlock[])[0]).id).not.toBe(((moved.blocks[3].children as NoteBlock[])[0]).id);
    expect(() => validateNoteContent({ title: "Move", blocks: moved.blocks })).not.toThrow();

    // Move to start of note (target: 0, position: "after") and default in-place duplicate (target: null).
    const toStart = applyPageEdits(original, [
      { op: "move", block: 6, target: 0, position: "after" },
      { op: "duplicate", block: 2 },
    ]);
    expect(md(toStart.blocks)).toBe("last\n# Title\nintro\nintro\n- a\n  - a1\n- b");
    expect(toStart.blocks[2].id).not.toBe(toStart.blocks[3].id);
    expect(() => validateNoteContent({ title: "Start", blocks: toStart.blocks })).not.toThrow();

    // Duplicating an image block keeps the uploaded file and does NOT warn dropsMedia.
    const withImage: NoteBlock[] = [
      { id: "img-a", type: "image", props: { url: "/api/pages/files?key=note-files/u1/00000000-0000-0000-0000-000000000000.png&name=a.png", name: "a.png", caption: "pic", showPreview: true }, children: [] },
    ];
    const dupImg = applyPageEdits(withImage, [{ op: "duplicate", block: 1 }]);
    expect(dupImg.blocks).toHaveLength(2);
    expect(dupImg.blocks[1].id).not.toBe(dupImg.blocks[0].id);
    expect(dupImg.changes[0].dropsMedia).toBeUndefined();
    expect(() => validateNoteContent({ title: "DupImg", blocks: dupImg.blocks })).not.toThrow();

    // Multi-block move preserves caller's explicit order; multi-block delete removes all listed roots.
    const reordered = applyPageEdits(original, [
      { op: "move", block: 6, blocks: [6, 2], target: 1, position: "after" },
    ]);
    expect(md(reordered.blocks)).toBe("# Title\nlast\nintro\n- a\n  - a1\n- b");
    const multiDel = applyPageEdits(original, [{ op: "delete", block: 2, blocks: [2, 5] }]);
    expect(md(multiDel.blocks)).toBe("# Title\n- a\n  - a1\nlast");

    // Multi-block indent normalizes reversed block order to document order; outdent preserves order.
    const flat = markdownToBlocks("- p\n- c1\n- c2") as NoteBlock[];
    const indented = applyPageEdits(flat, [{ op: "indent", block: 3, blocks: [3, 2] }]);
    expect(md(indented.blocks)).toBe("- p\n  - c1\n  - c2");
    const outdented = applyPageEdits(indented.blocks, [{ op: "outdent", block: 2, blocks: [2, 3] }]);
    expect(md(outdented.blocks)).toBe("- p\n- c1\n- c2");

    // Cycle & invalid structural moves are rejected.
    expect(() => applyPageEdits(original, [{ op: "move", block: 3, target: 4, position: "inside" }])).toThrow(/itself or its own nested child/);
    expect(() => applyPageEdits(original, [{ op: "move", block: 2, target: 2, position: "after" }])).toThrow(/itself or its own nested child/);
    expect(() => applyPageEdits(flat, [{ op: "indent", block: 1 }])).toThrow(/no preceding sibling/);
    expect(() => applyPageEdits(flat, [{ op: "outdent", block: 1 }])).toThrow(/already at the top level/);

    // Depth limit: 8 nested levels succeed, 9th fails with a clear error.
    let deep: NoteBlock = { id: "d8", type: "paragraph", props: {}, content: [{ type: "text", text: "d8", styles: {} }], children: [] };
    for (let i = 7; i >= 0; i -= 1) {
      deep = { id: `d${i}`, type: "paragraph", props: {}, content: [{ type: "text", text: `d${i}`, styles: {} }], children: [deep] };
    }
    expect(() => applyPageEdits([deep], [{ op: "insert_inside", block: 9, markdown: "too deep" }])).toThrow(/cannot exceed 8 levels/);
    expect(() => applyPageEdits([deep], [{ op: "insert_after", block: 9, markdown: "same level ok" }])).not.toThrow();
  });

  it("creates, resizes, moves into/across, and unwraps column layouts cleanly", () => {
    const base = markdownToBlocks("# Heading\nLeft\nRight") as NoteBlock[];

    // Put existing blocks beside each other (move beside_right) + resize + unwrap.
    const twoCol = applyPageEdits(base, [
      { op: "move", block: 3, target: 2, position: "beside_right" },
      { op: "columns", block: 2, action: "resize", widths: [1, 2] },
    ]);
    expect(twoCol.blocks[1].type).toBe("columnList");
    const cols = twoCol.blocks[1].children as NoteBlock[];
    expect(cols).toHaveLength(2);
    expect(cols[0].props).toEqual({ width: 1 });
    expect(cols[1].props).toEqual({ width: 2 });
    expect(() => validateNoteContent({ title: "Cols", blocks: twoCol.blocks })).not.toThrow();

    // Swapping column 1 beside_right of column 2 keeps a valid 2-column layout.
    const swapped = applyPageEdits(twoCol.blocks, [{ op: "move", block: 2, target: 3, position: "beside_right" }]);
    expect(swapped.blocks[1].type).toBe("columnList");
    expect(md(swapped.blocks)).toBe("# Heading\nRight\nLeft");
    expect(() => validateNoteContent({ title: "Swapped", blocks: swapped.blocks })).not.toThrow();

    // Unwrapping columns restores flat sequential blocks.
    const unwrapped = applyPageEdits(twoCol.blocks, [{ op: "columns", block: 2, action: "unwrap" }], createTranslator({ "{count} columns": "{count} 栏" }));
    expect(unwrapped.changes[0].before).toContain("[2 栏]");
    expect(unwrapped.blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "paragraph"]);
    expect(() => validateNoteContent({ title: "Flat", blocks: unwrapped.blocks })).not.toThrow();

    // Creating a new 3-column layout from markdown items at start of empty note works.
    const created = applyPageEdits([], [
      { op: "columns", block: 0, action: "create", items: ["Col A", "Col B", "Col C"], widths: [1, 2, 1] },
    ]);
    expect(created.blocks[0].type).toBe("columnList");
    expect((created.blocks[0].children as NoteBlock[])).toHaveLength(3);
    expect(() => validateNoteContent({ title: "New Cols", blocks: created.blocks })).not.toThrow();

    // Growing a 2-column layout to 3 columns via move beside_left works; exceeding 5 columns is rejected.
    const withThree = applyPageEdits(
      markdownToBlocks("A\nB\nC\nD\nE\nF") as NoteBlock[],
      [
        { op: "move", block: 2, target: 1, position: "beside_right" },
        { op: "move", block: 3, target: 1, position: "beside_left" },
        { op: "move", block: 4, target: 2, position: "beside_right" },
        { op: "move", block: 5, target: 4, position: "beside_right" },
      ],
    );
    expect((withThree.blocks[0].children as NoteBlock[])).toHaveLength(5);
    expect(() => validateNoteContent({ title: "5Cols", blocks: withThree.blocks })).not.toThrow();
    expect(() => applyPageEdits(withThree.blocks, [
      { op: "move", block: 6, target: 1, position: "beside_right" },
    ])).toThrow(/at most 5 columns/);

    // Rejects nested columns inside an existing column and >5 columns, and invalid resize.
    expect(() => applyPageEdits(twoCol.blocks, [
      { op: "columns", block: 2, action: "create", items: ["A", "B"] },
    ])).toThrow(/cannot place a column layout inside an existing column/);
    expect(() => applyPageEdits(base, [
      { op: "columns", block: 1, action: "create", items: ["1", "2", "3", "4", "5", "6"] },
    ])).toThrow(/2 to 5/);
    expect(() => applyPageEdits(base, [
      { op: "columns", block: 1, action: "resize", widths: [1, 2] },
    ])).toThrow(/not inside a column layout/);
    expect(() => applyPageEdits(twoCol.blocks, [
      { op: "columns", block: 2, action: "resize", widths: [1, 2, 3] },
    ])).toThrow(/2 entries/);
    expect(() => applyPageEdits(twoCol.blocks, [
      { op: "columns", block: 2, action: "resize", widths: [0.01, 2] },
    ])).toThrow(/between 0.05 and 20/);
  });

  it("chains multiple edit_table and edit_inline ops on the same table block in one call", () => {
    const blocks = markdownToBlocks("# Budget\n| Item | Cost |\n| --- | --- |\n| Food | 10 |") as NoteBlock[];
    const edited = applyPageEdits(blocks, [
      { op: "edit_table", block: 2, action: "add_row", items: ["Total", "10"] },
      { op: "edit_table", block: 2, action: "set_cell", row: 3, col: 1, endRow: 3, endCol: 2, backgroundColor: "yellow" },
      { op: "edit_inline", block: 2, row: 3, col: 2, addStyles: ["bold", "underline"], textColor: "red" },
      { op: "edit_table", block: 2, action: "set_table", props: [{ key: "headerRows", value: "1" }, { key: "headerCols", value: "1" }], widths: [200, 120] },
    ]);
    expect(edited.blocks[1].content).toMatchObject({ headerRows: 1, headerCols: 1, columnWidths: [200, 120] });
    expect(() => validateNoteContent({ title: "Budget", blocks: edited.blocks })).not.toThrow();
  });

  it("rejects conflicting destructive + non-destructive edits on the same block", () => {
    const run = (edits: unknown) => () => applyPageEdits(page(), edits);
    expect(run([{ op: "delete", block: 2 }, { op: "update_block", block: 2, textColor: "red" }])).toThrow(/replaced or deleted/);
    expect(run([{ op: "replace", block: 2, markdown: "x" }, { op: "insert_before", block: 2, markdown: "y" }])).toThrow(/cannot insert_before/);
    expect(run([{ op: "delete", block: 2 }, { op: "edit_inline", block: 2, addStyles: ["bold"] }])).toThrow(/replaced or deleted/);
    expect(run([{ op: "convert", block: 2, blockType: "heading", markdown: "# ignored" }])).toThrow(/markdown is not used/);
    expect(run([{ op: "update_block", block: 2, textColor: "red", markdown: "ignored" }])).toThrow(/markdown is not used/);
  });
});
