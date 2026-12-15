import { clearAnswerSaves } from "@/lib/answer-save-state";
import type { PlanInfo } from "@/lib/billing-client";
import { pageProjectId } from "@/lib/list-order";
import { PAGES_TRASHED_EVENT } from "@/lib/page-assistant-events";
import type { AccountUser } from "@/lib/user-profile";
import { subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import type { AttachedPage, ChatProjectDetail } from "@/types/chat";
import type { NotePageSummary, NoteRevisionDetail, NoteRevisionSummary, NoteShareState, NoteTrashItem } from "@/types/notes";

// Memory-only SWR caches for frequently opened dialogs and secondary panels (issue #310 section 1).
// Never written to disk. Strictly scoped to the current identity and cleared immediately on
// sign-in, sign-out, account switch, or account deletion.

export type ProjectsChangedDetail = {
  source: "chat" | "workspace";
  action: "created" | "updated" | "deleted" | "pages-moved";
  projectId?: string;
  name?: string;
  position?: number;
  pinnedChanged?: boolean;
};

export const PROJECTS_CHANGED_EVENT = "notefable:projects-changed";

export function dispatchProjectsChanged(detail: ProjectsChangedDetail) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ProjectsChangedDetail>(PROJECTS_CHANGED_EVENT, { detail }));
}

export type CachedPickerPage = Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & {
  groupId?: string | null;
  projectId?: string | null;
  updatedAt?: string;
};

const MAX_PROJECT_DETAILS = 40;
const MAX_PAGE_SHARES = 60;
const MAX_NOTE_REVISIONS = 30;
const MAX_REVISION_DETAILS = 20;
const MAX_REVISION_DETAIL_CHARS = 2 * 1024 * 1024;

type WorkspacePageSource = Pick<NotePageSummary, "id" | "title"> & {
  kind?: CachedPickerPage["kind"];
  icon?: string | null;
  groupId?: string | null;
  projectId?: string | null;
  updatedAt?: string;
};

let identityKey: string | null = null;
let identityEpoch = 0;
const identityListeners = new Set<() => void>();

let workspacePages: readonly WorkspacePageSource[] | null = null;
const projectDetails = new Map<string, ChatProjectDetail>();
let cachedPlan: PlanInfo | null = null;
let planMutationSeq = 0;
let cachedCustomInstructions: string | null = null;
let customInstructionsMutationSeq = 0;
const pageShares = new Map<string, NoteShareState>();
let shareMutationSeq = 0;
let trashItems: NoteTrashItem[] | null = null;
let trashMutationSeq = 0;
const noteRevisions = new Map<string, NoteRevisionSummary[]>();
let noteRevisionsMutationSeq = 0;
const noteRevisionDetails = new Map<string, { detail: NoteRevisionDetail; size: number }>();
let noteRevisionDetailsChars = 0;

let eventsBound = false;
let unsubscribeCrossTab: (() => void) | null = null;

function toPickerPage(page: {
  id: string;
  kind?: CachedPickerPage["kind"];
  title: string;
  icon?: string | null;
  groupId?: string | null;
  projectId?: string | null;
  updatedAt?: string;
}): CachedPickerPage {
  const hasProject = page.projectId !== undefined || page.groupId !== undefined;
  const projectId = pageProjectId(page);
  return {
    id: page.id,
    kind: page.kind ?? "note",
    title: page.title,
    icon: page.icon ?? null,
    ...(hasProject ? { groupId: projectId, projectId } : {}),
    ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}),
  };
}

function estimateJsonChars(value: unknown): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function ensureWindowEvents() {
  if (typeof window === "undefined") return;
  if (!unsubscribeCrossTab) {
    unsubscribeCrossTab = subscribeCrossTabIdentityChange(() => {
      // ここで一度だけ消し、どの利用者かは「未確認」に戻す。このあと account-store.ts が読み直した新しい利用者を
      // syncDialogCacheIdentity に渡したときに、もう一度消して開いている画面（最近のページなど）に二重に読み直させないため。
      identityKey = null;
      clearDialogCaches();
    });
  }
  if (eventsBound) return;
  eventsBound = true;
  window.addEventListener("notefable:page-created", (event) => {
    const page = (event as CustomEvent<NotePageSummary | undefined>).detail;
    if (page && typeof page.id === "string") onCachedPageCreated(page);
  });
  window.addEventListener("notefable:page-updated", (event) => {
    const page = (event as CustomEvent<NotePageSummary | undefined>).detail;
    if (page && typeof page.id === "string") onCachedPageUpdated(page);
  });
  window.addEventListener(PAGES_TRASHED_EVENT, (event) => {
    const detail = (event as CustomEvent<{ ids?: string[] } | undefined>).detail;
    if (detail && Array.isArray(detail.ids) && detail.ids.length > 0) {
      onCachedPagesTrashed(detail.ids);
    }
  });
  window.addEventListener(PROJECTS_CHANGED_EVENT, (event) => {
    const detail = (event as CustomEvent<ProjectsChangedDetail | undefined>).detail;
    if (detail && typeof detail.action === "string") {
      onCachedProjectChanged(detail);
    }
  });
}

