import { MAX_PARSED_TABLE_CELLS } from "@/lib/note-markdown";
import { english, propertyText } from "./change-text";
import { MAX_NOTE_BYTES } from "@/lib/note-document";
import {
  applyInlineEdit,
  describeInlineEdit,
  normalizeInlineNodes,
  parseInlineMarkdown,
  type InlineEditSpec,
  type RichInlineNode,
} from "@/lib/page-ai/note-inline";
import {
  NOTE_ALIGNMENTS,
  NOTE_COLOR_NAMES,
  PageEditError,
  type NoteAlignment,
  type NoteColorName,
  type NoteTableAction,
} from "@/lib/page-ai/note-schema";

// BlockNote の表（tableContent）を 2 次元の占有グリッドで非破壊に編集するエンジン。
// colspan / rowspan による疎な行配列をグリッドへ展開し、セル単位の編集・行/列の追加削除移動・
// セル結合/分割・見出し行列・列幅変更をすべて既存の書式を保ったまま行う。

export type TableCellProps = {
  backgroundColor: string;
  textColor: string;
  textAlignment: string;
  colspan: number;
  rowspan: number;
};

export type TableCellObj = {
  type: "tableCell";
  props: TableCellProps;
  content: RichInlineNode[];
};

export type TableContentObj = {
  type: "tableContent";
  columnWidths?: (number | null)[];
  headerRows?: number;
  headerCols?: number;
  rows: { cells: TableCellObj[] }[];
};

type GridCell = {
  originRow: number;
  originCol: number;
  rowspan: number;
  colspan: number;
  props: Omit<TableCellProps, "colspan" | "rowspan">;
  content: RichInlineNode[];
};

type GridSlot = {
  cell: GridCell;
  isOrigin: boolean;
};

type TableModel = {
  grid: GridSlot[][];
  rowCount: number;
  colCount: number;
  headerRows: number;
  headerCols: number;
  columnWidths: (number | null)[] | undefined;
};

export type TableEditSpec = {
  action: NoteTableAction;
  row: number | null;
  col: number | null;
  endRow: number | null;
  endCol: number | null;
  target: number | null;
  markdown: string | null;
  textColor: NoteColorName | null;
  backgroundColor: NoteColorName | null;
  textAlignment: NoteAlignment | null;
  items: readonly string[] | null;
  widths: readonly number[] | null;
  headerRows: number | null;
  headerCols: number | null;
};

const COLOR_SET = new Set<string>(NOTE_COLOR_NAMES);
const ALIGN_SET = new Set<string>(NOTE_ALIGNMENTS);
const MAX_COLUMN_WIDTH_PX = 4000;

function defaultCellProps(): Omit<TableCellProps, "colspan" | "rowspan"> {
  return { backgroundColor: "default", textColor: "default", textAlignment: "left" };
}

function makeEmptyCell(originRow: number, originCol: number, content: RichInlineNode[] = []): GridCell {
  return { originRow, originCol, rowspan: 1, colspan: 1, props: defaultCellProps(), content };
}

function normalizeRawCell(raw: unknown): { props: TableCellProps; content: RichInlineNode[] } {
  if (Array.isArray(raw)) {
    return {
      props: { ...defaultCellProps(), colspan: 1, rowspan: 1 },
      content: normalizeInlineNodes(raw),
    };
  }
  const cell = (raw && typeof raw === "object" ? raw : {}) as { props?: Record<string, unknown>; content?: unknown };
  const props = cell.props ?? {};
  const backgroundColor = typeof props.backgroundColor === "string" && COLOR_SET.has(props.backgroundColor) ? props.backgroundColor : "default";
  const textColor = typeof props.textColor === "string" && COLOR_SET.has(props.textColor) ? props.textColor : "default";
  const textAlignment = typeof props.textAlignment === "string" && ALIGN_SET.has(props.textAlignment) ? props.textAlignment : "left";
  const colspan = Number.isSafeInteger(props.colspan) && Number(props.colspan) >= 1 ? Number(props.colspan) : 1;
  const rowspan = Number.isSafeInteger(props.rowspan) && Number(props.rowspan) >= 1 ? Number(props.rowspan) : 1;
  return {
    props: { backgroundColor, textColor, textAlignment, colspan, rowspan },
    content: normalizeInlineNodes(cell.content),
  };
}

