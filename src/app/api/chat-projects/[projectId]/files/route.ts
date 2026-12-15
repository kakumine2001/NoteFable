import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { lockProjectFiles, projectError, readProjectSummary } from "@/lib/chat-project-api";
import { newProjectFilePath, prepareProjectFile } from "@/lib/chat-project-files";
import { MAX_PROJECT_FILES, MAX_PROJECT_FILE_BYTES } from "@/lib/chat-project-meta";
import { NoteValidationError } from "@/lib/note-document";
import { readLimitedBody } from "@/lib/note-upload";
import { prisma } from "@/lib/prisma";
import { discardStoredFiles, scheduleStorageMaintenance, storeFile } from "@/lib/stored-files";
import { fmt, msg } from "@/lib/i18n/translate";

export const runtime = "nodejs";

type Context = { params: Promise<{ projectId: string }> };
const MAX_UPLOAD_BODY_BYTES = MAX_PROJECT_FILE_BYTES + 64 * 1024;

export async function POST(request: Request, context: Context) {
  let uncommittedPath: string | null = null;
  try {
    const tooLarge = () => NextResponse.json({ error: msg("Files must be 4 MB or smaller.") }, { status: 413 });
    if (Number(request.headers.get("content-length") ?? 0) > MAX_UPLOAD_BODY_BYTES) return tooLarge();
    const body = await readLimitedBody(request, MAX_UPLOAD_BODY_BYTES);
    if (!body) return tooLarge();
    let entries: [string, FormDataEntryValue][];
    try {
      const form = await new Response(body, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } }).formData();
      entries = [...form.entries()];
    } catch {
      return NextResponse.json({ error: msg("Invalid upload.") }, { status: 400 });
    }
    const file = entries.length === 1 && entries[0][0] === "file" ? entries[0][1] : null;
    if (!(file instanceof File)) return NextResponse.json({ error: msg("Choose one file to upload.") }, { status: 400 });
    if (file.size > MAX_PROJECT_FILE_BYTES) return tooLarge();

    const user = await getOrCreateUser();
    const { projectId } = await context.params;
    const owned = await prisma.chatProject.findFirst({
      where: { id: projectId, userId: user.id },
      select: { id: true, _count: { select: { files: true } } },
    });
    if (!owned) return NextResponse.json({ error: msg("Project not found.") }, { status: 404 });
    if (owned._count.files >= MAX_PROJECT_FILES) {
      return NextResponse.json({ error: fmt("Projects can have at most {max} files.", { max: MAX_PROJECT_FILES }) }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const prepared = await prepareProjectFile(buffer, file.name, file.type);

    const storagePath = newProjectFilePath(user.id, prepared.extension);
    await storeFile(user, { path: storagePath, kind: "PROJECT_FILE", buffer, mimeType: prepared.mimeType }, { held: true });
    uncommittedPath = storagePath;

    const result = await prisma.$transaction(async (tx) => {
      await lockProjectFiles(tx, projectId);
      const project = await tx.chatProject.findFirst({ where: { id: projectId, userId: user.id }, select: { id: true } });
      if (!project) throw new NoteValidationError(msg("Project not found."), 404);
      const count = await tx.chatProjectFile.count({ where: { projectId } });
      if (count >= MAX_PROJECT_FILES) {
        throw new NoteValidationError(fmt("Projects can have at most {max} files.", { max: MAX_PROJECT_FILES }), 400);
      }
      const created = await tx.chatProjectFile.create({
        data: {
          projectId,
          filename: prepared.filename,
          mimeType: prepared.mimeType,
          size: buffer.byteLength,
          extractedText: prepared.extractedText,
          storagePath,
          position: count,
        },
        select: { id: true, filename: true, mimeType: true, size: true, extractedText: true, createdAt: true },
      });
      await tx.chatProject.updateMany({ where: { id: projectId, userId: user.id }, data: { updatedAt: new Date() } });
      const summary = await readProjectSummary(tx, user.id, projectId);
      // コールバックを抜けた後の例外は COMMIT の応答消失かもしれない。以後の片付けは参照を調べる巡回に任せる。
      uncommittedPath = null;
      return { created, summary };
    });

    scheduleStorageMaintenance();
    return NextResponse.json({
      file: {
        id: result.created.id,
        filename: result.created.filename,
        mimeType: result.created.mimeType,
        size: result.created.size,
        hasText: Boolean(result.created.extractedText?.trim()),
        isImage: result.created.mimeType.startsWith("image/"),
        createdAt: result.created.createdAt.toISOString(),
      },
      project: result.summary,
    }, { status: 201 });
  } catch (error) {
    if (uncommittedPath) await discardStoredFiles([uncommittedPath]).catch(() => {});
    return projectError(error);
  }
}
