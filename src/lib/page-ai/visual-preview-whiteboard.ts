import {
  LinearElementEditor,
  ShapeCache,
  computeBoundTextPosition,
  getBoundTextElement,
  getContainingFrame,
  getCornerRadius,
  getElementAbsoluteCoords,
  getElementBounds,
  getStickyNoteFooter,
  getStickyNotePathCommands,
  isFrameClippable,
  isPathALoop,
  normalizeStickyNoteBackgroundColor,
  normalizeStickyNoteStrokeColor,
} from "@excalidraw/element";
import type {
  ElementsMap,
  ExcalidrawLinearElement,
  ExcalidrawStickyNoteElement,
  ExcalidrawTextElement,
  ExcalidrawTextElementWithContainer,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";
import { elementBounds as fallbackElementBounds } from "@/lib/whiteboard/ai-layout";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import { generatedImageDataOf, simplifyIndexes, storedToScene, type WhiteboardElement } from "@/lib/whiteboard/scene";
import { wrapText as wrapPlainText } from "@/lib/whiteboard/text-measure";
import {
  FONT_MONO,
  FONT_SANS,
  MAX_LINES_PER_TEXT,
  MAX_PREVIEW_HEIGHT,
  MAX_PREVIEW_WIDTH,
  MAX_SVG_NODES,
  clampFinite,
  cleanXmlText,
  createIdGen,
  createSvgBudget,
  escapeXml,
  fmt,
  formatMathDisplay,
  hexLuminance,
  parseSafeColor,
  renderPlaceholderCardSvg,
  sanitizeOpaqueColor,
  type SvgBudget,
} from "@/lib/page-ai/visual-preview-svg";

// Server-side whiteboard visual preview renderer.
// Uses @excalidraw/element geometry/shape engines directly (no DOM globals, no external fetches).

const MAX_COORD = 1_000_000;
const MAX_DIMENSION = 500_000;
const MAX_SCENE_ELEMENTS_SCAN = 20_000;
const MAX_RENDERED_ELEMENTS = 1_500;
const MAX_POINTS_PER_ELEMENT = 2_000;
const MAX_TARGET_IDS = 500;
const MAX_ASPECT_RATIO = 8;

const FRAME_RADIUS = 8;
const FRAME_STROKE = "#bbbbbb";
const FRAME_STROKE_WIDTH = 2;
const FRAME_NAME_COLOR = "#777777";
const FRAME_NAME_FONT_SIZE = 14;
const BOUND_TEXT_PADDING = 5;
const STICKY_SHADOW_OPACITY = 0.16;
const STICKY_EDGE_OPACITY = 0.08;

const EXPORT_RENDER_CONFIG = {
  isExporting: true,
  canvasBackgroundColor: "#ffffff",
  embedsValidationStatus: new Map(),
  theme: "light" as const,
};

type BoundsTuple = [minX: number, minY: number, maxX: number, maxY: number];

type DrawableOp = { op: string; data: number[] };
type DrawableOpSet = { type: string; ops: DrawableOp[] };
type RoughDrawable = {
  shape?: string;
  sets?: DrawableOpSet[];
  options?: {
    stroke?: string;
    fill?: string;
    strokeWidth?: number;
    fillWeight?: number;
    strokeLineDash?: number[];
    strokeLineDashOffset?: number;
    fillLineDash?: number[];
    fillLineDashOffset?: number;
  };
};

type HydratedElement = NonDeletedExcalidrawElement & {
  customData?: Record<string, unknown>;
};

export type RenderedSvg = {
  svg: string;
  width: number;
  height: number;
};

function hashSeed(id: string, index: number): number {
  let h = 2166136261 ^ index;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2_000_000_000 || 1;
}

function normalizePoints(raw: unknown): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const valid: [number, number][] = [];
  for (const pt of raw) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const px = pt[0];
    const py = pt[1];
    if (typeof px !== "number" || typeof py !== "number" || !Number.isFinite(px) || !Number.isFinite(py)) continue;
    valid.push([
      clampFinite(px, 0, -MAX_DIMENSION, MAX_DIMENSION),
      clampFinite(py, 0, -MAX_DIMENSION, MAX_DIMENSION),
    ]);
    if (valid.length >= MAX_POINTS_PER_ELEMENT * 4) break;
  }
  if (valid.length <= MAX_POINTS_PER_ELEMENT) return valid;
  // Pathological point cloud: decimate deterministically while preserving shape geometry.
  const stride = Math.ceil(valid.length / MAX_POINTS_PER_ELEMENT);
  const thinned: [number, number][] = [];
  for (let i = 0; i < valid.length; i += stride) thinned.push(valid[i]);
  const last = valid[valid.length - 1];
  if (thinned[thinned.length - 1] !== last) thinned.push(last);
  const kept = simplifyIndexes(thinned, 0.5);
  return kept.slice(0, MAX_POINTS_PER_ELEMENT).map((idx) => thinned[idx]);
}

function normalizeRoundness(raw: unknown): { type: number; value?: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.type !== "number" || !Number.isFinite(r.type)) return null;
  const type = Math.round(r.type);
  if (type < 1 || type > 3) return null;
  const value = typeof r.value === "number" && Number.isFinite(r.value) ? clampFinite(r.value, 0, 0, 500) : undefined;
  return value !== undefined ? { type, value } : { type };
}

const VALID_ARROWHEADS = new Set([
  "arrow", "bar", "dot", "circle", "circle_outline", "triangle", "triangle_outline",
  "diamond", "diamond_outline", "crowfoot_one", "crowfoot_many", "crowfoot_one_or_many",
  "cardinality_one", "cardinality_many", "cardinality_one_or_many",
  "cardinality_exactly_one", "cardinality_zero_or_one", "cardinality_zero_or_many",
]);

function normalizeArrowhead(raw: unknown, fallback: string | null): string | null {
  if (raw === null) return null;
  if (typeof raw === "string" && VALID_ARROWHEADS.has(raw)) return raw;
  return fallback;
}

