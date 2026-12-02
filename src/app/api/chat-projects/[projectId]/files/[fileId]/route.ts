import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { projectError, readProjectSummary } from "@/lib/chat-project-api";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { safeFileName } from "@/lib/note-file-keys";
import { prisma } from "@/lib/prisma";
import { getStoredImageReadUrl, readStoredImage } from "@/lib/storage";
import { discardStoredFiles } from "@/lib/stored-files";
import { msg } from "@/lib/i18n/translate";

export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string; fileId: string }> };

export async function GET(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { projectId, fileId } = await context.params;
    const file = await prisma.chatProjectFile.findFirst({
      where: { id: fileId, projectId, project: { userId: user.id } },
      select: { filename: true, mimeType: true, storagePath: true },
    });
    if (!file?.storagePath) return NextResponse.json({ error: msg("File not found.") }, { status: 404 });

    const isImage = isSupportedImageMimeType(file.mimeType);
    if (isImage) {
      const signed = await getStoredImageReadUrl(file.storagePath);
      if (signed) {
        return NextResponse.redirect(signed, { status: 307, headers: { "Cache-Control": "private, no-store" } });
      }
    }

    let data: Buffer;
    try {
      data = await readStoredImage(file.storagePath);
    } catch {
      return NextResponse.json({ error: msg("File not found.") }, { status: 404 });
    }
    const name = safeFileName(file.filename) || "file";
    return new Response(new Uint8Array(data), {
      headers: {
        "Content-Type": file.mimeType || "application/octet-stream",
        "Content-Disposition": `${isImage ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  } catch (error) { return projectError(error); }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { projectId, fileId } = await context.params;
    const deleted = await prisma.$transaction(async (tx) => {
      const file = await tx.chatProjectFile.findFirst({
        where: { id: fileId, projectId, project: { userId: user.id } },
        select: { id: true, storagePath: true },
      });
      if (!file) return null;
      await tx.chatProjectFile.delete({ where: { id: file.id } });
      await tx.chatProject.updateMany({ where: { id: projectId, userId: user.id }, data: { updatedAt: new Date() } });
      const summary = await readProjectSummary(tx, user.id, projectId);
      return { storagePath: file.storagePath, summary };
    });
    if (!deleted) return NextResponse.json({ error: msg("File not found.") }, { status: 404 });
    if (deleted.storagePath) await discardStoredFiles([deleted.storagePath]);
    return NextResponse.json({ ok: true, project: deleted.summary });
  } catch (error) { return projectError(error); }
}
