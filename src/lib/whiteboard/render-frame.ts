"use client";

import { exportScene, isInvisiblySmallElement, restoreElements } from "@excalidraw/excalidraw";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import { MAX_STORED_FILE_BYTES } from "@/lib/usage-plans";
import { toRenderableScene, type WhiteboardFileUrlMode } from "@/lib/whiteboard/frames";
import { getWhiteboardPreviewGeneration, subscribeWhiteboardPreviewWipe } from "@/lib/whiteboard/preview-cache";

// ホワイトボード全体、または指定した 1 つの枠（frame）を、エディターを開かずに保存済みデータから描画する共通モジュール。
// ノート埋め込みプレビュー・公開ノート内の白板プレビュー・編集履歴サムネイル・スライド用静止画スナップショットが共用する。
if (typeof window !== "undefined") {
  (window as unknown as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = "/whiteboard/";
}

export type WhiteboardSvgResult =
  | { status: "ready"; svg: SVGSVGElement }
  | { status: "empty" }
  | { status: "missing-frame" };

export type WhiteboardSvgOptions = {
  frameId?: string | null;
  theme?: "light" | "dark";
  fileUrlMode?: WhiteboardFileUrlMode;
  padding?: number;
  canvasBackgroundColor?: string | false;
  ariaLabel?: string;
  // 同じ中身だと分かっている保存データの名前（例：`${pageId}:${version}`）。渡すと、読み直しで別のオブジェクトになっても
  // 描画済みの絵を使い回す。渡さなければ data オブジェクトの参照で見分ける。
  cacheKey?: string;
};

export type WhiteboardSnapshotResult =
  | { ok: true; blob: Blob; width: number; height: number; frameName: string | null }
  | { ok: false; reason: "empty" | "missing-frame" | "error" };

const MAX_SNAPSHOT_SIDE = 2400;
const MAX_SNAPSHOT_PIXELS = 4_800_000;

function snapshotScale(preferred: number) {
  return (width: number, height: number) =>
    Math.min(
      preferred,
      Math.sqrt(MAX_SNAPSHOT_PIXELS / Math.max(1, width * height)),
      MAX_SNAPSHOT_SIDE / Math.max(1, width, height),
    );
}

type RestoredElement = ReturnType<typeof restoreElements>[number];

type PreparedWhiteboardScene = {
  elements: RestoredElement[];
  visible: RestoredElement[];
  files: BinaryFiles;
  viewBackgroundColor: string;
};

// 同じ保存データ（data オブジェクト）から全体や複数枠を描画する際（ピッカー・ノート内複数埋め込みなど）、
// restoreElements の結果を共有して毎回ボード全体を復元し直さないようにする。
const preparedSceneCache = new WeakMap<object, Partial<Record<WhiteboardFileUrlMode, PreparedWhiteboardScene>>>();

function prepareElements(data: unknown, fileUrlMode: WhiteboardFileUrlMode): PreparedWhiteboardScene {
  if (typeof data === "object" && data !== null) {
    const bucket = preparedSceneCache.get(data);
    const cached = bucket?.[fileUrlMode];
    if (cached) return cached;
  }
  const scene = toRenderableScene(data, { fileUrlMode });
  const restored = restoreElements(scene.elements as never, null, { repairBindings: true })
    .filter((element) => !element.isDeleted);
  const prepared: PreparedWhiteboardScene = {
    elements: restored,
    visible: restored.filter((element) => !isInvisiblySmallElement(element)),
    files: scene.files as unknown as BinaryFiles,
    viewBackgroundColor: scene.appState.viewBackgroundColor ?? "#ffffff",
  };
  if (typeof data === "object" && data !== null) {
    const bucket = preparedSceneCache.get(data) ?? {};
    bucket[fileUrlMode] = prepared;
    preparedSceneCache.set(data, bucket);
  }
  return prepared;
}

let nextSvgIdPrefix = 0;

// 同じ画面に複数の SVG プレビュー（全体＋枠、複数枠など）を並べる時、Excalidraw が frame ID 等を
// そのまま clipPath id に使うと Chromium で別 SVG の clipPath を参照して誤って切り抜かれる。
// プレビューごとに SVG 内の id と url(#...) / href="#..." 参照へ一意の接頭辞を付けて隔離する。
export function isolateSvgIds(svg: SVGSVGElement, prefix: string): void {
  const idMap = new Map<string, string>();
  const tagged = svg.querySelectorAll("[id]");
  for (const el of tagged) {
    const oldId = el.getAttribute("id");
    if (!oldId) continue;
    const nextId = `${prefix}-${oldId}`;
    idMap.set(oldId, nextId);
    el.setAttribute("id", nextId);
  }
  if (!idMap.size) return;

  const rewriteUrls = (value: string) =>
    value.replace(/url\(\s*(['"]?)#([^)'"]+)\1\s*\)/g, (match, quote: string, id: string) => {
      const mapped = idMap.get(id);
      return mapped ? `url(${quote}#${mapped}${quote})` : match;
    });

  const nodes: Element[] = [svg, ...Array.from(svg.querySelectorAll("*"))];
  for (const node of nodes) {
    for (const attr of Array.from(node.attributes)) {
      if (attr.name === "id") continue;
      if ((attr.name === "href" || attr.name === "xlink:href") && attr.value.startsWith("#")) {
        const mapped = idMap.get(attr.value.slice(1));
        if (mapped) node.setAttribute(attr.name, `#${mapped}`);
      } else if (attr.value.includes("url(")) {
        const updated = rewriteUrls(attr.value);
        if (updated !== attr.value) node.setAttribute(attr.name, updated);
      }
    }
    if (node.tagName.toLowerCase() === "style" && node.textContent && node.textContent.includes("url(")) {
      const updated = rewriteUrls(node.textContent);
      if (updated !== node.textContent) node.textContent = updated;
    }
  }
}

function findRestoredFrame(elements: readonly RestoredElement[], frameId: string): RestoredElement | null {
  const found = elements.find((element) => element.type === "frame" && element.id === frameId);
  if (!found || found.type !== "frame" || Math.abs(found.width) <= 0 || Math.abs(found.height) <= 0) return null;
  return found;
}

// ---- 描画済み SVG のキャッシュ（メモリだけ。ディスクには書かない） ----
// ピッカーを開き直す・白板を行き来する・枠をスクロールする・ノートを描き直すたびに exportScene をやり直さないよう、
// 描いた絵（加工前の原本）を件数とおおよその文字数の上限つきで残す。識別子が変わったら preview-cache.ts と一緒に消える
// （キーにも世代を入れてあるので、消える前の絵に当たることはない）。
// 同じ絵が画面に同時に並ぶことがある（ノートの埋め込み＋ピッカーなど）ので、原本は画面に出さず、渡すたびに複製して
// isolateSvgIds をやり直す（id / clipPath / url(#…) が 2 つの絵で重ならない）。
export const MAX_WHITEBOARD_SVG_ENTRIES = 64;
export const MAX_WHITEBOARD_SVG_CHARS = 16 * 1024 * 1024;
export const MAX_WHITEBOARD_SVG_ENTRY_CHARS = 4 * 1024 * 1024;

type CachedWhiteboardSvg =
  | { status: "ready"; svg: SVGSVGElement; chars: number }
  | { status: "empty" | "missing-frame"; chars: 0 };

const svgCache = new Map<string, CachedWhiteboardSvg>();
let svgCacheChars = 0;
const svgInflight = new Map<string, Promise<CachedWhiteboardSvg>>();
const sceneObjectIds = new WeakMap<object, number>();
let nextSceneObjectId = 0;

export function clearWhiteboardSvgCache() {
  svgCache.clear();
  svgCacheChars = 0;
  svgInflight.clear();
}

subscribeWhiteboardPreviewWipe(clearWhiteboardSvgCache);

function svgCacheKey(data: unknown, options: WhiteboardSvgOptions, generation: number): string | null {
  let scene: string;
  if (options.cacheKey) {
    scene = `k:${options.cacheKey}`;
  } else if (typeof data === "object" && data !== null) {
    let id = sceneObjectIds.get(data);
    if (id === undefined) {
      id = ++nextSceneObjectId;
      sceneObjectIds.set(data, id);
    }
    scene = `o:${id}`;
  } else {
    return null;
  }
  const frameId = options.frameId?.trim() || "";
  const background = options.canvasBackgroundColor === undefined
    ? "default"
    : options.canvasBackgroundColor === false ? "none" : `color:${options.canvasBackgroundColor}`;
  return JSON.stringify([
    generation,
    scene,
    options.fileUrlMode ?? "owner",
    options.theme ?? "light",
    frameId,
    // 枠の絵は余白 0 で描くので、padding は全体の絵だけを分ける。
    frameId ? 0 : options.padding ?? 16,
    background,
  ]);
}

function svgChars(svg: SVGSVGElement): number {
  try {
    return svg.outerHTML.length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function touchCachedSvg(key: string): CachedWhiteboardSvg | null {
  const cached = svgCache.get(key);
  if (!cached) return null;
  svgCache.delete(key);
  svgCache.set(key, cached);
  return cached;
}

function storeCachedSvg(key: string, entry: CachedWhiteboardSvg): boolean {
  if (entry.chars > MAX_WHITEBOARD_SVG_ENTRY_CHARS) return false;
  const previous = svgCache.get(key);
  if (previous) {
    svgCacheChars -= previous.chars;
    svgCache.delete(key);
  }
  svgCache.set(key, entry);
  svgCacheChars += entry.chars;
  while (svgCache.size > MAX_WHITEBOARD_SVG_ENTRIES || svgCacheChars > MAX_WHITEBOARD_SVG_CHARS) {
    const oldest = svgCache.keys().next().value;
    if (oldest === undefined || oldest === key) break;
    svgCacheChars -= svgCache.get(oldest)?.chars ?? 0;
    svgCache.delete(oldest);
  }
  return true;
}

// 画面に出す 1 枚に仕上げる：SVG 内の id をこの 1 枚だけの接頭辞で隔離し、読み上げ用の名前を付ける。
function finishSvgForMount(svg: SVGSVGElement, ariaLabel: string | undefined): SVGSVGElement {
  isolateSvgIds(svg, `nf-wb-${++nextSvgIdPrefix}`);
  if (ariaLabel) svg.setAttribute("aria-label", ariaLabel);
  return svg;
}

function mountableResult(cached: CachedWhiteboardSvg, ariaLabel: string | undefined, clone: boolean): WhiteboardSvgResult {
  if (cached.status !== "ready") return { status: cached.status };
  const svg = clone ? cached.svg.cloneNode(true) as SVGSVGElement : cached.svg;
  return { status: "ready", svg: finishSvgForMount(svg, ariaLabel) };
}

// 描画済みの絵があるかどうかだけを見る（使った順は変えない。描画中に呼んでよい）。
export function peekWhiteboardSvgStatus(
  data: unknown,
  options: WhiteboardSvgOptions = {},
): "ready" | "empty" | "missing-frame" | null {
  const key = svgCacheKey(data, options, getWhiteboardPreviewGeneration());
  return (key && svgCache.get(key)?.status) || null;
}

// 描画済みの絵があれば、その複製（id は隔離し直したもの）をすぐ返す。無ければ null。
export function readCachedWhiteboardSvg(data: unknown, options: WhiteboardSvgOptions = {}): WhiteboardSvgResult | null {
  const key = svgCacheKey(data, options, getWhiteboardPreviewGeneration());
  const cached = key ? touchCachedSvg(key) : null;
  return cached ? mountableResult(cached, options.ariaLabel, true) : null;
}

async function exportWhiteboardSvg(data: unknown, options: WhiteboardSvgOptions): Promise<CachedWhiteboardSvg> {
  const fileUrlMode = options.fileUrlMode ?? "owner";
  const { elements, visible, files, viewBackgroundColor } = prepareElements(data, fileUrlMode);
  const frameId = options.frameId?.trim() || "";
  const frame = frameId ? findRestoredFrame(elements, frameId) : null;
  if (frameId && !frame) return { status: "missing-frame", chars: 0 };

  if (!frame && !visible.length) return { status: "empty", chars: 0 };

  const targetElements = frame ? elements : visible;
  const svg = await exportScene({
    type: "svg",
    data: {
      elements: targetElements,
      files,
      appState: { viewBackgroundColor },
    } as never,
    config: {
      theme: options.theme ?? "light",
      canvasBackgroundColor: options.canvasBackgroundColor,
      ...(frame
        ? { exportingFrame: frame as never, padding: 0 }
        : { padding: options.padding ?? 16 }),
    },
  });

  svg.removeAttribute("width");
  svg.removeAttribute("height");
  svg.setAttribute("role", "img");
  return { status: "ready", svg, chars: 0 };
}

// 保存済みデータから、ホワイトボード全体または 1 つの枠の SVG をオフスクリーン描画する。
// 同じ絵を描いたことがあれば描き直さず、複製を返す。返す SVG は毎回別の要素で、id も毎回隔離し直してある。
export async function renderWhiteboardSvg(data: unknown, options: WhiteboardSvgOptions = {}): Promise<WhiteboardSvgResult> {
  const generation = getWhiteboardPreviewGeneration();
  const key = svgCacheKey(data, options, generation);
  if (!key) return mountableResult(await exportWhiteboardSvg(data, options), options.ariaLabel, false);

  const cached = touchCachedSvg(key);
  if (cached) return mountableResult(cached, options.ariaLabel, true);

  // 同じ絵を同時に頼まれたら（ノートの埋め込みとピッカーなど）、描くのは 1 回にして、それぞれに複製を渡す。
  const running = svgInflight.get(key);
  if (running) return mountableResult(await running, options.ariaLabel, true);

  const job = exportWhiteboardSvg(data, options);
  svgInflight.set(key, job);
  try {
    const rendered = await job;
    const entry: CachedWhiteboardSvg = rendered.status === "ready"
      ? { ...rendered, chars: svgChars(rendered.svg) }
      : rendered;
    // 描いている間に識別子が変わったら残さない（大きすぎる絵も storeCachedSvg が残さない）。
    if (generation === getWhiteboardPreviewGeneration()) storeCachedSvg(key, entry);
    // 残さなかったときも、同時に待っている呼び出しと原本を共有するので、必ず複製を渡す。
    return mountableResult(entry, options.ariaLabel, true);
  } finally {
    if (svgInflight.get(key) === job) svgInflight.delete(key);
  }
}

async function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob && blob.size > 0 ? blob : null), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

async function fitSnapshotBlob(canvas: HTMLCanvasElement, maxBytes: number): Promise<Blob | null> {
  const png = await canvasToBlob(canvas, "image/png");
  if (!png) return null;
  if (png.size <= maxBytes) return png;
  for (const [mimeType, quality] of [
    ["image/webp", 0.92],
    ["image/webp", 0.82],
    ["image/jpeg", 0.9],
    ["image/jpeg", 0.8],
  ] as const) {
    const candidate = await canvasToBlob(canvas, mimeType, quality);
    if (candidate && candidate.size <= maxBytes) return candidate;
  }
  const scale = Math.min(1, 1600 / Math.max(1, canvas.width, canvas.height));
  if (scale >= 1) return png;
  const resized = document.createElement("canvas");
  try {
    resized.width = Math.max(1, Math.round(canvas.width * scale));
    resized.height = Math.max(1, Math.round(canvas.height * scale));
    const ctx = resized.getContext("2d");
    if (!ctx) return png;
    ctx.drawImage(canvas, 0, 0, resized.width, resized.height);
    const jpeg = await canvasToBlob(resized, "image/jpeg", 0.84);
    return jpeg && jpeg.size <= maxBytes ? jpeg : (jpeg ?? png);
  } finally {
    resized.width = 0;
    resized.height = 0;
  }
}

// スライドへ置く静止画スナップショット（浅色 PNG、上限超過時は WebP/JPEG で圧縮）をオフスクリーン描画する。
export async function renderWhiteboardSnapshot(
  data: unknown,
  options?: { frameId?: string | null; maxBytes?: number },
): Promise<WhiteboardSnapshotResult> {
  const { elements, visible, files, viewBackgroundColor } = prepareElements(data, "owner");
  const frameId = options?.frameId?.trim() || "";
  const frame = frameId ? findRestoredFrame(elements, frameId) : null;
  if (frameId && !frame) return { ok: false, reason: "missing-frame" };

  if (!frame && !visible.length) return { ok: false, reason: "empty" };

  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = await exportScene({
      type: "canvas",
      data: {
        elements: frame ? elements : visible,
        files,
        appState: { viewBackgroundColor },
      } as never,
      config: {
        theme: "light",
        scale: snapshotScale(2),
        ...(frame ? { exportingFrame: frame as never, padding: 0 } : { padding: 32 }),
      },
    });
    if (!canvas || !canvas.width || !canvas.height) return { ok: false, reason: "empty" };
    const width = canvas.width;
    const height = canvas.height;
    const blob = await fitSnapshotBlob(canvas, options?.maxBytes ?? MAX_STORED_FILE_BYTES);
    if (!blob) return { ok: false, reason: "error" };
    const frameName = frame && "name" in frame && typeof frame.name === "string" && frame.name.trim() ? frame.name.trim() : null;
    return { ok: true, blob, width, height, frameName };
  } catch {
    return { ok: false, reason: "error" };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