export function toTableModel(content: unknown, blockNumber: number): TableModel {
  const table = content as {
    type?: unknown;
    rows?: { cells?: unknown[] }[];
    columnWidths?: unknown[];
    headerRows?: unknown;
    headerCols?: unknown;
  } | null;
  if (!table || table.type !== "tableContent" || !Array.isArray(table.rows) || !table.rows.length) {
    throw new PageEditError(`Block ${blockNumber} is not a valid table.`);
  }

  const grid: (GridSlot | undefined)[][] = [];
  let maxCols = 1;

  for (let r = 0; r < table.rows.length; r += 1) {
    if (!grid[r]) grid[r] = [];
    const cells = Array.isArray(table.rows[r]?.cells) ? table.rows[r].cells! : [];
    let c = 0;
    for (const rawCell of cells) {
      while (grid[r][c]) c += 1;
      const { props, content: inline } = normalizeRawCell(rawCell);
      // A small stored JSON document can still describe an enormous logical
      // table via spans. Check its dimensions before allocating any slots.
      if (props.rowspan > table.rows.length - r || (c + props.colspan) * table.rows.length > MAX_PARSED_TABLE_CELLS) {
        throw new PageEditError(`Block ${blockNumber} has invalid spans or exceeds the ${MAX_PARSED_TABLE_CELLS}-cell limit.`);
      }
      const cell: GridCell = {
        originRow: r,
        originCol: c,
        rowspan: props.rowspan,
        colspan: props.colspan,
        props: {
          backgroundColor: props.backgroundColor,
          textColor: props.textColor,
          textAlignment: props.textAlignment,
        },
        content: inline,
      };
      for (let dr = 0; dr < cell.rowspan; dr += 1) {
        if (!grid[r + dr]) grid[r + dr] = [];
        for (let dc = 0; dc < cell.colspan; dc += 1) {
          if (grid[r + dr][c + dc]) throw new PageEditError(`Block ${blockNumber} contains overlapping merged cells.`);
          grid[r + dr][c + dc] = { cell, isOrigin: dr === 0 && dc === 0 };
        }
      }
      maxCols = Math.max(maxCols, c + cell.colspan);
      c += cell.colspan;
    }
  }

  const rowCount = grid.length;
  const colCount = maxCols;
  const filled: GridSlot[][] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const row: GridSlot[] = [];
    for (let c = 0; c < colCount; c += 1) {
      const existing = grid[r]?.[c];
      if (existing) row.push(existing);
      else row.push({ cell: makeEmptyCell(r, c), isOrigin: true });
    }
    filled.push(row);
  }

  const headerRows = Number.isSafeInteger(table.headerRows) && Number(table.headerRows) > 0
    ? Math.min(Number(table.headerRows), rowCount)
    : 0;
  const headerCols = Number.isSafeInteger(table.headerCols) && Number(table.headerCols) > 0
    ? Math.min(Number(table.headerCols), colCount)
    : 0;

  let columnWidths: (number | null)[] | undefined;
  if (Array.isArray(table.columnWidths)) {
    columnWidths = Array.from({ length: colCount }, (_, index) => {
      const w = table.columnWidths![index];
      return typeof w === "number" && Number.isFinite(w) && w > 0 && w <= MAX_COLUMN_WIDTH_PX ? w : null;
    });
  }

  return { grid: filled, rowCount, colCount, headerRows, headerCols, columnWidths };
}

