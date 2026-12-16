import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {},
}));

import { PAGE_FULL_SELECT, PAGE_SUMMARY_SELECT, pickPageSummary, resolveParent, serializePageRow, setSubtreeGroup } from "./note-tree-server";

describe("note-tree-server unified project mapping", () => {
  it("selects NotePage.projectId and mirrors it onto wire groupId in serialized rows", () => {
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

  it("updates NotePage.projectId for the subtree without touching explicit ChatProjectNote links", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ id: "c1" }, { id: "c2" }]);
    const executeRaw = vi.fn().mockResolvedValue(3);
    const deleteMany = vi.fn();
    const tx = {
      $queryRaw: queryRaw,
      $executeRaw: executeRaw,
      chatProjectNote: { deleteMany },
    } as never;

    const ids = await setSubtreeGroup(tx, "mine", "p1", "proj-1");
    expect(ids).toEqual(["p1", "c1", "c2"]);
    const updateSql = executeRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(updateSql.sql).toContain('SET "projectId" = ');
    expect(updateSql.values).toEqual(["proj-1", ["p1", "c1", "c2"], "mine"]);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("clears NotePage.projectId when removing a subtree from its project", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const executeRaw = vi.fn().mockResolvedValue(1);
    const tx = {
      $queryRaw: queryRaw,
      $executeRaw: executeRaw,
    } as never;

    const ids = await setSubtreeGroup(tx, "mine", "p1", null);
    expect(ids).toEqual(["p1"]);
    const updateSql = executeRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(updateSql.values).toEqual([null, ["p1"], "mine"]);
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
    // サイクル検査はゴミ箱内の中間ノードも含めて探索する（deletedAt IS NULL を付けない）。
    const cycleSql = (queryRaw.mock.calls[0][0] as { sql: string }).sql;
    expect(cycleSql).not.toContain('c."deletedAt" IS NULL');
  });

  it("rejects moving a page under a live descendant reachable through a trashed intermediate node", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "grandchild", projectId: null });
    const queryRaw = vi.fn().mockImplementation(async (query: { sql: string }) => (
      query.sql.includes('c."deletedAt" IS NULL') ? [] : [{ id: "trashed-mid" }, { id: "grandchild" }]
    ));
    const tx = { notePage: { findFirst }, $queryRaw: queryRaw } as never;

    await expect(resolveParent(tx, "mine", "root", "grandchild")).rejects.toThrow("A page cannot be moved into its own sub-page.");
  });
});
