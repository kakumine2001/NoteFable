import { describe, expect, it } from "vitest";
import { validateNoteContent } from "@/lib/note-document";
import { markdownToBlocks } from "@/lib/note-markdown";
import { applyTableCellInlineEdit, applyTableEdit, type TableContentObj, type TableEditSpec } from "@/lib/page-ai/note-table";

const makeTable = (md = "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |"): TableContentObj =>
  markdownToBlocks(md)[0].content as TableContentObj;

const tableSpec = (overrides: Partial<TableEditSpec> & Pick<TableEditSpec, "action">): TableEditSpec => ({
  row: null,
  col: null,
  endRow: null,
  endCol: null,
  target: null,
  markdown: null,
  textColor: null,
  backgroundColor: null,
  textAlignment: null,
  items: null,
  widths: null,
  headerRows: null,
  headerCols: null,
  ...overrides,
});

const validateTable = (content: TableContentObj, props: Record<string, unknown> = { textColor: "default" }) =>
  validateNoteContent({
    title: "Table test",
    blocks: [{ id: "t1", type: "table", props, content, children: [] }],
  });

describe("applyTableEdit", () => {
  it("keeps pasted cell and text colors outside the AI palette during structural edits", () => {
    const table = makeTable();
    const cell = table.rows[0].cells[0];
    Object.assign(cell.props, { backgroundColor: "mint", textColor: "teal" });
    cell.content = [{ type: "text", text: "A", styles: { textColor: "navy" } }];
    validateTable(table);
    const result = applyTableEdit(table, tableSpec({ action: "add_row", row: 2 }), 1, "edits[0]");
    expect(result.content.rows[0].cells[0]).toEqual(cell);
  });

  it("bounds grid expansion before materializing spans and rejects overlapping merged cells", () => {
    const edit = (table: TableContentObj) => applyTableEdit(table, tableSpec({ action: "split_cell", row: 1, col: 1 }), 1, "test");
    for (const field of ["rowspan", "colspan"] as const) {
      const table = makeTable();
      table.rows[0].cells[0].props[field] = Number.MAX_SAFE_INTEGER;
      expect(() => edit(table)).toThrow(/invalid spans/);
    }
    const overlapping = makeTable();
    overlapping.rows[0].cells[1].props.rowspan = 2;
    overlapping.rows[1].cells[0].props.colspan = 2;
    expect(() => edit(overlapping)).toThrow(/overlapping/);
  });

  it("updates single cells and rectangular ranges non-destructively while flagging lost inline formatting", () => {
    let table = makeTable();

    // Update a single cell's props without touching its content or any other cell.
    let res = applyTableEdit(table, tableSpec({ action: "set_cell", row: 2, col: 2, backgroundColor: "yellow", textAlignment: "right" }), 1, "edits[0]");
    table = res.content;
    expect(res.dropsFormatting).toBeUndefined();
    expect(table.rows[1].cells[1].props).toMatchObject({ backgroundColor: "yellow", textAlignment: "right" });
    expect(table.rows[1].cells[1].content).toEqual([{ type: "text", text: "2", styles: {} }]);

    // Update cell content with pipe character & inline markdown, keeping cell background & alignment.
    res = applyTableEdit(table, tableSpec({ action: "set_cell", row: 2, col: 2, markdown: "x | **y**" }), 1, "edits[1]");
    table = res.content;
    expect(table.rows[1].cells[1].props).toMatchObject({ backgroundColor: "yellow", textAlignment: "right" });
    expect(table.rows[1].cells[1].content).toEqual([
      { type: "text", text: "x | ", styles: {} },
      { type: "text", text: "y", styles: { bold: true } },
    ]);

    // Apply inline underline inside cell (2,2), then replace cell markdown -> dropsFormatting must flag true.
    const inlined = applyTableCellInlineEdit(table, 2, 2, {
      match: "y", occurrence: null, addStyles: ["underline"], removeStyles: [], textColor: "red", backgroundColor: null, link: null, markdown: null,
    }, 1, "edits[2]");
    table = inlined.content;
    expect(table.rows[1].cells[1].content[1]).toEqual({ type: "text", text: "y", styles: { bold: true, underline: true, textColor: "red" } });

    const overwritten = applyTableEdit(table, tableSpec({ action: "set_cell", row: 2, col: 2, markdown: "plain" }), 1, "edits[3]");
    expect(overwritten.dropsFormatting).toBe(true);

    // Range styling colors an entire row.
    const rangeStyled = applyTableEdit(table, tableSpec({ action: "set_cell", row: 1, col: 1, endRow: 1, endCol: 3, backgroundColor: "blue", textColor: "default" }), 1, "edits[4]");
    expect(rangeStyled.content.rows[0].cells.every((cell) => cell.props.backgroundColor === "blue")).toBe(true);
    expect(() => validateTable(rangeStyled.content)).not.toThrow();

    // Clearing a cell with markdown: "" leaves empty inline array and keeps props.
    const cleared = applyTableEdit(rangeStyled.content, tableSpec({ action: "set_cell", row: 1, col: 1, markdown: "" }), 1, "edits[5]");
    expect(cleared.content.rows[0].cells[0].content).toEqual([]);
    expect(cleared.content.rows[0].cells[0].props.backgroundColor).toBe("blue");
    expect(() => validateTable(cleared.content)).not.toThrow();
  });

  it("adds, deletes, and moves rows and columns while keeping columnWidths and headers in sync", () => {
    let table = makeTable();
    table = applyTableEdit(table, tableSpec({ action: "set_table", headerRows: 1, headerCols: 1, widths: [120, 0, 240] }), 1, "edits[0]").content;
    expect(table.columnWidths).toEqual([120, null, 240]);
    expect(table.headerRows).toBe(1);
    expect(table.headerCols).toBe(1);

    // Append row with items.
    table = applyTableEdit(table, tableSpec({ action: "add_row", items: ["7", "**8**", "9"] }), 1, "edits[1]").content;
    expect(table.rows).toHaveLength(4);
    expect(table.rows[3].cells[1].content).toEqual([{ type: "text", text: "8", styles: { bold: true } }]);

    // Move row 4 to row 2.
    table = applyTableEdit(table, tableSpec({ action: "move_row", row: 4, target: 2 }), 1, "edits[2]").content;
    expect(table.rows[1].cells[0].content).toEqual([{ type: "text", text: "7", styles: {} }]);

    // Delete row 1 (header row) decrements headerRows to 0 (omitted).
    table = applyTableEdit(table, tableSpec({ action: "delete_row", row: 1 }), 1, "edits[3]").content;
    expect(table.rows).toHaveLength(3);
    expect(table.headerRows).toBeUndefined();

    // Insert column at position 2 with custom width 180.
    table = applyTableEdit(table, tableSpec({ action: "add_column", col: 2, items: ["X", "Y", "Z"], widths: [180] }), 1, "edits[4]").content;
    expect(table.columnWidths).toEqual([120, 180, null, 240]);
    expect(table.rows[0].cells[1].content).toEqual([{ type: "text", text: "X", styles: {} }]);

    // Move column 4 to column 2 moves both cells and width.
    table = applyTableEdit(table, tableSpec({ action: "move_column", col: 4, target: 2 }), 1, "edits[5]").content;
    expect(table.columnWidths).toEqual([120, 240, 180, null]);

    // Delete column 1 decrements headerCols to 0 and removes width.
    table = applyTableEdit(table, tableSpec({ action: "delete_column", col: 1 }), 1, "edits[6]").content;
    expect(table.columnWidths).toEqual([240, 180, null]);
    expect(table.headerCols).toBeUndefined();
    expect(() => validateTable(table)).not.toThrow();
  });

  it("merges and splits cells accurately on BlockNote sparse rows and handles row/col edits across merges", () => {
    let table = makeTable();

    // Merge (2,1)–(3,2) into a 2x2 cell.
    table = applyTableEdit(table, tableSpec({ action: "merge_cells", row: 2, col: 1, endRow: 3, endCol: 2 }), 1, "edits[0]").content;
    expect(table.rows[1].cells).toHaveLength(2); // merged (2,1) + (2,3)
    expect(table.rows[1].cells[0].props).toMatchObject({ colspan: 2, rowspan: 2 });
    expect(table.rows[1].cells[0].content).toEqual([{ type: "text", text: "1 2 4 5", styles: {} }]);
    expect(table.rows[2].cells).toHaveLength(1); // only (3,3) remains in sparse row 3!
    expect(() => validateTable(table)).not.toThrow();

    // Targeting a covered cell (3, 2) with set_cell or edit_inline points to origin (2, 1).
    expect(() => applyTableEdit(table, tableSpec({ action: "set_cell", row: 3, col: 2, markdown: "x" }), 1, "edits[1]"))
      .toThrow(/covered by merged cell \(2, 1\)/);
    expect(() => applyTableCellInlineEdit(table, 3, 2, {
      match: null, occurrence: null, addStyles: ["bold"], removeStyles: [], textColor: null, backgroundColor: null, link: null, markdown: null,
    }, 1, "edits[1]")).toThrow(/covered by merged cell \(2, 1\)/);

    // Visual coordinates resolve past covered cells: (3, 3) edits the rightmost cell in row 3.
    table = applyTableEdit(table, tableSpec({ action: "set_cell", row: 3, col: 3, markdown: "SIX" }), 1, "edits[2]").content;
    expect(table.rows[2].cells[0].content).toEqual([{ type: "text", text: "SIX", styles: {} }]);

    // Inserting a row between row 2 and row 3 expands rowspan from 2 to 3.
    table = applyTableEdit(table, tableSpec({ action: "add_row", row: 3, items: ["", "", "mid"] }), 1, "edits[3]").content;
    expect(table.rows[1].cells[0].props.rowspan).toBe(3);
    expect(table.rows[2].cells).toHaveLength(1);
    expect(table.rows[2].cells[0].content).toEqual([{ type: "text", text: "mid", styles: {} }]);
    expect(() => validateTable(table)).not.toThrow();

    // Deleting row 2 relocates merged cell origin down to row 2 with rowspan 2.
    table = applyTableEdit(table, tableSpec({ action: "delete_row", row: 2 }), 1, "edits[4]").content;
    expect(table.rows[1].cells[0].props).toMatchObject({ colspan: 2, rowspan: 2 });
    expect(table.rows[1].cells[0].content).toEqual([{ type: "text", text: "1 2 4 5", styles: {} }]);
    expect(() => validateTable(table)).not.toThrow();

    // Splitting the merged cell restores all 1x1 cells cleanly.
    table = applyTableEdit(table, tableSpec({ action: "split_cell", row: 3, col: 2 }), 1, "edits[5]").content;
    expect(table.rows[1].cells).toHaveLength(3);
    expect(table.rows[2].cells).toHaveLength(3);
    expect(table.rows[1].cells[0].props).toMatchObject({ colspan: 1, rowspan: 1 });
    expect(() => validateTable(table)).not.toThrow();
  });

  it("rejects invalid merges, splits, moves across merges, last row/col deletions, and validator-breaking merges", () => {
    const table = makeTable();

    // Full-width multi-row merge would leave row 3 with 0 cells (rejected by validateNoteContent).
    expect(() => applyTableEdit(table, tableSpec({ action: "merge_cells", row: 2, col: 1, endRow: 3, endCol: 3 }), 1, "edits[0]"))
      .toThrow(/leave row 3 with no cells/);

    // Single-cell merge is rejected.
    expect(() => applyTableEdit(table, tableSpec({ action: "merge_cells", row: 1, col: 1, endRow: 1, endCol: 1 }), 1, "edits[0]"))
      .toThrow(/at least 2 cells/);

    // Split non-merged cell is rejected.
    expect(() => applyTableEdit(table, tableSpec({ action: "split_cell", row: 1, col: 1 }), 1, "edits[0]"))
      .toThrow(/not merged/);

    // Partial overlap merge is rejected.
    const withHoriz = applyTableEdit(table, tableSpec({ action: "merge_cells", row: 1, col: 1, endRow: 1, endCol: 2 }), 1, "edits[0]").content;
    expect(() => applyTableEdit(withHoriz, tableSpec({ action: "merge_cells", row: 1, col: 2, endRow: 2, endCol: 3 }), 1, "edits[1]"))
      .toThrow(/extends outside/);

    // Moving a column involved in a horizontal merge is rejected.
    expect(() => applyTableEdit(withHoriz, tableSpec({ action: "move_column", col: 1, target: 3 }), 1, "edits[1]"))
      .toThrow(/horizontally merged/);

    // Moving a column into the middle of a horizontal merge is rejected.
    expect(() => applyTableEdit(withHoriz, tableSpec({ action: "move_column", col: 3, target: 2 }), 1, "edits[1]"))
      .toThrow(/split a horizontally merged/);

    // Deleting a column that would leave a vertically merged row empty is rejected.
    const twoCol = makeTable("| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |");
    const withVert = applyTableEdit(twoCol, tableSpec({ action: "merge_cells", row: 2, col: 1, endRow: 3, endCol: 1 }), 1, "edits[0]").content;
    expect(() => applyTableEdit(withVert, tableSpec({ action: "delete_column", col: 2 }), 1, "edits[1]"))
      .toThrow(/leave row 3 with no cells/);

    // Deleting the last row or last column of a 1x1 table is rejected.
    const oneByOne = makeTable("| Only |\n| --- |");
    expect(() => applyTableEdit(oneByOne, tableSpec({ action: "delete_row", row: 1 }), 1, "edits[0]")).toThrow(/only row/);
    expect(() => applyTableEdit(oneByOne, tableSpec({ action: "delete_column", col: 1 }), 1, "edits[0]")).toThrow(/only column/);

    // Invalid set_table widths & headers are rejected.
    expect(() => applyTableEdit(table, tableSpec({ action: "set_table", headerRows: 9 }), 1, "edits[0]")).toThrow(/headerRows/);
    expect(() => applyTableEdit(table, tableSpec({ action: "set_table", widths: [100, 100] }), 1, "edits[0]")).toThrow(/3 entries/);
    expect(() => applyTableEdit(table, tableSpec({ action: "set_table", widths: [5000, 0, 0] }), 1, "edits[0]")).toThrow(/4000/);
  });
});
