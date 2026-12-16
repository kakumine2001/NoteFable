import { NextResponse } from "next/server";
import { Prisma } from "@/generated/prisma/client";
import { NoteValidationError } from "@/lib/note-document";
import { lockNoteOrder } from "@/lib/note-order-lock";
import { MAX_GROUP_NAME, MAX_NOTE_GROUPS } from "@/lib/note-groups";
import { DATABASE_SCHEMA } from "@/lib/database-url";
import { StorageLimitError, STORAGE_LIMIT_CODE } from "@/lib/usage-plans";
import {
  DEFAULT_PROJECT_COLOR,
  DEFAULT_PROJECT_ICON,
  isProjectColorKey,
  isProjectIconKey,
  MAX_PROJECT_DESCRIPTION,
  MAX_PROJECT_FILES,
  type ProjectColorKey,
  type ProjectIconKey,
} from "@/lib/chat-project-meta";
import { MAX_PROJECT_INSTRUCTIONS, MAX_PROJECT_NOTES, type ChatProjectSummary } from "@/types/chat";
import { msg, fmt } from "@/lib/i18n/translate";

export { MAX_PROJECT_INSTRUCTIONS, MAX_PROJECT_NOTES, MAX_PROJECT_DESCRIPTION, MAX_PROJECT_FILES };
// チャットとワークスペース共通の 1 ユーザーあたりプロジェクト上限。移行で既存行が超える場合は削らず保持し、新規作成時だけ抑える。
export const MAX_PROJECTS = MAX_NOTE_GROUPS;

// チャット・ワークスペース共通の並び順（ピン留めを先頭に、手動順 position 昇順、同値は作成順）。
export const PROJECT_ORDER_BY: Prisma.ChatProjectOrderByWithRelationInput[] = [
  { pinned: "desc" },
  { position: "asc" },
  { createdAt: "asc" },
  { id: "asc" },
];

export function validProjectName(value: unknown) {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!name) throw new NoteValidationError(msg("Enter a project name."));
  if (name.length > MAX_GROUP_NAME) throw new NoteValidationError(fmt("Project names can have at most {max} characters.", { max: MAX_GROUP_NAME }));
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new NoteValidationError(msg("Project names cannot contain control characters."));
  return name;
}

export function validProjectDescription(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new NoteValidationError(msg("Description must be text."));
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length > MAX_PROJECT_DESCRIPTION) {
    throw new NoteValidationError(fmt("Description can have at most {max} characters.", { max: MAX_PROJECT_DESCRIPTION }));
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new NoteValidationError(msg("Description cannot contain control characters."));
  return text || null;
}

export function validProjectIcon(value: unknown): ProjectIconKey | null {
  if (value === null || value === undefined || value === "") return null;
  if (!isProjectIconKey(value)) throw new NoteValidationError(msg("Choose a valid project icon."));
  return value === DEFAULT_PROJECT_ICON ? null : value;
}

export function validProjectColor(value: unknown): ProjectColorKey | null {
  if (value === null || value === undefined || value === "") return null;
  if (!isProjectColorKey(value)) throw new NoteValidationError(msg("Choose a valid project color."));
  return value === DEFAULT_PROJECT_COLOR ? null : value;
}

export function validProjectPinned(value: unknown): boolean {
  if (typeof value !== "boolean") throw new NoteValidationError(msg("Pinned must be true or false."));
  return value;
}

// 共通指示。前後の空白を落とし、空文字と null は「指示なし」(null) として扱う。改行とタブ以外の制御文字は受け付けない。
export function validProjectInstructions(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new NoteValidationError(msg("Instructions must be text."));
  const text = value.replace(/\r\n?/g, "\n").trim();
  if (text.length > MAX_PROJECT_INSTRUCTIONS) throw new NoteValidationError(fmt("Instructions can have at most {max} characters.", { max: MAX_PROJECT_INSTRUCTIONS }));
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new NoteValidationError(msg("Instructions cannot contain control characters."));
  return text || null;
}

