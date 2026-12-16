import { convertToExcalidrawElements } from "@excalidraw/element";
import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";
import { safeSlice } from "@/lib/page-ai/clip";
import { equalShapeSize, isEqualShape, nativeShape, verifyShapeSize } from "./ai-geometry";
import { ensureTextMetrics, freeTextLayout } from "./ai-label";
import { addBoundRef, computeArrowGeometry, layoutBounds, isArrowBindableElement, quoteId, unionBoxes, WhiteboardEditError, type Box } from "./ai-layout";
import { FONT_SIZE_PX, HEX_COLOR, NAMED_COLORS, STICKY_DEFAULT } from "./ai-style";
import { normalizeExternalLink } from "./links";
import { mindmapSkeletons } from "./mindmap/elements";
import { defaultMindmapDirection } from "./mindmap/layout";
import { limitMindmapTree } from "./mindmap/model";
import { isMindmapSource, MindmapParseError, parseMindmap } from "./mindmap/parse";
import type { WhiteboardAppState, WhiteboardElement } from "./scene";
import { templateSkeletons, WHITEBOARD_TEMPLATES } from "./templates";
import { withServerDom } from "./server-dom";

export const DRAW_TYPES = ["rectangle", "ellipse", "square", "circle", "diamond", "stickynote", "text", "line", "freedraw", "highlighter", "arrow"] as const;
export const MAX_SCENE_ELEMENTS = 3_000;
export const MAX_AI_TEXT_LENGTH = 2_000;
const MAX_POINTS = 2_000;
const LIMIT = 50_000;
const FONT_FAMILIES = { normal: 6, hand: 5, code: 8 };
const STROKE_WIDTHS = { thin: 1, medium: 2, bold: 4 };
const FREEDRAW_STROKE_WIDTHS = { thin: 0.5, medium: 1, bold: 2, extraBold: 4 };
const ARROWHEADS = ["none", "arrow", "triangle", "dot", "bar"] as const;

export type Fields = Record<string, unknown>;
type Point = [number, number];

export function fields(value: unknown, name: string): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new WhiteboardEditError(`${name} must be an object.`);
  return value as Fields;
}

export function sanitizeText(raw: string, maxLength = MAX_AI_TEXT_LENGTH): string {
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/\u0000/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "").trim();
  const guarded = cleaned
    .replace(/^data:/i, "data :")
    .replace(/\bdata:([a-z]+\/[a-z0-9.+-]+[;,])/gi, "data :$1")
    .replace(/\/api\/pages\/files\?/gi, "/api/pages/files ?");
  return safeSlice(guarded, maxLength).trimEnd();
}

export function sourceText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 20_000) {
    throw new WhiteboardEditError("Provide diagram source text of up to 20,000 characters.");
  }
  return sanitizeText(value, 20_000);
}

export function numberIn(value: unknown, name: string, min = -LIMIT, max = LIMIT): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new WhiteboardEditError(`${name} must be a finite number between ${min} and ${max}.`);
  }
  return value;
}

export function choice<T extends string>(value: unknown, name: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new WhiteboardEditError(`${name} must be one of ${allowed.join(", ")}.`);
  return value as T;
}

function preset<T extends Record<string, number>>(table: T, value: unknown, name: string): number {
  return table[choice(value, name, Object.keys(table))];
}

function color(value: unknown, channel: "stroke" | "fill"): string {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (HEX_COLOR.test(key) || key === "transparent") return key;
  if (key === "black" || key === "white") return key === "black" ? "#000000" : "#ffffff";
  if (Object.hasOwn(NAMED_COLORS, key)) return NAMED_COLORS[key][channel];
  throw new WhiteboardEditError("Use a palette color, transparent, or #rgb, #rrggbb or #rrggbbaa.");
}

export function canvasSettings(value: unknown): WhiteboardAppState {
  const input = fields(value, "canvas");
  const result: WhiteboardAppState = {};
  if (input.backgroundColor != null) {
    const bg = color(input.backgroundColor, "fill");
    if (bg === "transparent") throw new WhiteboardEditError("Canvas backgroundColor must be opaque.");
    result.viewBackgroundColor = bg;
  }
  if (input.grid != null) {
    if (typeof input.grid !== "boolean") throw new WhiteboardEditError("grid must be a boolean.");
    result.gridModeEnabled = input.grid;
  }
  return result;
}

