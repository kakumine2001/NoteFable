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
import { AdapterError, type AdapterContext } from "./adapter";

// Snapshot the same owned, live saved board the slide editor would pick.
// The link and source version are generated here, never supplied as data by
// the model. A temporary draft ID must never become a persistent link.
async function capture(ctx: AdapterContext, pageId: string, frameId: string, copied: string[]): Promise<SlideFrameAsset> {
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
  return {
    pageId, frameId, frameName: frame ? frame.name ?? "" : board.title, sourceVersion: board.version,
    src: noteFileUrl(path, `whiteboard.${extension}`), width: result.width, height: result.height,
  };
}

export async function resolveSlideFrames(ctx: AdapterContext, entries: unknown[], copied: string[]) {
  const sources = new Map<string, { boardId: string; frameId: string; targets: object[] }>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { boardId, frameId, elementType, op } = entry as Record<string, unknown>;
    if (boardId == null && frameId == null) continue;
    if ((elementType !== "whiteboard" && !(elementType == null && op === "update_element")) ||
        !boardId || !validWhiteboardEmbedPageId(boardId) || !validWhiteboardEmbedFrameId(frameId ?? "")) {
      throw new AdapterError("A whiteboard snapshot needs a saved boardId and an optional frameId from that board.");
    }
    const id = typeof frameId === "string" ? frameId : "";
    const key = JSON.stringify([boardId, id]);
    const source = sources.get(key) ?? { boardId, frameId: id, targets: [] as object[] };
    source.targets.push(entry);
    sources.set(key, source);
  }
  if (sources.size + copied.length > MAX_ATTACHMENT_IMAGES_PER_PROPOSAL) {
    throw new AdapterError(`Use at most ${MAX_ATTACHMENT_IMAGES_PER_PROPOSAL} distinct images and whiteboard snapshots per proposal.`);
  }
  for (const { boardId, frameId, targets } of sources.values()) {
    const snapshot = await capture(ctx, boardId, frameId, copied);
    for (const target of targets) Object.assign(target, { [RESOLVED_FRAME]: snapshot });
  }
}
