import { convertToExcalidrawElements } from "@excalidraw/element";
import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";
import { MAX_CANVAS_BYTES, MAX_WHITEBOARD_ELEMENTS, validateCanvasData } from "@/lib/canvas-document";
import { NoteValidationError } from "@/lib/note-document";
import { withOpIndex, type OpCursor } from "@/lib/page-ai/observability";
import type { ProposalChange } from "@/lib/page-ai/types";
import { containerSizeForLabel, ensureTextMetrics, fitContainerLabel, fitFreeText, fitStickyNoteLabel, freeTextLayout } from "@/lib/whiteboard/ai-label";
import {
  addBoundRef,
  bindArrowEndpoints,
  bindingId,
  boxOfIds,
  buildScopeIndex,
  buildUnitIndex,
  containsBox,
  ELEMENT_GAP,
  elementBounds,
  elementUnit,
  findFreePosition,
  findFreeSpot,
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  frameUnitKey,
  getElementLabel,
  inferFlow,
  intersects,
  layoutBoxes,
  LayoutSession,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  rowsOf,
  shortLabel,
  unionBoxes,
  WhiteboardEditError,
  type AiLayout,
  type Box,
  type LayoutUnit,
  type UnitIndex,
} from "@/lib/whiteboard/ai-layout";
import { NUNITO_FONT_FAMILY, randomElementId } from "@/lib/whiteboard/mindmap/elements";
import { deleteMindmapNodes, mindmapFinder, readMindmapTrees, relayoutMindmaps, type MindmapChange, type SceneElement } from "@/lib/whiteboard/mindmap/editing";
import { mindmapDataOf } from "@/lib/whiteboard/mindmap/model";
import { sceneToStored, storedSize, storedToScene, type StoredWhiteboard, type WhiteboardElement } from "@/lib/whiteboard/scene";
import { withServerDom } from "@/lib/whiteboard/server-dom";
import { estimateLineWidth, wrapText } from "@/lib/whiteboard/text-measure";

export { elementBounds, WhiteboardEditError, type AiLayout } from "@/lib/whiteboard/ai-layout";

// AI のホワイトボード作成・編集エンジン（純粋 TS、座標はすべてサーバー側で決定論的に計算）。
// モデルはピクセル座標を一切出さず、構造化された操作（要素の追加・接続・更新・削除・枠への移動・整列・グループ化）だけを渡す。
// 新規要素は @excalidraw/element の convertToExcalidrawElements（withServerDom 内）で本物の Excalidraw 要素として生成し、
// sceneToStored + validateCanvasData("whiteboard", ...) を通して保存時と完全に同じ検証をかける。
// 置き場所・押し出し・枠の広げ方・矢印の合わせ方は ai-layout.ts、文字の折り返しと大きさは ai-label.ts。

// 1 回の呼び出しの操作の数。費用は要素数（MAX_WHITEBOARD_ELEMENTS）と保存の大きさの上限で抑えているので、
// 1 枚のボードへの変更を 1 回に収められるよう多めにする（同じボードへの提案を分けると、同じ版が元なので 1 つしか適用できない）。
export const MAX_AI_WHITEBOARD_OPS = 200;
export const MAX_AI_CREATE_ITEMS = 120;
export const MAX_AI_CREATE_FRAMES = 24;
export const MAX_AI_CREATE_CONNECTIONS = 150;
export const MAX_AI_TEXT_LENGTH = 2_000;
const MAX_FRAME_NAME_LENGTH = 120;
const DEFAULT_FRAME_WIDTH = 480;
const DEFAULT_FRAME_HEIGHT = 320;
// 「まとめて整理」で作る枠どうしの間隔。
const BLOCK_GAP = 48;
const INLINE_DATA = /^\s*data:/i;
const FILE_URL = /^\s*\/api\/pages\/files\?/i;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export const AI_SHAPE_TYPES = ["rectangle", "ellipse", "diamond", "stickynote", "text"] as const;
export type AiShapeType = (typeof AI_SHAPE_TYPES)[number];
export const AI_STROKE_STYLES = ["solid", "dashed", "dotted"] as const;
export type AiStrokeStyle = (typeof AI_STROKE_STYLES)[number];
export const AI_FONT_SIZES = ["small", "medium", "large", "xl"] as const;
export type AiFontSize = (typeof AI_FONT_SIZES)[number];
export const AI_PLACEMENTS = ["right", "below", "left", "above"] as const;
export type AiPlacement = (typeof AI_PLACEMENTS)[number];
export const AI_LAYOUTS = ["row", "column", "grid", "cluster"] as const;

const FONT_SIZE_PX: Record<AiFontSize, number> = { small: 16, medium: 20, large: 28, xl: 36 };

type ColorSwatch = { stroke: string; fill: string };

const NAMED_COLORS: Record<string, ColorSwatch> = {
  default: { stroke: "#1e1e1e", fill: "transparent" },
  neutral: { stroke: "#1e1e1e", fill: "transparent" },
  yellow: { stroke: "#e67700", fill: "#fff3bf" },
  blue: { stroke: "#1971c2", fill: "#d0ebff" },
  green: { stroke: "#2f9e44", fill: "#d3f9d8" },
  orange: { stroke: "#e8590c", fill: "#ffe8cc" },
  red: { stroke: "#e03131", fill: "#ffc9c9" },
  purple: { stroke: "#9c36b5", fill: "#f3d9fa" },
  teal: { stroke: "#0c8599", fill: "#c5f6fa" },
  pink: { stroke: "#c2255c", fill: "#ffdeeb" },
  gray: { stroke: "#495057", fill: "#f1f3f5" },
  grey: { stroke: "#495057", fill: "#f1f3f5" },
};

const STICKY_DEFAULT: ColorSwatch = { stroke: "#e67700", fill: "#fff3bf" };

function sanitizeText(raw: string, maxLength = MAX_AI_TEXT_LENGTH): string {
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").replace(LONE_SURROGATE, "").trim();
  const guarded = INLINE_DATA.test(cleaned)
    ? cleaned.replace(/data:/i, "data :")
    : FILE_URL.test(cleaned)
      ? cleaned.replace(/files\?/i, "files ?")
      : cleaned;
  return guarded.length > maxLength ? guarded.slice(0, maxLength).trimEnd() : guarded;
}

function resolveColors(type: string, color: string | null | undefined): { strokeColor: string; backgroundColor: string } {
  const key = typeof color === "string" ? color.trim().toLowerCase() : "";
  if (!key || key === "default" || key === "neutral") {
    if (type === "stickynote") return { strokeColor: STICKY_DEFAULT.stroke, backgroundColor: STICKY_DEFAULT.fill };
    return { strokeColor: "#1e1e1e", backgroundColor: "transparent" };
  }
  const named = NAMED_COLORS[key];
  if (named) {
    if (type === "text" || type === "arrow" || type === "line") return { strokeColor: named.stroke, backgroundColor: "transparent" };
    return { strokeColor: named.stroke, backgroundColor: named.fill };
  }
  if (HEX_COLOR.test(key)) {
    if (type === "text" || type === "arrow" || type === "line") return { strokeColor: key, backgroundColor: "transparent" };
    return { strokeColor: "#1e1e1e", backgroundColor: key };
  }
  throw new WhiteboardEditError(`Unsupported color "${color}". Use a color name (default, yellow, blue, green, orange, red, purple, teal, pink, gray) or a hex color like #d0ebff.`);
}

function fontSizePx(preset: AiFontSize | null | undefined, fallback = 20): number {
  return preset ? FONT_SIZE_PX[preset] : fallback;
}

