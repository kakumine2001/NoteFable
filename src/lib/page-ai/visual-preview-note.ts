import { isEmojiIcon } from "@/lib/emoji-icon";
import { COLUMN, COLUMN_LIST, validColumnWidth } from "@/lib/note-columns";
import { DEFAULT_CALLOUT_EMOJI, type NoteBlock } from "@/lib/note-markdown";
import { mentionText } from "@/lib/note-mention";
import type { TocHeading } from "@/lib/note-toc";
import type { AdapterPage } from "@/lib/page-ai/adapter";
import type { WhiteboardMetaMap } from "@/lib/whiteboard/frames";
import {
  FONT_MONO,
  FONT_SANS,
  FONT_SERIF,
  MAX_PREVIEW_HEIGHT,
  MAX_SVG_NODES,
  cleanXmlText,
  clipLabelToWidth,
  createIdGen,
  createSvgBudget,
  escapeXml,
  fmt,
  formatMathDisplay,
  renderPlaceholderCardSvg,
  renderWrappedLineSvg,
  wrapStyledRuns,
  type StyledRun,
  type SvgBudget,
  type WrappedLine,
} from "@/lib/page-ai/visual-preview-svg";
import type { AssetLookup, RenderedSvg } from "./visual-preview-svg";

// Server-side note visual preview renderer.
// Numbers blocks identically to read_note / blocksToMarkdown ([n], 1-based depth-first,
// unwrapping columnList/column containers without numbering them) while rendering columns side-by-side.

const NOTE_WIDTH = 1000;
const NOTE_MAX_HEIGHT = MAX_PREVIEW_HEIGHT;
const NOTE_MIN_HEIGHT = 200;
const PAD_LEFT = 72;
const PAD_RIGHT = 36;
const CONTENT_WIDTH = NOTE_WIDTH - PAD_LEFT - PAD_RIGHT;
const GUTTER_X = 62;
const FOOTER_HEIGHT = 36;
const MAX_DEPTH = 8;
const MAX_INDEXED_BLOCKS = 4_000;
const MAX_CODE_LINES = 50;
const MAX_TABLE_ROWS = 40;
const MAX_TABLE_COLS = 16;

// Matches Notion light theme palette in src/app/globals.css (--public-note-*-text / -bg).
const NOTE_TEXT_COLORS: Record<string, string> = {
  gray: "#787774",
  brown: "#9f6b53",
  red: "#d44c47",
  orange: "#d9730d",
  yellow: "#cb912f",
  green: "#448361",
  blue: "#337ea9",
  purple: "#9065b0",
  pink: "#c14c8a",
};

const NOTE_BG_COLORS: Record<string, string> = {
  gray: "#f1f1ef",
  brown: "#f4eeee",
  red: "#fdebec",
  orange: "#fbecdd",
  yellow: "#fbf3db",
  green: "#edf3ec",
  blue: "#e7f3f8",
  purple: "#f6f3f9",
  pink: "#faf1f5",
};

const INK = "#1f2328";
const MUTED = "#64748b";
const BORDER = "#e2e8f0";
const BULLETS = ["•", "◦", "▪"];

type IndexedBlock =
  | {
      kind: "block";
      num: number;
      depth: number;
      listNumber: number;
      block: NoteBlock;
      children: IndexedBlock[];
      maxNum: number;
    }
  | {
      kind: "columns";
      depth: number;
      minNum: number;
      maxNum: number;
      columns: { width: number; items: IndexedBlock[] }[];
    };

function indexBlocks(rawBlocks: readonly unknown[]): { items: IndexedBlock[]; totalBlocks: number } {
  let seq = 0;
  const seen = new WeakSet<object>();

  const walk = (list: readonly unknown[], depth: number): IndexedBlock[] => {
    if (depth > MAX_DEPTH || seq >= MAX_INDEXED_BLOCKS) return [];
    const out: IndexedBlock[] = [];
    let listNum = 0;

    for (const raw of list) {
      if (seq >= MAX_INDEXED_BLOCKS) break;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      const block = raw as NoteBlock;

      if (block.type === COLUMN_LIST) {
        listNum = 0;
        const rawCols = Array.isArray(block.children) ? block.children : [];
        const columns: { width: number; items: IndexedBlock[] }[] = [];
        let minNum = Infinity;
        let maxNum = 0;
        for (const rawCol of rawCols) {
          if (seq >= MAX_INDEXED_BLOCKS) break;
          if (!rawCol || typeof rawCol !== "object" || Array.isArray(rawCol)) continue;
          if (seen.has(rawCol)) continue;
          seen.add(rawCol);
          const col = rawCol as NoteBlock;
          if (col.type !== COLUMN) continue;
          const rawW = col.props?.width;
          const width = validColumnWidth(rawW) ? rawW : 1;
          const colChildren = Array.isArray(col.children) ? walk(col.children, depth) : [];
          for (const item of colChildren) {
            const lo = item.kind === "block" ? item.num : item.minNum;
            if (lo < minNum) minNum = lo;
            if (item.maxNum > maxNum) maxNum = item.maxNum;
          }
          columns.push({ width, items: colChildren });
        }
        if (columns.length && maxNum > 0) {
          out.push({ kind: "columns", depth, minNum, maxNum, columns });
        }
        continue;
      }

      if (block.type === COLUMN) {
        // Unwrap stray column blocks identically to unwrapColumns.
        listNum = 0;
        if (Array.isArray(block.children)) out.push(...walk(block.children, depth));
        continue;
      }

      const num = ++seq;
      if (block.type === "numberedListItem") {
        const start = typeof block.props?.start === "number" && Number.isInteger(block.props.start) && block.props.start > 0
          ? block.props.start
          : null;
        listNum = start ?? (listNum > 0 ? listNum + 1 : 1);
      } else {
        listNum = 0;
      }

      const children = Array.isArray(block.children) ? walk(block.children, depth + 1) : [];
      const maxNum = children.length ? children[children.length - 1].maxNum : num;
      out.push({ kind: "block", num, depth, listNumber: listNum, block, children, maxNum });
    }
    return out;
  };

  const items = walk(rawBlocks, 0);
  return { items, totalBlocks: seq };
}

