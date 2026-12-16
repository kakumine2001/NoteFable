import { exportScene, type ExportSceneOptions } from "@excalidraw/excalidraw";
import { getElementsOverlappingFrame } from "@excalidraw/element";
import { msg } from "@/lib/i18n/translate";

// Excalidraw は画像の読込失敗を内部で受け止め、代替表示のまま描画を完了する。
// その描画で使う Image のエラーだけを監視する（別途読み直したり、全ページの画像を抱えたりしない）。
export async function exportRaster(options: Extract<ExportSceneOptions, { type: "canvas" }>): Promise<HTMLCanvasElement>;
export async function exportRaster(options: Extract<ExportSceneOptions, { type: "png" }>): Promise<Blob>;
export async function exportRaster(options: Extract<ExportSceneOptions, { type: "canvas" | "png" }>) {
  const { elements, files } = options.data;
  const frame = options.config?.exportingFrame;
  const missing = elements.filter((el) => el.type === "image" && (!el.fileId || !files?.[el.fileId]?.dataURL));
  if (missing.length && (!frame || getElementsOverlappingFrame(missing, frame, new Map(elements.map((el) => [el.id, el])) as never).length)) {
    throw new Error(msg("Could not export the whiteboard."));
  }
  let failed = false;
  const createImage = () => {
    const image = new Image();
    image.addEventListener("error", () => { failed = true; }, { once: true });
    return image;
  };
  const result = await exportScene({ ...options, config: { ...options.config, environment: { createImage } } });
  if (failed) {
    if ("getContext" in result) result.width = result.height = 0;
    throw new Error(msg("Could not export the whiteboard."));
  }
  return result;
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

// スライド用の静止画と選択範囲は送信前に容量を確認する。縮小後は実際に送る画像の寸法を返す。
export async function fitRasterBlob(canvas: HTMLCanvasElement, target: "snapshot" | "selection", maxBytes?: number) {
  const { width, height } = canvas;
  const png = await canvasToBlob(canvas, "image/png");
  if (!png) return null;
  if (maxBytes === undefined || png.size <= maxBytes) return { blob: png, width, height };
  const snapshot = target === "snapshot";
  for (const [mimeType, quality] of [
    ["image/webp", snapshot ? 0.92 : 0.9],
    ["image/webp", snapshot ? 0.82 : 0.8],
    ["image/jpeg", snapshot ? 0.9 : 0.88],
    ["image/jpeg", snapshot ? 0.8 : 0.78],
  ] as const) {
    const blob = await canvasToBlob(canvas, mimeType, quality);
    if (blob && blob.size <= maxBytes) return { blob, width, height };
  }
  const scale = (snapshot ? 1600 : 1024) / Math.max(1, width, height);
  if (scale >= 1) return null;
  const resized = document.createElement("canvas");
  try {
    resized.width = Math.max(1, Math.round(width * scale));
    resized.height = Math.max(1, Math.round(height * scale));
    const ctx = resized.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, resized.width, resized.height);
    const blob = await canvasToBlob(resized, "image/jpeg", snapshot ? 0.84 : 0.82);
    if (!blob || blob.size > maxBytes) return null;
    return { blob, width: resized.width, height: resized.height };
  } finally {
    resized.width = 0;
    resized.height = 0;
  }
}