export function accountIdentityKey(user: AccountUser | null): string {
  if (!user) return "guest";
  if (user.email) return `user:${user.email}`;
  return `user:${user.appleProfile ? "apple" : "account"}:${user.googleName ?? ""}`;
}

export function getDialogCacheEpoch(): number {
  ensureWindowEvents();
  return identityEpoch;
}

// 開いている画面も、次の読み込みを待たずに前の利用者のデータを外す。
export function subscribeDialogCacheClear(listener: () => void) {
  ensureWindowEvents();
  identityListeners.add(listener);
  return () => { identityListeners.delete(listener); };
}

export function clearDialogCaches() {
  identityEpoch += 1;
  clearAnswerSaves();
  workspacePages = null;
  projectDetails.clear();
  cachedPlan = null;
  planMutationSeq += 1;
  cachedCustomInstructions = null;
  customInstructionsMutationSeq += 1;
  pageShares.clear();
  shareMutationSeq += 1;
  trashItems = null;
  trashMutationSeq += 1;
  noteRevisions.clear();
  noteRevisionsMutationSeq += 1;
  noteRevisionDetails.clear();
  noteRevisionDetailsChars = 0;
  for (const listener of identityListeners) listener();
}

export function syncDialogCacheIdentity(nextKey: string) {
  ensureWindowEvents();
  if (identityKey === null) {
    identityKey = nextKey;
    return;
  }
  if (identityKey !== nextKey) {
    identityKey = nextKey;
    clearDialogCaches();
  }
}

export function resetDialogCaches() {
  identityKey = null;
  unsubscribeCrossTab?.();
  unsubscribeCrossTab = null;
  clearDialogCaches();
}

// ---- Workspace pages snapshot (reused by Attach-pages, Project settings, Project knowledge) ----

export function getCachedWorkspacePages(): CachedPickerPage[] | null {
  ensureWindowEvents();
  return workspacePages ? workspacePages.map(toPickerPage) : null;
}

export function setCachedWorkspacePages(
  pages: readonly WorkspacePageSource[],
  epoch = identityEpoch,
) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  workspacePages = pages;
}

// ---- Cross-surface page mutations ----

export function onCachedPageCreated(page: Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & { groupId?: string | null; projectId?: string | null; updatedAt?: string }) {
  if (workspacePages) {
    const next = toPickerPage(page);
    const index = workspacePages.findIndex((entry) => entry.id === next.id);
    workspacePages = index >= 0
      ? workspacePages.map((entry, i) => (i === index ? next : entry))
      : [next, ...workspacePages];
  }
  const projectId = pageProjectId(page);
  if (projectId) projectDetails.delete(projectId);
  if (trashItems) {
    const filtered = trashItems.filter((item) => item.id !== page.id);
    if (filtered.length !== trashItems.length) {
      trashMutationSeq += 1;
      trashItems = filtered;
    }
  }
}

export function onCachedPageUpdated(page: Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & { groupId?: string | null; projectId?: string | null; updatedAt?: string }) {
  if (workspacePages) {
    const index = workspacePages.findIndex((entry) => entry.id === page.id);
    if (index >= 0) {
      const current = workspacePages[index];
      const hasProject = page.projectId !== undefined || page.groupId !== undefined;
      const next: CachedPickerPage = toPickerPage({
        ...current,
        kind: page.kind ?? current.kind,
        title: page.title,
        icon: page.icon ?? null,
        ...(hasProject ? { groupId: pageProjectId(page), projectId: pageProjectId(page) } : {}),
        ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}),
      });
      workspacePages = workspacePages.map((entry, i) => (i === index ? next : entry));
    }
  }
  for (const [projectId, detail] of projectDetails) {
    const inNotes = detail.notes.some((note) => note.id === page.id);
    const inPages = Boolean(detail.pages?.some((entry) => entry.id === page.id));
    if (inNotes || inPages) {
      projectDetails.set(projectId, {
        ...detail,
        notes: inNotes
          ? detail.notes.map((note) => (note.id === page.id
              ? { ...note, kind: page.kind ?? note.kind, title: page.title, icon: page.icon ?? null, ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}) }
              : note))
          : detail.notes,
        ...(detail.pages ? {
          pages: inPages
            ? detail.pages.map((entry) => (entry.id === page.id
                ? { ...entry, kind: page.kind ?? entry.kind, title: page.title, icon: page.icon ?? null, ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}) }
                : entry))
            : detail.pages,
        } : {}),
      });
    }
  }
  // AI edits, restores, and conflict reloads may create a new revision.
  noteRevisionsMutationSeq += 1;
  noteRevisions.delete(page.id);
}

