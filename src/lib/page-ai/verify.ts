import { flattenBlocks } from "@/lib/note-markdown";
import { blockText } from "@/lib/note-text";
import { normalizeDeck, type SlideElement } from "@/lib/slides/model";
import { richDocText } from "@/lib/slides/rich-text";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import { storedToScene } from "@/lib/whiteboard/scene";
import { AdapterError, type AdapterPage } from "./adapter";
import { measureInlineStyles, type InlineStyleMap } from "./note-inline";
import { BLOCK_ALLOWED_PROPS, NOTE_INLINE_STYLES, PageEditError } from "./note-schema";
import { toTableModel } from "./note-table";

const PROPERTIES = [
  "exists", "type", "title", "count", "text", "contains", "x", "y", "width", "height", "rotation", "equalSides",
  "rounded", "shape", "fill", "stroke", "opacity", "locked", "layer", "rows", "cols", "headerRows", "headerCols",
  "rowspan", "colspan", "checked", "level", "textAlignment", "textColor", "backgroundColor", ...NOTE_INLINE_STYLES,
] as const;
const MAX_CHECKS = 40;
export const DRAFT_CHECKS = {
  type: ["array", "null"],
  description: `On submit, up to ${MAX_CHECKS} requirements from the request, or null. Compared with the actual final draft. Use strings for values, including numbers and true/false. count = blocks, live board elements, slides or elements on one slide. text is exact, contains checks a text fragment. Dimensions are before rotation in px. equalSides compares width and height. Failure keeps the draft editable.`,
  items: {
    type: "object",
    properties: {
      target: { type: ["string", "null"], description: "null for the page, note block number or block:row:col for a note cell (1-based), or a stable slide/element ID." },
      property: { type: "string", enum: PROPERTIES, description: "shape = slide shape name. layer = 1-based back to front. opacity is 0–1 for slides, 0–100 for boards. Use stored fill/stroke colors." },
      match: { type: ["string", "null"], description: "Unique note text for inline styles or colors. With null, styles must be uniform across the text and colors refer to the block or cell. For all other checks use null." },
      expected: { type: "string" },
    },
    required: ["target", "property", "match", "expected"], additionalProperties: false,
  },
};

type Property = typeof PROPERTIES[number];
type Facts = Partial<Record<Property, string | boolean | number>> & { inline?: ReturnType<typeof measureInlineStyles> };
type Targets = Map<string | null, Facts>;

function noteStyle(props: Record<string, unknown> = {}, type = "tableCell"): Facts {
  const style: Facts = {};
  for (const key of ["textColor", "backgroundColor", "textAlignment"] as const) {
    if (type !== "tableCell" && !BLOCK_ALLOWED_PROPS[type]?.has(key)) continue;
    const fallback = key === "textAlignment" ? "left" : key === "backgroundColor" && type === "callout" ? "gray" : "default";
    style[key] = typeof props[key] === "string" ? props[key] : fallback;
  }
  return style;
}

function tableFacts(targets: Targets, requested: Set<string>, content: unknown, n: number) {
  // Only materialize the tables and cell targets named by the checks.
  const cells = [...requested].filter(key => key.startsWith(n + ":") && /^\d+:[1-9]\d*:[1-9]\d*$/.test(key));
  if (!cells.length && !requested.has(String(n))) return {};
  try {
    const { grid, rowCount, colCount, headerRows, headerCols } = toTableModel(content, n);
    for (const key of cells) {
      const [, row, col] = key.split(":").map(Number);
      const cell = grid[row - 1]?.[col - 1]?.cell;
      if (!cell) continue;
      targets.set(key, {
        type: "tableCell", text: blockText({ content: cell.content }), ...noteStyle(cell.props),
        rowspan: cell.rowspan, colspan: cell.colspan, inline: measureInlineStyles(cell.content),
      });
    }
    return { rows: rowCount, cols: colCount, headerRows, headerCols };
  } catch (error) {
    if (error instanceof PageEditError) throw new AdapterError(error.message);
    throw error;
  }
}

function elementText(element: SlideElement) {
  switch (element.type) {
    case "shape": case "text": return richDocText(element.doc);
    case "image": return element.alt;
    case "table": return element.rows.map(row => row.cells.map(cell => cell.text).join("\t")).join("\n");
    case "whiteboard": return element.frameName;
    case "line": return "";
  }
}

