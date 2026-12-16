import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { readOwnedPage } from "@/lib/canvas-store";
import { fmt, msg } from "@/lib/i18n/translate";
import { noteApiError } from "@/lib/note-api";
import { MAX_NOTE_TITLE, MAX_PAGE_VERSION, NoteValidationError } from "@/lib/note-document";
import { scheduleNoteEmbeddingSync } from "@/lib/note-embeddings";
import { readSmallJson } from "@/lib/note-groups";
import { prisma } from "@/lib/prisma";

type Context = { params: Promise<{ pageId: string }> };

// サイドバーから開いていないページ（またはネイティブでフラッシュ済みのページ）のタイトルを変える。
// タイトルは自動保存の PATCH にも含まれるため、version を 1 つ進めて別タブの古い保存と競合させる（icon/route.ts と同じ）。
export async function PUT(request: Request, context: Context) {
  try {
    const { title, version } = await readSmallJson(request);
    if (typeof title !== "string" || title.length > MAX_NOTE_TITLE) {
      throw new NoteValidationError(fmt("Page title must be at most {max} characters.", { max: MAX_NOTE_TITLE }));
    }
    if (!Number.isSafeInteger(version) || Number(version) < 0 || Number(version) > MAX_PAGE_VERSION) {
      throw new NoteValidationError(msg("A valid page version is required."));
    }
    const normalized = title.replace(/\r?\n/g, " ").trim() || "Untitled";
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const updated = await prisma.notePage.updateMany({
      where: { id: pageId, userId: user.id, version: version as number, deletedAt: null },
      data: { title: normalized, version: { increment: 1 } },
    });
    // ホワイトボード・スライドも 1 本の SQL（LEFT JOIN）で同一スナップショットから原子的に読む。
    const page = await readOwnedPage(user.id, pageId);
    if (!page) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
    if (!updated.count) {
      return NextResponse.json({ error: msg("This page was changed in another tab."), page }, { status: 409 });
    }
    scheduleNoteEmbeddingSync(user.id, [pageId]);
    return NextResponse.json({ page });
  } catch (error) {
    return noteApiError(error);
  }
}
