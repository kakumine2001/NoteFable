import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  StoredImageNotFoundError,
  getStoredImageReadGrant,
  openStoredImageStream,
  readStoredImage,
  storedImageRedirect,
} from "@/lib/storage";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { msg } from "@/lib/i18n/translate";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{ attachmentId: string }>;
};

export async function GET(request: Request, context: RouteContext) {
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
      createdAt: true,
      mimeType: true,
      imageStoragePath: true,
    },
  });

  const errorHeaders = { "Cache-Control": "private, no-store", Vary: "Cookie" };
  if (!attachment?.imageStoragePath) {
    return NextResponse.json({ error: msg("Attachment not found.") }, { status: 404, headers: errorHeaders });
  }

  try {
    const params = new URL(request.url).searchParams;
    const direct = params.get("direct") === "1";
    const recent = attachment.createdAt instanceof Date && Date.now() - attachment.createdAt.getTime() < 60_000;
    const fresh = recent || Boolean(params.get("retry"));
    if (!direct) {
      const grant = await getStoredImageReadGrant(attachment.imageStoragePath, { fresh });
      if (grant) return storedImageRedirect(grant, undefined, { noStore: fresh });
    }
    const image = direct
      ? await openStoredImageStream(attachment.imageStoragePath, request.signal)
      : await readStoredImage(attachment.imageStoragePath);

    return new Response(image, {
      headers: {
        "Content-Type": isSupportedImageMimeType(attachment.mimeType) ? attachment.mimeType : "application/octet-stream",
        "Cache-Control": direct || fresh ? "private, no-store" : "private, max-age=3600",
        Vary: "Cookie",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  } catch (error) {
    if (error instanceof StoredImageNotFoundError) {
      return NextResponse.json({ error: msg("Attachment file not found.") }, { status: 404, headers: errorHeaders });
    }
    return NextResponse.json({ error: msg("Attachment storage is unavailable.") }, { status: 503, headers: errorHeaders });
  }
}
