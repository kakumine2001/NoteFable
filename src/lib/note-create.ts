import type { Prisma } from "@/generated/prisma/client";
import { cleanSavedAnswer, type SavedAnswerSource } from "@/lib/answer-export-server";
import { assertCanvasFilesOwner, emptyCanvasData, type CanvasPageInput } from "@/lib/canvas-document";
import { prepareCanvas, writeCanvas } from "@/lib/canvas-store";
import { lockSession } from "@/lib/chat-branch-store";
import { lockOwnedProject } from "@/lib/chat-project-api";
import { msg } from "@/lib/i18n/translate";
import { assertCoverOwner, claimCover } from "@/lib/note-covers";
import { NoteValidationError } from "@/lib/note-document";
import { assertNoteFilesOwner } from "@/lib/note-files";
import { assertNoteWhiteboardsOwner } from "@/lib/note-whiteboards";
import { claimNoteFiles, claimStoredFiles } from "@/lib/stored-files";
import { lockNoteOrder, PAGE_FULL_SELECT, resolveParent, serializePageRow } from "@/lib/note-tree-server";
import type { CanvasKind } from "@/lib/page-kinds";
import type { NoteContent } from "@/types/notes";
import { prisma } from "@/lib/prisma";

// 作り先。parentId を渡すとそのページのサブページになり、プロジェクトは親と同じになる（groupId / projectId は見ない）。
// 親がないときは groupId（または projectId）の統一プロジェクト（本人のもの）の最上位、どちらもなければプロジェクトなしの最上位。
type CreatePlacement = { parentId?: string | null; groupId?: string | null; projectId?: string | null };
type CreateNoteOptions = CreatePlacement & { ai?: boolean; id?: string };

// ai は AI が書いた本文（Create page）。ページの「AI の内容を報告」の目印（aiUpdatedAt）を付ける（AI の提案で作るページは page-ai/storage.ts が付ける）。
export async function createNotePage(userId: string, content: NoteContent, options: CreateNoteOptions = {}) {
  return (await createOrReuseNotePage(userId, content, options)).page;
}

// POST /api/pages と /api/pages/from-answer で共通。回答の保存以外は常に新規作成。
export async function createOrReuseNotePage(
  userId: string, content: NoteContent,
  { parentId = null, groupId = null, projectId = null, ai = false, id, answerSource }: CreateNoteOptions & { answerSource?: SavedAnswerSource } = {},
) {
  assertCoverOwner(content.cover, userId);
  assertCoverOwner(content.icon, userId, "icon");
  assertNoteFilesOwner(content.blocks, userId);
  const requestedProjectId = projectId ?? groupId;
  return prisma.$transaction(async (tx) => {
    if (answerSource) {
      const { sessionId, messageId } = answerSource;
      // Deleting a project locks page order before detaching its sessions.
      // Use the same order here, even for a save to the Workspace root.
      await lockNoteOrder(tx, userId);
      // 版の切り替えと同じロック。待ち終えてから表示中の回答を確認し、先に保存した端末の結果も読み直す。
      if (!await lockSession(tx, sessionId, userId)) throw new NoteValidationError(msg("Session not found."), 404);
      const answer = await tx.message.findFirst({
        where: { id: messageId, sessionId, role: "ASSISTANT", active: true }, select: { content: true, activity: true },
      });
      if (!answer) throw new NoteValidationError(msg("Message not found."), 404);
      const saved = await tx.notePage.findFirst({
        where: { answerSource: { messageId }, userId, deletedAt: null, kind: "note" }, select: PAGE_FULL_SELECT,
      });
      if (saved) return { page: serializePageRow(saved), created: false };
      content = cleanSavedAnswer(content, answer);
    }
    const resolvedProjectId = await placementProject(tx, userId, parentId, requestedProjectId);
    await claimCover(tx, content.cover, userId);
    await claimCover(tx, content.icon, userId, "icon");
    await claimNoteFiles(tx, content.blocks, userId);
    await assertNoteWhiteboardsOwner(tx, content.blocks, userId);
    const page = await tx.notePage.create({
      data: {
        ...(id ? { id } : {}), userId, parentId, projectId: resolvedProjectId, title: content.title, icon: content.icon, cover: content.cover, coverPosition: content.coverPosition,
        blocks: content.blocks as unknown as Prisma.InputJsonValue, ...(ai ? { aiUpdatedAt: new Date() } : {}),
      },
      select: PAGE_FULL_SELECT,
    });
    if (answerSource) {
      const { messageId } = answerSource;
      // 元のページがゴミ箱にあれば参照だけを付け替える。作成と同じトランザクションで確定する。
      await tx.savedAnswerPage.upsert({
        where: { messageId }, create: { messageId, pageId: page.id }, update: { pageId: page.id },
      });
    }
    return { page: serializePageRow(page), created: true };
  });
}

