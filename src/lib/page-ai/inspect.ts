import { COLUMN, COLUMN_LIST } from "@/lib/note-columns";
import { MAX_NOTE_BLOCK_DEPTH } from "@/lib/note-document";
import { blocksToMarkdown, type NoteBlock } from "@/lib/note-markdown";
import { normalizeDeck, SLIDE_HEIGHT, SLIDE_WIDTH, type SlideElement } from "@/lib/slides/model";
import type { RichBlock } from "@/lib/slides/rich-text";
import { storedToScene, type WhiteboardElement } from "@/lib/whiteboard/scene";
import { AdapterError, MAX_READ_CHARS, MAX_READ_IDS, type AdapterPage } from "./adapter";
import { clipWithEllipsis, safeSlice, safeStart } from "./clip";
import { toTableModel } from "./note-table";
import { PageEditError } from "./note-schema";

// Keep the same depth-first numbering as blocksToMarkdown/flattenBlocks. A code
// block can itself contain a line starting with "[n]", so never parse the text
// to locate block boundaries. Columns are containers and don't get a number.
type IndexedBlock = { block: NoteBlock; depth: number; column?: { index: number; width?: unknown } };
function indexNote(blocks: unknown) {
  const entries: IndexedBlock[] = [];
  function walk(nodes: unknown, depth: number, column?: IndexedBlock["column"]) {
    if (!Array.isArray(nodes) || depth > MAX_NOTE_BLOCK_DEPTH) return;
    for (const [index, block] of (nodes as NoteBlock[]).entries()) {
      if (!block || typeof block !== "object") continue;
      if (block.type === COLUMN_LIST) walk(block.children, depth);
      else if (block.type === COLUMN) walk(block.children, depth, { index: index + 1, width: block.props?.width });
      else {
        entries.push({ block, depth, column });
        walk(block.children, depth + 1, column);
      }
    }
  }
  walk(blocks, 0);
  return entries;
}

function focusedBlockIds(entries: IndexedBlock[], ids: readonly string[]) {
  const byId = new Map(entries.map(({ block }, i) => [block.id, i + 1]));
  return ids.map((id) => byId.get(id) ?? (/^\d+$/.test(id) ? Number(id) : 0)).filter(n => n > 0 && n <= entries.length);
}

export function readNoteWindow(page: AdapterPage) {
  const entries = indexNote(page.blocks);
  const header = `# ${page.title}\n\n`;
  const cache = new Map<number, string>();
  function lineAt(n: number) {
    const cached = cache.get(n);
    if (cached !== undefined) return cached;
    const { block, depth } = entries[n - 1];
    const line = blocksToMarkdown([{ ...block, children: [] }], depth, { n: n - 1 }, { whiteboards: page.embeddedWhiteboards });
    cache.set(n, line);
    return line;
  }
  let first = page.fromBlock ?? 1;
  if (first > Math.max(1, entries.length)) throw new AdapterError(`fromBlock is past the end of this note (${entries.length} blocks).`);
  if (!entries.length && page.fromChar) throw new AdapterError("This note is empty.");
  if (page.fromBlock == null && page.focusIds?.length) {
    // A selection is a hint, not a pagination cursor. Return all the
    // context when it fits, even if the selected blocks are out of order.
    const focus = [...new Set(focusedBlockIds(entries, page.focusIds))].sort((a, b) => a - b);
    let full = header;
    for (let n = 1; n <= entries.length && full.length <= MAX_READ_CHARS; n++) {
      full += (n > 1 ? "\n" : "") + lineAt(n);
    }
    if (full.length <= MAX_READ_CHARS) return full;
    if (focus.length > 1) {
      const intro = header + "[Selected block excerpts only. Other blocks omitted. Use fromBlock: 1 for the full note or the block number for a longer excerpt.]\n";
      const perBlock = Math.floor((MAX_READ_CHARS - intro.length) / focus.length) - 1;
      return intro + focus.map(n => clipWithEllipsis(lineAt(n), perBlock)).join("\n");
    }
    first = focus[0] ?? 1;
  }
  let text = header;
  if (first > 1) text += `[Earlier blocks 1–${first - 1} omitted. Use fromBlock: 1 to start at the beginning.]\n`;
  for (let n = first; n <= entries.length; n++) {
    const line = lineAt(n);
    const offset = n === first ? page.fromChar ?? 0 : 0;
    if (offset && offset >= line.length) throw new AdapterError(`fromChar is past the end of block ${n}. Read it from the start.`);
    const start = safeStart(line, offset);
    const chunk = line.slice(start);
    const prefix = start ? `[${n}] (continued) ` : n === first ? "" : "\n";
    if (text.length + prefix.length + chunk.length <= MAX_READ_CHARS - (n === entries.length ? 0 : 160)) {
      text += prefix + chunk;
      continue;
    }
    // Prefer a complete block in the next window. A single block can be up
    // to 1 MiB, so support a cursor inside it as well.
    const part = n === first ? safeSlice(chunk, MAX_READ_CHARS - text.length - prefix.length - 160) : "";
    if (part) text += prefix + part;
    const next = part ? `, fromChar: ${start + part.length}` : "";
    return `${text}\n\n[Truncated: call read_note again with fromBlock: ${n}${next} to continue. Last block: ${entries.length}.]`;
  }
  return text;
}

