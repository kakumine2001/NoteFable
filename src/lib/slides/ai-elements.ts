import { MAX_SLIDE_ELEMENTS } from "@/lib/canvas-document";
import { isNoteImageUrl, parseNoteFileUrl } from "@/lib/note-file-keys";
import { requireFields, SlidesEditError } from "@/lib/slides/ai-edit-error";
import { formatSlideSpans, styleSlideElement } from "@/lib/slides/ai-element-style";
import { boxesOverlap, contentBox, describeFitProblems, FIT_TOLERANCE, measureRichDocHeight } from "@/lib/slides/ai-fit";
import { createImageElement, createLineElement, createShapeElement, createTableElement, createTextElement, createWhiteboardElement } from "@/lib/slides/factory";
import { alignElements, distributeElements, expandGroups, rotatedBounds, selectionUnits, type Box } from "@/lib/slides/geometry";
import {
  newId, SHAPE_KINDS, SLIDE_HEIGHT, SLIDE_WIDTH,
  type ImageElement, type ShapeElement, type ShapeKind, type Slide, type SlideElement, type TableElement, type TextElement,
} from "@/lib/slides/model";
import { addElements, cloneElements, deleteElements, groupElements, reorderElements, ungroupElements } from "@/lib/slides/ops";
import { isRichDocEmpty, type RichDoc } from "@/lib/slides/rich-text";

export const ADD_ELEMENT_TYPES = ["text", "shape", "line", "image", "table", "whiteboard"] as const;
// Only the server adapter can provide rendered, owned board assets. A JSON
// tool argument cannot forge a symbol or inject a file path.
export const RESOLVED_FRAME = Symbol("resolved whiteboard frame");
export type SlideFrameAsset = Parameters<typeof createWhiteboardElement>[0];
export const ELEMENT_ACTIONS = [
  "front", "back", "forward", "backward", "group", "ungroup",
  "left", "hcenter", "right", "top", "vcenter", "bottom", "distribute_x", "distribute_y", "move", "duplicate", "delete",
] as const;
const geometryFields = ["x", "y", "w", "h", "rotation", "opacity"] as const;
const tableFields = ["rows", "rowCount", "columnCount", "cols", "cells"] as const;
export const ELEMENT_PATCH_FIELDS = [...geometryFields, ...tableFields, "style", "shape", "spans", "alt", "boardId", "frameId"] as const;

type Input = Record<string, unknown> & { [RESOLVED_FRAME]?: SlideFrameAsset };
const given = (value: unknown) => value != null && !(Array.isArray(value) && !value.length) &&
  !(typeof value === "string" && !value.trim());

function numberInRange(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new SlidesEditError(`${name} must be a number in ${min}…${max}.`);
  }
  return value;
}

function count(value: unknown, name: string, max: number) {
  const n = numberInRange(value, name, 1, max);
  if (!Number.isInteger(n)) throw new SlidesEditError(`${name} must be an integer.`);
  return n;
}

function cellText(text: unknown) {
  if (typeof text !== "string" || text.length > 2000) throw new SlidesEditError("Table cells must be plain strings of at most 2000 characters.");
  return { text };
}

