import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_NOTE_BYTES, NoteValidationError } from "@/lib/note-document";
import { requestPageId } from "@/lib/page-request-id";

// ホワイトボード・スライド（ノート以外のページ）の作成・読み込み・保存・復元・ノート専用操作の拒否を、ルートの単位で確かめる。
const mocks = vi.hoisted(() => ({
  owner: "mine",
  findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn(), claimCreate: vi.fn(),
  canvasFindFirst: vi.fn(), canvasFindUnique: vi.fn(), canvasUpsert: vi.fn(),
  revisionCreate: vi.fn(), revisionFindFirst: vi.fn(), revisionFindMany: vi.fn(), revisionDeleteMany: vi.fn(),
  raw: vi.fn(), unsafe: vi.fn(), queryRaw: vi.fn(), resolveParent: vi.fn(), schedule: vi.fn(), claim: vi.fn(), claimFiles: vi.fn(), rollback: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: mocks.owner }) }));
vi.mock("@/lib/note-embeddings", () => ({ scheduleNoteEmbeddingSync: mocks.schedule }));
vi.mock("@/lib/note-covers", async (original) => ({ ...(await original<typeof import("@/lib/note-covers")>()), claimCover: mocks.claim }));
vi.mock("@/lib/note-tree-server", async (original) => ({
  ...(await original<typeof import("@/lib/note-tree-server")>()), lockNoteOrder: async () => {}, resolveParent: mocks.resolveParent,
}));
vi.mock("@/lib/prisma", () => {
  const notePage = { findFirst: mocks.findFirst, create: mocks.create, updateMany: mocks.updateMany };
  const noteCanvas = { findFirst: mocks.canvasFindFirst, findUnique: mocks.canvasFindUnique, upsert: mocks.canvasUpsert };
  const noteRevision = { create: mocks.revisionCreate, findFirst: mocks.revisionFindFirst, findMany: mocks.revisionFindMany, deleteMany: mocks.revisionDeleteMany };
  const storedFile = {
    findMany: async ({ where }: { where: { path: { in: string[] } } }) => where.path.in.map(path => ({ path, releasedAt: new Date(), deletingAt: null })),
    updateMany: mocks.claimFiles,
  };
  const usageCounter = { createMany: mocks.claimCreate };
  const tx = { notePage, noteCanvas, noteRevision, storedFile, usageCounter, $executeRaw: mocks.raw, $executeRawUnsafe: mocks.unsafe, $queryRaw: mocks.queryRaw };
  return { databaseSchema: "notefable", prisma: { ...tx, $transaction: async (fn: (client: unknown) => unknown) => {
    try { return await fn(tx); } catch (error) { mocks.rollback(); throw error; }
  } } };
});
import { POST as create } from "./route";
import { GET as read, PATCH as save } from "./[pageId]/route";
import { POST as restore } from "./[pageId]/revisions/[revisionId]/restore/route";
import { PUT as share } from "./[pageId]/share/route";
import { PUT as changeIcon } from "./[pageId]/icon/route";

const context = { params: Promise.resolve({ pageId: "w1" }) };
const json = (body: unknown, headers: Record<string, string> = {}) => new Request("http://localhost/api/pages", { method: "POST", body: JSON.stringify(body), headers });
const patch = (body: unknown, headers: Record<string, string> = {}) => new Request("http://localhost/api/pages/w1", { method: "PATCH", body: JSON.stringify(body), headers });
const board = (text = "Hello") => ({ elements: [{ id: "t1", type: "text", text }, { id: "s1", type: "freedraw", points: [[0, 0], [5, 5]] }] });
const row = (extra: Record<string, unknown> = {}) => ({
  id: "w1", userId: "mine", kind: "whiteboard", title: "Board", icon: null, cover: null, coverPosition: null, blocks: [], version: 3, projectId: null, parentId: null, ...extra,
});
const fileUrl = (owner: string) => `/api/pages/files?key=note-files/${owner}/123e4567-e89b-12d3-a456-426614174000.png&name=a.png`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner = "mine";
  mocks.raw.mockResolvedValue(0);
  mocks.claimFiles.mockResolvedValue({ count: 1 });
  mocks.revisionFindMany.mockResolvedValue([]);
  mocks.revisionCreate.mockResolvedValue({ id: "rev1" });
  mocks.create.mockImplementation(async ({ data }) => ({ id: "w1", version: 0, ...data }));
});