// 親の移動・ゴミ箱と同時に作られても、ゴミ箱の親の下に作らない。種類が違うページの下にも作れる（ノートの下のホワイトボードなど）。
async function parentProject(tx: Prisma.TransactionClient, userId: string, parentId: string) {
  await lockNoteOrder(tx, userId);
  return (await resolveParent(tx, userId, null, parentId)).projectId;
}

// 作るページのプロジェクト。親があれば親のもの。なければ指定した統一プロジェクト（本人のものでなければ 404）。
// プロジェクトの行は FOR KEY SHARE で押さえ、同時に消されても作ったページの projectId が消えたプロジェクトを指さないようにする
// （削除は作成の確定を待ってから、作ったページも外部キーの SetNull で「プロジェクトなし」に戻す）。
export async function placementProject(tx: Prisma.TransactionClient, userId: string, parentId: string | null, projectId: string | null) {
  if (parentId) return parentProject(tx, userId, parentId);
  if (!projectId) return null;
  return lockOwnedProject(tx, userId, projectId);
}

// ホワイトボード・スライドを作る。ページの行（blocks は空配列）と本体（NoteCanvas）を同じトランザクションで作る。
// data を省略すると空の本体。戻り値は作ったページの行と、その本体。
// ai は AI が作った本体（画成図）。ページの「AI の内容を報告」の目印（aiUpdatedAt）を付ける。
// id は AI の 1 回きりの生成が要求から決めたページの ID（page-ai/one-shot.ts。同じ要求の再送は主キーの重複で失敗する）。
export async function createCanvasPage(
  userId: string, kind: CanvasKind, input: CanvasPageInput,
  { parentId = null, groupId = null, projectId = null, ai = false, id }: CreatePlacement & { ai?: boolean; id?: string } = {},
) {
  assertCoverOwner(input.icon, userId, "icon");
  assertCanvasFilesOwner(input, userId);
  const data = input.data ?? emptyCanvasData(kind);
  const canvas = prepareCanvas(kind, data, input.size ?? new TextEncoder().encode(JSON.stringify(data)).byteLength, input.filePaths);
  const requestedProjectId = projectId ?? groupId;
  const page = await prisma.$transaction(async (tx) => {
    const resolvedProjectId = await placementProject(tx, userId, parentId, requestedProjectId);
    await claimCover(tx, input.icon, userId, "icon");
    await claimStoredFiles(tx, input.filePaths, userId);
    const created = await tx.notePage.create({
      data: {
        ...(id ? { id } : {}), userId, kind, parentId, projectId: resolvedProjectId, title: input.title, icon: input.icon, cover: null, coverPosition: null, blocks: [],
        ...(ai ? { aiUpdatedAt: new Date() } : {}),
      },
      select: PAGE_FULL_SELECT,
    });
    await writeCanvas(tx, created.id, canvas);
    return serializePageRow(created);
  });
  return { page, data };
}