export function drawingColor(value: unknown, channel: "stroke" | "fill" = "stroke"): string {
  return color(value, channel);
}

export function drawingFontSize(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return numberIn(Number(trimmed), "fontSize", 10, 120);
    return preset(FONT_SIZE_PX, trimmed, "fontSize");
  }
  return numberIn(value, "fontSize", 10, 120);
}

export function drawingFont(value: unknown): number {
  return preset(FONT_FAMILIES, value ?? "normal", "fontFamily");
}

export function drawingLink(value: unknown) {
  const link = typeof value === "string" && /^(https?:\/\/|mailto:)/i.test(value.trim()) && normalizeExternalLink(value);
  if (!link || /\/api\/pages\/files\?/i.test(link)) throw new WhiteboardEditError("Links require an explicit http, https or mailto URL.");
  return link;
}

// Only copy explicitly supported properties. Never spread model input onto an element.
export function drawingStyle(type: string, input: Fields): Fields {
  const style: Fields = {};
  const isText = type === "text";
  if (!isText && input.backgroundColor != null) style.backgroundColor = color(input.backgroundColor, "fill");
  if (input.strokeColor != null) style.strokeColor = color(input.strokeColor, "stroke");
  if (!isText && input.fillStyle != null) style.fillStyle = choice(input.fillStyle, "fillStyle", ["solid", "hachure", "cross-hatch"]);
  if (!isText && input.strokeStyle != null) style.strokeStyle = choice(input.strokeStyle, "strokeStyle", ["solid", "dashed", "dotted"]);
  if (!isText && input.strokeWidth != null) {
    style.strokeWidth = typeof input.strokeWidth === "string"
      ? preset(type === "freedraw" ? FREEDRAW_STROKE_WIDTHS : STROKE_WIDTHS, input.strokeWidth, "strokeWidth")
      : numberIn(input.strokeWidth, "strokeWidth", type === "freedraw" ? 0.5 : 1, 16);
  }
  if (input.roughness != null) {
    if (![0, 1, 2].includes(input.roughness as number)) throw new WhiteboardEditError("roughness must be 0, 1 or 2.");
    style.roughness = input.roughness;
  }
  if (input.opacity != null) style.opacity = numberIn(input.opacity, "opacity", 0, 100);
  if (input.angle != null) style.angle = (numberIn(input.angle, "angle") % 360) * Math.PI / 180;
  if (!isText && input.roundness != null) {
    style.roundness = choice(input.roundness, "roundness", ["sharp", "round"]) === "round"
      ? { type: type === "rectangle" ? 3 : 2 } : null;
  }
  if (type === "arrow") {
    for (const key of ["startArrowhead", "endArrowhead"]) {
      if (input[key] != null) {
        const head = choice(input[key], key, ARROWHEADS);
        style[key] = head === "none" ? null : head;
      }
    }
  }
  return style;
}

export function convertSkeletons(skeletons: readonly Fields[]): WhiteboardElement[] {
  ensureTextMetrics();
  const raw = withServerDom(() => convertToExcalidrawElements(
    skeletons as unknown as ExcalidrawElementSkeleton[], { regenerateIds: false },
  )) as unknown as WhiteboardElement[];
  const specs = new Map(skeletons.map((s) => [s.id, s]));
  const byId = new Map(raw.map((el) => [el.id, el]));
  return raw.map((el) => {
    const spec = specs.get(el.id);
    const parent = typeof el.containerId === "string" ? byId.get(el.containerId) : undefined;
    return {
      ...el,
      roughness: spec?.roughness ?? 0,
      // Conversion remeasures fixed text and treats zero frame origins as missing.
      ...(spec?.type === "text" && spec.autoResize === false ? { width: spec.width } : {}),
      ...(spec?.type === "frame" ? { x: spec.x, y: spec.y } : {}),
      ...(parent ? { groupIds: parent.groupIds, frameId: parent.frameId, locked: parent.locked, opacity: parent.opacity } : {}),
    };
  });
}

function point(value: unknown): Point {
  if (!Array.isArray(value) || value.length !== 2) throw new WhiteboardEditError("Each point must be an [x,y] pair.");
  return [numberIn(value[0], "point x"), numberIn(value[1], "point y")];
}