// rows は表全体、cells は一部だけ。サイズだけを変える場合はインスペクターと同じく左上を残す。
function editTable(before: TableElement | undefined, input: Input) {
  const { cells, rowCount, columnCount } = input;
  const rows = given(input.rows) ? input.rows : null;
  const cols = given(input.cols) ? input.cols : null;
  if (rows != null && (!Array.isArray(rows) || !Array.isArray(rows[0]) || !rows[0].length || rows.length > 50 || rows[0].length > 20)) {
    throw new SlidesEditError("rows must be a nonempty rectangular table (at most 50 rows and 20 columns).");
  }
  const height = count(rowCount ?? rows?.length ?? before?.rows.length ?? 3, "rowCount", 50);
  const width = count(columnCount ?? rows?.[0].length ?? before?.cols.length ?? 3, "columnCount", 20);
  if (rows && (rows.length !== height || rows.some((row) => !Array.isArray(row) || row.length !== width))) {
    throw new SlidesEditError("All rows must have the same width and match the requested table dimensions.");
  }
  if (cols != null && (!Array.isArray(cols) || cols.length !== width)) throw new SlidesEditError("cols needs one width weight per column.");
  const table = before ?? createTableElement(height, width);
  const nextRows = Array.from({ length: height }, (_, r) => ({
    cells: Array.from({ length: width }, (_, c) => rows ? cellText(rows[r][c]) : table.rows[r]?.cells[c] ?? { text: "" }),
  }));
  if (cells != null) {
    if (!Array.isArray(cells) || cells.length > width * height) throw new SlidesEditError("cells must contain at most one update per cell.");
    const seen = new Set<number>();
    for (const cell of cells) {
      requireFields(cell, ["row", "column", "text"], "cell");
      const row = count(cell.row, "row", height) - 1;
      const col = count(cell.column, "column", width) - 1;
      const key = row * width + col;
      if (seen.has(key)) throw new SlidesEditError("Duplicate table cell update.");
      seen.add(key);
      nextRows[row].cells[col] = cellText(cell.text);
    }
  }
  const weights = Array.from({ length: width }, (_, i) => cols ? numberInRange(cols[i], "cols", 0.05, 20) : table.cols[i] ?? 1);
  const h = height === table.rows.length ? table.h : Math.max(40, table.h * height / table.rows.length);
  return { ...table, rows: nextRows, cols: weights, h };
}

function checkTableSize(table: TableElement) {
  // 表の文字はセル内で折り返す。各行で一番高いセルに合わせ、上下の余白も含める。
  const total = table.cols.reduce((sum, n) => sum + n, 0);
  const size = table.style.size;
  let needed = 0;
  for (const row of table.rows) {
    let maxLines = 1;
    for (const [i, cell] of row.cells.entries()) {
      const inner = table.w * table.cols[i] / total - 30;
      if (inner < 0 || (cell.text && inner < size * 0.5)) throw new SlidesEditError("A table column is too narrow. Increase w or adjust cols.");
      let lines = 0;
      for (const line of cell.text.split("\n")) {
        let units = 0;
        for (const ch of line) units += ch.codePointAt(0)! > 0x2e7f ? 1.85 : 1;
        lines += Math.max(1, Math.ceil(units * size * 0.56 / Math.max(1, inner)));
      }
      maxLines = Math.max(maxLines, lines);
    }
    needed += Math.ceil(maxLines * size * 1.32 + 18);
  }
  if (needed > table.h * FIT_TOLERANCE) throw new SlidesEditError(`Table text overflows its box. Increase h to about ${needed}px, widen the table or reduce size.`);
}

export function sameImageFile(a: string, b: string): boolean {
  if (a === b) return true;
  const left = parseNoteFileUrl(a);
  const right = parseNoteFileUrl(b);
  return !!left && left !== "empty" && !!right && right !== "empty" && left.path === right.path;
}

function replaceImage(image: ImageElement, body: string | null, prompt: string | null, alt: unknown): ImageElement {
  body = body?.trim() || null;
  const result = { ...image };
  if (body && prompt) throw new SlidesEditError("Specify one chat image or imagePrompt.");
  if (body) {
    // この時点で添付ファイルは slides-adapter が現在のチャットから安全に解決している。
    const match = /^!\[([^\]\n]*)\]\((\/api\/pages\/files\?[^\s)]*)\)$/.exec(body.trim());
    if (!match || !isNoteImageUrl(match[2])) throw new SlidesEditError("Image body must be a single ![caption](attachment:ID) line.");
    if (!sameImageFile(image.src, match[2])) delete result.generated;
    delete result.pendingImagePrompt;
    result.src = match[2];
    result.alt = match[1];
  } else if (prompt) {
    if (result.src) throw new SlidesEditError("imagePrompt needs an empty image. Use delete_element and add_element to replace a filled image with a pending one.");
    result.pendingImagePrompt = prompt;
  }
  if (alt != null && typeof alt !== "string") throw new SlidesEditError("alt must be a string.");
  result.alt = alt ?? result.alt;
  if (result.alt.length > 500) throw new SlidesEditError("Image alt must be at most 500 characters.");
  return result;
}

