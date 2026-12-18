import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  proposals: [] as Record<string, unknown>[], pages: [] as Record<string, unknown>[], revisions: [] as Record<string, unknown>[], canvases: [] as Record<string, unknown>[], next: 1,
  projects: [] as { id: string; userId: string }[],
  beforeClaim: undefined as (() => void) | undefined,
  // 別のリクエストが、ノートの書き込みの直前に割り込む。
  beforePageWrite: undefined as (() => void) | undefined,
  // 子ページの再帰問い合わせ（descendantIds）で、この ID の子を返す。
  childrenOf: undefined as string | undefined,
  rawQueries: [] as { sql: string; values: unknown[] }[],
}));

// 条件に合う行だけを更新する、最小限のインメモリ DB。$transaction は例外が出たら変更を巻き戻す。
function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}) {
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === "object" && "in" in (value as object)) return ((value as { in: unknown[] }).in).includes(row[key]);
    if (value && typeof value === "object" && "not" in (value as object)) return row[key] !== (value as { not: unknown }).not;
    return row[key] === value;
  });
}
function table(rows: () => Record<string, unknown>[], prefix: string, defaults: Record<string, unknown>) {
  return {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => rows().find((row) => matches(row, where)) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) => rows().filter((row) => matches(row, where)),
    create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `${prefix}${db.next++}`, ...defaults, ...data }; rows().push(row); return row; },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => rows().find((row) => matches(row, where)) ?? null,
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => Object.assign(rows().find((row) => matches(row, where))!, data),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      // 競合の再現用: 適用の権利を取る直前に、別のリクエストが割り込む。
      if (prefix === "prop" && where.status === "PENDING" && db.beforeClaim) { const hook = db.beforeClaim; db.beforeClaim = undefined; hook(); }
      if (prefix === "page" && db.beforePageWrite) { const hook = db.beforePageWrite; db.beforePageWrite = undefined; hook(); }
      const found = rows().filter((row) => matches(row, where));
      for (const row of found) for (const [key, value] of Object.entries(data)) {
        row[key] = value && typeof value === "object" && "increment" in (value as object) ? (row[key] as number) + (value as { increment: number }).increment : value;
      }
      return { count: found.length };
    },
  };
}
vi.mock("@/lib/prisma", () => {
  const prisma = {
    noteProposal: table(() => db.proposals, "prop", { status: "PENDING", messageId: null, appliedPageId: null, pageKind: "note", autoApplied: false, appliedVersion: null, revisionId: null }),
    notePage: table(() => db.pages, "page", { kind: "note", version: 0, deletedAt: null, locked: false }),
    // ホワイトボード・スライドの本体。readCanvasData の条件（note: { userId, deletedAt }）はページの表で確かめる。
    noteCanvas: {
      findUnique: async ({ where }: { where: { noteId: string } }) => db.canvases.find((row) => row.noteId === where.noteId) ?? null,
      findFirst: async ({ where }: { where: { noteId: string; note: { userId: string } } }) => {
        const page = db.pages.find((row) => row.id === where.noteId && row.userId === where.note.userId && row.deletedAt === null);
        return page ? db.canvases.find((row) => row.noteId === where.noteId) ?? null : null;
      },
      upsert: async ({ where, create, update }: { where: { noteId: string }; create: Record<string, unknown>; update: Record<string, unknown> }) => {
        const found = db.canvases.find((row) => row.noteId === where.noteId);
        if (found) return Object.assign(found, update);
        db.canvases.push({ ...create });
        return create;
      },
    },
    storedFile: { updateMany: async () => ({ count: 0 }) },
    // lockNoteOrder（アドバイザリーロック）、descendantIds（子ページの再帰問い合わせ）、proposalsByMessage（縮小 SELECT）。
    $executeRaw: async () => 0,
    $queryRaw: async (query: { sql: string; values: unknown[] }) => {
      db.rawQueries.push({ sql: query.sql, values: [...query.values] });
      if (query.sql.includes("WITH RECURSIVE chain AS")) {
        const [id, userId] = query.values;
        const current = db.pages.find(row => row.id === id && row.userId === userId && row.deletedAt === null);
        return current ? [current, ...db.pages.filter(row => row.id === current.parentId)] : [];
      }
      if (query.sql.includes('"ChatProject"')) {
        const [id, userId] = query.values;
        return db.projects.filter(project => project.id === id && project.userId === userId);
      }
      if (query.sql.includes('LEFT JOIN "notefable"."NoteCanvas" c')) {
        const [pageId, userId] = query.values as [string, string];
        const page = db.pages.find((row) => row.id === pageId && row.userId === userId && row.deletedAt === null);
        if (!page) return [];
        const canvas = page.kind !== "note" ? db.canvases.find((row) => row.noteId === pageId) : null;
        return [{ ...page, canvasData: canvas?.data ?? null }];
      }
      if (query.sql.includes('"NoteProposal"')) {
        const [sessionId, userId] = query.values as [string, string];
        return db.proposals
          .filter((row) => row.sessionId === sessionId && row.userId === userId && row.messageId !== null)
          .map((row) => {
            const full = (row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
              ? row.payload
              : {}) as Record<string, unknown>;
            const { proposed, focusIds, images, ...rest } = full;
            void focusIds;
            const proposedObj = (proposed && typeof proposed === "object" && !Array.isArray(proposed)
              ? proposed
              : null) as { title?: unknown; icon?: unknown } | null;
            const slimImages = Array.isArray(images)
              ? images.map((img) => {
                  const entry = img as { change?: unknown; side?: unknown } | null;
                  return { change: entry?.change ?? null, side: entry?.side ?? null };
                })
              : null;
            return {
              id: row.id,
              messageId: row.messageId,
              kind: row.kind,
              status: row.status,
              pageKind: row.pageKind,
              appliedPageId: row.appliedPageId,
              autoApplied: row.autoApplied,
              appliedVersion: row.appliedVersion,
              revisionId: row.revisionId,
              payload: rest,
              proposedTitle: typeof proposedObj?.title === "string" ? proposedObj.title : null,
              proposedIcon: typeof proposedObj?.icon === "string" ? proposedObj.icon : null,
              images: slimImages,
            };
          });
      }
      return db.pages.filter((row) => row.parentId === db.childrenOf).map((row) => ({ id: row.id }));
    },
    // 履歴: createdAt の新しい順は、作った順（seq）の新しい順で代用する。
    noteRevision: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `rev${db.next++}`, seq: db.next, ...data }; db.revisions.push(row); return row; },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => db.revisions.find((row) => matches(row, where)) ?? null,
      findMany: async ({ where, skip = 0 }: { where: Record<string, unknown>; skip?: number }) => db.revisions.filter((row) => matches(row, where)).sort((a, b) => (b.seq as number) - (a.seq as number)).slice(skip),
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => { const found = db.revisions.filter((row) => matches(row, where)); db.revisions.splice(0, db.revisions.length, ...db.revisions.filter((row) => !found.includes(row))); return { count: found.length }; },
    },
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const snapshot = JSON.stringify({ p: db.proposals, g: db.pages, r: db.revisions, c: db.canvases });
      try { return await fn(prisma); } catch (error) {
        const restored = JSON.parse(snapshot);
        db.proposals.splice(0, db.proposals.length, ...restored.p);
        db.pages.splice(0, db.pages.length, ...restored.g);
        db.revisions.splice(0, db.revisions.length, ...restored.r);
        db.canvases.splice(0, db.canvases.length, ...restored.c);
        throw error;
      }
    },
  };
  return { prisma, databaseSchema: "notefable" };
});
// 提案の縮小画像はファイル置き場に置く（本物は Blob。ここでは置いた・消したことだけを記録する）。
const files = vi.hoisted(() => ({ stored: [] as { path: string; kind: string; size: number; mimeType: string; options: unknown }[], discarded: [] as string[] }));
vi.mock("@/lib/stored-files", async (load) => ({
  ...await load<object>(),
  storeFile: async (_owner: string, file: { path: string; kind: string; buffer: Buffer; mimeType: string }, options: unknown) => {
    files.stored.push({ path: file.path, kind: file.kind, size: file.buffer.byteLength, mimeType: file.mimeType, options });
  },
  discardStoredFiles: async (paths: string[]) => { files.discarded.push(...paths); },
}));
import { applyProposal, attachProposals, discardProposal, proposalContent, proposalImage, proposalsByMessage, saveProposal, undoProposal, type SaveInput } from "./proposals";
import { FAKE_PNG_BASE64 } from "./fake-adapter";

