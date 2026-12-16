import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiGenerateHost } from "@/components/ai-generate-panel";
import { AttachPageDialog } from "@/components/attach-page-dialog";
import { ChatActions } from "@/components/chat-actions";
import { ChatProjectSettings } from "@/components/chat-project-settings";
import { NoteHistoryDialog } from "@/components/note-history-dialog";
import { NoteShareDialog } from "@/components/note-share-dialog";
import { NoteTrashDialog } from "@/components/note-trash-dialog";
import { PlanSettings } from "@/components/plan-settings";
import { applyProjectDetailUpdate, ProjectHub } from "@/components/project-hub";
import { ProjectKnowledgeDialog } from "@/components/project-knowledge-dialog";
import { SlidesWizardHost } from "@/components/slides-wizard";
import { WhiteboardLinkDialog } from "@/components/whiteboard/whiteboard-link-dialog";
import { openAiGenerate, resetAiGenerate, setAiGeneratePicker } from "@/lib/ai-generate-jobs";
import { preloadAiCreationDialogs } from "@/lib/lazy-dialogs";
import { openSlidesWizard, resetSlidesWizard, setSlidesPicker, updateSlidesDraft } from "@/lib/slides-wizard-jobs";
import { invalidateWorkspacePageList, resetWorkspacePageListForTests } from "@/lib/workspace-page-list";
import { resetAccountStore } from "@/lib/account-store";
import type { PlanInfo } from "@/lib/billing-client";
import {
  accountIdentityKey,
  clearDialogCaches,
  getCachedCustomInstructions,
  getCachedNoteRevisionDetail,
  getCachedNoteRevisions,
  getCachedPageShare,
  getCachedPlan,
  getCachedProjectDetail,
  getCachedTrash,
  getCachedWorkspacePages,
  getCustomInstructionsMutationSeq,
  getDialogCacheEpoch,
  getNoteRevisionsMutationSeq,
  getPageShareMutationSeq,
  getPlanMutationSeq,
  getTrashMutationSeq,
  invalidateAllPageShares,
  invalidateCachedNoteRevisions,
  invalidateCachedPlan,
  invalidateCachedProjectDetail,
  mergeAttachPagesRefresh,
  mutateCachedTrash,
  onCachedPageCreated,
  onCachedPageUpdated,
  onCachedPagesTrashed,
  onCachedProjectChanged,
  patchCachedProjectDetail,
  resetDialogCaches,
  saveCachedCustomInstructions,
  setCachedCustomInstructions,
  setCachedNoteRevisionDetail,
  setCachedNoteRevisions,
  setCachedPageShare,
  setCachedPlan,
  setCachedProjectDetail,
  setCachedTrash,
  setCachedWorkspacePages,
  syncDialogCacheIdentity,
  updateCachedPageShare,
} from "@/lib/dialog-cache";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";
import type { ChatProjectDetail, ChatProjectSummary } from "@/types/chat";
import type { NoteRevisionDetail, NoteRevisionSummary, NoteShareState, NoteTrashItem } from "@/types/notes";

const samplePlan: PlanInfo = {
  billing: true,
  priceJpy: 500,
  trialDays: 0,
  plan: "pro",
  subscription: null,
  canManage: true,
  manageUrl: null,
  provider: "stripe",
  usage: {
    chat: { used: 10, limit: 2000, period: "month", resetsAt: "2026-12-31T00:00:00Z" },
    image: { used: 2, limit: 60, period: "month", resetsAt: "2026-12-31T00:00:00Z" },
  },
};

const sampleProjectSummary: ChatProjectSummary = {
  id: "proj-1",
  name: "Launch Plan",
  description: "Q4 prep",
  icon: "rocket",
  color: "blue",
  pinned: false,
  hasInstructions: true,
  noteCount: 1,
  fileCount: 0,
};

const sampleProjectDetail: ChatProjectDetail = {
  id: "proj-1",
  name: "Launch Plan",
  description: "Q4 prep",
  icon: "rocket",
  color: "blue",
  instructions: "Be concise and cite page names.",
  notes: [{ id: "p1", kind: "note", title: "Spec Doc", icon: "📄" }],
  files: [],
};

const sampleShare: NoteShareState = {
  enabled: true,
  active: true,
  expired: false,
  token: "tok-1",
  url: "https://app.notefable.com/s/tok-1",
  includeSubpages: true,
  expiresAt: null,
  excludeFromParent: false,
  hasParent: false,
  inheritedFrom: null,
  inheritedUrl: null,
};