function elementWithGeometry(element: SlideElement, input: Input): SlideElement {
  const next = { ...element };
  for (const key of geometryFields) {
    const value = input[key];
    if (value == null) continue;
    if (key === "rotation") {
      if (element.type === "line") throw new SlidesEditError("Lines use flipH and flipV instead of rotation.");
      next.rotation = numberInRange(value, key, -360, 360);
    } else if (key === "opacity") {
      next.opacity = numberInRange(value, key, 0.05, 1);
      if (next.opacity === 1) delete next.opacity;
    } else {
      const horizontal = key === "x" || key === "w";
      const dimension = key === "w" || key === "h";
      const limit = horizontal ? SLIDE_WIDTH : SLIDE_HEIGHT;
      next[key] = numberInRange(value, key, dimension ? (element.type === "line" ? 0 : 1) : -limit, limit);
      if (next.type === "text" && key === "h") next.autoHeight = false;
    }
  }
  if (next.type === "line" && !next.w && !next.h) throw new SlidesEditError("A line needs nonzero w or h.");
  return next;
}

function checkBox(box: Box, id: string) {
  if (box.x < -0.01 || box.y < -0.01 || box.x + box.w > SLIDE_WIDTH + 0.01 || box.y + box.h > SLIDE_HEIGHT + 0.01) {
    throw new SlidesEditError(`Element "${id}" overflows slide bounds. Keep its rotated bounds inside 1920×1080.`);
  }
}

function fitText(element: TextElement | ShapeElement) {
  if (isRichDocEmpty(element.doc)) return element;
  const { requiredHeight, innerHeight } = measureRichDocHeight(element.doc, element);
  const tooNarrow = element.w < 32 + element.style.size * 0.5;
  if (tooNarrow || requiredHeight > innerHeight * FIT_TOLERANCE) {
    if (element.type === "text" && element.autoHeight && !tooNarrow) {
      const h = Math.ceil(requiredHeight + 24);
      if (h > SLIDE_HEIGHT - Math.max(0, element.y) - 24) throw new SlidesEditError(`Text overflows slide bounds for element "${element.id}". Shorten it or move it up.`);
      return { ...element, h: Math.max(element.h, h) };
    }
    throw new SlidesEditError(`Text overflows ${element.type === "shape" ? "shape element" : "text box"} "${element.id}". Enlarge it or shorten the text.`);
  }
  return element;
}

