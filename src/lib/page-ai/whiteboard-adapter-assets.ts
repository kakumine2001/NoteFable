import sharp from "sharp";
import { assertCanvasFilesOwner, type CanvasPageInput } from "@/lib/canvas-document";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { createAttachmentResolver, MAX_ATTACHMENT_IMAGES_PER_PROPOSAL } from "@/lib/note-attachments";
import { isImageExtension, MAX_NOTE_FILE_BYTES, noteFileContentType, noteFileKeyParts, parseNoteFileUrl } from "@/lib/note-file-keys";
import { PageEditError } from "@/lib/page-edit";
import { prisma } from "@/lib/prisma";
import { readStoredImage } from "@/lib/storage";
import { discardStoredFiles } from "@/lib/stored-files";
import { type AllowedPage, type ResolvedImage, type WhiteboardAssets } from "@/lib/whiteboard/ai-assets";
import { DRAW_TYPES, MAX_SCENE_ELEMENTS, type Fields } from "@/lib/whiteboard/ai-drawing";
import { MAX_AI_WHITEBOARD_OPS, WhiteboardEditError } from "@/lib/whiteboard/ai-edit";
import { sanitizeFormulaLatex } from "@/lib/whiteboard/formula";
import { isValidPageCardId } from "@/lib/whiteboard/links";
import { randomElementId } from "@/lib/whiteboard/mindmap/elements";
import { storedToScene } from "@/lib/whiteboard/scene";
import type { AdapterContext } from "./adapter";
import { renderFormulaFile } from "./formula-file";
import { withOpIndex } from "./observability";

function collect(input: Fields, edit: boolean) {
  const entries = edit ? input.operations : input.elements;
  const pages = new Set<string>(), images = new Set<string>(), formulas = new Set<string>();
  if (input.files != null || input.assets != null) throw new WhiteboardEditError("Raw whiteboard files are not accepted.");
  if (Array.isArray(entries) && entries.length <= (edit ? MAX_AI_WHITEBOARD_OPS : MAX_SCENE_ELEMENTS)) {
    withOpIndex((at) => {
      for (const [i, spec] of entries.entries()) {
        if (!spec || typeof spec !== "object") continue;
        if (edit) at.opIndex = i;
        const type = edit ? spec.op === "update_formula" ? "formula" : spec.op === "draw" ? spec.elementType : null : spec.type;
        if (["file", "files", "fileId", "url", "path", "src", "dataURL", "customData"].some((key) => spec[key] != null)) {
          throw new WhiteboardEditError("Only chat attachment IDs, page IDs and formula source are accepted. Omit raw files, paths and metadata.");
        }
        if (spec.pageId != null || type === "pageCard") {
          const canLink = DRAW_TYPES.includes(type) || type === "image" || type === "formula"
            || (edit && (spec.op === "update_element" || spec.op === "add_element"));
          if (type !== "pageCard" && (!canLink || spec.link != null || spec.op === "update_formula")) {
            throw new WhiteboardEditError("Supply a pageId for a pageCard or as an element's only link.");
          }
          if (!isValidPageCardId(spec.pageId)) throw new WhiteboardEditError("Use an active pageId from the user's Workspace.");
          pages.add(spec.pageId);
        }
        if ((type !== "image" && spec.attachmentId != null) || (type !== "formula" && spec.latex != null)) {
          throw new WhiteboardEditError("Supply an asset reference only for its matching type.");
        }
        if (type === "image") {
          if (typeof spec.attachmentId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(spec.attachmentId)) {
            throw new WhiteboardEditError("Use an attachmentId from list_chat_attachments in this chat.");
          }
          images.add(spec.attachmentId);
        } else if (type === "formula") {
          const latex = typeof spec.latex === "string" ? spec.latex.trim() : "";
          if (!latex || sanitizeFormulaLatex(latex) !== latex || /^data:|\/api\/pages\/files\?/i.test(latex)) {
            throw new WhiteboardEditError("Supply valid formula latex without embedded files.");
          }
          formulas.add(latex);
        }
        if (images.size + formulas.size > MAX_ATTACHMENT_IMAGES_PER_PROPOSAL) {
          throw new WhiteboardEditError(`Use at most ${MAX_ATTACHMENT_IMAGES_PER_PROPOSAL} distinct images and formulas per proposal.`);
        }
      }
    });
  }
  return { pages: [...pages], images: [...images], formulas: [...formulas] };
}

