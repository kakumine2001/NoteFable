import {
  canvasSettings, checkDrawingBounds, choice, drawingFontSize, drawingLink, convertSkeletons, drawElement, drawingBounds, drawingColor, drawingFont, drawingGroups,
  drawingStyle, MAX_AI_TEXT_LENGTH, MAX_SCENE_ELEMENTS, nativeMindmap, nativeTemplate, numberIn, placeBlock as placeDrawing, sanitizeText, sourceText, type DRAW_TYPES,
} from "./ai-drawing";
import { drawAsset, imageFields, isAsset, verifiedPageLink, type ASSET_TYPES, type WhiteboardAssets } from "./ai-assets";
import { formulaDataOf } from "./formula";
import { pageCardLabel, pageCardOf } from "./links";
import { equalShapeSize, isEqualShape, nativeShape, primitiveInput, requestedPrimitive, verifyPrimitive, verifyShapeSize } from "./ai-geometry";
import { alignSelection, duplicateSelection, layerSelection, redrawPath, selectElements, transformSelection, type ALIGNMENTS, type FLIPS, type LAYERS } from "./ai-transform";
import { diagramToWhiteboard } from "./diagram";
import { MAX_CANVAS_BYTES, MAX_WHITEBOARD_ELEMENTS, validateCanvasData } from "@/lib/canvas-document";
import { NoteValidationError } from "@/lib/note-document";
import { withOpIndex, type OpCursor } from "@/lib/page-ai/observability";
import type { ProposalChange } from "@/lib/page-ai/types";
import { containerSizeForLabel, fitContainerLabel, fitFreeText, fitStickyNoteLabel, freeTextLayout } from "@/lib/whiteboard/ai-label";
import {
  addBoundRef,
  bindArrowEndpoints,
  bindingId,
  buildScopeIndex,
  buildUnitIndex,
  containsBox,
  ELEMENT_GAP,
  layoutBounds as elementBounds,
  elementUnit,
  findFreePosition,
  findFreeSpot,
  FRAME_PADDING,
  FRAME_TOP_PADDING,
  frameUnitKey,
  getElementLabel,
  inferFlow,
  intersects,
  isArrowBindableElement,
  isBoundText,
  layoutBoxes,
  LayoutSession,
  MIN_FRAME_HEIGHT,
  MIN_FRAME_WIDTH,
  quoteId,
  rowsOf,
  shortLabel,
  unionBoxes,
  WhiteboardEditError,
  type AiLayout,
  type Box,
  type LayoutUnit,
  type UnitIndex,
} from "@/lib/whiteboard/ai-layout";
import { AI_FONT_SIZES, HEX_COLOR, NAMED_COLORS, STICKY_DEFAULT, type AiFontSize } from "@/lib/whiteboard/ai-style";
import { NUNITO_FONT_FAMILY, randomElementId } from "@/lib/whiteboard/mindmap/elements";
import {
  addMindmapChild,
  addMindmapSibling,
  collapseMindmapNode,
  composeMindmapScene,
  expandMindmapNode,
  setMindmapDirection,
  deleteMindmapNodes,
  exceedsWhiteboardLimit,
  mindmapFinder,
  readMindmapTrees,
  reparentMindmapNode,
  type MindmapChange,
  type SceneElement,
  type SceneNode,
  type SceneTree,
} from "@/lib/whiteboard/mindmap/editing";
import { mindmapNodeBox } from "@/lib/whiteboard/mindmap/layout";
import { MAX_MINDMAP_DEPTH, MAX_MINDMAP_NODES, MAX_MINDMAP_TEXT, MINDMAP_DATA_KEY, mindmapDataOf, type StashedElement } from "@/lib/whiteboard/mindmap/model";
import { sceneToStored, storedSize, storedToScene, type StoredWhiteboard, type WhiteboardElement } from "@/lib/whiteboard/scene";
import { estimateLineWidth, wrapText } from "@/lib/whiteboard/text-measure";

export { elementBounds, WhiteboardEditError, type AiLayout } from "@/lib/whiteboard/ai-layout";

// Auto-layout operations and explicit drawing operations share one edit session and lock guard.
// 新規要素は @excalidraw/element の convertToExcalidrawElements（withServerDom 内）で本物の Excalidraw 要素として生成し、
// sceneToStored + validateCanvasData("whiteboard", ...) を通して保存時と完全に同じ検証をかける。
// 置き場所・押し出し・枠の広げ方・矢印の合わせ方は ai-layout.ts、文字の折り返しと大きさは ai-label.ts。

// 1 回の呼び出しの操作の数。費用は要素数（MAX_WHITEBOARD_ELEMENTS）と保存の大きさの上限で抑えているので、
// 1 枚のボードへの変更を 1 回に収められるよう多めにする（同じボードへの提案を分けると、同じ版が元なので 1 つしか適用できない）。
export const MAX_AI_WHITEBOARD_OPS = 200;
export const MAX_AI_CREATE_ITEMS = 120;
export const MAX_AI_CREATE_FRAMES = 24;
export const MAX_AI_CREATE_CONNECTIONS = 150;
export { MAX_AI_TEXT_LENGTH } from "./ai-drawing";
const MAX_FRAME_NAME_LENGTH = 120;
const DEFAULT_FRAME_WIDTH = 480;
const DEFAULT_FRAME_HEIGHT = 320;
// 「まとめて整理」で作る枠どうしの間隔。
const BLOCK_GAP = 48;
// エラーの文に入れる、モデルが渡した値（ID・ref・種類・色など。白板の ID を写したものもある）。ID と同じ JSON の文字列にする
// （quoteId。引用符・改行・行区切りで文の形を崩させない）。文字列でない値は文字列にしてから（無ければ空）。
const quoteValue = (value: unknown) => quoteId(typeof value === "string" ? value : String(value ?? ""));

export const AI_SHAPE_TYPES = ["rectangle", "ellipse", "square", "circle", "diamond", "stickynote", "text"] as const;
export type AiShapeType = (typeof AI_SHAPE_TYPES)[number];
export const AI_STROKE_STYLES = ["solid", "dashed", "dotted"] as const;
export type AiStrokeStyle = (typeof AI_STROKE_STYLES)[number];
export { AI_FONT_SIZES, type AiFontSize } from "@/lib/whiteboard/ai-style";
export const AI_PLACEMENTS = ["right", "below", "left", "above"] as const;
export type AiPlacement = (typeof AI_PLACEMENTS)[number];
export const AI_LAYOUTS = ["row", "column", "grid", "cluster"] as const;

// 文字の大きさ・線の種類は名前の表にあるものだけ（スキーマを強制しない呼び出しでも、表に無い値を書き込んだり、大きさを決められずに
// 図形の大きさが壊れたりしないよう、何かを変える前に断る）。
function checkChoice<T extends string>(i: number, opName: string, field: string, value: unknown, allowed: readonly T[]): T | null | undefined {
  if (value === null || value === undefined || allowed.includes(value as T)) return value as T | null | undefined;
  throw new WhiteboardEditError(`Operation #${i + 1} (${opName}): invalid ${field} ${quoteValue(value)}. Use one of ${allowed.join(", ")}, or null.`);
}

function resolveColors(type: string, color: string | null | undefined): { strokeColor: string; backgroundColor: string } {
  const key = typeof color === "string" ? color.trim().toLowerCase() : "";
  if (!key || key === "default" || key === "neutral") {
    if (type === "stickynote") return { strokeColor: STICKY_DEFAULT.stroke, backgroundColor: STICKY_DEFAULT.fill };
    return { strokeColor: "#1e1e1e", backgroundColor: "transparent" };
  }
  const named = Object.hasOwn(NAMED_COLORS, key) ? NAMED_COLORS[key] : null;
  if (named) {
    if (type === "text" || type === "arrow" || type === "line" || type === "freedraw") return { strokeColor: named.stroke, backgroundColor: "transparent" };
    return { strokeColor: named.stroke, backgroundColor: named.fill };
  }
  if (HEX_COLOR.test(key)) {
    if (type === "text" || type === "arrow" || type === "line" || type === "freedraw") return { strokeColor: key, backgroundColor: "transparent" };
    return { strokeColor: "#1e1e1e", backgroundColor: key };
  }
  throw new WhiteboardEditError(`Unsupported color ${quoteValue(color)}. Use a color name (default, yellow, blue, green, orange, red, purple, teal, pink, gray) or a hex color like #d0ebff.`);
}

function fontPixels(i: number, op: WhiteboardEditOp) {
  if (op.fontSize == null) return null;
  if (typeof op.fontSize !== "number" && !/^\d+(?:\.\d+)?$/.test(String(op.fontSize).trim())) {
    checkChoice(i, op.op, "fontSize", op.fontSize, AI_FONT_SIZES);
  }
  return drawingFontSize(op.fontSize, 20);
}

const num = (value: unknown, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

// 新しい要素の大きさ。図形は折り返した文字が入る大きさ（文字そのものは折り返さずに渡し、Excalidraw が図形の幅で折り返す）。
// 見積もった大きさを、変換が文字を入れたあとの本当の大きさ（containerSizeForLabel）にそろえる。
// 自由な文字は ai-label.ts の freeTextLayout と同じ大きさ。
function measureBox(type: AiShapeType, text: string, fontSize: number, input: { width?: number | null; height?: number | null } = {}): { width: number; height: number } {
  if (isEqualShape(type)) return equalShapeSize(input);
  if (type === "text") {
    const laid = freeTextLayout(text || "Text", fontSize, { fixedWidth: input.width == null ? null : numberIn(input.width, "width", 1) });
    return { width: Math.ceil(laid.width), height: Math.ceil(laid.height) };
  }
  const guess = guessShapeBox(type, text, fontSize);
  const width = input.width == null ? guess.width : numberIn(input.width, "width", 0.01);
  const height = input.height == null ? guess.height : numberIn(input.height, "height", 0.01);
  const size = containerSizeForLabel(type, width, height, text, fontSize);
  return { width: input.width ?? size.width, height: input.height ?? size.height };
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
  frameId?: string | null;
  fixedWidth?: number | null;
  roundness?: "round" | "sharp" | null;
}): Record<string, unknown> {
  const colors = resolveColors(opts.type, opts.color);
  if (opts.type === "text") {
    const original = opts.text || "Text";
    const laid = freeTextLayout(original, opts.fontSize, { fixedWidth: opts.fixedWidth });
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
    type: nativeShape(opts.type),
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    strokeColor: colors.strokeColor,
    backgroundColor: colors.backgroundColor,
    fillStyle: "solid",
    strokeWidth: opts.type === "stickynote" ? 1 : 2,
    strokeStyle: "solid",
    roughness: 0,
    roundness: opts.roundness === "round" || (opts.roundness == null && opts.type === "rectangle" && opts.text) ? { type: 3 } : null,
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

function removeBoundRefs(el: WhiteboardElement, removedIds: ReadonlySet<string>) {
  if (!Array.isArray(el.boundElements)) return;
  if (el.locked === true && !isArrowBindableElement(el)) return;
  const existing = el.boundElements as { id: string; type: string }[];
  const filtered = existing.filter((item) => {
    if (!item || !removedIds.has(item.id)) return true;
    // 鍵の掛かった要素で外せるのは矢印の逆参照だけ。
    if (el.locked === true && item.type !== "arrow") return true;
    return false;
  });
  if (filtered.length === existing.length) return;
  el.boundElements = filtered.length ? filtered : null;
}

// 保存される値どうしの深い一致（JSON で消える undefined の項目やキーの順は無視する）。
function storedEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!storedEqual(a[i], b[i])) return false;
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key) || objB[key] === undefined) return false;
    if (!storedEqual(objA[key], objB[key])) return false;
  }
  return true;
}

type BoundRefLike = { id: string; type: string; [key: string]: unknown };

function isArrowRefLike(entry: unknown): entry is BoundRefLike {
  return !!entry && typeof entry === "object" && !Array.isArray(entry)
    && typeof (entry as BoundRefLike).id === "string"
    && (entry as BoundRefLike).type === "arrow";
}

// 新たに追加する矢印の逆参照は、余計なキーの無い { id, type: "arrow" }（空でない ID）だけ。
function isCleanArrowRef(entry: unknown): entry is { id: string; type: "arrow" } {
  if (!isArrowRefLike(entry) || !entry.id.length) return false;
  const keys = Object.keys(entry).filter((k) => entry[k] !== undefined);
  return keys.length === 2 && keys.includes("id") && keys.includes("type");
}

function isLiveUnlockedBoundArrow(
  finalById: ReadonlyMap<string, WhiteboardElement>,
  arrowId: string,
  targetId: string,
): boolean {
  const arrow = finalById.get(arrowId);
  return !!arrow && arrow.isDeleted !== true && arrow.type === "arrow" && arrow.locked !== true
    && (bindingId(arrow.startBinding) === targetId || bindingId(arrow.endBinding) === targetId);
}

function isAcceptedArrowRemoval(
  initialById: ReadonlyMap<string, WhiteboardElement>,
  finalById: ReadonlyMap<string, WhiteboardElement>,
  arrowId: string,
  targetId: string,
): boolean {
  const before = initialById.get(arrowId);
  if (!before || before.type !== "arrow" || before.locked === true) return false;
  const after = finalById.get(arrowId);
  return !after || after.isDeleted === true || after.type !== "arrow"
    || (bindingId(after.startBinding) !== targetId && bindingId(after.endBinding) !== targetId);
}

type LockedBoundElementsReality = {
  initialById: ReadonlyMap<string, WhiteboardElement>;
  finalById: ReadonlyMap<string, WhiteboardElement>;
};

// 鍵の掛かった要素の boundElements の変更が、矢印を結び付けられる種類での「矢印の逆参照だけの追加・削除」か確かめる。
// 矢印以外の項目や壊れた項目の変更・削除、既存項目の並び替え、重複する矢印参照、余計なキーを持つ新規矢印参照、
// 矢印の増減を伴わない undefined / null / [] の表現変更はすべて拒否する。
export function isAllowedLockedBoundElementsChange(
  el: WhiteboardElement,
  nextValue: unknown,
  reality?: LockedBoundElementsReality,
): boolean {
  if (!isArrowBindableElement(el)) return false;
  if (el.boundElements !== null && el.boundElements !== undefined && !Array.isArray(el.boundElements)) return false;
  if (nextValue !== null && nextValue !== undefined && !Array.isArray(nextValue)) return false;
  const prevArr = Array.isArray(el.boundElements) ? (el.boundElements as unknown[]) : [];
  const nextArr = Array.isArray(nextValue) ? (nextValue as unknown[]) : [];

  const prevArrowIds = new Set<string>();
  for (const entry of prevArr) {
    if (isArrowRefLike(entry)) prevArrowIds.add(entry.id);
  }

  let prevCursor = 0;
  let addedCount = 0;
  let removedCount = 0;
  const addedArrowIds = new Set<string>();

  for (const nextEntry of nextArr) {
    let match = -1;
    for (let j = prevCursor; j < prevArr.length; j++) {
      if (storedEqual(prevArr[j], nextEntry)) {
        match = j;
        break;
      }
    }
    if (match !== -1) {
      for (let k = prevCursor; k < match; k++) {
        const skipped = prevArr[k];
        if (!isArrowRefLike(skipped)) return false;
        if (reality && !isAcceptedArrowRemoval(reality.initialById, reality.finalById, skipped.id, el.id)) return false;
        removedCount++;
      }
      prevCursor = match + 1;
      continue;
    }
    if (!isCleanArrowRef(nextEntry)) return false;
    if (prevArrowIds.has(nextEntry.id) || addedArrowIds.has(nextEntry.id)) return false;
    if (reality && !isLiveUnlockedBoundArrow(reality.finalById, nextEntry.id, el.id)) return false;
    addedArrowIds.add(nextEntry.id);
    addedCount++;
  }
  for (let k = prevCursor; k < prevArr.length; k++) {
    const skipped = prevArr[k];
    if (!isArrowRefLike(skipped)) return false;
    if (reality && !isAcceptedArrowRemoval(reality.initialById, reality.finalById, skipped.id, el.id)) return false;
    removedCount++;
  }
  return addedCount > 0 || removedCount > 0;
}