export function editSlideElement(
  before: SlideElement | undefined, input: Input, body: string | null, prompt: string | null,
  rewrite: (element: TextElement | ShapeElement, body: string) => RichDoc,
): SlideElement {
  const type = before?.type ?? input.elementType;
  if (!before && !ADD_ELEMENT_TYPES.some((name) => name === type)) throw new SlidesEditError("add_element requires elementType text, shape, line, image, whiteboard or table.");
  const frame = input[RESOLVED_FRAME];
  if ((given(input.boardId) || given(input.frameId)) && (!frame || type !== "whiteboard")) {
    throw new SlidesEditError("Only a verified whiteboard element accepts boardId and frameId.");
  }
  if (before && given(input.elementType) && input.elementType !== type) throw new SlidesEditError("elementType does not match the existing element.");
  const tableEdit = tableFields.some((key) => given(input[key]));
  const patch = ELEMENT_PATCH_FIELDS.some((key) => given(input[key]));
  if (before && !patch && body === null && !prompt) throw new SlidesEditError("update_element requires body text, an image, geometry, style, spans or table changes.");
  if (tableEdit && type !== "table") throw new SlidesEditError("Only a table accepts rows, cells, cols or table dimensions.");
  if (type !== "image" && (prompt || given(input.alt))) throw new SlidesEditError("Only an image accepts imagePrompt or alt.");
  if (type !== "text" && type !== "shape" && given(input.spans)) throw new SlidesEditError("Only text and shape elements accept spans.");
  if (type !== "text" && type !== "shape" && type !== "image" && body?.trim()) throw new SlidesEditError(`A ${type} cannot take body text. For tables use rows or cells.`);
  if (given(input.shape) && (type !== "shape" || !SHAPE_KINDS.some((name) => name === input.shape))) throw new SlidesEditError("shape must be a supported shape kind on a shape element.");
  const shape = given(input.shape) ? input.shape as ShapeKind : null;
  let element = before;
  if (!element) {
    switch (type) {
      case "text": element = createTextElement(); break;
      case "shape": element = createShapeElement(shape ?? "rect"); break;
      case "line": element = createLineElement(); break;
      case "whiteboard":
        if (!frame) throw new SlidesEditError("A whiteboard snapshot needs an owned boardId.");
        element = createWhiteboardElement(frame);
        break;
      case "image":
        if (!body?.trim() && !prompt) throw new SlidesEditError("An image needs a body image line or imagePrompt.");
        element = createImageElement("", 0, 0);
        break;
      case "table": element = editTable(undefined, input); break;
      default: throw new SlidesEditError("Unknown element type.");
    }
  } else if (element.type === "table" && tableEdit) element = editTable(element, input);
  else if (element.type === "whiteboard" && frame) {
    const { src, frameId, frameName, pageId, sourceVersion } = createWhiteboardElement(frame);
    element = { ...element, src, frameId, frameName, pageId, sourceVersion };
  }

  if (element.type === "shape" && shape) element = { ...element, shape };
  if (element.type === "image") element = replaceImage(element, body, prompt, !given(input.alt) && patch ? null : input.alt);
  const rewriteBody = body !== null && (body.trim() !== "" || !patch);
  if ((element.type === "text" || element.type === "shape") && rewriteBody) {
    element = { ...element, doc: rewrite(element, body) };
  }
  element = styleSlideElement(elementWithGeometry(element, input), input.style);
  // 既存要素を移動・着色するだけで、元の箱のサイズを勝手に変えない。
  const resized = !before || before.w !== element.w || before.h !== element.h;
  if (element.type === "text" || element.type === "shape") {
    if (input.spans != null) element = { ...element, doc: formatSlideSpans(element.doc, input.spans) };
    const metricsChanged = (before?.type === "text" || before?.type === "shape") && (
      before.style.size !== element.style.size || before.style.lineHeight !== element.style.lineHeight ||
      (before.type === "text" && element.type === "text" && before.autoHeight !== element.autoHeight) ||
      (!before.fill && element.fill)
    );
    const changedSize = Array.isArray(input.spans) && input.spans.some((s) => s.property === "size");
    if (resized || rewriteBody || metricsChanged || changedSize) element = fitText(element);
  } else if (element.type === "table" && (resized || tableEdit || (before?.type === "table" && before.style.size !== element.style.size))) {
    checkTableSize(element);
  }
  if (!before || geometryFields.some((key) => key !== "opacity" && before[key] !== element[key])) checkBox(rotatedBounds(element), element.id);
  return element;
}

// 文字の実占有範囲を要素の中心で回転し、表と同じ矩形として重なりを調べる。
// 文字のない図形は従来どおり背景にできる。文字入りの図形では文字だけを守る。
function projectedContent(slide: Slide, checkIds?: Set<string>) {
  const boxes = new Map<string, Box>();
  for (const el of slide.elements) {
    if (el.type !== "table" && el.type !== "text" && el.type !== "shape") continue;
    if (el.type !== "table" && isRichDocEmpty(el.doc)) continue;
    const box = el.type === "table" ? el : contentBox(el.type === "shape" ? { ...el, type: "text", autoHeight: false } : el);
    // Text-fit includes a small tolerance for estimated font metrics. Do
    // not let that same margin alone push a valid box past the slide edge.
    if (el.type !== "table" && box.h > el.h && box.h - 24 <= (el.h - 24) * FIT_TOLERANCE) {
      box.h = el.h;
      box.y = el.y;
    }
    const theta = el.rotation * Math.PI / 180;
    const dx = box.x + box.w / 2 - (el.x + el.w / 2);
    const dy = box.y + box.h / 2 - (el.y + el.h / 2);
    const bounds = rotatedBounds({
      x: el.x + el.w / 2 + dx * Math.cos(theta) - dy * Math.sin(theta) - box.w / 2,
      y: el.y + el.h / 2 + dx * Math.sin(theta) + dy * Math.cos(theta) - box.h / 2,
      w: box.w, h: box.h, rotation: el.rotation,
    });
    if (checkIds?.has(el.id)) checkBox(bounds, el.id);
    boxes.set(el.id, bounds);
  }
  return boxes;
}

