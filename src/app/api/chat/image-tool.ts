import { newRowId } from "@/lib/chat-branch-store";
import { generateChatImage, MAX_IMAGE_PROMPT_CHARS } from "@/lib/chat-image-generation";
import type { ToolDefinition, ToolRunner } from "@/lib/chat-tools";
import { msg } from "@/lib/i18n/translate";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { prisma } from "@/lib/prisma";
import { newChatImagePath, readStoredImage } from "@/lib/storage";
import { assertStorageRoom, storeFile } from "@/lib/stored-files";
import { MAX_UPLOAD_FILES, MAX_UPLOAD_TOTAL_BYTES } from "@/lib/upload-limits";
import { clientNetworkKey, consumeUsage, refundUsage } from "@/lib/usage-limits";
import { StorageLimitError } from "@/lib/usage-plans";
import type { PreparedChatTurn } from "./prepare";

const sources = ["none", "current", "previous", "original", "both"] as const;
type Source = typeof sources[number];
type ImageRequest = { prompt: string; source: Source; answer: string };

export const imageTool: ToolDefinition = {
  name: "generate_image",
  description: "Finish the answer with one generated or edited image shown directly in chat. Call alone, once, after any other tools. No further reply follows.",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      prompt: { type: "string", description: "Self-contained visual brief or editing instructions, preserving the user's exact wording for labels, language and constraints. At most 4000 characters." },
      source: { type: "string", enum: sources, description: "none for a new image, current for this message's uploads, previous for the latest earlier image (including generated results), original for the last earlier user upload, both for previous plus current uploads, in that order." },
      answer: { type: "string", description: "Empty string for image-only requests. If the user also asked for an explanation, give the complete Markdown answer here in their language. Do not describe the generation process or repeat text already sent." },
    },
    required: ["prompt", "source", "answer"],
  },
};

// Accept an intent only. Do not spend quota or start a job inside a retryable
// provider loop. The route fulfills the request after validating the stream.
export function withImageTool(next: ToolRunner) {
  let pending: ImageRequest | undefined;
  const run: ToolRunner = async (name, input, signal, replacement) => {
    if (name !== imageTool.name) return replacement ? next(name, input, signal, replacement) : next(name, input, signal);
    const { prompt, source, answer } = (input ?? {}) as Partial<ImageRequest>;
    if (pending || typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_IMAGE_PROMPT_CHARS ||
      !source || !sources.includes(source) || typeof answer !== "string") {
      return { content: "Use one valid image request with prompt, source and answer.", label: msg("Invalid tool arguments"), isError: true, code: "invalid_args" };
    }
    pending = { prompt: prompt.trim(), source, answer: answer.trim() };
    return { finishAnswer: true, content: "", label: "" };
  };
  return { run, request: () => pending };
}

// Resolve references on the server. The model never supplies IDs, URLs or storage
// paths. Intersect the branch still visible with the original turn's snapshot
// (which already excludes the answer being regenerated and its descendants).
async function references(turn: PreparedChatTurn, source: Source, signal: AbortSignal) {
  const images = [];
  let currentReference;
  let remaining = MAX_UPLOAD_TOTAL_BYTES;
  const { userMessageId, sessionId, user, imageSources } = turn;
  for (const which of source === "none" ? [] : source === "both" ? ["previous", "current"] : [source]) {
    signal.throwIfAborted();
    const current = which === "current";
    const id = current ? userMessageId : which === "original" ? imageSources.original : imageSources.previous;
    if (!id) throw new Error("Missing reference");
    const row = await prisma.message.findFirst({
      where: {
        sessionId, active: true, session: { userId: user.id },
        id,
        role: current || which === "original" ? "USER" : { in: ["USER", "ASSISTANT"] },
      },
      select: { attachments: {
        where: { imageStoragePath: { not: null } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { filename: true, mimeType: true, imageStoragePath: true, size: true },
      } },
    });
    if (!row?.attachments.length) throw new Error("Missing reference");
    for (const { imageStoragePath, mimeType, filename, size } of row.attachments) {
      signal.throwIfAborted();
      if (!imageStoragePath || !isSupportedImageMimeType(mimeType) || size > remaining || images.length >= MAX_UPLOAD_FILES) {
        throw new Error("Invalid reference");
      }
      const buffer = await readStoredImage(imageStoragePath, remaining, signal);
      remaining -= buffer.byteLength;
      const reference = { filename, mimeType, buffer };
      if (current) currentReference ??= reference;
      images.push(reference);
    }
  }
  return { images, currentReference };
}

export type ChatImageAttachment = {
  id: string; filename: string; mimeType: string; imageModel: string; size: number; imageStoragePath: string;
};

export async function stageChatImage(turn: PreparedChatTurn, request: Request, image: ImageRequest, signal: AbortSignal) {
  const { user } = turn;
  const failed = msg("Failed to generate image.");
  try {
    await assertStorageRoom(user, 0);
  } catch (error) {
    throw new Error(error instanceof StorageLimitError ? error.message : failed);
  }
  signal.throwIfAborted();
  const usage = await consumeUsage(user, "image", clientNetworkKey(request)).catch(() => { throw new Error(failed); });
  if (!usage.ok) throw new Error(usage.message);
  try {
    const context = await references(turn, image.source, signal);
    const { imageBuffer, imageModelId } = await generateChatImage(turn.message, { prompt: image.prompt, ...context }, "auto", "auto", signal);
    signal.throwIfAborted();
    const mimeType = "image/png";
    const id = newRowId();
    const imageStoragePath = await storeFile(user, {
      path: newChatImagePath(mimeType), kind: "CHAT_IMAGE", buffer: imageBuffer, mimeType,
    }, { enforce: false, held: true });
    const attachment: ChatImageAttachment = { id, filename: "generated-image.png", mimeType, imageStoragePath, size: imageBuffer.byteLength, imageModel: imageModelId };
    return { attachment, ticket: usage.ticket };
  } catch {
    await refundUsage(usage.ticket);
    throw new Error(failed);
  }
}
