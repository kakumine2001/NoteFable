import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {},
}));

import { PAGE_FULL_SELECT, PAGE_SUMMARY_SELECT, pickPageSummary, resolveParent, serializePageRow, setSubtreeGroup } from "./note-tree-server";

describe("note-tree-server unified project mapping", () => {
  it("never selects legacy NotePage.groupId and mirrors projectId onto groupId in serialized rows", () => {
    expect("groupId" in PAGE_SUMMARY_SELECT).toBe(false);
    expect("groupId" in PAGE_FULL_SELECT).toBe(false);
    expect(PAGE_SUMMARY_SELECT.projectId).toBe(true);
    expect(PAGE_FULL_SELECT.projectId).toBe(true);

    expect(serializePageRow({ id: "p1", title: "Note", projectId: "proj-1" })).toEqual({
      id: "p1",
      title: "Note",
      projectId: "proj-1",
      groupId: "proj-1",
    });
    expect(serializePageRow({ id: "p2", title: "Root", projectId: null })).toEqual({
      id: "p2",
      title: "Root",
      projectId: null,
      groupId: null,
    });
    expect(pickPageSummary({ id: "p1", title: "Note", projectId: "proj-1", blocks: [{ secret: true }], deletedAt: null })).toEqual({
      id: "p1",
      title: "Note",
      projectId: "proj-1",
      groupId: "proj-1",
    });
  });

  it("updates NotePage.projectId for the subtree and removes redundant ChatProjectNote links", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ id: "c1" }, { id: "c2" }]);
    const executeRaw = vi.fn().mockResolvedValue(3);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $queryRaw: queryRaw,
      $executeRaw: executeRaw,
      chatProjectNote: { deleteMany },
    } as never;

    const ids = await setSubtreeGroup(tx, "mine", "p1", "proj-1");
    expect(ids).toEqual(["p1", "c1", "c2"]);
    const updateSql = executeRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(updateSql.sql).toContain('SET "projectId" = ');
    expect(updateSql.sql).not.toContain('"groupId"');
    expect(updateSql.values).toEqual(["proj-1", ["p1", "c1", "c2"], "mine"]);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { projectId: "proj-1", noteId: { in: ["p1", "c1", "c2"] } },
    });
  });

  it("skips ChatProjectNote cleanup when removing a subtree from its project", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const executeRaw = vi.fn().mockResolvedValue(1);
    const deleteMany = vi.fn();
    const tx = {
      $queryRaw: queryRaw,
      $executeRaw: executeRaw,
      chatProjectNote: { deleteMany },
    } as never;

    const ids = await setSubtreeGroup(tx, "mine", "p1", null);
    expect(ids).toEqual(["p1"]);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("reads the parent page's unified projectId when resolving a parent", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "parent-1", projectId: "proj-2" });
    const queryRaw = vi.fn().mockResolvedValue([]);
    const tx = { notePage: { findFirst }, $queryRaw: queryRaw } as never;

    const parent = await resolveParent(tx, "mine", "child-1", "parent-1");
    expect(parent).toEqual({ id: "parent-1", projectId: "proj-2" });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: "parent-1", userId: "mine", deletedAt: null },
      select: { id: true, projectId: true },
    });
  });
});
