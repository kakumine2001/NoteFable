import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import { getOrCreateUser } from "@/lib/auth";
import { noteApiError } from "@/lib/note-api";
import { readSmallJson, validGroupName } from "@/lib/note-groups";
import { lockNoteOrder } from "@/lib/note-tree-server";
import { databaseSchema, prisma } from "@/lib/prisma";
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

// 移行期（Phase 1）の旧ワークスペース互換削除（既にインストール済みの Android / iOS ビルド保護用）。
// Web のワークスペース削除は正確な確認文とともに統一削除（DELETE /api/chat-projects/:id）を呼ぶ。
// 既存の Android・iOS アプリの確認文は Phase 2 まで「ページは残る」旨しか伝えないため、
// チャット側データ（会話・共通指示・ファイル・優先参照リンク）を持つプロジェクトを黙って消さないよう保護する：
// 1 つでもあればプロジェクト本体は残し、そのプロジェクト内のページだけを「プロジェクトなし」へ外す（メタデータのみの SQL 更新）。
// チャット側データが何もないときだけプロジェクト行を削除する。Phase 2 のネイティブ統合確認 UI で廃止予定。
export async function DELETE(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { groupId } = await context.params;
    const found = await prisma.$transaction(async (tx) => {
      await lockNoteOrder(tx, user.id);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${groupId}))`;
      const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT "id" FROM ${Prisma.raw(`"${databaseSchema}"."ChatProject"`)}
        WHERE "id" = ${groupId} AND "userId" = ${user.id}
        FOR UPDATE`);
      if (!locked.length) return false;
      const project = await tx.chatProject.findFirst({
        where: { id: groupId, userId: user.id },
        select: {
          instructions: true,
          _count: { select: { sessions: true, files: true, notes: true } },
        },
      });
      if (!project) return false;
      const hasChatData =
        project.instructions !== null ||
        project._count.sessions > 0 ||
        project._count.files > 0 ||
        project._count.notes > 0;
      if (hasChatData) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE ${Prisma.raw(`"${databaseSchema}"."NotePage"`)}
          SET "projectId" = NULL
          WHERE "userId" = ${user.id} AND "projectId" = ${groupId}`);
        return true;
      }
      await tx.chatProject.deleteMany({ where: { id: groupId, userId: user.id } });
      return true;
    });
    return found ? NextResponse.json({ ok: true }) : notFound();
  } catch (error) { return noteApiError(error); }
}