const para = (text: string) => ({ id: text, type: "paragraph", props: {}, content: [{ type: "text", text, styles: {} }], children: [] });
const edit = (pageId: string, baseVersion: number): SaveInput => ({
  kind: "EDIT", pageKind: "note", page: { id: pageId, title: "Notes", version: baseVersion },
  draft: { changes: [{ op: "replace", block: 1, before: "a", after: "b" }], proposed: { title: "Renamed", blocks: [para("b")] } },
});
const create = (): Extract<SaveInput, { kind: "CREATE" }> => ({
  kind: "CREATE", pageKind: "note",
  draft: { title: "New", icon: "📚", content: "hello", proposed: { title: "New", icon: "📚", blocks: [para("hello")] } },
});
const reset = () => {
  db.proposals.length = 0; db.pages.length = 0; db.revisions.length = 0; db.canvases.length = 0; db.next = 1;
  db.beforeClaim = undefined; db.beforePageWrite = undefined; db.childrenOf = undefined;
  db.projects.length = 0;
  db.rawQueries.length = 0;
};

describe("note proposals", () => {
  beforeEach(reset);
  const seedPage = (userId = "u1", version = 3) => { db.pages.push({ kind: "note", id: "pg", userId, title: "Notes", icon: "📚", blocks: [para("a")], version, deletedAt: null, locked: false }); return "pg"; };

  it("saves a pending proposal and returns it in the card shape", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    expect(view).toMatchObject({ kind: "proposal", status: "pending", pageId: "pg", baseVersion: 3, appliedPageId: null });
    expect(db.proposals[0]).toMatchObject({ userId: "u1", sessionId: "s1", kind: "EDIT", status: "PENDING" });
  });

  it("keeps the full blocks out of what is sent to the browser but stores them", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    expect(view.proposed.blocks).toEqual([]);
    expect((db.proposals[0].payload as { proposed: { blocks: unknown[] } }).proposed.blocks).toHaveLength(1);
  });

  it("does not report success when another request discarded the proposal just before the claim", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    db.beforeClaim = () => { db.proposals[0].status = "DISCARDED"; };
    const result = await applyProposal("u1", view.id);
    expect(result).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages[0].version).toBe(3);
    expect(db.pages[0].title).toBe("Notes");
  });

  it("returns the winner's result when another request applied the edit just before the claim", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    db.beforeClaim = () => { db.proposals[0].status = "APPLIED"; db.pages[0].version = 4; db.pages[0].title = "Renamed"; };
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, kind: "edit", page: { version: 4 } });
    expect(db.pages[0].version).toBe(4);
  });

  it("returns the same created note to a request that lost the claim", async () => {
    const view = await saveProposal("u1", "s1", create());
    db.beforeClaim = () => { db.pages.push({ kind: "note", id: "winner", userId: "u1", title: "New", blocks: [], version: 0, deletedAt: null }); db.proposals[0].status = "APPLIED"; db.proposals[0].appliedPageId = "winner"; };
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, kind: "create", page: { id: "winner" } });
    expect(db.pages).toHaveLength(1);
  });

  it("refuses a stored proposal whose data is malformed instead of writing with missing filters", async () => {
    const bad = await saveProposal("u1", "s1", create());
    db.proposals[0] = { ...db.proposals[0], kind: "EDIT", payload: { pageTitle: "x", changes: [], proposed: { title: "t", blocks: [] } } };
    seedPage();
    expect(await applyProposal("u1", bad.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages[0].version).toBe(3);
    expect(db.proposals[0].status).toBe("PENDING");
  });

  it("applies an edit once with a version bump, and a retry returns the same result without writing again", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    const first = await applyProposal("u1", view.id);
    expect(first).toMatchObject({ ok: true, status: "applied", kind: "edit", page: { title: "Renamed", version: 4 }, appliedVersion: 4 });
    const second = await applyProposal("u1", view.id);
    expect(second).toMatchObject({ ok: true, page: { version: 4 }, appliedVersion: 4 });
    expect(db.pages[0].version).toBe(4);
    expect(db.proposals[0].status).toBe("APPLIED");
  });

  it("rejects an edit when the note changed since the proposal and leaves the proposal pending", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage("u1", 5), 3));
    const result = await applyProposal("u1", view.id);
    expect(result).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("changed after the proposal") });
    expect(db.proposals[0].status).toBe("PENDING");
    expect(db.pages[0].version).toBe(5);
  });

  it("reports a deleted note as 404", async () => {
    const view = await saveProposal("u1", "s1", edit("gone", 0));
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
    expect(db.proposals[0].status).toBe("PENDING");
  });

  it("creates a note once even if apply is sent twice, then returns the same note", async () => {
    const view = await saveProposal("u1", "s1", create());
    const first = await applyProposal("u1", view.id);
    const second = await applyProposal("u1", view.id);
    expect(first).toMatchObject({ ok: true, kind: "create", page: { title: "New", icon: "📚", userId: "u1" } });
    expect(db.pages).toHaveLength(1);
    expect(second).toMatchObject({ ok: true, page: { id: db.pages[0].id } });
    expect((first as { page: { id: string } }).page.id).toBe((second as { page: { id: string } }).page.id);
    expect(db.proposals[0]).toMatchObject({ status: "APPLIED", appliedPageId: db.pages[0].id });
  });

  it("locks the owned destination and preserves the project name through chat history", async () => {
    db.projects.push({ id: "pr", userId: "u1" });
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, projectId: "pr" }, projectName: "  Mail  " });
    expect(view).toMatchObject({ projectId: "pr", projectName: "Mail" });
    await attachProposals("u1", [view.id], "m1");
    expect((await proposalsByMessage("u1", "s1")).get("m1")).toEqual([view]);
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, page: { parentId: null, projectId: "pr", groupId: "pr" } });
    expect(db.rawQueries).toContainEqual({ sql: expect.stringContaining('"notefable"."ChatProject" WHERE "id" = ? AND "userId" = ? FOR KEY SHARE'), values: ["pr", "u1"] });
  });

  it("rolls back the apply claim when the target project was deleted or belongs to another user", async () => {
    db.projects.push({ id: "pr", userId: "u1" });
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, projectId: "pr" }, projectName: "Mail" });
    db.projects.length = 0;
    for (const projects of [[], [{ id: "pr", userId: "other" }]]) {
      db.projects.push(...projects);
      expect(await applyProposal("u1", view.id)).toEqual({ ok: false, httpStatus: 404, error: "Project not found." });
      expect(db.proposals[0]).toMatchObject({ status: "PENDING", appliedPageId: null });
      expect(db.pages).toHaveLength(0);
    }
  });

  it.each(["moved", "trashed", "foreign", "missing"])("keeps project creation pending when the auto-apply panel is %s", async reason => {
    db.projects.push({ id: "pr", userId: "u1" });
    db.pages.push({ id: "panel", userId: reason === "foreign" ? "other" : "u1", deletedAt: null, projectId: "pr" });
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, projectId: "pr" } });
    db.beforeClaim = () => {
      if (reason === "trashed") db.pages[0].deletedAt = new Date();
      if (reason === "moved") db.pages[0].projectId = "other";
    };
    const result = await applyProposal("u1", view.id, { auto: true, panelPageId: reason === "missing" ? undefined : "panel" });
    expect(result).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("open page") });
    expect(db.proposals[0]).toMatchObject({ status: "PENDING", appliedPageId: null, autoApplied: false });
    expect(db.pages).toHaveLength(1);
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, page: { projectId: "pr" } });
  });

  it.each(["parent moved", "panel moved", "panel trashed", "panel missing", "unrelated roots"])(
    "leaves a sub-page pending when its destination leaves the open page's scope (%s)", async reason => {
      const projectId = reason === "unrelated roots" ? null : "pr";
      db.projects.push({ id: "pr", userId: "u1" }, { id: "other", userId: "u1" });
      db.pages.push(
        { id: "panel", userId: "u1", deletedAt: null, parentId: null, projectId },
        { id: "parent", userId: "u1", deletedAt: null, parentId: null, projectId },
      );
      const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, parentId: "parent" } });
      if (reason === "parent moved") db.pages[1].projectId = "other";
      if (reason === "panel moved") db.pages[0].projectId = "other";
      if (reason === "panel trashed") db.pages[0].deletedAt = new Date();
      const panelPageId = reason === "panel missing" ? undefined : "panel";
      expect(await applyProposal("u1", view.id, { auto: true, panelPageId })).toMatchObject({ ok: false, httpStatus: 409 });
      expect(db.pages).toHaveLength(2);
      expect(db.proposals[0]).toMatchObject({ status: "PENDING", autoApplied: false, appliedPageId: null });
      expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, page: { parentId: "parent", projectId: db.pages[1].projectId } });
    },
  );

  it.each(["open page", "descendant", "same project"])("auto-creates a sub-page under a live %s", async inside => {
    const projectId = inside === "same project" ? "pr" : null;
    if (projectId) db.projects.push({ id: projectId, userId: "u1" });
    db.childrenOf = "panel";
    db.pages.push(
      { id: "panel", userId: "u1", deletedAt: null, parentId: null, projectId },
      { id: "parent", userId: "u1", deletedAt: null, parentId: inside === "descendant" ? "panel" : null, projectId },
    );
    const parentId = inside === "open page" ? "panel" : "parent";
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, parentId } });
    expect(await applyProposal("u1", view.id, { auto: true, panelPageId: "panel" })).toMatchObject({ ok: true, page: { parentId, projectId } });
    expect(db.proposals[0]).toMatchObject({ status: "APPLIED", autoApplied: true });
  });

  it.each([{ projectId: 123 }, { projectName: null }])("rejects malformed stored placement %j", async invalid => {
    const view = await saveProposal("u1", "s1", create());
    Object.assign(db.proposals[0].payload as object, invalid);
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages).toHaveLength(0);
  });

  it("applies concurrent requests only once", async () => {
    const view = await saveProposal("u1", "s1", create());
    await Promise.all([applyProposal("u1", view.id), applyProposal("u1", view.id), applyProposal("u1", view.id)]);
    expect(db.pages).toHaveLength(1);
  });

  it("does not let another user read, apply or discard a proposal", async () => {
    const view = await saveProposal("u1", "s1", create());
    expect(await applyProposal("u2", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
    expect(await discardProposal("u2", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
    expect(db.pages).toHaveLength(0);
    expect(db.proposals[0].status).toBe("PENDING");
    expect((await proposalsByMessage("u2", "s1")).size).toBe(0);
  });

  it("discards a pending proposal and refuses to apply it afterwards", async () => {
    const view = await saveProposal("u1", "s1", create());
    expect(await discardProposal("u1", view.id)).toEqual({ ok: true, status: "discarded" });
    expect(await discardProposal("u1", view.id)).toEqual({ ok: true, status: "discarded" });
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages).toHaveLength(0);
  });

  it("cannot discard what was already applied", async () => {
    const view = await saveProposal("u1", "s1", create());
    await applyProposal("u1", view.id);
    expect(await discardProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
  });

  it("re-validates stored content before writing it", async () => {
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, proposed: { title: "x".repeat(300), icon: null, blocks: [] } } });
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 400 });
    expect(db.pages).toHaveLength(0);
    expect(db.proposals[0].status).toBe("PENDING");
  });

  it("groups saved proposals by the answer they were attached to, with their state", async () => {
    const a = await saveProposal("u1", "s1", create());
    const b = await saveProposal("u1", "s1", edit(seedPage(), 3));
    await saveProposal("u1", "s1", create()); // 紐付かなかった提案は履歴に出さない
    await attachProposals("u1", [a.id, b.id], "m1");
    await applyProposal("u1", a.id);
    const grouped = await proposalsByMessage("u1", "s1");
    expect([...grouped.keys()]).toEqual(["m1"]);
    expect(grouped.get("m1")!.map((view) => [view.kind, view.status])).toEqual([["create_proposal", "applied"], ["proposal", "pending"]]);
  });

  it("projects slim proposal payloads in SQL and preserves exact ProposalView shapes for edit and create proposals", async () => {
    seedPage();
    db.pages.push({ kind: "note", id: "parent1", userId: "u1", title: "Parent", blocks: [], version: 0, deletedAt: null });
    const savedEdit = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "note",
      page: { id: "pg", title: "Notes", version: 3 },
      draft: {
        title: { before: "Notes", after: "Renamed" },
        changes: [{ op: "replace", block: 1, before: "a", after: "b" }],
        proposed: { title: "Renamed", blocks: [para("large-body-only-in-db")] },
        images: [{ change: 0, side: "after", mimeType: "image/png", base64: FAKE_PNG_BASE64 }],
        focusIds: ["secret-focus-id"],
      },
    });
    const savedCreate = await saveProposal("u1", "s1", {
      kind: "CREATE",
      pageKind: "note",
      parentTitle: "Parent",
      draft: {
        title: "Fresh",
        icon: "📚",
        content: "hello",
        parentId: "parent1",
        proposed: { title: "Fresh", icon: "📚", blocks: [para("large-create-body")] },
      },
    });
    const savedCreateNullIcon = await saveProposal("u1", "s1", {
      kind: "CREATE",
      pageKind: "note",
      draft: {
        title: "Plain",
        icon: null,
        content: "plain",
        proposed: { title: "Plain", icon: null, blocks: [para("plain-body")] },
      },
    });
    await attachProposals("u1", [savedEdit.id, savedCreate.id, savedCreateNullIcon.id], "m1");

    db.rawQueries.length = 0;
    const grouped = await proposalsByMessage("u1", "s1");
    expect(db.rawQueries).toHaveLength(1);
    const query = db.rawQueries[0];
    expect(query.sql).toContain('FROM "notefable"."NoteProposal"');
    expect(query.sql).toContain("ARRAY['proposed', 'focusIds', 'images']");
    expect(query.sql).toContain(`"payload"->'proposed'->>'title'`);
    expect(query.sql).toContain(`"payload"->'proposed'->>'icon'`);
    expect(query.sql).toContain(`jsonb_build_object('change', img->'change', 'side', img->'side')`);
    expect(query.sql).toContain('"messageId" IS NOT NULL');
    expect(query.sql).toContain('m."id" = p."messageId" AND m."sessionId" = p."sessionId"');
    expect(query.sql).toContain('m."active" = true');
    expect(query.sql).toContain('ORDER BY "createdAt" ASC');
    expect(query.values).toEqual(["s1", "u1"]);

    const views = grouped.get("m1")!;
    expect(views).toEqual([savedEdit, savedCreate, savedCreateNullIcon]);
    expect(JSON.stringify(views)).not.toContain("large-body-only-in-db");
    expect(JSON.stringify(views)).not.toContain("large-create-body");
    expect(JSON.stringify(views)).not.toContain("secret-focus-id");
    expect(JSON.stringify(views)).not.toContain("proposal-images/u1/");
  });
});

