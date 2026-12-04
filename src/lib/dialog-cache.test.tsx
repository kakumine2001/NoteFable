import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatProjectSettings } from "@/components/chat-project-settings";
import { NoteHistoryDialog } from "@/components/note-history-dialog";
import { NoteShareDialog } from "@/components/note-share-dialog";
import { NoteTrashDialog } from "@/components/note-trash-dialog";
import { ProjectHub } from "@/components/project-hub";
import { resetAccountStore } from "@/lib/account-store";
import type { PlanInfo } from "@/lib/billing-client";
import {
  accountIdentityKey,
  clearDialogCaches,
  deleteCachedSessionMessages,
  getCachedCustomInstructions,
  getCachedNoteChats,
  getCachedNoteRevisionDetail,
  getCachedNoteRevisions,
  getCachedPageShare,
  getCachedPlan,
  getCachedProjectDetail,
  getCachedSessionMessages,
  getCachedTrash,
  getCachedWorkspacePages,
  getDialogCacheEpoch,
  getTrashMutationSeq,
  invalidateCachedNoteRevisions,
  invalidateCachedProjectDetail,
  mergeAttachPagesRefresh,
  mergeCustomInstructionsRefresh,
  mergeProjectSettingsRefresh,
  mutateCachedTrash,
  onCachedPageCreated,
  onCachedPageUpdated,
  onCachedPagesTrashed,
  patchCachedProjectDetail,
  resetDialogCaches,
  setCachedCustomInstructions,
  setCachedNoteChats,
  setCachedNoteRevisionDetail,
  setCachedNoteRevisions,
  setCachedPageShare,
  setCachedPlan,
  setCachedProjectDetail,
  setCachedSessionMessages,
  setCachedTrash,
  setCachedWorkspacePages,
  syncDialogCacheIdentity,
  updateCachedPageShare,
} from "@/lib/dialog-cache";
import type { ChatProjectDetail, ChatProjectSummary, Message } from "@/types/chat";
import type { NoteRevisionDetail, NoteRevisionSummary, NoteShareState, NoteTrashItem } from "@/types/notes";