export function pathGeometry(input: Fields, line: boolean, elbowed: boolean, forceHorizontal?: boolean) {
  if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > MAX_POINTS) {
    throw new WhiteboardEditError("Provide 2 to 2,000 points per line, arrow or stroke.");
  }
  const points = input.points.map(point);
  const [firstX, firstY] = points[0];
  const relative = input.x != null && input.y != null;
  const x = firstX + (relative ? numberIn(input.x, "x") : 0);
  const y = firstY + (relative ? numberIn(input.y, "y") : 0);
  const offsets: Point[] = [];
  for (const [px, py] of points) {
    const dx = px - firstX, dy = py - firstY;
    const prev = offsets.at(-1);
    if (prev && elbowed && prev[0] !== dx && prev[1] !== dy) {
      const horizontal = offsets.length === 1 && points.length === 2 && forceHorizontal !== undefined
        ? forceHorizontal
        : Math.abs(dx - prev[0]) >= Math.abs(dy - prev[1]);
      if (offsets.length === 1 && points.length === 2) {
        const mid = (horizontal ? dx : dy) / 2;
        if (horizontal) offsets.push([mid, 0], [mid, dy]);
        else offsets.push([0, mid], [dx, mid]);
      } else {
        offsets.push(horizontal ? [dx, prev[1]] : [prev[0], dy]);
      }
    }
    offsets.push([dx, dy]);
  }
  const nearStart = Math.hypot(...offsets[offsets.length - 1]) <= 0.5;
  const closed = line && (input.closed === true || (offsets.length >= 4 && nearStart));
  if (closed) {
    if (nearStart) offsets.pop();
    if (offsets.length < 3) throw new WhiteboardEditError("A closed polygon needs at least three vertices.");
    offsets.push([0, 0]);
  }
  if (offsets.length > MAX_POINTS) throw new WhiteboardEditError("Too many points after closing or routing the line.");
  const xs = offsets.map(([dx]) => dx), ys = offsets.map(([, dy]) => dy);
  const width = Math.max(...xs) - Math.min(...xs);
  const height = Math.max(...ys) - Math.min(...ys);
  return { x, y, width, height, points: offsets, ...(line ? { polygon: closed } : {}) };
}

function boundPath(input: Fields, resolve: (ref: string) => WhiteboardElement | undefined) {
  function endpoint(ref: unknown) {
    if (ref == null) return;
    const el = typeof ref === "string" && resolve(ref.trim());
    if (!el || !isArrowBindableElement(el)) throw new WhiteboardEditError(`Unknown or unbindable arrow target ${quoteId(String(ref))}.`);
    return el;
  }
  const from = endpoint(input.fromRef);
  const to = endpoint(input.toRef);
  if (!from && !to) return;
  if (from === to) throw new WhiteboardEditError("An arrow cannot connect an element to itself.");
  const start = !from ? point(input.fromPoint) : null;
  const end = !to ? point(input.toPoint) : null;
  const geom = computeArrowGeometry(from ?? start!, to ?? end!);
  const { x, y, points: [, [dx, dy]] } = geom;
  return {
    points: [start ?? [x, y], end ?? [x + dx, y + dy]],
    horizontal: geom.horizontal,
    bind(arrow: WhiteboardElement) {
      if (from) {
        arrow.startBinding = { elementId: from.id, fixedPoint: geom.startFixedPoint, mode: "orbit" };
        addBoundRef(from, { type: "arrow", id: arrow.id });
      }
      if (to) {
        arrow.endBinding = { elementId: to.id, fixedPoint: geom.endFixedPoint, mode: "orbit" };
        addBoundRef(to, { type: "arrow", id: arrow.id });
      }
    },
  };
}

export function drawingGroups(newId: () => string) {
  const groups = new Map<string, { id: string; frameId: string | null }>();
  return (group: unknown, frameId: string | null) => {
    if (group == null) return [];
    const keys = Array.isArray(group) ? group : [group];
    if (keys.length > 32) throw new WhiteboardEditError("Use at most 32 nested groups.");
    return [...new Set(keys.map((key) => {
      if (typeof key !== "string" || !key.trim()) throw new WhiteboardEditError("Group names must be nonempty strings.");
      const name = key.trim();
      const entry = groups.get(name) ?? { id: newId(), frameId };
      if (entry.frameId !== frameId) throw new WhiteboardEditError("A group cannot span frames.");
      groups.set(name, entry);
      return entry.id;
    }))];
  };
}