describe("note proposals and the trash / edit history", () => {
  beforeEach(reset);
  const seedPage = (extra: Record<string, unknown> = {}) => { db.pages.push({ kind: "note", id: "pg", userId: "u1", title: "Notes", icon: "📚", blocks: [para("a")], version: 3, deletedAt: null, locked: false, ...extra }); return "pg"; };

  it("keeps the state it overwrites as an AI_EDIT revision when an edit is applied", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    const result = await applyProposal("u1", view.id);
    expect(result).toMatchObject({ ok: true, kind: "edit", page: { title: "Renamed", version: 4 } });
    expect(db.revisions).toHaveLength(1);
    expect(db.revisions[0]).toMatchObject({ noteId: "pg", userId: "u1", reason: "AI_EDIT", title: "Notes", icon: "📚", version: 3, blocks: [para("a")] });
  });

  it("adds no second revision when the same apply is sent again or sent concurrently", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    await Promise.all([applyProposal("u1", view.id), applyProposal("u1", view.id), applyProposal("u1", view.id)]);
    await applyProposal("u1", view.id);
    expect(db.revisions).toHaveLength(1);
    expect(db.pages[0].version).toBe(4);
  });

  it("never applies a note edit to a whiteboard or slide deck: 409, nothing written, the proposal stays pending", async () => {
    for (const [kind, error] of [["whiteboard", "This page is a whiteboard, not a note."], ["slides", "This page is a slide deck, not a note."]] as const) {
      db.pages.length = 0; db.proposals.length = 0;
      const view = await saveProposal("u1", "s1", edit(seedPage({ kind, blocks: [] }), 3));
      expect(await applyProposal("u1", view.id)).toEqual({ ok: false, httpStatus: 409, error });
      expect(db.pages[0]).toMatchObject({ title: "Notes", version: 3, blocks: [] });
      expect(db.revisions).toHaveLength(0);
      expect(db.proposals[0].status).toBe("PENDING");
    }
  });

  it("rolls the revision back together with the apply when the write loses a race", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    // 履歴を残した直後、書き込みの前に別のタブが保存して版が進む。
    db.beforePageWrite = () => { db.pages[0].version = 4; };
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("changed after the proposal") });
    expect(db.revisions).toHaveLength(0);
    expect(db.proposals[0].status).toBe("PENDING");
    // 他のタブの保存は、このインメモリ DB では同じトランザクション内の変更として巻き戻る。編集が書かれていないことだけを確かめる。
    expect(db.pages[0].title).toBe("Notes");
  });

  it("does not create a revision when the note changed since the proposal", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage({ version: 5 }), 3));
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.revisions).toHaveLength(0);
  });

  it("never edits a trashed note: 404, the proposal stays pending, no revision", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage({ deletedAt: new Date() }), 3));
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
    expect(db.proposals[0].status).toBe("PENDING");
    expect(db.pages[0]).toMatchObject({ title: "Notes", version: 3 });
    expect(db.revisions).toHaveLength(0);
  });

  it("treats a note trashed after the edit was applied as gone when the apply is retried", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    await applyProposal("u1", view.id);
    db.pages[0].deletedAt = new Date();
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
  });

  it("keeps only the newest 20 AI-edit revisions of a note, without touching auto-saves", async () => {
    seedPage();
    db.revisions.push({ id: "auto1", seq: 0, noteId: "pg", userId: "u1", reason: "AUTO", title: "Earlier", icon: null, blocks: [], version: 1, createdAt: new Date() });
    for (let version = 3; version < 3 + 52; version += 1) {
      db.pages[0].version = version;
      const view = await saveProposal("u1", "s1", edit("pg", version));
      await applyProposal("u1", view.id);
    }
    const marked = db.revisions.filter((row) => row.reason === "AI_EDIT");
    expect(marked).toHaveLength(20);
    const versions = marked.map((row) => row.version as number);
    expect(Math.min(...versions)).toBe(35);
    expect(Math.max(...versions)).toBe(54);
    expect(db.revisions.some((row) => row.id === "auto1")).toBe(true);
  });
});