describe("creating whiteboards and slide decks", () => {
  it("creates an empty whiteboard: the page row has no blocks and the content lives in its own row", async () => {
    const response = await create(json({ kind: "whiteboard", title: "Plan", icon: null }));
    expect(response.status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ userId: "mine", kind: "whiteboard", title: "Plan", blocks: [], cover: null, coverPosition: null, parentId: null, projectId: null });
    const upsert = mocks.canvasUpsert.mock.calls[0][0];
    expect(upsert.where).toEqual({ noteId: "w1" });
    expect(upsert.create).toMatchObject({ noteId: "w1", data: { elements: [] }, segments: [], size: 15 });
    expect(upsert.create.hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await response.json()).page).toMatchObject({ id: "w1", kind: "whiteboard", data: { elements: [] } });
    expect(mocks.schedule).toHaveBeenCalledWith("mine", ["w1"]);
  });

  it("creates a slide deck inside a note (kinds nest freely) and extracts its text on the server", async () => {
    mocks.resolveParent.mockResolvedValue({ id: "n1", projectId: "g1" });
    const data = { slides: [{ id: "s1", notes: "Speaker", elements: [{ id: "e1", type: "text", text: "Title" }] }] };
    expect((await create(json({ kind: "slides", title: "Deck", icon: "📊", parentId: "n1", data }))).status).toBe(201);
    expect(mocks.resolveParent).toHaveBeenCalledWith(expect.anything(), "mine", null, "n1");
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ kind: "slides", parentId: "n1", projectId: "g1", icon: "📊" });
    expect(mocks.canvasUpsert.mock.calls[0][0].create.segments).toEqual([{ id: "s1", text: "Title Speaker", index: 0 }]);
  });

  it("rejects unknown kinds, embedded images and other users' files without creating anything", async () => {
    expect((await create(json({ kind: "canvas", title: "x" }))).status).toBe(400);
    expect((await create(json({ kind: "whiteboard", title: "x", data: { elements: [], files: { f: { dataURL: "data:image/png;base64,AAA" } } } }))).status).toBe(400);
    const foreign = await create(json({ kind: "whiteboard", title: "x", data: { elements: [], files: { f: { dataURL: fileUrl("someoneelse") } } } }));
    expect(foreign.status).toBe(400);
    expect((await foreign.json()).error).toBe("This page refers to a file that is not yours.");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();
  });

  it("refuses an oversized request with the size message of the kind it asked for", async () => {
    // 2 MB と少しを超えた本文は最後まで読まない。種類は読めた先頭から見分ける。
    const huge = "x".repeat(2 * 1024 * 1024 + 70 * 1024);
    const board = await create(json({ kind: "whiteboard", title: "x", data: { elements: [{ id: "f", type: "freedraw", points: huge }] } }));
    expect(board.status).toBe(413);
    expect((await board.json()).error).toBe("This page is larger than 2 MB and cannot be saved.");
    // kind が先頭でなくても、最上位なら見分ける（本体の中の "kind" には惑わされない）。
    const deck = await create(new Request("http://localhost/api/pages", { method: "POST", body: `{"title":"x","kind":"slides","data":{"slides":[{"id":"s","kind":"note","notes":"${huge}"}]}}` }));
    expect((await deck.json()).error).toBe("This page is larger than 2 MB and cannot be saved.");
    // kind が読めなかった先にあっても、本体（data）があって本文（blocks）がなければホワイトボード・スライドの文。
    const late = await create(new Request("http://localhost/api/pages", { method: "POST", body: `{"title":"x","data":{"slides":[{"id":"s","notes":"${huge}"}]},"kind":"slides"}` }));
    expect((await late.json()).error).toBe("This page is larger than 2 MB and cannot be saved.");
    const note = await create(json({ title: "x", blocks: [{ type: "paragraph", content: huge }] }));
    expect(note.status).toBe(413);
    expect((await note.json()).error).toBe("Note content exceeds 1 MiB.");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("still creates notes as before (kind defaults to note)", async () => {
    expect((await create(json({ title: "Note", icon: null, cover: null, coverPosition: null, blocks: [] }))).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).not.toHaveProperty("kind");
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();
  });
});

