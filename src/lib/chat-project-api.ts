import { NextResponse } from "next/server";
import type { Prisma } from "@/generated/prisma/client";
import { NoteValidationError } from "@/lib/note-document";
import { MAX_GROUP_NAME } from "@/lib/note-groups";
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

// ゴミ箱のノートは数えない。指示の本文は一覧に載せないので、有無は null かどうかで見る（保存時に空文字は null にしている）。
const COUNT_LIVE_KNOWLEDGE = {
  _count: {
    select: {
      notes: { where: { note: { deletedAt: null } } },
      files: true,
    },
  },
} as const;

type SummaryRow = {
  id: string;
  name: string;
  description?: string | null;
  icon?: string | null;
  color?: string | null;
  pinned?: boolean;
  updatedAt?: Date | string;
  _count: { notes: number; files?: number };
};

function toSummary(row: SummaryRow, hasInstructions: boolean): ChatProjectSummary {
  const updatedAt = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : typeof row.updatedAt === "string" ? row.updatedAt : undefined;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    icon: row.icon ?? null,
    color: row.color ?? null,
    pinned: Boolean(row.pinned),
    noteCount: row._count.notes,
    fileCount: row._count.files ?? 0,
    hasInstructions,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export async function listProjectSummaries(db: ProjectDb, userId: string): Promise<ChatProjectSummary[]> {
  const [projects, withInstructions] = await Promise.all([
    db.chatProject.findMany({
      where: { userId },
      orderBy: [{ pinned: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        name: true,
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

export function projectError(error: unknown) {
  if (error instanceof StorageLimitError) {
    return NextResponse.json({ error: error.message, code: STORAGE_LIMIT_CODE, tier: error.tier, used: error.used, limit: error.limit }, { status: 413 });
  }
  if (error instanceof NoteValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
  console.error("Chat project request failed", error);
  return NextResponse.json({ error: msg("Could not save the project. Please try again.") }, { status: 503 });
}
