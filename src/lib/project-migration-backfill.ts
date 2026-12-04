import { createHash } from "node:crypto";

// Pure TypeScript mirror of prisma/migrations/20261204000000_unify_projects/migration.sql
// backfill rules so unit tests can exhaustively verify every edge case (name normalization,
// oldest-match merge, multi-group collapse, ordering, ID reuse/collision fallback,
// trashed-page preservation, over-limit preservation, redundant link removal, and idempotency).

export type BackfillChatProject = {
  id: string;
  userId: string;
  name: string;
  position: number;
  description: string | null;
  icon: string | null;
  color: string | null;
  pinned: boolean;
  instructions: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type BackfillNoteGroup = {
  id: string;
  userId: string;
  name: string;
  position: number;
  createdAt: Date;
};

export type BackfillNotePage = {
  id: string;
  userId: string;
  groupId: string | null;
  projectId: string | null;
  deletedAt: Date | null;
};

export type BackfillProjectNote = {
  projectId: string;
  noteId: string;
  position: number;
};

export type BackfillSnapshot = {
  chatProjects: BackfillChatProject[];
  noteGroups: BackfillNoteGroup[];
  notePages: BackfillNotePage[];
  projectNotes: BackfillProjectNote[];
};

const TRIM_CHARS = /^[ \t\r\n]+|[ \t\r\n]+$/g;

export function cleanProjectName(name: string): string {
  return name.replace(TRIM_CHARS, "");
}

export function normalizeProjectName(name: string): string {
  return cleanProjectName(name).toLowerCase();
}

function compareAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDateId(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  return a.createdAt.getTime() - b.createdAt.getTime() || compareAsc(a.id, b.id);
}

function compareGroupOrder(a: BackfillNoteGroup, b: BackfillNoteGroup): number {
  return a.position - b.position || compareDateId(a, b);
}

function fallbackProjectId(groupId: string, userId: string): string {
  return `prj_${createHash("md5").update(`${groupId}:${userId}`).digest("hex").slice(0, 24)}`;
}

export function runUnifiedProjectBackfill(input: BackfillSnapshot): BackfillSnapshot {
  const chatProjects: BackfillChatProject[] = input.chatProjects.map((row) => ({ ...row }));
  const noteGroups: BackfillNoteGroup[] = input.noteGroups.map((row) => ({ ...row }));
  const notePages: BackfillNotePage[] = input.notePages.map((row) => ({ ...row }));
  let projectNotes: BackfillProjectNote[] = input.projectNotes.map((row) => ({ ...row }));

  // Step 1: Assign contiguous positions to pre-existing ChatProjects per user (idempotent).
  const usersWithNonZeroPos = new Set(
    chatProjects.filter((cp) => cp.position !== 0).map((cp) => cp.userId),
  );
  const projectsByUser = new Map<string, BackfillChatProject[]>();
  for (const cp of chatProjects) {
    if (usersWithNonZeroPos.has(cp.userId)) continue;
    const list = projectsByUser.get(cp.userId) ?? [];
    list.push(cp);
    projectsByUser.set(cp.userId, list);
  }
  for (const list of projectsByUser.values()) {
    list.sort(compareDateId);
    list.forEach((cp, index) => {
      if (cp.position === 0 && index > 0) cp.position = index;
    });
  }

  // Step 2: Create unified ChatProjects for unmatched NoteGroups.
  const existingKeys = new Set(
    chatProjects.map((cp) => `${cp.userId}\0${normalizeProjectName(cp.name)}`),
  );
  const existingIds = new Set(chatProjects.map((cp) => cp.id));
  const maxPosByUser = new Map<string, number>();
  for (const cp of chatProjects) {
    const prev = maxPosByUser.get(cp.userId);
    if (prev === undefined || cp.position > prev) maxPosByUser.set(cp.userId, cp.position);
  }

  const canonicalByUserAndName = new Map<string, BackfillNoteGroup>();
  for (const ng of [...noteGroups].sort(compareGroupOrder)) {
    const key = `${ng.userId}\0${normalizeProjectName(ng.name)}`;
    if (existingKeys.has(key) || canonicalByUserAndName.has(key)) continue;
    canonicalByUserAndName.set(key, ng);
  }

  const canonicalByUser = new Map<string, BackfillNoteGroup[]>();
  for (const ng of canonicalByUserAndName.values()) {
    const list = canonicalByUser.get(ng.userId) ?? [];
    list.push(ng);
    canonicalByUser.set(ng.userId, list);
  }

  for (const [userId, list] of canonicalByUser) {
    list.sort(compareGroupOrder);
    const basePos = maxPosByUser.get(userId) ?? -1;
    list.forEach((cg, idx) => {
      const id = existingIds.has(cg.id) ? fallbackProjectId(cg.id, cg.userId) : cg.id;
      if (existingIds.has(id)) return;
      existingIds.add(id);
      chatProjects.push({
        id,
        userId: cg.userId,
        name: cleanProjectName(cg.name),
        position: basePos + idx + 1,
        description: null,
        icon: null,
        color: null,
        pinned: false,
        instructions: null,
        createdAt: cg.createdAt,
        updatedAt: cg.createdAt,
      });
    });
  }

  // Step 3: Map NotePage.groupId -> NotePage.projectId using oldest matching ChatProject per (userId, normalized name).
  const targetByUserAndName = new Map<string, BackfillChatProject>();
  for (const cp of [...chatProjects].sort(compareDateId)) {
    const key = `${cp.userId}\0${normalizeProjectName(cp.name)}`;
    if (!targetByUserAndName.has(key)) targetByUserAndName.set(key, cp);
  }
  const groupById = new Map(noteGroups.map((ng) => [ng.id, ng]));
  for (const page of notePages) {
    if (page.projectId !== null || page.groupId === null) continue;
    const ng = groupById.get(page.groupId);
    if (!ng || ng.userId !== page.userId) continue;
    const target = targetByUserAndName.get(`${ng.userId}\0${normalizeProjectName(ng.name)}`);
    if (target) page.projectId = target.id;
  }

  // Step 4: Remove redundant ChatProjectNote links where the page now lives inside the same project.
  const pageProjectById = new Map(notePages.map((p) => [p.id, p.projectId]));
  projectNotes = projectNotes.filter((link) => pageProjectById.get(link.noteId) !== link.projectId);

  return { chatProjects, noteGroups, notePages, projectNotes };
}