describe("retrying a conflict copy after losing the create response", () => {
  const clientRequestId = "43300a2f-43eb-4731-b7d0-eea7d80e6830";
  const id = requestPageId("mine", "page-create", clientRequestId);
  const note = { title: "Local", blocks: [], clientRequestId };

  it("rejects malformed request IDs and keeps unkeyed creates independent", async () => {
    for (const invalid of [null, true, {}, 12, "", "x".repeat(7), "x".repeat(65), "bad/value"]) {
      expect((await create(json({ ...note, clientRequestId: invalid }))).status).toBe(400);
    }
    expect(mocks.create).not.toHaveBeenCalled();
    for (const body of [{ title: "N", blocks: [] }, { kind: "slides", title: "S" }]) {
      expect((await create(json(body))).status).toBe(201);
    }
    expect(mocks.claimCreate).not.toHaveBeenCalled();
    expect(mocks.create.mock.calls.every(([{ data }]) => !data.id)).toBe(true);
  });

  it("keeps the full note size allowance when sending the request ID", async () => {
    mocks.claimCreate.mockResolvedValueOnce({ count: 1 });
    const body = (text: string) => ({
      title: "N", blocks: [{ id: "p", type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }] }],
    });
    const text = "x".repeat(MAX_NOTE_BYTES - JSON.stringify(body("")).length);
    expect((await create(json({ ...body(text), clientRequestId }))).status).toBe(201);
    expect((await create(json({ ...body(text + "x"), clientRequestId }))).status).toBe(413);
    expect(mocks.claimCreate).toHaveBeenCalledOnce();
  });

  it("isolates the same request ID by owner and from AI generation", async () => {
    mocks.claimCreate.mockResolvedValue({ count: 1 });
    const first = (await (await create(json(note))).json()).page;
    const next = (await (await create(json({ ...note, clientRequestId: "independent-copy" }))).json()).page;
    mocks.owner = "other";
    const other = (await (await create(json(note))).json()).page;
    expect(first.id).toBe(id);
    expect(new Set([first.id, next.id, other.id, requestPageId("mine", "ai-note", clientRequestId)]).size).toBe(4);
    expect(mocks.claimCreate.mock.calls[2][0].data.key).toBe("user:other");
  });

  it.each([
    { kind: "note", original: { blocks: [] }, edited: { blocks: [{ id: "new", type: "divider", props: {} }] } },
    { kind: "whiteboard", original: { data: board() }, edited: { data: board("Changed") } },
    { kind: "slides", original: { data: { slides: [] } }, edited: { data: { slides: [{ id: "s1", elements: [] }] } } },
  ])("returns the current $kind and its content without replaying writes or consulting the old parent", async ({ kind, original, edited }) => {
    mocks.claimCreate.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    mocks.resolveParent.mockResolvedValueOnce({ id: "old", projectId: "oldProject" });
    const body = { kind, title: "Local", parentId: "old", clientRequestId, ...original };
    const first = await create(json(body));
    expect(first.status).toBe(201);
    expect((await first.json()).page).toMatchObject({ id, parentId: "old", ...original });
    const changed = { id, kind, title: "Edited elsewhere", parentId: null, version: 4 };
    mocks.queryRaw.mockResolvedValueOnce([row({ ...changed, ...("blocks" in edited ? edited : { canvasData: edited.data }) })]);
    const retry = await create(json(body));
    expect(retry.status).toBe(201);
    expect((await retry.json()).page).toMatchObject({ ...changed, ...edited });
    const query = mocks.queryRaw.mock.calls[0][0];
    expect(query.values).toEqual([id, "mine"]);
    expect(query.sql).toContain('p."deletedAt" IS NULL');
    expect(mocks.resolveParent).toHaveBeenCalledOnce();
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.canvasUpsert).toHaveBeenCalledTimes(kind === "note" ? 0 : 1);
    expect(mocks.schedule).toHaveBeenCalledExactlyOnceWith("mine", [id]);
  });

  it("uses the same reservation at the root after a failed parent lookup rolled it back", async () => {
    mocks.claimCreate.mockResolvedValue({ count: 1 });
    mocks.resolveParent.mockRejectedValueOnce(new NoteValidationError("Page not found.", 404));
    expect((await create(json({ ...note, parentId: "missing" }))).status).toBe(404);
    expect(mocks.rollback).toHaveBeenCalledOnce();
    const root = await create(json(note));
    expect(root.status).toBe(201);
    expect((await root.json()).page).toMatchObject({ id, parentId: null });
    expect(mocks.claimCreate.mock.calls[0]).toEqual(mocks.claimCreate.mock.calls[1]);
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it("waits for a concurrent create and reads the winner after the unique request marker commits", async () => {
    const waiting = Promise.withResolvers<{ count: number }>();
    mocks.claimCreate.mockReturnValueOnce(waiting.promise).mockResolvedValueOnce({ count: 1 });
    const concurrent = create(json(note));
    await vi.waitFor(() => expect(mocks.claimCreate).toHaveBeenCalledOnce());
    expect(mocks.create).not.toHaveBeenCalled();
    const winner = await create(json(note));
    const { page } = await winner.json();
    mocks.queryRaw.mockResolvedValueOnce([{ ...page, kind: "note" }]);
    waiting.resolve({ count: 0 });
    const retry = await concurrent;
    expect(retry.status).toBe(201);
    expect((await retry.json()).page.id).toBe(page.id);
    expect(mocks.claimCreate).toHaveBeenCalledWith({
      data: { key: "user:mine", kind: `req:page-create:${id}`, day: new Date("9999-12-31T00:00:00Z"), count: 1 },
      skipDuplicates: true,
    });
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.schedule).toHaveBeenCalledOnce();
  });

  it("never recreates a missing or trashed page or returns another kind under the same key", async () => {
    mocks.claimCreate.mockResolvedValue({ count: 0 });
    mocks.queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([row({ id })]);
    expect((await create(json(note))).status).toBe(404);
    const wrongKind = await create(json(note));
    expect(wrongKind.status).toBe(409);
    expect(await wrongKind.json()).not.toHaveProperty("page");
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it("fails closed when the reservation or replay read fails", async () => {
    mocks.claimCreate.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce({ count: 0 });
    mocks.queryRaw.mockRejectedValueOnce(new Error("unavailable"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await create(json(note))).status).toBe(503);
      expect((await create(json(note))).status).toBe(503);
    } finally {
      logged.mockRestore();
    }
    expect(mocks.rollback).toHaveBeenCalledTimes(2);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.schedule).not.toHaveBeenCalled();
  });
});

