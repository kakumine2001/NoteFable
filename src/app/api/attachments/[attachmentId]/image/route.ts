import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getStoredImageReadGrant, readStoredImage, storedImageRedirect } from "@/lib/storage";
import { msg } from "@/lib/i18n/translate";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ attachmentId: string }>;
};

export async function GET(_request: Request, context: RouteContext) {
  // 添付画像を返す前に、画像が現在の匿名ユーザーのセッションに紐づくか確認する。
  // ファイルパスを URL に直接出さず、この API を通すことでアクセス制御とキャッシュ設定をまとめる。
  // 現在アクセスしている匿名ユーザー。添付の所有者確認に使う。
  const user = await getOrCreateUser();
  // URL の [attachmentId] パラメータ。
  const { attachmentId } = await context.params;

  // 添付 ID だけでなく、message -> session -> userId までたどって所有者を確認する。
  const attachment = await prisma.attachment.findFirst({
    where: {
      id: attachmentId,
      message: {
        session: {
          userId: user.id,
        },
      },
      imageStoragePath: { not: null },
    },
    select: {
      mimeType: true,
      imageStoragePath: true,
    },
  });

  if (!attachment?.imageStoragePath) {
    return NextResponse.json({ error: msg("Attachment not found.") }, { status: 404 });
  }

  try {
    // 所有者を確かめたあとだけ、その 1 枚を読める短い期限の URL へ転送する（ブラウザのキャッシュにだけ少しの間残す）。
    const grant = await getStoredImageReadGrant(attachment.imageStoragePath);
    if (grant) return storedImageRedirect(grant);
    // DB に保存された相対パスを使って、実ファイルを保存領域から読む。
    const image = await readStoredImage(attachment.imageStoragePath);

    return new Response(image, {
      headers: {
        // 保存時の MIME type で返し、ブラウザが画像として扱えるようにする。
        "Content-Type": attachment.mimeType,
        // 匿名ユーザーごとの private な画像なので、共有キャッシュには載せない。
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch {
    return NextResponse.json({ error: msg("Attachment file not found.") }, { status: 404 });
  }
}
