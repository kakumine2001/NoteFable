import { prisma } from "@/lib/prisma";

// 新しいチャットを入れるプロジェクト（/api/chat と /api/images の projectId）。会話は最初の発言と一緒にサーバーで作るので、
// プロジェクトの「＋」やプロジェクトのページから始めた下書きは、最初の送信でこれを渡す。既存の会話への送信（sessionId あり）では読まない。
// POST /api/sessions と同じく、空でない文字列で、同じ利用者のプロジェクトであることを確かめる（他人の・無いプロジェクトには作らせない）。
// 指定なし（undefined・null）は null、確かめられたらその ID、形が違う・見つからないときは false（呼び出し側が 404 Project not found. にする）。
export async function newChatProjectId(value: unknown, userId: string): Promise<string | null | false> {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value) return false;
  const project = await prisma.chatProject.findFirst({ where: { id: value, userId }, select: { id: true } });
  return project ? project.id : false;
}