export function onCachedPagesTrashed(ids: Iterable<string>) {
  const removed = ids instanceof Set ? ids : new Set(ids);
  if (removed.size === 0) return;
  if (workspacePages) {
    workspacePages = workspacePages.filter((entry) => !removed.has(entry.id));
  }
  for (const [projectId, detail] of projectDetails) {
    const inNotes = detail.notes.some((note) => removed.has(note.id));
    const inPages = Boolean(detail.pages?.some((entry) => removed.has(entry.id)));
    if (inNotes || inPages) {
      projectDetails.set(projectId, {
        ...detail,
        notes: inNotes ? detail.notes.filter((note) => !removed.has(note.id)) : detail.notes,
        ...(detail.pages ? { pages: inPages ? detail.pages.filter((entry) => !removed.has(entry.id)) : detail.pages } : {}),
      });
    }
  }
  // Moving a page to trash adds an item whose purgeAt is set server-side: invalidate so reopening fetches it.
  trashItems = null;
  trashMutationSeq += 1;
  // Share inheritance trees may be affected when a page or parent is trashed.
  pageShares.clear();
  shareMutationSeq += 1;
  noteRevisionsMutationSeq += 1;
  for (const id of removed) {
    noteRevisions.delete(id);
    for (const [key, entry] of noteRevisionDetails) {
      if (key.startsWith(`${id}:`)) {
        noteRevisionDetailsChars -= entry.size;
        noteRevisionDetails.delete(key);
      }
    }
  }
}

export function onCachedProjectChanged(detail: ProjectsChangedDetail) {
  if (detail.action === "deleted" && detail.projectId) {
    projectDetails.delete(detail.projectId);
    if (workspacePages) {
      workspacePages = workspacePages.map((entry) => {
        const currentProjectId = pageProjectId(entry);
        return currentProjectId === detail.projectId ? { ...entry, groupId: null, projectId: null } : entry;
      });
    }
    return;
  }
  if (detail.action === "updated" && detail.projectId) {
    const cached = projectDetails.get(detail.projectId);
    if (cached && detail.name !== undefined) {
      projectDetails.set(detail.projectId, { ...cached, name: detail.name });
    } else if (cached) {
      projectDetails.delete(detail.projectId);
    }
    return;
  }
  if (detail.action === "pages-moved") {
    projectDetails.clear();
  }
}

// ---- Project detail cache ----

export function getCachedProjectDetail(projectId: string): ChatProjectDetail | null {
  ensureWindowEvents();
  return projectDetails.get(projectId) ?? null;
}

export function setCachedProjectDetail(detail: ChatProjectDetail, epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  setBounded(projectDetails, detail.id, detail, MAX_PROJECT_DETAILS);
}

export function patchCachedProjectDetail(
  projectId: string,
  updater: (current: ChatProjectDetail) => ChatProjectDetail,
  epoch = identityEpoch,
) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  const current = projectDetails.get(projectId);
  if (!current) return;
  setBounded(projectDetails, projectId, updater(current), MAX_PROJECT_DETAILS);
}

export function invalidateCachedProjectDetail(projectId: string) {
  projectDetails.delete(projectId);
}

// ---- Settings: Plan & Custom instructions ----

export function getCachedPlan(): PlanInfo | null {
  ensureWindowEvents();
  return cachedPlan;
}

export function getPlanMutationSeq(): number {
  return planMutationSeq;
}

export function setCachedPlan(plan: PlanInfo, epoch = identityEpoch, expectedMutationSeq?: number): boolean {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return false;
  if (expectedMutationSeq !== undefined && expectedMutationSeq !== planMutationSeq) return false;
  cachedPlan = plan;
  return true;
}

export function invalidateCachedPlan() {
  planMutationSeq += 1;
  cachedPlan = null;
}

export function getCachedCustomInstructions(): string | null {
  ensureWindowEvents();
  return cachedCustomInstructions;
}

export function getCustomInstructionsMutationSeq(): number {
  return customInstructionsMutationSeq;
}

export function setCachedCustomInstructions(
  instructions: string,
  epoch = identityEpoch,
  expectedMutationSeq?: number,
): boolean {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return false;
  if (expectedMutationSeq !== undefined && expectedMutationSeq !== customInstructionsMutationSeq) return false;
  cachedCustomInstructions = instructions;
  return true;
}

export function saveCachedCustomInstructions(instructions: string, epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  customInstructionsMutationSeq += 1;
  cachedCustomInstructions = instructions;
}

