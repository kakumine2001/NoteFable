import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { answerConversationUrl, answerToNoteContent, isStoredMessageId } from "@/lib/answer-export";
import { answerOrigin, readFromAnswer, savedAtFrom } from "@/lib/answer-export-server";
import { noteApiError } from "@/lib/note-api";
import { createOrReuseNotePage } from "@/lib/note-create";
import { readNoteRequest, validateNoteContent } from "@/lib/note-document";
import { scheduleNoteEmbeddingSync } from "@/lib/note-embeddings";
import { translatorForRequest } from "@/lib/page-kind-errors";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

// 回答の Markdown からノートを作る（Android / iOS の回答下の Save to page）。
// ブラウザは answerToNoteContent で作ったブロックを POST /api/pages に送る。App には同じ変換が無いので、ここで同じ関数を使って組み立てる。
// 本文は App が表示している回答そのもの（POST /api/pages と同じく、自分のノートに自分の文を入れるだけ）。
// 保存済みの ID なら本人の表示中の回答だけが対象。ID なし・仮 ID の旧アプリも会話の所有者は必ず確認する。
// body: { markdown, sessionId, messageId?, savedOn?: "YYYY-MM-DD" } → 201 { page }
export async function POST(request: Request) {
  try {
    const body = readFromAnswer(await readNoteRequest(request));
    const user = await getOrCreateUser();
    const session = await prisma.session.findFirst({
      where: { id: body.sessionId, userId: user.id },
      select: { title: true },
    });
    if (!session) return NextResponse.json({ error: msg("Session not found.") }, { status: 404 });
    const source = {
      conversationTitle: session.title,
      conversationUrl: answerConversationUrl(answerOrigin(request), body.sessionId, body.messageId),
      savedAt: savedAtFrom(body.savedOn),
    };
    const { title, blocks } = answerToNoteContent(body.markdown, source, translatorForRequest(request));
    const content = validateNoteContent({ title, icon: null, cover: null, coverPosition: null, blocks });
    const answerSource = body.messageId && isStoredMessageId(body.messageId)
      ? { sessionId: body.sessionId, messageId: body.messageId } : undefined;
    const { page, created } = await createOrReuseNotePage(user.id, content, { answerSource });
    if (created) scheduleNoteEmbeddingSync(user.id, [page.id]);
    return NextResponse.json({ page }, { status: 201 });
  } catch (error) { return noteApiError(error); }
}