async function ownedPages(ids: string[], userId: string): Promise<AllowedPage[]> {
  if (!ids.length) return [];
  const pages = await prisma.notePage.findMany({
    where: { id: { in: ids }, userId, deletedAt: null },
    select: { id: true, title: true, icon: true, kind: true },
  });
  if (pages.length !== ids.length) throw new WhiteboardEditError("A pageCard needs an active page from this user's Workspace.");
  return pages.map(({ id, title, kind, icon }) => ({ id, title, kind, icon: isEmojiIcon(icon) ? icon : null }));
}

function verifiedFile(userId: string, url: string, path: string) {
  const parsed = parseNoteFileUrl(url);
  if (!parsed || parsed === "empty" || parsed.ownerId !== userId || parsed.path !== path || !isImageExtension(parsed.extension)) {
    throw new WhiteboardEditError("Could not verify the copied whiteboard image.");
  }
  return { id: randomElementId(), created: Date.now(), dataURL: url, mimeType: noteFileContentType(parsed.extension) };
}

async function attachmentSize(path: string) {
  try {
    const bytes = await readStoredImage(path, MAX_NOTE_FILE_BYTES);
    const { width, height } = (await sharp(bytes, { limitInputPixels: 80_000_000 }).metadata()).autoOrient;
    if (!width || !height || width * height > 80_000_000) throw new Error();
    const scale = Math.min(1, 640 / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  } catch {
    throw new WhiteboardEditError("The chat image could not be decoded for the whiteboard.");
  }
}

export async function withWhiteboardAssets<T extends object>(
  ctx: AdapterContext, input: Fields, page: { data?: unknown } | null,
  work: (assets: WhiteboardAssets) => Promise<{ draft: T; checked: CanvasPageInput }>,
): Promise<T & { copiedFiles?: string[] }> {
  const requests = collect(input, page !== null);
  const pages = await ownedPages(requests.pages, ctx.userId);
  const resolver = createAttachmentResolver(ctx.userId, ctx.sessionId, ctx.excludeMessageIds);
  const rendered: string[] = [];
  const images = new Map<string, ResolvedImage>(), formulas = new Map<string, ResolvedImage>();
  try {
    if (requests.images.length) {
      // Build the only possible placeholder here. Never let model-supplied
      // Markdown, filenames or URLs reach the attachment resolver.
      const lines = await resolver(requests.images.map((id) => `![](attachment:${id})`));
      for (const [index, id] of requests.images.entries()) {
        const path = resolver.copied[index];
        const url = /^!\[\]\(([^\r\n]+)\)$/.exec(lines[index])?.[1] ?? "";
        const file = verifiedFile(ctx.userId, url, path);
        images.set(id, { file, ...await attachmentSize(path) });
      }
    }
    for (const latex of requests.formulas) {
      const result = await renderFormulaFile(ctx, latex);
      if (noteFileKeyParts(result.path)?.ownerId !== ctx.userId) throw new WhiteboardEditError("Could not verify the rendered formula.");
      rendered.push(result.path);
      const file = verifiedFile(ctx.userId, result.url, result.path);
      if (file.mimeType !== "image/png") throw new WhiteboardEditError("Expected a rendered formula PNG.");
      formulas.set(latex, { file, width: result.width, height: result.height });
    }
    const { draft, checked } = await work({ pages, images, formulas });
    assertCanvasFilesOwner(checked, ctx.userId);
    const copied = [...resolver.copied, ...rendered];
    const used = new Set(checked.filePaths);
    if (used.size) {
      const trusted = new Set(copied);
      if (page) for (const file of Object.values(storedToScene(page.data).files)) {
        const ref = parseNoteFileUrl(file.dataURL);
        if (ref && ref !== "empty") trusted.add(ref.path);
      }
      for (const path of used) if (!trusted.has(path)) throw new WhiteboardEditError("Whiteboard file references must come from this page or a verified image.");
    }
    const unused = copied.filter((path) => !used.has(path));
    if (unused.length) await discardStoredFiles(unused);
    const kept = copied.filter((path) => used.has(path));
    return kept.length ? { ...draft, copiedFiles: kept } : draft;
  } catch (error) {
    const copied = [...resolver.copied, ...rendered];
    if (copied.length) await discardStoredFiles(copied);
    if (error instanceof PageEditError) throw new WhiteboardEditError(error.message);
    throw error;
  }
}