function reindexOrigins(model: TableModel): void {
  model.rowCount = model.grid.length;
  model.colCount = model.grid[0]?.length ?? 0;
  const seen = new Set<GridCell>();
  for (let r = 0; r < model.rowCount; r += 1) {
    for (let c = 0; c < model.colCount; c += 1) {
      const slot = model.grid[r][c];
      if (!seen.has(slot.cell)) {
        seen.add(slot.cell);
        slot.cell.originRow = r;
        slot.cell.originCol = c;
        slot.isOrigin = true;
      } else {
        slot.isOrigin = false;
      }
    }
  }
}

function fromTableModel(model: TableModel, errorContext: string): TableContentObj {
  reindexOrigins(model);
  if (model.rowCount < 1 || model.colCount < 1) {
    throw new PageEditError(`${errorContext}: table must have at least 1 row and 1 column.`);
  }
  if (model.rowCount * model.colCount > MAX_PARSED_TABLE_CELLS) {
    throw new PageEditError(`${errorContext}: table exceeds the ${MAX_PARSED_TABLE_CELLS}-cell limit.`);
  }

  const rows: { cells: TableCellObj[] }[] = [];
  for (let r = 0; r < model.rowCount; r += 1) {
    const cells: TableCellObj[] = [];
    for (let c = 0; c < model.colCount; c += 1) {
      const slot = model.grid[r][c];
      if (!slot.isOrigin) continue;
      cells.push({
        type: "tableCell",
        props: {
          backgroundColor: slot.cell.props.backgroundColor,
          textColor: slot.cell.props.textColor,
          textAlignment: slot.cell.props.textAlignment,
          colspan: slot.cell.colspan,
          rowspan: slot.cell.rowspan,
        },
        content: normalizeInlineNodes(slot.cell.content),
      });
    }
    if (!cells.length) {
      throw new PageEditError(`${errorContext}: operation would leave row ${r + 1} with no cells (split vertically merged cells first).`);
    }
    rows.push({ cells });
  }

  const out: TableContentObj = { type: "tableContent", rows };
  if (model.columnWidths !== undefined) {
    out.columnWidths = Array.from({ length: model.colCount }, (_, idx) => model.columnWidths![idx] ?? null);
  }
  const headerRows = Math.min(Math.max(model.headerRows, 0), model.rowCount);
  const headerCols = Math.min(Math.max(model.headerCols, 0), model.colCount);
  if (headerRows > 0) out.headerRows = headerRows;
  if (headerCols > 0) out.headerCols = headerCols;
  return out;
}

export function cellHasRichInlineFormatting(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const node = raw as { styles?: Record<string, unknown>; content?: unknown };
    return Object.keys(node.styles ?? {}).some((key) => !["bold", "italic", "strike", "code"].includes(key))
      || cellHasRichInlineFormatting(node.content);
  });
}

