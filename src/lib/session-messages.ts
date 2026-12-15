import { parseStoredActivity } from "@/lib/chat-activity";
import { versionsOf } from "@/lib/chat-branches";
import { loadBranchTree } from "@/lib/chat-branch-store";
import { proposalsByMessage } from "@/lib/page-ai/proposals";
import { imageModelLabel } from "@/lib/image-model";
import { prisma } from "@/lib/prisma";

// 表示中の枝（active: true）のメッセージ・添付・添付ノート・AI 提案をまとめて整形する。
// GET /api/sessions/:id/messages が返す形。ノートの AI パネルも同じ API で会話を読む。
export async function loadPublicSessionMessages(
  userId: string,
  sessionId: string,
  { includeVersions = true }: { includeVersions?: boolean } = {},
) {
  const [messages, proposals, branchTree] = await Promise.all([
    prisma.message.findMany({
      where: { sessionId, active: true },
      orderBy: [{ createdAt: "asc" }, { role: "asc" }, { id: "asc" }],
      select: {
        id: true,
        role: true,
        content: true,
        model: true,
        reasoningEffort: true,
        activity: true,
        thinkingMs: true,
        createdAt: true,
        attachments: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            filename: true,
            mimeType: true,
            size: true,
            imageStoragePath: true,
            imageModel: true,
          },
        },
        // 発言に添付したノート。タイトルとアイコンはノートから取り直す。ゴミ箱のノートと他人のノートは出さない。
        notes: {
          where: { note: { userId, deletedAt: null } },
          orderBy: { position: "asc" },
          select: { note: { select: { id: true, kind: true, title: true, icon: true } } },
        },
      },
    }),
    proposalsByMessage(userId, sessionId),
    includeVersions ? loadBranchTree(sessionId) : Promise.resolve(null),
  ]);

  const versions = branchTree ? versionsOf(branchTree) : new Map();

  return messages.map((message) => {
    const generatedImages =
      message.role === "ASSISTANT"
        ? message.attachments
            .filter((attachment) => attachment.imageStoragePath)
            .map((attachment) => ({
              id: attachment.id,
              dataUrl: `/api/attachments/${attachment.id}/image`,
              mimeType: attachment.mimeType,
              modelLabel: imageModelLabel(attachment.imageModel),
            }))
        : [];

    const { notes, ...rest } = message;
    return {
      ...rest,
      pages: notes.map(({ note }) => note),
      activity: parseStoredActivity(message.activity),
      thinkingMs: message.thinkingMs ?? undefined,
      generatedImages,
      proposals: proposals.get(message.id) ?? [],
      ...(versions.has(message.id) ? { versions: versions.get(message.id) } : {}),
      attachments: message.attachments
        .filter((attachment) => message.role !== "ASSISTANT" || !attachment.imageStoragePath)
        // Keep storage paths and deployment model IDs private.
        .map(({ id, filename, mimeType, size, imageStoragePath }) => ({
          id, filename, mimeType, size,
          dataUrl: imageStoragePath ? `/api/attachments/${id}/image` : undefined,
        })),
    };
  });
}
