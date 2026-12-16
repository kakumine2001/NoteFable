import type { RouteContext } from "@/lib/auto-model";
import { prisma } from "@/lib/prisma";
import { loadBranchTree } from "@/lib/chat-branch-store";

// Called only after the session ownership and quota checks. Do not borrow
// later turns when editing or regenerating a reply in the middle of a chat.
export async function chatRouteContext(
  ctx: RouteContext, sessionId: string, editId: string, regenerateId: string,
): Promise<RouteContext> {
  if (!sessionId) return ctx;
  if (!editId && !regenerateId) {
    const recent = await prisma.message.findMany({
      where: { sessionId, active: true, role: { in: ["USER", "ASSISTANT"] } },
      orderBy: [{ createdAt: "desc" }, { role: "desc" }, { id: "desc" }],
      take: 4,
      select: { id: true, parentId: true, role: true, content: true, model: true, reasoningEffort: true },
    });
    const answer = recent.find(row => row.role === "ASSISTANT" && row.model);
    if (!answer) return ctx;
    const prompt = recent.find(row => row.role === "USER" && (!answer.parentId || row.id === answer.parentId));
    return { ...ctx, previous: { model: answer.model, effort: answer.reasoningEffort, request: prompt?.content ?? "" } };
  }
  const answer = regenerateId ? await prisma.message.findFirst({
    where: { sessionId, active: true, id: regenerateId, role: "ASSISTANT" },
    select: { model: true, parentId: true, reasoningEffort: true },
  }) : null;
  if (regenerateId && !answer) return ctx;
  const id = editId || answer?.parentId || (await loadBranchTree(sessionId)).parent.get(regenerateId);
  if (!id) return ctx;
  const prompt = await prisma.message.findFirst({
    where: { sessionId, active: true, id, role: "USER" },
    select: {
      content: true, attachments: { select: { imageStoragePath: true } },
      notes: { where: { note: { deletedAt: null } }, select: { noteId: true } },
    },
  });
  if (!prompt) return ctx;
  return {
    ...ctx, message: regenerateId ? prompt.content : ctx.message,
    imageCount: prompt.attachments.filter(item => item.imageStoragePath).length,
    fileCount: prompt.attachments.filter(item => !item.imageStoragePath).length,
    pageCount: prompt.notes.length,
    ...(answer ? { previous: { model: answer.model, effort: answer.reasoningEffort, request: "" }, regenerate: true } : {}),
  };
}