function noteTextColor(value: unknown, fallback = INK): string {
  return typeof value === "string" && Object.hasOwn(NOTE_TEXT_COLORS, value) ? NOTE_TEXT_COLORS[value] : fallback;
}

function noteBgColor(value: unknown): string | undefined {
  return typeof value === "string" && Object.hasOwn(NOTE_BG_COLORS, value) ? NOTE_BG_COLORS[value] : undefined;
}

function noteAlign(value: unknown): "left" | "center" | "right" | "justify" {
  return value === "center" || value === "right" || value === "justify" ? value : "left";
}

function inlineNodesToRuns(
  nodes: unknown,
  fontSize: number,
  baseColor: string,
  opts: { bold?: boolean; italic?: boolean; strike?: boolean } = {},
  depth = 0,
): StyledRun[] {
  if (!Array.isArray(nodes) || depth > 4) return [];
  const runs: StyledRun[] = [];
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const node = raw as Record<string, unknown>;
    if (node.type === "link") {
      const inner = inlineNodesToRuns(node.content, fontSize, "#2563eb", opts, depth + 1);
      for (const r of inner) runs.push({ ...r, color: "#2563eb", underline: true });
      continue;
    }
    if (node.type === "mention") {
      const props = node.props && typeof node.props === "object" ? (node.props as Record<string, unknown>) : {};
      const label = mentionText(props);
      if (label) {
        runs.push({
          text: label,
          fontSize,
          fontFamily: FONT_SANS,
          color: "#3730a3",
          backgroundColor: "#eef2ff",
          bold: opts.bold,
        });
      }
      continue;
    }
    if (node.type === "mathInline") {
      const props = node.props && typeof node.props === "object" ? (node.props as Record<string, unknown>) : {};
      const latex = typeof props.latex === "string" ? props.latex : "";
      const display = formatMathDisplay(latex, 200);
      if (display) {
        runs.push({
          text: display,
          fontSize,
          fontFamily: FONT_SERIF,
          color: baseColor,
          italic: true,
        });
      }
      continue;
    }
    if (node.type !== "text" || typeof node.text !== "string" || !node.text) continue;
    const styles = node.styles && typeof node.styles === "object" ? (node.styles as Record<string, unknown>) : {};
    const isCode = styles.code === true;
    runs.push({
      text: node.text,
      fontSize: isCode ? Math.max(11, Math.round(fontSize * 0.88)) : fontSize,
      fontFamily: isCode ? FONT_MONO : FONT_SANS,
      color: isCode ? "#c92a2a" : noteTextColor(styles.textColor, baseColor),
      backgroundColor: noteBgColor(styles.backgroundColor) ?? (isCode ? "#f1f3f5" : undefined),
      bold: Boolean(opts.bold || styles.bold === true),
      italic: Boolean(opts.italic || styles.italic === true),
      underline: styles.underline === true,
      strike: Boolean(opts.strike || styles.strike === true),
      code: isCode,
    });
  }
  return runs;
}

function plainTextOfInline(nodes: unknown, depth = 0): string {
  if (!Array.isArray(nodes) || depth > 4) return "";
  let out = "";
  for (const raw of nodes) {
    if (!raw || typeof raw !== "object") continue;
    const node = raw as Record<string, unknown>;
    if (node.type === "text" && typeof node.text === "string") out += node.text;
    else if (node.type === "link") out += plainTextOfInline(node.content, depth + 1);
    else if (node.type === "mention" && node.props && typeof node.props === "object") out += mentionText(node.props as Record<string, unknown>);
  }
  return out;
}

type RenderState = {
  asset?: AssetLookup;
  fromBlock: number;
  maxY: number;
  defs: string[];
  nextId: () => string;
  budget: SvgBudget;
  tocHeadings: TocHeading[];
  embeddedWhiteboards?: WhiteboardMetaMap;
  renderedCount: number;
  lastRenderedBlock: number;
  truncatedByHeight: boolean;
};

function renderBlockNumberTag(num: number, x: number, baselineY: number, inColumn: boolean): string {
  const tag = `[${num}]`;
  if (inColumn) {
    return `<text x="${fmt(x)}" y="${fmt(baselineY)}" font-family="${FONT_MONO}" font-size="11" fill="#94a3b8">${tag}</text>`;
  }
  return `<text x="${fmt(GUTTER_X)}" y="${fmt(baselineY)}" font-family="${FONT_MONO}" font-size="11.5" fill="#94a3b8" text-anchor="end">${tag}</text>`;
}

type TableCellSpec = {
  content: unknown;
  textColor?: unknown;
  backgroundColor?: unknown;
  textAlignment?: unknown;
  colspan: number;
  rowspan: number;
};