const sampleTrash: NoteTrashItem[] = [
  {
    id: "t1",
    kind: "note",
    title: "Old Draft",
    icon: "📝",
    deletedAt: "2026-12-01T00:00:00Z",
    purgeAt: "2026-12-31T00:00:00Z",
  },
];

const sampleRevisions: NoteRevisionSummary[] = [
  { id: "r1", version: 1, title: "Spec Doc v1", reason: "AUTO", createdAt: "2026-12-03T10:00:00Z" },
];

const sampleRevisionDetail: NoteRevisionDetail = {
  id: "r1",
  version: 1,
  kind: "note",
  title: "Spec Doc v1",
  icon: "📄",
  blocks: [{ id: "b1", type: "paragraph", props: { backgroundColor: "default", textColor: "default", textAlignment: "left" }, content: [{ type: "text", text: "Hello cached revision", styles: {} }], children: [] }],
  reason: "AUTO",
  createdAt: "2026-12-03T10:00:00Z",
};

describe("dialog-cache identity scoping and clearing", () => {
  beforeEach(() => {
    resetWebIdentityForTests();
    resetDialogCaches();
    vi.unstubAllGlobals();
  });

  it("clears all caches on identity change and ignores stale in-flight writes", () => {
    syncDialogCacheIdentity(accountIdentityKey({
      name: "Alice", googleName: "Alice", email: "alice@example.com",
      image: null, displayName: null, icon: null, avatarUrl: null,
    }));
    const aliceEpoch = getDialogCacheEpoch();
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Alice Note", icon: null }], aliceEpoch);
    setCachedProjectDetail(sampleProjectDetail, aliceEpoch);
    setCachedPlan(samplePlan, aliceEpoch);
    setCachedCustomInstructions("Answer in Japanese.", aliceEpoch);
    setCachedPageShare("p1", sampleShare, aliceEpoch);
    setCachedTrash(sampleTrash, aliceEpoch);
    setCachedNoteRevisions("p1", sampleRevisions, aliceEpoch);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail, aliceEpoch);

    // Switch identity to Bob -> every cache must be wiped immediately.
    syncDialogCacheIdentity(accountIdentityKey({
      name: "Bob", googleName: "Bob", email: "bob@example.com",
      image: null, displayName: null, icon: null, avatarUrl: null,
    }));

    expect(getCachedWorkspacePages()).toBeNull();
    expect(getCachedProjectDetail("proj-1")).toBeNull();
    expect(getCachedPlan()).toBeNull();
    expect(getCachedCustomInstructions()).toBeNull();
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedTrash()).toBeNull();
    expect(getCachedNoteRevisions("p1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();

    // A late response from Alice's epoch must NOT pollute Bob's cache.
    setCachedWorkspacePages([{ id: "stale", kind: "note", title: "Stale", icon: null }], aliceEpoch);
    setCachedProjectDetail(sampleProjectDetail, aliceEpoch);
    setCachedPlan(samplePlan, aliceEpoch);
    setCachedCustomInstructions("Alice secret", aliceEpoch);
    setCachedPageShare("p1", sampleShare, aliceEpoch);
    setCachedTrash(sampleTrash, aliceEpoch);
    setCachedNoteRevisions("p1", sampleRevisions, aliceEpoch);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail, aliceEpoch);

    expect(getCachedWorkspacePages()).toBeNull();
    expect(getCachedProjectDetail("proj-1")).toBeNull();
    expect(getCachedPlan()).toBeNull();
    expect(getCachedCustomInstructions()).toBeNull();
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedTrash()).toBeNull();
    expect(getCachedNoteRevisions("p1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();
  });

  it("clears all dialog caches when another tab broadcasts an identity change", () => {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: Event) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });
    setCachedPlan(samplePlan);
    setCachedCustomInstructions("From tab A");
    setCachedTrash(sampleTrash);
    setCachedPageShare("p1", sampleShare);
    setCachedProjectDetail(sampleProjectDetail);
    const epochBefore = getDialogCacheEpoch();

    // Simulate another tab firing the cross-tab identity change storage event.
    for (const fn of listeners.get("storage") ?? []) {
      fn({ key: IDENTITY_CHANGE_STORAGE_KEY } as StorageEvent);
    }

    expect(getDialogCacheEpoch()).toBeGreaterThan(epochBefore);
    expect(getCachedPlan()).toBeNull();
    expect(getCachedCustomInstructions()).toBeNull();
    expect(getCachedTrash()).toBeNull();
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedProjectDetail("proj-1")).toBeNull();
  });

  it("clears caches on sign-out and account store reset", () => {
    setCachedPlan(samplePlan);
    setCachedCustomInstructions("Keep it short.");
    clearDialogCaches();
    expect(getCachedPlan()).toBeNull();
    expect(getCachedCustomInstructions()).toBeNull();

    setCachedPlan(samplePlan);
    resetAccountStore();
    expect(getCachedPlan()).toBeNull();
  });
});