// 参照ノートの ID 一覧（全置き換え）。重複と上限超えは受け付けない。存在と所有は呼び出し側が DB で確かめる。
export function validProjectNoteIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new NoteValidationError("noteIds must be a list of note IDs.");
  if (value.length > MAX_PROJECT_NOTES) throw new NoteValidationError(fmt("A project can have at most {max} reference pages.", { max: MAX_PROJECT_NOTES }));
  const ids = value.map(id => typeof id === "string" ? id.trim() : "");
  if (ids.some(id => !id || id.length > 100)) throw new NoteValidationError("noteIds must be a list of note IDs.");
  if (new Set(ids).size !== ids.length) throw new NoteValidationError(msg("Each page can be chosen only once."));
  return ids;
}

type ProjectDb = Pick<Prisma.TransactionClient, "chatProject">;
type ProjectTxDb = Pick<Prisma.TransactionClient, "chatProject" | "chatProjectFile" | "storedFile" | "$executeRaw">;
type ProjectRootDb = {
  $transaction: <T>(work: (tx: ProjectTxDb) => Promise<T>) => Promise<T>;
};

// ゴミ箱のページは数えない。指示の本文は一覧に載せないので、有無は null かどうかで見る（保存時に空文字は null にしている）。
// notes は最大 5 件だけなので projectId も取得し、プロジェクト内ページと重複しない knowledgeCount（ファイル + 一意なページ数）を正確に返す。
const COUNT_LIVE_KNOWLEDGE = {
  _count: {
    select: {
      notes: { where: { note: { deletedAt: null } } },
      pages: { where: { deletedAt: null } },
      files: true,
    },
  },
  notes: {
    where: { note: { deletedAt: null } },
    select: { note: { select: { projectId: true } } },
  },
} as const;

type SummaryRow = {
  id: string;
  name: string;
  position?: number;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  pinned?: boolean;
  updatedAt?: Date | string;
  notes?: { note: { projectId?: string | null } }[];
  _count: { notes: number; pages?: number; files?: number };
};

function toSummary(row: SummaryRow, hasInstructions: boolean): ChatProjectSummary {
  const updatedAt = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : typeof row.updatedAt === "string" ? row.updatedAt : undefined;
  const noteCount = row._count.notes;
  const pageCount = row._count.pages ?? 0;
  const fileCount = row._count.files ?? 0;
  const externalNoteCount = Array.isArray(row.notes)
    ? row.notes.filter((entry) => entry.note.projectId !== row.id).length
    : noteCount;
  return {
    id: row.id,
    name: row.name,
    position: row.position ?? 0,
    description: row.description ?? null,
    icon: row.icon ?? null,
    color: row.color ?? null,
    pinned: Boolean(row.pinned),
    noteCount,
    pageCount,
    fileCount,
    knowledgeCount: fileCount + pageCount + externalNoteCount,
    hasInstructions,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export async function listProjectSummaries(db: ProjectDb, userId: string): Promise<ChatProjectSummary[]> {
  const [projects, withInstructions] = await Promise.all([
    db.chatProject.findMany({
      where: { userId },
      orderBy: PROJECT_ORDER_BY,
      select: {
        id: true,
        name: true,
        position: true,
        description: true,
        icon: true,
        color: true,
        pinned: true,
        updatedAt: true,
        ...COUNT_LIVE_KNOWLEDGE,
      },
    }),
    db.chatProject.findMany({ where: { userId, instructions: { not: null } }, select: { id: true } }),
  ]);
  const flagged = new Set(withInstructions.map(project => project.id));
  return projects.map(project => toSummary(project, flagged.has(project.id)));
}

export async function readProjectSummary(db: ProjectDb, userId: string, projectId: string): Promise<ChatProjectSummary | null> {
  const project = await db.chatProject.findFirst({
    where: { id: projectId, userId },
    select: {
      id: true,
      name: true,
      position: true,
      description: true,
      icon: true,
      color: true,
      pinned: true,
      updatedAt: true,
      instructions: true,
      ...COUNT_LIVE_KNOWLEDGE,
    },
  });
  return project ? toSummary(project, project.instructions !== null) : null;
}

export async function lockUserProjects(tx: Pick<Prisma.TransactionClient, "$executeRaw">, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`chat-projects:${userId}`}))`;
}

// ページの作成・移動・取り込みで、所有する統一プロジェクト行を FOR KEY SHARE で押さえる（同時削除との競合を防ぐ）。
export async function lockOwnedProject(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  userId: string,
  projectId: string,
  notFoundMessage: string = msg("Project not found."),
) {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT "id" FROM ${Prisma.raw(`"${DATABASE_SCHEMA}"."ChatProject"`)} WHERE "id" = ${projectId} AND "userId" = ${userId} FOR KEY SHARE`);
  if (!rows.length) throw new NoteValidationError(notFoundMessage, 404);
  return projectId;
}