function normalizeColorValue(raw: unknown, fallback: string): string {
  const parsed = parseSafeColor(raw, fallback);
  if (parsed.color === "none") return "transparent";
  if (parsed.opacity !== undefined && parsed.opacity < 1) {
    const a = Math.round(parsed.opacity * 255).toString(16).padStart(2, "0");
    return `${parsed.color}${a}`;
  }
  return parsed.color;
}

function hydrateElement(raw: WhiteboardElement, index: number): HydratedElement | null {
  if (typeof raw.x !== "number" || !Number.isFinite(raw.x) || typeof raw.y !== "number" || !Number.isFinite(raw.y)) {
    return null;
  }
  let x = clampFinite(raw.x, 0, -MAX_COORD, MAX_COORD);
  let y = clampFinite(raw.y, 0, -MAX_COORD, MAX_COORD);
  let width = clampFinite(raw.width, 0, -MAX_DIMENSION, MAX_DIMENSION);
  let height = clampFinite(raw.height, 0, -MAX_DIMENSION, MAX_DIMENSION);
  const angle = clampFinite(raw.angle, 0, -Math.PI * 4, Math.PI * 4);
  const opacity = clampFinite(raw.opacity, 100, 0, 100);
  if (opacity <= 0) return null;

  const isLinear = raw.type === "line" || raw.type === "arrow" || raw.type === "freedraw";
  let points: [number, number][] | undefined;
  if (isLinear) {
    points = normalizePoints(raw.points);
    if (!points.length) return null;
    const [p0x, p0y] = points[0];
    if (p0x !== 0 || p0y !== 0) {
      x = clampFinite(x + p0x, x, -MAX_COORD, MAX_COORD);
      y = clampFinite(y + p0y, y, -MAX_COORD, MAX_COORD);
      points = points.map(([px, py]) => [px - p0x, py - p0y]);
    }
    let minX = 0, minY = 0, maxX = 0, maxY = 0;
    for (const [px, py] of points) {
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    width = maxX - minX;
    height = maxY - minY;
  } else {
    // Handle negative width/height persisted by drag flips cleanly.
    if (width < 0) { x += width; width = -width; }
    if (height < 0) { y += height; height = -height; }
    if (raw.type !== "text" && width <= 0 && height <= 0) return null;
  }

  const strokeStyle = raw.strokeStyle === "dashed" || raw.strokeStyle === "dotted" ? raw.strokeStyle : "solid";
  const fillStyle = raw.fillStyle === "hachure" || raw.fillStyle === "cross-hatch" || raw.fillStyle === "zigzag" ? raw.fillStyle : "solid";
  const strokeWidth = clampFinite(raw.strokeWidth, raw.type === "freedraw" ? 2 : 2, 0.25, 32);
  const roughness = clampFinite(raw.roughness, 0, 0, 2);
  const seed = typeof raw.seed === "number" && Number.isFinite(raw.seed) ? Math.abs(Math.floor(raw.seed)) || 1 : hashSeed(raw.id, index);

  let strokeColor = normalizeColorValue(raw.strokeColor, "#1e1e1e");
  let backgroundColor = normalizeColorValue(raw.backgroundColor, "transparent");
  if (raw.type === "stickynote") {
    strokeColor = normalizeColorValue(normalizeStickyNoteStrokeColor(strokeColor), "#1e1e1e");
    backgroundColor = normalizeColorValue(normalizeStickyNoteBackgroundColor(backgroundColor), "#ffdf6b");
  }

  const boundElements = Array.isArray(raw.boundElements)
    ? raw.boundElements
        .filter((entry): entry is { id: string; type: "arrow" | "text" } =>
          Boolean(entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
            && ((entry as { type?: unknown }).type === "arrow" || (entry as { type?: unknown }).type === "text")))
        .slice(0, 200)
    : null;

  const base: Record<string, unknown> = {
    id: raw.id,
    type: raw.type,
    x,
    y,
    width,
    height,
    angle,
    strokeColor,
    backgroundColor,
    fillStyle,
    strokeWidth,
    strokeStyle,
    roughness,
    opacity,
    roundness: normalizeRoundness(raw.roundness),
    seed,
    version: typeof raw.version === "number" && Number.isFinite(raw.version) ? raw.version : 1,
    versionNonce: typeof raw.versionNonce === "number" && Number.isFinite(raw.versionNonce) ? raw.versionNonce : 1,
    index: typeof raw.index === "string" ? raw.index : null,
    isDeleted: false,
    groupIds: Array.isArray(raw.groupIds) ? raw.groupIds.filter((g): g is string => typeof g === "string").slice(0, 32) : [],
    frameId: typeof raw.frameId === "string" && raw.frameId ? raw.frameId : null,
    boundElements,
    updated: typeof raw.updated === "number" && Number.isFinite(raw.updated) ? raw.updated : 1,
    link: null,
    locked: raw.locked === true,
    ...(raw.customData && typeof raw.customData === "object" && !Array.isArray(raw.customData)
      ? { customData: raw.customData as Record<string, unknown> }
      : {}),
  };

  if (raw.type === "text") {
    const fontSize = clampFinite(raw.fontSize, 20, 6, 512);
    const lineHeight = clampFinite(raw.lineHeight, 1.25, 0.8, 3);
    const fontFamily = typeof raw.fontFamily === "number" && Number.isFinite(raw.fontFamily) ? raw.fontFamily : 6;
    const rawText = typeof raw.text === "string" ? raw.text : "";
    const originalText = typeof raw.originalText === "string" ? raw.originalText : rawText;
    const text = rawText || originalText;
    if (!text.trim()) return null;
    const textAlign = raw.textAlign === "center" || raw.textAlign === "right" ? raw.textAlign : "left";
    const verticalAlign = raw.verticalAlign === "middle" || raw.verticalAlign === "bottom" ? raw.verticalAlign : "top";
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    if (width <= 0) width = Math.max(20, Math.min(800, Math.max(...lines.map((l) => l.length)) * fontSize * 0.6));
    if (height <= 0) height = Math.max(fontSize * lineHeight, lines.length * fontSize * lineHeight);
    Object.assign(base, {
      width,
      height,
      text,
      originalText,
      fontSize,
      fontFamily,
      lineHeight,
      textAlign,
      verticalAlign,
      containerId: typeof raw.containerId === "string" && raw.containerId ? raw.containerId : null,
      autoResize: raw.autoResize !== false,
      labelPosition: typeof raw.labelPosition === "number" && Number.isFinite(raw.labelPosition)
        ? clampFinite(raw.labelPosition, 0.5, 0, 1)
        : null,
    });
  } else if (raw.type === "line" || raw.type === "arrow") {
    const isArrow = raw.type === "arrow";
    const polygon = raw.type === "line" && raw.polygon === true && isPathALoop(points as never);
    Object.assign(base, {
      points,
      lastCommittedPoint: null,
      startBinding: raw.startBinding && typeof raw.startBinding === "object" ? raw.startBinding : null,
      endBinding: raw.endBinding && typeof raw.endBinding === "object" ? raw.endBinding : null,
      startArrowhead: normalizeArrowhead(raw.startArrowhead, null),
      endArrowhead: normalizeArrowhead(raw.endArrowhead, isArrow ? "arrow" : null),
      ...(raw.type === "line" ? { polygon } : { elbowed: raw.elbowed === true }),
    });
  } else if (raw.type === "freedraw") {
    const rawPressures = Array.isArray(raw.pressures) ? raw.pressures : [];
    const pressures = rawPressures.length === points!.length
      ? rawPressures.map((p) => clampFinite(p, 0.5, 0, 1))
      : [];
    const strokeOpts = raw.strokeOptions && typeof raw.strokeOptions === "object" && !Array.isArray(raw.strokeOptions)
      ? raw.strokeOptions
      : undefined;
    Object.assign(base, {
      points,
      pressures,
      simulatePressure: pressures.length === 0 ? true : raw.simulatePressure !== false,
      lastCommittedPoint: null,
      ...(strokeOpts ? { strokeOptions: strokeOpts } : {}),
    });
  } else if (raw.type === "stickynote") {
    Object.assign(base, {
      baseHeight: clampFinite(raw.baseHeight, height, 40, MAX_DIMENSION),
      created: typeof raw.created === "number" && Number.isFinite(raw.created) ? raw.created : undefined,
    });
  } else if (raw.type === "frame") {
    Object.assign(base, {
      name: typeof raw.name === "string" ? raw.name.slice(0, 200) : null,
    });
  } else if (raw.type === "image") {
    const rawScale = Array.isArray(raw.scale) ? raw.scale : [1, 1];
    Object.assign(base, {
      fileId: typeof raw.fileId === "string" ? raw.fileId : null,
      status: "saved",
      scale: [rawScale[0] === -1 ? -1 : 1, rawScale[1] === -1 ? -1 : 1],
      crop: null,
    });
  }

  return base as unknown as HydratedElement;
}

function repairHydratedRefs(elements: HydratedElement[]): ElementsMap {
  const map = new Map<string, HydratedElement>();
  for (const el of elements) {
    if (!map.has(el.id)) map.set(el.id, el);
  }
  for (const el of elements) {
    if (el.frameId && map.get(el.frameId)?.type !== "frame") {
      (el as { frameId: string | null }).frameId = null;
    }
    if (el.type === "text" && el.containerId) {
      const container = map.get(el.containerId);
      if (!container || container.type === "text" || container.type === "frame") {
        (el as { containerId: string | null }).containerId = null;
      } else {
        const bound = container.boundElements ? [...container.boundElements] : [];
        if (!bound.some((b) => b.id === el.id)) {
          bound.push({ id: el.id, type: "text" });
          (container as unknown as { boundElements: readonly { id: string; type: "arrow" | "text" }[] }).boundElements = bound;
        }
        (el as { angle: number }).angle = container.type === "arrow" ? 0 : container.angle;
      }
    }
    if (el.boundElements?.length) {
      (el as unknown as { boundElements: readonly { id: string; type: "arrow" | "text" }[] }).boundElements = el.boundElements.filter((b) => map.has(b.id));
    }
  }
  return map as unknown as ElementsMap;
}

function safeBoundsOf(el: HydratedElement, map: ElementsMap): BoundsTuple | null {
  try {
    const b = getElementBounds(el, map);
    if (b.every(Number.isFinite)) {
      const [x1, rawY1, x2, y2] = b;
      // Include frame name label rendered above top-left of frame.
      const y1 = el.type === "frame" ? rawY1 - (FRAME_NAME_FONT_SIZE + 10) : rawY1;
      return [x1, y1, x2, y2];
    }
  } catch {
    // Fall back to simple axis-aligned box below.
  }
  const fb = fallbackElementBounds(el as unknown as WhiteboardElement);
  if (![fb.x, fb.y, fb.width, fb.height].every(Number.isFinite)) return null;
  const topPad = el.type === "frame" ? FRAME_NAME_FONT_SIZE + 10 : 0;
  return [fb.x, fb.y - topPad, fb.x + fb.width, fb.y + fb.height];
}

function unionBoundsList(list: readonly BoundsTuple[]): BoundsTuple | null {
  if (!list.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x1, y1, x2, y2] of list) {
    if (x1 < minX) minX = x1;
    if (y1 < minY) minY = y1;
    if (x2 > maxX) maxX = x2;
    if (y2 > maxY) maxY = y2;
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

function boundsIntersect(a: BoundsTuple, b: BoundsTuple): boolean {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function opsToPathD(ops: readonly DrawableOp[]): string {
  let d = "";
  for (const item of ops) {
    const data = item.data;
    if (!Array.isArray(data) || !data.every(Number.isFinite)) continue;
    if (item.op === "move" && data.length >= 2) {
      d += `M${fmt(data[0])} ${fmt(data[1])} `;
    } else if (item.op === "lineTo" && data.length >= 2) {
      d += `L${fmt(data[0])} ${fmt(data[1])} `;
    } else if (item.op === "bcurveTo" && data.length >= 6) {
      d += `C${fmt(data[0])} ${fmt(data[1])}, ${fmt(data[2])} ${fmt(data[3])}, ${fmt(data[4])} ${fmt(data[5])} `;
    } else if (item.op === "qcurveTo" && data.length >= 4) {
      d += `Q${fmt(data[0])} ${fmt(data[1])}, ${fmt(data[2])} ${fmt(data[3])} `;
    }
  }
  return d.trim();
}

function drawableToSvgPaths(
  drawable: RoughDrawable,
  opacity: number,
  budget: SvgBudget,
  evenOddFill = false,
): string {
  const sets = drawable.sets ?? [];
  const o = drawable.options ?? {};
  const strokeWidth = clampFinite(o.strokeWidth, 2, 0.25, 48);
  const strokeDash = Array.isArray(o.strokeLineDash) && o.strokeLineDash.every(Number.isFinite)
    ? o.strokeLineDash.map(fmt).join(" ")
    : "";
  const strokeDashOffset = typeof o.strokeLineDashOffset === "number" && Number.isFinite(o.strokeLineDashOffset)
    ? fmt(o.strokeLineDashOffset)
    : "";

  const parts: string[] = [];
  for (const set of sets) {
    if (!budget.take()) break;
    const d = opsToPathD(set.ops ?? []);
    if (!d) continue;
    if (set.type === "path") {
      const stroke = parseSafeColor(o.stroke, "#1e1e1e");
      if (stroke.color === "none") continue;
      const strokeOp = (stroke.opacity ?? 1) * opacity;
      const attrs = [
        `d="${d}"`,
        `fill="none"`,
        `stroke="${stroke.color}"`,
        `stroke-width="${fmt(strokeWidth)}"`,
        `stroke-linecap="round"`,
        `stroke-linejoin="round"`,
        strokeOp < 1 ? `stroke-opacity="${fmt(strokeOp)}"` : "",
        strokeDash ? `stroke-dasharray="${strokeDash}"` : "",
        strokeDashOffset ? `stroke-dashoffset="${strokeDashOffset}"` : "",
      ].filter(Boolean).join(" ");
      parts.push(`<path ${attrs}/>`);
    } else if (set.type === "fillPath") {
      const fill = parseSafeColor(o.fill, "none");
      if (fill.color === "none") continue;
      const fillOp = (fill.opacity ?? 1) * opacity;
      const rule = evenOddFill || drawable.shape === "curve" || drawable.shape === "polygon" ? ` fill-rule="evenodd"` : "";
      const opAttr = fillOp < 1 ? ` fill-opacity="${fmt(fillOp)}"` : "";
      parts.push(`<path d="${d}" fill="${fill.color}" stroke="none"${rule}${opAttr}/>`);
    } else if (set.type === "fillSketch") {
      const fill = parseSafeColor(o.fill, "none");
      if (fill.color === "none") continue;
      const fw = typeof o.fillWeight === "number" && Number.isFinite(o.fillWeight) && o.fillWeight > 0
        ? o.fillWeight
        : strokeWidth / 2;
      const fillOp = (fill.opacity ?? 1) * opacity;
      const fDash = Array.isArray(o.fillLineDash) && o.fillLineDash.every(Number.isFinite)
        ? o.fillLineDash.map(fmt).join(" ")
        : "";
      const attrs = [
        `d="${d}"`,
        `fill="none"`,
        `stroke="${fill.color}"`,
        `stroke-width="${fmt(fw)}"`,
        `stroke-linecap="round"`,
        fillOp < 1 ? `stroke-opacity="${fmt(fillOp)}"` : "",
        fDash ? `stroke-dasharray="${fDash}"` : "",
      ].filter(Boolean).join(" ");
      parts.push(`<path ${attrs}/>`);
    }
  }
  return parts.join("");
}

function stickyCommandsToPathD(commands: ReturnType<typeof getStickyNotePathCommands>): string {
  if (!commands.length) return "";
  return `${commands.map((cmd) => {
    if (cmd.type === "move") return `M${fmt(cmd.point.x)} ${fmt(cmd.point.y)}`;
    if (cmd.type === "line") return `L${fmt(cmd.point.x)} ${fmt(cmd.point.y)}`;
    return `Q${fmt(cmd.control.x)} ${fmt(cmd.control.y)} ${fmt(cmd.point.x)} ${fmt(cmd.point.y)}`;
  }).join(" ")} Z`;
}

function whiteboardFontFamily(fontFamily: number): string {
  if (fontFamily === 3 || fontFamily === 8) return FONT_MONO;
  return FONT_SANS;
}

function elementTransform(el: HydratedElement, map: ElementsMap, overrideX?: number, overrideY?: number, overrideCx?: number, overrideCy?: number): string {
  const x = overrideX ?? el.x;
  const y = overrideY ?? el.y;
  const deg = (el.angle * 180) / Math.PI;
  if (Math.abs(deg) < 1e-4) {
    return `translate(${fmt(x)} ${fmt(y)})`;
  }
  let cx = overrideCx;
  let cy = overrideCy;
  if (cx === undefined || cy === undefined) {
    try {
      const [x1, y1, x2, y2] = getElementAbsoluteCoords(el, map);
      cx = (x2 - x1) / 2 - (x - x1);
      cy = (y2 - y1) / 2 - (y - y1);
    } catch {
      cx = el.width / 2;
      cy = el.height / 2;
    }
  }
  return `translate(${fmt(x)} ${fmt(y)}) rotate(${fmt(deg)} ${fmt(cx)} ${fmt(cy)})`;
}

function renderGridSvg(viewport: BoundsTuple, gridSize: number, gridStep: number, bgHex: string, scale: number): string {
  const step = Math.max(10, Math.min(200, Math.round(gridSize)));
  if (step * scale < 8) return "";
  const [vx1, vy1, vx2, vy2] = viewport;
  const linesX = Math.floor((vx2 - vx1) / step);
  const linesY = Math.floor((vy2 - vy1) / step);
  if (linesX + linesY > 240) return "";
  const isDarkBg = hexLuminance(bgHex) < 0.35;
  const minorColor = isDarkBg ? "#ffffff" : "#000000";
  const startX = Math.floor(vx1 / step) * step;
  const startY = Math.floor(vy1 / step) * step;
  const minorParts: string[] = [];
  const majorParts: string[] = [];
  const majorEvery = Math.max(1, Math.min(20, Math.round(gridStep)));

  for (let gx = startX; gx <= vx2; gx += step) {
    const idx = Math.round(gx / step);
    const cmd = `M${fmt(gx)} ${fmt(vy1)}V${fmt(vy2)}`;
    (idx % majorEvery === 0 ? majorParts : minorParts).push(cmd);
  }
  for (let gy = startY; gy <= vy2; gy += step) {
    const idx = Math.round(gy / step);
    const cmd = `M${fmt(vx1)} ${fmt(gy)}H${fmt(vx2)}`;
    (idx % majorEvery === 0 ? majorParts : minorParts).push(cmd);
  }

  let out = "";
  if (minorParts.length) {
    out += `<path d="${minorParts.join("")}" stroke="${minorColor}" stroke-opacity="0.06" stroke-width="${fmt(1 / Math.max(0.5, scale))}" fill="none"/>`;
  }
  if (majorParts.length) {
    out += `<path d="${majorParts.join("")}" stroke="${minorColor}" stroke-opacity="0.12" stroke-width="${fmt(1 / Math.max(0.5, scale))}" fill="none"/>`;
  }
  return out;
}

export function renderWhiteboardSvg(
  data: unknown,
  elementIds?: readonly string[],
): RenderedSvg | null {
  const scene = storedToScene(data);
  if (!scene.elements.length) return null;

  // Validate explicit elementIds target before processing.
  let requestedIds: Set<string> | null = null;
  if (elementIds !== undefined) {
    if (!Array.isArray(elementIds)) return null;
    if (elementIds.length > 0) {
      const cleaned: string[] = [];
      for (const rawId of elementIds.slice(0, MAX_TARGET_IDS)) {
        if (typeof rawId !== "string") return null;
        const trimmed = rawId.trim();
        if (trimmed) cleaned.push(trimmed);
      }
      if (!cleaned.length) return null;
      requestedIds = new Set(cleaned);
    }
  }

  // Hydrate up to MAX_SCENE_ELEMENTS_SCAN live elements without mutating persisted data.
  const hydrated: HydratedElement[] = [];
  const scanLimit = Math.min(scene.elements.length, MAX_SCENE_ELEMENTS_SCAN);
  for (let i = 0; i < scanLimit; i++) {
    const el = hydrateElement(scene.elements[i], i);
    if (el) hydrated.push(el);
  }
  if (!hydrated.length) return null;

  const map = repairHydratedRefs(hydrated);
  const boundsById = new Map<string, BoundsTuple>();
  for (const el of hydrated) {
    const b = safeBoundsOf(el, map);
    if (b) boundsById.set(el.id, b);
  }
  if (!boundsById.size) return null;

  const fullSceneBounds = unionBoundsList([...boundsById.values()]);
  if (!fullSceneBounds) return null;

  // Determine viewport bounds: full scene OR focused bbox with generous surroundings.
  let viewport: BoundsTuple;
  const focusSet = new Set<string>();
  if (requestedIds) {
    for (const id of requestedIds) {
      if (map.has(id)) focusSet.add(id);
    }
    if (!focusSet.size) return null;

    // Expand focus set to include frame children and bound text / container pairs so the focus bbox is complete.
    const focusedFrameIds = new Set<string>();
    for (const id of [...focusSet]) {
      const el = map.get(id);
      if (!el) continue;
      if (el.type === "frame") focusedFrameIds.add(id);
      if (el.type === "text" && el.containerId && map.has(el.containerId)) focusSet.add(el.containerId);
      const boundText = getBoundTextElement(el, map);
      if (boundText) focusSet.add(boundText.id);
    }
    if (focusedFrameIds.size) {
      for (const el of hydrated) {
        if (el.frameId && focusedFrameIds.has(el.frameId)) focusSet.add(el.id);
      }
    }

    const focusBoxes: BoundsTuple[] = [];
    for (const id of focusSet) {
      const b = boundsById.get(id);
      if (b) focusBoxes.push(b);
    }
    const focusBounds = unionBoundsList(focusBoxes);
    if (!focusBounds) return null;

    const fw = Math.max(1, focusBounds[2] - focusBounds[0]);
    const fh = Math.max(1, focusBounds[3] - focusBounds[1]);
    // Surroundings margin: show neighboring elements, arrows, and frame context around the focused bbox.
    const marginX = Math.max(140, Math.min(480, fw * 0.45));
    const marginY = Math.max(140, Math.min(480, fh * 0.45));
    const scenePad = 48;
    const expanded: BoundsTuple = [
      focusBounds[0] - marginX,
      focusBounds[1] - marginY,
      focusBounds[2] + marginX,
      focusBounds[3] + marginY,
    ];
    // Trim excess empty whitespace beyond the padded outer scene boundary, while always preserving focus + 48px.
    viewport = [
      Math.min(focusBounds[0] - scenePad, Math.max(expanded[0], fullSceneBounds[0] - scenePad)),
      Math.min(focusBounds[1] - scenePad, Math.max(expanded[1], fullSceneBounds[1] - scenePad)),
      Math.max(focusBounds[2] + scenePad, Math.min(expanded[2], fullSceneBounds[2] + scenePad)),
      Math.max(focusBounds[3] + scenePad, Math.min(expanded[3], fullSceneBounds[3] + scenePad)),
    ];
  } else {
    const sw = Math.max(1, fullSceneBounds[2] - fullSceneBounds[0]);
    const sh = Math.max(1, fullSceneBounds[3] - fullSceneBounds[1]);
    const pad = Math.max(28, Math.min(64, Math.max(sw, sh) * 0.04));
    viewport = [
      fullSceneBounds[0] - pad,
      fullSceneBounds[1] - pad,
      fullSceneBounds[2] + pad,
      fullSceneBounds[3] + pad,
    ];
  }

  // Guard tiny spans and pathological extreme aspect ratios so the rendered raster is always legible.
  let viewW = viewport[2] - viewport[0];
  let viewH = viewport[3] - viewport[1];
  if (!Number.isFinite(viewW) || !Number.isFinite(viewH) || viewW <= 0 || viewH <= 0) return null;
  if (viewW < 80) {
    const extra = (80 - viewW) / 2;
    viewport = [viewport[0] - extra, viewport[1], viewport[2] + extra, viewport[3]];
    viewW = 80;
  }
  if (viewH < 80) {
    const extra = (80 - viewH) / 2;
    viewport = [viewport[0], viewport[1] - extra, viewport[2], viewport[3] + extra];
    viewH = 80;
  }
  if (viewW / viewH > MAX_ASPECT_RATIO) {
    const targetH = viewW / MAX_ASPECT_RATIO;
    const extra = (targetH - viewH) / 2;
    viewport = [viewport[0], viewport[1] - extra, viewport[2], viewport[3] + extra];
    viewH = targetH;
  } else if (viewH / viewW > MAX_ASPECT_RATIO) {
    const targetW = viewH / MAX_ASPECT_RATIO;
    const extra = (targetW - viewW) / 2;
    viewport = [viewport[0] - extra, viewport[1], viewport[2] + extra, viewport[3]];
    viewW = targetW;
  }

  const scale = Math.min(2, MAX_PREVIEW_WIDTH / viewW, MAX_PREVIEW_HEIGHT / viewH);
  const outW = Math.max(1, Math.min(MAX_PREVIEW_WIDTH, Math.round(viewW * scale)));
  const outH = Math.max(1, Math.min(MAX_PREVIEW_HEIGHT, Math.round(viewH * scale)));

  // Select visible elements intersecting the viewport (keeping containers, bound text, and frames consistent).
  const visibleIds = new Set<string>();
  for (const el of hydrated) {
    const b = boundsById.get(el.id);
    if (b && boundsIntersect(b, viewport)) visibleIds.add(el.id);
  }
  // Ensure focused elements, bound text/containers, and containing frames of visible elements are included.
  for (const id of focusSet) visibleIds.add(id);
  for (const id of [...visibleIds]) {
    const el = map.get(id);
    if (!el) continue;
    if (el.frameId && map.has(el.frameId)) visibleIds.add(el.frameId);
    if (el.type === "text" && el.containerId && map.has(el.containerId)) visibleIds.add(el.containerId);
    const bound = getBoundTextElement(el, map);
    if (bound) visibleIds.add(bound.id);
  }

  let visible = hydrated.filter((el) => visibleIds.has(el.id));
  if (!visible.length) return null;

  // Enforce element rendering cap, prioritizing focused elements and frames/shapes first.
  if (visible.length > MAX_RENDERED_ELEMENTS) {
    const priority = new Set<string>();
    for (const el of visible) {
      if (focusSet.has(el.id) || el.type === "frame") priority.add(el.id);
    }
    const kept: HydratedElement[] = [];
    for (const el of visible) {
      if (priority.has(el.id)) kept.push(el);
    }
    for (const el of visible) {
      if (kept.length >= MAX_RENDERED_ELEMENTS) break;
      if (!priority.has(el.id)) kept.push(el);
    }
    const keptSet = new Set(kept.map((el) => el.id));
    // Preserve original z-order.
    visible = visible.filter((el) => keptSet.has(el.id));
  }

  const bgColor = sanitizeOpaqueColor(scene.appState.viewBackgroundColor, "#ffffff");
  const nextId = createIdGen("nf-wb");
  const budget = createSvgBudget(MAX_SVG_NODES);
  const defs: string[] = [];
  const body: string[] = [];

  // Pre-register frame clipPaths with safe generated IDs (never raw frame.id).
  const frameClipIdMap = new Map<string, string>();
  for (const el of visible) {
    if (el.type !== "frame") continue;
    const clipId = nextId();
    frameClipIdMap.set(el.id, clipId);
    const tr = elementTransform(el, map);
    defs.push(
      `<clipPath id="${clipId}" clipPathUnits="userSpaceOnUse"><rect transform="${tr}" width="${fmt(el.width)}" height="${fmt(el.height)}" rx="${FRAME_RADIUS}" ry="${FRAME_RADIUS}"/></clipPath>`,
    );
  }

  const wrapWithFrameClip = (el: HydratedElement, content: string): string => {
    if (!content) return "";
    try {
      if (!isFrameClippable(el, map)) return content;
      const frame = getContainingFrame(el, map);
      const clipId = frame ? frameClipIdMap.get(frame.id) : undefined;
      return clipId ? `<g clip-path="url(#${clipId})">${content}</g>` : content;
    } catch {
      return content;
    }
  };

  const renderElement = (el: HydratedElement): string => {
    if (!budget.take()) return "";
    const containingFrame = getContainingFrame(el, map);
    const opacity = ((containingFrame?.opacity ?? 100) * el.opacity) / 10_000;
    if (opacity <= 0) return "";

    switch (el.type) {
      case "rectangle":
      case "diamond":
      case "ellipse": {
        try {
          const shape = ShapeCache.generateElementShape(el as never, EXPORT_RENDER_CONFIG) as RoughDrawable | null;
          if (!shape) return "";
          const paths = drawableToSvgPaths(shape, opacity, budget);
          if (!paths) return "";
          return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map)}">${paths}</g>`);
        } catch {
          return "";
        }
      }

      case "line":
      case "arrow": {
        try {
          const shapes = ShapeCache.generateElementShape(el as never, EXPORT_RENDER_CONFIG) as RoughDrawable[] | null;
          if (!Array.isArray(shapes) || !shapes.length) return "";
          const boundText = getBoundTextElement(el, map);
          let maskAttr = "";
          if (boundText) {
            try {
              const pos = LinearElementEditor.getBoundTextElementPosition(el as ExcalidrawLinearElement, boundText, map);
              if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
                const maskId = nextId();
                const mx = pos.x - BOUND_TEXT_PADDING;
                const my = pos.y - BOUND_TEXT_PADDING;
                const mw = boundText.width + BOUND_TEXT_PADDING * 2;
                const mh = boundText.height + BOUND_TEXT_PADDING * 2;
                defs.push(
                  `<mask id="${maskId}" maskUnits="userSpaceOnUse" x="${fmt(viewport[0])}" y="${fmt(viewport[1])}" width="${fmt(viewW)}" height="${fmt(viewH)}">`
                  + `<rect x="${fmt(viewport[0])}" y="${fmt(viewport[1])}" width="${fmt(viewW)}" height="${fmt(viewH)}" fill="#ffffff"/>`
                  + `<rect x="${fmt(mx)}" y="${fmt(my)}" width="${fmt(mw)}" height="${fmt(mh)}" rx="4" fill="#000000"/>`
                  + `</mask>`,
                );
                maskAttr = ` mask="url(#${maskId})"`;
              }
            } catch {
              // Skip label mask if arrow geometry cannot place bound text.
            }
          }
          const evenOdd = el.type === "line" && isPathALoop((el as ExcalidrawLinearElement).points) && el.backgroundColor !== "transparent";
          const inner = shapes.map((drawable) => drawableToSvgPaths(drawable, opacity, budget, evenOdd)).join("");
          if (!inner) return "";
          return wrapWithFrameClip(el, `<g${maskAttr}><g transform="${elementTransform(el, map)}">${inner}</g></g>`);
        } catch {
          return "";
        }
      }

      case "freedraw": {
        try {
          const shapes = ShapeCache.generateElementShape(el as never, EXPORT_RENDER_CONFIG) as (string | RoughDrawable)[] | null;
          if (!Array.isArray(shapes) || !shapes.length) return "";
          const stroke = parseSafeColor(el.strokeColor, "#1e1e1e");
          const parts: string[] = [];
          for (const item of shapes) {
            if (!budget.take()) break;
            if (typeof item === "string") {
              if (!item || stroke.color === "none" || !/^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\s]+$/.test(item)) continue;
              const op = (stroke.opacity ?? 1) * opacity;
              parts.push(`<path d="${item}" fill="${stroke.color}" stroke="none"${op < 1 ? ` fill-opacity="${fmt(op)}"` : ""}/>`);
            } else if (item && typeof item === "object") {
              parts.push(drawableToSvgPaths(item, opacity, budget, true));
            }
          }
          if (!parts.length) return "";
          return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map)}">${parts.join("")}</g>`);
        } catch {
          return "";
        }
      }

      case "stickynote": {
        try {
          const sticky = el as unknown as ExcalidrawStickyNoteElement;
          const shadowD = stickyCommandsToPathD(getStickyNotePathCommands(sticky, { shadow: true }));
          const bodyD = stickyCommandsToPathD(getStickyNotePathCommands(sticky, { shadow: false }));
          if (!bodyD) return "";
          const fill = parseSafeColor(el.backgroundColor, "#ffdf6b");
          const ink = parseSafeColor(el.strokeColor, "#1e1e1e");
          const parts: string[] = [];
          if (shadowD) parts.push(`<path d="${shadowD}" fill="#000000" fill-opacity="${STICKY_SHADOW_OPACITY}" stroke="none"/>`);
          parts.push(`<path d="${bodyD}" fill="${fill.color === "none" ? "#ffdf6b" : fill.color}" stroke="#000000" stroke-opacity="${STICKY_EDGE_OPACITY}" stroke-width="1"/>`);
          const footer = getStickyNoteFooter(sticky);
          if (footer && footer.text) {
            parts.push(
              `<text x="${fmt(footer.x)}" y="${fmt(footer.y)}" font-family="${FONT_SANS}" font-size="12" text-anchor="end" fill="${ink.color === "none" ? "#1e1e1e" : ink.color}" fill-opacity="0.55">${escapeXml(footer.text, 40)}</text>`,
            );
          }
          const opAttr = opacity < 1 ? ` opacity="${fmt(opacity)}"` : "";
          return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map)}"${opAttr}>${parts.join("")}</g>`);
        } catch {
          return "";
        }
      }

      case "text": {
        const textEl = el as unknown as ExcalidrawTextElement;
        const container = textEl.containerId ? map.get(textEl.containerId) : undefined;
        let x = el.x;
        let y = el.y;
        let cx: number | undefined;
        let cy: number | undefined;
        if (container && container.type === "arrow" && textEl.containerId) {
          const boundTextEl = textEl as ExcalidrawTextElementWithContainer;
          try {
            const [lx1, ly1, lx2, ly2] = getElementAbsoluteCoords(container, map);
            const pos = LinearElementEditor.getBoundTextElementPosition(container as ExcalidrawLinearElement, boundTextEl, map);
            if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
              x = pos.x;
              y = pos.y;
              cx = (lx2 - lx1) / 2 - (x - lx1);
              cy = (ly2 - ly1) / 2 - (y - ly1);
            }
          } catch {
            // Fall back to persisted text coordinates.
          }
        } else if (container && textEl.containerId && (!Number.isFinite(el.x) || !Number.isFinite(el.y))) {
          const boundTextEl = textEl as ExcalidrawTextElementWithContainer;
          try {
            const pos = computeBoundTextPosition(container as never, boundTextEl, map);
            if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
              x = pos.x;
              y = pos.y;
            }
          } catch {
            // Keep fallback.
          }
        }

        const rawText = (textEl.text || textEl.originalText || "").replace(/\r\n?/g, "\n");
        const lines = (textEl.text ? rawText.split("\n") : wrapPlainText(rawText, textEl.fontSize, Math.max(40, el.width))).slice(0, MAX_LINES_PER_TEXT);
        if (!lines.length) return "";

        const ink = parseSafeColor(el.strokeColor, "#1e1e1e");
        if (ink.color === "none") return "";
        const fillOp = (ink.opacity ?? 1) * opacity;
        const lineHeightPx = textEl.fontSize * (textEl.lineHeight || 1.25);
        const baseline = textEl.fontSize * 0.85;
        const anchorX = textEl.textAlign === "center" ? el.width / 2 : textEl.textAlign === "right" ? el.width : 0;
        const textAnchor = textEl.textAlign === "center" ? "middle" : textEl.textAlign === "right" ? "end" : "start";
        const family = whiteboardFontFamily(textEl.fontFamily);

        const textNodes: string[] = [];
        for (let idx = 0; idx < lines.length; idx++) {
          if (!budget.take()) break;
          const line = lines[idx];
          if (!line) continue;
          textNodes.push(
            `<text x="${fmt(anchorX)}" y="${fmt(idx * lineHeightPx + baseline)}" font-family="${family}" font-size="${fmt(textEl.fontSize)}" fill="${ink.color}"${fillOp < 1 ? ` fill-opacity="${fmt(fillOp)}"` : ""} text-anchor="${textAnchor}" xml:space="preserve">${escapeXml(line)}</text>`,
          );
        }
        if (!textNodes.length) return "";
        return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map, x, y, cx, cy)}">${textNodes.join("")}</g>`);
      }

      case "image": {
        const opAttr = opacity < 1 ? ` opacity="${fmt(opacity)}"` : "";
        const radius = el.roundness ? getCornerRadius(Math.min(el.width, el.height), el) : 6;
        const formula = formulaDataOf(el.customData);
        if (formula) {
          // Render whiteboard LaTeX formula elements as legible rounded math cards using their persisted TeX source.
          const mathText = formatMathDisplay(formula.latex, 240);
          const fontSize = Math.max(12, Math.min(28, Math.round(Math.min(el.height * 0.42, (el.width * 0.85) / Math.max(4, mathText.length * 0.6)))));
          const lines = wrapPlainText(mathText, fontSize, Math.max(30, el.width - 20)).slice(0, 4);
          const lineH = fontSize * 1.25;
          const startY = (el.height - lines.length * lineH) / 2 + fontSize * 0.85;
          const card = [
            `<rect x="0" y="0" width="${fmt(el.width)}" height="${fmt(el.height)}" rx="${fmt(Math.min(10, el.width / 2, el.height / 2))}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>`,
            ...lines.map((line, i) =>
              `<text x="${fmt(el.width / 2)}" y="${fmt(startY + i * lineH)}" font-family="DejaVu Serif, Liberation Serif, serif" font-size="${fmt(fontSize)}" font-style="italic" fill="#1e293b" text-anchor="middle">${escapeXml(line)}</text>`,
            ),
          ].join("");
          return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map)}"${opAttr}>${card}</g>`);
        }

        const generated = generatedImageDataOf(el.customData);
        const placeholder = renderPlaceholderCardSvg({
          x: 0,
          y: 0,
          w: el.width,
          h: el.height,
          kind: "image",
          title: generated ? "AI Image" : "Image",
          subtitle: generated ? generated.prompt.slice(0, 80) : undefined,
          radius,
          dashed: false,
        });
        return wrapWithFrameClip(el, `<g transform="${elementTransform(el, map)}"${opAttr}>${placeholder}</g>`);
      }

      case "frame": {
        const frameName = typeof (el as { name?: unknown }).name === "string" && (el as { name: string }).name.trim()
          ? (el as { name: string }).name.trim()
          : "Frame";
        const opAttr = opacity < 1 ? ` opacity="${fmt(opacity)}"` : "";
        const label = `<text x="0" y="${fmt(-6)}" font-family="${FONT_SANS}" font-size="${FRAME_NAME_FONT_SIZE}" fill="${FRAME_NAME_COLOR}">${escapeXml(cleanXmlText(frameName, 120))}</text>`;
        const outline = `<rect x="0" y="0" width="${fmt(el.width)}" height="${fmt(el.height)}" rx="${FRAME_RADIUS}" ry="${FRAME_RADIUS}" fill="none" stroke="${FRAME_STROKE}" stroke-width="${FRAME_STROKE_WIDTH}"/>`;
        return `<g transform="${elementTransform(el, map)}"${opAttr}>${outline}${label}</g>`;
      }

      default:
        return "";
    }
  };

  // Pass 1: Non-frame elements in z-order (bound text rendered right after its container, matching Excalidraw).
  for (const el of visible) {
    if (el.type === "frame") continue;
    if (el.type === "text" && el.containerId && map.has(el.containerId)) continue;
    const rendered = renderElement(el);
    if (rendered) body.push(rendered);
    const boundText = getBoundTextElement(el, map);
    if (boundText && visibleIds.has(boundText.id)) {
      const textRendered = renderElement(boundText as HydratedElement);
      if (textRendered) body.push(textRendered);
    }
  }

  // Pass 2: Frame outlines and names rendered on top, matching Excalidraw export order.
  for (const el of visible) {
    if (el.type !== "frame") continue;
    const rendered = renderElement(el);
    if (rendered) body.push(rendered);
  }

  const gridSvg = scene.appState.gridModeEnabled
    ? renderGridSvg(viewport, scene.appState.gridSize ?? 20, scene.appState.gridStep ?? 5, bgColor, scale)
    : "";

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${outH}" viewBox="${fmt(viewport[0])} ${fmt(viewport[1])} ${fmt(viewW)} ${fmt(viewH)}">`,
    defs.length ? `<defs>${defs.join("")}</defs>` : "",
    `<rect x="${fmt(viewport[0])}" y="${fmt(viewport[1])}" width="${fmt(viewW)}" height="${fmt(viewH)}" fill="${bgColor}"/>`,
    gridSvg,
    body.join(""),
    `</svg>`,
  ].join("");

  return { svg, width: outW, height: outH };
}