describe("dialog-cache SWR merge helpers", () => {
  it("refreshes attach-pages titles and drops deleted pages while keeping user selections", () => {
    const selected = [
      { id: "p1", kind: "note" as const, title: "Old Title", icon: null },
      { id: "gone", kind: "note" as const, title: "Trashed", icon: null },
    ];
    const live = [
      { id: "p1", kind: "note" as const, title: "New Title", icon: "✨" },
      { id: "p2", kind: "slides" as const, title: "Deck", icon: null },
    ];
    expect(mergeAttachPagesRefresh(selected, live)).toEqual([
      { id: "p1", kind: "note", title: "New Title", icon: "✨" },
    ]);
  });
});

describe("dialog-cache mutation invalidations", () => {
  beforeEach(() => {
    resetDialogCaches();
  });

  it("prevents stale trash GET from resurrecting mutated trash items and invalidates on page trash", () => {
    const epoch = getDialogCacheEpoch();
    const seqBeforeMutation = getTrashMutationSeq();
    setCachedTrash(sampleTrash, epoch);

    // User restores/deletes an item while a background GET was in flight.
    mutateCachedTrash(() => [], epoch);
    expect(getCachedTrash()).toEqual([]);

    // Pre-mutation GET finishes late -> rejected.
    expect(setCachedTrash(sampleTrash, epoch, seqBeforeMutation)).toBe(false);
    expect(getCachedTrash()).toEqual([]);

    // Moving a page to trash invalidates trash, shares, revisions, and strips page refs.
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Spec Doc", icon: null }]);
    setCachedProjectDetail(sampleProjectDetail);
    setCachedPageShare("p1", sampleShare);
    setCachedNoteRevisions("p1", sampleRevisions);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail);

    onCachedPagesTrashed(["p1"]);
    expect(getCachedTrash()).toBeNull();
    expect(getCachedWorkspacePages()).toEqual([]);
    expect(getCachedProjectDetail("proj-1")?.notes).toEqual([]);
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedNoteRevisions("p1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();
  });

  it("updates target share and invalidates other share entries when inheritance may change", () => {
    const epoch = getDialogCacheEpoch();
    setCachedPageShare("parent", sampleShare, epoch);
    setCachedPageShare("child", { ...sampleShare, active: false, hasParent: true }, epoch);

    const unpublished: NoteShareState = { ...sampleShare, active: false };
    updateCachedPageShare("parent", unpublished, { enabled: false }, epoch);

    expect(getCachedPageShare("parent")).toEqual(unpublished);
    expect(getCachedPageShare("child")).toBeNull();

    // excludeFromParent also clears cached descendants and bumps shareMutationSeq.
    setCachedPageShare("grandchild", { ...sampleShare, active: false, hasParent: true }, epoch);
    const seqBeforeExclude = getPageShareMutationSeq();
    const excluded: NoteShareState = { ...sampleShare, excludeFromParent: true, hasParent: true };
    updateCachedPageShare("child", excluded, { excludeFromParent: true }, epoch);
    expect(getCachedPageShare("child")).toEqual(excluded);
    expect(getCachedPageShare("grandchild")).toBeNull();
    expect(setCachedPageShare("grandchild", sampleShare, epoch, seqBeforeExclude)).toBe(false);
    expect(getCachedPageShare("grandchild")).toBeNull();

    // Parent/group moves invalidate all shares and reject pre-move in-flight GETs.
    const seqBeforeMove = getPageShareMutationSeq();
    invalidateAllPageShares();
    expect(getCachedPageShare("child")).toBeNull();
    expect(setCachedPageShare("child", sampleShare, epoch, seqBeforeMove)).toBe(false);
    expect(getCachedPageShare("child")).toBeNull();
  });

  it("invalidates cached plan on billing changes and blocks stale pre-purchase GETs", () => {
    const epoch = getDialogCacheEpoch();
    const freePlan: PlanInfo = { ...samplePlan, plan: "free" };
    setCachedPlan(freePlan, epoch);
    const seqBeforePurchase = getPlanMutationSeq();

    invalidateCachedPlan();
    expect(getCachedPlan()).toBeNull();

    // Stale pre-purchase GET cannot repopulate the cache with Free.
    expect(setCachedPlan(freePlan, epoch, seqBeforePurchase)).toBe(false);
    expect(getCachedPlan()).toBeNull();

    // Fresh post-purchase GET succeeds.
    const seqAfterPurchase = getPlanMutationSeq();
    expect(setCachedPlan(samplePlan, epoch, seqAfterPurchase)).toBe(true);
    expect(getCachedPlan()?.plan).toBe("pro");
  });

  it("rejects pre-save custom instructions GET cache writes while allowing post-save refetch writes", () => {
    const epoch = getDialogCacheEpoch();
    setCachedCustomInstructions("Old instructions", epoch);
    const seqBeforeSave = getCustomInstructionsMutationSeq();

    saveCachedCustomInstructions("New saved instructions", epoch);
    expect(getCachedCustomInstructions()).toBe("New saved instructions");

    // Pre-save GET cannot overwrite the cache with the older text (signaling caller to refetch once).
    expect(setCachedCustomInstructions("Old instructions", epoch, seqBeforeSave)).toBe(false);
    expect(getCachedCustomInstructions()).toBe("New saved instructions");

    // Refetch started with the current seq writes through.
    const seqAfterSave = getCustomInstructionsMutationSeq();
    expect(setCachedCustomInstructions("New saved instructions", epoch, seqAfterSave)).toBe(true);
    expect(getCachedCustomInstructions()).toBe("New saved instructions");
  });

  it("enforces character size budgets on revision details cache", () => {
    const bigText = "x".repeat(1_200_000);
    const makeRev = (id: string): NoteRevisionDetail => ({
      ...sampleRevisionDetail,
      id,
      blocks: [{
        id: `b-${id}`,
        type: "paragraph",
        props: { backgroundColor: "default", textColor: "default", textAlignment: "left" },
        content: [{ type: "text", text: bigText, styles: {} }],
        children: [],
      }],
    });
    setCachedNoteRevisionDetail("p1", "r1", makeRev("r1"));
    setCachedNoteRevisionDetail("p1", "r2", makeRev("r2"));
    // Both exceed the 2 MiB char budget together, so r1 is evicted while r2 stays.
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r2")?.id).toBe("r2");
  });

  it("projects workspace pages lazily without eager copying", () => {
    const raw = [{ id: "p1", kind: "note" as const, title: "Spec", icon: "📄", updatedAt: "2026-12-03T10:00:00Z", extra: "ignored" }];
    setCachedWorkspacePages(raw);
    expect(getCachedWorkspacePages()).toEqual([
      { id: "p1", kind: "note", title: "Spec", icon: "📄", updatedAt: "2026-12-03T10:00:00Z" },
    ]);
  });

  it("patches/invalidates project detail, revisions, and assistant messages on mutations", () => {
    setCachedProjectDetail(sampleProjectDetail);
    patchCachedProjectDetail("proj-1", (d) => ({ ...d, name: "Renamed" }));
    expect(getCachedProjectDetail("proj-1")?.name).toBe("Renamed");
    invalidateCachedProjectDetail("proj-1");
    expect(getCachedProjectDetail("proj-1")).toBeNull();

    setCachedNoteRevisions("p1", sampleRevisions);
    invalidateCachedNoteRevisions("p1");
    expect(getCachedNoteRevisions("p1")).toBeNull();

    // Stale GET /revisions started before invalidation, page update, or trash must not repopulate the cache.
    const seqBeforeInvalidate = getNoteRevisionsMutationSeq();
    invalidateCachedNoteRevisions("p1");
    expect(setCachedNoteRevisions("p1", sampleRevisions, getDialogCacheEpoch(), seqBeforeInvalidate)).toBe(false);
    expect(getCachedNoteRevisions("p1")).toBeNull();

    const seqBeforeUpdate = getNoteRevisionsMutationSeq();
    onCachedPageUpdated({ id: "p1", kind: "note", title: "Updated", icon: "🌟" });
    expect(setCachedNoteRevisions("p1", sampleRevisions, getDialogCacheEpoch(), seqBeforeUpdate)).toBe(false);
    expect(getCachedNoteRevisions("p1")).toBeNull();

    const seqBeforeTrash = getNoteRevisionsMutationSeq();
    onCachedPagesTrashed(["p1"]);
    expect(setCachedNoteRevisions("p1", sampleRevisions, getDialogCacheEpoch(), seqBeforeTrash)).toBe(false);
    expect(getCachedNoteRevisions("p1")).toBeNull();

    const seqFresh = getNoteRevisionsMutationSeq();
    expect(setCachedNoteRevisions("p1", sampleRevisions, getDialogCacheEpoch(), seqFresh)).toBe(true);
    expect(getCachedNoteRevisions("p1")).toEqual(sampleRevisions);

    setCachedNoteRevisions("p1", sampleRevisions);
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Old", icon: null }]);
    onCachedPageUpdated({ id: "p1", kind: "note", title: "Updated", icon: "🌟" });
    expect(getCachedWorkspacePages()?.[0]?.title).toBe("Updated");
    expect(getCachedNoteRevisions("p1")).toBeNull();

    setCachedTrash(sampleTrash);
    onCachedPageCreated({ id: "t1", kind: "note", title: "Old Draft", icon: "📝" });
    expect(getCachedTrash()).toEqual([]);
    expect(getCachedWorkspacePages()?.some((p) => p.id === "t1")).toBe(true);
  });

  it("preserves projectId/groupId on cached workspace picker pages and keeps project detail pages in sync across mutations", () => {
    setCachedWorkspacePages([
      { id: "p1", kind: "note", title: "In Project", icon: null, groupId: "proj-1", projectId: "proj-1" },
      { id: "p2", kind: "note", title: "External", icon: null, groupId: null, projectId: null },
    ]);
    expect(getCachedWorkspacePages()).toEqual([
      { id: "p1", kind: "note", title: "In Project", icon: null, groupId: "proj-1", projectId: "proj-1" },
      { id: "p2", kind: "note", title: "External", icon: null, groupId: null, projectId: null },
    ]);

    setCachedProjectDetail({
      ...sampleProjectDetail,
      pages: [{ id: "p1", kind: "note", title: "In Project", icon: null }],
    });
    onCachedPageUpdated({ id: "p1", kind: "note", title: "Renamed In Project", icon: "📌" });
    expect(getCachedProjectDetail("proj-1")?.pages?.[0]?.title).toBe("Renamed In Project");

    onCachedProjectChanged({ source: "workspace", action: "updated", projectId: "proj-1", name: "Unified Name" });
    expect(getCachedProjectDetail("proj-1")?.name).toBe("Unified Name");

    onCachedProjectChanged({ source: "workspace", action: "pages-moved" });
    expect(getCachedProjectDetail("proj-1")).toBeNull();

    setCachedProjectDetail(sampleProjectDetail);
    onCachedProjectChanged({ source: "chat", action: "deleted", projectId: "proj-1" });
    expect(getCachedProjectDetail("proj-1")).toBeNull();
    expect(getCachedWorkspacePages()?.[0]).toMatchObject({ id: "p1", groupId: null, projectId: null });

    setCachedProjectDetail(sampleProjectDetail);
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "In Project", icon: null, groupId: "proj-1", projectId: "proj-1" }]);
    onCachedProjectChanged({ source: "workspace", action: "deleted", projectId: "proj-1" });
    expect(getCachedProjectDetail("proj-1")).toBeNull();
    expect(getCachedWorkspacePages()?.[0]).toMatchObject({ id: "p1", groupId: null, projectId: null });
  });

  it("skips writing ProjectHub updateDetail to cache when identity changes mid-mutation", () => {
    const epochBefore = getDialogCacheEpoch();
    setCachedProjectDetail(sampleProjectDetail, epochBefore);

    // Same epoch writes through.
    applyProjectDetailUpdate(
      sampleProjectDetail,
      "proj-1",
      (prev) => ({ ...prev, instructions: "Updated under Alice" }),
      epochBefore,
    );
    expect(getCachedProjectDetail("proj-1")?.instructions).toBe("Updated under Alice");

    // Identity changes while a mutation is in flight -> cache clears and stale epoch write is skipped.
    clearDialogCaches();
    expect(getCachedProjectDetail("proj-1")).toBeNull();

    applyProjectDetailUpdate(
      sampleProjectDetail,
      "proj-1",
      (prev) => ({ ...prev, instructions: "Stale Alice mutation" }),
      epochBefore,
    );
    expect(getCachedProjectDetail("proj-1")).toBeNull();
  });
});

