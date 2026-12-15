import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { readOwnedPage } from "@/lib/canvas-store";
import { MAX_ATTACHMENT_IMAGES_PER_PROPOSAL } from "@/lib/note-attachments";
import { MAX_NOTE_FILE_BYTES, noteFileUrl } from "@/lib/note-file-keys";
import { RESOLVED_FRAME, type SlideFrameAsset } from "@/lib/slides/ai-elements";
import { storeFile } from "@/lib/stored-files";
import { StorageLimitError } from "@/lib/usage-plans";
import { validWhiteboardEmbedFrameId, validWhiteboardEmbedPageId } from "@/lib/whiteboard/embed-id";
import { listWhiteboardFrames } from "@/lib/whiteboard/frames";
import { normalizeDeck } from "@/lib/slides/model";
import { AdapterError, type AdapterContext, type AdapterPage } from "./adapter";

// Snapshot the same owned, live saved board the slide editor would pick.
// The link and source version are generated here, never supplied as data by
// the model. A temporary draft ID must never become a persistent link.
async function capture(ctx: AdapterContext, pageId: string, frameId: string, copied: string[]) {
  const board = await readOwnedPage(ctx.userId, pageId);
  if (!board || board.kind !== "whiteboard" || !("data" in board)) throw new AdapterError("Whiteboard not found. Use an existing whiteboard from read_note.");
  const frame = frameId ? listWhiteboardFrames(board.data).find(item => item.id === frameId) : undefined;
  if (frameId && !frame) throw new AdapterError("Frame not found. Use the frame ID from read_note.");
  const { renderBoard } = await import("./server-board");
  const result = await renderBoard(board, { scope: "snapshot", frameId }, ctx.userId, ctx.signal);
  if (!result) throw new AdapterError("Could not capture this whiteboard. Check that the board or frame has visible, renderable content. Try a smaller frame.");
  const png = result.buffer.byteLength <= MAX_NOTE_FILE_BYTES;
  const buffer = png ? result.buffer : await sharp(result.buffer).webp({ quality: 88 }).toBuffer();
  if (ctx.signal?.aborted || buffer.byteLength > MAX_NOTE_FILE_BYTES) throw new AdapterError("Could not save this snapshot. Try a smaller frame.");
  const extension = png ? "png" : "webp";
  const path = `note-files/${ctx.userId}/${randomUUID()}.${extension}`;
  try {
    await storeFile(ctx.userId, { path, kind: "NOTE_FILE", buffer, mimeType: `image/${extension}` }, { held: true });
    copied.push(path);
  } catch (error) {
    if (error instanceof StorageLimitError) throw new AdapterError("Not enough file storage for the whiteboard snapshot.");
    throw error;
  }
  const asset: SlideFrameAsset = {
    pageId, frameId, frameName: frame ? frame.name ?? "" : board.title, sourceVersion: board.version,
    src: noteFileUrl(path, `whiteboard.${extension}`), width: result.width, height: result.height,
  };
  return { asset, path, missing: result.missingImages };
}

export async function resolveSlideFrames(ctx: AdapterContext, entries: unknown[], copied: string[], page: AdapterPage | null, label: string) {
  const sources = new Map<string, { boardId: string; frameId: string; targets: object[]; index: number }>();
  const invalid = (message: string, index: number) => new AdapterError(message, label, { code: "slide_frame", ...(page ? { opIndex: index } : {}) });
  let deck: ReturnType<typeof normalizeDeck> | undefined;
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry !== "object") continue;
    const { boardId, frameId, elementType, op, slideId, elementId } = entry as Record<string, unknown>;
    const blank = (value: unknown) => value == null || (typeof value === "string" && !value.trim());
    if (blank(boardId) && blank(frameId)) continue;
    if ((elementType !== "whiteboard" && !(blank(elementType) && op === "update_element")) ||
        (page && op !== "update_element" && op !== "add_element") ||
        !boardId || !validWhiteboardEmbedPageId(boardId) || !validWhiteboardEmbedFrameId(frameId ?? "")) {
      throw invalid("A whiteboard snapshot needs a saved boardId and an optional frameId from that board.", index);
    }
    if (page && op === "update_element") {
      deck ??= normalizeDeck(page.data);
      const existing = deck.slides.find(slide => slide.id === slideId)?.elements.find(item => item.id === elementId);
      if (existing && existing.type !== "whiteboard") throw invalid("Only a whiteboard snapshot can be refreshed.", index);
    }
    const id = typeof frameId === "string" ? frameId : "";
    const key = JSON.stringify([boardId, id]);
    const source = sources.get(key) ?? { boardId, frameId: id, targets: [] as object[], index };
    source.targets.push(entry);
    sources.set(key, source);
  }
  if (sources.size + copied.length > MAX_ATTACHMENT_IMAGES_PER_PROPOSAL) {
    throw new AdapterError(`Use at most ${MAX_ATTACHMENT_IMAGES_PER_PROPOSAL} distinct images and whiteboard snapshots per proposal.`);
  }
  const warnings: { path: string; message: string }[] = [];
  for (const { boardId, frameId, targets, index } of sources.values()) {
    const snapshot = await capture(ctx, boardId, frameId, copied).catch((error: unknown) => {
      if (error instanceof AdapterError) throw invalid(error.message, index);
      throw error;
    });
    if (snapshot.missing) warnings.push({
      path: snapshot.path, message: "A whiteboard snapshot contains placeholders for unavailable images. Tell the user that the snapshot is incomplete.",
    });
    for (const target of targets) Object.assign(target, { [RESOLVED_FRAME]: snapshot.asset });
  }
  return warnings;
}
