import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { lockOwnedProject } from "@/lib/chat-project-api";
import { noteApiError } from "@/lib/note-api";
import { NoteValidationError } from "@/lib/note-document";
import { readSmallJson } from "@/lib/note-groups";
import { lockNoteOrder, setPageMeta, setSubtreeGroup } from "@/lib/note-tree-server";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

type Context = { params: Promise<{ pageId: string }> };

// ページを統一プロジェクトへ移す（null で「プロジェクトなし」）。サブページだった場合は親から外れて最上位になる。
// 子孫も同じプロジェクトへ移り、重複する ChatProjectNote も取り除く。本文の版番号は変えない。
export async function PUT(request: Request, context: Context) {
  try {
    const body = await readSmallJson(request);
    const groupId = "groupId" in body ? body.groupId : ("projectId" in body ? body.projectId : undefined);
    if (groupId !== null && (typeof groupId !== "string" || !groupId || groupId.length > 64)) throw new NoteValidationError("groupId must be a group ID or null.");
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const ids = await prisma.$transaction(async (tx) => {
      await lockNoteOrder(tx, user.id);
      // 自分の統一プロジェクトだけを FOR KEY SHARE で押さえてから移す（同時削除との競合を防ぐ）。
      if (groupId !== null) await lockOwnedProject(tx, user.id, groupId, msg("Group not found."));
      if (!(await setPageMeta(tx, user.id, pageId, { parentId: null }))) return null;
      return setSubtreeGroup(tx, user.id, pageId, groupId);
    });
    return ids ? NextResponse.json({ id: pageId, groupId, projectId: groupId, parentId: null, ids }) : NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
  } catch (error) { return noteApiError(error); }
}
