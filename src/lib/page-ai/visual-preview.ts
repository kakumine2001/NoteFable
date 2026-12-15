import sharp from "sharp";
import type { ToolImage } from "@/lib/chat-tools";
import { isImageExtension, MAX_NOTE_FILE_BYTES, parseNoteFileUrl, sniffImage } from "@/lib/note-file-keys";
import { normalizeDeck } from "@/lib/slides/model";
import { readStoredImage } from "@/lib/storage";
import type { AdapterContext, AdapterPage } from "./adapter";
import { renderNoteSvg } from "./visual-preview-note";
import { renderSlideSvg } from "./visual-preview-slides";
import { rasterizeSvgToToolImage, type AssetLookup, type PreviewAsset } from "./visual-preview-svg";

type PreviewContext = Pick<AdapterContext, "userId" | "signal">;
type Target = { slideNumber?: number; fromBlock?: number };

export const PREVIEW_LIMITATIONS = [
  "Files, embedded boards, unavailable images and pending images use placeholders.",
  "Font metrics and line breaks are approximate.",
  "Math uses simplified Unicode. Code does not include syntax highlighting.",
] as const;

export async function renderSlidePreview(page: AdapterPage, slideId: string | null, ctx: PreviewContext) {
  const slideNumber = slideId === null ? 1 : 1 + normalizeDeck(page.data).slides.findIndex(slide => slide.id === slideId);
  if (!slideNumber) return null;
  return renderPagePreview(page, { slideNumber }, ctx);
}

// First lay out the actual requested note excerpt or slide. Only the assets
// used in that layout can be requested. Decode only owned raster files, strip
// metadata and re-encode locally. Never interpolate file URLs in the SVG.
async function loadAssets(urls: Set<string>, ctx: PreviewContext) {
  const images = new Map<string, PreviewAsset>();
  for (const url of urls) {
    if (ctx.signal?.aborted) break;
    const ref = parseNoteFileUrl(url);
    if (!ref || ref === "empty" || ref.ownerId !== ctx.userId || !isImageExtension(ref.extension)) continue;
    try {
      const bytes = await readStoredImage(ref.path, MAX_NOTE_FILE_BYTES, ctx.signal);
      if (ctx.signal?.aborted || !sniffImage(bytes)) continue;
      const { data, info } = await sharp(bytes, { limitInputPixels: 80_000_000 }).autoOrient()
        .resize({ width: 840, height: 840, fit: "inside", withoutEnlargement: true })
        .png({ palette: true, colours: 128, effort: 2 }).toBuffer({ resolveWithObject: true });
      images.set(url, { base64: data.toString("base64"), width: info.width, height: info.height });
    } catch {
      // Keep the labelled placeholder when a file is unavailable or corrupt.
    }
  }
  return images;
}

export async function renderPagePreview(page: AdapterPage, target: Target = {}, ctx?: PreviewContext): Promise<ToolImage | null> {
  if (!page || !target || typeof target !== "object" || Array.isArray(target) || ctx?.signal?.aborted) return null;
  try {
    const render = (lookup?: AssetLookup) => page.kind === "slides" ? renderSlideSvg(page.data, target.slideNumber, lookup)
      : page.kind === "note" ? renderNoteSvg(page, target.fromBlock, lookup) : null;
    const requests = new Set<string>();
    const first = render(src => {
      if (requests.size < 8) requests.add(src);
      return undefined;
    });
    if (!first) return null;
    if (ctx && requests.size) {
      const images = await loadAssets(requests, ctx);
      if (ctx.signal?.aborted) return null;
      let left = 1024 * 1024;
      const actual = images.size ? render(src => {
        const photo = images.get(src);
        if (!photo || photo.base64.length > left) return undefined;
        left -= photo.base64.length;
        return photo;
      }) : null;
      if (actual) {
        const image = await rasterizeSvgToToolImage(actual.svg, actual.width, actual.height);
        if (image) return image;
      }
    }
    return rasterizeSvgToToolImage(first.svg, first.width, first.height);
  } catch {
    return null;
  }
}
