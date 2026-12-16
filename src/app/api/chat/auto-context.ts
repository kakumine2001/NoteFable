import type { RouteContext } from "@/lib/auto-model";
import { parseStoredActivity } from "@/lib/chat-activity";
import { verifiedFailure } from "@/lib/chat-history";
import { prisma } from "@/lib/prisma";
import { ROOT_PARENT } from "@/lib/chat-branches";
import { loadBranchTree } from "@/lib/chat-branch-store";

const answerFields = {
  id: true, parentId: true, content: true, model: true, reasoningEffort: true, activity: true,
} as const;

function failed(answer: { content: string; activity: string | null }) {
  const failure = parseStoredActivity(answer.activity)?.find(step => step.kind === "failure");
  return !!verifiedFailure({ content: answer.content, failure });
}

// Called only after the session ownership and quota checks. Do not borrow
// later turns when editing or regenerating a reply in the middle of a chat.
export async function chatRouteContext(
  ctx: RouteContext, userId: string, sessionId: string, editId: string, regenerateId: string,
): Promise<RouteContext | null> {
  if (!sessionId) return ctx;
  // A successful page proposal can be the answer even with no text. Check
  // existence only for empty answers and never read the proposal payload.
  async function hasReply(row: { id: string; content: string }) {
    if (row.content.trim()) return true;
    return !!await prisma.noteProposal.findFirst({
      where: { userId, sessionId, messageId: row.id }, select: { id: true },
    });
  }
  if (!editId && !regenerateId) {
    const [answer, ...recent] = await prisma.message.findMany({
      where: { sessionId, active: true, role: { in: ["USER", "ASSISTANT"] } },
      orderBy: [{ createdAt: "desc" }, { role: "desc" }, { id: "desc" }],
      take: 4,
      select: { ...answerFields, role: true },
    });
    // A dangling user turn, an image-only answer or a failed request must
    // not pin the model or implicitly forward the unanswered question.
    if (answer?.role !== "ASSISTANT" || !answer.model || !await hasReply(answer)) return ctx;
    if (failed(answer)) return { ...ctx, failedModel: answer.model };
    const prompt = recent.find(row => row.role === "USER" && (!answer.parentId || row.id === answer.parentId));
    if (!prompt) return ctx;
    return { ...ctx, previous: { model: answer.model, effort: answer.reasoningEffort, request: prompt.content } };
  }

  // Only legacy messages need the metadata-only tree to recover a missing parent.
  let tree: Awaited<ReturnType<typeof loadBranchTree>> | undefined;
  async function parentOf(row: { id: string; parentId: string | null }) {
    if (row.parentId === null) {
      tree ??= await loadBranchTree(sessionId);
      return tree.parent.get(row.id);
    }
    return row.parentId;
  }

  const findAnswer = (id: string) => prisma.message.findFirst({
    where: { sessionId, active: true, id, role: "ASSISTANT" }, select: answerFields,
  });
  const target = regenerateId ? await findAnswer(regenerateId) : null;
  if (regenerateId && !target) return null;
  const id = target ? await parentOf(target) : editId;
  if (!id || id === ROOT_PARENT) return null;
  const prompt = await prisma.message.findFirst({
    where: { sessionId, active: true, id, role: "USER" },
    select: {
      id: true, parentId: true, content: true, attachments: { select: { imageStoragePath: true } },
      notes: { where: { note: { userId, deletedAt: null } }, select: { noteId: true } },
    },
  });
  if (!prompt) return null;
  const answerId = await parentOf(prompt);
  const prior = answerId && answerId !== ROOT_PARENT ? await findAnswer(answerId) : null;
  let previous: RouteContext["previous"];
  if (prior?.model && !failed(prior) && await hasReply(prior)) {
    const requestId = await parentOf(prior);
    const request = requestId && requestId !== ROOT_PARENT ? await prisma.message.findFirst({
      where: { sessionId, active: true, id: requestId, role: "USER" }, select: { content: true },
    }) : null;
    if (request) previous = { model: prior.model, effort: prior.reasoningEffort, request: request.content };
  }

  // A rerun needs the preceding question for context, but raises effort from
  // the answer being replaced, not from the preceding answer.
  const failedModel = target && failed(target) ? target.model : null;
  if (target) {
    const canEscalate = !failedModel && await hasReply(target);
    previous = {
      model: canEscalate ? target.model : null,
      effort: canEscalate ? target.reasoningEffort : null,
      request: previous?.request ?? "",
    };
  }
  return {
    ...ctx, message: target ? prompt.content : ctx.message,
    imageCount: prompt.attachments.filter(item => item.imageStoragePath).length,
    fileCount: prompt.attachments.filter(item => !item.imageStoragePath).length,
    pageCount: prompt.notes.length,
    ...(previous ? { previous } : {}),
    ...(target ? { regenerate: true } : {}),
    ...(failedModel ? { failedModel } : {}),
  };
}