export function checkElementLayout(before: Slide, after: Slide, changed: Set<string>) {
  if (!changed.size) return;
  const boxes = projectedContent(after, changed);
  const prior = projectedContent(before);
  for (const id of changed) {
    const box = boxes.get(id);
    if (!box) continue;
    for (const [other, otherBox] of boxes) {
      if (id === other || !boxesOverlap(box, otherBox)) continue;
      const a = prior.get(id);
      const b = prior.get(other);
      if (a && b && boxesOverlap(a, b)) continue;
      const problem = describeFitProblems([{ kind: "overlap", a: { id }, b: { id: other } }]);
      throw new SlidesEditError(`The edit would leave text on top of other text: ${problem}. Move or resize the elements first.`);
    }
  }
}

export function appendElements(slide: Slide, elements: SlideElement[]): Slide {
  if (slide.elements.length + elements.length > MAX_SLIDE_ELEMENTS) throw new SlidesEditError(`Slide exceeds the maximum of ${MAX_SLIDE_ELEMENTS} elements.`);
  return addElements(slide, elements);
}

export function arrangeSlideElements(source: Slide, destination: Slide, ids: Set<string>, input: Input) {
  const selection = expandGroups(source.elements, ids);
  const units = selectionUnits(source.elements, selection);
  const action = input.action;
  let next = source;
  let target = destination;
  let added: SlideElement[] = [];
  const transfer = action === "move" || action === "duplicate";
  if (!transfer && (given(input.toSlideId) || given(input.offset))) throw new SlidesEditError("Only move and duplicate use toSlideId or offset.");
  switch (action) {
    case "group":
      if (units.length < 2) throw new SlidesEditError("Grouping requires at least two independent selections.");
      next = groupElements(source, selection).slide;
      break;
    case "ungroup":
      if (!units.some((unit) => unit[0].group)) throw new SlidesEditError("No selected elements are grouped.");
      next = ungroupElements(source, selection);
      break;
    case "front": case "back": case "forward": case "backward":
      next = reorderElements(source, selection, action);
      break;
    case "left": case "hcenter": case "right": case "top": case "vcenter": case "bottom":
      next = { ...source, elements: alignElements(source.elements, selection, action) };
      break;
    case "distribute_x": case "distribute_y":
      if (units.length < 3) throw new SlidesEditError("Distribution requires at least three independent selections.");
      next = { ...source, elements: distributeElements(source.elements, selection, action === "distribute_x" ? "x" : "y") };
      break;
    case "delete":
      next = deleteElements(source, selection);
      break;
    case "move": case "duplicate": {
      const cross = source !== destination;
      const offset = given(input.offset) ? input.offset : (cross ? [0, 0] : action === "duplicate" ? [24, 24] : null);
      if (!Array.isArray(offset) || offset.length !== 2) throw new SlidesEditError("Provide offset [dx,dy] for the selection.");
      const dx = numberInRange(offset[0], "dx", -SLIDE_WIDTH, SLIDE_WIDTH);
      const dy = numberInRange(offset[1], "dy", -SLIDE_HEIGHT, SLIDE_HEIGHT);
      const move = (el: SlideElement) => ({ ...el, x: el.x + dx, y: el.y + dy });
      if (!cross && action === "move") {
        next = { ...source, elements: source.elements.map((el) => selection.has(el.id) ? move(el) : el) };
        break;
      }
      const picked = source.elements.filter((el) => selection.has(el.id));
      const copies = action === "duplicate" ? cloneElements(picked) : picked;
      const existingGroups = new Set(destination.elements.map((el) => el.group));
      const remapped = new Map<string, string>();
      added = copies.map((el) => {
        const moved = move(el);
        if (cross && moved.group && existingGroups.has(moved.group)) {
          const group = remapped.get(moved.group) ?? newId();
          remapped.set(moved.group, group);
          moved.group = group;
        }
        delete moved.role;
        return moved;
      });
      if (action === "move") next = deleteElements(source, selection);
      target = appendElements(destination, added);
      if (!cross) next = target;
      break;
    }
    default: throw new SlidesEditError(`Choose an arrangement action: ${ELEMENT_ACTIONS.join(", ")}.`);
  }
  const after = source === destination ? next : target;
  const changed = added.length ? new Set(added.map((el) => el.id)) : selection;
  if (transfer || ["left", "hcenter", "right", "top", "vcenter", "bottom", "distribute_x", "distribute_y"].includes(action)) {
    for (const el of after.elements) if (changed.has(el.id)) checkBox(rotatedBounds(el), el.id);
    checkElementLayout(destination, after, changed);
  }
  return { next, target: after, added, selection };
}
