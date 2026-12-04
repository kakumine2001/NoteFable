import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import { getOrCreateUser } from "@/lib/auth";
import { lockUserProjects, PROJECT_ORDER_BY } from "@/lib/chat-project-api";
import { reorderedIds } from "@/lib/list-order";
import { NoteValidationError } from "@/lib/note-document";
import { readSmallJson } from "@/lib/note-groups";
import { databaseSchema, prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

// 統一プロジェクトの並び替え。チャット側・ワークスペース側どちらからも同じ順序（pinned + position）を使う。
// updatedAt を動かさないよう生の SQL で position（とピン留め境目をまたいだ場合の pinned）だけを書き換える。
export async function POST(request: Request) {
  try {
    const body = await readSmallJson(request);
    if (
      typeof body.id !== "string" ||
      typeof body.targetId !== "string" ||
      !body.id ||
      !body.targetId ||
      body.id.length > 100 ||
      body.targetId.length > 100 ||
      typeof body.after !== "boolean"
    ) {
      throw new NoteValidationError(msg("Invalid move."));
    }
    const user = await getOrCreateUser();
    const move = { id: body.id, targetId: body.targetId, after: body.after };
    const items = await prisma.$transaction(async (tx) => {
      await lockUserProjects(tx, user.id);
      const rows = await tx.chatProject.findMany({
        where: { userId: user.id },
        orderBy: PROJECT_ORDER_BY,
        select: { id: true, position: true, pinned: true },
      });
      const source = rows.find((row) => row.id === move.id);
      const target = rows.find((row) => row.id === move.targetId);
      if (!source || !target) throw new NoteValidationError(msg("Item not found."), 404);
      const ids = reorderedIds(rows.map((row) => row.id), move);
      const table = Prisma.raw(`"${databaseSchema}"."ChatProject"`);
      await tx.$executeRaw(Prisma.sql`
        UPDATE ${table} AS t
        SET "position" = ordering.pos
        FROM unnest(${ids}::text[]) WITH ORDINALITY AS ordering(id, pos)
        WHERE t."id" = ordering.id AND t."userId" = ${user.id}`);
      if (source.pinned !== target.pinned) {
        await tx.$executeRaw(Prisma.sql`
          UPDATE ${table}
          SET "pinned" = ${target.pinned}
          WHERE "id" = ${source.id} AND "userId" = ${user.id}`);
      }
      return ids.map((id, index) => ({
        id,
        position: index + 1,
        ...(id === source.id ? { pinned: target.pinned } : {}),
      }));
    });
    return NextResponse.json({ items });
  } catch (error) {
    if (error instanceof NoteValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Could not reorder projects", error);
    return NextResponse.json({ error: msg("Could not move the item. Please try again.") }, { status: 503 });
  }
}