export function strokeOptions(points: unknown, mode: unknown, smoothing: unknown) {
  const variability = choice(mode, "variability", ["constant", "variable"]);
  const streamline = numberIn(smoothing ?? 0.5, "streamline", 0, 1);
  // Excalidraw's constant-width renderer interpolates even the last
  // point. A two-point stroke has no intermediate samples to smooth.
  return { variability, streamline: variability === "constant" && Array.isArray(points) && points.length === 2 ? 0 : streamline };
}

export function drawElement(input: Fields, options: {
  id: string;
  frameId: string | null;
  groups: ReturnType<typeof drawingGroups>;
  resolve: (ref: string) => WhiteboardElement | undefined;
}): WhiteboardElement[] {
  const kind = choice(input.type, "type", DRAW_TYPES);
  const highlighter = kind === "highlighter";
  const type = highlighter ? "freedraw" : nativeShape(kind);
  if (type !== "freedraw" && (input.variability != null || input.streamline != null || input.pressures != null)) {
    throw new WhiteboardEditError("Pressure and smoothing are for pen or highlighter strokes only.");
  }
  const fixed = isEqualShape(kind) ? equalShapeSize(input) : null;
  const sticky = type === "stickynote";
  const path = type === "line" || type === "arrow" || type === "freedraw";
  const shape = !path && type !== "text";
  const palette = input.color;
  const style = drawingStyle(type, input);
  if (type === "text" && input.strokeColor == null && input.textColor != null) {
    style.strokeColor = color(input.textColor, "stroke");
  }
  const skeleton: Fields = {
    type, id: options.id, frameId: options.frameId, groupIds: options.groups(input.group, options.frameId),
    locked: input.locked === true, roughness: 0, fillStyle: "solid", strokeStyle: "solid",
    strokeWidth: highlighter ? 4 : type === "freedraw" ? 1 : sticky ? 1 : 2, opacity: highlighter ? 40 : 100,
    strokeColor: palette != null ? color(palette, "stroke") : highlighter ? "#ffd43b" : sticky ? STICKY_DEFAULT.stroke : "#1e1e1e",
    backgroundColor: shape && palette != null ? color(palette, "fill") : sticky ? STICKY_DEFAULT.fill : "transparent",
    ...style,
  };
  if (input.link != null) skeleton.link = drawingLink(input.link);
  const binding = type === "arrow" ? boundPath(input, options.resolve) : undefined;
  if (path) {
    const arrowType = choice(input.arrowType ?? (type === "arrow" && input.roundness === "round" ? "round" : "sharp"), "arrowType", ["sharp", "round", "elbowed"]);
    const elbowed = type === "arrow" && arrowType === "elbowed";
    const geometry = pathGeometry(binding ? { points: binding.points } : input, type === "line", elbowed, binding?.horizontal);
    Object.assign(skeleton, geometry);
    if (type === "freedraw") {
      const pressures = input.pressures;
      const valid = Array.isArray(pressures) && pressures.length === geometry.points.length
        && pressures.every((v) => typeof v === "number" && v >= 0 && v <= 1);
      skeleton.pressures = valid ? pressures : [];
      skeleton.simulatePressure = !valid;
      skeleton.strokeOptions = strokeOptions(geometry.points, input.variability ?? (highlighter ? "constant" : "variable"), input.streamline);
    } else if (type === "arrow") {
      skeleton.elbowed = elbowed;
      skeleton.roundness = arrowType === "round" ? { type: 2 } : null;
      skeleton.startArrowhead ??= null;
      if (!("endArrowhead" in style)) skeleton.endArrowhead = "arrow";
    }
  } else {
    skeleton.x = numberIn(input.x ?? 0, "x");
    skeleton.y = numberIn(input.y ?? 0, "y");
    if (shape) {
      skeleton.width = numberIn(fixed?.width ?? input.width ?? (sticky ? 200 : 160), "width", 0.01);
      skeleton.height = numberIn(fixed?.height ?? input.height ?? (sticky ? 200 : 100), "height", 0.01);
      if (fixed && input.roundness == null) skeleton.roundness = null;
    }
  }
  const raw = input.text ?? input.label;
  const text = typeof raw === "string" ? sanitizeText(raw) : "";
  if (type === "text" && !text) throw new WhiteboardEditError(`${type} requires text.`);
  if (text && (shape || type === "arrow" || type === "text")) {
    const fontSize = drawingFontSize(input.fontSize, sticky ? 18 : type === "arrow" ? 16 : 20);
    const fontFamily = drawingFont(input.fontFamily);
    const textAlign = choice(input.textAlign ?? (type === "text" ? "left" : "center"), "textAlign", ["left", "center", "right"]);
    if (type === "text") {
      const fixedWidth = input.width == null ? null : numberIn(input.width, "width", 1);
      Object.assign(skeleton, freeTextLayout(text, fontSize, { fixedWidth }), { originalText: text, fontSize, fontFamily, textAlign });
    } else {
      skeleton.label = {
        text, fontSize, fontFamily, textAlign, angle: skeleton.angle ?? 0,
        verticalAlign: choice(input.verticalAlign ?? "middle", "verticalAlign", ["top", "middle", "bottom"]),
        strokeColor: color(input.textColor ?? "#1e1e1e", "stroke"),
      };
    }
  }
  const parts = convertSkeletons([skeleton]);
  const main = parts.find((el) => el.id === options.id)!;
  if (shape && !sticky) verifyShapeSize(main, fixed ?? input);
  // Sticky labels can change their container's ink. Preserve the requested stroke.
  if (sticky) Object.assign(main, { strokeColor: skeleton.strokeColor, backgroundColor: skeleton.backgroundColor });
  if (type === "text") Object.assign(main, { x: skeleton.x, y: skeleton.y, originalText: text });
  if (binding) binding.bind(main);
  return parts;
}