describe("auto-apply and undo", () => {
  beforeEach(reset);
  const seedPage = (extra: Record<string, unknown> = {}) => { db.pages.push({ kind: "note", id: "pg", userId: "u1", title: "Notes", icon: "📚", blocks: [para("a")], version: 3, deletedAt: null, locked: false, ...extra }); return "pg"; };

  it("marks an auto-applied proposal, offers undo, and marks the page as written by the AI", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    expect(await applyProposal("u1", view.id, { auto: true })).toMatchObject({ ok: true });
    expect(db.proposals[0]).toMatchObject({ status: "APPLIED", autoApplied: true, appliedPageId: "pg", appliedVersion: 4, revisionId: db.revisions[0].id });
    expect(db.pages[0].aiUpdatedAt).toBeInstanceOf(Date);
    await attachProposals("u1", [view.id], "m1");
    const [shown] = (await proposalsByMessage("u1", "s1")).get("m1")!;
    expect(shown).toMatchObject({ status: "applied", autoApplied: true, undoable: true, pageKind: "note" });
  });

  it("undoes an applied edit by restoring the state before it, keeping the AI version in the history", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    await applyProposal("u1", view.id);
    const aiStamp = db.pages[0].aiUpdatedAt;
    const undone = await undoProposal("u1", view.id);
    expect(undone).toMatchObject({ ok: true, status: "undone", kind: "edit", page: { title: "Notes", version: 5, blocks: [para("a")] } });
    expect(db.revisions.map((row) => [row.reason, row.title, row.version])).toEqual([["AI_EDIT", "Notes", 3], ["RESTORE", "Renamed", 4]]);
    expect(db.proposals[0].status).toBe("UNDONE");
    // 元に戻すのは AI の書き込みではない（AI が書いた目印はそのまま）。
    expect(db.pages[0].aiUpdatedAt).toBe(aiStamp);
    // もう一度押しても同じ結果で、二重に戻さない。
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: true, status: "undone", page: { version: 5 } });
    expect(db.revisions).toHaveLength(2);
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
  });

  it("refuses to undo when the page changed after the AI edit, a pending proposal, or an old proposal without the applied version", async () => {
    const view = await saveProposal("u1", "s1", edit(seedPage(), 3));
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    await applyProposal("u1", view.id);
    db.pages[0].version = 5;
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("page history") });
    expect(db.proposals[0].status).toBe("APPLIED");
    expect(db.pages[0]).toMatchObject({ title: "Renamed", version: 5 });
    db.proposals[0].appliedVersion = null;
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("be undone here") });
    expect(await undoProposal("u2", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
  });

  it("undoes a created page by moving it to the trash, and a repeated undo returns it again", async () => {
    const view = await saveProposal("u1", "s1", create());
    await applyProposal("u1", view.id, { auto: true });
    const pageId = db.pages[0].id as string;
    expect(db.pages[0].aiUpdatedAt).toBeInstanceOf(Date);
    expect(await undoProposal("u1", view.id)).toEqual({ ok: true, status: "undone", kind: "create", trashedIds: [pageId] });
    expect(db.pages[0].deletedAt).toBeInstanceOf(Date);
    expect(db.proposals[0].status).toBe("UNDONE");
    // 最初の応答を受け取れなかった画面がもう一度押しても、ゴミ箱へ移したページを返す（そのページを閉じられるように）。
    expect(await undoProposal("u1", view.id)).toEqual({ ok: true, status: "undone", kind: "create", trashedIds: [pageId] });
    // ゴミ箱から戻した後なら空（開いているページを閉じさせない）。
    db.pages[0].deletedAt = null;
    expect(await undoProposal("u1", view.id)).toEqual({ ok: true, status: "undone", kind: "create", trashedIds: [] });
  });

  it("keeps a created page that was written to or got sub-pages after the AI made it", async () => {
    const view = await saveProposal("u1", "s1", create());
    await applyProposal("u1", view.id);
    const pageId = db.pages[0].id as string;
    db.pages[0].version = (db.pages[0].version as number) + 1;
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409, error: expect.stringContaining("changed after the AI created it") });
    expect(db.pages[0].deletedAt).toBeNull();
    expect(db.proposals[0].status).toBe("APPLIED");
    db.pages[0].version = (db.pages[0].version as number) - 1;
    db.pages.push({ kind: "note", id: "child", userId: "u1", title: "Child", blocks: [], version: 0, deletedAt: null, parentId: pageId });
    db.childrenOf = pageId;
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages.every((row) => row.deletedAt === null)).toBe(true);
    expect(db.proposals[0].status).toBe("APPLIED");
  });

  it("does not move a created page to the trash when a save lands between the check and the move", async () => {
    const view = await saveProposal("u1", "s1", create());
    await applyProposal("u1", view.id);
    // 確かめた後、移す直前に別のタブの保存が入る（版が進む）。
    db.beforePageWrite = () => { db.pages[0].version = (db.pages[0].version as number) + 1; };
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages[0].deletedAt).toBeNull();
    expect(db.proposals[0].status).toBe("APPLIED");
  });

  it("locks the full share path and refuses smart edits with an incomplete ancestor chain", async () => {
    const pageId = seedPage({ parentId: "moved-away" });
    const view = await saveProposal("u1", "s1", edit(pageId, 3));
    expect(await applyProposal("u1", view.id, { auto: true, requirePrivate: true })).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.rawQueries.some(query => query.sql.includes("FOR UPDATE OF p"))).toBe(true);
    expect(db.proposals[0].status).toBe("PENDING");
    expect(db.revisions).toHaveLength(0);
  });

  it.each(["direct", "inherited"])("rechecks %s public sharing at smart apply and rolls back the claim", async via => {
    const pageId = seedPage({ parentId: "parent" });
    db.pages.push({ id: "parent", userId: "u1", kind: "note", deletedAt: null });
    const view = await saveProposal("u1", "s1", edit(pageId, 3));
    Object.assign(db.pages[via === "direct" ? 0 : 1], { shareEnabled: true, shareToken: "shared", shareIncludeSubpages: true });
    expect(await applyProposal("u1", view.id, { auto: true, requirePrivate: true })).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.proposals[0].status).toBe("PENDING");
    expect(db.revisions).toHaveLength(0);
    expect(db.pages[0].version).toBe(3);
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true });
  });

  it("does not auto-apply to a page that was locked while the change was being prepared", async () => {
    db.pages.push({ kind: "note", id: "n1", userId: "u1", title: "Notes", blocks: [para("a")], version: 3, deletedAt: null, locked: true });
    const view = await saveProposal("u1", "s1", { kind: "EDIT", pageKind: "note", page: { id: "n1", title: "Notes", version: 3 }, draft: { changes: [], proposed: { title: "Notes", blocks: [para("b")] } } });
    expect(await applyProposal("u1", view.id, { auto: true })).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages.find((row) => row.id === "n1")).toMatchObject({ version: 3, locked: true });
    expect(db.proposals.find((row) => row.id === view.id)?.status).toBe("PENDING");
    // 利用者が自分で適用するときは、ロックの有無を問わない（ロックは画面の保護）。
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true });
  });

  it("says what happened to a proposal that is no longer pending, so the card can show it", async () => {
    const view = await saveProposal("u1", "s1", create());
    await applyProposal("u1", view.id);
    const pageId = db.pages[0].id as string;
    expect(await discardProposal("u1", view.id)).toEqual({ ok: false, httpStatus: 409, error: "This proposal was already applied.", status: "applied", pageId, undoable: true });
    await undoProposal("u1", view.id);
    expect(await discardProposal("u1", view.id)).toEqual({ ok: false, httpStatus: 409, error: "This change was undone.", status: "undone", pageId });
    expect(await applyProposal("u1", view.id)).toEqual({ ok: false, httpStatus: 409, error: "This change was undone.", status: "undone", pageId });
  });

  it("creates a sub-page inside the requested parent", async () => {
    db.pages.push({ kind: "note", id: "parent", userId: "u1", title: "Parent", blocks: [], version: 0, deletedAt: null, projectId: "g1" });
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, parentId: "parent", projectId: "g1" }, parentTitle: "Parent", projectName: "Original" });
    expect(view).toMatchObject({ parentId: "parent", parentTitle: "Parent" });
    expect(view).not.toHaveProperty("projectId");
    expect(view).not.toHaveProperty("projectName");
    db.pages[0].projectId = "moved";
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true, page: { parentId: "parent", groupId: "moved", projectId: "moved" } });
  });
});

