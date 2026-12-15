import { readdirSync } from "node:fs";
import path from "node:path";
import { createCanvas, GlobalFonts, Image, loadImage, Path2D, type SKRSContext2D } from "@napi-rs/canvas";
import { getElementsOverlappingFrame, isFrameClippable, renderElement, type RenderEnvironment } from "@excalidraw/element";
import rough from "roughjs";
import sharp from "sharp";
import { isImageExtension, MAX_NOTE_FILE_BYTES, parseNoteFileUrl, sniffImage } from "@/lib/note-file-keys";
import { readStoredImage } from "@/lib/storage";
import { boxesOverlap, layoutBounds, unionBoxes, type Box } from "@/lib/whiteboard/ai-layout";
import { storedToScene, type WhiteboardElement, type WhiteboardFiles } from "@/lib/whiteboard/scene";
import type { AdapterPage } from "./adapter";
import type { ToolImage } from "@/lib/chat-tools";

type BoardView = { scope: "preview"; elementIds: string[] } | { scope: "snapshot"; frameId: string };
type Render = Parameters<typeof renderElement>;

// The editor ships these fonts as Unicode subsets. Skia uses only the first
// face when all the subsets have the same family name. Give each a local
// alias and use the complete fallback list only for the scripts that need it.
const fonts = new Map<string, string>();
function fontList(family: string) {
  if (fonts.has(family)) return fonts.get(family)!;
  const folder = path.join(process.cwd(), "node_modules/@excalidraw/excalidraw/dist/prod/fonts", family);
  const names: string[] = [];
  try {
    for (const file of readdirSync(folder).filter(name => name.endsWith(".woff2")).sort()) {
      const alias = `NF${family}${names.length}`;
      if (GlobalFonts.registerFromPath(path.join(folder, file), alias)) names.push(alias);
    }
  } catch {
    // A host may only have system fonts installed.
  }
  const list = names.join(",");
  fonts.set(family, list);
  return list;
}

function configureBoardFonts(context: SKRSContext2D) {
  const paint = context.fillText.bind(context);
  context.fillText = (text, x, y, maxWidth) => {
    const original = context.font;
    const split = original.indexOf("px ");
    const family = original.match(/Nunito|Excalifont|Cascadia|Virgil|ComicShanns|Lilita|Liberation|Assistant/)?.[0] ?? "Nunito";
    if (split >= 0) {
      const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text);
      const fallback = [fontList(family), "Noto Sans CJK JP", cjk ? fontList("Xiaolai") : "", "DejaVu Sans", "sans-serif"];
      context.font = original.slice(0, split + 3) + fallback.filter(Boolean).join(",");
    }
    paint(text, x, y, maxWidth);
    context.font = original;
  };
}

// Excalidraw accepts an explicit non-browser render environment. Do not
// install a global document, window, Image or Path2D for concurrent requests.
const environment: RenderEnvironment = {
  createCanvas: () => createCanvas(1, 1) as unknown as HTMLCanvasElement,
  createImage: () => new Image() as unknown as HTMLImageElement,
  createPath: value => new Path2D(value) as unknown as globalThis.Path2D,
};

const bounded = (v: unknown, limit: number) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= limit;
const supported = (el: WhiteboardElement) => [el.x, el.y, el.width, el.height].every(value => bounded(value, 1e6))
  && (el.angle == null || bounded(el.angle, 1000))
  && (el.strokeWidth == null || (bounded(el.strokeWidth, 512) && Number(el.strokeWidth) >= 0.1))
  && (el.roughness == null || bounded(el.roughness, 5))
  && (el.fontSize == null || bounded(el.fontSize, 1024))
  && (el.points == null || (Array.isArray(el.points) && el.points.length <= 20_000 &&
    el.points.every(point => Array.isArray(point) && bounded(point[0], 1e6) && bounded(point[1], 1e6))));

async function prepareImage(el: WhiteboardElement, files: WhiteboardFiles, userId: string, signal?: AbortSignal) {
  const file = typeof el.fileId === "string" && Object.hasOwn(files, el.fileId) && files[el.fileId];
  const ref = file && parseNoteFileUrl(file.dataURL);
  if (!ref || ref === "empty" || ref.ownerId !== userId || !isImageExtension(ref.extension)) return null;
  const bytes = await readStoredImage(ref.path, MAX_NOTE_FILE_BYTES, signal);
  if (signal?.aborted || !sniffImage(bytes)) return null;
  // Decode and crop locally before the native canvas sees any bytes. Never
  // give loadImage a string (it can load arbitrary filesystem/HTTP sources).
  const image = sharp(bytes, { limitInputPixels: 80_000_000 }).autoOrient();
  if (el.crop != null) {
    const { x, y, width, height } = el.crop as Box;
    if (![x, y, width, height].every(Number.isFinite)) return null;
    const left = Math.ceil(x), top = Math.ceil(y);
    image.extract({ left, top, width: Math.floor(x + width) - left, height: Math.floor(y + height) - top });
  }
  const png = await image.resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true }).png().toBuffer();
  if (signal?.aborted) return null;
  return { image: await loadImage(png), mimeType: "image/png" };
}

