import { canvasReadableText } from "@/lib/canvas-document";
import { blocksToMarkdown } from "@/lib/note-markdown";
import type { AdapterPage } from "./adapter";
import { reviewContent, reviewFeedback } from "./content-review";

function readable(page: AdapterPage) {
  return page.kind === "note"
    ? blocksToMarkdown(page.blocks, 0, { n: 0 }, { forPreview: true })
    : canvasReadableText(page.kind, page.segments ?? []);
}

// A reviewer belongs to one answer. No tools, IDs, uploads or hidden model
// state are sent to it. Never occupy the last two steps needed to fix/submit.
export function draftReviewer(request: string, hasTimeToCorrect: () => boolean) {
  const checked = new Set<string>();
  return async (page: AdapterPage, original: AdapterPage | null, signal?: AbortSignal) => {
    if (!request || checked.has(page.id) || !hasTimeToCorrect() || signal?.aborted) return null;
    const text = readable(page);
    if (!text.trim() || (request.length < 60 && text.length < 300)) return null;
    checked.add(page.id);
    const units = page.kind === "slides" && page.segments?.length && page.segments.length <= 40
      ? page.segments.map(segment => ({ text: segment.text }))
      : [{ text }];
    const flags = await reviewContent({ request, source: original ? readable(original) : undefined, units, signal });
    if (!flags.length || !hasTimeToCorrect() || signal?.aborted) return null;
    if (page.kind === "slides") {
      for (const flag of flags) flag.index = page.segments?.[flag.index]?.index ?? flag.index;
    }
    return reviewFeedback(flags, page.kind === "slides" ? "Slide" : "Draft");
  };
}
