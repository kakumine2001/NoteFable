import { NextResponse } from "next/server";
import { readAnswerSource } from "@/lib/answer-export-server";
import { getOrCreateUser } from "@/lib/auth";
import { CANVAS_TOO_LARGE, MAX_CANVAS_REQUEST_BYTES, validateCanvasPage } from "@/lib/canvas-document";
import { readOwnedPage } from "@/lib/canvas-store";
import { PROJECT_ORDER_BY } from "@/lib/chat-project-api";
import { noteApiError } from "@/lib/note-api";
import { createCanvasPage, createOrReuseNotePage } from "@/lib/note-create";
import { NoteValidationError, readNoteRequest, topLevelJsonFields, validateNoteContent } from "@/lib/note-document";
import { scheduleNoteEmbeddingSync } from "@/lib/note-embeddings";
import { isClientRequestId } from "@/lib/page-ai/ids";
import { isCanvasKind, isPageKind, PAGE_KIND_FEATURES } from "@/lib/page-kinds";
import { CHAT_RECENT_COUNT } from "@/types/notes";
import { PAGE_SUMMARY_SELECT, serializePageRow } from "@/lib/note-tree-server";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

const INCLUDE_PAGE_ID = /^[A-Za-z0-9_-]{1,120}$/;

export async function GET(request: Request) {
  try {
    const user = await getOrCreateUser();
    const params = new URL(request.url).searchParams;
    if (params.get("recent") === "1") {
      const pages = await prisma.notePage.findMany({
        where: { userId: user.id, deletedAt: null },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: CHAT_RECENT_COUNT,
        select: { id: true, kind: true, title: true, icon: true, cover: true, coverPosition: true, updatedAt: true },
      });
      return NextResponse.json({ pages }, { headers: { "Cache-Control": "no-store" } });
    }
    const rawInclude = params.get("include");
    const hasInclude = rawInclude !== null && rawInclude !== "";
    const includeId = hasInclude && INCLUDE_PAGE_ID.test(rawInclude) ? rawInclude : null;
    const [rawPages, groups, includedPage] = await Promise.all([
      prisma.notePage.findMany({
        where: { userId: user.id, deletedAt: null }, orderBy: [{ position: "asc" }, { createdAt: "desc" }, { id: "desc" }],
        select: PAGE_SUMMARY_SELECT,
      }),
      prisma.chatProject.findMany({
        where: { userId: user.id },
        orderBy: PROJECT_ORDER_BY,
        select: { id: true, name: true, position: true },
      }),
      // 同梱ページの読み込み失敗で一覧まで失敗させない：page: null で返し、クライアントは GET /api/pages/:id で読み直す。
      includeId
        ? readOwnedPage(user.id, includeId).catch((error: unknown) => {
            console.error("Could not read the page included with the page list", error);
            return null;
          })
        : Promise.resolve(null),
    ]);
    const pages = rawPages.map((row) => serializePageRow(row));
    // kinds は種類ごとに使える機能の表（PAGE_KIND_FEATURES）。Android / iOS はこれで分区・新規作成のメニュー・ページのメニューを決める
    // （網頁は同じ表を直接読む）。サーバーを更新すれば、アプリを出し直さなくても開関が三端そろって切り替わる。
    if (!hasInclude) {
      return NextResponse.json({ pages, groups, kinds: PAGE_KIND_FEATURES }, { headers: { "Cache-Control": "no-store" } });
    }
    return NextResponse.json({ pages, groups, kinds: PAGE_KIND_FEATURES, page: includedPage }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return noteApiError(error); }
}

// 本文に加えて parentId（省略・null は最上位）、groupId / projectId（省略・null はプロジェクトなし）と kind（省略は note）を受け取る。
// 親を指定するとそのページのサブページになり、プロジェクトは親に従う（groupId / projectId は見ない）。親がなければ統一プロジェクトの最上位。
// kind が whiteboard / slides のときは { kind, title, icon, data? }（data を省略すると空の本体）。種類の違うページの下にも作れる。
export async function POST(request: Request) {
  try {
    // ノートの本文は validateNoteContent が 1 MiB で抑える。ホワイトボード・スライドは本体の上限（2 MB）まで読む。
    // それも超えた本文は最後まで読まないので、読めた先頭の最上位の kind で種類を見分け、種類に合った文で断る。
    // kind が切れた先にあるときは、本体（data）があって本文（blocks）がなければホワイトボード・スライドとみなす。
    const raw = await readNoteRequest(request, MAX_CANVAS_REQUEST_BYTES, (head) => {
      const { keys, strings } = topLevelJsonFields(head);
      const canvas = strings.has("kind") ? isCanvasKind(strings.get("kind")) : keys.has("data") && !keys.has("blocks");
      return canvas ? CANVAS_TOO_LARGE : msg("Note content exceeds 1 MiB.");
    });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new NoteValidationError(msg("Invalid JSON request."));
    // 再送用の ID はノート本文の 1 MiB に含めない。
    const { clientRequestId, ...body } = raw as Record<string, unknown>;
    if (clientRequestId !== undefined && !isClientRequestId(clientRequestId)) throw new NoteValidationError(msg("Invalid JSON request."));
    const rawKind = body.kind ?? "note";
    if (!isPageKind(rawKind)) throw new NoteValidationError(msg("Unknown page kind."));
    const parentId = body.parentId ?? null;
    if (parentId !== null && (typeof parentId !== "string" || !parentId || parentId.length > 64)) throw new NoteValidationError("parentId must be a note ID or null.");
    const answerSource = readAnswerSource(body.answerSource);
    const groupId = body.groupId !== undefined ? body.groupId : (body.projectId ?? null);
    if (groupId !== null && (typeof groupId !== "string" || !groupId || groupId.length > 64)) throw new NoteValidationError(msg("Project not found."));
    if (isCanvasKind(rawKind)) {
      if (answerSource) throw new NoteValidationError(msg("Invalid JSON request."));
      const input = validateCanvasPage(rawKind, body);
      const user = await getOrCreateUser();
      const { page, data, created } = await createCanvasPage(user.id, rawKind, input, { parentId, groupId, clientRequestId });
      if (created) scheduleNoteEmbeddingSync(user.id, [page.id]);
      return NextResponse.json({ page: { ...page, data } }, { status: 201 });
    }
    const content = validateNoteContent(body);
    const user = await getOrCreateUser();
    const { page, created } = await createOrReuseNotePage(user.id, content, { parentId, groupId, answerSource, clientRequestId });
    if (created) scheduleNoteEmbeddingSync(user.id, [page.id]);
    return NextResponse.json({ page }, { status: 201 });
  } catch (error) { return noteApiError(error); }
}