function area(elements: WhiteboardElement[], target: BoardView) {
  if (target.scope === "snapshot" && target.frameId) {
    const frame = elements.find(el => el.type === "frame" && el.id === target.frameId);
    return frame ? layoutBounds(frame) : null;
  }
  const ids = new Set(target.scope === "preview" ? target.elementIds : []);
  const focused = ids.size ? elements.filter(el => ids.has(el.id)) : elements;
  if (ids.size && focused.length !== ids.size) return null;
  const box = unionBoxes(focused.map(layoutBounds));
  if (!box) return null;
  const pad = ids.size ? Math.max(36, Math.max(box.width, box.height) * 0.16) : 32;
  return { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad };
}

export async function renderBoard(page: Pick<AdapterPage, "data">, target: BoardView, userId: string, signal?: AbortSignal) {
  const { elements, files, appState } = storedToScene(page.data);
  if (!elements.length || signal?.aborted) return null;
  const frames = new Map(elements.filter(el => el.type === "frame").map(el => [el.id, el]));
  const board = elements.filter(el => el.opacity !== 0 &&
    (typeof el.frameId !== "string" || (frames.has(el.frameId) && frames.get(el.frameId)?.opacity !== 0)));
  const box = area(board, target);
  if (!box || box.width <= 0 || box.height <= 0 || !Object.values(box).every(Number.isFinite)) return null;
  const map = new Map(board.map(el => [el.id, el]));
  const frame = target.scope === "snapshot" && target.frameId ? map.get(target.frameId) : undefined;
  let visible: WhiteboardElement[];
  if (frame) {
    // Match the editor export: a frame can contain unassigned shapes and
    // crossing arrows, including their bound text, not just its children.
    if (!board.every(supported)) return null;
    try {
      type Overlap = Parameters<typeof getElementsOverlappingFrame>;
      visible = (getElementsOverlappingFrame(board as unknown as Overlap[0], frame as unknown as Overlap[1],
        map as unknown as Overlap[2]) as unknown as WhiteboardElement[]).filter(el => el.id !== frame.id);
    } catch {
      return null;
    }
  } else visible = board.filter(el => boxesOverlap(layoutBounds(el), box, 5));
  if (!visible.length || visible.length > 3000 || !visible.every(supported)) return null;
  // Bound expensive rough hachure fills, long text and strokes independently
  // of output resolution. A tiny preview may still represent a huge scene.
  let cost = 0;
  for (const el of visible) {
    if (typeof el.text === "string") cost += el.text.length;
    if (Array.isArray(el.points)) cost += el.points.length;
    if (el.backgroundColor !== "transparent" && el.fillStyle !== "solid") cost += Math.abs(Number(el.width)) + Math.abs(Number(el.height));
    if (cost > 180_000) return null;
  }
  const snapshot = target.scope === "snapshot";
  const scale = Math.min(2, (snapshot ? 2400 : 1440) / Math.max(box.width, box.height), Math.sqrt((snapshot ? 4_800_000 : 1_500_000) / (box.width * box.height)));
  const width = Math.max(1, Math.ceil(box.width * scale)), height = Math.max(1, Math.ceil(box.height * scale));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  configureBoardFonts(ctx);
  const rc = rough.canvas(canvas as unknown as HTMLCanvasElement);
  const background = appState.viewBackgroundColor ?? "#ffffff";
  const imageCache = new Map();
  const config = {
    theme: "light", canvasBackgroundColor: background, scale, renderGrid: false, renderLinks: false,
    renderEnvironment: environment, isExporting: true, imageCache, embedsValidationStatus: new Map(),
    elementsPendingErasure: new Set(), pendingFlowchartNodes: null,
  } as Render[5];
  const state = {
    theme: "light", zoom: { value: 1 }, scrollX: 0, scrollY: 0,
    frameRendering: { enabled: true, outline: !frame, clip: true },
  } as Render[6];

  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.scale(scale, scale);
  ctx.translate(-box.x, -box.y);
  let images = 0;
  try {
    for (const el of visible) {
      if (signal?.aborted) return null;
      const parent = typeof el.frameId === "string" ? map.get(el.frameId) : null;
      if (parent && (parent.type !== "frame" || !supported(parent))) return null;
      if (el.type === "image") {
        if (++images > 16) return null;
        const image = await prepareImage(el, files, userId, signal);
        if (!image) return null;
        imageCache.set(el.fileId, image);
      }
      ctx.save();
      if (parent && isFrameClippable(el as Render[0], map as unknown as Render[2])) {
        const clip = layoutBounds(parent);
        ctx.beginPath();
        ctx.rect(clip.x, clip.y, clip.width, clip.height);
        ctx.clip();
      }
      // Crop has already been applied to the owned file above.
      const drawable = el.type === "image" ? { ...el, crop: null, scale: el.scale ?? [1, 1] } : el;
      renderElement(drawable as Render[0], map as unknown as Render[1], map as unknown as Render[2],
        rc, ctx as unknown as CanvasRenderingContext2D, config, state);
      ctx.restore();
      imageCache.clear();
    }
    if (signal?.aborted) return null;
    const buffer = await canvas.encode("png");
    return { buffer, width, height };
  } catch {
    return null;
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

export async function previewBoard(page: AdapterPage, elementIds: string[], userId: string, signal?: AbortSignal): Promise<ToolImage | null> {
  const result = await renderBoard(page, { scope: "preview", elementIds }, userId, signal);
  if (!result || signal?.aborted) return null;
  if (result.buffer.byteLength <= 1024 * 1024) return { mimeType: "image/png", base64: result.buffer.toString("base64") };
  const compact = await sharp(result.buffer).webp({ quality: 84 }).toBuffer();
  return { mimeType: "image/webp", base64: compact.toString("base64") };
}
