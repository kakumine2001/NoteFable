import type { ToolImage } from "@/lib/chat-tools";
import type { AdapterPage } from "@/lib/page-ai/adapter";
import { renderNoteSvg } from "@/lib/page-ai/visual-preview-note";
import { renderSlideSvg } from "@/lib/page-ai/visual-preview-slides";
import { rasterizeSvgToToolImage } from "@/lib/page-ai/visual-preview-svg";
import { renderWhiteboardSvg, type RenderedSvg } from "@/lib/page-ai/visual-preview-whiteboard";

// Self-contained server-side visual previews for AI models inspecting NoteFable pages
// (whiteboards, slide decks, and notes). Never fetches external/remote assets, never
// mutates global DOM, and bounds SVG/raster/byte output via sharp.

export type PreviewTarget = {
  elementIds?: string[];
  slideNumber?: number;
  fromBlock?: number;
};

export const PREVIEW_LIMITATIONS = [
  "External and stored binary assets (uploaded images, PDF page images, attached files, slide whiteboard snapshots, note embedded whiteboards, and uploaded page icons/covers) are rendered as labeled vector placeholders and are never fetched.",
  "Web fonts (Excalidraw hand-drawn fonts and Google Fonts slide themes) fall back to server-installed sans-serif, serif, monospace, and CJK/emoji system fonts, so glyph metrics and exact line wraps may differ slightly from client browsers.",
  "LaTeX math equations (note mathBlock/mathInline, slide math blocks/inline math, and whiteboard formula cards) are rendered as simplified formatted Unicode math text rather than full KaTeX layout.",
  "Code blocks are rendered in monospace without syntax-highlighting colors.",
  "Very large or pathological inputs are bounded by element, point, block, table, line, SVG-node, dimension (<=1568px), and byte (<=512 KiB) caps; collapsed mindmap stashes, slide speaker notes, and dynamic page-card summaries are not drawn.",
] as const;

export async function renderPagePreview(
  page: AdapterPage,
  target: PreviewTarget = {},
): Promise<ToolImage | null> {
  if (!page || typeof page !== "object") return null;
  if (target !== undefined && target !== null && (typeof target !== "object" || Array.isArray(target))) {
    return null;
  }
  const safeTarget: PreviewTarget = target ?? {};

  let rendered: RenderedSvg | null = null;
  try {
    switch (page.kind) {
      case "whiteboard":
        rendered = renderWhiteboardSvg(page.data, safeTarget.elementIds);
        break;
      case "slides":
        rendered = renderSlideSvg(page.data, safeTarget.slideNumber);
        break;
      case "note":
        rendered = renderNoteSvg(page, safeTarget.fromBlock);
        break;
      default:
        return null;
    }
  } catch {
    return null;
  }

  if (!rendered) return null;
  return rasterizeSvgToToolImage(rendered.svg, rendered.width, rendered.height);
}
