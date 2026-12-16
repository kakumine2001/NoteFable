import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { noteApiError } from "@/lib/note-api";
import { schedulePurgeExpiredNotes, toTrashItem, trashCutoff } from "@/lib/note-trash";
import { lockNoteOrder } from "@/lib/note-tree-server";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

// ゴミ箱の一覧（捨てた新しい順）。一覧の条件自体が期限内の行だけに絞っているため、期限切れの完全削除は応答後（after）に回す。
export async function GET() {
  try {
    const user = await getOrCreateUser();
    const rows = await prisma.notePage.findMany({
      where: { userId: user.id, deletedAt: { gte: trashCutoff() } },
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      select: { id: true, kind: true, title: true, icon: true, deletedAt: true, parent: { select: { deletedAt: true } } },
    });
    schedulePurgeExpiredNotes(user.id);
    // 親と一緒にゴミ箱へ入ったサブページは出さない（親を戻すと一緒に戻る）。
    const roots = rows.filter((row) => row.parent?.deletedAt?.getTime() !== row.deletedAt!.getTime());
    return NextResponse.json({ pages: roots.map((row) => toTrashItem({ id: row.id, kind: row.kind, title: row.title, icon: row.icon, deletedAt: row.deletedAt! })) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return noteApiError(error); }
}

// ゴミ箱を空にする：ゴミ箱のノートを完全に削除する（元に戻せない）。
// before（ISO 時刻）を付けると、その時刻までに捨てたものだけを消す。画面に見せた一覧の後で別のタブが捨てたノートを、見せないまま消さないため。
export async function DELETE(request: Request) {
  try {
    const before = new URL(request.url).searchParams.get("before");
    const cutoff = before === null ? null : new Date(before);
    if (cutoff && Number.isNaN(cutoff.getTime())) return NextResponse.json({ error: msg("Invalid time.") }, { status: 400 });
    const user = await getOrCreateUser();
    const result = await prisma.$transaction(async (tx) => {
      await lockNoteOrder(tx, user.id);
      return tx.notePage.deleteMany({ where: { userId: user.id, deletedAt: cutoff ? { lte: cutoff } : { not: null } } });
    });
    return NextResponse.json({ ok: true, count: result.count });
  } catch (error) { return noteApiError(error); }
}