describe("proposals for other page kinds (fake slides adapter)", () => {
  beforeEach(reset);
  const deck = (texts: string[]) => ({ slides: texts.map((text, index) => ({ id: `s${index + 1}`, elements: [{ id: `s${index + 1}-title`, type: "text", text }] })) });
  const seedDeck = () => {
    db.pages.push({ kind: "slides", id: "deck", userId: "u1", title: "Deck", icon: null, blocks: [], version: 2, deletedAt: null });
    db.canvases.push({ noteId: "deck", data: deck(["Intro", "End"]), segments: [], hash: "h", size: 10 });
  };
  const slidesEdit = (data = deck(["Welcome", "End"])): SaveInput => ({
    kind: "EDIT", pageKind: "slides", page: { id: "deck", title: "Deck", version: 2 },
    draft: {
      changes: [{ op: "update", block: 0, target: { type: "slide", number: 1 }, before: "Intro", after: "Welcome" }],
      proposed: { title: "Deck", data },
      images: [{ change: 0, side: "after", mimeType: "image/png", base64: FAKE_PNG_BASE64 }],
    },
  });

  it("keeps the canvas data on the server, puts the thumbnails in the file store and gives the card image URLs", async () => {
    seedDeck();
    files.stored.length = 0;
    const view = await saveProposal("u1", "s1", slidesEdit());
    // 画像の本体は DB に入れない（ファイル置き場に置き、提案には場所だけ）。容量の上限では止めない。
    expect(files.stored).toEqual([{ path: expect.stringMatching(/^proposal-images\/u1\/[0-9a-f-]{36}\.png$/), kind: "PROPOSAL_IMAGE", size: expect.any(Number), mimeType: "image/png", options: { enforce: false, held: true } }]);
    expect(JSON.stringify(db.proposals[0].payload)).not.toContain(FAKE_PNG_BASE64);
    expect(view).toMatchObject({ kind: "proposal", pageKind: "slides", proposed: { title: "Deck", blocks: [] } });
    expect(JSON.stringify(view)).not.toContain(FAKE_PNG_BASE64);
    expect(JSON.stringify(view)).not.toContain("s1-title");
    const [change] = (view as { changes: Record<string, unknown>[] }).changes;
    expect(change).toMatchObject({ target: { type: "slide", number: 1 }, afterImage: `/api/proposals/${view.id}/image?change=0&side=after` });
    expect(change).not.toHaveProperty("beforeImage");
    expect(await proposalImage("u1", view.id, 0, "after")).toEqual({ mimeType: "image/png", path: files.stored[0].path });
    expect(await proposalImage("u2", view.id, 0, "after")).toBeNull();
    expect(await proposalImage("u1", view.id, 0, "before")).toBeNull();
  });

  it("recovers the stored card and thumbnail when the acknowledgement is lost after insertion", async () => {
    files.stored.length = 0;
    files.discarded.length = 0;
    const push = db.proposals.push.bind(db.proposals);
    const insert = vi.spyOn(db.proposals, "push").mockImplementationOnce(row => {
      push(row);
      throw new Error("Lost acknowledgement");
    });
    try {
      const view = await saveProposal("u1", "s1", slidesEdit());
      expect(db.proposals).toHaveLength(1);
      expect(view).toMatchObject({ id: db.proposals[0].id, status: "pending", kind: "proposal" });
      expect(await proposalImage("u1", view.id, 0, "after")).toMatchObject({ path: files.stored[0].path });
      expect(files.discarded).toEqual([]);
    } finally {
      insert.mockRestore();
    }
  });

  it("removes the stored thumbnails when the database rejects the insert", async () => {
    seedDeck();
    files.stored.length = 0;
    files.discarded.length = 0;
    const create = db.proposals.push;
    db.proposals.push = () => { throw Object.assign(new Error("Missing session"), { code: "P2003" }); };
    try {
      await expect(saveProposal("u1", "s1", slidesEdit())).rejects.toThrow("Missing session");
    } finally {
      db.proposals.push = create;
    }
    expect(files.discarded).toEqual(files.stored.map((file) => file.path));
    expect(files.discarded).toHaveLength(1);
  });

  it("applies a slides edit with the same checks as a save, keeps the old deck as an AI_EDIT revision, and undoes it", async () => {
    seedDeck();
    const view = await saveProposal("u1", "s1", slidesEdit());
    const applied = await applyProposal("u1", view.id);
    expect(applied).toMatchObject({ ok: true, kind: "edit", page: { id: "deck", version: 3, data: deck(["Welcome", "End"]) } });
    expect(db.canvases[0]).toMatchObject({ data: deck(["Welcome", "End"]), segments: [{ id: "s1", text: "Welcome" }, { id: "s2", text: "End" }] });
    expect(db.revisions[0]).toMatchObject({ reason: "AI_EDIT", version: 2, blocks: [], data: deck(["Intro", "End"]) });
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: true, page: { version: 4, data: deck(["Intro", "End"]) } });
    expect(db.revisions[1]).toMatchObject({ reason: "RESTORE", version: 3, data: deck(["Welcome", "End"]) });
  });

  it("never writes a slides edit into a note, nor invalid canvas data", async () => {
    seedDeck();
    db.pages[0].kind = "note";
    const view = await saveProposal("u1", "s1", slidesEdit());
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.revisions).toHaveLength(0);
    reset();
    seedDeck();
    const bad = await saveProposal("u1", "s1", slidesEdit({ slides: [{ id: "a" }, { id: "a" }] } as never));
    expect(await applyProposal("u1", bad.id)).toMatchObject({ ok: false, httpStatus: 400 });
    expect(db.canvases[0].data).toEqual(deck(["Intro", "End"]));
  });

  it("creates a slide deck in a project with its canvas data", async () => {
    db.pages.push({ id: "panel", userId: "u1", deletedAt: null, projectId: "pr" });
    db.projects.push({ id: "pr", userId: "u1" });
    const view = await saveProposal("u1", "s1", { kind: "CREATE", pageKind: "slides", draft: { projectId: "pr", title: "Plan", icon: null, content: "Slide 1: A", proposed: { title: "Plan", icon: null, data: deck(["A"]) } } });
    const applied = await applyProposal("u1", view.id, { auto: true, panelPageId: "panel" });
    expect(applied).toMatchObject({ ok: true, kind: "create", page: { kind: "slides", projectId: "pr", title: "Plan", blocks: [], data: deck(["A"]) } });
    expect(db.canvases).toHaveLength(1);
  });
});