describe("Web dialogs render cached data immediately without a loading state", () => {
  beforeEach(() => {
    resetDialogCaches();
    vi.unstubAllGlobals();
  });

  it("renders NoteTrashDialog with cached trash items disabled until verified and no loading indicator", () => {
    setCachedTrash(sampleTrash);
    const html = renderToStaticMarkup(<NoteTrashDialog onClose={() => {}} />);
    expect(html).toContain("Old Draft");
    expect(html).not.toContain("Loading trash");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Empty trash<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Restore<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Delete forever<\/button>/);
  });

  it("renders PlanSettings with cached plan and disables billing actions until verified", () => {
    setCachedPlan(samplePlan);
    const html = renderToStaticMarkup(<PlanSettings />);
    expect(html).toContain("Pro");
    expect(html).not.toContain("Loading…");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Manage subscription<\/button>/);
  });

  it("renders NoteHistoryDialog with cached revisions and wide-layout newest revision detail without loading, with Restore disabled until verified", () => {
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    setCachedNoteRevisions("p1", sampleRevisions);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail);

    const html = renderToStaticMarkup(
      <NoteHistoryDialog noteId="p1" getVersion={() => 1} flush={async () => true} onRestored={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain("Spec Doc v1");
    expect(html).toContain("Hello cached revision");
    expect(html).not.toContain("Loading history");
    expect(html).not.toContain("Loading version");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Restore this version<\/button>/);
  });

  it("renders NoteShareDialog with cached share state disabled until verified", () => {
    setCachedPageShare("p1", sampleShare);
    const html = renderToStaticMarkup(<NoteShareDialog pageId="p1" onClose={() => {}} />);
    expect(html).toContain("https://app.notefable.com/s/tok-1");
    expect(html).not.toContain("Loading…");
    // Unverified cached state disables copy/open/toggles/expiry/unpublish (no active external <a> link).
    expect(html).not.toContain("<a ");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Open link"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*class="notion-button notes-share-copy"[^>]*>.*<span>Copy link<\/span><\/button>/);
    expect(html).toMatch(/<button[^>]*role="switch"[^>]*disabled=""/);
    expect(html).toMatch(/<select[^>]*disabled=""[^>]*class="notes-share-select"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Unpublish<\/button>/);
  });

  it("disables ProjectKnowledgeDialog mutations until detail and pages are verified", () => {
    setCachedWorkspacePages([
      { id: "p1", kind: "note", title: "Spec Doc", icon: "📄" },
      { id: "p2", kind: "note", title: "Roadmap", icon: "🗺️" },
    ]);
    const unverifiedHtml = renderToStaticMarkup(
      <ProjectKnowledgeDialog
        project={sampleProjectSummary}
        detail={sampleProjectDetail}
        detailVerified={false}
        onClose={() => {}}
        onDetailUpdated={() => {}}
        onProjectSaved={() => {}}
      />,
    );
    expect(unverifiedHtml).toContain("Add from Workspace");
    expect(unverifiedHtml).toContain("Spec Doc");
    expect(unverifiedHtml).toContain("Roadmap");
    expect(unverifiedHtml).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    expect(unverifiedHtml).not.toContain("Upload file");
  });

  it("renders ChatProjectSettings and ProjectHub with cached detail and pages disabled until verified", () => {
    setCachedProjectDetail(sampleProjectDetail);
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Spec Doc", icon: "📄" }]);

    const settingsHtml = renderToStaticMarkup(
      <ChatProjectSettings project={sampleProjectSummary} onClose={() => {}} onSaved={() => {}} />,
    );
    expect(settingsHtml).toContain("Be concise and cite page names.");
    expect(settingsHtml).toContain("Spec Doc");
    expect(settingsHtml).not.toContain("Loading…");
    expect(settingsHtml).toMatch(/<textarea[^>]*disabled=""/);
    expect(settingsHtml).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Remove Spec Doc"/);
    expect(settingsHtml).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    expect(settingsHtml).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Save<\/button>/);

    const hubHtml = renderToStaticMarkup(
      <ProjectHub
        project={sampleProjectSummary}
        sessions={[]}
        onOpenChat={() => {}}
        onOpenNote={() => {}}
        onProjectSaved={() => {}}
        onUpdateProject={async () => null}
        onDeleteProject={async () => true}
        onOpenOverview={() => {}}
      />,
    );
    expect(hubHtml).toContain("Be concise and cite page names.");
    expect(hubHtml).not.toContain("Loading…");
  });

  it("renders the unified delete-project confirmation text in ChatActions", () => {
    const html = renderToStaticMarkup(
      <ChatActions
        action={{ kind: "deleteProject", project: sampleProjectSummary }}
        projects={[sampleProjectSummary]}
        onClose={() => {}}
        onAction={() => {}}
        onUpdate={async () => true}
        onDelete={async () => true}
        onProject={async () => true}
      />,
    );
    expect(html).toContain(
      "“Launch Plan” will be deleted. Its chats and pages are kept and move out of the project. Its instructions and uploaded files are deleted.",
    );
  });
});

