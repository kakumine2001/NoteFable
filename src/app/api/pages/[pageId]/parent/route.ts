import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { noteApiError } from "@/lib/note-api";
import { NoteValidationError } from "@/lib/note-document";
import { readSmallJson } from "@/lib/note-groups";
import { lockNoteOrder, PAGE_SUMMARY_SELECT, resolveParent, serializePageRow, setPageMeta, setSubtreeGroup } from "@/lib/note-tree-server";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

type Context = { params: Promise<{ pageId: string }> };

// ページを別のページの中へ移す（Notion の「Move to」でページを選ぶ）。null で最上位へ戻す（プロジェクトはそのまま）。
// 子孫も一緒に動き、プロジェクトは新しい親と同じになる。本文の版は変えない。
export async function PUT(request: Request, context: Context) {
  try {
    const { parentId } = await readSmallJson(request);
    if (parentId !== null && (typeof parentId !== "string" || !parentId || parentId.length > 64)) throw new NoteValidationError("parentId must be a note ID or null.");
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const pages = await prisma.$transaction(async (tx) => {
      await lockNoteOrder(tx, user.id);
      const page = await tx.notePage.findFirst({ where: { id: pageId, userId: user.id, deletedAt: null }, select: { projectId: true } });
      if (!page) throw new NoteValidationError(msg("Page not found."), 404);
      const projectId = parentId === null ? page.projectId : (await resolveParent(tx, user.id, pageId, parentId)).projectId;
      await setPageMeta(tx, user.id, pageId, { parentId });
      const ids = await setSubtreeGroup(tx, user.id, pageId, projectId);
      const rows = await tx.notePage.findMany({ where: { id: { in: ids }, userId: user.id, deletedAt: null }, select: PAGE_SUMMARY_SELECT });
      return rows.map((row) => serializePageRow(row));
    });
    return NextResponse.json({ pages });
  } catch (error) { return noteApiError(error); }
}