const LOCKED_META_KEYS = new Set(["boundElements", "version", "versionNonce", "updated"]);

function storedEqualIgnoringBoundAndMeta(a: WhiteboardElement, b: WhiteboardElement): boolean {
  const keysA = Object.keys(a).filter((k) => !LOCKED_META_KEYS.has(k) && a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => !LOCKED_META_KEYS.has(k) && b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || b[key] === undefined) return false;
    if (!storedEqual(a[key], b[key])) return false;
  }
  return true;
}

// 呼び出し開始時に鍵が掛かっていたすべての要素について、最終シーンとスナップショットを突き合わせて整合・検証する最終防衛網。
// 1. 存在し生きていること（重複 ID も拒否）。
// 2. この呼び出しで追加・削除された矢印の逆参照を最終シーンの実態に合わせて整合する（最初から壊れていた参照には触れない）。
// 3. 整合後の boundElements がスナップショットと値一致なら、版番号や未設定/null/[] の表現ごとスナップショットを戻す。
// 4. それ以外は矢印を結び付けられる種類で、許容された矢印逆参照の変化だけであることを確認し、違反があれば呼び出し全体を拒否する。
export function reconcileAndGuardLockedElements(
  elements: WhiteboardElement[],
  initialLocked: ReadonlyMap<string, WhiteboardElement>,
  initialById: ReadonlyMap<string, WhiteboardElement>,
  onRestored?: (id: string) => void,
): void {
  if (!initialLocked.size) return;
  const finalById = new Map<string, WhiteboardElement>();
  const finalIndexById = new Map<string, number>();
  const duplicateLiveIds = new Set<string>();
  for (let idx = 0; idx < elements.length; idx++) {
    const el = elements[idx];
    if (el.isDeleted === true) continue;
    if (finalById.has(el.id)) duplicateLiveIds.add(el.id);
    else {
      finalById.set(el.id, el);
      finalIndexById.set(el.id, idx);
    }
  }

  for (const [id, snap] of initialLocked) {
    const cur = finalById.get(id);
    const curIdx = finalIndexById.get(id);
    if (!cur || curIdx === undefined || duplicateLiveIds.has(id)) {
      throw new WhiteboardEditError(`This edit would delete or corrupt locked element ${quoteId(id)}. Unlock it first.`);
    }
    // 何も変わっていない要素はそのまま通す（最初から boundElements が配列でないなど、形の崩れた保存データでも断らない）。
    if (storedEqual(snap, cur)) continue;
    if (!isArrowBindableElement(snap)) {
      throw new WhiteboardEditError(`This edit would modify locked element ${quoteId(id)}. Unlock it first.`);
    }
    if (!storedEqualIgnoringBoundAndMeta(snap, cur)) {
      throw new WhiteboardEditError(`This edit would modify locked element ${quoteId(id)}. Unlock it first.`);
    }
    if (cur.boundElements !== null && cur.boundElements !== undefined && !Array.isArray(cur.boundElements)) {
      throw new WhiteboardEditError(`This edit would modify locked element ${quoteId(id)}. Unlock it first.`);
    }

    const snapArr = Array.isArray(snap.boundElements) ? (snap.boundElements as unknown[]) : [];
    const curArr = Array.isArray(cur.boundElements) ? (cur.boundElements as unknown[]) : [];
    const snapArrowIds = new Set<string>();
    for (const entry of snapArr) {
      if (isArrowRefLike(entry)) snapArrowIds.add(entry.id);
    }

    const usedSnap = new Uint8Array(snapArr.length);
    const matchedSnapIdx = new Int32Array(curArr.length).fill(-1);
    for (let j = 0; j < curArr.length; j++) {
      for (let s = 0; s < snapArr.length; s++) {
        if (!usedSnap[s] && storedEqual(snapArr[s], curArr[j])) {
          usedSnap[s] = 1;
          matchedSnapIdx[j] = s;
          break;
        }
      }
    }

    const reconciled: { entry: unknown; snapIdx: number }[] = [];
    const seenAddedArrowIds = new Set<string>();
    for (let j = 0; j < curArr.length; j++) {
      if (matchedSnapIdx[j] !== -1) {
        reconciled.push({ entry: curArr[j], snapIdx: matchedSnapIdx[j] });
        continue;
      }
      const entry = curArr[j];
      // 今回新たに追加されたきれいな重複なしの矢印参照だけ、最終シーンで生きている未ロック矢印が結び付いているか確認して整合する。
      if (isCleanArrowRef(entry) && !snapArrowIds.has(entry.id) && !seenAddedArrowIds.has(entry.id)) {
        seenAddedArrowIds.add(entry.id);
        if (isLiveUnlockedBoundArrow(finalById, entry.id, id)) {
          reconciled.push({ entry, snapIdx: -1 });
        }
        continue;
      }
      reconciled.push({ entry, snapIdx: -1 });
    }

    for (let s = 0; s < snapArr.length; s++) {
      if (usedSnap[s]) continue;
      const removed = snapArr[s];
      if (!isArrowRefLike(removed)) continue;
      if (isAcceptedArrowRemoval(initialById, finalById, removed.id, id)) continue;
      let insertAt = reconciled.findIndex((item) => item.snapIdx > s);
      if (insertAt === -1) {
        let lastBefore = -1;
        for (let r = reconciled.length - 1; r >= 0; r--) {
          if (reconciled[r].snapIdx >= 0 && reconciled[r].snapIdx < s) {
            lastBefore = r;
            break;
          }
        }
        insertAt = lastBefore === -1 ? 0 : lastBefore + 1;
      }
      reconciled.splice(insertAt, 0, { entry: JSON.parse(JSON.stringify(removed)), snapIdx: s });
    }

    const reconciledArr = reconciled.map((item) => item.entry);
    if (storedEqual(snapArr, reconciledArr)) {
      elements[curIdx] = JSON.parse(JSON.stringify(snap)) as WhiteboardElement;
      onRestored?.(id);
      continue;
    }

    const nextBound = reconciledArr.length ? reconciledArr : null;
    if (!isAllowedLockedBoundElementsChange(snap, nextBound, { initialById, finalById })) {
      throw new WhiteboardEditError(`This edit would modify locked element ${quoteId(id)}. Unlock it first.`);
    }
    if (!storedEqual(cur.boundElements, nextBound)) {
      cur.boundElements = nextBound;
    }
  }
}

// boundElements の変更が「変更前から白板にある矢印の逆参照を末尾に足すだけ」か（前からの項目は同じ順でそのまま）。
function addsOnlyExistingArrowRefs(el: { boundElements?: unknown }, next: unknown, liveIds: ReadonlySet<string>): boolean {
  if (!Array.isArray(next)) return false;
  const prev = Array.isArray(el.boundElements) ? (el.boundElements as unknown[]) : [];
  if (next.length <= prev.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!storedEqual(prev[i], next[i])) return false;
  }
  for (let i = prev.length; i < next.length; i++) {
    const entry: unknown = next[i];
    if (!isArrowRefLike(entry) || !liveIds.has(entry.id)) return false;
  }
  return true;
}

// 預かり分（入れ子も含む）の中に、白板上で生きている要素と同じ ID のものがあれば最初の 1 つを返す。
function findCollidingInStash(
  items: readonly StashedElement[] | undefined,
  liveIds: ReadonlySet<string>,
): StashedElement | null {
  if (!items?.length) return null;
  for (const item of items) {
    if (liveIds.has(item.id)) return item;
    const data = mindmapDataOf(item.customData);
    if (data?.role === "node" && data.stash?.length) {
      const nested = findCollidingInStash(data.stash, liveIds);
      if (nested) return nested;
    }
  }
  return null;
}

// 預かり分（入れ子も含む）の中に鍵の掛かった要素があれば、最初の 1 つを返す。
function findLockedInStash(items: readonly StashedElement[] | undefined): StashedElement | null {
  if (!items?.length) return null;
  for (const item of items) {
    if (item.locked === true) return item;
    const data = mindmapDataOf(item.customData);
    if (data?.role === "node" && data.stash?.length) {
      const nested = findLockedInStash(data.stash);
      if (nested) return nested;
    }
  }
  return null;
}

function collectStashedPool(items: readonly StashedElement[] | undefined, out: SceneElement[]) {
  if (!items?.length) return;
  for (const item of items) {
    out.push(item as unknown as SceneElement);
    const data = mindmapDataOf(item.customData);
    if (data?.role === "node" && data.stash?.length) collectStashedPool(data.stash, out);
  }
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
  text?: string | null;
  width?: number | null;
  height?: number | null;
  roundness?: "round" | "sharp" | null;
  color?: string | null;
  frameRef?: string | null;
};

export type StructuredCreateConnection = {
  fromRef: string;
  toRef: string;
  label?: string | null;
  color?: string | null;
};

export const AI_FRAME_LAYOUTS = ["row", "column", "grid"] as const;
export type AiFrameLayout = (typeof AI_FRAME_LAYOUTS)[number];

export type StructuredCreateInput = {
  frames?: StructuredCreateFrame[] | null;
  items?: StructuredCreateItem[] | null;
  connections?: StructuredCreateConnection[] | null;
  // 枠どうしの並べ方。null なら 5 枠までは横一列、それより多ければ格子。
  frameLayout?: AiFrameLayout | null;
};

// 新しいボードの枠どうしの間隔と、つながった要素の段（左から右）の間隔（矢印と矢印の文字が入る幅）、段の中の間隔。
const CREATE_FRAME_GAP = 60;
const CREATE_LAYER_GAP = 140;
const CREATE_STACK_GAP = 40;
// 枠の外の、まとまり（つながった要素・つながっていない要素）どうしの縦の間隔。
const CREATE_BLOCK_GAP = 72;
// 何枠までを既定で横一列に並べるか（それより多いと格子）。
const CREATE_ROW_FRAMES = 5;

// 枠どうしの並べ方：横一列は上をそろえて高さを同じに（かんばんの列）、縦一列は幅を同じに、格子はどの枠も同じ大きさ。
function placeCreatedFrames(sizes: { width: number; height: number }[], layout: AiFrameLayout, originX: number, originY: number): { x: number; y: number }[] {
  if (!sizes.length) return [];
  const maxWidth = Math.max(...sizes.map((size) => size.width));
  const maxHeight = Math.max(...sizes.map((size) => size.height));
  if (layout === "row") {
    let x = originX;
    return sizes.map((size) => {
      size.height = maxHeight;
      const pos = { x, y: originY };
      x += size.width + CREATE_FRAME_GAP;
      return pos;
    });
  }
  if (layout === "column") {
    let y = originY;
    return sizes.map((size) => {
      size.width = maxWidth;
      const pos = { x: originX, y };
      y += size.height + CREATE_FRAME_GAP;
      return pos;
    });
  }
  const cols = Math.max(1, Math.ceil(Math.sqrt(sizes.length)));
  return sizes.map((size, index) => {
    size.width = maxWidth;
    size.height = maxHeight;
    return { x: originX + (index % cols) * (maxWidth + CREATE_FRAME_GAP), y: originY + Math.floor(index / cols) * (maxHeight + CREATE_FRAME_GAP) };
  });
}

// 枠の外の要素の置き場所。矢印でつながった要素は、まとまりごとに左から右の段に並べる（矢印の元から幅優先でたどった段。
// 段の中は前の段のつながる先の順）。段は左をそろえるので、隣の段どうしの矢印は要素の上を通らない。
// つながっていない要素は、そのあとに格子で並べる。
function layoutUnframedItems(
  items: readonly { spec: StructuredCreateItem; box: { width: number; height: number } }[],
  connections: readonly StructuredCreateConnection[],
  originX: number,
  originY: number,
): { x: number; y: number }[] {
  const count = items.length;
  const indexOf = new Map(items.map((item, index) => [item.spec.ref, index]));
  const next = items.map(() => [] as number[]);
  const prev = items.map(() => [] as number[]);
  const linked = items.map(() => new Set<number>());
  for (const conn of connections) {
    const a = indexOf.get(typeof conn.fromRef === "string" ? conn.fromRef.trim() : "");
    const b = indexOf.get(typeof conn.toRef === "string" ? conn.toRef.trim() : "");
    if (a === undefined || b === undefined || a === b || linked[a].has(b)) continue;
    next[a].push(b);
    prev[b].push(a);
    linked[a].add(b);
    linked[b].add(a);
  }
  const positions: { x: number; y: number }[] = new Array(count);
  const seen = new Set<number>();
  let y = originY;
  for (let start = 0; start < count; start++) {
    if (seen.has(start) || !linked[start].size) continue;
    // つながったまとまり（入力の順）。
    const members: number[] = [];
    const queue = [start];
    seen.add(start);
    while (queue.length) {
      const current = queue.shift()!;
      members.push(current);
      for (const other of linked[current]) {
        if (!seen.has(other)) {
          seen.add(other);
          queue.push(other);
        }
      }
    }
    members.sort((a, b) => a - b);
    // 段：入ってくる矢印の無い要素（無ければ最初の要素）から、矢印の向きに幅優先でたどる。たどれなかった要素は、
    // つながる相手の段の隣（矢印の先しか無ければその左の段）に置いて、そこからまたたどる。
    const layer = new Map<number, number>();
    const walk = (roots: readonly number[]) => {
      const pending = [...roots];
      while (pending.length) {
        const current = pending.shift()!;
        for (const target of next[current]) {
          if (layer.has(target)) continue;
          layer.set(target, layer.get(current)! + 1);
          pending.push(target);
        }
      }
    };
    const roots = members.filter((index) => !prev[index].length);
    for (const root of roots.length ? roots : [members[0]]) layer.set(root, 0);
    walk(roots.length ? roots : [members[0]]);
    while (layer.size < members.length) {
      const index = members.find((candidate) => !layer.has(candidate) && [...linked[candidate]].some((other) => layer.has(other)))!;
      const before = prev[index].filter((other) => layer.has(other)).map((other) => layer.get(other)! + 1);
      const after = next[index].filter((other) => layer.has(other)).map((other) => layer.get(other)! - 1);
      // 0 より左になっても切り詰めない（同じ段に置くと矢印が段の中を縦に通る）。あとでまとまり全体をずらす。
      layer.set(index, before.length ? Math.max(...before) : Math.min(...after));
      walk([index]);
    }
    const lowest = Math.min(...layer.values());
    if (lowest < 0) for (const [index, depth] of layer) layer.set(index, depth - lowest);
    const layers: number[][] = [];
    for (const index of members) (layers[layer.get(index)!] ??= []).push(index);
    // 段の中の順：前の段でつながる要素の位置の平均（無ければ入力の順）。
    const rank = new Map<number, number>();
    layers.forEach((list, depth) => {
      if (depth > 0) {
        const score = (index: number) => {
          const from = prev[index].filter((other) => rank.has(other) && layer.get(other) === depth - 1);
          return from.length ? from.reduce((sum, other) => sum + rank.get(other)!, 0) / from.length : Number.POSITIVE_INFINITY;
        };
        list.sort((a, b) => score(a) - score(b) || a - b);
      }
      list.forEach((index, position) => rank.set(index, position));
    });
    const heights = layers.map((list) => (list ?? []).reduce((sum, index) => sum + items[index].box.height, 0) + CREATE_STACK_GAP * Math.max(0, (list ?? []).length - 1));
    const tallest = Math.max(...heights);
    let x = originX;
    layers.forEach((list, depth) => {
      if (!list) return;
      let top = y + Math.round((tallest - heights[depth]) / 2);
      for (const index of list) {
        positions[index] = { x, y: top };
        top += items[index].box.height + CREATE_STACK_GAP;
      }
      x += Math.max(...list.map((index) => items[index].box.width)) + CREATE_LAYER_GAP;
    });
    y += tallest + CREATE_BLOCK_GAP;
  }
  const loose = items.map((_, index) => index).filter((index) => !seen.has(index));
  const grid = layoutBoxes(loose.map((index) => items[index].box), "grid", originX, y);
  loose.forEach((index, position) => { positions[index] = grid[position]; });
  return positions;
}

