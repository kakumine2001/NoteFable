import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { deleteUnifiedProject } from "@/lib/chat-project-api";
import { noteApiError } from "@/lib/note-api";
import { readSmallJson, validGroupName } from "@/lib/note-groups";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

type Context = { params: Promise<{ groupId: string }> };

const notFound = () => NextResponse.json({ error: msg("Group not found.") }, { status: 404 });

// 旧ワークスペース互換：統一プロジェクト（ChatProject）の名前を変える。
export async function PATCH(request: Request, context: Context) {
  try {
    const name = validGroupName((await readSmallJson(request)).name);
    const user = await getOrCreateUser();
    const { groupId } = await context.params;
    const result = await prisma.chatProject.updateMany({ where: { id: groupId, userId: user.id }, data: { name } });
    return result.count ? NextResponse.json({ group: { id: groupId, name } }) : notFound();
  } catch (error) { return noteApiError(error); }
}

// 旧ワークスペース互換：統一プロジェクトを削除する（会話とページは SetNull で残り、アップロード済みファイルは既存の猶予回収へ回す）。
export async function DELETE(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { groupId } = await context.params;
    const deleted = await deleteUnifiedProject(prisma, user.id, groupId);
    return deleted ? NextResponse.json({ ok: true }) : notFound();
  } catch (error) { return noteApiError(error); }
}