function renderNoteTable(
  block: NoteBlock,
  x: number,
  y: number,
  width: number,
  state: RenderState,
): { svg: string; height: number } {
  const raw = block.content as Record<string, unknown> | undefined;
  if (!raw || raw.type !== "tableContent" || !Array.isArray(raw.rows) || !raw.rows.length) {
    return { svg: "", height: 22 };
  }

  const rawRows = raw.rows.slice(0, MAX_TABLE_ROWS);
  const headerRows = typeof raw.headerRows === "number" && Number.isSafeInteger(raw.headerRows) ? Math.max(0, raw.headerRows) : 0;
  const headerCols = typeof raw.headerCols === "number" && Number.isSafeInteger(raw.headerCols) ? Math.max(0, raw.headerCols) : 0;

  // Place cells onto a logical grid respecting colspan & rowspan so merged cells never overlap.
  const occupied = new Set<string>();
  const placed: { r: number; c: number; colspan: number; rowspan: number; cell: TableCellSpec }[] = [];
  let maxCols = 1;

  for (let r = 0; r < rawRows.length; r++) {
    const rowObj = rawRows[r] as { cells?: unknown } | null;
    const rawCells = Array.isArray(rowObj?.cells) ? rowObj.cells : [];
    let c = 0;
    for (const rawCell of rawCells) {
      while (occupied.has(`${r}:${c}`) && c < MAX_TABLE_COLS) c++;
      if (c >= MAX_TABLE_COLS) break;
      const isObj = rawCell && typeof rawCell === "object" && !Array.isArray(rawCell) && (rawCell as { type?: unknown }).type === "tableCell";
      const props = isObj && (rawCell as { props?: unknown }).props && typeof (rawCell as { props?: unknown }).props === "object"
        ? ((rawCell as { props: Record<string, unknown> }).props)
        : {};
      const content = isObj ? (rawCell as { content?: unknown }).content : rawCell;
      const rawColspan = typeof props.colspan === "number" && Number.isSafeInteger(props.colspan) && props.colspan >= 1 ? props.colspan : 1;
      const rawRowspan = typeof props.rowspan === "number" && Number.isSafeInteger(props.rowspan) && props.rowspan >= 1 ? props.rowspan : 1;
      const colspan = Math.min(rawColspan, MAX_TABLE_COLS - c);
      const rowspan = Math.min(rawRowspan, rawRows.length - r);
      for (let rr = r; rr < r + rowspan; rr++) {
        for (let cc = c; cc < c + colspan; cc++) occupied.add(`${rr}:${cc}`);
      }
      if (c + colspan > maxCols) maxCols = c + colspan;
      placed.push({
        r,
        c,
        colspan,
        rowspan,
        cell: {
          content,
          textColor: props.textColor,
          backgroundColor: props.backgroundColor,
          textAlignment: props.textAlignment,
          colspan,
          rowspan,
        },
      });
      c += colspan;
    }
  }

  const colCount = Math.max(1, Math.min(MAX_TABLE_COLS, maxCols));
  const rawWidths = Array.isArray(raw.columnWidths) ? raw.columnWidths : [];
  const weights = Array.from({ length: colCount }, (_, i) => {
    const w = rawWidths[i];
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 150;
  });
  const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
  const colWidths = weights.map((w) => (w / totalWeight) * width);
  const colXs: number[] = [];
  let accX = x;
  for (const cw of colWidths) {
    colXs.push(accX);
    accX += cw;
  }

  const fontSize = 13.5;
  const lineH = fontSize * 1.38;
  const padX = 10;
  const padY = 7;

  // Measure wrapped lines per cell and compute row heights.
  const rowHeights = new Array<number>(rawRows.length).fill(lineH + padY * 2);
  const measured = placed.map((entry) => {
    let spanW = 0;
    for (let cc = entry.c; cc < entry.c + entry.colspan; cc++) spanW += colWidths[cc] ?? 0;
    const isHeader = entry.r < headerRows || entry.c < headerCols;
    const ink = noteTextColor(entry.cell.textColor, INK);
    const runs = inlineNodesToRuns(entry.cell.content, fontSize, ink, { bold: isHeader });
    const lines = runs.length ? wrapStyledRuns(runs, Math.max(20, spanW - padX * 2), fontSize, 10) : [];
    const needed = Math.max(1, lines.length) * lineH + padY * 2;
    if (entry.rowspan === 1 && needed > rowHeights[entry.r]) {
      rowHeights[entry.r] = needed;
    }
    return { ...entry, spanW, isHeader, ink, lines, needed };
  });

  // Expand spanned rows if a rowspan cell needs more height than its rows currently sum to.
  for (const m of measured) {
    if (m.rowspan <= 1) continue;
    let sum = 0;
    for (let rr = m.r; rr < m.r + m.rowspan; rr++) sum += rowHeights[rr];
    if (m.needed > sum) {
      const extra = (m.needed - sum) / m.rowspan;
      for (let rr = m.r; rr < m.r + m.rowspan; rr++) rowHeights[rr] += extra;
    }
  }

  const rowYs: number[] = [];
  let accY = y;
  for (const rh of rowHeights) {
    rowYs.push(accY);
    accY += rh;
  }
  const totalHeight = accY - y;

  const parts: string[] = [];
  for (const m of measured) {
    if (!state.budget.take()) break;
    const cx = colXs[m.c];
    const cy = rowYs[m.r];
    let ch = 0;
    for (let rr = m.r; rr < m.r + m.rowspan; rr++) ch += rowHeights[rr];
    const bg = noteBgColor(m.cell.backgroundColor) ?? (m.isHeader ? "#f8fafc" : "#ffffff");
    parts.push(`<rect x="${fmt(cx)}" y="${fmt(cy)}" width="${fmt(m.spanW)}" height="${fmt(ch)}" fill="${bg}" stroke="#cbd5e1" stroke-width="1"/>`);
    if (!m.lines.length) continue;
    const clipId = state.nextId();
    state.defs.push(`<clipPath id="${clipId}"><rect x="${fmt(cx + 1)}" y="${fmt(cy + 1)}" width="${fmt(Math.max(1, m.spanW - 2))}" height="${fmt(Math.max(1, ch - 2))}"/></clipPath>`);
    const align = noteAlign(m.cell.textAlignment);
    const startY = cy + padY + fontSize * 0.88;
    const textSvg = m.lines.map((line: WrappedLine, idx: number) =>
      renderWrappedLineSvg(line, cx + padX, startY + idx * lineH, Math.max(12, m.spanW - padX * 2), align, FONT_SANS, fontSize, m.ink, m.isHeader, false),
    ).join("");
    parts.push(`<g clip-path="url(#${clipId})">${textSvg}</g>`);
  }

  return { svg: parts.join(""), height: totalHeight };
}

