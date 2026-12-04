import type { PlanInfo } from "@/lib/billing-client";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import type { AccountUser } from "@/lib/user-profile";
import type { AttachedPage, ChatProjectDetail, Message } from "@/types/chat";
import type { NotePageSummary, NoteRevisionDetail, NoteRevisionSummary, NoteShareState, NoteTrashItem } from "@/types/notes";

// Memory-only SWR caches for frequently opened dialogs and secondary panels (issue #310 section 1).
// Never written to disk. Strictly scoped to the current identity and cleared immediately on
// sign-in, sign-out, account switch, or account deletion.

export type CachedPickerPage = Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & {
  updatedAt?: string;
};

export type CachedNoteChat = {
  id: string;
  title: string;
  updatedAt: string;
};

const MAX_PROJECT_DETAILS = 40;
const MAX_PAGE_SHARES = 60;
const MAX_NOTE_REVISIONS = 30;
const MAX_REVISION_DETAILS = 20;
const MAX_REVISION_DETAIL_CHARS = 2 * 1024 * 1024;
const MAX_ASSISTANT_PAGES = 30;
const MAX_ASSISTANT_SESSIONS = 20;
const MAX_ASSISTANT_MESSAGES_CHARS = 2 * 1024 * 1024;

type WorkspacePageSource = Pick<NotePageSummary, "id" | "title"> & {
  kind?: CachedPickerPage["kind"];
  icon?: string | null;
  updatedAt?: string;
};

let identityKey: string | null = null;
let identityEpoch = 0;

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
const noteRevisionDetails = new Map<string, { detail: NoteRevisionDetail; size: number }>();
let noteRevisionDetailsChars = 0;
const pageAssistantChats = new Map<string, CachedNoteChat[]>();
const pageAssistantMessages = new Map<string, { messages: Message[]; size: number }>();
let pageAssistantMessagesChars = 0;

let eventsBound = false;