const samplePlan: PlanInfo = {
  billing: true,
  priceJpy: 300,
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

const sampleMessages: Message[] = [
  { id: "m1", role: "USER", content: "Summarize this page" },
  { id: "m2", role: "ASSISTANT", content: "Here is a short summary." },
];

describe("dialog-cache identity scoping and clearing", () => {
  beforeEach(() => {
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
    setCachedNoteChats("p1", [{ id: "c1", title: "Chat 1", updatedAt: "2026-12-03T10:00:00Z" }], aliceEpoch);
    setCachedSessionMessages("c1", sampleMessages, aliceEpoch);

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
    expect(getCachedNoteChats("p1")).toBeNull();
    expect(getCachedSessionMessages("c1")).toBeNull();

    // A late response from Alice's epoch must NOT pollute Bob's cache.
    setCachedWorkspacePages([{ id: "stale", kind: "note", title: "Stale", icon: null }], aliceEpoch);
    setCachedProjectDetail(sampleProjectDetail, aliceEpoch);
    setCachedPlan(samplePlan, aliceEpoch);
    setCachedCustomInstructions("Alice secret", aliceEpoch);
    setCachedPageShare("p1", sampleShare, aliceEpoch);
    setCachedTrash(sampleTrash, aliceEpoch);
    setCachedNoteRevisions("p1", sampleRevisions, aliceEpoch);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail, aliceEpoch);
    setCachedNoteChats("p1", [{ id: "c1", title: "Chat 1", updatedAt: "2026-12-03T10:00:00Z" }], aliceEpoch);
    setCachedSessionMessages("c1", sampleMessages, aliceEpoch);

    expect(getCachedWorkspacePages()).toBeNull();
    expect(getCachedProjectDetail("proj-1")).toBeNull();
    expect(getCachedPlan()).toBeNull();
    expect(getCachedCustomInstructions()).toBeNull();
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedTrash()).toBeNull();
    expect(getCachedNoteRevisions("p1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();
    expect(getCachedNoteChats("p1")).toBeNull();
    expect(getCachedSessionMessages("c1")).toBeNull();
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
  it("preserves in-progress custom instructions edits while updating untouched state", () => {
    // Untouched -> adopts server value.
    expect(mergeCustomInstructionsRefresh("Old", "Old", "New server")).toEqual({
      initial: "New server",
      draft: "New server",
    });
    // User already typed -> keeps user's draft while updating baseline.
    expect(mergeCustomInstructionsRefresh("Old", "Old + user typing", "New server")).toEqual({
      initial: "New server",
      draft: "Old + user typing",
    });
    // First load (no cached baseline) -> adopts server value.
    expect(mergeCustomInstructionsRefresh(null, "", "Loaded")).toEqual({
      initial: "Loaded",
      draft: "Loaded",
    });
  });

  it("preserves in-progress project settings edits and drops deleted pages on refresh", () => {
    const p1 = { id: "p1", kind: "note" as const, title: "Spec Doc", icon: "📄" };
    const p2 = { id: "p2", kind: "note" as const, title: "Deleted Page", icon: null };
    const p3 = { id: "p3", kind: "whiteboard" as const, title: "Roadmap", icon: null };
    const p1Renamed = { id: "p1", kind: "note" as const, title: "Spec Doc (Updated)", icon: "📘" };

    const freshDetail: ChatProjectDetail = {
      ...sampleProjectDetail,
      instructions: "Server updated instructions",
      notes: [p1Renamed],
    };

    // User edited instructions and selected p1, p2 (deleted), and p3 (still live).
    const merged = mergeProjectSettingsRefresh({
      prevInitial: sampleProjectDetail,
      currentInstructions: "User's unsaved draft",
      currentSelected: [p1, p2, p3],
      freshDetail,
      freshPages: [p1Renamed, p3],
      pagesAreLive: true,
    });

    expect(merged.instructions).toBe("User's unsaved draft");
    expect(merged.selected).toEqual([p1Renamed, p3]);
    expect(merged.initial).toBe(freshDetail);

    // If user didn't edit instructions or selections, adopts fresh server values.
    const untouched = mergeProjectSettingsRefresh({
      prevInitial: sampleProjectDetail,
      currentInstructions: sampleProjectDetail.instructions ?? "",
      currentSelected: sampleProjectDetail.notes,
      freshDetail,
      freshPages: [p1Renamed, p3],
      pagesAreLive: true,
    });

    expect(untouched.instructions).toBe("Server updated instructions");
    expect(untouched.selected).toEqual([p1Renamed]);
  });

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

    // Moving a page to trash invalidates trash, shares, revisions, assistant chats, and strips page refs.
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Spec Doc", icon: null }]);
    setCachedProjectDetail(sampleProjectDetail);
    setCachedPageShare("p1", sampleShare);
    setCachedNoteRevisions("p1", sampleRevisions);
    setCachedNoteRevisionDetail("p1", "r1", sampleRevisionDetail);
    setCachedNoteChats("p1", [{ id: "c1", title: "Chat", updatedAt: "2026-12-03T10:00:00Z" }]);

    onCachedPagesTrashed(["p1"]);
    expect(getCachedTrash()).toBeNull();
    expect(getCachedWorkspacePages()).toEqual([]);
    expect(getCachedProjectDetail("proj-1")?.notes).toEqual([]);
    expect(getCachedPageShare("p1")).toBeNull();
    expect(getCachedNoteRevisions("p1")).toBeNull();
    expect(getCachedNoteRevisionDetail("p1", "r1")).toBeNull();
    expect(getCachedNoteChats("p1")).toBeNull();
  });

  it("updates target share and invalidates other share entries when inheritance may change", () => {
    setCachedPageShare("parent", sampleShare);
    setCachedPageShare("child", { ...sampleShare, active: false, hasParent: true });

    const unpublished: NoteShareState = { ...sampleShare, active: false };
    updateCachedPageShare("parent", unpublished, { enabled: false });

    expect(getCachedPageShare("parent")).toEqual(unpublished);
    expect(getCachedPageShare("child")).toBeNull();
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

    setCachedNoteRevisions("p1", sampleRevisions);
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Old", icon: null }]);
    onCachedPageUpdated({ id: "p1", kind: "note", title: "Updated", icon: "🌟" });
    expect(getCachedWorkspacePages()?.[0]?.title).toBe("Updated");
    expect(getCachedNoteRevisions("p1")).toBeNull();

    setCachedTrash(sampleTrash);
    onCachedPageCreated({ id: "t1", kind: "note", title: "Old Draft", icon: "📝" });
    expect(getCachedTrash()).toEqual([]);
    expect(getCachedWorkspacePages()?.some((p) => p.id === "t1")).toBe(true);

    setCachedSessionMessages("c1", sampleMessages);
    expect(getCachedSessionMessages("c1")).toEqual(sampleMessages);
    deleteCachedSessionMessages("c1");
    expect(getCachedSessionMessages("c1")).toBeNull();
  });
});

describe("Web dialogs render cached data immediately without a loading state", () => {
  beforeEach(() => {
    resetDialogCaches();
    vi.unstubAllGlobals();
  });

  it("renders NoteTrashDialog with cached trash items and no loading indicator", () => {
    setCachedTrash(sampleTrash);
    const html = renderToStaticMarkup(<NoteTrashDialog onClose={() => {}} />);
    expect(html).toContain("Old Draft");
    expect(html).not.toContain("Loading trash");
  });

  it("renders NoteHistoryDialog with cached revisions and wide-layout newest revision detail without loading", () => {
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
  });

  it("renders NoteShareDialog with cached share state and no loading indicator", () => {
    setCachedPageShare("p1", sampleShare);
    const html = renderToStaticMarkup(<NoteShareDialog pageId="p1" onClose={() => {}} />);
    expect(html).toContain("https://app.notefable.com/s/tok-1");
    expect(html).not.toContain("Loading…");
  });

  it("renders ChatProjectSettings and ProjectHub with cached detail and pages without loading", () => {
    setCachedProjectDetail(sampleProjectDetail);
    setCachedWorkspacePages([{ id: "p1", kind: "note", title: "Spec Doc", icon: "📄" }]);

    const settingsHtml = renderToStaticMarkup(
      <ChatProjectSettings project={sampleProjectSummary} onClose={() => {}} onSaved={() => {}} />,
    );
    expect(settingsHtml).toContain("Be concise and cite page names.");
    expect(settingsHtml).toContain("Spec Doc");
    expect(settingsHtml).not.toContain("Loading…");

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
});