// Reuse the editor's template geometry. The model supplies localized content
// in display order, so the generated board follows the requested language.
export function nativeTemplate(source: unknown, newId: () => string) {
  const [name, ...lines] = sourceText(source).split("\n").map((s) => sanitizeText(s, 120));
  const kind = choice(name, "template", WHITEBOARD_TEMPLATES);
  const expected = { cornell: 5, timeline: 6, venn: 4, comparison: 7, mindmap: 4 }[kind];
  if (lines.length !== expected || lines.some((line) => !line)) throw new WhiteboardEditError(`Provide ${expected} brief labels after the ${kind} template name, one per line.`);
  const [title, a, b, c, d] = lines;
  const skeletons = templateSkeletons(kind, {
    title,
    mindmap: { central: title, idea: (n) => lines[n] },
    cornell: { header: a, cues: b, notes: c, summary: d },
    timeline: { date: a, event: (n) => lines[n + 1] },
    venn: { left: a, right: b, both: c },
    comparison: { aspect: a, optionA: b, optionB: c, point: (n) => lines[n + 3] },
  }, newId);
  const elements = convertSkeletons(skeletons);
  const frame = elements.find((el) => el.type === "frame");
  if (frame) for (const el of elements) if (el !== frame) el.frameId = frame.id;
  return { elements, rootId: frame?.id ?? skeletons.find((el) => el.type === "rectangle")!.id, kind };
}

export function nativeMindmap(source: unknown, direction: unknown, newId: () => string) {
  const text = sourceText(source);
  try {
    const { root, trimmed } = limitMindmapTree(parseMindmap(isMindmapSource(text) ? text : `mindmap\n${text}`));
    const { skeletons, rootId } = mindmapSkeletons(root, {
      direction: choice(direction ?? defaultMindmapDirection(root), "direction", ["right", "both"]), newId,
    });
    return { elements: convertSkeletons(skeletons), rootId, trimmed };
  } catch (error) {
    if (error instanceof MindmapParseError) throw new WhiteboardEditError(error.message);
    throw error;
  }
}

export function drawingBounds(elements: readonly WhiteboardElement[]): Box {
  const bounds = unionBoxes(elements.map(layoutBounds));
  if (!bounds) throw new WhiteboardEditError("The block has no elements.");
  return bounds;
}

export function placeBlock(elements: WhiteboardElement[], at: { x: number; y: number }) {
  const box = drawingBounds(elements);
  for (const el of elements) {
    el.x = numberIn(el.x, "x") + (at.x - box.x);
    el.y = numberIn(el.y, "y") + (at.y - box.y);
  }
}

export function checkDrawingBounds(elements: WhiteboardElement[]) {
  for (const el of elements) {
    numberIn(el.x, "x");
    numberIn(el.y, "y");
    const box = drawingBounds([el]);
    numberIn(box.x, "left");
    numberIn(box.y, "top");
    numberIn(box.x + box.width, "right");
    numberIn(box.y + box.height, "bottom");
    if (Array.isArray(el.points) && el.points.length > MAX_POINTS) throw new WhiteboardEditError("Too many points.");
  }
}