function checkCoord(value: number | null, max: number, name: string, where: string): number {
  if (value === null || !Number.isInteger(value) || value < 1 || value > max) {
    throw new PageEditError(`${where}.${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function parseWidthValue(width: number, where: string): number | null {
  if (typeof width !== "number" || !Number.isFinite(width) || width < 0 || width > MAX_COLUMN_WIDTH_PX) {
    throw new PageEditError(`${where}.widths entries must be 0 (auto) or a finite number between 1 and ${MAX_COLUMN_WIDTH_PX}.`);
  }
  if (width === 0) return null;
  if (width < 1) throw new PageEditError(`${where}.widths entries must be 0 (auto) or at least 1 pixel.`);
  return width;
}

export type TableEditResult = {
  content: TableContentObj;
  tableTextColor?: NoteColorName;
  note: string;
  dropsFormatting?: true;
};

export function applyTableEdit(
  rawContent: unknown,
  spec: TableEditSpec,
  blockNumber: number,
  where: string,
  t = english,
): TableEditResult {
  const model = toTableModel(rawContent, blockNumber);

  switch (spec.action) {
    case "set_cell": {
      const row = checkCoord(spec.row, model.rowCount, "row", where);
      const col = checkCoord(spec.col, model.colCount, "col", where);
      const endRow = spec.endRow === null ? row : checkCoord(spec.endRow, model.rowCount, "endRow", where);
      const endCol = spec.endCol === null ? col : checkCoord(spec.endCol, model.colCount, "endCol", where);
      if (endRow < row) throw new PageEditError(`${where}.endRow (${endRow}) must be >= row (${row}).`);
      if (endCol < col) throw new PageEditError(`${where}.endCol (${endCol}) must be >= col (${col}).`);

      const hasChange = spec.markdown !== null || spec.textColor !== null || spec.backgroundColor !== null || spec.textAlignment !== null;
      if (!hasChange) {
        throw new PageEditError(`${where} (set_cell) requires at least one of markdown, textColor, backgroundColor, or textAlignment.`);
      }

      const isSingle = row === endRow && col === endCol;
      const targets: GridCell[] = [];
      const seen = new Set<GridCell>();

      if (isSingle) {
        const slot = model.grid[row - 1][col - 1];
        if (!slot.isOrigin) {
          throw new PageEditError(
            `${where}: cell (${row}, ${col}) is covered by merged cell (${slot.cell.originRow + 1}, ${slot.cell.originCol + 1}); target (${slot.cell.originRow + 1}, ${slot.cell.originCol + 1}) instead.`,
          );
        }
        targets.push(slot.cell);
      } else {
        for (let r = row - 1; r <= endRow - 1; r += 1) {
          for (let c = col - 1; c <= endCol - 1; c += 1) {
            const slot = model.grid[r][c];
            if (slot.isOrigin && !seen.has(slot.cell)) {
              seen.add(slot.cell);
              targets.push(slot.cell);
            }
          }
        }
        if (!targets.length) {
          throw new PageEditError(`${where}: cell range (${row},${col})..(${endRow},${endCol}) contains no cell origins (target the merged cell origin instead).`);
        }
      }

      let dropsFormatting = false;
      const parsedContent = spec.markdown !== null ? parseInlineMarkdown(spec.markdown) : null;
      if (parsedContent && JSON.stringify(parsedContent).length * targets.length > MAX_NOTE_BYTES) {
        throw new PageEditError(`${where}: the edited cells alone would exceed the note size limit.`);
      }
      for (const cell of targets) {
        if (parsedContent !== null) {
          if (cellHasRichInlineFormatting(cell.content)) dropsFormatting = true;
          cell.content = structuredClone(parsedContent);
        }
        if (spec.textColor !== null) cell.props.textColor = spec.textColor;
        if (spec.backgroundColor !== null) cell.props.backgroundColor = spec.backgroundColor;
        if (spec.textAlignment !== null) cell.props.textAlignment = spec.textAlignment;
      }

      const details: string[] = [];
      if (spec.markdown !== null) details.push(spec.markdown === "" ? t("Remove") : t("Update"));
      if (spec.textColor !== null) details.push(propertyText("textColor", spec.textColor, t));
      if (spec.backgroundColor !== null) details.push(propertyText("backgroundColor", spec.backgroundColor, t));
      if (spec.textAlignment !== null) details.push(propertyText("textAlignment", spec.textAlignment, t));
      const loc = isSingle ? `(${row},${col})` : `(${row},${col})–(${endRow},${endCol})`;
      return {
        content: fromTableModel(model, where),
        note: `[${loc} · ${details.join(", ")}]`,
        ...(dropsFormatting ? { dropsFormatting: true as const } : {}),
      };
    }

    case "add_row": {
      const insertAt = spec.row === null ? model.rowCount + 1 : checkCoord(spec.row, model.rowCount + 1, "row", where);
      const items = spec.items ?? [];
      if (items.length > model.colCount) {
        throw new PageEditError(`${where}.items has ${items.length} cells, but the table has ${model.colCount} column(s).`);
      }
      const idx = insertAt - 1;
      const newRow: GridSlot[] = [];
      const expanded = new Set<GridCell>();

      for (let c = 0; c < model.colCount; c += 1) {
        const spansAcross = idx > 0 && idx < model.rowCount && model.grid[idx - 1][c].cell === model.grid[idx][c].cell;
        if (spansAcross) {
          if (items[c] && items[c].trim()) {
            throw new PageEditError(`${where}.items[${c}] cannot set content because a vertically merged cell spans across row ${insertAt}, column ${c + 1}.`);
          }
          const cell = model.grid[idx - 1][c].cell;
          if (!expanded.has(cell)) {
            cell.rowspan += 1;
            expanded.add(cell);
          }
          newRow.push({ cell, isOrigin: false });
        } else {
          const inline = items[c] ? parseInlineMarkdown(items[c]) : [];
          newRow.push({ cell: makeEmptyCell(idx, c, inline), isOrigin: true });
        }
      }

      model.grid.splice(idx, 0, newRow);
      return {
        content: fromTableModel(model, where),
        note: `[${t("Add row")} ${insertAt}]`,
      };
    }

    case "delete_row": {
      if (model.rowCount <= 1) {
        throw new PageEditError(`${where}: cannot delete the only row of a table.`);
      }
      const row = checkCoord(spec.row, model.rowCount, "row", where);
      const idx = row - 1;
      const handled = new Set<GridCell>();
      for (let c = 0; c < model.colCount; c += 1) {
        const cell = model.grid[idx][c].cell;
        if (handled.has(cell)) continue;
        handled.add(cell);
        if (cell.originRow === idx && cell.rowspan > 1) {
          cell.rowspan -= 1;
          cell.originRow = idx + 1;
          model.grid[idx + 1][cell.originCol].isOrigin = true;
        } else if (cell.originRow < idx) {
          cell.rowspan -= 1;
        }
      }
      model.grid.splice(idx, 1);
      if (model.headerRows > 0 && row <= model.headerRows) model.headerRows -= 1;
      return {
        content: fromTableModel(model, where),
        note: `[${t("Remove row")} ${row}]`,
      };
    }

    case "move_row": {
      const row = checkCoord(spec.row, model.rowCount, "row", where);
      const to = checkCoord(spec.target, model.rowCount, "target", where);
      const fromIdx = row - 1;
      const toIdx = to - 1;

      if (model.grid[fromIdx].some((slot) => slot.cell.rowspan > 1)) {
        throw new PageEditError(`${where}: cannot move row ${row} because it is part of a vertically merged cell; split the merged cell first.`);
      }
      if (toIdx < fromIdx && toIdx > 0) {
        for (let c = 0; c < model.colCount; c += 1) {
          if (model.grid[toIdx - 1][c].cell === model.grid[toIdx][c].cell) {
            throw new PageEditError(`${where}: cannot move row ${row} to row ${to} because it would split a vertically merged cell.`);
          }
        }
      } else if (toIdx > fromIdx && toIdx + 1 < model.rowCount) {
        for (let c = 0; c < model.colCount; c += 1) {
          if (model.grid[toIdx][c].cell === model.grid[toIdx + 1][c].cell) {
            throw new PageEditError(`${where}: cannot move row ${row} to row ${to} because it would split a vertically merged cell.`);
          }
        }
      }
      if (fromIdx !== toIdx) {
        const [moved] = model.grid.splice(fromIdx, 1);
        model.grid.splice(toIdx, 0, moved);
      }
      return {
        content: fromTableModel(model, where),
        note: `[${t("Rows")} · ${row} → ${to}]`,
      };
    }

    case "add_column": {
      const insertAt = spec.col === null ? model.colCount + 1 : checkCoord(spec.col, model.colCount + 1, "col", where);
      const items = spec.items ?? [];
      if (items.length > model.rowCount) {
        throw new PageEditError(`${where}.items has ${items.length} cells, but the table has ${model.rowCount} row(s).`);
      }
      let newWidth: number | null = null;
      if (spec.widths !== null) {
        if (spec.widths.length !== 1) {
          throw new PageEditError(`${where}.widths for add_column must contain exactly 1 width (0 for auto, or 1–${MAX_COLUMN_WIDTH_PX} px).`);
        }
        newWidth = parseWidthValue(spec.widths[0], where);
      }

      const idx = insertAt - 1;
      const expanded = new Set<GridCell>();
      for (let r = 0; r < model.rowCount; r += 1) {
        const spansAcross = idx > 0 && idx < model.colCount && model.grid[r][idx - 1].cell === model.grid[r][idx].cell;
        if (spansAcross) {
          if (items[r] && items[r].trim()) {
            throw new PageEditError(`${where}.items[${r}] cannot set content because a horizontally merged cell spans across row ${r + 1}, column ${insertAt}.`);
          }
          const cell = model.grid[r][idx - 1].cell;
          if (!expanded.has(cell)) {
            cell.colspan += 1;
            expanded.add(cell);
          }
          model.grid[r].splice(idx, 0, { cell, isOrigin: false });
        } else {
          const inline = items[r] ? parseInlineMarkdown(items[r]) : [];
          model.grid[r].splice(idx, 0, { cell: makeEmptyCell(r, idx, inline), isOrigin: true });
        }
      }

      if (model.columnWidths !== undefined) {
        model.columnWidths.splice(idx, 0, newWidth);
      } else if (newWidth !== null) {
        model.columnWidths = Array.from({ length: model.colCount + 1 }, (_, i) => (i === idx ? newWidth : null));
      }

      return {
        content: fromTableModel(model, where),
        note: `[${t("Add column")} ${insertAt}]`,
      };
    }

    case "delete_column": {
      if (model.colCount <= 1) {
        throw new PageEditError(`${where}: cannot delete the only column of a table.`);
      }
      const col = checkCoord(spec.col, model.colCount, "col", where);
      const idx = col - 1;
      const handled = new Set<GridCell>();
      for (let r = 0; r < model.rowCount; r += 1) {
        const cell = model.grid[r][idx].cell;
        if (handled.has(cell)) continue;
        handled.add(cell);
        if (cell.originCol === idx && cell.colspan > 1) {
          cell.colspan -= 1;
          cell.originCol = idx + 1;
          model.grid[cell.originRow][idx + 1].isOrigin = true;
        } else if (cell.originCol < idx) {
          cell.colspan -= 1;
        }
      }
      for (let r = 0; r < model.rowCount; r += 1) {
        model.grid[r].splice(idx, 1);
      }
      if (model.columnWidths !== undefined) model.columnWidths.splice(idx, 1);
      if (model.headerCols > 0 && col <= model.headerCols) model.headerCols -= 1;
      return {
        content: fromTableModel(model, where),
        note: `[${t("Remove column")} ${col}]`,
      };
    }

    case "move_column": {
      const col = checkCoord(spec.col, model.colCount, "col", where);
      const to = checkCoord(spec.target, model.colCount, "target", where);
      const fromIdx = col - 1;
      const toIdx = to - 1;

      for (let r = 0; r < model.rowCount; r += 1) {
        if (model.grid[r][fromIdx].cell.colspan > 1) {
          throw new PageEditError(`${where}: cannot move column ${col} because it is part of a horizontally merged cell; split the merged cell first.`);
        }
      }
      if (toIdx < fromIdx && toIdx > 0) {
        for (let r = 0; r < model.rowCount; r += 1) {
          if (model.grid[r][toIdx - 1].cell === model.grid[r][toIdx].cell) {
            throw new PageEditError(`${where}: cannot move column ${col} to column ${to} because it would split a horizontally merged cell.`);
          }
        }
      } else if (toIdx > fromIdx && toIdx + 1 < model.colCount) {
        for (let r = 0; r < model.rowCount; r += 1) {
          if (model.grid[r][toIdx].cell === model.grid[r][toIdx + 1].cell) {
            throw new PageEditError(`${where}: cannot move column ${col} to column ${to} because it would split a horizontally merged cell.`);
          }
        }
      }
      if (fromIdx !== toIdx) {
        for (let r = 0; r < model.rowCount; r += 1) {
          const [moved] = model.grid[r].splice(fromIdx, 1);
          model.grid[r].splice(toIdx, 0, moved);
        }
        if (model.columnWidths !== undefined) {
          const [movedW] = model.columnWidths.splice(fromIdx, 1);
          model.columnWidths.splice(toIdx, 0, movedW);
        }
      }
      return {
        content: fromTableModel(model, where),
        note: `[${t("Columns")} · ${col} → ${to}]`,
      };
    }

    case "merge_cells": {
      const row = checkCoord(spec.row, model.rowCount, "row", where);
      const col = checkCoord(spec.col, model.colCount, "col", where);
      const endRow = checkCoord(spec.endRow, model.rowCount, "endRow", where);
      const endCol = checkCoord(spec.endCol, model.colCount, "endCol", where);
      if (endRow < row || endCol < col || (endRow === row && endCol === col)) {
        throw new PageEditError(`${where} (merge_cells) must cover at least 2 cells with endRow >= row and endCol >= col.`);
      }

      const r0 = row - 1;
      const c0 = col - 1;
      const r1 = endRow - 1;
      const c1 = endCol - 1;
      const unique: GridCell[] = [];
      const seen = new Set<GridCell>();

      for (let r = r0; r <= r1; r += 1) {
        for (let c = c0; c <= c1; c += 1) {
          const cell = model.grid[r][c].cell;
          if (seen.has(cell)) continue;
          seen.add(cell);
          const cellEndR = cell.originRow + cell.rowspan - 1;
          const cellEndC = cell.originCol + cell.colspan - 1;
          if (cell.originRow < r0 || cellEndR > r1 || cell.originCol < c0 || cellEndC > c1) {
            throw new PageEditError(
              `${where}: cannot merge (${row},${col})–(${endRow},${endCol}) because merged cell (${cell.originRow + 1},${cell.originCol + 1}) extends outside that range.`,
            );
          }
          unique.push(cell);
        }
      }

      const anchor = model.grid[r0][c0].cell;
      let combinedContent: RichInlineNode[];
      let dropsFormatting = false;
      if (spec.markdown !== null) {
        if (unique.some((cell) => cellHasRichInlineFormatting(cell.content))) dropsFormatting = true;
        combinedContent = parseInlineMarkdown(spec.markdown);
      } else {
        const mergedNodes: RichInlineNode[] = [];
        for (const cell of unique) {
          if (!cell.content.length) continue;
          if (mergedNodes.length) mergedNodes.push({ type: "text", text: " ", styles: {} });
          mergedNodes.push(...structuredClone(cell.content));
        }
        combinedContent = normalizeInlineNodes(mergedNodes);
      }

      const mergedCell: GridCell = {
        originRow: r0,
        originCol: c0,
        rowspan: r1 - r0 + 1,
        colspan: c1 - c0 + 1,
        props: { ...anchor.props },
        content: combinedContent,
      };
      for (let r = r0; r <= r1; r += 1) {
        for (let c = c0; c <= c1; c += 1) {
          model.grid[r][c] = { cell: mergedCell, isOrigin: r === r0 && c === c0 };
        }
      }

      return {
        content: fromTableModel(model, where),
        note: `[${t("Merge cells")} · (${row},${col})–(${endRow},${endCol})]`,
        ...(dropsFormatting ? { dropsFormatting: true as const } : {}),
      };
    }

    case "split_cell": {
      const row = checkCoord(spec.row, model.rowCount, "row", where);
      const col = checkCoord(spec.col, model.colCount, "col", where);
      const cell = model.grid[row - 1][col - 1].cell;
      if (cell.rowspan <= 1 && cell.colspan <= 1) {
        throw new PageEditError(`${where}: cell (${row}, ${col}) is not merged.`);
      }
      const r0 = cell.originRow;
      const c0 = cell.originCol;
      const rSpan = cell.rowspan;
      const cSpan = cell.colspan;
      cell.rowspan = 1;
      cell.colspan = 1;
      for (let r = r0; r < r0 + rSpan; r += 1) {
        for (let c = c0; c < c0 + cSpan; c += 1) {
          if (r === r0 && c === c0) {
            model.grid[r][c] = { cell, isOrigin: true };
          } else {
            model.grid[r][c] = { cell: makeEmptyCell(r, c), isOrigin: true };
          }
        }
      }
      return {
        content: fromTableModel(model, where),
        note: `[${t("Split cell")} · (${r0 + 1},${c0 + 1})]`,
      };
    }

    case "set_table": {
      const details: string[] = [];
      if (spec.headerRows !== null) {
        if (!Number.isInteger(spec.headerRows) || spec.headerRows < 0 || spec.headerRows > model.rowCount) {
          throw new PageEditError(`${where}: headerRows must be an integer between 0 and ${model.rowCount}.`);
        }
        model.headerRows = spec.headerRows;
        details.push(`${t("Header row")} · ${spec.headerRows}`);
      }
      if (spec.headerCols !== null) {
        if (!Number.isInteger(spec.headerCols) || spec.headerCols < 0 || spec.headerCols > model.colCount) {
          throw new PageEditError(`${where}: headerCols must be an integer between 0 and ${model.colCount}.`);
        }
        model.headerCols = spec.headerCols;
        details.push(`${t("Header column")} · ${spec.headerCols}`);
      }
      if (spec.widths !== null) {
        if (spec.widths.length !== model.colCount) {
          throw new PageEditError(`${where}.widths must have ${model.colCount} entries (one per column; use 0 for auto).`);
        }
        model.columnWidths = spec.widths.map((w) => parseWidthValue(w, where));
        details.push(`${t("Width")} · [${model.columnWidths.map((w) => (w === null ? t("Auto") : `${w}px`)).join(", ")}]`);
      }
      if (spec.textColor !== null) {
        details.push(propertyText("textColor", spec.textColor, t));
      }
      if (!details.length) {
        throw new PageEditError(`${where} (set_table) requires at least one of headerRows, headerCols, widths, or textColor.`);
      }
      return {
        content: fromTableModel(model, where),
        ...(spec.textColor !== null ? { tableTextColor: spec.textColor } : {}),
        note: `[${t("Table")} · ${details.join(", ")}]`,
      };
    }
  }
}

export function applyTableCellInlineEdit(
  rawContent: unknown,
  row: number,
  col: number,
  inlineSpec: InlineEditSpec,
  blockNumber: number,
  where: string,
  t = english,
): { content: TableContentObj; note: string } {
  const model = toTableModel(rawContent, blockNumber);
  const validRow = checkCoord(row, model.rowCount, "row", where);
  const validCol = checkCoord(col, model.colCount, "col", where);
  const slot = model.grid[validRow - 1][validCol - 1];
  if (!slot.isOrigin) {
    throw new PageEditError(
      `${where}: cell (${validRow}, ${validCol}) is covered by merged cell (${slot.cell.originRow + 1}, ${slot.cell.originCol + 1}); target (${slot.cell.originRow + 1}, ${slot.cell.originCol + 1}) instead.`,
    );
  }
  const label = `table block ${blockNumber} cell (${validRow}, ${validCol})`;
  slot.cell.content = applyInlineEdit(slot.cell.content, inlineSpec, label);
  const inlineDesc = describeInlineEdit(inlineSpec, t);
  return {
    content: fromTableModel(model, where),
    note: inlineDesc ? `[(${validRow},${validCol})] ${inlineDesc}` : `[${t("Update")} · (${validRow},${validCol})]`,
  };
}