// 項目の「+」（#168）：プロジェクトの最上位に作る。プロジェクトは本人のものだけ、行を押さえてから作る。
describe("creating a page at the top of a project", () => {
  const note = { title: "Untitled", icon: null, cover: null, coverPosition: null, blocks: [] };

  it("puts a note or a whiteboard into the user's own project, locking the unified ChatProject row first", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "g1" }]);
    const noteRes = await create(json({ ...note, groupId: "g1" }));
    expect(noteRes.status).toBe(201);
    expect((await noteRes.json()).page).toMatchObject({ groupId: "g1", projectId: "g1" });
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ userId: "mine", parentId: null, projectId: "g1" });
    expect((await create(json({ kind: "whiteboard", title: "Board", icon: null, groupId: "g1" }))).status).toBe(201);
    expect(mocks.create.mock.calls[1][0].data).toMatchObject({ kind: "whiteboard", parentId: null, projectId: "g1" });
    const query = mocks.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(query.sql).toContain('"notefable"."ChatProject"');
    expect(query.sql).toContain("FOR KEY SHARE");
    expect(query.values).toEqual(["g1", "mine"]);
  });

  it("answers 404 for someone else's or a deleted project without creating anything", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    const response = await create(json({ ...note, groupId: "other" }));
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("Project not found.");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("follows the parent's project for a sub-page and ignores groupId", async () => {
    mocks.resolveParent.mockResolvedValue({ id: "n1", projectId: "g2" });
    expect((await create(json({ ...note, parentId: "n1", groupId: "g1" }))).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toMatchObject({ parentId: "n1", projectId: "g2" });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("rejects a malformed groupId", async () => {
    for (const groupId of ["", 3, "x".repeat(65), {}]) expect((await create(json({ ...note, groupId }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("reading and saving a whiteboard", () => {
  it("reads the page row and canvas content atomically in a single LEFT JOIN query", async () => {
    mocks.queryRaw.mockResolvedValue([{ ...row(), canvasData: board() }]);
    const response = await read(new Request("http://localhost/api/pages/w1"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.page).toEqual({ ...row(), groupId: null, data: board() });
    expect("canvasData" in body.page).toBe(false);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    const query = mocks.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(query.sql).toContain('FROM "notefable"."NotePage" p');
    expect(query.sql).toContain('LEFT JOIN "notefable"."NoteCanvas" c ON c."noteId" = p."id" AND p."kind" <> \'note\'');
    expect(query.sql).toContain('p."userId" =');
    expect(query.sql).toContain('p."deletedAt" IS NULL');
    expect(query.values).toEqual(["w1", "mine"]);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.canvasFindFirst).not.toHaveBeenCalled();
  });

  it("falls back to empty canvas data when a whiteboard or slide deck has no NoteCanvas row", async () => {
    mocks.queryRaw.mockResolvedValueOnce([{ ...row({ kind: "whiteboard" }), canvasData: null }]);
    const wb = await (await read(new Request("http://localhost/api/pages/w1"), context)).json();
    expect(wb.page).toEqual({ ...row({ kind: "whiteboard" }), groupId: null, data: { elements: [] } });

    mocks.queryRaw.mockResolvedValueOnce([{ ...row({ kind: "slides" }), canvasData: null }]);
    const slides = await (await read(new Request("http://localhost/api/pages/w1"), context)).json();
    expect(slides.page.kind).toBe("slides");
    expect(slides.page.data).toMatchObject({ slides: [] });
    expect("canvasData" in slides.page).toBe(false);
  });

  it("saves the content, snapshots first, and answers with the new version only (no content sent back)", async () => {
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 4 });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const response = await save(patch({ title: "Board", data: board("Hi there"), version: 3 }), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ version: 4, page: { id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 4 } });
    expect(JSON.stringify(body)).not.toContain("freedraw");
    expect(mocks.updateMany.mock.calls[0][0]).toEqual({ where: { id: "w1", userId: "mine", version: 3, deletedAt: null, kind: "whiteboard", locked: false }, data: { title: "Board", version: { increment: 1 } } });
    expect(mocks.canvasUpsert.mock.calls[0][0].update).toMatchObject({ data: board("Hi there"), segments: [{ id: "t1", text: "Hi there" }] });
    const snapshot = mocks.raw.mock.calls[0][0] as { sql: string };
    expect(snapshot.sql).toContain('LEFT JOIN "notefable"."NoteCanvas" c');
    expect(mocks.raw.mock.invocationCallOrder[0]).toBeLessThan(mocks.updateMany.mock.invocationCallOrder[0]);
    expect(mocks.schedule).toHaveBeenCalledWith("mine", ["w1"]);
  });

  it("marks the files the content refers to as in use, before moving the version (the storage cleanup must not delete them)", async () => {
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 4 });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const data = { elements: [{ id: "i1", type: "image", fileId: "f1" }], files: { f1: { dataURL: fileUrl("mine") }, f2: { url: fileUrl("mine") } } };
    expect((await save(patch({ title: "Board", data, version: 3 }), context)).status).toBe(200);
    expect(mocks.claimFiles).toHaveBeenCalledWith({ where: { path: { in: ["note-files/mine/123e4567-e89b-12d3-a456-426614174000.png"] }, userId: "mine", kind: "NOTE_FILE", deletingAt: null }, data: { releasedAt: null } });
    expect(mocks.claimFiles.mock.invocationCallOrder[0]).toBeLessThan(mocks.updateMany.mock.invocationCallOrder[0]);
    // 作成と履歴の復元でも同じく使用中へ戻す。
    vi.clearAllMocks();
    mocks.create.mockImplementation(async ({ data: row }) => ({ id: "w2", version: 0, ...row }));
    expect((await create(json({ kind: "whiteboard", title: "Plan", icon: null, data }))).status).toBe(201);
    expect(mocks.claimFiles.mock.calls[0][0].where.path).toEqual({ in: ["note-files/mine/123e4567-e89b-12d3-a456-426614174000.png"] });
    vi.clearAllMocks();
    mocks.raw.mockResolvedValue(0);
    mocks.revisionFindMany.mockResolvedValue([]);
    mocks.findFirst.mockResolvedValueOnce(row()).mockResolvedValue(row({ version: 4 }));
    mocks.revisionFindFirst.mockResolvedValue({ id: "r1", title: "Board", icon: null, blocks: [], data });
    mocks.canvasFindUnique.mockResolvedValue({ data: board("Current") });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const restored = await restore(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ version: 3 }) }), { params: Promise.resolve({ pageId: "w1", revisionId: "r1" }) });
    expect(restored.status).toBe(200);
    expect(mocks.claimFiles.mock.calls[0][0].where.path).toEqual({ in: ["note-files/mine/123e4567-e89b-12d3-a456-426614174000.png"] });
  });

  it("does not save a page if cleanup took its image during the claim", async () => {
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" });
    mocks.claimFiles.mockResolvedValueOnce({ count: 0 });
    const data = { elements: [{ id: "i1", type: "image", fileId: "f1" }], files: { f1: { dataURL: fileUrl("mine") } } };
    const res = await save(patch({ title: "Board", data, version: 3 }), context);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "Stored image not found." });
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();
  });

  it("renames without touching the content when data is left out", async () => {
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "New", icon: null, version: 4 });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    expect((await save(patch({ title: "New", version: 3 }), context)).status).toBe(200);
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();
    // 題名だけの変更でも、上書き前の状態は履歴の候補になる（間隔はノートと同じく SQL が判断する）。
    expect(mocks.raw).toHaveBeenCalledTimes(1);
  });

  it("answers a stale save with 409 and the current version, but accepts an identical resend after a lost response", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 9 });
    mocks.canvasFindUnique.mockResolvedValue({ hash: "different" });
    const stale = await save(patch({ title: "Board", data: board(), version: 3 }), context);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ version: 9, page: { id: "w1", version: 9 } });
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();

    const { canvasHash } = await import("@/lib/canvas-store");
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 4 });
    mocks.canvasFindUnique.mockResolvedValue({ hash: canvasHash(board()) });
    expect((await save(patch({ title: "Board", data: board(), version: 3 }), context)).status).toBe(200);
    expect(mocks.canvasFindFirst).toHaveBeenCalledOnce();
    expect(mocks.rollback).toHaveBeenCalledTimes(2);
  });

  it("compares JSONB when key order changes and requires the same live version for both checks", async () => {
    const data = board("Reordered");
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue(row({ version: 4 }));
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.canvasFindUnique.mockResolvedValue({ hash: "writer-key-order" });
    mocks.canvasFindFirst.mockResolvedValueOnce({ noteId: "w1" }).mockResolvedValueOnce(null);
    const retry = () => save(patch({ title: "Board", data, version: 3 }), context);
    expect((await retry()).status).toBe(200);
    const where = { noteId: "w1", note: { id: "w1", userId: "mine", deletedAt: null, kind: "whiteboard", version: 4 } };
    expect(mocks.canvasFindUnique).toHaveBeenCalledWith({ where, select: { hash: true } });
    expect(mocks.canvasFindFirst).toHaveBeenCalledWith({ where: { ...where, data: { equals: data } }, select: { noteId: true } });
    expect((await retry()).status).toBe(409);
    mocks.canvasFindUnique.mockResolvedValueOnce(null);
    expect((await retry()).status).toBe(409);
    expect(mocks.canvasFindFirst).toHaveBeenCalledTimes(2);
    expect(mocks.schedule).not.toHaveBeenCalled();
  });

  it.each(["note", "whiteboard", "slides"])("rolls back image and icon claims on unwritten %s saves", async (kind) => {
    const icon = "upload:page-covers/mine/123e4567-e89b-12d3-a456-426614174001.png";
    const image = { id: "i", type: "image", props: { url: fileUrl("mine"), name: "a.png" }, children: [] };
    const content = kind === "note" ? { blocks: [image], cover: icon } : {
      data: kind === "whiteboard" ? { elements: [], files: { f: { dataURL: fileUrl("mine") } } } : { slides: [{ id: "s", elements: [{ id: "i", src: fileUrl("mine") }] }] },
    };
    const { canvasHash } = await import("@/lib/canvas-store");
    if (content.data) mocks.canvasFindUnique.mockResolvedValue({ hash: canvasHash(content.data) });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    for (const status of [409, 404, 200, ...(kind === "note" ? [] : [423])]) {
      vi.clearAllMocks();
      const current = row({ kind, ...content, title: status === 200 ? "Saved" : "Newer", icon, locked: status === 423 });
      mocks.findFirst.mockResolvedValueOnce({ kind }).mockResolvedValueOnce(status === 404 ? null : current);
      const response = await save(patch({ ...content, title: "Saved", version: 1, icon }), context);
      expect(response.status).toBe(status);
      expect(mocks.claim).toHaveBeenCalledWith(expect.anything(), icon, "mine", "icon");
      if (kind === "note") expect(mocks.claim).toHaveBeenCalledWith(expect.anything(), icon, "mine");
      expect(mocks.claimFiles).toHaveBeenCalledOnce();
      expect(mocks.rollback).toHaveBeenCalledOnce();
      expect(mocks.schedule).not.toHaveBeenCalled();
      expect(mocks.canvasUpsert).not.toHaveBeenCalled();
    }
  });

  it("rejects canvas saves with 423 PAGE_LOCKED when the page was locked in another tab and does not overwrite content", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findFirst.mockResolvedValueOnce({ kind: "slides" }).mockResolvedValue({
      id: "w1",
      kind: "slides",
      title: "Deck",
      icon: null,
      version: 3,
      locked: true,
    });
    mocks.canvasFindUnique.mockResolvedValue({ hash: "different" });

    const response = await save(patch({ title: "Deck", data: { format: 1, theme: { id: "simple", mode: "light" }, slides: [] }, version: 3 }), context);
    expect(response.status).toBe(423);
    expect(await response.json()).toMatchObject({ error: "This page is locked.", code: "PAGE_LOCKED", version: 3, page: { id: "w1", locked: true } });
    expect(mocks.canvasUpsert).not.toHaveBeenCalled();
  });

  it("answers a stale rename (no content sent) with 409, since it cannot tell whether the content changed meanwhile", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findFirst.mockResolvedValueOnce({ kind: "whiteboard" }).mockResolvedValue({ id: "w1", kind: "whiteboard", title: "Board", icon: null, version: 4 });
    const response = await save(patch({ title: "Board", version: 3 }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ version: 4 });
    expect(mocks.canvasFindUnique).not.toHaveBeenCalled();
  });

  it("refuses a note body from an old note editor, in the requester's language, without writing", async () => {
    mocks.findFirst.mockResolvedValue({ kind: "slides" });
    const response = await save(patch({ title: "x", blocks: [], version: 3 }, { "accept-language": "ko" }), context);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ code: "wrong_page_kind", kind: "slides" });
    expect(body.error).toMatch(/[가-힣]/);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("refuses content larger than 2 MB with 413", async () => {
    mocks.findFirst.mockResolvedValue({ kind: "whiteboard" });
    const big = { elements: [{ id: "f", type: "freedraw", points: "x".repeat(2 * 1024 * 1024) }] };
    expect((await save(patch({ title: "Board", data: big, version: 3 }), context)).status).toBe(413);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("answers 404 for someone else's or a trashed page", async () => {
    mocks.findFirst.mockResolvedValue(null);
    expect((await save(patch({ title: "x", data: board(), version: 1 }), context)).status).toBe(404);
  });

  it("rejects canvas save versions past PostgreSQL INT4 max with 400 without writing", async () => {
    mocks.findFirst.mockResolvedValue({ kind: "whiteboard" });
    expect((await save(patch({ title: "Board", data: board(), version: 2_147_483_648 }), context)).status).toBe(400);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});

describe("restoring a whiteboard revision", () => {
  it("keeps the current content as a RESTORE revision, then writes the revision's content and returns it", async () => {
    const revisionData = board("Old text");
    mocks.findFirst.mockResolvedValueOnce(row()).mockResolvedValue(row({ version: 4 }));
    mocks.revisionFindFirst.mockResolvedValue({ id: "r1", title: "Board", icon: null, blocks: [], data: revisionData });
    mocks.canvasFindUnique.mockResolvedValue({ data: board("Current") });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    const request = new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ version: 3 }) });
    const response = await restore(request, { params: Promise.resolve({ pageId: "w1", revisionId: "r1" }) });
    expect(response.status).toBe(200);
    expect((await response.json()).page).toMatchObject({ id: "w1", version: 4, data: revisionData });
    expect(mocks.revisionCreate.mock.calls[0][0].data).toMatchObject({ reason: "RESTORE", blocks: [], data: board("Current"), version: 3 });
    expect(mocks.canvasUpsert.mock.calls[0][0].update).toMatchObject({ data: revisionData, segments: [{ id: "t1", text: "Old text" }] });
    // 履歴はホワイトボードの上限（5 + 5 件）で切りそろえる。
    expect(mocks.revisionFindMany.mock.calls[0][0].skip).toBe(5);
  });
});

