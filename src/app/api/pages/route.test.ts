import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "./route";
import { PAGE_KIND_FEATURES } from "@/lib/page-kinds";

const db = vi.hoisted(() => ({ pages: vi.fn(), groups: vi.fn(), readOwnedPage: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "owner" }) }));
vi.mock("@/lib/prisma", () => ({
  prisma: { notePage: { findMany: db.pages }, chatProject: { findMany: db.groups } },
}));
vi.mock("@/lib/canvas-store", () => ({
  readOwnedPage: db.readOwnedPage,
}));

beforeEach(() => {
  vi.clearAllMocks();
  db.pages.mockResolvedValue([]);
  db.groups.mockResolvedValue([]);
  db.readOwnedPage.mockResolvedValue(null);
});

it("reads only the four most recently edited live note summaries for this user", async () => {
  const response = await GET(new Request("http://localhost/api/pages?recent=1&include=p1"));
  expect(db.pages).toHaveBeenCalledWith({
    where: { userId: "owner", deletedAt: null },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: 4,
    select: { id: true, kind: true, title: true, icon: true, cover: true, coverPosition: true, updatedAt: true },
  });
  expect(db.groups).not.toHaveBeenCalled();
  expect(db.readOwnedPage).not.toHaveBeenCalled();
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ pages: [] });
});

it("keeps the full pages and groups response compatible and backs groups with unified ChatProject order", async () => {
  db.pages.mockResolvedValue([{ id: "p1", kind: "note", title: "Spec", version: 1, projectId: "proj-1" }]);
  db.groups.mockResolvedValue([{ id: "proj-1", name: "Work", position: 0 }]);
  const response = await GET(new Request("http://localhost/api/pages"));
  expect(db.pages.mock.calls[0][0]).not.toHaveProperty("take");
  expect(db.groups).toHaveBeenCalledWith({
    where: { userId: "owner" },
    orderBy: [{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { id: true, name: true, position: true },
  });
  expect(db.readOwnedPage).not.toHaveBeenCalled();
  const body = await response.json();
  // Android / iOS はこの表で分区・新規作成のメニュー・ページのメニューを決める（#168）。
  // projectId は互換項目 groupId にも写される。
  expect(body).toEqual({
    pages: [{ id: "p1", kind: "note", title: "Spec", version: 1, projectId: "proj-1", groupId: "proj-1" }],
    groups: [{ id: "proj-1", name: "Work", position: 0 }],
    kinds: PAGE_KIND_FEATURES,
  });
  expect("page" in body).toBe(false);
});

it("includes the owned live page alongside pages and groups when ?include=<pageId> is present", async () => {
  const fullCanvasPage = {
    id: "w1",
    userId: "owner",
    kind: "whiteboard",
    title: "Board",
    version: 3,
    data: { elements: [{ id: "el1", type: "rectangle" }] },
  };
  db.pages.mockResolvedValue([{ id: "w1", kind: "whiteboard", title: "Board", version: 3 }]);
  db.readOwnedPage.mockResolvedValue(fullCanvasPage);

  const response = await GET(new Request("http://localhost/api/pages?include=w1"));
  expect(db.readOwnedPage).toHaveBeenCalledWith("owner", "w1");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({
    pages: [{ id: "w1", kind: "whiteboard", title: "Board", version: 3 }],
    groups: [],
    kinds: PAGE_KIND_FEATURES,
    page: fullCanvasPage,
  });
});

it("returns page: null when the included page does not exist, is trashed, belongs to another user, or has an invalid id", async () => {
  db.readOwnedPage.mockResolvedValue(null);
  const missing = await GET(new Request("http://localhost/api/pages?include=missing_1"));
  expect(db.readOwnedPage).toHaveBeenCalledWith("owner", "missing_1");
  expect(await missing.json()).toEqual({ pages: [], groups: [], kinds: PAGE_KIND_FEATURES, page: null });

  db.readOwnedPage.mockClear();
  const invalid = await GET(new Request("http://localhost/api/pages?include=bad%20id!"));
  expect(db.readOwnedPage).not.toHaveBeenCalled();
  expect(await invalid.json()).toEqual({ pages: [], groups: [], kinds: PAGE_KIND_FEATURES, page: null });
});

it("still returns the list with page: null when reading the included page fails", async () => {
  db.pages.mockResolvedValue([{ id: "w1", kind: "whiteboard", title: "Board", version: 3 }]);
  db.readOwnedPage.mockRejectedValue(new Error("db down"));
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const response = await GET(new Request("http://localhost/api/pages?include=w1"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    pages: [{ id: "w1", kind: "whiteboard", title: "Board", version: 3 }],
    groups: [],
    kinds: PAGE_KIND_FEATURES,
    page: null,
  });
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
});