function toPickerPage(page: { id: string; kind?: CachedPickerPage["kind"]; title: string; icon?: string | null; updatedAt?: string }): CachedPickerPage {
  return {
    id: page.id,
    kind: page.kind ?? "note",
    title: page.title,
    icon: page.icon ?? null,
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
  if (eventsBound || typeof window === "undefined") return;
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

export function clearDialogCaches() {
  identityEpoch += 1;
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
  noteRevisionDetails.clear();
  noteRevisionDetailsChars = 0;
  pageAssistantChats.clear();
  pageAssistantMessages.clear();
  pageAssistantMessagesChars = 0;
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

export function onCachedPageCreated(page: Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & { updatedAt?: string }) {
  if (workspacePages) {
    const next = toPickerPage(page);
    const index = workspacePages.findIndex((entry) => entry.id === next.id);
    workspacePages = index >= 0
      ? workspacePages.map((entry, i) => (i === index ? next : entry))
      : [next, ...workspacePages];
  }
  if (trashItems) {
    const filtered = trashItems.filter((item) => item.id !== page.id);
    if (filtered.length !== trashItems.length) {
      trashMutationSeq += 1;
      trashItems = filtered;
    }
  }
}

export function onCachedPageUpdated(page: Pick<NotePageSummary, "id" | "kind" | "title" | "icon"> & { updatedAt?: string }) {
  if (workspacePages) {
    const index = workspacePages.findIndex((entry) => entry.id === page.id);
    if (index >= 0) {
      const current = workspacePages[index];
      const next: CachedPickerPage = {
        ...current,
        kind: page.kind ?? current.kind,
        title: page.title,
        icon: page.icon ?? null,
        ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}),
      };
      workspacePages = workspacePages.map((entry, i) => (i === index ? next : entry));
    }
  }
  for (const [projectId, detail] of projectDetails) {
    if (detail.notes.some((note) => note.id === page.id)) {
      projectDetails.set(projectId, {
        ...detail,
        notes: detail.notes.map((note) => (note.id === page.id
          ? { ...note, kind: page.kind ?? note.kind, title: page.title, icon: page.icon ?? null, ...(page.updatedAt !== undefined ? { updatedAt: page.updatedAt } : {}) }
          : note)),
      });
    }
  }
  // AI edits, restores, and conflict reloads may create a new revision.
  noteRevisions.delete(page.id);
}

export function onCachedPagesTrashed(ids: Iterable<string>) {
  const removed = ids instanceof Set ? ids : new Set(ids);
  if (removed.size === 0) return;
  if (workspacePages) {
    workspacePages = workspacePages.filter((entry) => !removed.has(entry.id));
  }
  for (const [projectId, detail] of projectDetails) {
    if (detail.notes.some((note) => removed.has(note.id))) {
      projectDetails.set(projectId, {
        ...detail,
        notes: detail.notes.filter((note) => !removed.has(note.id)),
      });
    }
  }
  // Moving a page to trash adds an item whose purgeAt is set server-side: invalidate so reopening fetches it.
  trashItems = null;
  trashMutationSeq += 1;
  // Share inheritance trees may be affected when a page or parent is trashed.
  pageShares.clear();
  shareMutationSeq += 1;
  for (const id of removed) {
    noteRevisions.delete(id);
    pageAssistantChats.delete(id);
    for (const [key, entry] of noteRevisionDetails) {
      if (key.startsWith(`${id}:`)) {
        noteRevisionDetailsChars -= entry.size;
        noteRevisionDetails.delete(key);
      }
    }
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

export function invalidateCachedTrash() {
  trashMutationSeq += 1;
  trashItems = null;
}

// ---- History revisions & revision details ----

export function getCachedNoteRevisions(noteId: string): NoteRevisionSummary[] | null {
  ensureWindowEvents();
  return noteRevisions.get(noteId) ?? null;
}

export function setCachedNoteRevisions(noteId: string, revisions: NoteRevisionSummary[], epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  setBounded(noteRevisions, noteId, revisions, MAX_NOTE_REVISIONS);
}

export function invalidateCachedNoteRevisions(noteId: string) {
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

// ---- Page AI assistant ----

export function getCachedNoteChats(noteId: string): CachedNoteChat[] | null {
  ensureWindowEvents();
  return pageAssistantChats.get(noteId) ?? null;
}

export function setCachedNoteChats(noteId: string, chats: CachedNoteChat[], epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  setBounded(pageAssistantChats, noteId, chats, MAX_ASSISTANT_PAGES);
}

export function getCachedSessionMessages(sessionId: string): Message[] | null {
  ensureWindowEvents();
  return pageAssistantMessages.get(sessionId)?.messages ?? null;
}

export function setCachedSessionMessages(sessionId: string, messages: Message[], epoch = identityEpoch) {
  ensureWindowEvents();
  if (epoch !== identityEpoch) return;
  const existing = pageAssistantMessages.get(sessionId);
  if (existing) {
    pageAssistantMessagesChars -= existing.size;
    pageAssistantMessages.delete(sessionId);
  }
  const size = estimateJsonChars(messages);
  if (size > MAX_ASSISTANT_MESSAGES_CHARS) return;
  pageAssistantMessages.set(sessionId, { messages, size });
  pageAssistantMessagesChars += size;
  while (pageAssistantMessages.size > MAX_ASSISTANT_SESSIONS || pageAssistantMessagesChars > MAX_ASSISTANT_MESSAGES_CHARS) {
    const oldestKey = pageAssistantMessages.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = pageAssistantMessages.get(oldestKey);
    pageAssistantMessages.delete(oldestKey);
    if (oldest) pageAssistantMessagesChars -= oldest.size;
  }
}

export function deleteCachedSessionMessages(sessionId: string) {
  const existing = pageAssistantMessages.get(sessionId);
  if (existing) {
    pageAssistantMessagesChars -= existing.size;
    pageAssistantMessages.delete(sessionId);
  }
}

// ---- Pure SWR merge helpers (preserve user edits/selections during silent background refresh) ----

export function mergeCustomInstructionsRefresh(
  prevInitial: string | null,
  currentDraft: string,
  fresh: string,
): { initial: string; draft: string } {
  if (prevInitial === null || currentDraft === prevInitial) {
    return { initial: fresh, draft: fresh };
  }
  return { initial: fresh, draft: currentDraft };
}

export function mergeAttachPagesRefresh(currentSelected: AttachedPage[], livePages: readonly AttachedPage[]): AttachedPage[] {
  const byId = new Map(livePages.map((page) => [page.id, page]));
  return currentSelected.flatMap((page) => byId.get(page.id) ?? []);
}

export function mergeProjectSettingsRefresh<T extends { id: string }>(params: {
  prevInitial: ChatProjectDetail | null;
  currentInstructions: string;
  currentSelected: readonly T[];
  freshDetail: ChatProjectDetail;
  freshPages: readonly T[];
  pagesAreLive?: boolean;
}): {
  initial: ChatProjectDetail;
  pages: T[];
  instructions: string;
  selected: T[];
} {
  const { prevInitial, currentInstructions, currentSelected, freshDetail, freshPages, pagesAreLive = true } = params;
  const liveById = new Map(freshPages.map((page) => [page.id, page]));
  const instructionsEdited = prevInitial !== null && currentInstructions !== (prevInitial.instructions ?? "");
  const prevNoteIds = prevInitial ? prevInitial.notes.map((n) => n.id) : null;
  const selectedEdited = prevNoteIds !== null && (
    currentSelected.length !== prevNoteIds.length ||
    currentSelected.some((note, index) => note.id !== prevNoteIds[index])
  );

  const instructions = instructionsEdited ? currentInstructions : (freshDetail.instructions ?? "");
  let selected: T[];
  if (selectedEdited) {
    // Keep the user's in-progress selections, refresh metadata, and drop pages deleted since the cached copy.
    selected = pagesAreLive ? currentSelected.flatMap((note) => liveById.get(note.id) ?? []) : [...currentSelected];
  } else {
    selected = pagesAreLive
      ? freshDetail.notes.flatMap((note) => liveById.get(note.id) ?? [])
      : (freshDetail.notes as unknown as T[]);
  }

  return {
    initial: freshDetail,
    pages: [...freshPages],
    instructions,
    selected,
  };
}
