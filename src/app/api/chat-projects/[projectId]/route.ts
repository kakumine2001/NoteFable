import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { readSmallJson } from "@/lib/note-groups";
import { NoteValidationError } from "@/lib/note-document";
import {
  deleteUnifiedProject,
  projectError,
  readProjectSummary,
  validProjectColor,
  validProjectDescription,
  validProjectIcon,
  validProjectInstructions,
  validProjectName,
  validProjectNoteIds,
  validProjectPinned,
} from "@/lib/chat-project-api";
import { msg } from "@/lib/i18n/translate";

type Context = { params: Promise<{ projectId: string }> };
const NOT_FOUND = { error: msg("Project not found.") };

// プロジェクトホーム・設定画面用。ゴミ箱のページは含めず、手動参照（notes）は選んだ順、プロジェクト内ページ（pages）はワークスペース順で返す。
export async function GET(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { projectId } = await context.params;
    const project = await prisma.chatProject.findFirst({
      where: { id: projectId, userId: user.id },
      select: {
        id: true,
        name: true,
        position: true,
        description: true,
        icon: true,
        color: true,
        pinned: true,
        instructions: true,
        notes: {
          where: { note: { userId: user.id, deletedAt: null } },
          orderBy: [{ position: "asc" }, { createdAt: "asc" }],
          select: { note: { select: { id: true, kind: true, title: true, icon: true, projectId: true, updatedAt: true } } },
        },
        pages: {
          where: { userId: user.id, deletedAt: null },
          orderBy: [{ position: "asc" }, { createdAt: "desc" }, { id: "desc" }],
          select: { id: true, kind: true, title: true, icon: true, parentId: true, position: true, updatedAt: true },
        },
        files: {
          orderBy: [{ position: "asc" }, { createdAt: "asc" }],
          select: { id: true, filename: true, mimeType: true, size: true, extractedText: true, createdAt: true },
        },
      },
    });
    if (!project) return NextResponse.json(NOT_FOUND, { status: 404 });
    const files = Array.isArray(project.files)
      ? project.files.map((file) => ({
          id: file.id,
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.size,
          hasText: Boolean(file.extractedText?.trim()),
          isImage: file.mimeType.startsWith("image/"),
          createdAt: file.createdAt instanceof Date ? file.createdAt.toISOString() : String(file.createdAt),
        }))
      : [];
    const pages = Array.isArray(project.pages)
      ? project.pages.map((page) => ({
          id: page.id,
          ...(page.kind ? { kind: page.kind } : {}),
          title: page.title,
          icon: page.icon,
          parentId: page.parentId ?? null,
          position: page.position ?? 0,
          ...(page.updatedAt ? { updatedAt: page.updatedAt instanceof Date ? page.updatedAt.toISOString() : String(page.updatedAt) } : {}),
        }))
      : [];
    return NextResponse.json({
      project: {
        id: project.id,
        name: project.name,
        position: project.position ?? 0,
        description: project.description ?? null,
        icon: project.icon ?? null,
        color: project.color ?? null,
        pinned: Boolean(project.pinned),
        instructions: project.instructions,
        // 明示リンクはプロジェクト内のページに対しても有効（AI 文脈で優先的に先頭へ載る）。inProject でプロジェクト内所属を示す。
        notes: project.notes.map((row) => ({
          id: row.note.id,
          ...(row.note.kind ? { kind: row.note.kind } : {}),
          title: row.note.title,
          icon: row.note.icon,
          inProject: row.note.projectId === project.id,
          ...(row.note.updatedAt ? { updatedAt: row.note.updatedAt instanceof Date ? row.note.updatedAt.toISOString() : String(row.note.updatedAt) } : {}),
        })),
        pages,
        files,
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return projectError(error); }
}

// name / description / icon / color / pinned / instructions / noteIds のどれか（複数可）を更新する。
// noteIds は優先参照ページ（ChatProjectNote）の全置き換え。プロジェクト内・外を問わず、1 つでも自分の生きたページでなければ何も書き込まない。
export async function PATCH(request: Request, context: Context) {
  try {
    // 指示は最大 4000 文字で、JSON のエスケープ分を見込んで既定より大きく許可する。
    const body = await readSmallJson(request, 16384);
    const data: {
      name?: string;
      description?: string | null;
      icon?: string | null;
      color?: string | null;
      pinned?: boolean;
      instructions?: string | null;
    } = {};
    if ("name" in body) data.name = validProjectName(body.name);
    if ("description" in body) data.description = validProjectDescription(body.description);
    if ("icon" in body) data.icon = validProjectIcon(body.icon);
    if ("color" in body) data.color = validProjectColor(body.color);
    if ("pinned" in body) data.pinned = validProjectPinned(body.pinned);
    if ("instructions" in body) data.instructions = validProjectInstructions(body.instructions);
    const noteIds = "noteIds" in body ? validProjectNoteIds(body.noteIds) : undefined;
    if (!Object.keys(data).length && !noteIds) throw new NoteValidationError(msg("Nothing to update."));
    const user = await getOrCreateUser();
    const { projectId } = await context.params;
    const project = await prisma.$transaction(async tx => {
      // 同じプロジェクトへの置き換えが重なっても、削除と作成が入り交じらないようにする。
      if (noteIds) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${projectId}))`;
      if (!await tx.chatProject.findFirst({ where: { id: projectId, userId: user.id }, select: { id: true } })) throw new NoteValidationError(NOT_FOUND.error, 404);
      // 検証を書き込みより先に済ませて、失敗時に一部だけ保存されないようにする。
      if (noteIds?.length) {
        const live = await tx.notePage.findMany({
          where: { id: { in: noteIds }, userId: user.id, deletedAt: null },
          select: { id: true },
        });
        if (live.length !== noteIds.length) throw new NoteValidationError(msg("One or more of the selected pages could not be found."), 404);
      }
      if (Object.keys(data).length) await tx.chatProject.updateMany({ where: { id: projectId, userId: user.id }, data });
      if (noteIds) {
        await tx.chatProjectNote.deleteMany({ where: { projectId } });
        if (noteIds.length) {
          await tx.chatProjectNote.createMany({ data: noteIds.map((noteId, position) => ({ projectId, noteId, position })) });
        }
      }
      return readProjectSummary(tx, user.id, projectId);
    });
    return project ? NextResponse.json({ project }) : NextResponse.json(NOT_FOUND, { status: 404 });
  } catch (error) { return projectError(error); }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { projectId } = await context.params;
    const deleted = await deleteUnifiedProject(prisma, user.id, projectId);
    if (!deleted) return NextResponse.json(NOT_FOUND, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (error) { return projectError(error); }
}