const num = (value: unknown, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

// 新しい要素の大きさ。図形は折り返した文字が入る大きさ（文字そのものは折り返さずに渡し、Excalidraw が図形の幅で折り返す）。
// 見積もった大きさを、変換が文字を入れたあとの本当の大きさ（containerSizeForLabel）にそろえる。
// 自由な文字は ai-label.ts の freeTextLayout と同じ大きさ。
function measureBox(type: AiShapeType, text: string, fontSize: number): { width: number; height: number } {
  if (type === "text") {
    const laid = freeTextLayout(text || "Text", fontSize);
    return { width: Math.ceil(laid.width), height: Math.ceil(laid.height) };
  }
  const guess = guessShapeBox(type, text, fontSize);
  return containerSizeForLabel(type, guess.width, guess.height, text, fontSize);
}

function guessShapeBox(type: Exclude<AiShapeType, "text">, text: string, fontSize: number): { width: number; height: number } {
  const maxLineWidth = type === "stickynote" ? 220 : 240;
  const lines = text ? wrapText(text, fontSize, maxLineWidth) : [""];
  const longest = Math.max(0, ...lines.map((line) => estimateLineWidth(line, fontSize)));
  const lineHeight = fontSize * 1.28;
  const textHeight = Math.max(lineHeight, lines.length * lineHeight);

  if (type === "stickynote") {
    const width = Math.max(180, Math.min(280, Math.ceil(longest + 44)));
    const height = Math.max(140, Math.ceil(textHeight + 52));
    return { width, height };
  }
  if (type === "ellipse") {
    const width = Math.max(168, Math.ceil(longest * 1.28 + 48));
    const height = Math.max(88, Math.ceil(textHeight * 1.35 + 36));
    return { width, height };
  }
  if (type === "diamond") {
    const width = Math.max(184, Math.ceil(longest * 1.48 + 56));
    const height = Math.max(112, Math.ceil(textHeight * 1.55 + 48));
    return { width, height };
  }
  // rectangle
  const width = Math.max(150, Math.ceil(longest + 40));
  const height = Math.max(64, Math.ceil(textHeight + 28));
  return { width, height };
}

// 図形のラベルは改行を足さない元の文のまま渡す（Excalidraw が図形の幅で折り返し、originalText は元の文になる）。
// 自由な文字は、長ければ折り返した表示用の文と元の文を分けて持ち、幅を固定する（autoResize: false）。
function makeShapeSkeleton(opts: {
  id: string;
  type: AiShapeType;
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  fontSize: number;
  color?: string | null;
  strokeStyle?: AiStrokeStyle | null;
  frameId?: string | null;
}): Record<string, unknown> {
  const colors = resolveColors(opts.type, opts.color);
  if (opts.type === "text") {
    const original = opts.text || "Text";
    const laid = freeTextLayout(original, opts.fontSize);
    return {
      id: opts.id,
      type: "text",
      x: opts.x,
      y: opts.y,
      width: laid.width,
      height: laid.height,
      text: laid.text,
      originalText: original,
      autoResize: laid.autoResize,
      fontSize: opts.fontSize,
      fontFamily: NUNITO_FONT_FAMILY,
      textAlign: "left",
      verticalAlign: "top",
      strokeColor: colors.strokeColor,
      roughness: 0,
      ...(opts.frameId ? { frameId: opts.frameId } : {}),
    };
  }
  const base: Record<string, unknown> = {
    id: opts.id,
    type: opts.type,
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    strokeColor: colors.strokeColor,
    backgroundColor: colors.backgroundColor,
    fillStyle: "solid",
    strokeWidth: opts.type === "stickynote" ? 1 : 2,
    strokeStyle: opts.strokeStyle ?? "solid",
    roughness: 0,
    ...(opts.type === "rectangle" ? { roundness: { type: 3 } } : {}),
    ...(opts.frameId ? { frameId: opts.frameId } : {}),
  };
  if (opts.text) {
    base.label = {
      text: opts.text,
      fontSize: opts.fontSize,
      fontFamily: NUNITO_FONT_FAMILY,
      textAlign: "center",
      verticalAlign: "middle",
      strokeColor: "#1e1e1e",
    };
  }
  return base;
}

function makeArrowSkeleton(opts: {
  id: string;
  from: WhiteboardElement;
  to: WhiteboardElement;
  label?: string;
  color?: string | null;
  strokeStyle?: AiStrokeStyle | null;
  frameId?: string | null;
}): Record<string, unknown> {
  const from = elementBounds(opts.from);
  const to = elementBounds(opts.to);
  const colors = resolveColors("arrow", opts.color);
  const skeleton: Record<string, unknown> = {
    id: opts.id,
    type: "arrow",
    x: from.x + from.width / 2,
    y: from.y + from.height / 2,
    points: [[0, 0], [to.x + to.width / 2 - from.x - from.width / 2, to.y + to.height / 2 - from.y - from.height / 2]],
    strokeColor: colors.strokeColor,
    strokeWidth: 2,
    strokeStyle: opts.strokeStyle ?? "solid",
    roughness: 0,
    roundness: { type: 2 },
    startArrowhead: null,
    endArrowhead: "arrow",
    ...(opts.frameId ? { frameId: opts.frameId } : {}),
  };
  if (opts.label) {
    skeleton.label = {
      text: opts.label,
      fontSize: 16,
      fontFamily: NUNITO_FONT_FAMILY,
      textAlign: "center",
      verticalAlign: "middle",
      strokeColor: "#1e1e1e",
    };
  }
  return skeleton;
}

function convertSkeletons(skeletons: readonly Record<string, unknown>[]): WhiteboardElement[] {
  ensureTextMetrics();
  return withServerDom(() => {
    const raw = convertToExcalidrawElements(skeletons as unknown as ExcalidrawElementSkeleton[], { regenerateIds: false });
    const fixedWidths = new Map(skeletons
      .filter((s) => s.type === "text" && s.autoResize === false && typeof s.width === "number")
      .map((s) => [s.id as string, s.width as number]));
    // 幅を固定した文字は、変換が文字から測った幅ではなく、折り返した幅にする。
    return (raw as unknown as WhiteboardElement[]).map((el) => ({ ...el, roughness: 0, ...(fixedWidths.has(el.id) ? { width: fixedWidths.get(el.id) } : {}) }));
  });
}

function removeBoundRefs(el: WhiteboardElement, removedIds: ReadonlySet<string>) {
  if (!Array.isArray(el.boundElements)) return;
  const filtered = (el.boundElements as { id: string; type: string }[]).filter((item) => item && !removedIds.has(item.id));
  el.boundElements = filtered.length ? filtered : null;
}

const TEXT_CONTAINER_TYPES = new Set(["rectangle", "ellipse", "diamond", "stickynote", "arrow"]);

function finalizeWhiteboard(elements: readonly WhiteboardElement[], files: StoredWhiteboard["files"], appState: StoredWhiteboard["appState"]): StoredWhiteboard {
  const live = elements.filter((el) => el.isDeleted !== true);
  if (live.length > MAX_WHITEBOARD_ELEMENTS) {
    throw new WhiteboardEditError(`This edit would exceed the ${MAX_WHITEBOARD_ELEMENTS.toLocaleString("en-US")}-element whiteboard limit.`);
  }
  const stored = sceneToStored({ elements: live, files: files ?? {}, appState: appState ?? {} }).data;
  const plain = JSON.parse(JSON.stringify(stored)) as StoredWhiteboard;
  if (storedSize(plain) > MAX_CANVAS_BYTES.whiteboard) {
    throw new WhiteboardEditError("This edit would make the whiteboard larger than the 2 MB limit.");
  }
  try {
    validateCanvasData("whiteboard", plain);
  } catch (error) {
    if (error instanceof NoteValidationError) {
      throw new WhiteboardEditError(error.message);
    }
    throw error;
  }
  return plain;
}

// ---- Structured Create ----

export type StructuredCreateFrame = {
  ref: string;
  name: string;
  layout?: "row" | "column" | "grid" | null;
};

export type StructuredCreateItem = {
  ref: string;
  type: AiShapeType;
  text: string;
  color?: string | null;
  frameRef?: string | null;
};

export type StructuredCreateConnection = {
  fromRef: string;
  toRef: string;
  label?: string | null;
  color?: string | null;
};

export type StructuredCreateInput = {
  frames?: StructuredCreateFrame[] | null;
  items?: StructuredCreateItem[] | null;
  connections?: StructuredCreateConnection[] | null;
};

export function buildStructuredWhiteboard(
  input: StructuredCreateInput,
  newId: () => string = randomElementId,
): { data: StoredWhiteboard; summaryLines: string[]; focusIds: string[] } {
  const frames = input.frames ?? [];
  const items = input.items ?? [];
  const connections = input.connections ?? [];

  if (frames.length > MAX_AI_CREATE_FRAMES) {
    throw new WhiteboardEditError(`At most ${MAX_AI_CREATE_FRAMES} frames can be created at once.`);
  }
  if (items.length > MAX_AI_CREATE_ITEMS) {
    throw new WhiteboardEditError(`At most ${MAX_AI_CREATE_ITEMS} items can be created at once.`);
  }
  if (connections.length > MAX_AI_CREATE_CONNECTIONS) {
    throw new WhiteboardEditError(`At most ${MAX_AI_CREATE_CONNECTIONS} connections can be created at once.`);
  }

  const frameRefs = new Map<string, { id: string; spec: StructuredCreateFrame; items: { id: string; spec: StructuredCreateItem; box: { width: number; height: number } }[] }>();
  for (const frame of frames) {
    const ref = typeof frame.ref === "string" ? frame.ref.trim() : "";
    if (!ref || frameRefs.has(ref)) throw new WhiteboardEditError(`Duplicate or empty frame ref "${frame.ref}".`);
    const name = sanitizeText(typeof frame.name === "string" ? frame.name : "", MAX_FRAME_NAME_LENGTH) || "Frame";
    frameRefs.set(ref, { id: newId(), spec: { ...frame, ref, name }, items: [] });
  }

  const itemRefs = new Map<string, { id: string; spec: StructuredCreateItem; frameId: string | null; box: { width: number; height: number } }>();
  const unframedItems: { id: string; spec: StructuredCreateItem; box: { width: number; height: number } }[] = [];

  for (const item of items) {
    const ref = typeof item.ref === "string" ? item.ref.trim() : "";
    if (!ref || itemRefs.has(ref) || frameRefs.has(ref)) {
      throw new WhiteboardEditError(`Duplicate or empty item ref "${item.ref}".`);
    }
    if (!(AI_SHAPE_TYPES as readonly string[]).includes(item.type)) {
      throw new WhiteboardEditError(`Unsupported element type "${item.type}".`);
    }
    const text = sanitizeText(typeof item.text === "string" ? item.text : "");
    const fontSize = item.type === "stickynote" ? 18 : 20;
    const box = measureBox(item.type, text, fontSize);
    const id = newId();
    const frameRef = typeof item.frameRef === "string" && item.frameRef.trim() ? item.frameRef.trim() : null;
    if (frameRef && !frameRefs.has(frameRef)) {
      throw new WhiteboardEditError(`Unknown frameRef "${frameRef}" on item "${ref}".`);
    }
    const entry = { id, spec: { ...item, ref, text }, box };
    itemRefs.set(ref, { ...entry, frameId: frameRef ? frameRefs.get(frameRef)!.id : null });
    if (frameRef) frameRefs.get(frameRef)!.items.push(entry);
    else unframedItems.push(entry);
  }

  const skeletons: Record<string, unknown>[] = [];
  const focusIds: string[] = [];
  const summaryLines: string[] = [];

  // Place frames left-to-right (wrapping after 2 frames per row so boards stay balanced).
  const frameEntries = [...frameRefs.values()];
  const framePlacedSizes: { entry: (typeof frameEntries)[number]; width: number; height: number; childPositions: { x: number; y: number }[] }[] = [];
  for (const entry of frameEntries) {
    const layout: AiLayout = entry.spec.layout === "row" || entry.spec.layout === "column" ? entry.spec.layout : "grid";
    if (!entry.items.length) {
      framePlacedSizes.push({ entry, width: DEFAULT_FRAME_WIDTH, height: DEFAULT_FRAME_HEIGHT, childPositions: [] });
      continue;
    }
    const relPositions = layoutBoxes(entry.items.map((it) => it.box), layout, FRAME_PADDING, FRAME_TOP_PADDING);
    const bounds = unionBoxes(relPositions.map((pos, idx) => ({ ...pos, width: entry.items[idx].box.width, height: entry.items[idx].box.height })))!;
    const width = Math.max(MIN_FRAME_WIDTH, Math.ceil(bounds.x + bounds.width + FRAME_PADDING));
    const height = Math.max(MIN_FRAME_HEIGHT, Math.ceil(bounds.y + bounds.height + FRAME_PADDING));
    framePlacedSizes.push({ entry, width, height, childPositions: relPositions });
  }

  const frameOrigins = layoutBoxes(framePlacedSizes.map((f) => ({ width: f.width, height: f.height })), "grid", 80, 80);
  let maxBottom = 80;
  framePlacedSizes.forEach((fp, idx) => {
    const origin = frameOrigins[idx];
    const childIds = fp.entry.items.map((it) => it.id);
    skeletons.push({
      id: fp.entry.id,
      type: "frame",
      name: fp.entry.spec.name,
      x: origin.x,
      y: origin.y,
      width: fp.width,
      height: fp.height,
      children: childIds,
    });
    focusIds.push(fp.entry.id);
    // 概要は 1 項目 1 行（表示するときの翻訳が行ごとに形を見る）。枠の名前の改行はここでだけ空白にする。
    summaryLines.push(`Frame "${fp.entry.spec.name.replace(/\n+/g, " ")}" (${fp.entry.items.length} item${fp.entry.items.length === 1 ? "" : "s"})`);
    fp.entry.items.forEach((it, cIdx) => {
      const pos = fp.childPositions[cIdx];
      const fontSize = it.spec.type === "stickynote" ? 18 : 20;
      skeletons.push(makeShapeSkeleton({
        id: it.id,
        type: it.spec.type,
        x: origin.x + pos.x,
        y: origin.y + pos.y,
        width: it.box.width,
        height: it.box.height,
        text: it.spec.text,
        fontSize,
        color: it.spec.color,
        frameId: fp.entry.id,
      }));
      focusIds.push(it.id);
    });
    maxBottom = Math.max(maxBottom, origin.y + fp.height);
  });

  if (unframedItems.length) {
    const startY = framePlacedSizes.length ? maxBottom + 72 : 80;
    const layout: AiLayout = connections.length && unframedItems.length <= 6 ? "row" : "grid";
    const positions = layoutBoxes(unframedItems.map((it) => it.box), layout, 80, startY);
    unframedItems.forEach((it, idx) => {
      const pos = positions[idx];
      const fontSize = it.spec.type === "stickynote" ? 18 : 20;
      skeletons.push(makeShapeSkeleton({
        id: it.id,
        type: it.spec.type,
        x: pos.x,
        y: pos.y,
        width: it.box.width,
        height: it.box.height,
        text: it.spec.text,
        fontSize,
        color: it.spec.color,
      }));
      focusIds.push(it.id);
      if (it.spec.text) summaryLines.push(`- ${it.spec.type}: ${shortLabel(it.spec.text, it.spec.type)}`);
    });
  }

  // Convert shapes/frames first so we have accurate bounds for arrows.
  const elements = skeletons.length ? convertSkeletons(skeletons) : [];
  const byId = new Map(elements.map((el) => [el.id, el]));

  // Add connections as bound arrows.
  for (const conn of connections) {
    const fromEntry = itemRefs.get(conn.fromRef?.trim() ?? "");
    const toEntry = itemRefs.get(conn.toRef?.trim() ?? "");
    if (!fromEntry || !toEntry) {
      throw new WhiteboardEditError(`Connection refers to unknown item ref ("${conn.fromRef}" -> "${conn.toRef}").`);
    }
    if (fromEntry.id === toEntry.id) {
      throw new WhiteboardEditError(`Connection cannot link item "${conn.fromRef}" to itself.`);
    }
    const fromEl = byId.get(fromEntry.id)!;
    const toEl = byId.get(toEntry.id)!;
    const sharedFrame = fromEntry.frameId && fromEntry.frameId === toEntry.frameId ? fromEntry.frameId : null;
    const label = typeof conn.label === "string" && conn.label.trim() ? sanitizeText(conn.label, 200) : "";
    const arrowId = newId();
    const converted = convertSkeletons([makeArrowSkeleton({ id: arrowId, from: fromEl, to: toEl, label, color: conn.color, frameId: sharedFrame })]);
    const arrowEl = converted.find((el) => el.id === arrowId)!;
    bindArrowEndpoints(arrowEl, fromEl, toEl);
    centerArrowLabels(arrowEl, converted);
    for (const part of converted) {
      if (sharedFrame) part.frameId = sharedFrame;
      elements.push(part);
      byId.set(part.id, part);
    }
    focusIds.push(arrowId);
  }

  const data = finalizeWhiteboard(elements, {}, {});
  return { data, summaryLines, focusIds };
}

// 結び直した矢印の文字を、矢印の外接矩形の中央に置く。
function centerArrowLabels(arrow: WhiteboardElement, parts: readonly WhiteboardElement[]) {
  const box = elementBounds(arrow);
  for (const label of parts) {
    if (label.type !== "text" || label.containerId !== arrow.id) continue;
    label.x = Math.round(box.x + (box.width - num(label.width)) / 2);
    label.y = Math.round(box.y + (box.height - num(label.height)) / 2);
  }
}

// ---- Structured Edit ----

export type WhiteboardEditOp = {
  op: "add_element" | "add_frame" | "connect" | "update_element" | "delete_elements" | "set_frame" | "arrange" | "group_elements";
  ref?: string | null;
  elementType?: AiShapeType | null;
  elementId?: string | null;
  elementIds?: string[] | null;
  text?: string | null;
  color?: string | null;
  strokeStyle?: AiStrokeStyle | null;
  fontSize?: AiFontSize | null;
  fromId?: string | null;
  toId?: string | null;
  frameId?: string | null;
  nearId?: string | null;
  placement?: AiPlacement | null;
  layout?: AiLayout | null;
  ungroup?: boolean | null;
};

export type WhiteboardEditResult = {
  data: StoredWhiteboard;
  changes: ProposalChange[];
  focusIds: string[];
  unchanged: boolean;
};

function applyMindmapChangeToArray(elements: WhiteboardElement[], change: MindmapChange): WhiteboardElement[] {
  const next = elements.map((el) => {
    const patch = change.patches.get(el.id);
    return patch ? { ...el, ...patch } : el;
  });
  if (change.added.length) {
    const created = convertSkeletons(change.added as Record<string, unknown>[]);
    next.push(...created);
  }
  return next;
}

// 指定された要素を、一緒に動く単位にまとめる（指定の順。同じ単位は 1 回）。
function unitsForSeeds(seeds: readonly WhiteboardElement[], index: UnitIndex): LayoutUnit[] {
  const out: LayoutUnit[] = [];
  const seen = new Set<string>();
  for (const el of seeds) {
    const unit = index.unitOf(el.id);
    if (!unit || seen.has(unit.key)) continue;
    seen.add(unit.key);
    out.push(unit);
  }
  return out;
}

// 枠の中の単位を読む順（上の行から、行の中は左から）に。
function readingOrder(units: readonly LayoutUnit[]): LayoutUnit[] {
  return rowsOf(units.map((unit) => ({ box: unit.box, unit }))).flat().map((item) => item.unit);
}

// 「まとめて整理」（新しい枠の名前を付けた arrange）を 1 回の呼び出しで何回もするとき、作る枠を、
// 整理する要素全体の元の左上から 1 行（5 つ以上なら格子）に並べる。手を付けない要素には重ねない。
type RegroupPlan = { pending: Set<string>; origin: { x: number; y: number } | null; cols: number; placed: number; rowX: number; rowY: number; rowBottom: number };

// 途中で投げたエラーには、何番目の操作だったかをログのために付ける（observability.ts の withOpIndex）。
export function applyWhiteboardEdits(
  currentData: unknown,
  rawOps: unknown,
  rawNewId: () => string = randomElementId,
): WhiteboardEditResult {
  return withOpIndex((at) => applyWhiteboardEditsAt(currentData, rawOps, rawNewId, at));
}

function applyWhiteboardEditsAt(
  currentData: unknown,
  rawOps: unknown,
  rawNewId: () => string,
  at: OpCursor,
): WhiteboardEditResult {
  if (!Array.isArray(rawOps)) {
    throw new WhiteboardEditError("operations must be an array.");
  }
  if (rawOps.length > MAX_AI_WHITEBOARD_OPS) {
    throw new WhiteboardEditError(`At most ${MAX_AI_WHITEBOARD_OPS} operations are allowed in one call (this call has ${rawOps.length}). Put all changes for this whiteboard in one call and combine operations (for example one delete_elements, set_frame or arrange with many elementIds) to stay within the limit. Do not split the changes into several proposals: each proposal is based on the same version of the whiteboard, so only one of them could be applied.`);
  }

  const initialScene = storedToScene(currentData);
  const beforeStored = sceneToStored({ elements: initialScene.elements, files: initialScene.files, appState: initialScene.appState }).data;
  const beforeJson = JSON.stringify(beforeStored);

  // Clone elements cleanly so we never mutate caller's objects.
  let elements: WhiteboardElement[] = JSON.parse(JSON.stringify(initialScene.elements)) as WhiteboardElement[];
  const files = initialScene.files;
  const appState = initialScene.appState;

  const usedIds = new Set<string>(elements.map((el) => el.id));
  const newId = (): string => {
    let candidate = rawNewId();
    let tries = 0;
    while (usedIds.has(candidate) && tries < 10_000) {
      candidate = rawNewId();
      tries += 1;
    }
    if (usedIds.has(candidate)) candidate = randomElementId();
    usedIds.add(candidate);
    return candidate;
  };

  const refMap = new Map<string, string>();
  const changes: ProposalChange[] = [];
  const focusIds = new Set<string>();
  const session = new LayoutSession(() => elements);

  const findLive = (idOrRef: string): WhiteboardElement | undefined => {
    const resolved = refMap.get(idOrRef) ?? idOrRef;
    return elements.find((el) => el.isDeleted !== true && el.id === resolved);
  };
  const resolveContainer = (idOrRef: string): WhiteboardElement | undefined => {
    const el = findLive(idOrRef);
    if (!el) return undefined;
    if (el.type === "text" && typeof el.containerId === "string" && el.containerId) {
      const container = findLive(el.containerId);
      if (container && container.type !== "frame") return container;
    }
    return el;
  };
  const registerRef = (ref: unknown, id: string) => {
    if (typeof ref !== "string" || !ref.trim()) return;
    const key = ref.trim();
    if (refMap.has(key)) throw new WhiteboardEditError(`Duplicate local ref "${key}".`);
    refMap.set(key, id);
  };
  const addElements = (parts: readonly WhiteboardElement[]) => {
    elements.push(...parts);
    for (const part of parts) session.added(part);
  };
  const frameOf = (el: WhiteboardElement): WhiteboardElement | null => {
    if (typeof el.frameId !== "string") return null;
    const frame = findLive(el.frameId);
    return frame && frame.type === "frame" ? frame : null;
  };
  const obstacleBoxes = (excludeIds: ReadonlySet<string> = new Set(), onlyFrameId?: string | null): Box[] => {
    const out: Box[] = [];
    for (const el of elements) {
      if (el.isDeleted === true || excludeIds.has(el.id)) continue;
      if (el.type === "text" && typeof el.containerId === "string" && el.containerId) continue;
      if (onlyFrameId !== undefined) {
        if ((el.frameId ?? null) !== onlyFrameId) continue;
        if (el.type === "frame") continue;
      }
      out.push(elementBounds(el));
    }
    return out;
  };
  const currentBox = (unit: LayoutUnit): Box => boxOfIds(elements, unit.ids) ?? unit.box;
  // 単位を左上が (x, y) に来るように動かす。
  const moveUnitTo = (unit: LayoutUnit, x: number, y: number) => {
    const box = currentBox(unit);
    session.translate(unit.ids, Math.round(x - box.x), Math.round(y - box.y));
  };
  const setUnitsFrame = (units: readonly LayoutUnit[], frameId: string | null) => {
    let changed = false;
    for (const unit of units) {
      for (const id of unit.ids) {
        const el = findLive(id);
        if (!el || (el.frameId ?? null) === frameId) continue;
        el.frameId = frameId;
        session.noteBefore(el);
        changed = true;
      }
    }
    return changed;
  };
  const focusUnits = (units: readonly LayoutUnit[]) => {
    for (const unit of units) {
      for (const id of unit.ids) {
        const el = findLive(id);
        if (el && !(el.type === "text" && el.containerId)) focusIds.add(id);
      }
    }
  };
  // 単位を layout に並べ、左上を (originX, originY) にする。
  const placeUnits = (units: readonly LayoutUnit[], layout: AiLayout, originX: number, originY: number, align: "center" | "start" = "center") => {
    const boxes = units.map(currentBox);
    const sizes = boxes.map((b) => ({ width: Math.max(40, b.width), height: Math.max(40, b.height) }));
    const positions = layoutBoxes(sizes, layout, Math.round(originX), Math.round(originY), align);
    units.forEach((unit, idx) => moveUnitTo(unit, positions[idx].x, positions[idx].y));
  };
  // いちばん上の単位の箱（exclude の要素は除く）。枠は、除いた中身を数えない枠と残りの中身の箱にする
  // （枠から外へ動かす要素を数えると、その枠そのものが障害物から抜けてしまう）。
  const topObstacles = (exclude: ReadonlySet<string>): Box[] => {
    const out: Box[] = [];
    for (const unit of buildUnitIndex(elements).inScope(null)) {
      const rest = unit.ids.filter((id) => !exclude.has(id));
      if (!rest.length || (!unit.frame && rest.length < unit.ids.length)) continue;
      const box = unit.frame && rest.length < unit.ids.length ? boxOfIds(elements, rest) : unit.box;
      if (box) out.push(box);
    }
    return out;
  };
  // 単位を layout に並べたまとまりを、元の左上から、scope（枠の中か、いちばん上）のほかの単位に重ならない所へ置く。
  const placeBlock = (units: readonly LayoutUnit[], layout: AiLayout, scope: string | null, align: "center" | "start" = "center") => {
    const ownIds = new Set(units.flatMap((unit) => unit.ids));
    const boxes = units.map(currentBox);
    const sizes = boxes.map((b) => ({ width: Math.max(40, b.width), height: Math.max(40, b.height) }));
    const rel = layoutBoxes(sizes, layout, 0, 0, align);
    const block = unionBoxes(rel.map((pos, idx) => ({ ...pos, ...sizes[idx] })))!;
    const origin = unionBoxes(boxes)!;
    const obstacles = scope === null
      ? topObstacles(ownIds)
      : buildScopeIndex(elements, scope).inScope(scope).filter((unit) => !unit.ids.some((id) => ownIds.has(id))).map((unit) => unit.box);
    const flow = scope ? inferFlow(obstacles) : null;
    const pos = findFreeSpot({ x: origin.x, y: origin.y }, block, obstacles, { direction: flow === "column" ? "below" : "right" });
    units.forEach((unit, idx) => moveUnitTo(unit, pos.x + rel[idx].x - block.x, pos.y + rel[idx].y - block.y));
  };
  const lockedError = (i: number, name: string) => new WhiteboardEditError(`Operation #${i + 1} (${name}): one or more of the elements it has to move are locked (or grouped with a locked element). Unlock them first, or leave them out of this operation.`);

  // 新しい枠の名前を付けた arrange（枠を指定しないもの）をまとめて見ておく。
  const regroup: RegroupPlan = (() => {
    const pending = new Set<string>();
    const index = buildUnitIndex(elements);
    let count = 0;
    const boxes: Box[] = [];
    for (const raw of rawOps) {
      const op = raw as WhiteboardEditOp | null;
      if (!op || typeof op !== "object" || op.op !== "arrange") continue;
      if (typeof op.text !== "string" || !op.text.trim() || (typeof op.frameId === "string" && op.frameId.trim())) continue;
      count += 1;
      for (const rawId of Array.isArray(op.elementIds) ? op.elementIds : []) {
        if (typeof rawId !== "string") continue;
        const el = resolveContainer(rawId.trim());
        if (!el || el.type === "frame") continue;
        const unit = index.unitOf(el.id);
        if (!unit) continue;
        for (const id of unit.ids) pending.add(id);
        boxes.push(unit.box);
      }
    }
    const union = unionBoxes(boxes);
    const origin = union ? { x: Math.round(union.x), y: Math.round(union.y) } : null;
    return { pending, origin, cols: count <= 4 ? Math.max(1, count) : Math.ceil(Math.sqrt(count)), placed: 0, rowX: origin?.x ?? 0, rowY: origin?.y ?? 0, rowBottom: origin?.y ?? 0 };
  })();
  // 「まとめて整理」の次の枠の置き場所。
  const placeRegroupBlock = (size: { width: number; height: number }, own: readonly LayoutUnit[]): { x: number; y: number } => {
    const ownIds = new Set(own.flatMap((unit) => unit.ids));
    if (!regroup.origin) {
      const box = unionBoxes(own.map(currentBox))!;
      regroup.origin = { x: Math.round(box.x), y: Math.round(box.y) };
      regroup.rowX = regroup.origin.x;
      regroup.rowY = regroup.origin.y;
      regroup.rowBottom = regroup.origin.y;
    }
    if (regroup.placed > 0 && regroup.placed % regroup.cols === 0) {
      regroup.rowX = regroup.origin.x;
      regroup.rowY = regroup.rowBottom + BLOCK_GAP;
    }
    const obstacles = topObstacles(new Set([...ownIds, ...regroup.pending]));
    const pos = findFreeSpot({ x: regroup.rowX, y: regroup.rowY }, size, obstacles);
    regroup.placed += 1;
    regroup.rowX = pos.x + size.width + BLOCK_GAP;
    regroup.rowBottom = Math.max(regroup.rowBottom, pos.y + size.height);
    for (const id of ownIds) regroup.pending.delete(id);
    return pos;
  };

  for (let i = 0; i < rawOps.length; i++) {
    at.opIndex = i;
    const raw = rawOps[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new WhiteboardEditError(`Operation #${i + 1} must be an object.`);
    }
    const op = raw as WhiteboardEditOp;

    if (op.op === "add_element") {
      if (!op.elementType || !(AI_SHAPE_TYPES as readonly string[]).includes(op.elementType)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (add_element): elementType must be one of ${AI_SHAPE_TYPES.join(", ")}.`);
      }
      const text = typeof op.text === "string" ? sanitizeText(op.text) : "";
      const fSize = fontSizePx(op.fontSize, op.elementType === "stickynote" ? 18 : 20);
      const box = measureBox(op.elementType, text, fSize);
      const id = newId();

      let targetFrame: WhiteboardElement | null = null;
      if (typeof op.frameId === "string" && op.frameId.trim()) {
        const frame = findLive(op.frameId.trim());
        if (!frame || frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1}: frame "${op.frameId}" not found.`);
        targetFrame = frame;
      }
      const hasNear = typeof op.nearId === "string" && op.nearId.trim().length > 0;
      const anchor = hasNear ? resolveContainer(op.nearId!.trim()) : undefined;
      // 枠の中の要素の隣に置くなら、枠を指定しなくても同じ枠に入れる。
      if (!targetFrame && anchor && anchor.type !== "frame") targetFrame = frameOf(anchor);
      const placement: AiPlacement = op.placement ?? "right";
      const besideAnchor = (aBox: Box) => placement === "below"
        ? { x: aBox.x, y: aBox.y + aBox.height + ELEMENT_GAP }
        : placement === "above"
          ? { x: aBox.x, y: aBox.y - box.height - ELEMENT_GAP }
          : placement === "left"
            ? { x: aBox.x - box.width - ELEMENT_GAP, y: aBox.y }
            : { x: aBox.x + aBox.width + ELEMENT_GAP, y: aBox.y };

      let pos: { x: number; y: number };
      if (targetFrame) {
        const insideObstacles = buildScopeIndex(elements, targetFrame.id).inScope(targetFrame.id).map((unit) => unit.box);
        if (anchor && frameOf(anchor)?.id === targetFrame.id) {
          pos = findFreePosition(besideAnchor(elementBounds(anchor)), box, insideObstacles, placement);
        } else {
          pos = session.nextSlot(targetFrame.id, box);
        }
      } else if (hasNear) {
        if (!anchor) throw new WhiteboardEditError(`Operation #${i + 1}: nearId "${op.nearId}" not found.`);
        pos = findFreePosition(besideAnchor(elementBounds(anchor)), box, obstacleBoxes(), placement);
      } else {
        const allBoxes = obstacleBoxes();
        const union = unionBoxes(allBoxes);
        const desired = union ? { x: union.x, y: union.y + union.height + ELEMENT_GAP * 1.5 } : { x: 100, y: 100 };
        pos = findFreePosition(desired, box, allBoxes, "right");
      }

      const created = convertSkeletons([makeShapeSkeleton({
        id,
        type: op.elementType,
        x: pos.x,
        y: pos.y,
        width: box.width,
        height: box.height,
        text,
        fontSize: fSize,
        color: op.color,
        strokeStyle: op.strokeStyle,
        frameId: targetFrame?.id ?? null,
      })]);
      for (const el of created) {
        if (targetFrame) el.frameId = targetFrame.id;
      }
      addElements(created);
      if (targetFrame) session.growFrame(targetFrame.id);
      registerRef(op.ref, id);
      focusIds.add(id);
      const label = shortLabel(text, op.elementType);
      changes.push({
        op: "add",
        block: 0,
        target: { type: "elements", count: 1, name: label },
        after: `${op.elementType}: ${text || "(empty)"}`,
      });
      continue;
    }

    if (op.op === "add_frame") {
      const name = sanitizeText(typeof op.text === "string" ? op.text : "", MAX_FRAME_NAME_LENGTH) || "Frame";
      const id = newId();
      const childInputs = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      const children: WhiteboardElement[] = [];
      const seenChild = new Set<string>();
      for (const rawId of childInputs) {
        const target = resolveContainer(rawId.trim());
        if (!target) throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): element "${rawId}" not found.`);
        if (target.type === "frame") throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): cannot nest frame "${rawId}" inside another frame.`);
        if (!seenChild.has(target.id)) {
          seenChild.add(target.id);
          children.push(target);
        }
      }
      // グループの仲間・付いた文字・同じ絵の線も一緒に枠に入れる。
      const childUnits = children.length ? unitsForSeeds(children, buildUnitIndex(elements)) : [];

      let frameBox: Box;
      let contentBox: Box | null = null;
      if (childUnits.length) {
        contentBox = unionBoxes(childUnits.map(currentBox))!;
        frameBox = {
          x: Math.round(contentBox.x - FRAME_PADDING),
          y: Math.round(contentBox.y - FRAME_TOP_PADDING),
          width: Math.round(contentBox.width + FRAME_PADDING * 2),
          height: Math.round(contentBox.height + FRAME_TOP_PADDING + FRAME_PADDING),
        };
        // 子がほかの枠の中にある（枠は入れ子にできない）か、子の間にほかの要素が挟まっているときは、
        // 子をまとまりのまま空いた所へ移してから枠で囲む（その場で囲むと、ほかの要素が枠に重なる）。
        const ownIds = new Set(childUnits.flatMap((unit) => unit.ids));
        const others = topObstacles(ownIds);
        const content = contentBox;
        if (childUnits.some((unit) => unit.scope !== null) || others.some((box) => intersects(box, content))) {
          if (childUnits.some((unit) => unit.locked)) throw lockedError(i, "add_frame");
          const pos = findFreeSpot({ x: frameBox.x, y: frameBox.y }, frameBox, others);
          session.translate(ownIds, Math.round(pos.x - frameBox.x), Math.round(pos.y - frameBox.y));
          frameBox = { ...frameBox, x: Math.round(pos.x), y: Math.round(pos.y) };
          contentBox = null;
        }
      } else {
        const allBoxes = obstacleBoxes();
        const union = unionBoxes(allBoxes);
        let desired = union ? { x: union.x, y: union.y + union.height + ELEMENT_GAP * 2 } : { x: 80, y: 80 };
        if (typeof op.nearId === "string" && op.nearId.trim()) {
          const anchor = resolveContainer(op.nearId.trim());
          if (!anchor) throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): nearId "${op.nearId}" not found.`);
          const aBox = elementBounds(anchor);
          const placement: AiPlacement = op.placement ?? "right";
          desired = placement === "below"
            ? { x: aBox.x, y: aBox.y + aBox.height + ELEMENT_GAP * 1.5 }
            : placement === "above"
              ? { x: aBox.x, y: aBox.y - DEFAULT_FRAME_HEIGHT - ELEMENT_GAP * 1.5 }
              : placement === "left"
                ? { x: aBox.x - DEFAULT_FRAME_WIDTH - ELEMENT_GAP * 1.5, y: aBox.y }
                : { x: aBox.x + aBox.width + ELEMENT_GAP * 1.5, y: aBox.y };
        }
        const pos = findFreePosition(desired, { width: DEFAULT_FRAME_WIDTH, height: DEFAULT_FRAME_HEIGHT }, allBoxes, op.placement ?? "right");
        frameBox = { x: pos.x, y: pos.y, width: DEFAULT_FRAME_WIDTH, height: DEFAULT_FRAME_HEIGHT };
      }

      const [frameEl] = convertSkeletons([{
        id,
        type: "frame",
        name,
        x: frameBox.x,
        y: frameBox.y,
        width: frameBox.width,
        height: frameBox.height,
        children: [],
      }]);
      addElements([frameEl]);
      setUnitsFrame(childUnits, id);
      // 子の周りに付けた余白が新しく重なる、まわりの要素・枠をよける。
      if (contentBox) session.makeRoom(new Set([frameUnitKey(id)]), [{ before: contentBox, after: frameBox }], null, { locked: "skip" });
      registerRef(op.ref, id);
      focusIds.add(id);
      changes.push({
        op: "add",
        block: 0,
        target: { type: "elements", count: 1, name },
        after: children.length ? `Frame "${name}" (${children.length} element${children.length === 1 ? "" : "s"})` : `Frame "${name}"`,
      });
      continue;
    }

    if (op.op === "connect") {
      if (typeof op.fromId !== "string" || !op.fromId.trim() || typeof op.toId !== "string" || !op.toId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (connect): fromId and toId are required.`);
      }
      const fromEl = resolveContainer(op.fromId.trim());
      const toEl = resolveContainer(op.toId.trim());
      if (!fromEl) throw new WhiteboardEditError(`Operation #${i + 1} (connect): source element "${op.fromId}" not found.`);
      if (!toEl) throw new WhiteboardEditError(`Operation #${i + 1} (connect): target element "${op.toId}" not found.`);
      if (fromEl.type === "frame" || toEl.type === "frame") {
        throw new WhiteboardEditError(`Operation #${i + 1} (connect): cannot connect a frame directly; connect elements instead.`);
      }
      if (fromEl.id === toEl.id) {
        throw new WhiteboardEditError(`Operation #${i + 1} (connect): cannot connect an element to itself.`);
      }
      const arrowId = newId();
      const label = typeof op.text === "string" && op.text.trim() ? sanitizeText(op.text, 200) : "";
      const sharedFrame = typeof fromEl.frameId === "string" && fromEl.frameId === toEl.frameId ? fromEl.frameId : null;
      const converted = convertSkeletons([makeArrowSkeleton({
        id: arrowId,
        from: fromEl,
        to: toEl,
        label,
        color: op.color,
        strokeStyle: op.strokeStyle,
        frameId: sharedFrame,
      })]);
      const arrowEl = converted.find((el) => el.id === arrowId)!;
      bindArrowEndpoints(arrowEl, fromEl, toEl);
      centerArrowLabels(arrowEl, converted);
      for (const part of converted) {
        if (sharedFrame) part.frameId = sharedFrame;
      }
      addElements(converted);
      registerRef(op.ref, arrowId);
      focusIds.add(arrowId);
      const fromName = shortLabel(getElementLabel(elements, fromEl), fromEl.type);
      const toName = shortLabel(getElementLabel(elements, toEl), toEl.type);
      changes.push({
        op: "add",
        block: 0,
        target: { type: "elements", count: 1, name: label || `${fromName} -> ${toName}` },
        after: label ? `${fromName} -> ${toName} ("${label}")` : `${fromName} -> ${toName}`,
      });
      continue;
    }

    if (op.op === "update_element") {
      if (typeof op.elementId !== "string" || !op.elementId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): elementId is required.`);
      }
      const target = resolveContainer(op.elementId.trim());
      if (!target) throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element "${op.elementId}" not found.`);
      if (target.locked === true) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element "${op.elementId}" is locked.`);
      }

      const beforeSummary: string[] = [];
      const afterSummary: string[] = [];
      let changed = false;
      // 文字の分岐が合わせ直すときにラベルの大きさを先に変えるので、大きさが変わったかは操作の前の値で見る。
      const textElementOf = () => target.type === "text"
        ? target
        : elements.find((item) => item.isDeleted !== true && item.type === "text" && item.containerId === target.id);
      const textBefore = textElementOf();
      const sizeBefore = textBefore?.fontSize;
      const isMindmapNode = mindmapDataOf(target.customData)?.role === "node";
      // 文字で大きくなる図形は、その場で（左上を動かさずに）大きくし、新しく重なった隣をよける。思考マップの節は木の配置に任せる。
      const self = target.type === "frame" || target.type === "arrow" || target.type === "line" || isMindmapNode ? null : elementUnit(elements, target);
      const selfParts = self ? self.ids.map((id) => findLive(id)).filter((el): el is WhiteboardElement => !!el && !(el.type === "text" && el.containerId)) : [];
      const selfBefore = selfParts.map((el) => elementBounds(el));
      // 図形の文字を合わせ直す。explicitPx は利用者が大きさを指定したとき（付箋はその大きさが入るまで縦に伸ばす）。
      const relabel = (label: WhiteboardElement, text: string, explicitPx: number | null) => {
        session.noteBefore(target);
        const fontSize = explicitPx ?? num(label.fontSize, target.type === "stickynote" ? 18 : 20);
        if (isMindmapNode) {
          const grown = measureBox("rectangle", text, fontSize);
          if (grown.width > num(target.width)) target.width = grown.width;
          if (grown.height > num(target.height)) target.height = grown.height;
          fitContainerLabel(target, label, text, fontSize);
          const found = mindmapFinder(elements as unknown as SceneElement[])(target.id);
          if (found) session.relayoutRoots.add(found.tree.root.id);
        } else if (target.type === "stickynote") {
          fitStickyNoteLabel(target, label, text, explicitPx);
        } else {
          fitContainerLabel(target, label, text, fontSize);
        }
      };

      if (op.text !== null && op.text !== undefined) {
        if (typeof op.text !== "string") throw new WhiteboardEditError(`Operation #${i + 1} (update_element): text must be a string or null.`);
        const nextText = sanitizeText(op.text, target.type === "frame" ? MAX_FRAME_NAME_LENGTH : MAX_AI_TEXT_LENGTH);
        const prevText = getElementLabel(elements, target);
        if (target.type === "frame") {
          if (prevText !== nextText) {
            target.name = nextText || "Frame";
            beforeSummary.push(prevText || "(unnamed)");
            afterSummary.push(nextText || "Frame");
            changed = true;
          }
        } else if (target.type === "text") {
          if (prevText !== nextText) {
            session.noteBefore(target);
            fitFreeText(target, nextText || " ", fontSizePx(op.fontSize, num(target.fontSize, 20)));
            target.originalText = nextText;
            beforeSummary.push(prevText || "(empty)");
            afterSummary.push(nextText || "(empty)");
            changed = true;
          }
        } else {
          // Only shapes, sticky notes and arrows can hold a bound text label in Excalidraw.
          if (!TEXT_CONTAINER_TYPES.has(target.type)) {
            throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element type "${target.type}" cannot hold a bound text label.`);
          }
          const bound = elements.find((item) => item.isDeleted !== true && item.type === "text" && item.containerId === target.id);
          const explicitPx = op.fontSize ? FONT_SIZE_PX[op.fontSize] : null;
          if (bound) {
            if (prevText !== nextText) {
              relabel(bound, nextText, explicitPx);
              beforeSummary.push(prevText || "(empty)");
              afterSummary.push(nextText || "(empty)");
              changed = true;
            }
          } else if (nextText) {
            const fSize = explicitPx ?? (target.type === "stickynote" ? 18 : 20);
            const textId = newId();
            const [createdText] = convertSkeletons([{
              id: textId,
              type: "text",
              x: num(target.x),
              y: num(target.y),
              text: nextText,
              fontSize: fSize,
              fontFamily: NUNITO_FONT_FAMILY,
              textAlign: "center",
              verticalAlign: "middle",
              strokeColor: "#1e1e1e",
              roughness: 0,
            }]);
            createdText.containerId = target.id;
            if (typeof target.frameId === "string") createdText.frameId = target.frameId;
            if (Array.isArray(target.groupIds) && target.groupIds.length) createdText.groupIds = [...(target.groupIds as string[])];
            relabel(createdText, nextText, explicitPx ?? (target.type === "stickynote" ? fSize : null));
            addBoundRef(target, { id: textId, type: "text" });
            addElements([createdText]);
            beforeSummary.push("(empty)");
            afterSummary.push(nextText);
            changed = true;
          }
        }
      }

      if (op.color !== null && op.color !== undefined) {
        if (target.type !== "frame" && target.type !== "image") {
          const colors = resolveColors(target.type, op.color);
          const prevColor = `${target.strokeColor ?? ""}/${target.backgroundColor ?? ""}`;
          target.strokeColor = colors.strokeColor;
          if (target.type !== "text" && target.type !== "arrow" && target.type !== "line") {
            target.backgroundColor = colors.backgroundColor;
            if (!target.fillStyle) target.fillStyle = "solid";
          }
          const nextColor = `${target.strokeColor ?? ""}/${target.backgroundColor ?? ""}`;
          if (prevColor !== nextColor) {
            afterSummary.push(`color: ${op.color}`);
            changed = true;
          }
        }
      }

      if (op.strokeStyle !== null && op.strokeStyle !== undefined) {
        if (!(AI_STROKE_STYLES as readonly string[]).includes(op.strokeStyle)) {
          throw new WhiteboardEditError(`Operation #${i + 1}: invalid strokeStyle "${op.strokeStyle}".`);
        }
        if (target.strokeStyle !== op.strokeStyle) {
          target.strokeStyle = op.strokeStyle;
          afterSummary.push(`style: ${op.strokeStyle}`);
          changed = true;
        }
      }

      if (op.fontSize !== null && op.fontSize !== undefined) {
        if (!(AI_FONT_SIZES as readonly string[]).includes(op.fontSize)) {
          throw new WhiteboardEditError(`Operation #${i + 1}: invalid fontSize "${op.fontSize}".`);
        }
        const px = FONT_SIZE_PX[op.fontSize];
        const textTarget = textElementOf();
        const ceilingOf = (el: WhiteboardElement) => (target.type === "stickynote" ? num(el.baseFontSize, num(el.fontSize)) : num(el.fontSize));
        if (textTarget && ceilingOf(textTarget) !== px) {
          const currentText = typeof textTarget.originalText === "string" ? textTarget.originalText : typeof textTarget.text === "string" ? textTarget.text : "";
          if (target.type === "text") {
            session.noteBefore(target);
            fitFreeText(textTarget, currentText || " ", px);
            textTarget.originalText = currentText;
          } else {
            relabel(textTarget, currentText, px);
          }
        }
        // 前からあった文字の大きさが変わるときだけ書く（今ここで作ったラベルには前の大きさが無い）。
        if (textBefore && sizeBefore !== px) {
          afterSummary.push(`size: ${op.fontSize}`);
          changed = true;
        }
      }

      if (self && selfParts.length) {
        const moves = selfParts.map((el, idx) => ({ before: selfBefore[idx], after: elementBounds(el) }));
        if (moves.some((move) => !containsBox(move.before, move.after))) {
          session.makeRoom(new Set([self.key]), moves, self.scope, { locked: "skip" });
        }
      }

      if (changed) {
        focusIds.add(target.id);
        const label = shortLabel(getElementLabel(elements, target), target.type);
        changes.push({
          op: "update",
          block: 0,
          target: { type: "elements", count: 1, name: label },
          ...(beforeSummary.length ? { before: beforeSummary.join(" · ") } : {}),
          ...(afterSummary.length ? { after: afterSummary.join(" · ") } : {}),
        });
      }
      continue;
    }

    if (op.op === "delete_elements") {
      const ids = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (!ids.length) throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): elementIds must be a non-empty array.`);

      const targets: WhiteboardElement[] = [];
      const seen = new Set<string>();
      for (const rawId of ids) {
        const el = resolveContainer(rawId.trim());
        if (!el) throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element "${rawId}" not found.`);
        if (el.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element "${rawId}" is locked.`);
        if (!seen.has(el.id)) {
          seen.add(el.id);
          targets.push(el);
        }
      }

      const deletedNames: string[] = [];
      const mindmapIds: string[] = [];
      const regularIds = new Set<string>();
      const deletedFrameIds = new Set<string>();

      for (const target of targets) {
        deletedNames.push(shortLabel(getElementLabel(elements, target), target.type));
        if (mindmapDataOf(target.customData)?.role === "node") {
          mindmapIds.push(target.id);
        } else {
          regularIds.add(target.id);
          if (target.type === "frame") deletedFrameIds.add(target.id);
        }
      }

      // Cascade mindmap deletions using the mindmap engine so subtrees, edges, sibling orders, and locked branches stay consistent.
      if (mindmapIds.length) {
        const trees = readMindmapTrees(elements as unknown as SceneElement[]);
        const find = mindmapFinder(elements as unknown as SceneElement[], trees);
        for (const mid of mindmapIds) {
          const found = find(mid);
          if (found) session.relayoutRoots.add(found.tree.root.id);
        }
        const mmChange = deleteMindmapNodes(elements as unknown as SceneElement[], mindmapIds);
        elements = applyMindmapChangeToArray(elements, mmChange);
      }

      if (regularIds.size) {
        // Also collect bound text elements of deleted containers.
        const allRemoved = new Set<string>(regularIds);
        for (const el of elements) {
          if (el.isDeleted === true) continue;
          if (el.type === "text" && typeof el.containerId === "string" && regularIds.has(el.containerId)) {
            allRemoved.add(el.id);
          }
        }
        for (const el of elements) {
          if (el.isDeleted === true) continue;
          if (allRemoved.has(el.id)) {
            el.isDeleted = true;
            continue;
          }
          if (typeof el.frameId === "string" && deletedFrameIds.has(el.frameId)) {
            el.frameId = null;
          }
          const startId = bindingId(el.startBinding);
          if (startId && allRemoved.has(startId)) el.startBinding = null;
          const endId = bindingId(el.endBinding);
          if (endId && allRemoved.has(endId)) el.endBinding = null;
          removeBoundRefs(el, allRemoved);
        }
      }

      changes.push({
        op: "delete",
        block: 0,
        target: targets.length === 1
          ? { type: "elements", count: 1, name: deletedNames[0] }
          : { type: "elements", count: targets.length },
        before: deletedNames.slice(0, 6).join(", ") + (deletedNames.length > 6 ? ` (+${deletedNames.length - 6})` : ""),
      });
      continue;
    }

    if (op.op === "set_frame") {
      const ids = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (!ids.length) throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): elementIds must be a non-empty array.`);
      let targetFrame: WhiteboardElement | null = null;
      if (typeof op.frameId === "string" && op.frameId.trim()) {
        const frame = findLive(op.frameId.trim());
        if (!frame || frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): frame "${op.frameId}" not found.`);
        targetFrame = frame;
      }

      const targets: WhiteboardElement[] = [];
      const seen = new Set<string>();
      for (const rawId of ids) {
        const el = resolveContainer(rawId.trim());
        if (!el) throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): element "${rawId}" not found.`);
        if (el.type === "frame") throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): cannot place frame "${rawId}" inside another frame.`);
        if (mindmapDataOf(el.customData)?.role === "node" || mindmapDataOf(el.customData)?.role === "edge") {
          throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): mind-map elements are laid out as a tree and cannot be moved individually into or out of frames.`);
        }
        if (!seen.has(el.id)) {
          seen.add(el.id);
          targets.push(el);
        }
      }

      // グループの仲間・付いた文字・同じ絵の線も一緒に移す。
      const units = unitsForSeeds(targets, buildUnitIndex(elements));
      if (units.some((unit) => unit.mindmap)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): mind-map elements are laid out as a tree and cannot be moved individually into or out of frames.`);
      }
      const nextFrameId = targetFrame?.id ?? null;
      const leaving = new Map<string, LayoutUnit[]>();
      for (const unit of units) {
        if (!targetFrame && unit.scope) {
          const list = leaving.get(unit.scope);
          if (list) list.push(unit);
          else leaving.set(unit.scope, [unit]);
        }
      }
      let anyChanged = setUnitsFrame(units, nextFrameId);
      focusUnits(units);

      if (targetFrame) {
        // 枠の外にあったものを、枠の中身の並び方に続けて置く（すでに枠の中にあるものはそのまま）。
        const fBox = elementBounds(targetFrame);
        const outside = units.filter((unit) => !containsBox(fBox, currentBox(unit)));
        const pendingIds = new Set(outside.flatMap((unit) => unit.ids));
        for (const unit of outside) {
          if (unit.locked) throw lockedError(i, "set_frame");
          const size = currentBox(unit);
          const slot = session.nextSlot(targetFrame.id, size, pendingIds);
          moveUnitTo(unit, slot.x, slot.y);
          for (const id of unit.ids) pendingIds.delete(id);
          anyChanged = true;
        }
        session.growFrame(targetFrame.id);
        focusIds.add(targetFrame.id);
      } else {
        // 枠から外したものは、元の枠の右の空いた所へ出す（枠の上に残すと、枠の中身のように見えて紛らわしい）。
        for (const [frameId, list] of leaving) {
          const frame = findLive(frameId);
          if (!frame) continue;
          const fBox = elementBounds(frame);
          const block = unionBoxes(list.map(currentBox))!;
          if (!intersects(block, fBox)) continue;
          if (list.some((unit) => unit.locked)) throw lockedError(i, "set_frame");
          const ownIds = new Set(list.flatMap((unit) => unit.ids));
          const pos = findFreeSpot({ x: fBox.x + fBox.width + ELEMENT_GAP, y: block.y }, block, topObstacles(ownIds));
          session.translate(ownIds, Math.round(pos.x - block.x), Math.round(pos.y - block.y));
          anyChanged = true;
        }
      }

      if (anyChanged) {
        const frameName = targetFrame ? shortLabel(getElementLabel(elements, targetFrame), "Frame") : null;
        changes.push({
          op: "move",
          block: 0,
          target: targets.length === 1
            ? { type: "elements", count: 1, name: shortLabel(getElementLabel(elements, targets[0]), targets[0].type) }
            : { type: "elements", count: targets.length },
          after: frameName ? `Move into frame "${frameName}"` : "Remove from frame",
        });
      }
      continue;
    }

    if (op.op === "arrange") {
      const ids = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (!ids.length) throw new WhiteboardEditError(`Operation #${i + 1} (arrange): elementIds must be a non-empty array.`);
      const layout: AiLayout = op.layout && (AI_LAYOUTS as readonly string[]).includes(op.layout) ? op.layout : "grid";

      const frameItems: WhiteboardElement[] = [];
      const seeds: WhiteboardElement[] = [];
      const seen = new Set<string>();
      for (const rawId of ids) {
        const el = resolveContainer(rawId.trim());
        if (!el) throw new WhiteboardEditError(`Operation #${i + 1} (arrange): element "${rawId}" not found.`);
        if (seen.has(el.id)) continue;
        seen.add(el.id);
        if (el.type === "frame") {
          frameItems.push(el);
          continue;
        }
        // 図形どうしをつなぐ矢印は並べる対象にしない（両端に合わせて付いてくる）。
        if ((el.type === "arrow" || el.type === "line") && (bindingId(el.startBinding) || bindingId(el.endBinding))) continue;
        seeds.push(el);
      }
      if (seeds.some((el) => mindmapDataOf(el.customData)?.role === "node")) {
        throw new WhiteboardEditError(`Operation #${i + 1} (arrange): mind-map nodes are automatically laid out as a tree and cannot be rearranged individually.`);
      }

      let targetFrame: WhiteboardElement | null = null;
      if (typeof op.frameId === "string" && op.frameId.trim()) {
        const frame = findLive(op.frameId.trim());
        if (!frame || frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1} (arrange): frame "${op.frameId}" not found.`);
        targetFrame = frame;
      }
      const newFrameName = typeof op.text === "string" && op.text.trim() ? sanitizeText(op.text, MAX_FRAME_NAME_LENGTH) || "Group" : null;
      const index = buildUnitIndex(elements);
      const count = (n: number) => `${n} element${n === 1 ? "" : "s"}`;

      // 枠 1 つだけ：その枠の中身を全部、枠の中で並べ直し、枠を中身に合わせる。
      if (frameItems.length === 1 && !seeds.length && (!targetFrame || targetFrame.id === frameItems[0].id)) {
        const frame = frameItems[0];
        if (newFrameName) {
          throw new WhiteboardEditError(`Operation #${i + 1} (arrange): a frame cannot be wrapped in another frame. To rename the frame, use update_element.`);
        }
        const units = readingOrder(index.inScope(frame.id));
        if (!units.length) throw new WhiteboardEditError(`Operation #${i + 1} (arrange): frame "${shortLabel(getElementLabel(elements, frame), "Frame")}" has no elements to arrange.`);
        if (units.some((unit) => unit.locked)) throw lockedError(i, "arrange");
        const fBox = elementBounds(frame);
        placeUnits(units, layout, fBox.x + FRAME_PADDING, fBox.y + FRAME_TOP_PADDING);
        session.growFrame(frame.id, { shrink: true });
        focusUnits(units);
        focusIds.add(frame.id);
        changes.push({
          op: "reorder",
          block: 0,
          target: { type: "elements", count: units.length },
          after: `Arrange ${count(units.length)} in ${layout} inside frame "${getElementLabel(elements, frame)}"`,
        });
        continue;
      }

      // 枠をいくつか（とばらの要素）：枠は中身ごと 1 つの単位として並べる。違う枠の中身を混ぜて並べない。
      if (frameItems.length) {
        if (targetFrame) {
          throw new WhiteboardEditError(`Operation #${i + 1} (arrange): frames cannot be placed inside another frame.`);
        }
        if (newFrameName) {
          throw new WhiteboardEditError(`Operation #${i + 1} (arrange): frames cannot be wrapped in another frame. Arrange the frames without text.`);
        }
        const listed = new Set(frameItems.map((frame) => frame.id));
        const loose: WhiteboardElement[] = [];
        for (const el of seeds) {
          const own = frameOf(el);
          if (own && listed.has(own.id)) continue;
          if (own) {
            throw new WhiteboardEditError(`Operation #${i + 1} (arrange): "${shortLabel(getElementLabel(elements, el), el.type)}" is inside frame "${shortLabel(getElementLabel(elements, own), "Frame")}". Arrange whole frames together with loose elements, or arrange the elements of one frame on their own.`);
          }
          loose.push(el);
        }
        // 指定の順に並べる。
        const order = new Map<string, number>();
        ids.forEach((rawId, idx) => {
          const el = resolveContainer(rawId.trim());
          const unit = el ? index.unitOf(el.id) : undefined;
          if (unit && !order.has(unit.key)) order.set(unit.key, idx);
        });
        const units = [...frameItems.map((frame) => index.unitOf(frame.id)!), ...unitsForSeeds(loose, index)]
          .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0));
        if (units.some((unit) => unit.mindmap)) {
          throw new WhiteboardEditError(`Operation #${i + 1} (arrange): mind-map nodes are automatically laid out as a tree and cannot be rearranged individually.`);
        }
        if (units.some((unit) => unit.locked)) throw lockedError(i, "arrange");
        placeBlock(units, layout, null, "start");
        focusUnits(units);
        changes.push({
          op: "reorder",
          block: 0,
          target: { type: "elements", count: units.length },
          after: `Arrange ${count(units.length)} in ${layout}`,
        });
        continue;
      }

      const units = unitsForSeeds(seeds, index);
      if (!units.length) throw new WhiteboardEditError(`Operation #${i + 1} (arrange): no arrangeable elements found.`);
      if (units.some((unit) => unit.mindmap)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (arrange): mind-map nodes are automatically laid out as a tree and cannot be rearranged individually.`);
      }
      if (units.some((unit) => unit.locked)) throw lockedError(i, "arrange");
      focusUnits(units);

      if (targetFrame) {
        // 指定の枠へ：ほかに中身が無ければ枠の左上から並べて枠を合わせる。中身があれば、その並び方に続けてまとまりを置く。
        const ownIds = new Set(units.flatMap((unit) => unit.ids));
        const others = index.inScope(targetFrame.id).filter((unit) => !unit.ids.some((id) => ownIds.has(id)));
        const fBox = elementBounds(targetFrame);
        if (!others.length) {
          placeUnits(units, layout, fBox.x + FRAME_PADDING, fBox.y + FRAME_TOP_PADDING);
          setUnitsFrame(units, targetFrame.id);
          session.growFrame(targetFrame.id, { shrink: true });
        } else {
          const boxes = units.map(currentBox);
          const sizes = boxes.map((b) => ({ width: Math.max(40, b.width), height: Math.max(40, b.height) }));
          const rel = layoutBoxes(sizes, layout, 0, 0);
          const block = unionBoxes(rel.map((pos, idx) => ({ ...pos, ...sizes[idx] })))!;
          const slot = session.nextSlot(targetFrame.id, block, ownIds);
          units.forEach((unit, idx) => moveUnitTo(unit, slot.x + rel[idx].x - block.x, slot.y + rel[idx].y - block.y));
          setUnitsFrame(units, targetFrame.id);
          session.growFrame(targetFrame.id);
        }
        focusIds.add(targetFrame.id);
        changes.push({
          op: "reorder",
          block: 0,
          target: { type: "elements", count: units.length },
          after: `Arrange ${count(units.length)} in ${layout} inside frame "${getElementLabel(elements, targetFrame)}"`,
        });
        continue;
      }

      if (newFrameName) {
        // 新しい枠でまとめる（Group & organize）。まとまりごとに枠を作り、ほかのまとまりと 1 行（か格子）に並べる。
        const boxes = units.map(currentBox);
        const sizes = boxes.map((b) => ({ width: Math.max(40, b.width), height: Math.max(40, b.height) }));
        const rel = layoutBoxes(sizes, layout, 0, 0);
        const inner = unionBoxes(rel.map((pos, idx) => ({ ...pos, ...sizes[idx] })))!;
        const frameSize = {
          width: Math.max(MIN_FRAME_WIDTH, Math.ceil(inner.width + FRAME_PADDING * 2)),
          height: Math.max(MIN_FRAME_HEIGHT, Math.ceil(inner.height + FRAME_TOP_PADDING + FRAME_PADDING)),
        };
        const slot = placeRegroupBlock(frameSize, units);
        units.forEach((unit, idx) => moveUnitTo(unit, slot.x + FRAME_PADDING + rel[idx].x - inner.x, slot.y + FRAME_TOP_PADDING + rel[idx].y - inner.y));
        const frameId = newId();
        const [frameEl] = convertSkeletons([{
          id: frameId,
          type: "frame",
          name: newFrameName,
          x: slot.x,
          y: slot.y,
          width: frameSize.width,
          height: frameSize.height,
          children: [],
        }]);
        addElements([frameEl]);
        setUnitsFrame(units, frameId);
        registerRef(op.ref, frameId);
        focusIds.add(frameId);
        changes.push({
          op: "reorder",
          block: 0,
          target: { type: "elements", count: units.length },
          after: `Arrange ${count(units.length)} in ${layout} inside frame "${newFrameName}"`,
        });
        continue;
      }

      // 枠を指定しない：今いる場所（枠ごと）で並べる。枠の中身を全部なら枠の左上から並べて枠を合わせ、
      // 一部なら今の左上から並べて、ほかの中身に重ならない所へ置く。違う枠の要素を 1 つに混ぜない。
      const byScope = new Map<string | null, LayoutUnit[]>();
      for (const unit of units) {
        const list = byScope.get(unit.scope);
        if (list) list.push(unit);
        else byScope.set(unit.scope, [unit]);
      }
      for (const [scope, list] of byScope) {
        if (scope) {
          const frame = findLive(scope)!;
          const all = index.inScope(scope);
          if (all.every((unit) => list.includes(unit))) {
            const fBox = elementBounds(frame);
            placeUnits(list, layout, fBox.x + FRAME_PADDING, fBox.y + FRAME_TOP_PADDING);
            session.growFrame(scope, { shrink: true });
          } else {
            placeBlock(list, layout, scope);
            session.growFrame(scope);
          }
        } else {
          placeBlock(list, layout, null);
        }
      }
      changes.push({
        op: "reorder",
        block: 0,
        target: { type: "elements", count: units.length },
        after: `Arrange ${count(units.length)} in ${layout}`,
      });
      continue;
    }

    if (op.op === "group_elements") {
      const ids = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (ids.length < (op.ungroup ? 1 : 2)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): provide at least ${op.ungroup ? 1 : 2} element IDs.`);
      }
      const targets: WhiteboardElement[] = [];
      const seen = new Set<string>();
      for (const rawId of ids) {
        const el = resolveContainer(rawId.trim());
        if (!el) throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element "${rawId}" not found.`);
        if (!seen.has(el.id)) {
          seen.add(el.id);
          targets.push(el);
        }
      }
      // グループは 1 つの枠の中（か、どの枠の外）にしか作れない（Excalidraw と同じ。違う枠にまたがると、一緒に動かせない）。
      if (!op.ungroup) {
        if (targets.some((el) => el.type === "frame")) {
          throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): frames cannot be grouped. Group the elements inside a frame instead, or use arrange to place frames together.`);
        }
        const homes = [...new Set(targets.map((el) => frameOf(el)?.id ?? null))];
        if (homes.length > 1) {
          const names = homes.map((id) => (id ? `frame "${shortLabel(getElementLabel(elements, findLive(id)!), "Frame")}"` : "outside any frame"));
          throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): the elements are in different places (${names.join(", ")}). Move them into the same frame first with set_frame, or take them out of their frames, then group them.`);
        }
      }

      if (op.ungroup) {
        let changed = false;
        for (const el of targets) {
          if (Array.isArray(el.groupIds) && el.groupIds.length) {
            el.groupIds = [];
            changed = true;
          }
          for (const bound of elements) {
            if (bound.isDeleted !== true && bound.type === "text" && bound.containerId === el.id && Array.isArray(bound.groupIds) && bound.groupIds.length) {
              bound.groupIds = [];
              changed = true;
            }
          }
          focusIds.add(el.id);
        }
        if (changed) {
          changes.push({ op: "update", block: 0, target: { type: "elements", count: targets.length }, after: `Ungroup ${targets.length} elements` });
        }
      } else {
        const groupId = newId();
        // すでにグループにいる要素は、そのいちばん外側のグループごと新しいグループに入れる（Excalidraw で選んだときと同じ）。
        const outerGroupOf = (el: WhiteboardElement) => (Array.isArray(el.groupIds) && el.groupIds.length ? (el.groupIds as string[])[el.groupIds.length - 1] : null);
        const members: WhiteboardElement[] = [];
        const memberIds = new Set<string>();
        for (const el of targets) {
          const outer = outerGroupOf(el);
          const mates = outer
            ? elements.filter((item) => item.isDeleted !== true && !(item.type === "text" && item.containerId) && outerGroupOf(item) === outer)
            : [el];
          for (const mate of mates) {
            if (memberIds.has(mate.id)) continue;
            memberIds.add(mate.id);
            members.push(mate);
          }
        }
        for (const el of members) {
          const prev = Array.isArray(el.groupIds) ? (el.groupIds as string[]) : [];
          el.groupIds = [...prev, groupId];
          for (const bound of elements) {
            if (bound.isDeleted !== true && bound.type === "text" && bound.containerId === el.id) {
              const bPrev = Array.isArray(bound.groupIds) ? (bound.groupIds as string[]) : [];
              bound.groupIds = [...bPrev, groupId];
            }
          }
        }
        for (const el of targets) focusIds.add(el.id);
        changes.push({ op: "update", block: 0, target: { type: "elements", count: targets.length }, after: `Group ${targets.length} elements` });
      }
      continue;
    }

    throw new WhiteboardEditError(`Operation #${i + 1}: unsupported op "${String((op as { op?: unknown }).op)}".`);
  }
  // ここから先（配置のやり直し・保存の確認）の失敗は、どの操作のせいとも言えない。
  at.opIndex = -1;

  // Relayout any mindmap trees that had nodes resized, moved or deleted.
  if (session.relayoutRoots.size) {
    const treeElements = (root: string) => elements.filter((el) => el.isDeleted !== true && mindmapDataOf(el.customData)?.tree === root);
    // 木の、この呼び出しの前の箱（名前を変えて大きくした節も元の大きさで数える）。
    const treesBefore = new Map([...session.relayoutRoots].map((root) => [root, unionBoxes(treeElements(root).map((el) => session.originalBox(el)))]));
    const mmRelayout = relayoutMindmaps(elements as unknown as SceneElement[], session.relayoutRoots);
    if (mmRelayout.patches.size || mmRelayout.added.length) {
      const byId = new Map(elements.map((el) => [el.id, el]));
      for (const id of mmRelayout.patches.keys()) {
        const el = byId.get(id);
        if (el) session.noteBefore(el);
      }
      elements = applyMindmapChangeToArray(elements, mmRelayout);
    }
    // 広がった木が新しく重なる隣の要素を押し出す（木そのものは根を動かさない）。
    for (const [root, before] of treesBefore) {
      const after = unionBoxes(treeElements(root).map(elementBounds));
      if (!before || !after || containsBox(before, after)) continue;
      const rootEl = findLive(root);
      const scope = rootEl && typeof rootEl.frameId === "string" && findLive(rootEl.frameId)?.type === "frame" ? rootEl.frameId : null;
      const moves = treeElements(root).map((el) => ({ before: session.originalBox(el), after: elementBounds(el) }));
      session.makeRoom(new Set([`${scope ?? ""}|m:${root}`]), moves, scope, { locked: "skip" });
    }
  }

  // 枠の所属・枠の大きさ・矢印を最後にそろえる（ai-layout.ts の LayoutSession.finish）。
  session.finish();

  const data = finalizeWhiteboard(elements, files, appState);
  const unchanged = JSON.stringify(data) === beforeJson && !changes.length;
  return { data, changes, focusIds: [...focusIds], unchanged };
}