function renderIndexedItem(
  item: IndexedBlock,
  x: number,
  y: number,
  width: number,
  inColumn: boolean,
  state: RenderState,
): { svg: string; height: number } {
  if (item.maxNum < state.fromBlock) return { svg: "", height: 0 };
  if (state.renderedCount > 0 && y >= state.maxY) {
    state.truncatedByHeight = true;
    return { svg: "", height: 0 };
  }
  if (!state.budget.take()) {
    state.truncatedByHeight = true;
    return { svg: "", height: 0 };
  }

  if (item.kind === "columns") {
    const gap = 20;
    const activeCols = item.minNum < state.fromBlock
      ? item.columns.filter((col) => col.items.some((child) => child.maxNum >= state.fromBlock))
      : item.columns;
    const cols = activeCols.slice(0, 6);
    if (!cols.length) return { svg: "", height: 0 };
    const totalWeight = cols.reduce((sum, col) => sum + col.width, 0) || 1;
    const usableW = Math.max(80, width - gap * Math.max(0, cols.length - 1));
    const parts: string[] = [];
    let colX = x;
    let maxColH = 0;

    for (let i = 0; i < cols.length; i++) {
      const colW = Math.max(60, (cols[i].width / totalWeight) * usableW);
      let colY = y;
      for (const child of cols[i].items) {
        if (child.maxNum < state.fromBlock) continue;
        const res = renderIndexedItem(child, colX, colY, colW, true, state);
        if (res.svg) parts.push(res.svg);
        colY += res.height;
        if (state.truncatedByHeight) break;
      }
      const colH = colY - y;
      if (colH > maxColH) maxColH = colH;
      // Subtle vertical separator between columns.
      if (i > 0 && maxColH > 0) {
        parts.push(`<line x1="${fmt(colX - gap / 2)}" y1="${fmt(y)}" x2="${fmt(colX - gap / 2)}" y2="${fmt(y + colH)}" stroke="#f1f5f9" stroke-width="1"/>`);
      }
      colX += colW + gap;
      // Stop across columns if a column truncated so rendered block numbers stay contiguous.
      if (state.truncatedByHeight) break;
    }
    return { svg: parts.join(""), height: maxColH > 0 ? maxColH + 8 : 0 };
  }

  // Regular block node (may be skipped itself if num < fromBlock while one of its nested children >= fromBlock).
  const indent = inColumn ? Math.min(item.depth, 4) * 18 : Math.min(item.depth, 6) * 24;
  const bx = x + indent;
  const bw = Math.max(80, width - indent);
  const parts: string[] = [];
  let cursorY = y;

  if (item.num >= state.fromBlock) {
    state.renderedCount++;
    state.lastRenderedBlock = Math.max(state.lastRenderedBlock, item.num);
    const block = item.block;
    const props = block.props ?? {};
    const blockTextColor = noteTextColor(props.textColor, INK);
    const blockBg = noteBgColor(props.backgroundColor);
    const align = noteAlign(props.textAlignment);

    // Reserve left space inside columns for the inline [n] tag so it never overlaps text.
    const colTagW = inColumn ? 36 : 0;
    const contentX = bx + colTagW;
    const contentW = Math.max(60, bw - colTagW);

    switch (block.type) {
      case "heading": {
        const level = props.level === 2 ? 2 : props.level === 3 ? 3 : 1;
        const fontSize = level === 1 ? 25 : level === 2 ? 20 : 17;
        const lineH = fontSize * 1.32;
        const topSpace = level === 1 ? 10 : level === 2 ? 8 : 6;
        cursorY += topSpace;
        const toggleOffset = props.isToggleable === true ? 20 : 0;
        const runs = inlineNodesToRuns(block.content, fontSize, blockTextColor, { bold: true });
        const lines = runs.length ? wrapStyledRuns(runs, contentW - toggleOffset, fontSize, 16) : [{ runs: [], width: 0, maxFontSize: fontSize }];
        const boxH = lines.length * lineH + 4;
        if (blockBg) {
          parts.push(`<rect x="${fmt(contentX - 6)}" y="${fmt(cursorY - 2)}" width="${fmt(contentW + 12)}" height="${fmt(boxH)}" rx="5" fill="${blockBg}"/>`);
        }
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + fontSize * 0.88, inColumn));
        if (props.isToggleable === true) {
          parts.push(`<text x="${fmt(contentX)}" y="${fmt(cursorY + fontSize * 0.88)}" font-family="${FONT_SANS}" font-size="${fmt(fontSize * 0.78)}" fill="${MUTED}">▸</text>`);
        }
        lines.forEach((line, idx) => {
          const lineSvg = renderWrappedLineSvg(line, contentX + toggleOffset, cursorY + idx * lineH + fontSize * 0.88, contentW - toggleOffset, align, FONT_SANS, fontSize, blockTextColor, true, false);
          if (lineSvg) parts.push(lineSvg);
        });
        cursorY += boxH + 6;
        break;
      }

      case "bulletListItem":
      case "numberedListItem":
      case "checkListItem":
      case "toggleListItem": {
        const fontSize = 15;
        const lineH = fontSize * 1.5;
        const checked = block.type === "checkListItem" && props.checked === true;
        const ink = checked ? MUTED : blockTextColor;
        const markerW = 24;
        const runs = inlineNodesToRuns(block.content, fontSize, ink, { strike: checked });
        const lines = runs.length ? wrapStyledRuns(runs, contentW - markerW, fontSize, 30) : [{ runs: [], width: 0, maxFontSize: fontSize }];
        const boxH = lines.length * lineH;
        if (blockBg) {
          parts.push(`<rect x="${fmt(contentX - 6)}" y="${fmt(cursorY - 1)}" width="${fmt(contentW + 12)}" height="${fmt(boxH + 2)}" rx="4" fill="${blockBg}"/>`);
        }
        const firstBaseline = cursorY + fontSize * 0.92;
        parts.push(renderBlockNumberTag(item.num, bx, firstBaseline, inColumn));
        if (block.type === "bulletListItem") {
          const bullet = BULLETS[item.depth % BULLETS.length];
          parts.push(`<text x="${fmt(contentX + 7)}" y="${fmt(firstBaseline)}" font-family="${FONT_SANS}" font-size="16" fill="${ink}" text-anchor="middle">${bullet}</text>`);
        } else if (block.type === "numberedListItem") {
          parts.push(`<text x="${fmt(contentX + 2)}" y="${fmt(firstBaseline)}" font-family="${FONT_SANS}" font-size="14" fill="${ink}">${item.listNumber}.</text>`);
        } else if (block.type === "toggleListItem") {
          parts.push(`<text x="${fmt(contentX + 4)}" y="${fmt(firstBaseline)}" font-family="${FONT_SANS}" font-size="14" fill="${MUTED}">▾</text>`);
        } else {
          const cbY = cursorY + 3;
          if (checked) {
            parts.push(
              `<rect x="${fmt(contentX + 2)}" y="${fmt(cbY)}" width="15" height="15" rx="3" fill="#2563eb"/>`,
              `<path d="M${fmt(contentX + 5.5)} ${fmt(cbY + 7.8)} L${fmt(contentX + 8.3)} ${fmt(cbY + 10.6)} L${fmt(contentX + 13.5)} ${fmt(cbY + 4.8)}" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
            );
          } else {
            parts.push(`<rect x="${fmt(contentX + 2)}" y="${fmt(cbY)}" width="15" height="15" rx="3" fill="#ffffff" stroke="#94a3b8" stroke-width="1.5"/>`);
          }
        }
        lines.forEach((line, idx) => {
          const lineSvg = renderWrappedLineSvg(line, contentX + markerW, cursorY + idx * lineH + fontSize * 0.92, contentW - markerW, align, FONT_SANS, fontSize, ink, false, false);
          if (lineSvg) parts.push(lineSvg);
        });
        cursorY += boxH + 5;
        break;
      }

      case "quote": {
        const fontSize = 15;
        const lineH = fontSize * 1.5;
        const runs = inlineNodesToRuns(block.content, fontSize, blockTextColor);
        const lines = runs.length ? wrapStyledRuns(runs, contentW - 18, fontSize, 30) : [{ runs: [], width: 0, maxFontSize: fontSize }];
        const boxH = lines.length * lineH + 4;
        if (blockBg) {
          parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(contentW)}" height="${fmt(boxH)}" rx="4" fill="${blockBg}"/>`);
        }
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + fontSize * 0.95, inColumn));
        parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY + 2)}" width="3" height="${fmt(boxH - 4)}" rx="1.5" fill="${blockTextColor}"/>`);
        lines.forEach((line, idx) => {
          const lineSvg = renderWrappedLineSvg(line, contentX + 14, cursorY + 2 + idx * lineH + fontSize * 0.92, contentW - 18, align, FONT_SANS, fontSize, blockTextColor, false, false);
          if (lineSvg) parts.push(lineSvg);
        });
        cursorY += boxH + 8;
        break;
      }

      case "callout": {
        const fontSize = 15;
        const lineH = fontSize * 1.5;
        const emoji = isEmojiIcon(props.emoji) ? (props.emoji as string) : DEFAULT_CALLOUT_EMOJI;
        const rawBg = typeof props.backgroundColor === "string" ? props.backgroundColor : "gray";
        const outlined = rawBg === "default";
        const fill = outlined ? "#ffffff" : (noteBgColor(rawBg) ?? "#f1f1ef");
        const stroke = outlined ? BORDER : "none";
        const runs = inlineNodesToRuns(block.content, fontSize, blockTextColor);
        const innerTextX = contentX + 42;
        const innerTextW = Math.max(60, contentW - 56);
        const lines = runs.length ? wrapStyledRuns(runs, innerTextW, fontSize, 30) : [{ runs: [], width: 0, maxFontSize: fontSize }];

        // Render callout body and nested children inside the callout box (matching public-note-view.tsx).
        const bodyH = lines.length * lineH;
        const childParts: string[] = [];
        let childY = cursorY + 12 + bodyH + (item.children.length ? 6 : 0);
        // Subtract one depth level so direct callout children align cleanly under the callout body.
        const childBaseX = innerTextX - Math.min(item.depth + 1, 4) * 18;
        const childBaseW = innerTextW + Math.min(item.depth + 1, 4) * 18;
        for (const child of item.children) {
          const res = renderIndexedItem(child, childBaseX, childY, childBaseW, true, state);
          if (res.svg) childParts.push(res.svg);
          childY += res.height;
          if (state.truncatedByHeight) break;
        }
        const totalBoxH = Math.max(bodyH + 24, childY - cursorY + 10);
        parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(contentW)}" height="${fmt(totalBoxH)}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${outlined ? "1.5" : "0"}"/>`);
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 12 + fontSize * 0.92, inColumn));
        parts.push(`<text x="${fmt(contentX + 14)}" y="${fmt(cursorY + 12 + fontSize * 0.95)}" font-family="${FONT_SANS}" font-size="18">${escapeXml(emoji, 16)}</text>`);
        lines.forEach((line, idx) => {
          const lineSvg = renderWrappedLineSvg(line, innerTextX, cursorY + 12 + idx * lineH + fontSize * 0.92, innerTextW, align, FONT_SANS, fontSize, blockTextColor, false, false);
          if (lineSvg) parts.push(lineSvg);
        });
        parts.push(...childParts);
        return { svg: parts.join(""), height: (cursorY + totalBoxH + 10) - y };
      }

      case "codeBlock": {
        const language = typeof props.language === "string" && props.language.trim() ? props.language.trim() : "";
        const rawCode = plainTextOfInline(block.content).replace(/\r\n?/g, "\n");
        const allLines = rawCode.split("\n");
        const shown = allLines.slice(0, MAX_CODE_LINES);
        const omitted = allLines.length - shown.length;
        const fontSize = 13;
        const lineH = fontSize * 1.45;
        const headerH = language ? 22 : 0;
        const boxH = 14 + headerH + (shown.length + (omitted > 0 ? 1 : 0)) * lineH + 10;
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 18, inColumn));
        parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(contentW)}" height="${fmt(boxH)}" rx="8" fill="#f6f8fa" stroke="${BORDER}" stroke-width="1"/>`);
        if (language) {
          parts.push(`<text x="${fmt(contentX + contentW - 12)}" y="${fmt(cursorY + 17)}" font-family="${FONT_SANS}" font-size="11.5" fill="${MUTED}" text-anchor="end">${escapeXml(cleanXmlText(language, 40))}</text>`);
        }
        const clipId = state.nextId();
        state.defs.push(`<clipPath id="${clipId}"><rect x="${fmt(contentX + 8)}" y="${fmt(cursorY + 4)}" width="${fmt(Math.max(20, contentW - 16))}" height="${fmt(Math.max(10, boxH - 8))}"/></clipPath>`);
        const codeLines: string[] = [];
        const startY = cursorY + 12 + headerH + fontSize * 0.9;
        for (let i = 0; i < shown.length; i++) {
          if (!state.budget.take()) break;
          if (!shown[i]) continue;
          codeLines.push(`<text x="${fmt(contentX + 14)}" y="${fmt(startY + i * lineH)}" font-family="${FONT_MONO}" font-size="${fontSize}" fill="#24292f" xml:space="preserve">${escapeXml(shown[i], 240)}</text>`);
        }
        if (omitted > 0) {
          codeLines.push(`<text x="${fmt(contentX + 14)}" y="${fmt(startY + shown.length * lineH)}" font-family="${FONT_SANS}" font-size="12" font-style="italic" fill="${MUTED}">… (+${omitted} more line${omitted === 1 ? "" : "s"})</text>`);
        }
        parts.push(`<g clip-path="url(#${clipId})">${codeLines.join("")}</g>`);
        cursorY += boxH + 10;
        break;
      }

      case "divider": {
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 12, inColumn));
        parts.push(`<line x1="${fmt(contentX)}" y1="${fmt(cursorY + 8)}" x2="${fmt(contentX + contentW)}" y2="${fmt(cursorY + 8)}" stroke="${BORDER}" stroke-width="1.5"/>`);
        cursorY += 18;
        break;
      }

      case "table": {
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 18, inColumn));
        const tbl = renderNoteTable(block, contentX, cursorY, contentW, state);
        if (tbl.svg) parts.push(tbl.svg);
        cursorY += tbl.height + 10;
        break;
      }

      case "tableOfContents": {
        const headings = state.tocHeadings.slice(0, 12);
        const minLevel = headings.reduce((m, h) => Math.min(m, h.level), 3);
        const lineH = 20;
        const boxH = 28 + Math.max(1, headings.length) * lineH + (state.tocHeadings.length > 12 ? 18 : 0);
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 18, inColumn));
        parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(contentW)}" height="${fmt(boxH)}" rx="6" fill="#f8fafc" stroke="${BORDER}" stroke-width="1"/>`);
        parts.push(`<text x="${fmt(contentX + 12)}" y="${fmt(cursorY + 19)}" font-family="${FONT_SANS}" font-size="12" font-weight="600" fill="${MUTED}">Table of Contents</text>`);
        if (!headings.length) {
          parts.push(`<text x="${fmt(contentX + 12)}" y="${fmt(cursorY + 39)}" font-family="${FONT_SANS}" font-size="13" font-style="italic" fill="${MUTED}">(No headings)</text>`);
        } else {
          headings.forEach((h, idx) => {
            const hx = contentX + 14 + (h.level - minLevel) * 16;
            const label = clipLabelToWidth(h.text, Math.max(40, contentW - 28 - (h.level - minLevel) * 16), 13);
            parts.push(`<text x="${fmt(hx)}" y="${fmt(cursorY + 39 + idx * lineH)}" font-family="${FONT_SANS}" font-size="13" fill="#334155" text-decoration="underline">${escapeXml(label)}</text>`);
          });
          if (state.tocHeadings.length > 12) {
            parts.push(`<text x="${fmt(contentX + 14)}" y="${fmt(cursorY + 39 + headings.length * lineH)}" font-family="${FONT_SANS}" font-size="12" fill="${MUTED}">… (+${state.tocHeadings.length - 12} more headings)</text>`);
          }
        }
        cursorY += boxH + 10;
        break;
      }

      case "mathBlock": {
        const latex = typeof props.latex === "string" ? props.latex : "";
        const display = formatMathDisplay(latex, 300) || "(empty equation)";
        const boxH = 48;
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 28, inColumn));
        parts.push(`<rect x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(contentW)}" height="${fmt(boxH)}" rx="6" fill="${blockBg ?? "#f8fafc"}" stroke="${BORDER}" stroke-width="1"/>`);
        parts.push(`<text x="${fmt(contentX + contentW / 2)}" y="${fmt(cursorY + 30)}" font-family="${FONT_SERIF}" font-size="17" font-style="italic" fill="${blockTextColor}" text-anchor="middle">${escapeXml(clipLabelToWidth(display, contentW - 28, 17))}</text>`);
        cursorY += boxH + 10;
        break;
      }

      case "image": {
        const name = typeof props.name === "string" && props.name.trim() ? props.name.trim() : "Image";
        const caption = typeof props.caption === "string" && props.caption.trim() ? props.caption.trim() : "";
        const asFile = props.showPreview === false;
        const cardW = asFile
          ? contentW
          : typeof props.previewWidth === "number" && Number.isFinite(props.previewWidth)
            ? Math.max(140, Math.min(contentW, props.previewWidth))
            : Math.min(contentW, 440);
        const photo = !asFile && typeof props.url === "string" ? state.asset?.(props.url) : undefined;
        const cardH = photo ? Math.min(480, cardW * photo.height / photo.width) : asFile ? 44 : 120;
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 22, inColumn));
        if (photo) {
          parts.push(`<image x="${fmt(contentX)}" y="${fmt(cursorY)}" width="${fmt(cardW)}" height="${fmt(cardH)}" preserveAspectRatio="xMinYMid meet" xlink:href="data:image/png;base64,${photo.base64}"/>`);
          cursorY += cardH + 10;
          if (caption) {
            parts.push(`<text x="${fmt(contentX)}" y="${fmt(cursorY + 9)}" font-family="${FONT_SANS}" font-size="12.5" fill="${MUTED}">${escapeXml(clipLabelToWidth(caption, contentW, 12.5))}</text>`);
            cursorY += 18;
          }
          break;
        }
        parts.push(renderPlaceholderCardSvg({
          x: contentX,
          y: cursorY,
          w: cardW,
          h: cardH,
          kind: asFile ? "file" : "image",
          title: `Image: ${name}`,
          subtitle: caption || undefined,
          radius: 8,
        }));
        cursorY += cardH + (caption && asFile ? 20 : 10);
        if (caption && asFile) {
          parts.push(`<text x="${fmt(contentX)}" y="${fmt(cursorY - 6)}" font-family="${FONT_SANS}" font-size="12.5" fill="${MUTED}">${escapeXml(clipLabelToWidth(caption, contentW, 12.5))}</text>`);
        }
        break;
      }

      case "file": {
        const name = typeof props.name === "string" && props.name.trim() ? props.name.trim() : "File";
        const caption = typeof props.caption === "string" && props.caption.trim() ? props.caption.trim() : "";
        const cardH = 44;
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 26, inColumn));
        parts.push(renderPlaceholderCardSvg({
          x: contentX,
          y: cursorY,
          w: contentW,
          h: cardH,
          kind: "file",
          title: `File: ${name}`,
          radius: 6,
        }));
        cursorY += cardH + 8;
        if (caption) {
          parts.push(`<text x="${fmt(contentX)}" y="${fmt(cursorY + 10)}" font-family="${FONT_SANS}" font-size="12.5" fill="${MUTED}">${escapeXml(clipLabelToWidth(caption, contentW, 12.5))}</text>`);
          cursorY += 18;
        }
        break;
      }

      case "whiteboard": {
        const pageId = typeof props.pageId === "string" ? props.pageId.trim() : "";
        const frameId = typeof props.frameId === "string" ? props.frameId.trim() : "";
        const meta = pageId ? state.embeddedWhiteboards?.get(pageId) : undefined;
        const frameName = meta && frameId ? meta.frames.get(frameId) : undefined;
        const title = meta?.title.trim()
          ? (frameName ? `Whiteboard: ${meta.title.trim()} — ${frameName}` : `Whiteboard: ${meta.title.trim()}`)
          : "Embedded Whiteboard";
        const cardH = 88;
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + 24, inColumn));
        parts.push(renderPlaceholderCardSvg({
          x: contentX,
          y: cursorY,
          w: Math.min(contentW, 520),
          h: cardH,
          kind: "whiteboard",
          title,
          radius: 8,
        }));
        cursorY += cardH + 10;
        break;
      }

      default: {
        // Paragraph (and graceful fallback for any unknown block type).
        const fontSize = 15;
        const lineH = fontSize * 1.52;
        const runs = inlineNodesToRuns(block.content, fontSize, blockTextColor);
        const lines = runs.length ? wrapStyledRuns(runs, contentW, fontSize, 40) : [{ runs: [], width: 0, maxFontSize: fontSize }];
        const boxH = lines.length * lineH;
        if (blockBg) {
          parts.push(`<rect x="${fmt(contentX - 6)}" y="${fmt(cursorY - 2)}" width="${fmt(contentW + 12)}" height="${fmt(boxH + 4)}" rx="4" fill="${blockBg}"/>`);
        }
        parts.push(renderBlockNumberTag(item.num, bx, cursorY + fontSize * 0.92, inColumn));
        lines.forEach((line, idx) => {
          const lineSvg = renderWrappedLineSvg(line, contentX, cursorY + idx * lineH + fontSize * 0.92, contentW, align, FONT_SANS, fontSize, blockTextColor, false, false);
          if (lineSvg) parts.push(lineSvg);
        });
        cursorY += boxH + 7;
        break;
      }
    }
  }

  for (const child of item.children) {
    if (child.maxNum < state.fromBlock) continue;
    const res = renderIndexedItem(child, x, cursorY, width, inColumn, state);
    if (res.svg) parts.push(res.svg);
    cursorY += res.height;
    if (state.truncatedByHeight) break;
  }

  return { svg: parts.join(""), height: cursorY - y };
}