// Whitelist fields instead of serializing editor objects. In particular, no
// file URLs, source paths, model prompts, hidden scene data or undo payloads.
function lines(header: string, rows: Iterable<unknown>, budget: number) {
  let text = header;
  let count = 0;
  for (const row of rows) {
    const line = JSON.stringify(row);
    if (++count > MAX_READ_IDS || text.length + line.length + 1 > budget) {
      if (count === 1) text += "\n" + clipWithEllipsis(line, Math.max(0, budget - text.length - 55));
      return clipWithEllipsis(text + "\n[More detail omitted. Focus fewer IDs.]", budget);
    }
    text += "\n" + line;
  }
  return count ? text : "";
}

function runStyles(content: unknown, nested = false): unknown[] | undefined {
  if (!Array.isArray(content)) return;
  return content.slice(0, 24).map(item => ({
    type: item?.type, length: typeof item?.text === "string" ? item.text.length : undefined,
    ...(item?.styles && Object.keys(item.styles).length ? { styles: item.styles } : {}),
    ...(item?.type === "link" && !nested ? { runs: runStyles(item.content, true) } : {}),
  }));
}

function tableDetails(block: NoteBlock, n: number) {
  try {
    const { grid, headerRows, headerCols, rowCount, colCount, columnWidths } = toTableModel(block.content, n);
    const cells = [];
    for (const row of grid) {
      for (const { cell, isOrigin } of row) {
        if (!isOrigin) continue;
        const { originRow, originCol, rowspan, colspan, props, content } = cell;
        const marked = content.some(run => run.type !== "text" || Object.keys(run.styles).length > 0);
        if (rowspan === 1 && colspan === 1 && !marked && props.backgroundColor === "default" &&
            props.textColor === "default" && props.textAlignment === "left") continue;
        if (cells.length === 20) return { rowCount, colCount, headerRows, headerCols, columnWidths, cells, moreCells: true };
        cells.push({ row: originRow + 1, col: originCol + 1, rowspan, colspan, ...props, runs: marked ? runStyles(content) : undefined });
      }
    }
    return { rowCount, colCount, headerRows, headerCols, columnWidths, cells };
  } catch (error) {
    if (error instanceof PageEditError) return { warning: error.message };
    throw error;
  }
}

export function inspectNote(page: AdapterPage, budget: number) {
  const entries = indexNote(page.blocks);
  const focus = focusedBlockIds(entries, page.focusIds ?? []);
  const indices = focus.length ? focus : entries.slice((page.fromBlock ?? 1) - 1, (page.fromBlock ?? 1) + 3).map((_, i) => (page.fromBlock ?? 1) + i);
  return lines("Block properties (numbers match the Markdown):", indices.map(n => {
    const { block, column, depth } = entries[n - 1];
    const props = { ...block.props };
    delete props.url;
    delete props.latex;
    const table = block.type === "table" ? tableDetails(block, n) : undefined;
    const inline = Array.isArray(block.content) ? block.content : [];
    return {
      block: n, type: block.type, depth, column, props, table,
      ...(inline.length ? { runs: runStyles(inline), moreRuns: inline.length > 24 } : {}),
    };
  }), budget);
}