export type CreateProjectInput = {
  name: string;
  description?: string | null;
  icon?: ProjectIconKey | null;
  color?: ProjectColorKey | null;
  pinned?: boolean;
};

// チャット側（/api/chat-projects）と旧ワークスペース側（/api/pages/groups）の共通作成処理。
// 同じアドバイザリーロックと上限 50 件で直列化し、末尾（max(position) + 1）に置く。
export async function createUnifiedProject(
  db: ProjectRootDb,
  userId: string,
  input: CreateProjectInput,
  limitError: string = msg("You can have at most 50 projects."),
): Promise<ChatProjectSummary> {
  const project = await db.$transaction(async (tx) => {
    await lockUserProjects(tx, userId);
    const existing = await tx.chatProject.aggregate({
      where: { userId },
      _count: true,
      _max: { position: true },
    });
    if (existing._count >= MAX_PROJECTS) throw new NoteValidationError(limitError);
    return tx.chatProject.create({
      data: {
        userId,
        name: input.name,
        position: (existing._max.position ?? -1) + 1,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.icon !== undefined ? { icon: input.icon } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      },
      select: { id: true, name: true, position: true, description: true, icon: true, color: true, pinned: true, updatedAt: true },
    });
  });
  const updatedAt = project.updatedAt instanceof Date ? project.updatedAt.toISOString() : undefined;
  return {
    id: project.id,
    name: project.name,
    position: project.position ?? 0,
    description: project.description ?? null,
    icon: project.icon ?? null,
    color: project.color ?? null,
    pinned: Boolean(project.pinned),
    noteCount: 0,
    pageCount: 0,
    fileCount: 0,
    knowledgeCount: 0,
    hasInstructions: false,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export async function lockProjectFiles(tx: Pick<ProjectTxDb, "$executeRaw">, projectId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`notefable-project-files:${projectId}`}))`;
}

// 参照を外すのと同じトランザクションで猶予期間を始める。容量の解放とファイルの削除は巡回に任せる。
export async function releaseProjectFiles(tx: Pick<ProjectTxDb, "storedFile">, userId: string, files: { storagePath: string | null }[]) {
  const paths = files.map((file) => file.storagePath).filter((path): path is string => Boolean(path));
  if (!paths.length) return;
  await tx.storedFile.updateMany({
    where: { userId, kind: "PROJECT_FILE", path: { in: paths }, deletingAt: null },
    data: { releasedAt: new Date() },
  });
}

// 統一プロジェクトの削除。会話（Session.projectId）とページ（NotePage.projectId）は SetNull で残し、
// アップロード済みファイル（ChatProjectFile）はカスケード削除後に既存のファイル回収へ回す。
export async function deleteUnifiedProject(
  db: ProjectRootDb,
  userId: string,
  projectId: string,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    // Match legacy deletion, page moves and reference updates before locking the file list.
    await lockNoteOrder(tx, userId);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${projectId}))`;
    await lockProjectFiles(tx, projectId);
    const files = await tx.chatProjectFile.findMany({
      where: { projectId, project: { userId } },
      select: { storagePath: true },
    });
    const result = await tx.chatProject.deleteMany({ where: { id: projectId, userId } });
    if (!result.count) return false;
    await releaseProjectFiles(tx, userId, files);
    return true;
  });
}

export function projectError(error: unknown) {
  if (error instanceof StorageLimitError) {
    return NextResponse.json({ error: error.message, code: STORAGE_LIMIT_CODE, tier: error.tier, used: error.used, limit: error.limit }, { status: 413 });
  }
  if (error instanceof NoteValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error("Chat project request failed", error);
  return NextResponse.json({ error: msg("Could not save the project. Please try again.") }, { status: 503 });
}
