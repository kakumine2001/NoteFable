import { describe, expect, it } from "vitest";
import {
  runUnifiedProjectBackfill,
  type BackfillChatProject,
  type BackfillNoteGroup,
  type BackfillNotePage,
  type BackfillSnapshot,
} from "./project-migration-backfill";

const d = (iso: string) => new Date(iso);

const chatProject = (over: Partial<BackfillChatProject> & { id: string; userId: string; name: string; createdAt: Date }): BackfillChatProject => ({
  position: 0,
  description: null,
  icon: null,
  color: null,
  pinned: false,
  instructions: null,
  updatedAt: over.createdAt,
  ...over,
});

const noteGroup = (over: Partial<BackfillNoteGroup> & { id: string; userId: string; name: string; createdAt: Date }): BackfillNoteGroup => ({
  position: 0,
  ...over,
});

const notePage = (over: Partial<BackfillNotePage> & { id: string; userId: string }): BackfillNotePage => ({
  groupId: null,
  projectId: null,
  deletedAt: null,
  ...over,
});

describe("unified project migration backfill rules", () => {
  it("handles an empty database without error", () => {
    const empty: BackfillSnapshot = { chatProjects: [], noteGroups: [], notePages: [], projectNotes: [] };
    expect(runUnifiedProjectBackfill(empty)).toEqual(empty);
  });

  it("merges same-named groups into existing ChatProjects (trimmed, case-insensitive, oldest match) and collapses duplicate group names", () => {
    const input: BackfillSnapshot = {
      chatProjects: [
        chatProject({ id: "cp-old", userId: "u1", name: "Work", icon: "briefcase", color: "blue", pinned: true, instructions: "Be brief", createdAt: d("2026-01-01T00:00:00Z") }),
        chatProject({ id: "cp-new", userId: "u1", name: "  work ", createdAt: d("2026-02-01T00:00:00Z") }),
        chatProject({ id: "cp-u2", userId: "u2", name: "Work", createdAt: d("2026-01-01T00:00:00Z") }),
      ],
      noteGroups: [
        // Matches u1's oldest "Work" ChatProject -> merges into cp-old, no new project created.
        noteGroup({ id: "ng-work", userId: "u1", name: "  WORK\t", position: 0, createdAt: d("2026-03-01T00:00:00Z") }),
        // Two unmatched groups with same trimmed case-insensitive name -> collapse into the earliest by (position, createdAt, id).
        noteGroup({ id: "ng-study-2", userId: "u1", name: "study ", position: 3, createdAt: d("2026-01-05T00:00:00Z") }),
        noteGroup({ id: "ng-study-1", userId: "u1", name: " Study", position: 1, createdAt: d("2026-02-05T00:00:00Z") }),
        // Unmatched group for u2 with same name as u1's Study -> u2 gets its own project (never cross-user).
        noteGroup({ id: "ng-u2-study", userId: "u2", name: "Study", position: 0, createdAt: d("2026-01-10T00:00:00Z") }),
      ],
      notePages: [
        notePage({ id: "p-work", userId: "u1", groupId: "ng-work" }),
        notePage({ id: "p-work-trashed", userId: "u1", groupId: "ng-work", deletedAt: d("2026-04-01T00:00:00Z") }),
        notePage({ id: "p-s1", userId: "u1", groupId: "ng-study-1" }),
        notePage({ id: "p-s2", userId: "u1", groupId: "ng-study-2" }),
        notePage({ id: "p-none", userId: "u1", groupId: null }),
        notePage({ id: "p-u2", userId: "u2", groupId: "ng-u2-study" }),
      ],
      projectNotes: [
        // p-work moved into cp-old -> explicit link stays valid (guarantees priority in AI context).
        { projectId: "cp-old", noteId: "p-work", position: 0 },
        // p-s1 is in ng-study-1, NOT cp-old -> external link stays.
        { projectId: "cp-old", noteId: "p-s1", position: 1 },
        // p-none has no project -> external link stays.
        { projectId: "cp-old", noteId: "p-none", position: 2 },
      ],
    };

    const result = runUnifiedProjectBackfill(input);

    // u1: cp-old (pos 0), cp-new (pos 1), ng-study-1 (reused id, trimmed "Study", pos 2).
    const u1Projects = result.chatProjects.filter((p) => p.userId === "u1").sort((a, b) => a.position - b.position);
    expect(u1Projects.map((p) => ({ id: p.id, name: p.name, position: p.position, pinned: p.pinned, icon: p.icon, instructions: p.instructions }))).toEqual([
      { id: "cp-old", name: "Work", position: 0, pinned: true, icon: "briefcase", instructions: "Be brief" },
      { id: "cp-new", name: "  work ", position: 1, pinned: false, icon: null, instructions: null },
      { id: "ng-study-1", name: "Study", position: 2, pinned: false, icon: null, instructions: null },
    ]);

    // u2: cp-u2 (pos 0), ng-u2-study (pos 1).
    const u2Projects = result.chatProjects.filter((p) => p.userId === "u2").sort((a, b) => a.position - b.position);
    expect(u2Projects.map((p) => ({ id: p.id, name: p.name, position: p.position }))).toEqual([
      { id: "cp-u2", name: "Work", position: 0 },
      { id: "ng-u2-study", name: "Study", position: 1 },
    ]);

    // Page memberships (including trashed pages and collapsed same-name groups).
    expect(Object.fromEntries(result.notePages.map((p) => [p.id, p.projectId]))).toEqual({
      "p-work": "cp-old",
      "p-work-trashed": "cp-old",
      "p-s1": "ng-study-1",
      "p-s2": "ng-study-1",
      "p-none": null,
      "p-u2": "ng-u2-study",
    });

    // All explicit ChatProjectNote links (both in-project and external) are preserved.
    expect(result.projectNotes).toEqual([
      { projectId: "cp-old", noteId: "p-work", position: 0 },
      { projectId: "cp-old", noteId: "p-s1", position: 1 },
      { projectId: "cp-old", noteId: "p-none", position: 2 },
    ]);

    // Re-running the backfill is completely idempotent (even if converted group had earlier createdAt).
    const rerun = runUnifiedProjectBackfill(result);
    expect(rerun).toEqual(result);
  });

  it("orders converted groups after existing ChatProjects in their original Workspace order, and preserves >50 combined projects", () => {
    const existing = Array.from({ length: 30 }, (_, i) =>
      chatProject({ id: `cp-${String(i).padStart(2, "0")}`, userId: "u1", name: `Chat ${i}`, createdAt: new Date(1000 + i * 1000) }),
    );
    const groups = Array.from({ length: 30 }, (_, i) =>
      noteGroup({ id: `ng-${String(i).padStart(2, "0")}`, userId: "u1", name: `Folder ${i}`, position: 100 + i * 5, createdAt: new Date(500 + i * 1000) }),
    );
    const result = runUnifiedProjectBackfill({
      chatProjects: existing,
      noteGroups: [...groups].reverse(),
      notePages: [notePage({ id: "p0", userId: "u1", groupId: "ng-00" })],
      projectNotes: [],
    });

    // All 60 projects kept (never dropped or rejected by the 50-project creation limit).
    expect(result.chatProjects).toHaveLength(60);
    const sorted = [...result.chatProjects].sort((a, b) => a.position - b.position);
    expect(sorted.slice(0, 30).map((p) => p.id)).toEqual(existing.map((p) => p.id));
    expect(sorted.slice(30).map((p) => p.id)).toEqual(groups.map((g) => g.id));
    expect(sorted.map((p) => p.position)).toEqual(Array.from({ length: 60 }, (_, i) => i));
    expect(result.notePages[0].projectId).toBe("ng-00");
    // Re-running is idempotent even though ng-00 has an earlier createdAt than cp-00.
    expect(runUnifiedProjectBackfill(result)).toEqual(result);
  });

  it("falls back to a deterministic ID if a NoteGroup ID collides with an unrelated ChatProject ID", () => {
    const result = runUnifiedProjectBackfill({
      chatProjects: [
        chatProject({ id: "shared-id", userId: "u2", name: "Other", createdAt: d("2026-01-01T00:00:00Z") }),
      ],
      noteGroups: [
        noteGroup({ id: "shared-id", userId: "u1", name: "Ideas", position: 0, createdAt: d("2026-01-02T00:00:00Z") }),
      ],
      notePages: [
        notePage({ id: "p1", userId: "u1", groupId: "shared-id" }),
      ],
      projectNotes: [],
    });

    const u1Project = result.chatProjects.find((p) => p.userId === "u1")!;
    expect(u1Project.id).toMatch(/^prj_[0-9a-f]{24}$/);
    expect(u1Project.name).toBe("Ideas");
    expect(u1Project.position).toBe(0);
    expect(result.notePages[0].projectId).toBe(u1Project.id);
    expect(runUnifiedProjectBackfill(result)).toEqual(result);
  });
});