// ---- Page share cache ----

export function getCachedPageShare(pageId: string): NoteShareState | null {
  ensureWindowEvents();
  return pageShares.get(pageId) ?? null;
}

export function getPageShareMutationSeq(): number {
  return shareMutationSeq;
}

export function setCachedPageShare(
  pageId: string,
  share: NoteShareState,
  epoch = identityEpoch,
  expectedMutationSeq?: number,
): boolean {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return false;
  if (expectedMutationSeq !== undefined && expectedMutationSeq !== shareMutationSeq) return false;
  setBounded(pageShares, pageId, share, MAX_PAGE_SHARES);
  return true;
}

export function updateCachedPageShare(
  pageId: string,
  share: NoteShareState,
  patch: { enabled?: boolean; includeSubpages?: boolean; expiresAt?: string | null; excludeFromParent?: boolean },
  epoch = identityEpoch,
) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  shareMutationSeq += 1;
  // Toggling publish state, sub-page inclusion, or parent exclusion can change inherited share state of descendant pages.
  if (patch.enabled !== undefined || patch.includeSubpages !== undefined || patch.excludeFromParent !== undefined) {
    pageShares.clear();
  }
  setBounded(pageShares, pageId, share, MAX_PAGE_SHARES);
}

export function invalidateAllPageShares() {
  shareMutationSeq += 1;
  pageShares.clear();
}

// ---- Trash cache ----

export function getCachedTrash(): NoteTrashItem[] | null {
  ensureWindowEvents();
  return trashItems;
}

export function getTrashMutationSeq(): number {
  return trashMutationSeq;
}

export function setCachedTrash(items: NoteTrashItem[], epoch = identityEpoch, expectedMutationSeq?: number): boolean {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return false;
  if (expectedMutationSeq !== undefined && expectedMutationSeq !== trashMutationSeq) return false;
  trashItems = items;
  return true;
}

export function mutateCachedTrash(updater: (current: NoteTrashItem[] | null) => NoteTrashItem[] | null, epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  trashMutationSeq += 1;
  trashItems = updater(trashItems);
}

// ---- History revisions & revision details ----

export function getCachedNoteRevisions(noteId: string): NoteRevisionSummary[] | null {
  ensureWindowEvents();
  return noteRevisions.get(noteId) ?? null;
}

export function getNoteRevisionsMutationSeq(): number {
  return noteRevisionsMutationSeq;
}

export function setCachedNoteRevisions(
  noteId: string,
  revisions: NoteRevisionSummary[],
  epoch = identityEpoch,
  expectedMutationSeq?: number,
): boolean {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return false;
  if (expectedMutationSeq !== undefined && expectedMutationSeq !== noteRevisionsMutationSeq) return false;
  setBounded(noteRevisions, noteId, revisions, MAX_NOTE_REVISIONS);
  return true;
}

export function invalidateCachedNoteRevisions(noteId: string) {
  noteRevisionsMutationSeq += 1;
  noteRevisions.delete(noteId);
}

const revisionDetailKey = (noteId: string, revisionId: string) => `${noteId}:${revisionId}`;

export function getCachedNoteRevisionDetail(noteId: string, revisionId: string): NoteRevisionDetail | null {
  ensureWindowEvents();
  return noteRevisionDetails.get(revisionDetailKey(noteId, revisionId))?.detail ?? null;
}

export function setCachedNoteRevisionDetail(noteId: string, revisionId: string, detail: NoteRevisionDetail, epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  const key = revisionDetailKey(noteId, revisionId);
  const existing = noteRevisionDetails.get(key);
  if (existing) {
    noteRevisionDetailsChars -= existing.size;
    noteRevisionDetails.delete(key);
  }
  const size = estimateJsonChars(detail);
  if (size > MAX_REVISION_DETAIL_CHARS) return;
  noteRevisionDetails.set(key, { detail, size });
  noteRevisionDetailsChars += size;
  while (noteRevisionDetails.size > MAX_REVISION_DETAILS || noteRevisionDetailsChars > MAX_REVISION_DETAIL_CHARS) {
    const oldestKey = noteRevisionDetails.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = noteRevisionDetails.get(oldestKey);
    noteRevisionDetails.delete(oldestKey);
    if (oldest) noteRevisionDetailsChars -= oldest.size;
  }
}

// ---- Pure SWR merge helper for attach-pages picker ----

export function mergeAttachPagesRefresh(currentSelected: AttachedPage[], livePages: readonly AttachedPage[]): AttachedPage[] {
  const byId = new Map(livePages.map((page) => [page.id, page]));
  return currentSelected.flatMap((page) => byId.get(page.id) ?? []);
}