function factsOf(page: AdapterPage, requested: Set<string>, grids: Set<string>): Targets {
  const targets: Targets = new Map();
  const text: string[] = [];
  let count: number;
  if (page.kind === "note") {
    const blocks = flattenBlocks(page.blocks);
    count = blocks.length;
    blocks.forEach((block, index) => {
      const content = blockText(block);
      text.push(content);
      const key = String(index + 1);
      const table = block.type === "table" && grids.size ? tableFacts(targets, grids, block.content, index + 1) : {};
      if (!requested.has(key)) return;
      targets.set(key, {
        type: String(block.type), text: content, ...table, ...noteStyle(block.props, String(block.type)),
        ...(Array.isArray(block.content) ? { inline: measureInlineStyles(block.content) } : {}),
        ...(block.type === "checkListItem" ? { checked: block.props?.checked === true } : {}),
        ...(block.type === "heading" ? { level: Number(block.props?.level ?? 1) } : {}),
      });
    });
  } else if (page.kind === "slides") {
    const { slides } = normalizeDeck(page.data);
    count = slides.length;
    for (const slide of slides) {
      const content = slide.elements.map(elementText);
      text.push(...content);
      targets.set(slide.id, { type: "slide", count: slide.elements.length, text: content.join("\n") });
      slide.elements.forEach((el, index) => {
        targets.set(el.id, {
          type: el.type, text: content[index], x: el.x, y: el.y, width: el.w, height: el.h,
          rotation: el.rotation, equalSides: el.w === el.h,
          layer: index + 1, opacity: el.opacity ?? 1,
          ...(el.type === "shape" ? { shape: el.shape, rounded: el.shape === "roundRect" } : {}),
          ...("fill" in el ? { fill: el.fill ?? "none" } : {}),
          ...("stroke" in el ? { stroke: el.stroke ?? "none" } : {}),
          ...(el.type === "table" ? { rows: el.rows.length, cols: el.cols.length, headerRows: el.header ? 1 : 0 } : {}),
        });
      });
    }
  } else {
    const { elements } = storedToScene(page.data);
    count = elements.length;
    const labels = new Map<string, string[]>();
    for (const el of elements) {
      const value = formulaDataOf(el.customData)?.latex ?? el.originalText ?? el.text ?? el.name;
      if (typeof value !== "string" || !value) continue;
      text.push(value);
      const id = typeof el.containerId === "string" ? el.containerId : el.id;
      const list = labels.get(id) ?? [];
      list.push(value);
      labels.set(id, list);
    }
    for (const [index, el] of elements.entries()) {
      const facts: Facts = {
        type: el.type, text: labels.get(el.id)?.join("\n") ?? (typeof el.text === "string" ? el.text : ""),
        layer: index + 1, locked: el.locked === true, opacity: typeof el.opacity === "number" ? el.opacity : 100,
        ...(typeof el.backgroundColor === "string" ? { fill: el.backgroundColor } : {}),
        ...(typeof el.strokeColor === "string" ? { stroke: el.strokeColor } : {}),
        rotation: typeof el.angle === "number" ? el.angle * 180 / Math.PI : 0,
        ...(el.type === "rectangle" || el.type === "diamond" ? { rounded: !!el.roundness } : {}),
      };
      for (const key of ["x", "y", "width", "height"] as const) {
        const value = el[key];
        if (typeof value === "number" && Number.isFinite(value)) facts[key] = value;
      }
      if (facts.width !== undefined && facts.height !== undefined) facts.equalSides = facts.width === facts.height;
      targets.set(el.id, facts);
    }
  }
  return targets.set(null, { title: page.title, type: page.kind, text: text.join("\n"), count });
}

// Check only the normalized result. No arbitrary object paths or predicates
// are accepted. Failures identify the test, without echoing private content.
export function verifyDraft(page: AdapterPage, checks: unknown) {
  if (checks == null) return;
  if (!Array.isArray(checks) || checks.length > MAX_CHECKS) throw new AdapterError(`checks must contain at most ${MAX_CHECKS} conditions.`);
  if (!checks.length) return;
  const requested = new Set<string>();
  const grids = new Set<string>();
  for (const [index, check] of checks.entries()) {
    const { target, property, match, expected } = check ?? {};
    if ((target !== null && (typeof target !== "string" || !target || target.length > 120)) ||
        (match != null && (page.kind !== "note" || !target || typeof match !== "string" || !match || match.length > 2_000 ||
          !match.isWellFormed() || !(NOTE_INLINE_STYLES.includes(property) || property === "textColor" || property === "backgroundColor"))) ||
        !PROPERTIES.includes(property) || typeof expected !== "string" || expected.length > 2_000) {
      throw new AdapterError(`Invalid draft check #${index + 1}. Use a target, supported property and expected value as a string.`);
    }
    if (target) requested.add(target);
    if (target && (target.includes(":") || ["rows", "cols", "headerRows", "headerCols"].includes(property))) grids.add(target);
  }
  const targets = factsOf(page, requested, grids);
  const failures: string[] = [];
  for (const [index, { target, property, match, expected }] of checks.entries()) {
    const facts = targets.get(target);
    const inline = match != null || NOTE_INLINE_STYLES.includes(property);
    const actual = inline ? facts?.inline?.(property as keyof InlineStyleMap, match)
      : property === "exists" ? !!facts : property === "contains" ? facts?.text : facts?.[property as Property];
    // sceneToStored preserves five decimal places in radians and two in px.
    const delta = typeof actual === "number" ? Math.abs(actual - Number(expected)) : NaN;
    const numeric = property === "rotation"
      ? Math.min(delta % 360, 360 - delta % 360) <= (page.kind === "whiteboard" ? 0.000005 * 180 / Math.PI + 1e-8 : 1e-6)
      : delta <= (page.kind === "whiteboard" && ["x", "y", "width", "height"].includes(property) ? 0.00500001 : 1e-6);
    const pass = property === "contains" ? !!expected && typeof actual === "string" && actual.includes(expected)
      : typeof actual === "number" ? !!expected.trim() && numeric
      : actual !== undefined && String(actual) === expected;
    if (!pass) {
      const reason = !facts ? "missing target" : actual === undefined
        ? (inline ? "check for a unique text match and uniform formatting" : "unsupported target")
        : typeof actual === "string" ? "mismatch" : `got ${actual}`;
      failures.push(`#${index + 1} ${property}: ${reason}`);
    }
  }
  if (failures.length) throw new AdapterError(`Draft checks failed (${failures.join(", ")}). Nothing was submitted. Inspect and correct the draft, then retry with the latest version and the original requirements.`, undefined, { code: "draft_check" });
}