function shapeFacts(el: WhiteboardElement, layer: number) {
  const { id, type, x, y, width, height, angle, frameId, groupIds, locked, strokeColor, backgroundColor,
    fillStyle, strokeWidth, strokeStyle, roughness, opacity, fontSize, textAlign, containerId, startArrowhead, endArrowhead } = el;
  return {
    id, type, x, y, width, height, layer, degrees: typeof angle === "number" ? Number((angle * 180 / Math.PI).toFixed(3)) : 0,
    ...(type === "rectangle" || type === "diamond" ? { rounded: !!el.roundness } : {}),
    frameId, groupIds, locked, strokeColor, backgroundColor, fillStyle, strokeWidth, strokeStyle, roughness,
    opacity, fontSize, textAlign, containerId, startArrowhead, endArrowhead,
    ...(el.type === "freedraw" ? { strokeOptions: el.strokeOptions, simulatePressure: el.simulatePressure } : {}),
    ...(Array.isArray(el.points) ? { points: el.points.length, first: el.points[0], last: el.points.at(-1) } : {}),
  };
}

export function inspectWhiteboard(page: AdapterPage, budget: number) {
  const { elements } = storedToScene(page.data);
  const focus = new Set(page.focusIds);
  function* selected() {
    // Explicit targets first, then members and bound labels. Keep real layer
    // indices even when the reading order elsewhere is geometric.
    for (const [i, el] of elements.entries()) {
      if (!focus.size || focus.has(el.id)) yield shapeFacts(el, i + 1);
    }
    if (!focus.size) return;
    for (const [i, el] of elements.entries()) {
      if (!focus.has(el.id) && (focus.has(String(el.frameId ?? "")) || focus.has(String(el.containerId ?? "")))) yield shapeFacts(el, i + 1);
    }
  }
  return lines("Exact element geometry (px before rotation, layers back to front):", selected(), budget);
}

function slideSpans(blocks: RichBlock[]) {
  const spans: object[] = [];
  let paragraph = 0;
  function visit(content: RichBlock[]) {
    for (const node of content) {
      if (spans.length >= 16) return;
      if (node.type === "bullet_list" || node.type === "ordered_list") {
        for (const item of node.content) visit(item.content);
      } else if (node.type === "paragraph") {
        paragraph++;
        if (node.attrs?.align) spans.push({ paragraph, align: node.attrs.align });
        for (const run of node.content ?? []) {
          if (spans.length >= 16) return;
          if (run.type !== "text" || !run.marks?.length) continue;
          const marks = run.marks.map(mark => mark.type === "color" || mark.type === "size" ? mark.attrs : mark.type);
          spans.push({ paragraph, text: clipWithEllipsis(run.text, 80), marks });
        }
      }
    }
  }
  visit(blocks);
  return spans.length ? spans : undefined;
}

function slideFacts(slideId: string, el: SlideElement, layer: number) {
  const { id, type, x, y, w, h, rotation, opacity, group, role } = el;
  const box = { slideId, id, type, x, y, w, h, rotation, opacity, group, role, layer };
  switch (el.type) {
    case "text": return { ...box, style: el.style, fill: el.fill, autoHeight: el.autoHeight, spans: slideSpans(el.doc.content) };
    case "shape": return { ...box, shape: el.shape, style: el.style, fill: el.fill, stroke: el.stroke, strokeWidth: el.strokeWidth, dash: el.dash, spans: slideSpans(el.doc.content) };
    case "line": return { ...box, stroke: el.stroke, strokeWidth: el.strokeWidth, dash: el.dash, start: el.start, end: el.end, flipH: el.flipH, flipV: el.flipV };
    case "image": return { ...box, fit: el.fit, radius: el.radius, empty: !el.src };
    case "table": return { ...box, rows: el.rows.length, cols: el.cols, header: el.header, style: el.style };
    case "whiteboard": return { ...box, pageId: el.pageId, frameId: el.frameId, sourceVersion: el.sourceVersion };
  }
}

export function inspectSlides(page: AdapterPage, budget: number) {
  const { slides } = normalizeDeck(page.data);
  const focus = new Set(page.focusIds);
  function* selected() {
    for (const slide of slides) {
      for (const [i, el] of slide.elements.entries()) {
        if (focus.has(el.id)) yield slideFacts(slide.id, el, i + 1);
      }
    }
    for (const [index, slide] of slides.entries()) {
      if (focus.size ? !focus.has(slide.id) : index < (page.fromSlide ?? 1) - 1) continue;
      for (const [i, el] of slide.elements.entries()) {
        if (!focus.has(el.id)) yield slideFacts(slide.id, el, i + 1);
      }
    }
  }
  return lines(`Exact element geometry (${SLIDE_WIDTH}×${SLIDE_HEIGHT} px, rotation in degrees, layers back to front):`, selected(), budget);
}
