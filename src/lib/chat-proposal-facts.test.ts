import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: mocks.queryRaw }, databaseSchema: "notefable" }));

import { factsByMessage, loadProposalFacts } from "./chat-proposal-facts";

const row = (id: string, messageId: string, extra: Record<string, unknown> = {}) => ({
  id, messageId, kind: "EDIT", status: "PENDING", pageKind: "note", pageId: "page1", title: "Biology", appliedPageId: null, stale: false, ...extra,
});

beforeEach(() => mocks.queryRaw.mockReset());

describe("loadProposalFacts", () => {
  it("does not query without answer ids", async () => {
    expect(await loadProposalFacts("u", "s", [])).toEqual([]);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  // 長い会話で上限（500 件）を超えても、新しい提案が残る。返すのは古い順。
  it("keeps the newest proposals under the limit and returns them oldest first", async () => {
    mocks.queryRaw.mockResolvedValue([row("p3", "a2"), row("p2", "a1"), row("p1", "a1")]);
    const facts = await loadProposalFacts("u", "s", ["a1", "a2"]);
    const query = mocks.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(query.sql).toMatch(/ORDER BY p\."createdAt" DESC, p\."id" DESC\s+LIMIT/);
    expect(query.values).toEqual(["u", "s", "a1", "a2", 500]);
    expect(facts.map((fact) => fact.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("drops rows with unknown kinds, statuses or page kinds and normalizes optional fields", async () => {
    mocks.queryRaw.mockResolvedValue([
      row("p1", "a1", { kind: "DELETE" }),
      row("p2", "a1", { status: "WEIRD" }),
      row("p3", "a1", { pageKind: "sheet" }),
      row("p4", "a1", { kind: "CREATE", pageId: null, title: null, appliedPageId: "new1", stale: "true" }),
    ]);
    expect(await loadProposalFacts("u", "s", ["a1"])).toEqual([{
      id: "p4", messageId: "a1", kind: "CREATE", pageKind: "note", title: "", pageId: null, status: "PENDING", stale: false, appliedPageId: "new1",
    }]);
  });
});

describe("factsByMessage", () => {
  it("groups facts by answer and keeps their order", async () => {
    mocks.queryRaw.mockResolvedValue([row("p3", "a2"), row("p2", "a1"), row("p1", "a1")]);
    const grouped = factsByMessage(await loadProposalFacts("u", "s", ["a1", "a2"]));
    expect([...grouped.keys()]).toEqual(["a1", "a2"]);
    expect(grouped.get("a1")?.map((fact) => fact.id)).toEqual(["p1", "p2"]);
    expect(grouped.get("a2")?.map((fact) => fact.id)).toEqual(["p3"]);
  });
});