describe("payload checks", () => {
  beforeEach(reset);

  it("does not create a sub-page under a parent that went to the Trash, and keeps the proposal pending", async () => {
    db.pages.push({ kind: "note", id: "parent", userId: "u1", title: "Parent", blocks: [], version: 0, deletedAt: new Date() });
    const view = await saveProposal("u1", "s1", { ...create(), draft: { ...create().draft, parentId: "parent" } });
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 404 });
    expect(db.pages).toHaveLength(1);
    expect(db.proposals[0].status).toBe("PENDING");
  });

  it("refuses content of the wrong shape for the page kind instead of writing an empty page", async () => {
    db.pages.push({ kind: "slides", id: "deck", userId: "u1", title: "Deck", icon: null, blocks: [], version: 2, deletedAt: null });
    const view = await saveProposal("u1", "s1", { kind: "EDIT", pageKind: "slides", page: { id: "deck", title: "Deck", version: 2 }, draft: { changes: [], proposed: { title: "Deck", blocks: [] } } });
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.pages[0].version).toBe(2);
  });

  it("checks the icon of a new slide deck like a save does", async () => {
    const view = await saveProposal("u1", "s1", { kind: "CREATE", pageKind: "slides", draft: { title: "Plan", icon: "not an emoji", content: "", proposed: { title: "Plan", icon: "not an emoji", data: { slides: [] } } } });
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: false, httpStatus: 400 });
    expect(db.pages).toHaveLength(0);
  });
});