describe("changing the icon of a whiteboard", () => {
  it("reads the page row and canvas content atomically via LEFT JOIN, and answers 404 if trashed concurrently", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.queryRaw.mockResolvedValueOnce([{ ...row({ icon: "🎨", version: 5 }), canvasData: board("Latest") }]);
    const response = await changeIcon(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ icon: "🎨" }) }), context);
    expect(response.status).toBe(200);
    expect((await response.json()).page).toMatchObject({ icon: "🎨", version: 5, data: board("Latest") });
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.canvasFindFirst).not.toHaveBeenCalled();

    // 更新直後にゴミ箱へ移された場合は空画布ではなく 404 を返す。
    mocks.queryRaw.mockResolvedValueOnce([]);
    expect((await changeIcon(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ icon: "🎨" }) }), context)).status).toBe(404);
  });
});

describe("publishing", () => {
  it("does not refuse to publish a whiteboard or a slide deck (both have public views): it turns the share on", async () => {
    for (const kind of ["whiteboard", "slides"]) {
      mocks.raw.mockClear();
      mocks.findFirst.mockResolvedValue({ id: "p1", kind, shareToken: null, shareEnabled: false, shareExpiresAt: null });
      const response = await share(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ enabled: true }), headers: { "accept-language": "ja" } }), context);
      const body = await response.json().catch(() => ({}));
      expect(body.code).not.toBe("wrong_page_kind");
      expect(response.status).not.toBe(400);
      // 種類で断らずに、公開の設定（shareEnabled = true とトークン）を書くところまで進む。
      const update = mocks.raw.mock.calls.map((call) => call[0] as { sql: string; values: unknown[] }).find((query) => query.sql.includes('"shareEnabled"'));
      expect(update?.values).toContain(true);
      expect(update?.sql).toContain('"shareToken"');
    }
  });
});