describe("page list callers never hang on Loading when stale restarts are exhausted", () => {
  const settle = async (ticks = 6) => {
    for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  function setupDom() {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    (dom.window.HTMLElement.prototype as unknown as { showModal: () => void }).showModal = function showModal() {};
    const win = dom.window as unknown as Record<string, unknown>;
    win.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    win.history = { state: null, pushState: () => {}, replaceState: () => {}, back: () => {} };
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return storage.size; },
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    return { dom, container, root };
  }

  async function exhaustThreeRestarts(resolvers: ((res: Response) => void)[]) {
    for (let round = 0; round < 3; round += 1) {
      expect(resolvers.length, `round ${round + 1} fetch`).toBe(round + 1);
      invalidateWorkspacePageList();
      resolvers[round](Response.json({
        pages: [{ id: `secret-${round}`, kind: "note", title: `Old identity secret ${round}`, icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }],
      }));
      await settle();
    }
  }

  afterEach(() => {
    resetWorkspacePageListForTests();
    resetSlidesWizard();
    resetAiGenerate();
    resetDialogCaches();
    vi.unstubAllGlobals();
  });

  it("shows existing error and working Try again in AttachPageDialog", async () => {
    const { dom, root } = setupDom();
    const listResolvers: ((res: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    await act(async () => {
      root.render(<AttachPageDialog initial={[]} onClose={() => {}} onAttach={() => {}} />);
      await settle();
    });
    expect(dom.document.body.textContent).toContain("Loading…");

    await act(async () => { await exhaustThreeRestarts(listResolvers); });

    const textAfterStale = dom.document.body.textContent ?? "";
    expect(textAfterStale).not.toContain("Loading…");
    expect(textAfterStale).not.toContain("Old identity secret");
    expect(textAfterStale).toContain("Could not load your pages.");
    const retry = Array.from(dom.document.body.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Try again");
    expect(retry).toBeTruthy();

    await act(async () => {
      retry!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await settle();
    });
    expect(listResolvers).toHaveLength(4);
    await act(async () => {
      listResolvers[3](Response.json({
        pages: [{ id: "fresh-1", kind: "note", title: "Fresh Attach Page", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }],
      }));
      await settle();
    });
    expect(dom.document.body.textContent).toContain("Fresh Attach Page");
    expect(dom.document.body.textContent).not.toContain("Could not load your pages.");
    await act(async () => { root.unmount(); await settle(); });
  });

  it("shows existing error and working Try again in ChatProjectSettings", async () => {
    const { container, root } = setupDom();
    const listResolvers: ((res: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
      if (url === `/api/chat-projects/${sampleProjectSummary.id}`) {
        return Promise.resolve(Response.json({ project: sampleProjectDetail }));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    }));

    await act(async () => {
      root.render(<ChatProjectSettings project={sampleProjectSummary} onClose={() => {}} onSaved={() => {}} />);
      await settle();
    });
    expect(container.textContent).toContain("Loading…");

    await act(async () => { await exhaustThreeRestarts(listResolvers); });

    const textAfterStale = container.textContent ?? "";
    expect(textAfterStale).not.toContain("Loading…");
    expect(textAfterStale).not.toContain("Old identity secret");
    expect(textAfterStale).toContain("Could not load your pages.");
    const retry = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Try again");
    expect(retry).toBeTruthy();

    await act(async () => {
      retry!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await settle();
    });
    expect(listResolvers).toHaveLength(4);
    await act(async () => {
      listResolvers[3](Response.json({
        pages: [{ id: "fresh-2", kind: "note", title: "Fresh Settings Page", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }],
      }));
      await settle();
    });
    expect(container.textContent).toContain("Fresh Settings Page");
    expect(container.textContent).not.toContain("Could not load your pages.");
    await act(async () => { root.unmount(); await settle(); });
  });

  it("exits Loading and shows existing error in ProjectKnowledgeDialog and WhiteboardLinkDialog", async () => {
    // 1. ProjectKnowledgeDialog
    {
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        return Promise.reject(new Error(`unexpected ${url}`));
      }));

      await act(async () => {
        root.render(
          <ProjectKnowledgeDialog
            project={sampleProjectSummary}
            detail={sampleProjectDetail}
            onClose={() => {}}
            onDetailUpdated={() => {}}
            onProjectSaved={() => {}}
          />,
        );
        await settle();
      });
      expect(container.textContent).toContain("Loading…");

      await act(async () => { await exhaustThreeRestarts(listResolvers); });

      const textAfterStale = container.textContent ?? "";
      expect(textAfterStale).not.toContain("Loading…");
      expect(textAfterStale).not.toContain("Old identity secret");
      expect(textAfterStale).toContain("Could not load your pages.");
      await act(async () => { root.unmount(); await settle(); });
    }

    // 2. WhiteboardLinkDialog
    {
      resetWorkspacePageListForTests();
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        return Promise.reject(new Error(`unexpected ${url}`));
      }));

      await act(async () => {
        root.render(
          <WhiteboardLinkDialog
            mode="link"
            currentPageId="wb-1"
            onPickPage={() => {}}
            onClose={() => {}}
          />,
        );
        await settle();
      });
      expect(container.textContent).toContain("Loading pages…");

      await act(async () => { await exhaustThreeRestarts(listResolvers); });

      const textAfterStale = container.textContent ?? "";
      expect(textAfterStale).not.toContain("Loading pages…");
      expect(textAfterStale).not.toContain("Old identity secret");
      expect(textAfterStale).toContain("Failed to load pages.");
      await act(async () => { root.unmount(); await settle(); });
    }
  });

  it("shows existing error and working Try again in SlidesWizardHost and AiGenerateHost note pickers", async () => {
    // 1. SlidesWizardHost
    {
      const { container, root } = setupDom();
      // 窓の本体は遅延読み込みなので、先に読み込んでおく（読み込み中の表示ではなく、ノート選択の表示を確かめる）。
      await preloadAiCreationDialogs();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url === "/api/pages/slides/outline") return Promise.resolve(Response.json({ scope: "scope-slides-stale" }));
        if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        if (url === "/api/account") return Promise.resolve(Response.json({ configured: false, billing: false, user: null }));
        return Promise.reject(new Error(`unexpected ${url}`));
      }));

      await act(async () => {
        openSlidesWizard({ entry: { type: "new" }, model: "luna" });
        await settle();
        updateSlidesDraft((draft) => ({ ...draft, source: { ...draft.source, type: "notes" } }));
        setSlidesPicker(true);
        root.render(<SlidesWizardHost />);
        await settle();
      });
      expect(container.textContent).toContain("Loading…");

      await act(async () => { await exhaustThreeRestarts(listResolvers); });

      const textAfterStale = container.textContent ?? "";
      expect(textAfterStale).not.toContain("Loading…");
      expect(textAfterStale).not.toContain("Old identity secret");
      expect(textAfterStale).toContain("Could not load your notes.");
      const retry = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Try again");
      expect(retry).toBeTruthy();

      await act(async () => {
        retry!.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });
      expect(listResolvers).toHaveLength(4);
      await act(async () => {
        listResolvers[3](Response.json({
          pages: [{ id: "fresh-slide-note", kind: "note", title: "Fresh Wizard Note", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }],
        }));
        await settle();
      });
      expect(container.textContent).toContain("Fresh Wizard Note");
      expect(container.textContent).not.toContain("Could not load your notes.");
      await act(async () => { root.unmount(); await settle(); });
    }

    // 2. AiGenerateHost
    {
      resetWorkspacePageListForTests();
      resetAiGenerate();
      const { container, root } = setupDom();
      const listResolvers: ((res: Response) => void)[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string) => {
        if (url === "/api/pages/generate") return Promise.resolve(Response.json({ scope: "scope-ai-stale" }));
        if (url === "/api/pages") return new Promise<Response>((resolve) => { listResolvers.push(resolve); });
        if (url === "/api/account") return Promise.resolve(Response.json({ configured: false, billing: false, user: null }));
        return Promise.reject(new Error(`unexpected ${url}`));
      }));

      await act(async () => {
        openAiGenerate({ kind: "note", model: "luna" });
        await settle();
        setAiGeneratePicker(true);
        root.render(<AiGenerateHost kinds={["note", "whiteboard", "slides"]} />);
        await settle();
      });
      expect(container.textContent).toContain("Loading…");

      await act(async () => { await exhaustThreeRestarts(listResolvers); });

      const textAfterStale = container.textContent ?? "";
      expect(textAfterStale).not.toContain("Loading…");
      expect(textAfterStale).not.toContain("Old identity secret");
      expect(textAfterStale).toContain("Could not load your notes.");
      const retry = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Try again");
      expect(retry).toBeTruthy();

      await act(async () => {
        retry!.dispatchEvent(new window.Event("click", { bubbles: true }));
        await settle();
      });
      expect(listResolvers).toHaveLength(4);
      await act(async () => {
        listResolvers[3](Response.json({
          pages: [{ id: "fresh-ai-note", kind: "note", title: "Fresh AI Note", icon: null, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }],
        }));
        await settle();
      });
      expect(container.textContent).toContain("Fresh AI Note");
      expect(container.textContent).not.toContain("Could not load your notes.");
      await act(async () => { root.unmount(); await settle(); });
    }
  });
});