describe("canvas proposal before/after versioned preview (proposalContent)", () => {
  beforeEach(reset);
  const wbBefore = { elements: [{ id: "r1", type: "rectangle", x: 0, y: 0, width: 120, height: 60 }] };
  const wbAfter = {
    elements: [
      { id: "r1", type: "rectangle", x: 0, y: 0, width: 120, height: 60 },
      { id: "r2", type: "stickynote", x: 200, y: 0, width: 180, height: 140 },
    ],
  };

  it("serves after payload + focusIds without leaking them into toProposalView, and enforces ownership", async () => {
    db.pages.push({ kind: "whiteboard", id: "wb1", userId: "u1", title: "Board", icon: null, blocks: [], version: 2, deletedAt: null });
    db.canvases.push({ noteId: "wb1", data: wbBefore, segments: [], hash: "h", size: 10 });
    const view = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: "wb1", title: "Board", version: 2 },
      draft: {
        changes: [{ op: "add", block: 0, target: { type: "elements", count: 1, name: "Note" }, after: "stickynote: Note" }],
        focusIds: ["r2"],
        proposed: { title: "Board", data: wbAfter },
      },
    });

    // Slim proposal view omits canvas payload and focusIds.
    expect(JSON.stringify(view)).not.toContain('"r2"');
    expect(JSON.stringify(view)).not.toContain('"width"');
    expect(view.proposed).not.toHaveProperty("data");
    expect(view).not.toHaveProperty("focusIds");

    // Another user cannot read either side.
    expect(await proposalContent("u2", view.id, "after")).toMatchObject({ ok: false, httpStatus: 404 });
    expect(await proposalContent("u2", view.id, "before")).toMatchObject({ ok: false, httpStatus: 404 });

    // Owner gets after data + focusIds, and before data while pending + version matches.
    expect(await proposalContent("u1", view.id, "after")).toMatchObject({
      ok: true,
      content: { kind: "edit", pageKind: "whiteboard", status: "pending", side: "after", title: "Board", data: wbAfter, focusIds: ["r2"] },
    });
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { kind: "edit", pageKind: "whiteboard", status: "pending", side: "before", title: "Board", data: wbBefore, focusIds: ["r2"] },
    });
  });

  it("returns stale before state on pending version mismatch or deleted page", async () => {
    db.pages.push({ kind: "whiteboard", id: "wb1", userId: "u1", title: "Board", icon: null, blocks: [], version: 2, deletedAt: null });
    db.canvases.push({ noteId: "wb1", data: wbBefore, segments: [], hash: "h", size: 10 });
    const view = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: "wb1", title: "Board", version: 2 },
      draft: { changes: [], proposed: { title: "Board", data: wbAfter } },
    });

    db.pages[0].version = 3;
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { stale: true, reason: "version_mismatch" },
    });

    db.pages[0].version = 2;
    db.pages[0].deletedAt = new Date();
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { stale: true, reason: "deleted" },
    });
  });

  it("reads before snapshot from NoteRevision when applied or undone, handles pruned revision and discarded proposals", async () => {
    db.pages.push({ kind: "whiteboard", id: "wb1", userId: "u1", title: "Board", icon: null, blocks: [], version: 2, deletedAt: null });
    db.canvases.push({ noteId: "wb1", data: wbBefore, segments: [], hash: "h", size: 10 });
    const view = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: "wb1", title: "Board", version: 2 },
      draft: { changes: [], proposed: { title: "Board v2", data: wbAfter } },
    });

    // Apply creates AI_EDIT revision holding wbBefore.
    expect(await applyProposal("u1", view.id)).toMatchObject({ ok: true });
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { status: "applied", title: "Board", data: wbBefore },
    });

    // Undo keeps revisionId pointing to pre-AI snapshot.
    expect(await undoProposal("u1", view.id)).toMatchObject({ ok: true });
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { status: "undone", title: "Board", data: wbBefore },
    });

    // Pruned revision returns unavailable cleanly.
    db.revisions.length = 0;
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { unavailable: true, reason: "revision_missing" },
    });

    // Discarded proposal returns unavailable (discarded).
    const disc = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: "wb1", title: "Board", version: 4 },
      draft: { changes: [], proposed: { title: "Board", data: wbAfter } },
    });
    await discardProposal("u1", disc.id);
    expect(await proposalContent("u1", disc.id, "before")).toMatchObject({
      ok: true,
      content: { status: "discarded", unavailable: true, reason: "discarded" },
    });
  });

  it("says page, not note, when a whiteboard proposal is stale or its page is gone", async () => {
    db.pages.push({ kind: "whiteboard", id: "wb2", userId: "u1", title: "Board", icon: null, blocks: [], version: 5, deletedAt: null });
    db.canvases.push({ noteId: "wb2", data: wbBefore, segments: [], hash: "h", size: 10 });
    const edit = (pageId: string) => saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: pageId, title: "Board", version: 2 },
      draft: { changes: [], proposed: { title: "Board", data: wbAfter } },
    });
    expect(await applyProposal("u1", (await edit("wb2")).id)).toMatchObject({ ok: false, httpStatus: 409, error: "This page changed after the proposal was made. Ask again to get a fresh proposal." });
    expect(await applyProposal("u1", (await edit("missing")).id)).toMatchObject({ ok: false, httpStatus: 404, error: "Page not found." });
  });

  it("returns empty: true for CREATE before preview and rejects note proposals with 400", async () => {
    const wbCreate = await saveProposal("u1", "s1", {
      kind: "CREATE",
      pageKind: "whiteboard",
      projectName: "Mail",
      draft: { projectId: "pr", title: "Fresh Board", icon: null, content: "Item", proposed: { title: "Fresh Board", icon: null, data: wbAfter } },
    });
    expect(await proposalContent("u1", wbCreate.id, "before")).toMatchObject({
      ok: true,
      content: { kind: "create", pageKind: "whiteboard", projectName: "Mail", empty: true },
    });
    expect(await proposalContent("u1", wbCreate.id, "after")).toMatchObject({
      ok: true,
      content: { kind: "create", pageKind: "whiteboard", projectName: "Mail", data: wbAfter },
    });

    const noteProp = await saveProposal("u1", "s1", create());
    expect(await proposalContent("u1", noteProp.id, "after")).toMatchObject({ ok: false, httpStatus: 400 });
  });

  it("applies a whiteboard edit with AI_EDIT revision, undoes it cleanly, and refuses auto-apply on locked whiteboards", async () => {
    db.pages.push({ kind: "whiteboard", id: "wb_lock", userId: "u1", title: "Board", icon: null, blocks: [], version: 1, deletedAt: null, locked: true });
    db.canvases.push({ noteId: "wb_lock", data: wbBefore, segments: [], hash: "h", size: 10 });
    const lockedView = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "whiteboard",
      page: { id: "wb_lock", title: "Board", version: 1 },
      draft: {
        changes: [{ op: "add", block: 0, target: { type: "elements", count: 1, name: "Note" }, after: "stickynote: Note" }],
        focusIds: ["r2"],
        proposed: { title: "Board", data: wbAfter },
      },
    });
    expect(await applyProposal("u1", lockedView.id, { auto: true })).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.proposals.find((p) => p.id === lockedView.id)?.status).toBe("PENDING");
    expect(db.canvases[0].data).toEqual(wbBefore);

    const applied = await applyProposal("u1", lockedView.id);
    expect(applied).toMatchObject({ ok: true, kind: "edit", page: { id: "wb_lock", version: 2, data: wbAfter } });
    expect(db.revisions).toHaveLength(1);
    expect(db.revisions[0]).toMatchObject({ reason: "AI_EDIT", version: 1, data: wbBefore });
    expect(await proposalContent("u1", lockedView.id, "before")).toMatchObject({
      ok: true,
      content: { status: "applied", side: "before", data: wbBefore },
    });

    const undone = await undoProposal("u1", lockedView.id);
    expect(undone).toMatchObject({ ok: true, status: "undone", page: { id: "wb_lock", version: 3, data: wbBefore } });
    expect(db.revisions).toHaveLength(2);
    expect(db.revisions[1]).toMatchObject({ reason: "RESTORE", version: 2, data: wbAfter });
  });

  it("serves before/after content for slides proposals, applies with AI_EDIT revision, undoes cleanly, and refuses auto-apply on locked slide decks", async () => {
    const slidesBefore = { format: 1, theme: { id: "simple", mode: "light" }, slides: [{ id: "s1", layout: "title", elements: [] }] };
    const slidesAfter = { format: 1, theme: { id: "tech", mode: "dark" }, slides: [{ id: "s1", layout: "title", elements: [] }] };
    db.pages.push({ kind: "slides", id: "deck_lock", userId: "u1", title: "Deck", icon: null, blocks: [], version: 2, deletedAt: null, locked: true });
    db.canvases.push({ noteId: "deck_lock", data: slidesBefore, segments: [], hash: "h", size: 10 });

    const view = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "slides",
      page: { id: "deck_lock", title: "Deck", version: 2 },
      draft: {
        changes: [{ op: "update", block: 0, before: "Theme: simple (light)", after: "Theme: tech (dark)" }],
        focusIds: ["s1"],
        proposed: { title: "Deck", data: slidesAfter },
      },
    });

    // Pending before/after preview serves live slides before and proposed slides after with focusIds.
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { kind: "edit", pageKind: "slides", status: "pending", side: "before", data: slidesBefore, focusIds: ["s1"] },
    });
    expect(await proposalContent("u1", view.id, "after")).toMatchObject({
      ok: true,
      content: { kind: "edit", pageKind: "slides", status: "pending", side: "after", data: slidesAfter, focusIds: ["s1"] },
    });

    // Auto-apply refuses a locked slide deck cleanly and keeps proposal pending.
    expect(await applyProposal("u1", view.id, { auto: true })).toMatchObject({ ok: false, httpStatus: 409 });
    expect(db.proposals.find((p) => p.id === view.id)?.status).toBe("PENDING");
    expect(db.canvases[0].data).toEqual(slidesBefore);

    // Manual apply creates AI_EDIT revision, bumps version, and before preview reads from revision snapshot.
    const applied = await applyProposal("u1", view.id);
    expect(applied).toMatchObject({ ok: true, kind: "edit", page: { id: "deck_lock", version: 3, data: slidesAfter } });
    expect(db.revisions).toHaveLength(1);
    expect(db.revisions[0]).toMatchObject({ reason: "AI_EDIT", version: 2, data: slidesBefore });
    expect(await proposalContent("u1", view.id, "before")).toMatchObject({
      ok: true,
      content: { status: "applied", side: "before", data: slidesBefore },
    });

    // Undo restores slidesBefore and records RESTORE revision.
    const undone = await undoProposal("u1", view.id);
    expect(undone).toMatchObject({ ok: true, status: "undone", page: { id: "deck_lock", version: 4, data: slidesBefore } });
    expect(db.revisions).toHaveLength(2);
    expect(db.revisions[1]).toMatchObject({ reason: "RESTORE", version: 3, data: slidesAfter });

    // Auto-apply refuses even if the deck is locked concurrently between the read and write inside the transaction.
    db.pages.push({ kind: "slides", id: "deck_race", userId: "u1", title: "Race Deck", icon: null, blocks: [], version: 1, deletedAt: null, locked: false });
    db.canvases.push({ noteId: "deck_race", data: slidesBefore, segments: [], hash: "h", size: 10 });
    const raceView = await saveProposal("u1", "s1", {
      kind: "EDIT",
      pageKind: "slides",
      page: { id: "deck_race", title: "Race Deck", version: 1 },
      draft: {
        changes: [{ op: "update", block: 0, before: "light", after: "dark" }],
        focusIds: ["s1"],
        proposed: { title: "Race Deck", data: slidesAfter },
      },
    });
    db.beforePageWrite = () => {
      // Simulate concurrent lock commit right before updateMany evaluates where.locked === false.
      const row = db.pages.find((p) => p.id === "deck_race");
      if (row) row.locked = true;
    };
    const raced = await applyProposal("u1", raceView.id, { auto: true });
    expect(raced).toMatchObject({ ok: false, httpStatus: 409 });
    expect(raced.ok ? "" : raced.error).toContain("locked");
    expect(db.proposals.find((p) => p.id === raceView.id)?.status).toBe("PENDING");
  });
});