function extractTocFromIndexed(items: readonly IndexedBlock[]): TocHeading[] {
  const headings: TocHeading[] = [];
  const walk = (list: readonly IndexedBlock[]) => {
    for (const item of list) {
      if (headings.length >= 200) return;
      if (item.kind === "columns") {
        for (const col of item.columns) walk(col.items);
        continue;
      }
      if (item.block.type === "heading") {
        const rawLevel = item.block.props?.level;
        const level = rawLevel === 2 ? 2 : rawLevel === 3 ? 3 : rawLevel === 1 || rawLevel === undefined ? 1 : null;
        if (level !== null) {
          const text = plainTextOfInline(item.block.content).trim();
          if (text) {
            const id = typeof item.block.id === "string" && item.block.id ? item.block.id : `b-${item.num}`;
            headings.push({ id, level, text });
          }
        }
      }
      walk(item.children);
    }
  };
  walk(items);
  return headings;
}

export function renderNoteSvg(page: AdapterPage, fromBlock?: number, asset?: AssetLookup): RenderedSvg | null {
  if (!Array.isArray(page.blocks)) return null;
  const startBlock = fromBlock === undefined ? 1 : fromBlock;
  if (typeof startBlock !== "number" || !Number.isSafeInteger(startBlock) || startBlock < 1) {
    return null;
  }

  const { items, totalBlocks } = indexBlocks(page.blocks);
  if (totalBlocks === 0) {
    if (startBlock > 1) return null;
  } else if (startBlock > totalBlocks) {
    return null;
  }

  const title = cleanXmlText((page.title || "Untitled").trim() || "Untitled", 200);
  const iconEmoji = isEmojiIcon(page.icon) ? page.icon : null;
  const state: RenderState = {
    asset,
    fromBlock: startBlock,
    maxY: NOTE_MAX_HEIGHT - FOOTER_HEIGHT - 16,
    defs: [],
    nextId: createIdGen("nf-nt"),
    budget: createSvgBudget(MAX_SVG_NODES),
    tocHeadings: extractTocFromIndexed(items),
    embeddedWhiteboards: page.embeddedWhiteboards,
    renderedCount: 0,
    lastRenderedBlock: 0,
    truncatedByHeight: false,
  };

  const parts: string[] = [];
  let cursorY = 30;

  // Document header: full title at block 1, compact continuation banner when starting mid-note.
  if (startBlock === 1) {
    const titlePrefix = iconEmoji ? `${iconEmoji} ` : "";
    const titleLines = wrapStyledRuns(
      [{ text: `${titlePrefix}${title}`, fontSize: 28, fontFamily: FONT_SANS, color: INK, bold: true }],
      CONTENT_WIDTH,
      28,
      3,
    );
    for (const line of titleLines) {
      const lineSvg = renderWrappedLineSvg(line, PAD_LEFT, cursorY + 26, CONTENT_WIDTH, "left", FONT_SANS, 28, INK, true, false);
      if (lineSvg) parts.push(lineSvg);
      cursorY += 36;
    }
    cursorY += 6;
    parts.push(`<line x1="${PAD_LEFT}" y1="${fmt(cursorY)}" x2="${NOTE_WIDTH - PAD_RIGHT}" y2="${fmt(cursorY)}" stroke="${BORDER}" stroke-width="1"/>`);
    cursorY += 18;
  } else {
    const headerTitle = clipLabelToWidth(`${iconEmoji ? `${iconEmoji} ` : ""}${title}`, CONTENT_WIDTH - 220, 15);
    parts.push(`<rect x="0" y="0" width="${NOTE_WIDTH}" height="46" fill="#f8fafc"/>`);
    parts.push(`<line x1="0" y1="46" x2="${NOTE_WIDTH}" y2="46" stroke="${BORDER}" stroke-width="1"/>`);
    parts.push(`<text x="${PAD_LEFT}" y="29" font-family="${FONT_SANS}" font-size="15" font-weight="600" fill="${INK}">${escapeXml(headerTitle)}</text>`);
    parts.push(`<text x="${NOTE_WIDTH - PAD_RIGHT}" y="29" font-family="${FONT_MONO}" font-size="12" fill="${MUTED}" text-anchor="end">from block [${startBlock}] of ${totalBlocks}</text>`);
    cursorY = 64;
  }

  if (totalBlocks === 0) {
    parts.push(`<text x="${PAD_LEFT}" y="${fmt(cursorY + 20)}" font-family="${FONT_SANS}" font-size="15" font-style="italic" fill="${MUTED}">(Empty note)</text>`);
    cursorY += 48;
  } else {
    for (const item of items) {
      if (item.maxNum < startBlock) continue;
      const res = renderIndexedItem(item, PAD_LEFT, cursorY, CONTENT_WIDTH, false, state);
      if (res.svg) parts.push(res.svg);
      cursorY += res.height;
      if (state.truncatedByHeight) break;
    }
  }

  const hasMore = totalBlocks > 0 && state.lastRenderedBlock < totalBlocks;
  const finalH = Math.max(
    NOTE_MIN_HEIGHT,
    Math.min(NOTE_MAX_HEIGHT, Math.ceil(cursorY + (hasMore ? FOOTER_HEIGHT + 12 : 28))),
  );

  // Clip body above footer so a single tall block (e.g., long code block) never collides with the continuation bar.
  const bodyClipId = state.nextId();
  const bodyMaxY = hasMore ? finalH - FOOTER_HEIGHT : finalH;
  state.defs.push(`<clipPath id="${bodyClipId}"><rect x="0" y="0" width="${NOTE_WIDTH}" height="${bodyMaxY}"/></clipPath>`);

  const footer = hasMore
    ? `<rect x="0" y="${finalH - FOOTER_HEIGHT}" width="${NOTE_WIDTH}" height="${FOOTER_HEIGHT}" fill="#f8fafc"/>`
      + `<line x1="0" y1="${finalH - FOOTER_HEIGHT}" x2="${NOTE_WIDTH}" y2="${finalH - FOOTER_HEIGHT}" stroke="${BORDER}" stroke-width="1"/>`
      + `<text x="${PAD_LEFT}" y="${finalH - 13}" font-family="${FONT_MONO}" font-size="12" fill="${MUTED}">Showing blocks [${startBlock}]–[${state.lastRenderedBlock}] of ${totalBlocks} · Continue with fromBlock: ${state.lastRenderedBlock + 1}</text>`
    : "";

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${NOTE_WIDTH}" height="${finalH}" viewBox="0 0 ${NOTE_WIDTH} ${finalH}">`,
    state.defs.length ? `<defs>${state.defs.join("")}</defs>` : "",
    `<rect x="0" y="0" width="${NOTE_WIDTH}" height="${finalH}" fill="#ffffff"/>`,
    `<g clip-path="url(#${bodyClipId})">${parts.join("")}</g>`,
    footer,
    `</svg>`,
  ].join("");

  return { svg, width: NOTE_WIDTH, height: finalH };
}