export function buildStructuredWhiteboard(
  input: StructuredCreateInput,
  newId: () => string = randomElementId,
): { data: StoredWhiteboard; summaryLines: string[]; focusIds: string[]; created: Record<string, string> } {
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
    if (!ref || frameRefs.has(ref)) throw new WhiteboardEditError(`Duplicate or empty frame ref ${quoteValue(frame.ref)}.`);
    const name = sanitizeText(typeof frame.name === "string" ? frame.name : "", MAX_FRAME_NAME_LENGTH) || "Frame";
    frameRefs.set(ref, { id: newId(), spec: { ...frame, ref, name }, items: [] });
  }

  const itemRefs = new Map<string, { id: string; spec: StructuredCreateItem; frameId: string | null; box: { width: number; height: number } }>();
  const unframedItems: { id: string; spec: StructuredCreateItem; box: { width: number; height: number } }[] = [];

  for (const item of items) {
    const ref = typeof item.ref === "string" ? item.ref.trim() : "";
    if (!ref || itemRefs.has(ref) || frameRefs.has(ref)) {
      throw new WhiteboardEditError(`Duplicate or empty item ref ${quoteValue(item.ref)}.`);
    }
    if (!(AI_SHAPE_TYPES as readonly string[]).includes(item.type)) {
      throw new WhiteboardEditError(`Unsupported element type ${quoteValue(item.type)}.`);
    }
    const text = sanitizeText(typeof item.text === "string" ? item.text : "");
    const fontSize = item.type === "stickynote" ? 18 : 20;
    const box = measureBox(item.type, text, fontSize, item);
    const id = newId();
    const frameRef = typeof item.frameRef === "string" && item.frameRef.trim() ? item.frameRef.trim() : null;
    if (frameRef && !frameRefs.has(frameRef)) {
      throw new WhiteboardEditError(`Unknown frameRef ${quoteId(frameRef)} on item ${quoteId(ref)}.`);
    }
    const entry = { id, spec: { ...item, ref, text }, box };
    itemRefs.set(ref, { ...entry, frameId: frameRef ? frameRefs.get(frameRef)!.id : null });
    if (frameRef) frameRefs.get(frameRef)!.items.push(entry);
    else unframedItems.push(entry);
  }

  const skeletons: Record<string, unknown>[] = [];
  const focusIds: string[] = [];
  const summaryLines: string[] = [];

  // 枠の中を並べてから、枠どうしを frameLayout（既定は 5 枠まで横一列、それより多ければ格子）で並べる。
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

  const frameLayout: AiFrameLayout = input.frameLayout && (AI_FRAME_LAYOUTS as readonly string[]).includes(input.frameLayout)
    ? input.frameLayout
    : framePlacedSizes.length <= CREATE_ROW_FRAMES ? "row" : "grid";
  const frameOrigins = placeCreatedFrames(framePlacedSizes, frameLayout, 80, 80);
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
        text: it.spec.text ?? "",
        fixedWidth: it.spec.width,
        roundness: it.spec.roundness,
        fontSize,
        color: it.spec.color,
        frameId: fp.entry.id,
      }));
      focusIds.push(it.id);
    });
    maxBottom = Math.max(maxBottom, origin.y + fp.height);
  });

  if (unframedItems.length) {
    const startY = framePlacedSizes.length ? maxBottom + CREATE_BLOCK_GAP : 80;
    const positions = layoutUnframedItems(unframedItems, connections, 80, startY);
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
        text: it.spec.text ?? "",
        fixedWidth: it.spec.width,
        roundness: it.spec.roundness,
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

  for (const { id, spec, box } of itemRefs.values()) {
    if (spec.type !== "text" && spec.type !== "stickynote") {
      verifyShapeSize(byId.get(id)!, isEqualShape(spec.type) ? box : spec);
    }
  }

  // Add connections as bound arrows.
  for (const conn of connections) {
    const fromEntry = itemRefs.get(conn.fromRef?.trim() ?? "");
    const toEntry = itemRefs.get(conn.toRef?.trim() ?? "");
    if (!fromEntry || !toEntry) {
      throw new WhiteboardEditError(`Connection refers to unknown item ref (${quoteValue(conn.fromRef)} -> ${quoteValue(conn.toRef)}).`);
    }
    if (fromEntry.id === toEntry.id) {
      throw new WhiteboardEditError(`Connection cannot link item ${quoteValue(conn.fromRef)} to itself.`);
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
  // 枠と要素の ref → ID（作った後、同じ答えの中で続けて編集するときに使う）。
  const created = Object.fromEntries([...[...frameRefs].map(([ref, entry]) => [ref, entry.id]), ...[...itemRefs].map(([ref, entry]) => [ref, entry.id])]);
  return { data, summaryLines, focusIds, created };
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

export const AI_EDIT_OPS = [
  "add_element",
  "add_frame",
  "connect",
  "update_element",
  "delete_elements",
  "set_frame",
  "arrange",
  "group_elements",
  "add_mindmap_child",
  "add_mindmap_sibling",
  "move_mindmap_node",
  "draw",
  "add_mindmap",
  "add_diagram",
  "add_template",
  "set_canvas",
  "transform_elements",
  "duplicate_elements",
  "layer_elements",
  "align_elements",
  "distribute_elements",
  "set_mindmap",
  "update_formula",
] as const;

export type WhiteboardEditOp = {
  op: (typeof AI_EDIT_OPS)[number];
  ref?: string | null;
  elementType?: (typeof DRAW_TYPES)[number] | (typeof ASSET_TYPES)[number] | null;
  pageId?: string | null;
  attachmentId?: string | null;
  latex?: string | null;
  x?: number | null;
  y?: number | null;
  dx?: number | null;
  dy?: number | null;
  flip?: (typeof FLIPS)[number] | null;
  layer?: (typeof LAYERS)[number] | null;
  align?: (typeof ALIGNMENTS)[number] | null;
  collapsed?: boolean | null;
  width?: number | null;
  height?: number | null;
  angle?: number | null;
  points?: [number, number][] | null;
  fromPoint?: [number, number] | null;
  toPoint?: [number, number] | null;
  pressures?: number[] | null;
  variability?: "variable" | "constant" | null;
  streamline?: number | null;
  closed?: boolean | null;
  group?: string | string[] | null;
  strokeColor?: string | null;
  backgroundColor?: string | null;
  fillStyle?: "solid" | "hachure" | "cross-hatch" | null;
  strokeWidth?: number | "thin" | "medium" | "bold" | "extraBold" | null;
  roughness?: 0 | 1 | 2 | null;
  roundness?: "sharp" | "round" | null;
  opacity?: number | null;
  fontFamily?: "normal" | "hand" | "code" | null;
  textColor?: string | null;
  textAlign?: "left" | "center" | "right" | null;
  verticalAlign?: "top" | "middle" | "bottom" | null;
  startArrowhead?: string | null;
  endArrowhead?: string | null;
  arrowType?: "sharp" | "round" | "elbowed" | null;
  direction?: "right" | "both" | null;
  link?: string | null;
  locked?: boolean | null;
  grid?: boolean | null;
  elementId?: string | null;
  elementIds?: string[] | null;
  text?: string | null;
  color?: string | null;
  strokeStyle?: AiStrokeStyle | null;
  fontSize?: AiFontSize | number | `${number}` | null;
  fromId?: string | null;
  toId?: string | null;
  frameId?: string | null;
  nearId?: string | null;
  placement?: AiPlacement | null;
  layout?: AiLayout | null;
  ungroup?: boolean | null;
  // move_mindmap_node の新しい親の節。
  parentId?: string | null;
};

export type WhiteboardEditResult = {
  data: StoredWhiteboard;
  changes: ProposalChange[];
  focusIds: string[];
  unchanged: boolean;
  // この呼び出しの ref と、作った要素・枠の ID（モデルが次の呼び出しで使う）。
  created: Record<string, string>;
  // 適用はしたが、モデルに知らせたいこと（思考マップの横に別の図形を置いた、など）。英語。
  notes: string[];
};

function applyMindmapChangeToArray(elements: WhiteboardElement[], change: MindmapChange): WhiteboardElement[] {
  const liveIds = new Set(elements.filter((el) => el.isDeleted !== true).map((el) => el.id));
  const collidingRestored = findCollidingInStash(change.restored, liveIds);
  if (collidingRestored) {
    const existing = elements.find((el) => el.isDeleted !== true && el.id === collidingRestored.id);
    const kind = existing?.locked === true ? "locked element" : "element";
    throw new WhiteboardEditError(`Mind-map edit cannot expand because stashed element ${quoteId(collidingRestored.id)} collides with existing ${kind} ${quoteId(collidingRestored.id)}.`);
  }
  const lockedRestored = findLockedInStash(change.restored);
  if (lockedRestored) {
    throw new WhiteboardEditError(`Mind-map edit would restore locked element ${quoteId(lockedRestored.id)}. Unlock it first.`);
  }
  const next = elements.map((el) => {
    const patch = change.patches.get(el.id);
    if (!patch) return el;
    if (el.locked === true) {
      const changed = Object.entries(patch).filter(([key, val]) => !storedEqual(el[key], val));
      if (!changed.length) return el;
      const disallowed = changed.filter(([key, val]) => !(key === "boundElements" && isAllowedLockedBoundElementsChange(el, val)));
      if (disallowed.length) {
        throw new WhiteboardEditError(`Mind-map edit would modify locked element ${quoteId(el.id)}. Unlock it first.`);
      }
      return { ...el, ...Object.fromEntries(changed) };
    }
    return { ...el, ...patch };
  });
  if (change.added.length) {
    const created = convertSkeletons(change.added as Record<string, unknown>[]);
    next.push(...created);
  }
  return next;
}

// 畳んだ節が預かっている子孫の節の数。
function stashedNodes(node: SceneNode) {
  return (node.data.stash ?? []).filter((el) => mindmapDataOf(el.customData)?.role === "node").length;
}

// 畳んだ節が預かっている子孫のいちばん深い段（畳んだ節の子が 1）。
function stashedDepth(node: SceneNode) {
  const parents = new Map<string, string | null>();
  for (const el of node.data.stash ?? []) {
    const data = mindmapDataOf(el.customData);
    if (data?.role === "node") parents.set(el.id, data.parent);
  }
  let deepest = 0;
  for (const id of parents.keys()) {
    let depth = 0;
    let cursor: string | null | undefined = id;
    const seen = new Set<string>();
    while (cursor && parents.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      cursor = parents.get(cursor);
    }
    deepest = Math.max(deepest, depth);
  }
  return deepest;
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
type RegroupPlan = { origin: { x: number; y: number } | null; cols: number; placed: number; rowX: number; rowY: number; rowBottom: number };

// 途中で投げたエラーには、何番目の操作だったかをログのために付ける（observability.ts の withOpIndex）。
type Diagram = Awaited<ReturnType<typeof diagramToWhiteboard>>;

// Mermaid is asynchronous. Convert only those sources up front, then run every
// operation (including placement, refs and locks) in order in the same transaction.
export async function applyWhiteboardEditsAsync(currentData: unknown, rawOps: unknown, userRequest?: string, assets?: WhiteboardAssets, originalData: unknown = currentData): Promise<WhiteboardEditResult> {
  const request = requestedPrimitive(userRequest);
  if (request && Array.isArray(rawOps) && rawOps.length <= MAX_AI_WHITEBOARD_OPS) {
    rawOps = rawOps.map((op) => op?.op === "draw" || op?.op === "add_element" ? primitiveInput(op, request, "elementType") : op);
  }
  const diagrams = new Map<number, Diagram>();
  if (Array.isArray(rawOps) && rawOps.length <= MAX_AI_WHITEBOARD_OPS) {
    let total = 0;
    for (const [index, op] of rawOps.entries()) {
      if (op?.op !== "add_diagram") continue;
      try {
        const diagram = await diagramToWhiteboard(sourceText(op.text));
        total += diagram.data.elements.length;
        if (total > MAX_SCENE_ELEMENTS) throw new WhiteboardEditError("Use at most 3,000 new elements.");
        diagrams.set(index, diagram);
      } catch (error) {
        return withOpIndex((at) => { at.opIndex = index; throw error; });
      }
    }
  }
  const result = withOpIndex((at) => applyWhiteboardEditsAt(currentData, rawOps, randomElementId, at, diagrams, assets));
  if (request) {
    const original = sceneToStored(storedToScene(originalData)).data;
    const existing = new Map(original.elements.map((el) => [el.id, el]));
    const added = result.data.elements.filter((el) => !existing.has(el.id));
    const retained = result.data.elements.filter(el => existing.has(el.id));
    // A new page draft has no saved original, but may already have canvas defaults.
    const settings = originalData == null ? storedToScene(currentData).appState : original.appState;
    if (!storedEqual(settings ?? {}, result.data.appState ?? {}) ||
        retained.length !== existing.size || retained.some((el, i) => !storedEqual(original.elements[i], el))) {
      throw new WhiteboardEditError("Adding a single shape must preserve existing elements and canvas settings. Only draw the requested shape.");
    }
    verifyPrimitive(request, added);
  }
  return result;
}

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
  diagrams?: ReadonlyMap<number, Diagram>,
  assets: WhiteboardAssets = {},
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

  // 呼び出し開始時に鍵が掛かっていた要素の深い写しを取る（鍵の掛かった要素が無い白板では何もしない）。
  const initialLocked = new Map<string, WhiteboardElement>();
  const initialLockedRefIds = new Set<string>();
  for (const el of elements) {
    if (el.isDeleted === true || el.locked !== true) continue;
    if (!initialLocked.has(el.id)) {
      initialLocked.set(el.id, JSON.parse(JSON.stringify(el)) as WhiteboardElement);
      if (Array.isArray(el.boundElements)) {
        for (const entry of el.boundElements as unknown[]) {
          if (isArrowRefLike(entry)) initialLockedRefIds.add(entry.id);
        }
      }
    }
  }
  const initialLockedRefElements = new Map<string, WhiteboardElement>();
  if (initialLockedRefIds.size) {
    for (const el of elements) {
      if (el.isDeleted !== true && initialLockedRefIds.has(el.id) && !initialLockedRefElements.has(el.id)) {
        initialLockedRefElements.set(el.id, JSON.parse(JSON.stringify(el)) as WhiteboardElement);
      }
    }
  }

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

  const groups = drawingGroups(newId);
  let drawingCount = 0;
  let duplicatedBytes = 0;
  const refMap = new Map<string, string>();
  const changes: ProposalChange[] = [];
  const focusIds = new Set<string>();
  const notes: string[] = [];
  const session = new LayoutSession(() => elements);
  // どの操作がどの ref を作るか（後ろの操作の ref を先に使ったときに、そう知らせる）。
  const refAt = new Map<string, number>();
  rawOps.forEach((raw, idx) => {
    const ref = raw && typeof raw === "object" ? (raw as { ref?: unknown }).ref : undefined;
    if (typeof ref === "string" && ref.trim() && !refAt.has(ref.trim())) refAt.set(ref.trim(), idx);
  });
  // 見つからない ID・ref のエラー。後ろの操作の ref なら順番を、それ以外は使える ID を言う。
  const notFound = (i: number, opName: string, what: string, raw: unknown) => {
    const key = typeof raw === "string" ? raw.trim() : "";
    const later = refAt.get(key);
    const hint = later !== undefined && later >= i
      ? ` ${quoteId(key)} is the ref of operation #${later + 1}; a ref can only be used by operations after the one that defines it, so reorder the operations.`
      : " Use an ID shown by read_note, or a ref defined by an earlier operation in this same call (refs are not kept between calls).";
    return new WhiteboardEditError(`Operation #${i + 1} (${opName}): ${what} ${quoteValue(raw)} not found.${hint}`);
  };

  const findLive = (idOrRef: string): WhiteboardElement | undefined => {
    return session.live(refMap.get(idOrRef) ?? idOrRef);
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
    if (refMap.has(key)) throw new WhiteboardEditError(`Duplicate local ref ${quoteId(key)}.`);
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
  const currentBox = (unit: LayoutUnit): Box => session.boxOf(unit.ids) ?? unit.box;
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
  const topObstacles = (exclude: ReadonlySet<string>, index: UnitIndex = buildUnitIndex(elements)): Box[] => {
    const out: Box[] = [];
    for (const unit of index.inScope(null)) {
      const rest = unit.ids.filter((id) => !exclude.has(id));
      if (!rest.length || (!unit.frame && rest.length < unit.ids.length)) continue;
      const box = unit.frame && rest.length < unit.ids.length ? session.boxOf(rest) : unit.box;
      if (box) out.push(box);
    }
    return out;
  };
  // 単位を layout に並べたまとまりを、元の左上から、scope（枠の中か、いちばん上）のほかの単位に重ならない所へ置く。
  const placeBlock = (units: readonly LayoutUnit[], layout: AiLayout, scope: string | null, align: "center" | "start" = "center", index?: UnitIndex) => {
    const ownIds = new Set(units.flatMap((unit) => unit.ids));
    const boxes = units.map(currentBox);
    const sizes = boxes.map((b) => ({ width: Math.max(40, b.width), height: Math.max(40, b.height) }));
    const rel = layoutBoxes(sizes, layout, 0, 0, align);
    const block = unionBoxes(rel.map((pos, idx) => ({ ...pos, ...sizes[idx] })))!;
    const origin = unionBoxes(boxes)!;
    const obstacles = scope === null
      ? topObstacles(ownIds, index)
      : buildScopeIndex(elements, scope).inScope(scope).filter((unit) => !unit.ids.some((id) => ownIds.has(id))).map((unit) => unit.box);
    const flow = scope ? inferFlow(obstacles) : null;
    const pos = findFreeSpot({ x: origin.x, y: origin.y }, block, obstacles, { direction: flow === "column" ? "below" : "right" });
    units.forEach((unit, idx) => moveUnitTo(unit, pos.x + rel[idx].x - block.x, pos.y + rel[idx].y - block.y));
  };
  const lockedIdsOf = (units: readonly LayoutUnit[]) => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const unit of units) {
      for (const id of unit.ids) {
        const el = findLive(id);
        if (el?.locked === true && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    return ids;
  };
  const lockedError = (i: number, name: string, lockedUnits: readonly LayoutUnit[] = []) => {
    const ids = lockedIdsOf(lockedUnits).slice(0, 5).map(quoteId);
    const named = ids.length ? ` (${ids.join(", ")})` : "";
    return new WhiteboardEditError(`Operation #${i + 1} (${name}): one or more of the elements it would change or move are locked${named} (or grouped with a locked element). Unlock them first, or leave them out of this operation.`);
  };

  // ---- 思考マップ ----
  // 木の要素（節・節の文字・線・線の文字）。
  const treeElements = (root: string) => {
    const own = elements.filter((el) => el.isDeleted !== true && mindmapDataOf(el.customData)?.tree === root);
    const ids = new Set(own.map((el) => el.id));
    return [...own, ...elements.filter((el) => el.isDeleted !== true && isBoundText(el) && ids.has(el.containerId as string))];
  };
  // 木の、この呼び出しで最初に変える前の箱（新しい節は数えない。名前を変えて大きくした節は元の大きさ）。
  const treeBefore = new Map<string, Box | null>();
  const rememberTree = (root: string) => {
    if (treeBefore.has(root)) return;
    treeBefore.set(root, unionBoxes(treeElements(root).filter((el) => !session.fresh.has(el.id)).map((el) => session.originalBox(el))));
  };
  // 思考マップの差分を当て、触れた木と roots の木を置き直し、線を節に結び付ける（エディターと同じ composeMindmapScene）。
  // 位置の変わる要素は前の箱を覚え（noteBefore）、新しい要素（足した節・線、畳みから戻した要素）は作ったものとして記録する。
  // 鍵の掛かった要素（節・節の文字・線・枝ラベル、畳みから戻す要素も）について、矢印の逆参照（boundElements）以外の
  // 保存項目（位置・大きさ・文字・customData の order/tree/collapsed・startBinding/endBinding・frameId・削除など）が
  // 1 つでも変わるときは断る（同じ値の書き戻しは無視し、版番号も上げない）。by は「Operation #n (op)」、最後の置き直しは null。
  const composeMindmap = (change: MindmapChange, roots: Iterable<string>, by: string | null = null) => {
    const beforeScene = elements as unknown as SceneElement[];
    const liveIds = new Set(elements.filter((el) => el.isDeleted !== true).map((el) => el.id));
    const collidingRestored = findCollidingInStash(change.restored, liveIds);
    if (collidingRestored) {
      const existing = findLive(collidingRestored.id);
      const kind = existing?.locked === true ? "locked element" : "element";
      throw new WhiteboardEditError(`${by ? `${by}: ` : ""}cannot expand collapsed topic because stashed element ${quoteId(collidingRestored.id)} collides with existing ${kind} ${quoteId(collidingRestored.id)}.`);
    }
    const lockedBefore = new Map(elements.filter((el) => el.isDeleted !== true && el.locked === true).map((el) => [el.id, el]));
    const restoredIds = new Set(change.restored.map((item) => item.id));
    // 今回の変更が触れる木（渡された roots と、change に含まれる要素が属する木）。
    // 触れていない別の思考マップの鍵付き要素には自動修復（bindMindmapEdges など）を適用せず、エラーにもしない。
    const touchedIds = new Set<string>([
      ...change.patches.keys(),
      ...change.added.map((item) => item.id),
      ...change.restored.map((item) => item.id),
    ]);
    const beforeTrees = lockedBefore.size ? readMindmapTrees(beforeScene) : null;
    const touchedRoots = new Set<string>(roots);
    const findBeforeNode = beforeTrees ? mindmapFinder(beforeScene, beforeTrees) : null;
    if (findBeforeNode) {
      for (const id of touchedIds) {
        const found = findBeforeNode(id);
        if (found) touchedRoots.add(found.tree.root.id);
      }
      for (const item of change.added) {
        const data = mindmapDataOf(item.customData);
        if (data) touchedRoots.add(data.tree);
      }
      for (const item of change.restored) {
        const data = mindmapDataOf(item.customData);
        if (data) touchedRoots.add(data.tree);
      }
      for (const values of change.patches.values()) {
        const data = mindmapDataOf(values.customData);
        if (data) touchedRoots.add(data.tree);
      }
    }
    const isInTouchedTree = (el: SceneElement): boolean => {
      if (touchedIds.has(el.id) || touchedRoots.has(el.id)) return true;
      const found = findBeforeNode?.(el.id);
      if (found) return touchedRoots.has(found.tree.root.id);
      const owner = isBoundText(el as unknown as WhiteboardElement)
        ? findLive(el.containerId as string) as unknown as SceneElement | undefined
        : el;
      const data = mindmapDataOf(owner?.customData);
      if (!data) return false;
      if (touchedRoots.has(data.tree)) return true;
      if (data.role === "edge") {
        const pTree = findBeforeNode?.(data.parent)?.tree.root.id;
        const cTree = findBeforeNode?.(data.child)?.tree.root.id;
        return (!!pTree && touchedRoots.has(pTree)) || (!!cTree && touchedRoots.has(cTree));
      }
      return false;
    };

    let lockedViolation: SceneElement | null = findLockedInStash(change.restored) as unknown as SceneElement | null;
    const composed = lockedViolation
      ? null
      : composeMindmapScene(beforeScene, change, roots, {
        update: (el, values) => {
          if (el.locked === true && (liveIds.has(el.id) || restoredIds.has(el.id))) {
            const changed = Object.entries(values).filter(([key, val]) => !storedEqual(el[key], val));
            if (!changed.length) return el;
            // 触れていない木の鍵付き要素に、前からあった線の逆参照を足すだけの補修は適用せず、そのまま残す。
            // 位置・思考マップの印など、ほかの項目が変わるとき（置き直しがこの要素を今回の木につないだとき）や、
            // 今回作った・戻した線の逆参照は、下の通常の検査に回す（黙って飛ばすと、文字や線だけが動いて要素から離れる）。
            if (liveIds.has(el.id) && changed.length === 1 && changed[0][0] === "boundElements"
              && addsOnlyExistingArrowRefs(el, changed[0][1], liveIds) && !isInTouchedTree(el)) return el;
            const disallowed = changed.filter(([key, val]) => !(key === "boundElements" && isAllowedLockedBoundElementsChange(el as unknown as WhiteboardElement, val)));
            if (disallowed.length) {
              if (!lockedViolation) lockedViolation = el;
              return el;
            }
            // 鍵付き要素の boundElements だけの変更は位置・枠を変えないので session.noteBefore に載せない。
            return { ...el, ...Object.fromEntries(changed), version: num(el.version, 1) + 1 };
          }
          if (liveIds.has(el.id)) session.noteBefore(el as unknown as WhiteboardElement);
          return { ...el, ...values, version: num(el.version, 1) + 1 };
        },
        // 線の下書きの start / end は、同じ下書きの中の図形にしか結び付かない（親の節は白板にある）。結び付きは置き直しが付ける。
        create: (skeletons) => convertSkeletons(skeletons.map((skeleton) => {
          const { start: _start, end: _end, ...rest } = skeleton;
          void _start; void _end;
          return rest;
        })) as unknown as SceneElement[],
      });
    if (!lockedViolation && composed && lockedBefore.size) {
      const afterById = new Map(composed.elements.filter((el) => el.isDeleted !== true).map((el) => [el.id, el]));
      const afterIndexById = new Map<string, number>();
      composed.elements.forEach((el, idx) => {
        if (el.isDeleted !== true && !afterIndexById.has(el.id)) afterIndexById.set(el.id, idx);
      });
      for (const [id, beforeEl] of lockedBefore) {
        const afterEl = afterById.get(id);
        if (!afterEl) {
          lockedViolation = beforeEl as unknown as SceneElement;
          break;
        }
        if (storedEqual(beforeEl.boundElements, afterEl.boundElements)) continue;
        // 新しく付いた矢印の逆参照を検証する。
        // 既存のロック済み矢印（すでにこの節に結び付いていたもの）への修復は拒否せず取り下げ、実態の無い参照だけ拒否する。
        const beforeArrows = new Set(
          (Array.isArray(beforeEl.boundElements) ? (beforeEl.boundElements as unknown[]) : [])
            .filter(isArrowRefLike)
            .map((ref) => ref.id),
        );
        const afterBound = Array.isArray(afterEl.boundElements) ? (afterEl.boundElements as unknown[]) : [];
        let droppedLockedArrow = false;
        let badRef = false;
        const filtered: unknown[] = [];
        for (const entry of afterBound) {
          if (isCleanArrowRef(entry) && !beforeArrows.has(entry.id)) {
            const arrow = afterById.get(entry.id);
            const reallyBinds = !!arrow && arrow.type === "arrow"
              && (bindingId(arrow.startBinding) === id || bindingId(arrow.endBinding) === id);
            if (!reallyBinds) {
              badRef = true;
              break;
            }
            if (arrow.locked === true) {
              droppedLockedArrow = true;
              continue;
            }
          }
          filtered.push(entry);
        }
        if (badRef) {
          lockedViolation = beforeEl as unknown as SceneElement;
          break;
        }
        if (droppedLockedArrow) {
          const idx = afterIndexById.get(id)!;
          const beforeArr = Array.isArray(beforeEl.boundElements) ? (beforeEl.boundElements as unknown[]) : [];
          if (storedEqual(beforeArr, filtered)) {
            composed.elements[idx] = beforeEl as unknown as SceneElement;
          } else {
            composed.elements[idx] = { ...afterEl, boundElements: filtered.length ? (filtered as SceneElement["boundElements"]) : null };
          }
        }
      }
    }
    if (lockedViolation) {
      // 節の文字・線は、その節（線なら子の節）で指す。畳みから戻す要素の入れ物も探す。
      const moved = lockedViolation as SceneElement;
      const pool: SceneElement[] = [
        ...(composed ? composed.elements : (elements as unknown as readonly SceneElement[])),
      ];
      collectStashedPool(change.restored, pool);
      const owner = isBoundText(moved as unknown as WhiteboardElement)
        ? pool.find((el) => el.id === moved.containerId) ?? moved
        : moved;
      const data = mindmapDataOf(owner.customData);
      const topic = data?.role === "edge" ? data.child : owner.id;
      const detail = moved.id === topic ? "(or that topic's text or connector)" : `(locked element ${quoteId(moved.id)})`;
      throw new WhiteboardEditError(`${by ? `${by}: this` : "This"} edit updates mind map ${quoteId(data?.tree ?? topic)}, which would modify its locked topic ${quoteId(topic)} ${detail}. Unlock it first, or leave that mind map as it is.`);
    }
    if (!composed) return;
    elements = composed.elements as unknown as WhiteboardElement[];
    for (const el of elements) if (el.isDeleted !== true && !liveIds.has(el.id)) session.added(el);
  };
  // 根が枠の中の木は、置き直して枠からはみ出た節も枠に残し、枠を広げる（エディターは枠から外すが、AI が足した節が枠の外に
  // 散らばらないように）。鍵の掛かった枠は広げられないので、エディターと同じく枠の外に出たままにする。
  const keepTreeInFrame = (root: string) => {
    const rootEl = findLive(root);
    const frame = rootEl && typeof rootEl.frameId === "string" ? findLive(rootEl.frameId) : undefined;
    if (!frame || frame.type !== "frame" || frame.locked === true) return;
    let moved = false;
    for (const el of treeElements(root)) {
      if (el.frameId === frame.id || el.locked === true) continue;
      session.noteBefore(el);
      el.frameId = frame.id;
      moved = true;
    }
    if (moved) session.growFrame(frame.id);
  };
  // ID（か ref・節の文字の ID）の思考マップの節。
  const mindmapNodeOf = (raw: string) => mindmapFinder(elements as unknown as SceneElement[])(refMap.get(raw.trim()) ?? raw.trim());
  // 木の節の数（畳んで預けた節も）。
  const treeSize = (tree: SceneTree) => {
    let count = 0;
    for (const node of tree.nodes.values()) count += 1 + stashedNodes(node);
    return count;
  };
  // 節から下の段数（畳んで預けた子孫も）と、節の数（自分と子孫、預けた分も）。
  const subtreeShape = (node: SceneNode) => {
    let height = 0;
    let count = 0;
    const stack: SceneNode[] = [node];
    while (stack.length) {
      const current = stack.pop()!;
      count += 1 + stashedNodes(current);
      height = Math.max(height, current.depth - node.depth + stashedDepth(current));
      stack.push(...current.children);
    }
    return { height, count };
  };
  // 枝（節と子孫の節、その文字、枝の中への線とその文字、畳んで預けた分）で鍵の掛かった要素が付いている節と、その要素の ID。無ければ null。
  // 節への線は、その節（線の子）のものとして数える（節を動かすと、親からの線も付け直す）。
  const lockedInBranch = (start: SceneNode): { topicId: string; elementId: string } | null => {
    const owner = new Map<string, string>();
    const stack: SceneNode[] = [start];
    while (stack.length) {
      const current = stack.pop()!;
      owner.set(current.id, current.id);
      const stashed = findLockedInStash(current.data.stash);
      if (stashed) return { topicId: current.id, elementId: stashed.id };
      stack.push(...current.children);
    }
    for (const el of elements) {
      const data = el.isDeleted === true ? null : mindmapDataOf(el.customData);
      if (data?.role === "edge" && owner.has(data.child)) owner.set(el.id, data.child);
    }
    for (const el of elements) {
      if (el.isDeleted === true || el.locked !== true) continue;
      const topicId = owner.get(el.id) ?? (isBoundText(el) ? owner.get(el.containerId as string) : undefined);
      if (topicId) return { topicId, elementId: el.id };
    }
    return null;
  };
  const nodeName = (node: SceneNode) => shortLabel(getElementLabel(elements, node.element as unknown as WhiteboardElement), "topic");

  // 新しい枠の名前を付けた arrange（枠を指定しないもの）をまとめて見ておく。無ければ白板を分けない（大きな白板で毎回分けない）。
  const regroupAt = rawOps.flatMap((raw, idx) => {
    const op = raw as WhiteboardEditOp | null;
    if (!op || typeof op !== "object" || op.op !== "arrange") return [];
    if (typeof op.text !== "string" || !op.text.trim() || (typeof op.frameId === "string" && op.frameId.trim())) return [];
    return [idx];
  });
  // その「まとめて整理」が動かす単位（今の白板で）。
  const regroupUnits = (idx: number, index: UnitIndex): LayoutUnit[] => {
    const op = rawOps[idx] as WhiteboardEditOp;
    const out: LayoutUnit[] = [];
    for (const rawId of Array.isArray(op.elementIds) ? op.elementIds : []) {
      if (typeof rawId !== "string") continue;
      const el = resolveContainer(rawId.trim());
      if (!el || el.type === "frame") continue;
      const unit = index.unitOf(el.id);
      if (unit) out.push(unit);
    }
    return out;
  };
  const regroup: RegroupPlan = (() => {
    const count = regroupAt.length;
    const index = count ? buildUnitIndex(elements) : null;
    const union = index ? unionBoxes(regroupAt.flatMap((idx) => regroupUnits(idx, index).map((unit) => unit.box))) : null;
    const origin = union ? { x: Math.round(union.x), y: Math.round(union.y) } : null;
    return { origin, cols: count <= 4 ? Math.max(1, count) : Math.ceil(Math.sqrt(count)), placed: 0, rowX: origin?.x ?? 0, rowY: origin?.y ?? 0, rowBottom: origin?.y ?? 0 };
  })();
  // 「まとめて整理」の次の枠の置き場所。このあとの「まとめて整理」が動かす要素には重ねてよい（今の白板で数える：
  // 前の操作でグループから外した要素は、もう一緒に動かないので、よける）。呼び出し元の arrange が作った index を使い回す。
  const placeRegroupBlock = (i: number, size: { width: number; height: number }, own: readonly LayoutUnit[], index: UnitIndex): { x: number; y: number } => {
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
    const pending = new Set(ownIds);
    for (const idx of regroupAt) {
      if (idx > i) for (const unit of regroupUnits(idx, index)) for (const id of unit.ids) pending.add(id);
    }
    const obstacles = topObstacles(pending, index);
    const pos = findFreeSpot({ x: regroup.rowX, y: regroup.rowY }, size, obstacles);
    regroup.placed += 1;
    regroup.rowX = pos.x + size.width + BLOCK_GAP;
    regroup.rowBottom = Math.max(regroup.rowBottom, pos.y + size.height);
    return pos;
  };

  const placeAddition = (op: WhiteboardEditOp, i: number, box: { width: number; height: number }) => {
    let targetFrame: WhiteboardElement | null = null;
    if (typeof op.frameId === "string" && op.frameId.trim()) {
      const frame = findLive(op.frameId.trim());
      if (!frame) throw notFound(i, op.op, "frame", op.frameId);
      if (frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1} (${op.op}): ${quoteId(op.frameId.trim())} is not a frame.`);
      targetFrame = frame;
    }
    const hasNear = typeof op.nearId === "string" && op.nearId.trim().length > 0;
    const anchor = hasNear ? resolveContainer(op.nearId!.trim()) : undefined;
    if (hasNear && !anchor) throw notFound(i, op.op, "nearId", op.nearId);
    // 思考マップの節の隣に置いた図形は、マップの節にならない（エラーにはせず、結果で知らせる）。
    if (op.op === "add_element" && anchor && mindmapDataOf(anchor.customData)?.role === "node") {
      notes.push(`Operation #${i + 1} (add_element) placed a separate shape next to mind-map topic ${quoteId(anchor.id)}; it is not part of the mind map. To add a topic to the mind map, use add_mindmap_child or add_mindmap_sibling.`);
    }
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
    if (op.x != null || op.y != null) {
      pos = { x: numberIn(op.x ?? 0, "x"), y: numberIn(op.y ?? 0, "y") };
    } else if (targetFrame) {
      const insideObstacles = buildScopeIndex(elements, targetFrame.id).inScope(targetFrame.id).map((unit) => unit.box);
      if (anchor && frameOf(anchor)?.id === targetFrame.id) {
        pos = findFreePosition(besideAnchor(elementBounds(anchor)), box, insideObstacles, placement);
      } else {
        pos = session.nextSlot(targetFrame.id, box);
      }
    } else if (anchor) {
      pos = findFreePosition(besideAnchor(elementBounds(anchor)), box, obstacleBoxes(), placement);
    } else {
      const allBoxes = obstacleBoxes();
      const union = unionBoxes(allBoxes);
      const desired = union ? { x: union.x, y: union.y + union.height + ELEMENT_GAP * 1.5 } : { x: 100, y: 100 };
      pos = findFreePosition(desired, box, allBoxes, "right");
    }
    return { pos, targetFrame };
  };

  for (let i = 0; i < rawOps.length; i++) {
    at.opIndex = i;
    const raw = rawOps[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new WhiteboardEditError(`Operation #${i + 1} must be an object.`);
    }
    const op = raw as WhiteboardEditOp;

    if (op.op === "set_canvas") {
      const settings = canvasSettings({ backgroundColor: op.color ?? op.backgroundColor, grid: op.grid });
      const after: string[] = [];
      if (settings.viewBackgroundColor != null && settings.viewBackgroundColor !== appState.viewBackgroundColor) {
        appState.viewBackgroundColor = settings.viewBackgroundColor;
        after.push(`color: ${settings.viewBackgroundColor}`);
      }
      if (settings.gridModeEnabled != null && settings.gridModeEnabled !== appState.gridModeEnabled) {
        appState.gridModeEnabled = settings.gridModeEnabled;
        after.push(settings.gridModeEnabled ? "grid: on" : "grid: off");
      }
      if (after.length) changes.push({ op: "update", block: 0, target: { type: "elements", count: 1, name: "Whiteboard" }, after: after.join(" · ") });
      continue;
    }

    if (op.op === "draw" || op.op === "add_element" || op.op === "add_mindmap" || op.op === "add_diagram" || op.op === "add_template") {
      let parts: WhiteboardElement[];
      let frame: WhiteboardElement | null = null;
      let primaryId: string;
      if (op.op === "draw" || op.op === "add_element") {
        const shape = (AI_SHAPE_TYPES as readonly unknown[]).includes(op.elementType);
        if (!shape && op.op === "add_element") {
          throw new WhiteboardEditError(`Operation #${i + 1} (add_element): elementType must be one of ${AI_SHAPE_TYPES.join(", ")}.`);
        }
        const type = op.elementType!;
        const supportsText = type !== "line" && type !== "freedraw" && type !== "highlighter";
        const text = supportsText && typeof op.text === "string" ? sanitizeText(op.text) : "";
        const input = { ...op, type, fromRef: op.fromId, toRef: op.toId };
        if (op.op === "add_element") {
          const fontSize = fontPixels(i, op) ?? (type === "stickynote" ? 18 : 20);
          checkChoice(i, "add_element", "strokeStyle", op.strokeStyle, AI_STROKE_STYLES);
          const size = measureBox(type as AiShapeType, text, fontSize, op);
          const colors = resolveColors(type, op.color);
          Object.assign(input, {
            text: text || (type === "text" ? "Text" : null),
            strokeColor: op.strokeColor ?? colors.strokeColor,
            backgroundColor: op.backgroundColor ?? colors.backgroundColor,
            roundness: op.roundness ?? (type === "rectangle" && text && op.width == null && op.height == null ? "round" : null),
            ...(type === "text" ? {} : size),
          });
        }
        if (op.frameId != null && op.frameId !== "") {
          const found = typeof op.frameId === "string" && findLive(op.frameId.trim());
          if (!found || found.type !== "frame") throw notFound(i, op.op, "frame", op.frameId);
          frame = found;
        }
        if (op.elementType === "arrow" && op.locked === true) {
          for (const ref of [op.fromId, op.toId]) {
            if (typeof ref === "string" && ref.trim()) {
              const target = resolveContainer(ref.trim());
              if (target?.locked === true) {
                throw new WhiteboardEditError(`Operation #${i + 1} (draw): cannot bind a locked arrow to locked element ${quoteId(target.id)}. Unlock one of them first.`);
              }
            }
          }
        }
        if ((shape || isAsset(type)) && !frame && typeof op.nearId === "string" && op.nearId.trim()) {
          const anchor = resolveContainer(op.nearId.trim());
          if (anchor) frame = frameOf(anchor);
        }
        primaryId = newId();
        parts = isAsset(type)
          ? drawAsset(input, type, assets, files, primaryId, frame?.id ?? null, groups)
          : drawElement(input, { id: primaryId, frameId: frame?.id ?? null, groups, resolve: resolveContainer });
        if (type !== "pageCard" && op.pageId != null) parts.find((el) => el.id === primaryId)!.link = verifiedPageLink(op, assets);
        if ((shape || isAsset(type)) && op.x == null && op.y == null) {
          const { pos, targetFrame } = placeAddition(op, i, drawingBounds(parts));
          placeDrawing(parts, pos);
          frame = targetFrame;
        }
        changes.push({
          op: "add", block: 0, target: { type: "elements", count: 1, name: shortLabel(text, type) },
          after: `${type}: ${text || "(empty)"}`,
        });
      } else {
        let kind: string;
        if (op.op === "add_template") {
          const template = nativeTemplate(op.text, newId);
          parts = template.elements;
          primaryId = template.rootId;
          kind = template.kind;
        } else if (op.op === "add_mindmap") {
          const map = nativeMindmap(op.text, op.direction, newId);
          parts = map.elements;
          primaryId = map.rootId;
          kind = "mindmap";
          if (map.trimmed) notes.push(`Operation #${i + 1}: the mind map was trimmed to its size limits.`);
        } else {
          const diagram = diagrams?.get(i);
          if (!diagram) throw new WhiteboardEditError("Use the asynchronous editor for Mermaid diagrams.");
          parts = diagram.data.elements;
          kind = diagram.kind;
          primaryId = parts.find((el) => isArrowBindableElement(el))?.id ?? parts[0].id;
        }
        const { pos, targetFrame } = placeAddition(op, i, drawingBounds(parts));
        placeDrawing(parts, pos);
        frame = targetFrame;
        if (frame && parts.some((el) => el.type === "frame")) throw new WhiteboardEditError("A framed template cannot nest inside another frame.");
        if (frame) for (const el of parts) el.frameId = frame.id;
        const count = parts.filter((el) => !isBoundText(el)).length;
        changes.push({
          op: "add", block: 0, target: { type: "elements", count },
          after: `Diagram (${kind}, ${count} element${count === 1 ? "" : "s"})`,
        });
      }
      drawingCount += parts.length;
      if (drawingCount > MAX_SCENE_ELEMENTS) throw new WhiteboardEditError("Use at most 3,000 new elements.");
      checkDrawingBounds(parts);
      for (const el of parts) {
        if (session.live(el.id)) throw new WhiteboardEditError("Duplicate diagram element ID.");
        usedIds.add(el.id);
        if (!isBoundText(el)) focusIds.add(el.id);
      }
      addElements(parts);
      if (frame) session.growFrame(frame.id);
      registerRef(op.ref, primaryId);
      continue;
    }

    if (op.op === "add_frame") {
      const name = sanitizeText(typeof op.text === "string" ? op.text : "", MAX_FRAME_NAME_LENGTH) || "Frame";
      const id = newId();
      const childInputs = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      const children: WhiteboardElement[] = [];
      const seenChild = new Set<string>();
      for (const rawId of childInputs) {
        const trimmed = rawId.trim();
        const direct = findLive(trimmed);
        const target = resolveContainer(trimmed);
        if (!target) throw notFound(i, "add_frame", "element", rawId);
        if (direct && direct.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): element ${quoteId(direct.id)} is locked. Unlock it first.`);
        if (target.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): element ${quoteId(target.id)} is locked. Unlock it first.`);
        if (target.type === "frame") throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): cannot nest frame ${quoteId(trimmed)} inside another frame.`);
        if (!seenChild.has(target.id)) {
          seenChild.add(target.id);
          children.push(target);
        }
      }
      // グループの仲間・付いた文字・同じ絵の線も一緒に枠に入れる。
      const index = children.length ? buildUnitIndex(elements) : null;
      const childUnits = index ? unitsForSeeds(children, index) : [];
      // 図形どうしをつなぐ線だけを渡されたときは、囲む物が無い（線は両端の図形に付いて動く）。空の枠を作らずに断る。
      if (children.length && !childUnits.length) {
        throw new WhiteboardEditError(`Operation #${i + 1} (add_frame): connector arrows follow the shapes they connect; pass the connected shapes' ids in elementIds instead.`);
      }
      const lockedChildren = childUnits.filter((unit) => unit.locked);
      if (lockedChildren.length) throw lockedError(i, "add_frame", lockedChildren);
      const framedIds = new Set(childUnits.flatMap((unit) => unit.ids));
      const framedCount = children.filter((child) => framedIds.has(child.id)).length;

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
        const others = topObstacles(ownIds, index!);
        const content = contentBox;
        if (childUnits.some((unit) => unit.scope !== null) || others.some((box) => intersects(box, content))) {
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
          if (!anchor) throw notFound(i, "add_frame", "nearId", op.nearId);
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

      const width = op.width == null ? frameBox.width : numberIn(op.width, "width", 0.01);
      const height = op.height == null ? frameBox.height : numberIn(op.height, "height", 0.01);
      if (childUnits.length && (width < frameBox.width - FRAME_PADDING || height < frameBox.height - FRAME_PADDING)) {
        throw new WhiteboardEditError("The frame is too small for the selected contents.");
      }
      const x = op.x == null ? frameBox.x : numberIn(op.x, "x");
      const y = op.y == null ? frameBox.y : numberIn(op.y, "y");
      session.translate(framedIds, x - frameBox.x, y - frameBox.y);
      if (x !== frameBox.x || y !== frameBox.y) contentBox = null;
      frameBox = { x, y, width, height };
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
      if (op.locked === true) frameEl.locked = true;
      checkDrawingBounds([frameEl]);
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
        after: framedCount ? `Frame "${name}" (${framedCount} element${framedCount === 1 ? "" : "s"})` : `Frame "${name}"`,
      });
      continue;
    }

    if (op.op === "connect") {
      if (typeof op.fromId !== "string" || !op.fromId.trim() || typeof op.toId !== "string" || !op.toId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (connect): fromId and toId are required.`);
      }
      checkChoice(i, "connect", "strokeStyle", op.strokeStyle, AI_STROKE_STYLES);
      const fromEl = resolveContainer(op.fromId.trim());
      const toEl = resolveContainer(op.toId.trim());
      if (!fromEl) throw notFound(i, "connect", "source element", op.fromId);
      if (!toEl) throw notFound(i, "connect", "target element", op.toId);
      for (const end of [fromEl, toEl]) {
        if (end.type === "frame") {
          throw new WhiteboardEditError(`Operation #${i + 1} (connect): cannot connect frame ${quoteId(end.id)} directly; connect elements instead.`);
        }
        if (!isArrowBindableElement(end)) {
          const kind = isBoundText(end) ? "bound text" : end.type;
          throw new WhiteboardEditError(`Operation #${i + 1} (connect): cannot connect ${kind} ${quoteId(end.id)}; arrows can only connect shapes, sticky notes, images, or free text.`);
        }
      }
      if (fromEl.id === toEl.id) {
        throw new WhiteboardEditError(`Operation #${i + 1} (connect): cannot connect an element to itself.`);
      }
      // 思考マップの節から、この呼び出しで作った図形へ矢印を引いても、その図形はマップの節にならない（結果で知らせる）。
      const fromNode = mindmapDataOf(fromEl.customData)?.role === "node";
      const toNode = mindmapDataOf(toEl.customData)?.role === "node";
      if ((fromNode && !toNode && session.fresh.has(toEl.id)) || (toNode && !fromNode && session.fresh.has(fromEl.id))) {
        const node = fromNode ? fromEl : toEl;
        notes.push(`Operation #${i + 1} (connect) drew a plain arrow between mind-map topic ${quoteId(node.id)} and a shape created in this call; that shape is not part of the mind map. To add a topic to the mind map, use add_mindmap_child or add_mindmap_sibling instead of add_element + connect.`);
      }
      const arrowId = newId();
      const label = typeof op.text === "string" && op.text.trim() ? sanitizeText(op.text, 200) : "";
      const sharedFrame = typeof fromEl.frameId === "string" && fromEl.frameId === toEl.frameId ? fromEl.frameId : null;
      if (op.locked && (fromEl.locked || toEl.locked)) throw new WhiteboardEditError("Cannot bind a locked arrow to a locked element.");
      const converted = drawElement({
        ...op, type: "arrow", text: label, fromRef: op.fromId, toRef: op.toId,
        arrowType: op.arrowType ?? op.roundness ?? "round",
      }, { id: arrowId, frameId: sharedFrame, groups, resolve: resolveContainer });
      centerArrowLabels(converted.find((el) => el.id === arrowId)!, converted);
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

    if (op.op === "transform_elements" || op.op === "duplicate_elements" || op.op === "layer_elements" || op.op === "align_elements" || op.op === "distribute_elements") {
      const ids = op.elementIds ?? (op.elementId ? [op.elementId] : []);
      if (!Array.isArray(ids) || !ids.length) throw new WhiteboardEditError(`Operation #${i + 1} (${op.op}): provide elementIds.`);
      const targets = ids.map((value) => {
        const target = typeof value === "string" && resolveContainer(value.trim());
        if (!target) throw notFound(i, op.op, "element", value);
        return target;
      });
      const selection = selectElements(elements, targets, session);
      let focused = selection.items;
      let change: ProposalChange["op"] = "move";
      if (op.op === "duplicate_elements") {
        const { copies, primaryId, bytes } = duplicateSelection(selection, op, newId, MAX_SCENE_ELEMENTS - drawingCount, MAX_CANVAS_BYTES.whiteboard - duplicatedBytes);
        duplicatedBytes += bytes;
        drawingCount += copies.length;
        for (const copy of copies) {
          if (usedIds.has(copy.id)) throw new WhiteboardEditError("Duplicate element ID.");
          usedIds.add(copy.id);
        }
        addElements(copies);
        registerRef(op.ref, primaryId);
        focused = copies;
        change = "add";
      } else if (op.op === "layer_elements") {
        const next = layerSelection(selection, op);
        if (next === elements) continue;
        elements = next;
        change = "reorder";
      } else if (op.op === "transform_elements") {
        transformSelection(selection, op);
      } else {
        alignSelection(selection, op);
        checkDrawingBounds(selection.items);
      }
      const visible = focused.filter((el) => !isBoundText(el));
      for (const item of visible) focusIds.add(item.id);
      changes.push({ op: change, block: 0, target: { type: "elements", count: visible.length } });
      continue;
    }

    if (op.op === "set_mindmap") {
      const found = typeof op.elementId === "string" && mindmapNodeOf(op.elementId);
      if (!found) throw notFound(i, op.op, "mind-map topic", op.elementId);
      if (op.collapsed == null && op.direction == null) throw new WhiteboardEditError("Supply collapsed or direction for this mind map.");
      const root = found.tree.root.id;
      const scene = elements as SceneElement[];
      let change: MindmapChange = { patches: new Map(), added: [], restored: [] };
      if (op.collapsed != null && op.collapsed !== !!found.node.data.collapsed) {
        if (typeof op.collapsed !== "boolean") throw new WhiteboardEditError("collapsed must be a boolean.");
        const locked = lockedInBranch(found.node);
        if (locked) throw new WhiteboardEditError(`Cannot hide or reveal locked element ${quoteId(locked.elementId)}.`);
        change = op.collapsed ? collapseMindmapNode(scene, found.node.id) : expandMindmapNode(scene, found.node.id);
        if (!change.patches.size) throw new WhiteboardEditError("Only a topic with unlocked descendants can be collapsed.");
        if (op.collapsed) {
          const hidden = new Set([...change.patches].filter(([, patch]) => patch.isDeleted).map(([id]) => id));
          if (scene.some((el) => !el.isDeleted && !hidden.has(el.id) && [bindingId(el.startBinding), bindingId(el.endBinding)].some((end) => end && hidden.has(end)))) {
            throw new WhiteboardEditError("A separate arrow is bound to a subtopic. Disconnect it before collapsing this branch.");
          }
        }
        if (exceedsWhiteboardLimit(scene, change)) throw new WhiteboardEditError("Expanding this branch would exceed the whiteboard element limit.");
      }
      if (op.direction != null) {
        const direction = choice(op.direction, "direction", ["right", "both"]);
        const patch = setMindmapDirection(scene, root, direction).patches.get(root);
        if (patch) {
          const collapsedRoot = change.patches.get(root);
          if (collapsedRoot) {
            const mark = mindmapDataOf(collapsedRoot.customData);
            collapsedRoot.customData = { ...(collapsedRoot.customData as object), [MINDMAP_DATA_KEY]: { ...mark, direction } };
          } else change.patches.set(root, patch);
        }
      }
      if (!change.patches.size) continue;
      rememberTree(root);
      composeMindmap(change, [root], `Operation #${i + 1} (set_mindmap)`);
      keepTreeInFrame(root);
      session.relayoutRoots.add(root);
      focusIds.add(found.node.id);
      changes.push({ op: "update", block: 0, target: { type: "elements", count: 1, name: nodeName(found.node) } });
      continue;
    }

    if (op.op === "update_formula") {
      const target = typeof op.elementId === "string" && findLive(op.elementId.trim());
      if (!target || target.type !== "image" || !formulaDataOf(target.customData)) {
        throw new WhiteboardEditError("update_formula needs the elementId of an existing formula.");
      }
      if (target.locked) throw lockedError(i, op.op);
      const next = imageFields(op, "formula", assets, files);
      session.noteBefore(target);
      Object.assign(target, next, { customData: { ...(target.customData as object), ...next.customData } });
      checkDrawingBounds([target]);
      focusIds.add(target.id);
      changes.push({ op: "update", block: 0, target: { type: "elements", count: 1 } });
      continue;
    }

    if (op.op === "update_element") {
      if (typeof op.elementId !== "string" || !op.elementId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): elementId is required.`);
      }
      const explicitPx = fontPixels(i, op);
      checkChoice(i, "update_element", "strokeStyle", op.strokeStyle, AI_STROKE_STYLES);
      const rawId = op.elementId.trim();
      const direct = findLive(rawId);
      const target = resolveContainer(rawId);
      if (!target) throw notFound(i, "update_element", "element", op.elementId);
      if (direct && direct.locked === true) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element ${quoteId(direct.id)} is locked.`);
      }
      if (target.locked === true) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element ${quoteId(target.id)} is locked.`);
      }
      const lockedBoundText = target.type === "frame" || target.type === "text"
        ? undefined
        : session.boundTexts(target.id).find((item) => item.locked === true);
      const nextLink = op.pageId != null ? verifiedPageLink(op, assets)
        : op.link == null ? undefined : op.link === "" ? null : drawingLink(op.link);
      const retargetCard = nextLink !== undefined && !!pageCardOf(target.customData);
      if (lockedBoundText && (retargetCard || op.text != null || op.fontSize != null || op.fontFamily != null || op.textColor != null || op.textAlign != null || op.verticalAlign != null || op.angle != null || op.opacity != null)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (update_element): element ${quoteId(target.id)} has locked bound text ${quoteId(lockedBoundText.id)}. Unlock it first.`);
      }

      const beforeSummary: string[] = [];
      const afterSummary: string[] = [];
      let changed = false;
      // 文字の分岐が合わせ直すときにラベルの大きさを先に変えるので、大きさが変わったかは操作の前の値で見る。
      const textElementOf = () => target.type === "text"
        ? target
        : elements.find((item) => item.isDeleted !== true && item.type === "text" && item.containerId === target.id);
      const textBefore = textElementOf();
      // 付箋は入りきらないと文字を自動で縮めるので、利用者が決めた大きさ（baseFontSize）で比べる。
      const ceilingOf = (el: WhiteboardElement) => (target.type === "stickynote" ? num(el.baseFontSize, num(el.fontSize)) : num(el.fontSize));
      const sizeBefore = textBefore ? ceilingOf(textBefore) : undefined;
      const isMindmapNode = mindmapDataOf(target.customData)?.role === "node";
      // 文字で大きくなる図形は、その場で（左上を動かさずに）大きくし、新しく重なった隣をよける。思考マップの節は木の配置に任せる。
      const self = target.type === "frame" || target.type === "arrow" || target.type === "line" || isMindmapNode ? null : elementUnit(elements, target);
      const selfParts = self ? self.ids.map((id) => findLive(id)).filter((el): el is WhiteboardElement => !!el && !(el.type === "text" && el.containerId)) : [];
      const selfBefore = selfParts.map((el) => elementBounds(el));
      // 図形の文字を合わせ直す。explicitPx は利用者が大きさを指定したとき（付箋はその大きさが入るまで縦に伸ばす）。
      const relabel = (label: WhiteboardElement, text: string, explicitPx: number | null) => {
        session.noteBefore(target);
        // 文字も前の箱を覚える（矢印の文字は矢印の箱を変えずに大きくなる。鍵の掛かった枠からはみ出すかを、枠を合わせるときに見る）。
        session.noteBefore(label);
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

      let replacement = op.text;
      if (retargetCard) {
        // A page card's bound label is private data from the original page.
        // Never turn that label into ordinary text just by changing its URL.
        const page = assets.pages?.find(item => item.id === op.pageId);
        const metadata = { ...(target.customData as Record<string, unknown>) };
        if (page) metadata.notefablePage = { id: page.id, kind: page.kind };
        else delete metadata.notefablePage;
        if (Object.keys(metadata).length) target.customData = metadata;
        else delete target.customData;
        delete target.originalText;
        delete target.text;
        replacement = page ? pageCardLabel(page, key => key) : nextLink ? new URL(nextLink).hostname || "↗" : "";
        changed = true;
      }
      if (replacement != null) {
        if (typeof replacement !== "string") throw new WhiteboardEditError(`Operation #${i + 1} (update_element): text must be a string or null.`);
        const nextText = sanitizeText(replacement, target.type === "frame" ? MAX_FRAME_NAME_LENGTH : MAX_AI_TEXT_LENGTH);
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
            fitFreeText(target, nextText || " ", explicitPx ?? num(target.fontSize, 20));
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
          if (bound) {
            if (prevText !== nextText) {
              if (!nextText && !isMindmapNode && target.type !== "stickynote") {
                bound.isDeleted = true;
                removeBoundRefs(target, new Set([bound.id]));
              } else relabel(bound, nextText, explicitPx);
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
            if (typeof target.opacity === "number") createdText.opacity = target.opacity;
            if (target.type !== "arrow" && typeof target.angle === "number") createdText.angle = target.angle;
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
          if (target.type !== "text" && target.type !== "arrow" && target.type !== "line" && target.type !== "freedraw") {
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
        if (target.strokeStyle !== op.strokeStyle) {
          target.strokeStyle = op.strokeStyle;
          afterSummary.push(`style: ${op.strokeStyle}`);
          changed = true;
        }
      }

      if (explicitPx !== null) {
        const px = explicitPx;
        const textTarget = textElementOf();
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

      const pathEdit = [op.points, op.pressures, op.closed, op.arrowType, op.fromId, op.toId, op.fromPoint, op.toPoint].some((v) => v != null);
      if (pathEdit) {
        redrawPath(target, session, op, resolveContainer, removeBoundRefs);
        changed = true;
      }
      let transform = op;
      if (op.elementType != null && (isEqualShape(op.elementType) || nativeShape(op.elementType) !== target.type)) {
        const supported = ["rectangle", "diamond", "ellipse"];
        const type = nativeShape(op.elementType);
        if (!supported.includes(target.type) || !supported.includes(type) || isMindmapNode) {
          throw new WhiteboardEditError("Only simple shapes can change shape type.");
        }
        const selection = selectElements(elements, [target], session);
        if (selection.items.some((el) => el.id !== target.id && !isBoundText(el))) {
          throw new WhiteboardEditError("Ungroup this shape before changing its type.");
        }
        session.noteBefore(target);
        target.type = type;
        target.roundness = null;
        const size = isEqualShape(op.elementType) ? equalShapeSize(op, num(target.width, 128)) : { width: op.width ?? num(target.width), height: op.height ?? num(target.height) };
        transform = { ...op, ...size };
        changed = true;
      }
      const style = target.type === "frame" ? {} : drawingStyle(target.type, op);
      if (op.variability != null || op.streamline != null) {
        if (target.type !== "freedraw") throw new WhiteboardEditError("Pressure and smoothing are for pen or highlighter strokes only.");
        const options = target.strokeOptions as { variability?: string; streamline?: number } | undefined;
        style.strokeOptions = {
          variability: choice(op.variability ?? options?.variability ?? "variable", "variability", ["constant", "variable"]),
          streamline: numberIn(op.streamline ?? options?.streamline ?? 0.5, "streamline", 0, 1),
        };
      }
      // Apply geometry once, with the whole selection and its lock checks.
      delete style.angle;
      // strokeStyle was already applied and summarized above.
      delete style.strokeStyle;
      if (target.type === "text") {
        delete style.backgroundColor;
        delete style.fillStyle;
        delete style.strokeWidth;
        delete style.roundness;
      } else if (target.type === "image") {
        delete style.backgroundColor;
        delete style.strokeColor;
        delete style.fillStyle;
        delete style.strokeWidth;
        delete style.roughness;
      }
      let restyled = false;
      for (const [key, value] of Object.entries(style)) {
        if (storedEqual(target[key], value)) continue;
        if (key === "opacity") {
          for (const label of session.boundTexts(target.id)) label.opacity = value;
        }
        target[key] = value;
        restyled = true;
      }
      if (op.fontFamily != null) {
        const label = textElementOf();
        const family = drawingFont(op.fontFamily);
        if (label && label.fontFamily !== family) {
          label.fontFamily = family;
          restyled = true;
        }
      }
      if (op.textColor != null) {
        const label = textElementOf();
        const ink = drawingColor(op.textColor, "stroke");
        if (label && label.strokeColor !== ink) {
          label.strokeColor = ink;
          restyled = true;
        }
      }
      if (nextLink !== undefined && target.link !== nextLink) {
        target.link = nextLink;
        restyled = true;
      }
      if (op.textAlign != null || op.verticalAlign != null) {
        const label = textElementOf();
        if (!label) throw new WhiteboardEditError("Text alignment requires text or a bound label.");
        const horizontal = op.textAlign == null ? label.textAlign : choice(op.textAlign, "textAlign", ["left", "center", "right"]);
        const vertical = op.verticalAlign == null ? label.verticalAlign : choice(op.verticalAlign, "verticalAlign", ["top", "middle", "bottom"]);
        if (horizontal !== label.textAlign || vertical !== label.verticalAlign) {
          label.textAlign = horizontal;
          label.verticalAlign = vertical;
          if (label !== target) relabel(label, String(label.originalText ?? label.text ?? ""), null);
          restyled = true;
        }
      }
      if (restyled) {
        changed = true;
        afterSummary.push("Style");
      }

      if (self && selfParts.length && [transform.x, transform.y, transform.dx, transform.dy, transform.width, transform.height].every((v) => v == null)) {
        const moves = selfParts.map((el, idx) => ({ before: selfBefore[idx], after: elementBounds(el) }));
        if (moves.some((move) => !containsBox(move.before, move.after))) {
          session.makeRoom(new Set([self.key]), moves, self.scope, { locked: "skip" });
        }
      }

      if (op.points) transform = { ...transform, x: null, y: null };
      if (target.type === "frame") transform = { ...transform, angle: null };
      if ([transform.x, transform.y, transform.dx, transform.dy, transform.width, transform.height, transform.angle, transform.flip].some((v) => v != null)) {
        transformSelection(selectElements(elements, [target], session), transform);
        changed = true;
      }
      if (op.locked != null) {
        if (typeof op.locked !== "boolean") throw new WhiteboardEditError("locked must be a boolean.");
        if (op.locked) {
          const members = target.type === "frame" ? [target] : selectElements(elements, [target], session).items;
          for (const item of members) item.locked = true;
          changed = true;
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
        const trimmed = rawId.trim();
        const direct = findLive(trimmed);
        const el = resolveContainer(trimmed);
        if (!el) throw notFound(i, "delete_elements", "element", rawId);
        if (direct && direct.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element ${quoteId(direct.id)} is locked.`);
        if (el.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element ${quoteId(el.id)} is locked.`);
        if (!seen.has(el.id)) {
          seen.add(el.id);
          targets.push(el);
        }
      }

      // カードに出す名前は最初の 6 つだけ（名前を引くたびに白板全体をなめるので、出さない分は引かない）。
      const deletedNames = targets.slice(0, 6).map((target) => shortLabel(getElementLabel(elements, target), target.type));
      const mindmapIds: string[] = [];
      const regularIds = new Set<string>();
      const deletedFrameIds = new Set<string>();

      for (const target of targets) {
        if (mindmapDataOf(target.customData)?.role === "node") {
          mindmapIds.push(target.id);
        } else {
          regularIds.add(target.id);
          if (target.type === "frame") deletedFrameIds.add(target.id);
        }
      }

      // 何かを消す前に、一緒に消える文字・思考マップの枝・枠の中身・結び付いた矢印に鍵の掛かった要素が無いか確かめる。
      for (const id of regularIds) {
        const lockedText = session.boundTexts(id).find((item) => item.locked === true);
        if (lockedText) {
          throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element ${quoteId(id)} cannot be deleted because its bound text ${quoteId(lockedText.id)} is locked. Unlock it first.`);
        }
      }
      if (deletedFrameIds.size) {
        for (const el of elements) {
          if (el.isDeleted === true || el.locked !== true) continue;
          if (typeof el.frameId === "string" && deletedFrameIds.has(el.frameId)) {
            throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): frame ${quoteId(el.frameId)} cannot be deleted because it contains locked element ${quoteId(el.id)}. Unlock it first.`);
          }
        }
      }

      const allRemoved = new Set<string>(regularIds);
      if (regularIds.size) {
        for (const el of elements) {
          if (el.isDeleted === true) continue;
          if (el.type === "text" && typeof el.containerId === "string" && regularIds.has(el.containerId)) {
            allRemoved.add(el.id);
          }
        }
        for (const el of elements) {
          if (el.isDeleted === true || allRemoved.has(el.id) || el.locked !== true) continue;
          const startId = bindingId(el.startBinding);
          const endId = bindingId(el.endBinding);
          if ((startId && allRemoved.has(startId)) || (endId && allRemoved.has(endId))) {
            throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): locked arrow ${quoteId(el.id)} is connected to an element being deleted. Unlock it first, or leave that element in place.`);
          }
        }
      }

      let mmChange: MindmapChange | null = null;
      const mmRelayoutRoots: string[] = [];
      if (mindmapIds.length) {
        const trees = readMindmapTrees(elements as unknown as SceneElement[]);
        const find = mindmapFinder(elements as unknown as SceneElement[], trees);
        for (const mid of mindmapIds) {
          const found = find(mid);
          if (!found) continue;
          const locked = lockedInBranch(found.node);
          if (locked) {
            const detail = locked.elementId === locked.topicId ? "" : ` (locked element ${quoteId(locked.elementId)})`;
            throw new WhiteboardEditError(
              locked.topicId === found.node.id
                ? `Operation #${i + 1} (delete_elements): topic ${quoteId(found.node.id)}${detail || " (or its text or connector)"} is locked. Unlock it first.`
                : `Operation #${i + 1} (delete_elements): topic ${quoteId(found.node.id)} cannot be deleted because its subtopic ${quoteId(locked.topicId)}${detail || " (or that subtopic's text or connector)"} is locked. Unlock it first.`,
            );
          }
          mmRelayoutRoots.push(found.tree.root.id);
        }
        mmChange = deleteMindmapNodes(elements as unknown as SceneElement[], mindmapIds);
        for (const [patchId, patchValues] of mmChange.patches) {
          const el = findLive(patchId);
          if (!el || el.locked !== true) continue;
          const changed = Object.entries(patchValues).filter(([key, val]) => !storedEqual(el[key], val));
          if (!changed.length) continue;
          if (changed.some(([key, val]) => key === "isDeleted" && val === true)) {
            throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): element ${quoteId(el.id)} is locked and cannot be deleted. Unlock it first.`);
          }
          if (changed.some(([key]) => key === "startBinding" || key === "endBinding")) {
            throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): locked arrow ${quoteId(el.id)} is connected to a topic being deleted. Unlock it first, or leave that topic in place.`);
          }
          const disallowed = changed.filter(([key, val]) => !(key === "boundElements" && isAllowedLockedBoundElementsChange(el, val)));
          if (disallowed.length) {
            const owner = isBoundText(el) ? findLive(el.containerId as string) ?? el : el;
            const data = mindmapDataOf(owner.customData);
            const topic = data?.role === "edge" ? data.child : owner.id;
            const detail = el.id === topic ? "" : ` (locked element ${quoteId(el.id)})`;
            throw new WhiteboardEditError(`Operation #${i + 1} (delete_elements): deleting the selected topics would modify locked topic ${quoteId(topic)}${detail}. Unlock it first, or leave those topics as they are.`);
          }
        }
      }

      // Cascade mindmap deletions using the mindmap engine so subtrees, edges, sibling orders, and locked branches stay consistent.
      if (mmChange) {
        for (const rootId of mmRelayoutRoots) session.relayoutRoots.add(rootId);
        elements = applyMindmapChangeToArray(elements, mmChange);
      }

      if (regularIds.size) {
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
        before: deletedNames.join(", ") + (targets.length > 6 ? ` (+${targets.length - 6})` : ""),
      });
      continue;
    }

    if (op.op === "set_frame") {
      const ids = Array.isArray(op.elementIds) ? op.elementIds.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
      if (!ids.length) throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): elementIds must be a non-empty array.`);
      let targetFrame: WhiteboardElement | null = null;
      if (typeof op.frameId === "string" && op.frameId.trim()) {
        const frame = findLive(op.frameId.trim());
        if (!frame) throw notFound(i, "set_frame", "frame", op.frameId);
        if (frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): ${quoteId(op.frameId.trim())} is not a frame.`);
        targetFrame = frame;
      }

      const targets: WhiteboardElement[] = [];
      const seen = new Set<string>();
      for (const rawId of ids) {
        const trimmed = rawId.trim();
        const direct = findLive(trimmed);
        const el = resolveContainer(trimmed);
        if (!el) throw notFound(i, "set_frame", "element", rawId);
        if (direct && direct.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): element ${quoteId(direct.id)} is locked. Unlock it first.`);
        if (el.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): element ${quoteId(el.id)} is locked. Unlock it first.`);
        if (el.type === "frame") throw new WhiteboardEditError(`Operation #${i + 1} (set_frame): cannot place frame ${quoteId(trimmed)} inside another frame.`);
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
      const lockedUnits = units.filter((unit) => unit.locked);
      if (lockedUnits.length) throw lockedError(i, "set_frame", lockedUnits);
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
        const slots = session.frameSlots(targetFrame.id, pendingIds);
        for (const unit of outside) {
          const size = currentBox(unit);
          const slot = slots.next(size);
          moveUnitTo(unit, slot.x, slot.y);
          slots.placed(unit.ids);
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
        if (!el) throw notFound(i, "arrange", "element", rawId);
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
        if (!frame) throw notFound(i, "arrange", "frame", op.frameId);
        if (frame.type !== "frame") throw new WhiteboardEditError(`Operation #${i + 1} (arrange): ${quoteId(op.frameId.trim())} is not a frame.`);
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
        if (!units.length) throw new WhiteboardEditError(`Operation #${i + 1} (arrange): frame ${quoteId(frame.id)} has no elements to arrange.`);
        const lockedUnits = units.filter((unit) => unit.locked);
        if (lockedUnits.length) throw lockedError(i, "arrange", lockedUnits);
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
            throw new WhiteboardEditError(`Operation #${i + 1} (arrange): element ${quoteId(el.id)} is inside frame ${quoteId(own.id)}. Arrange whole frames together with loose elements, or arrange the elements of one frame on their own.`);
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
        const lockedUnits = units.filter((unit) => unit.locked);
        if (lockedUnits.length) throw lockedError(i, "arrange", lockedUnits);
        placeBlock(units, layout, null, "start", index);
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
      const lockedUnits = units.filter((unit) => unit.locked);
      if (lockedUnits.length) throw lockedError(i, "arrange", lockedUnits);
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
        const slot = placeRegroupBlock(i, frameSize, units, index);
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
      let dirty = false;
      for (const [scope, list] of byScope) {
        if (scope) {
          const frame = findLive(scope)!;
          const listed = new Set(list);
          if (index.inScope(scope).every((unit) => listed.has(unit))) {
            const fBox = elementBounds(frame);
            placeUnits(list, layout, fBox.x + FRAME_PADDING, fBox.y + FRAME_TOP_PADDING);
            session.growFrame(scope, { shrink: true });
          } else {
            placeBlock(list, layout, scope);
            session.growFrame(scope);
          }
        } else {
          placeBlock(list, layout, null, "center", dirty ? undefined : index);
        }
        dirty = true;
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
        const trimmed = rawId.trim();
        const direct = findLive(trimmed);
        const el = resolveContainer(trimmed);
        if (!el) throw notFound(i, "group_elements", "element", rawId);
        if (direct && direct.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element ${quoteId(direct.id)} is locked. Unlock it first.`);
        if (el.locked === true) throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element ${quoteId(el.id)} is locked. Unlock it first.`);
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
          const names = homes.map((id) => (id ? `frame ${quoteId(id)}` : "outside any frame"));
          throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): the elements are in different places (${names.join(", ")}). Move them into the same frame first with set_frame, or take them out of their frames, then group them.`);
        }
      }

      if (op.ungroup) {
        for (const el of targets) {
          const lockedText = session.boundTexts(el.id).find((bound) => bound.locked === true);
          if (lockedText) {
            throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element ${quoteId(el.id)} has locked bound text ${quoteId(lockedText.id)}. Unlock it first.`);
          }
        }
        let changed = false;
        for (const el of targets) {
          if (Array.isArray(el.groupIds) && el.groupIds.length) {
            el.groupIds = [];
            changed = true;
          }
          for (const bound of session.boundTexts(el.id)) {
            if (Array.isArray(bound.groupIds) && bound.groupIds.length) {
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
        // いちばん外側のグループごとの仲間（白板を 1 回だけなめる）。
        const matesByOuter = new Map<string, WhiteboardElement[]>();
        for (const item of elements) {
          if (item.isDeleted === true || (item.type === "text" && item.containerId)) continue;
          const outer = outerGroupOf(item);
          if (!outer) continue;
          const list = matesByOuter.get(outer);
          if (list) list.push(item);
          else matesByOuter.set(outer, [item]);
        }
        for (const el of targets) {
          const outer = outerGroupOf(el);
          const mates = outer ? matesByOuter.get(outer) ?? [] : [el];
          for (const mate of mates) {
            if (memberIds.has(mate.id)) continue;
            memberIds.add(mate.id);
            members.push(mate);
          }
        }
        for (const el of members) {
          if (el.locked === true) {
            throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element ${quoteId(el.id)} is locked (or grouped with a locked element). Unlock it first.`);
          }
          const lockedText = session.boundTexts(el.id).find((bound) => bound.locked === true);
          if (lockedText) {
            throw new WhiteboardEditError(`Operation #${i + 1} (group_elements): element ${quoteId(el.id)} has locked bound text ${quoteId(lockedText.id)}. Unlock it first.`);
          }
        }
        for (const el of members) {
          const prev = Array.isArray(el.groupIds) ? (el.groupIds as string[]) : [];
          el.groupIds = [...prev, groupId];
          for (const bound of session.boundTexts(el.id)) {
            const bPrev = Array.isArray(bound.groupIds) ? (bound.groupIds as string[]) : [];
            bound.groupIds = [...bPrev, groupId];
          }
        }
        for (const el of targets) focusIds.add(el.id);
        changes.push({ op: "update", block: 0, target: { type: "elements", count: targets.length }, after: `Group ${targets.length} elements` });
      }
      continue;
    }

    if (op.op === "add_mindmap_child" || op.op === "add_mindmap_sibling") {
      const name = op.op;
      if (typeof op.elementId !== "string" || !op.elementId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): elementId is required: the ID of a mind-map topic shown in read_note's mind-map outline.`);
      }
      const found = mindmapNodeOf(op.elementId);
      if (!found) {
        if (!findLive(refMap.get(op.elementId.trim()) ?? op.elementId.trim())) throw notFound(i, name, "mind-map topic", op.elementId);
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): element ${quoteId(op.elementId.trim())} is not a mind-map topic. Use a topic ID from read_note's mind-map outline, or add a separate shape with add_element.`);
      }
      const text = typeof op.text === "string" ? sanitizeText(op.text, MAX_MINDMAP_TEXT) : "";
      if (!text) throw new WhiteboardEditError(`Operation #${i + 1} (${name}): text is required (the new topic's text).`);
      // 根の兄弟は根の子（エディターの Enter と同じ）。
      const parent = name === "add_mindmap_child" || !found.node.parent ? found.node : found.node.parent;
      const depth = parent.depth + 1;
      if (depth > MAX_MINDMAP_DEPTH) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): a mind map can be at most ${MAX_MINDMAP_DEPTH} levels deep below its central topic. Add the topic higher up instead.`);
      }
      if (treeSize(found.tree) + 1 > MAX_MINDMAP_NODES) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): a mind map can hold at most ${MAX_MINDMAP_NODES} topics. Start a separate mind map or remove topics first.`);
      }
      const id = newId();
      const scene = elements as unknown as SceneElement[];
      const change = name === "add_mindmap_child" ? addMindmapChild(scene, found.node.id, text, () => id) : addMindmapSibling(scene, found.node.id, text, () => id);
      // 新しい節は、文字の編集を終えたときと同じ見積もりの大きさで作る（エディターの fitMindmapNodeToText と同じ幅と余白）。
      const skeleton = change.added.find((item) => item.id === id);
      if (!skeleton) throw new WhiteboardEditError(`Operation #${i + 1} (${name}): the topic could not be added.`);
      const box = mindmapNodeBox(text, depth);
      skeleton.width = box.width;
      skeleton.height = box.height;
      if (exceedsWhiteboardLimit(scene, change)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): adding under this collapsed topic would expand it past the ${MAX_WHITEBOARD_ELEMENTS.toLocaleString("en-US")}-element whiteboard limit.`);
      }
      const root = found.tree.root.id;
      rememberTree(root);
      composeMindmap(change, [root], `Operation #${i + 1} (${name})`);
      keepTreeInFrame(root);
      session.relayoutRoots.add(root);
      registerRef(op.ref, id);
      focusIds.add(id);
      // 「親 -> 新しい節」（カードは線の両端と同じ形で出す。どちらも利用者の文字なので訳さない）。
      const pair = `${nodeName(parent)} -> ${shortLabel(text, "topic")}`;
      changes.push({ op: "add", block: 0, target: { type: "elements", count: 1, name: pair }, after: pair });
      continue;
    }

    if (op.op === "move_mindmap_node") {
      const name = op.op;
      if (typeof op.elementId !== "string" || !op.elementId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): elementId is required: the ID of the mind-map topic to move.`);
      }
      if (typeof op.parentId !== "string" || !op.parentId.trim()) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): parentId is required: the ID of the mind-map topic that becomes the new parent.`);
      }
      const found = mindmapNodeOf(op.elementId);
      if (!found) {
        if (!findLive(refMap.get(op.elementId.trim()) ?? op.elementId.trim())) throw notFound(i, name, "mind-map topic", op.elementId);
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): element ${quoteId(op.elementId.trim())} is not a mind-map topic. Use a topic ID from read_note's mind-map outline.`);
      }
      const target = mindmapNodeOf(op.parentId);
      if (!target) {
        if (!findLive(refMap.get(op.parentId.trim()) ?? op.parentId.trim())) throw notFound(i, name, "parent topic", op.parentId);
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): parentId ${quoteId(op.parentId.trim())} is not a mind-map topic. Use a topic ID from read_note's mind-map outline.`);
      }
      // 枝ごと動くので、枝の中の節（とその文字・線）に 1 つでも鍵が掛かっていれば動かさない（鍵の掛かった要素は動かさない）。
      const locked = lockedInBranch(found.node);
      if (locked) {
        const detail = locked.elementId === locked.topicId ? "" : ` (locked element ${quoteId(locked.elementId)})`;
        if (locked.topicId === found.node.id) {
          throw new WhiteboardEditError(`Operation #${i + 1} (${name}): topic ${quoteId(found.node.id)}${detail || " (or its text or connector)"} is locked. Unlock it first.`);
        }
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): topic ${quoteId(found.node.id)} cannot be moved because its subtopic ${quoteId(locked.topicId)}${detail || " (or that subtopic's text or connector)"} is locked, and a topic moves together with all of its subtopics. Unlock it first, or move other topics instead.`);
      }
      const inside = (() => {
        const stack = [found.node];
        while (stack.length) {
          const current = stack.pop()!;
          if (current.id === target.node.id) return true;
          stack.push(...current.children);
        }
        return false;
      })();
      if (inside) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): topic ${quoteId(found.node.id)} cannot be moved under itself or one of its own subtopics.`);
      }
      // すでにその親の下なら何もしない。
      if (found.node.parent?.id === target.node.id) continue;
      const shape = subtreeShape(found.node);
      if (target.node.depth + 1 + shape.height > MAX_MINDMAP_DEPTH) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): moving topic ${quoteId(found.node.id)} there would make the mind map deeper than ${MAX_MINDMAP_DEPTH} levels below its central topic.`);
      }
      if (found.tree.root.id !== target.tree.root.id && treeSize(target.tree) + shape.count > MAX_MINDMAP_NODES) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): the mind map would hold more than ${MAX_MINDMAP_NODES} topics.`);
      }
      const scene = elements as unknown as SceneElement[];
      const change = reparentMindmapNode(scene, found.node.id, target.node.id);
      if (!change) throw new WhiteboardEditError(`Operation #${i + 1} (${name}): topic ${quoteId(found.node.id)} cannot be moved there.`);
      if (exceedsWhiteboardLimit(scene, change)) {
        throw new WhiteboardEditError(`Operation #${i + 1} (${name}): moving under this collapsed topic would expand it past the ${MAX_WHITEBOARD_ELEMENTS.toLocaleString("en-US")}-element whiteboard limit.`);
      }
      const roots = [...new Set([found.tree.root.id, target.tree.root.id])];
      for (const root of roots) rememberTree(root);
      const movedName = nodeName(found.node);
      const parentName = nodeName(target.node);
      composeMindmap(change, roots, `Operation #${i + 1} (${name})`);
      for (const root of roots) {
        keepTreeInFrame(root);
        session.relayoutRoots.add(root);
      }
      focusIds.add(found.node.id);
      changes.push({ op: "move", block: 0, target: { type: "elements", count: 1, name: movedName }, after: `${parentName} -> ${movedName}` });
      continue;
    }

    throw new WhiteboardEditError(`Operation #${i + 1}: unsupported op ${quoteValue((op as { op?: unknown }).op)}. Use one of: ${AI_EDIT_OPS.join(", ")}.`);
  }
  // ここから先（配置のやり直し・保存の確認）の失敗は、どの操作のせいとも言えない。
  at.opIndex = -1;

  // 節の大きさを変えた・動かした・消した・足した思考マップの木を置き直す（根は動かさない）。
  if (session.relayoutRoots.size) {
    const roots = [...session.relayoutRoots];
    for (const root of roots) rememberTree(root);
    composeMindmap({ patches: new Map(), added: [], restored: [] }, roots);
    for (const root of roots) keepTreeInFrame(root);
    // 広がった木が新しく重なる隣の要素を押し出す（木そのものは根を動かさない）。新しい節と、ほかの木から移ってきた節は、
    // 木の元の箱から広がったものとして数える（自分の元の場所から動いたものとしては数えない）。木ごと（枠ごと）形を変えずに
    // 動かした分は、元の箱もずらしてから比べる（一緒に動いた隣の要素を、置き直しで広がっていないのに押し出さない）。
    for (const root of roots) {
      const rootEl = findLive(root);
      const initial = treeBefore.get(root);
      const rootMoved = rootEl ? session.translatedBox(rootEl) : null;
      const rootInitial = rootEl ? session.originalBox(rootEl) : null;
      const before = initial && rootMoved && rootInitial
        ? { ...initial, x: initial.x + rootMoved.x - rootInitial.x, y: initial.y + rootMoved.y - rootInitial.y }
        : initial;
      const now = treeElements(root);
      const after = unionBoxes(now.map(elementBounds));
      if (!before || !after || containsBox(before, after)) continue;
      const scope = rootEl && typeof rootEl.frameId === "string" && findLive(rootEl.frameId)?.type === "frame" ? rootEl.frameId : null;
      const moves = now.map((el) => {
        const original = session.translatedBox(el);
        return { before: session.fresh.has(el.id) || !containsBox(before, original) ? before : original, after: elementBounds(el) };
      });
      session.makeRoom(new Set([`${scope ?? ""}|m:${root}`]), moves, scope, { locked: "skip" });
    }
  }

  // 枠の所属・枠の大きさ・矢印を最後にそろえる（ai-layout.ts の LayoutSession.finish）。
  session.finish();

  // 呼び出し開始時に鍵が掛かっていたすべての要素を最終シーンと照合・整合する（全経路の最終防衛網）。
  reconcileAndGuardLockedElements(elements, initialLocked, initialLockedRefElements);

  if (drawingCount) checkDrawingBounds(elements.filter((el) => !el.isDeleted && session.fresh.has(el.id)));
  const data = finalizeWhiteboard(elements, files, appState);
  const unchanged = JSON.stringify(data) === beforeJson;
  // 同じ呼び出しの中で消したものは、作ったものとして返さない。
  const liveIds = new Set(data.elements.map((el) => el.id));
  const created = Object.fromEntries([...refMap].filter(([, id]) => liveIds.has(id)));
  return { data, changes: unchanged ? [] : changes, focusIds: [...focusIds], unchanged, created, notes };
}
