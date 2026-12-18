import { beforeEach, describe, expect, it, vi } from "vitest";
import { createToolRunner } from "@/app/api/chat/tool-runner";
import { isReadOnlyTool } from "@/lib/chat-tools";
import { createTranslator } from "@/lib/i18n/translate";
import { loadMessages } from "@/lib/i18n/messages/load";
import { blocksToMarkdown, markdownToBlocks } from "@/lib/note-markdown";
import { createPageImageBudget, type AdapterPage, type CreateDraft, type PageAdapter } from "./adapter";
import { PageDrafts } from "./drafts";
import { PAGE_ADAPTERS } from "./registry";
import { pageToolDefinitions, runPageTool, type ToolContext } from "./tools";

const db = vi.hoisted(() => ({
  find: vi.fn(), canvas: vi.fn(), save: vi.fn(), findProposal: vi.fn(), apply: vi.fn(), store: vi.fn(), discard: vi.fn(), sync: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {
    $queryRaw: async (query: unknown) => {
      const row = await db.find(query);
      if (!row) return [];
      const canvas = row.kind !== "note" ? await db.canvas() : null;
      return [{ ...row, segments: row.canvas?.segments, data: canvas?.data }];
    },
    notePage: { findFirst: db.find }, noteCanvas: { findFirst: db.canvas }, noteProposal: { create: db.save, findFirst: db.findProposal },
  },
}));
vi.mock("@/lib/note-embeddings", () => ({ AI_SEMANTIC_THRESHOLD: 0.32, scheduleNoteEmbeddingBackfill: vi.fn(), scheduleNoteEmbeddingSync: db.sync, semanticSearchNotes: vi.fn() }));
vi.mock("@/lib/page-ai/proposals", async load => ({ ...await load<object>(), applyProposal: db.apply, proposalView: vi.fn(async () => null) }));
vi.mock("@/lib/stored-files", async load => ({ ...await load<object>(), storeFile: db.store, discardStoredFiles: db.discard }));

const page: AdapterPage = {
  id: "note", title: "Source", icon: null, kind: "note", version: 4, updatedAt: new Date(),
  blocks: markdownToBlocks("Original\nKeep this"),
};
const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
  userId: "own", sessionId: "chat", excludeMessageIds: [], drafts: new PageDrafts("own", "chat"),
  vision: true, imageBudget: createPageImageBudget(), ...extra,
});
const edit = (text: string, target = { noteId: "note", version: 4 }) => ({
  ...target, draft: true, edits: [{ op: "replace", block: 1, markdown: text }],
});
const ref = (result: { content: string }) => {
  const { noteId, version, status, applied } = JSON.parse(result.content);
  expect({ noteId, status, applied }).toEqual({ noteId: expect.stringMatching(/^draft:/), status: "draft", applied: false });
  return { noteId, version };
};
const finish = (target: { noteId: string; version: number }, context: ToolContext, action = "submit") =>
  runPageTool("finish_page_draft", { ...target, action }, context);

beforeEach(() => {
  vi.clearAllMocks();
  db.find.mockResolvedValue(page);
  db.save.mockImplementation(async ({ data }) => ({ ...data, status: "PENDING", appliedVersion: null, revisionId: null, appliedPageId: null }));
  db.findProposal.mockResolvedValue(null);
  db.apply.mockResolvedValue({ ok: true, status: "applied", page: { id: page.id }, appliedVersion: 5 });
});

describe("answer-scoped edit sessions", () => {
  it.each(["safe", "unsafe first", "unsafe last"])("smart approval checks every retained step (%s)", async scenario => {
    const context = ctx({ autoApply: "smart", panelPageId: page.id });
    const insert = { op: "insert_after", block: 1, markdown: "Added" };
    const replace = { op: "replace", block: 1, markdown: "Overwrite" };
    const first = ref(await runPageTool("propose_note_edit", {
      noteId: page.id, version: page.version, draft: true, edits: [scenario === "unsafe first" ? replace : insert],
    }, context));
    const second = ref(await runPageTool("propose_note_edit", {
      ...first, edits: [scenario === "unsafe last" ? replace : { op: "update_block", block: 1, textColor: "green" }],
    }, context));
    expect(db.apply).not.toHaveBeenCalled();
    const submitted = await finish(second, context);
    expect(JSON.parse(submitted.content).applied).toBe(scenario === "safe");
    expect(db.save).toHaveBeenCalledOnce();
    if (scenario === "safe") expect(db.apply).toHaveBeenCalledWith("own", expect.any(String), { auto: true, requirePrivate: true });
    else expect(db.apply).not.toHaveBeenCalled();
  });

  it.each([
    { op: "delete", block: 1 },
    { op: "edit_inline", block: 1, match: "Original", markdown: "" },
    { op: "insert_after", block: 1, markdown: "[Visit](https://example.com)" },
    { op: "edit_inline", block: 1, match: "Original", link: "https://example.com" },
  ])("holds a whole mixed proposal for review when it contains $op", async sensitive => {
    const context = ctx({ autoApply: "smart", panelPageId: page.id });
    const run = await runPageTool("propose_note_edit", {
      noteId: page.id, version: page.version, edits: [sensitive, { op: "insert_after", block: 2, markdown: "Added" }],
    }, context);
    expect(JSON.parse(run.content)).toMatchObject({ status: "proposed", applied: false, autoApplyFailed: expect.stringContaining("review") });
    expect(db.apply).not.toHaveBeenCalled();
  });

  it("applies an ordinary drawing but holds whiteboard deletions", async () => {
    const { buildWhiteboardScene } = await import("@/lib/whiteboard/ai-scene");
    const { data } = await buildWhiteboardScene({ elements: [{ type: "rectangle", x: 30, y: 30, width: 100, height: 60 }] });
    db.find.mockResolvedValue({ ...page, kind: "whiteboard", blocks: [] });
    db.canvas.mockResolvedValue({ data });
    const run = (op: object) => runPageTool("propose_whiteboard_edit",
      { noteId: page.id, version: page.version, operations: [op] }, ctx({ autoApply: "smart", panelPageId: page.id }));
    const drawing = await run({ op: "draw", elementType: "freedraw", points: [[0, 0], [10, 10]] });
    expect(JSON.parse(drawing.content).applied).toBe(true);
    const deletion = await run({ op: "delete_elements", elementIds: [data.elements[0].id] });
    expect(JSON.parse(deletion.content).applied).toBe(false);
    expect(db.apply).toHaveBeenCalledOnce();
  });

  it("applies an added slide but holds overwrites of speaker notes", async () => {
    db.find.mockResolvedValue({ ...page, kind: "slides", blocks: [] });
    db.canvas.mockResolvedValue({ data: { format: 1, theme: { id: "simple", mode: "light" },
      slides: [{ id: "s1", layout: "bullets", notes: "Original notes", elements: [] }] } });
    const run = (op: object) => runPageTool("propose_slides_edit",
      { noteId: page.id, version: page.version, operations: [op] }, ctx({ autoApply: "smart", panelPageId: page.id }));
    const addition = await run({ op: "add_slide", afterSlideId: "s1", title: "Agenda", body: "- One" });
    expect(JSON.parse(addition.content).applied).toBe(true);
    const update = await run({ op: "update_slide", slideId: "s1", notes: "Overwrite" });
    expect(JSON.parse(update.content).applied).toBe(false);
    for (const metadata of [{ notes: "Replacement" }, { hidden: false }, { section: "Part 2" }, { transition: "fade" }]) {
      const result = await run({ op: "add_element", slideId: "s1", elementType: "text", body: "Agenda", x: 100, y: 100, ...metadata });
      expect(result.content).toContain("add_element does not use");
    }
    expect(db.apply).toHaveBeenCalledOnce();
  });

  it("requires smart review for a new page even at the workspace root", async () => {
    const result = await runPageTool("propose_note_create", { title: "New", markdown: "Content" },
      ctx({ autoApply: "smart", panelPageId: page.id }));
    expect(JSON.parse(result.content)).toMatchObject({ applied: false, created: false, status: "proposed" });
    expect(db.apply).not.toHaveBeenCalled();
  });

  it("runs a high-confidence content check before submit and leaves a correctable draft, without writing twice", async () => {
    const reviewDraft = vi.fn().mockResolvedValueOnce("Review the requested example").mockResolvedValueOnce(null);
    const context = ctx({ reviewDraft });
    const one = ref(await runPageTool("propose_note_edit", edit("Weak"), context));
    const result = await finish(one, context);
    expect(JSON.parse(result.content)).toMatchObject({ status: "draft", applied: false, feedback: "Review the requested example" });
    expect(db.save).not.toHaveBeenCalled();
    expect(db.apply).not.toHaveBeenCalled();
    const fixed = ref(await runPageTool("propose_note_edit", edit("Revised", one), context));
    await finish(fixed, context);
    expect(db.save).toHaveBeenCalledOnce();
  });

  it("keeps submission available if an optional review fails", async () => {
    const context = ctx({ reviewDraft: vi.fn().mockRejectedValue(new Error("unavailable")) });
    const one = ref(await runPageTool("propose_note_edit", edit("Ready"), context));
    expect(JSON.parse((await finish(one, context)).content).status).toBe("proposed");
    expect(db.save).toHaveBeenCalledOnce();
  });

  it("keeps one portable strict tool set and a single serial finalization path", () => {
    const definitions = pageToolDefinitions();
    for (const tool of definitions.filter(tool => tool.name.startsWith("propose_"))) {
      expect(tool.parameters).toMatchObject({ required: expect.arrayContaining(["draft"]), properties: { draft: { type: ["boolean", "null"] } } });
    }
    expect(definitions.filter(tool => tool.name === "finish_page_draft")).toHaveLength(1);
    expect(isReadOnlyTool("finish_page_draft")).toBe(false);
    expect(definitions.some(tool => tool.name === "preview_page")).toBe(false);
  });

  it("inspects and corrects a note, rejects competing and stale calls, and emits just the final diff against the original page", async () => {
    const context = ctx();
    const start = await runPageTool("propose_note_edit", { ...edit("wrong"), title: "Intermediate" }, context);
    const one = ref(start);
    expect(start.events).toBeUndefined();
    expect(start.content).toContain("wrong");
    const read = await runPageTool("read_note", one, context);
    expect(read.content).toContain("[1] wrong");
    expect(read.content).toContain("Temporary draft only");
    expect(read.content).toContain("private data");
    expect(await runPageTool("propose_note_edit", { ...edit("collision"), draft: false }, context)).toMatchObject({ isError: true });
    const two = ref(await runPageTool("propose_note_edit", { ...edit("Correct", one), title: "Final", draft: null }, context));
    expect(two).toEqual({ noteId: one.noteId, version: one.version + 1 });
    expect(await finish(one, context)).toMatchObject({ isError: true });
    expect(await runPageTool("propose_note_edit", edit("stale", one), context)).toMatchObject({ isError: true });
    expect(db.save).not.toHaveBeenCalled();
    const submitted = await finish(two, context);
    expect(JSON.parse(submitted.content)).toMatchObject({ status: "proposed", applied: false });
    expect(submitted.events).toEqual([expect.objectContaining({
      pageId: page.id, baseVersion: 4, type: "notefable.proposal", title: { before: "Source", after: "Final" },
      changes: [{ op: "replace", block: 1, before: "Original", after: "Correct" }], proposed: { title: "Final", blocks: [] },
    })]);
    const payload = db.save.mock.calls[0][0].data.payload;
    expect(blocksToMarkdown(payload.proposed.blocks)).toBe("Correct\nKeep this");
    expect(JSON.stringify(payload)).not.toMatch(/wrong|Intermediate|draft:/);
    expect(await finish(two, context)).toMatchObject({ isError: true });
    expect(db.save).toHaveBeenCalledTimes(1);
    expect(db.apply).not.toHaveBeenCalled();
    expect(blocksToMarkdown(page.blocks)).toBe("Original\nKeep this");
  });

  it("focuses a draft excerpt on the edit even when the entire note fits only the larger read budget", async () => {
    const opening = "Intro ".repeat(550);
    db.find.mockResolvedValue({ ...page, blocks: markdownToBlocks(opening + "\nOld") });
    const context = ctx();
    const staged = await runPageTool("propose_note_edit", {
      noteId: "note", version: 4, draft: true, edits: [{ op: "replace", block: 2, markdown: "Corrected" }],
    }, context);
    expect(JSON.parse(staged.content).preview).toContain("[2] Corrected");
    const whole = await runPageTool("read_note", { ...ref(staged), ids: ["2"] }, context);
    expect(whole.content).toContain("[1] Intro");
    expect(whole.content).toContain("[2] Corrected");
  });

  it("focuses a moved block by its final identity and keeps the card anchored to the old number", async () => {
    const original = markdownToBlocks(`${"Intro ".repeat(450)}\nLeave alone\nMove me`);
    db.find.mockResolvedValue({ ...page, blocks: original });
    const context = ctx();
    const result = await runPageTool("propose_note_edit", {
      noteId: "note", version: 4, draft: true, edits: [{ op: "move", block: 3, target: 1, position: "before" }],
    }, context);
    const preview = JSON.parse(result.content).preview;
    expect(preview).toContain("[1] Move me");
    expect(preview).toContain('"block":1');
    expect(preview).not.toContain("Leave alone");
    await finish(ref(result), context);
    const payload = db.save.mock.calls[0][0].data.payload;
    expect(payload.changes[0]).toMatchObject({ op: "move", block: 3 });
    expect(payload).not.toHaveProperty("focusIds");
  });

  it("previews the affected late block on creation and follows it through renumbering", async () => {
    const context = ctx();
    const markdown = ["Intro ".repeat(500), "Two", "Three", "Four", "Five", "Focus"].join("\n");
    const result = await runPageTool("propose_note_create", {
      title: "Six", draft: true, markdown, edits: [{ op: "update_block", block: 6, textColor: "green" }],
    }, context);
    const preview = JSON.parse(result.content).preview;
    expect(preview).toContain("[6] Focus");
    expect(preview).toContain('"block":6');
    expect(preview).toContain('"textColor":"green"');
    const revised = await runPageTool("propose_note_edit", {
      ...ref(result), edits: [
        { op: "insert_before", block: 1, markdown: "Added" }, { op: "edit_inline", block: 6, addStyles: ["underline"] },
      ],
    }, context);
    expect(JSON.parse(revised.content).preview).toContain("[7] Focus");
    await finish(ref(revised), context);
    const payload = db.save.mock.calls[0][0].data.payload;
    expect(payload.content).toContain("Text color · Green · block 7");
    expect(payload).not.toHaveProperty("changes");
    expect(payload).not.toHaveProperty("focusIds");
  });

  it("describes only final formatting, including changes invisible in Markdown, in the request locale", async () => {
    const t = createTranslator(await loadMessages("zh"));
    const context = ctx({ t });
    const step = (target: object, fields: object) => runPageTool("propose_note_edit", {
      ...target, draft: true, edits: [{ op: "edit_inline", block: 1, match: "Original", ...fields }],
    }, context);
    const one = ref(await step({ noteId: "note", version: 4 }, { addStyles: ["underline"], textColor: "red" }));
    const two = ref(await step(one, { textColor: "blue" }));
    await finish(two, context);
    const [change] = db.save.mock.calls[0][0].data.payload.changes;
    expect(change.before).toBe("Original");
    expect(change.after).toContain(t("Underline"));
    expect(change.after).toContain(t("Blue"));
    expect(change.after).not.toContain(t("Red"));
    expect(change.dropsFormatting).toBeUndefined();
  });

  it("ties formatting and file removals to their original ranges after a numbering shift", async () => {
    const blocks = markdownToBlocks("First\nKeep\nRich\nAnchor");
    blocks[2].content = [{ type: "text", text: "Rich", styles: { underline: true } }];
    blocks.push({ id: "image", type: "image", props: {
      url: "/api/pages/files?key=note-files/own/11111111-1111-1111-1111-111111111111.png", name: "image.png",
    }, children: [] });
    db.find.mockResolvedValue({ ...page, blocks });
    const context = ctx();
    const one = ref(await runPageTool("propose_note_edit", edit("Changed\nAdded"), context));
    const two = ref(await runPageTool("propose_note_edit", {
      ...one, edits: [{ op: "replace", block: 4, markdown: "Plain" }, { op: "delete", block: 6 }],
    }, context));
    await finish(two, context);
    const changes = db.save.mock.calls[0][0].data.payload.changes;
    expect(changes).toMatchObject([{ block: 1 }, { block: 3, dropsFormatting: true }, { block: 5, dropsMedia: true }]);
    expect(changes.filter((c: { dropsFormatting?: boolean }) => c.dropsFormatting)).toHaveLength(1);
    expect(changes.filter((c: { dropsMedia?: boolean }) => c.dropsMedia)).toHaveLength(1);
  });

  it("retains each actual formatting loss in a disjoint multi-block conversion", async () => {
    const blocks = markdownToBlocks("```\nCode\n```\nKeep\nRich\nAnchor\nAlso rich\nKeep too\nTail");
    for (const i of [2, 4]) blocks[i].content = [{ type: "text", text: "Rich" + i, styles: { underline: true } }];
    db.find.mockResolvedValue({ ...page, blocks });
    const context = ctx();
    const one = ref(await runPageTool("propose_note_edit", {
      noteId: "note", version: 4, draft: true,
      edits: [{ op: "convert", block: 1, blocks: [1, 3, 5], blockType: "codeBlock" }],
    }, context));
    const two = ref(await runPageTool("propose_note_edit", { ...one, edits: [{ op: "replace", block: 7, markdown: "Final" }] }, context));
    await finish(two, context);
    const payload = db.save.mock.calls[0][0].data.payload;
    const changed = payload.changes.filter((entry: { dropsFormatting?: boolean }) => entry.dropsFormatting);
    expect(changed).toMatchObject([{ block: 3 }, { block: 5 }]);
    expect(JSON.stringify(payload)).not.toContain("formattingLossIds");
  });

  it("excludes the unchanged suffix when the last preview slot is a deletion", () => {
    const blocks = markdownToBlocks(Array.from({ length: 110 }, (_, i) => "Line " + (i + 1)).join("\n"));
    const after = blocks.map((block, i) => i < 98 && i % 2 === 0 ? markdownToBlocks("New")[0] : block);
    after.splice(98, 1);
    const preview = PAGE_ADAPTERS.note.reconcile!({ ...page, blocks }, { ...page, blocks: after }, []);
    expect(preview.changes).toHaveLength(50);
    expect(preview.changes.at(-1)).toEqual({ op: "delete", block: 99, before: "Line 99" });
  });

  it("does not let a wrong kind, malformed flag, another answer, account or chat use the draft", async () => {
    const context = ctx();
    const target = ref(await runPageTool("propose_note_edit", edit("private"), context));
    for (const other of [ctx(), { ...context, userId: "other" }, { ...context, sessionId: "other" }]) {
      for (const tool of ["read_note", "preview_page", "propose_note_edit", "finish_page_draft"]) {
        const denied = await runPageTool(tool, { ...edit("more", target), action: "submit" }, other);
        expect(denied.isError).toBe(true);
        expect(denied.content).not.toContain("private");
      }
    }
    expect(await runPageTool("propose_slides_edit", target, context)).toMatchObject({ isError: true });
    expect(await runPageTool("propose_note_create", { title: "x", draft: "true" }, context)).toMatchObject({ isError: true });
    expect(await finish(target, context, "force")).toMatchObject({ isError: true });
    expect(await finish({ noteId: "note", version: 4 }, context)).toMatchObject({ isError: true });
    expect(db.save).not.toHaveBeenCalled();
  });

  it("rejects deleted or changed originals even before auto-apply and allows stale draft discard", async () => {
    for (const row of [null, { ...page, version: 5 }, { ...page, kind: "slides" }]) {
      const context = ctx({ autoApply: true, panelPageId: page.id });
      db.find.mockResolvedValue(page);
      const target = ref(await runPageTool("propose_note_edit", edit("private"), context));
      db.find.mockResolvedValue(row);
      for (const name of ["read_note", "preview_page", "propose_note_edit", "finish_page_draft"]) {
        const result = await runPageTool(name, { ...edit("extra", target), action: "submit" }, context);
        expect(result.isError).toBe(true);
        expect(result.content).not.toContain("private");
      }
      expect(await finish(target, context, "discard")).not.toHaveProperty("isError");
    }
    expect(db.save).not.toHaveBeenCalled();
    expect(db.apply).not.toHaveBeenCalled();
    for (const [query] of db.find.mock.calls) {
      if (query.sql) {
        expect(query.values).toEqual([page.id, "own"]);
        expect(query.sql).toContain('p."id" = ? AND p."userId" = ? AND p."deletedAt" IS NULL');
      } else expect(query.where).toEqual({ userId: "own", id: page.id, deletedAt: null });
    }
  });

  it("checks the latest lock and panel scope, only applying the submitted draft on the active unlocked page", async () => {
    for (const [locked, panel] of [[true, "note"], [false, "other"], [false, "note"]] as const) {
      const context = ctx({ autoApply: true, panelPageId: panel });
      db.find.mockResolvedValue(page);
      const target = ref(await runPageTool("propose_note_edit", edit("final"), context));
      expect(db.apply).not.toHaveBeenCalled();
      db.find.mockResolvedValue({ ...page, locked });
      const result = await finish(target, context);
      expect(JSON.parse(result.content).applied).toBe(!locked && panel === page.id);
    }
    expect(db.apply).toHaveBeenCalledTimes(1);
    expect(db.sync).toHaveBeenCalledWith("own", ["note"]);
  });

  it("undoes only corrections and never reuses version numbers", async () => {
    const context = ctx();
    const start = ref(await runPageTool("propose_note_edit", edit("First"), context));
    expect(await finish(start, context, "undo")).toMatchObject({ isError: true });
    const changed = ref(await runPageTool("propose_note_edit", edit("Wrong", start), context));
    const undone = ref(await finish(changed, context, "undo"));
    expect(undone.version).toBe(3);
    expect(await finish(changed, context)).toMatchObject({ isError: true });
    expect((await runPageTool("read_note", undone, context)).content).toContain("[1] First");
    await finish(undone, context, "discard");
    expect(await runPageTool("read_note", undone, context)).toMatchObject({ isError: true });
    expect(db.save).not.toHaveBeenCalled();
  });

  it("carries placement and icon through a creation, refreshes the preview and rechecks the destination at submission", async () => {
    const context = ctx();
    const create = { title: "New", markdown: "first", icon: "📒", parentId: "folder", draft: true };
    db.find.mockResolvedValueOnce({ id: "folder", title: "Old name", projectId: null });
    const one = ref(await runPageTool("propose_note_create", create, context));
    const two = ref(await runPageTool("propose_note_edit", { ...edit("fixed", one), title: "Updated" }, context));
    db.find.mockResolvedValueOnce({ id: "folder", title: "Folder", projectId: null });
    const submitted = await finish(two, context);
    expect(submitted.events).toMatchObject([{ type: "notefable.create_proposal", parentId: "folder", parentTitle: "Folder", icon: "📒", title: "Updated", content: "fixed" }]);
    expect(db.save.mock.calls[0][0].data.payload.proposed.icon).toBe("📒");
    db.find.mockResolvedValueOnce({ id: "folder", title: "Folder", projectId: null });
    const another = ref(await runPageTool("propose_note_create", create, context));
    db.find.mockResolvedValueOnce(null);
    expect(await finish(another, context)).toMatchObject({ isError: true });
    expect(db.save).toHaveBeenCalledTimes(1);
    expect(context.drafts!.pending).toBe(1);
    db.find.mockResolvedValueOnce({ id: "folder", title: "Restored", projectId: null });
    expect((await finish(another, context)).events).toMatchObject([{ parentTitle: "Restored" }]);
    expect(context.drafts!.pending).toBe(0);
  });

  it("blocks submission until a slide draft has been measured, corrected and rechecked", async () => {
    const context = ctx({ autoApply: true });
    const one = ref(await runPageTool("propose_slides_create", {
      title: "Shapes", draft: true, slides: [{ layout: "blank", elements: [
        { elementType: "shape", shape: "rect", x: 35, y: 50, w: 150, h: 64 },
      ] }],
    }, context));
    const [slide] = context.drafts!.read(one.noteId).page.data!.slides as { id: string; elements: { id: string }[] }[];
    const id = slide.elements[0].id;
    const checks = [{ target: id, property: "equalSides", expected: "true" }];
    const rejected = await runPageTool("finish_page_draft", { ...one, action: "submit", checks }, context);
    expect(rejected).toMatchObject({ isError: true, content: expect.stringContaining("equalSides: got false") });
    expect(db.save).not.toHaveBeenCalled();
    expect(db.apply).not.toHaveBeenCalled();
    const two = ref(await runPageTool("propose_slides_edit", {
      ...one, operations: [{ op: "update_element", slideId: slide.id, elementId: id, h: 150 }],
    }, context));
    const read = await runPageTool("read_note", { noteId: two.noteId, ids: [id] }, context);
    expect(read.content).toContain('"w":150,"h":150');
    const submitted = await runPageTool("finish_page_draft", { ...two, action: "submit", checks }, context);
    expect(submitted.events).toMatchObject([{ type: "notefable.create_proposal", status: "applied" }]);
    expect(db.save.mock.calls[0][0].data.payload.proposed.data.slides[0].elements).toMatchObject([{ id, w: 150, h: 150 }]);
    expect(db.apply).toHaveBeenCalledTimes(1);
  });

  it("tracks lost inline formatting by element ID across slides and does not warn for a restored style", () => {
    const item = (color: boolean) => ({
      id: "moving", type: "text", x: 50, y: 40, w: 500, h: 120,
      doc: { type: "doc", content: [{ type: "paragraph", content: [
        { type: "text", text: "Revenue", ...(color ? { marks: [{ type: "color", attrs: { color: "#ff2211" } }] } : {}) },
      ] }] },
    });
    const deck = (moved: boolean, color: boolean): AdapterPage => ({
      ...page, kind: "slides", data: { slides: [
        { id: "s", layout: "blank", elements: moved ? [] : [item(color)] },
        { id: "d", layout: "blank", elements: moved ? [item(color)] : [] },
      ] },
    });
    const compare = (color: boolean) => PAGE_ADAPTERS.slides.reconcile!(deck(false, true), deck(true, color), [
      { changes: [{ op: "update", block: 0, dropsFormatting: true }] },
      { changes: [{ op: "move", block: 0 }] },
    ]).changes.filter(change => change.dropsFormatting);
    expect(compare(false)).toMatchObject([{ target: { type: "slide", number: 2 } }]);
    expect(compare(true)).toEqual([]);
  });

  it.each(["before", "after"])("keeps new pen strokes as a proposal if a concurrent drawing arrives %s staging", async when => {
    const { buildWhiteboardScene } = await import("@/lib/whiteboard/ai-scene");
    const board = { ...page, kind: "whiteboard", blocks: [] };
    const context = ctx({ autoApply: true, panelPageId: board.id, vision: false });
    db.find.mockResolvedValue(board);
    db.canvas.mockResolvedValue({ data: { elements: [] } });
    await runPageTool("read_note", { noteId: board.id }, context);
    const { data } = await buildWhiteboardScene({ elements: [{ type: "rectangle", x: 30, y: 30, width: 100, height: 60 }] });
    const change = () => {
      db.find.mockResolvedValue({ ...board, version: 5, title: "New title" });
      db.canvas.mockResolvedValue({ data });
    };
    if (when === "before") change();
    const staged = ref(await runPageTool("propose_whiteboard_edit", {
      noteId: board.id, version: 4, draft: true,
      operations: [{ op: "draw", elementType: "freedraw", points: [[0, 0], [10, 10]] }],
    }, context));
    if (when === "after") change();
    const result = await finish(staged, context);
    expect(result.isError, result.content).toBeFalsy();
    expect(db.save.mock.calls[0][0].data.payload).toMatchObject({
      baseVersion: 5, proposed: { title: "New title", data: { elements: [data.elements[0], { type: "freedraw" }] } },
    });
    expect(db.apply).not.toHaveBeenCalled();
  });

  it.each(["resize", "group", "link"])("rejects a non-standalone %s after recovering a drawing", async change => {
    const { buildWhiteboardScene } = await import("@/lib/whiteboard/ai-scene");
    const board = { ...page, kind: "whiteboard", blocks: [] };
    const context = ctx({ autoApply: true, panelPageId: board.id, vision: false });
    const { data } = await buildWhiteboardScene({ elements: [{ type: "rectangle", x: 30, y: 30, width: 100, height: 60 }] });
    db.find.mockResolvedValue(board);
    db.canvas.mockResolvedValue({ data });
    await runPageTool("read_note", { noteId: board.id }, context);
    db.find.mockResolvedValue({ ...board, version: 5 });
    db.canvas.mockResolvedValue({ data: { elements: [{ ...data.elements[0], width: 180 }] } });
    const style = change === "group" ? { group: ["g"] } : change === "link" ? { link: "https://example.org" } : {};
    let draft = ref(await runPageTool("propose_whiteboard_edit", {
      noteId: board.id, version: 4, draft: true,
      operations: [{ op: "draw", elementType: "freedraw", points: [[0, 0], [10, 10]], ...style }],
    }, context));
    if (change === "resize") draft = ref(await runPageTool("propose_whiteboard_edit", {
      ...draft, operations: [{ op: "update_element", elementId: data.elements[0].id, width: 125 }],
    }, context));
    expect(await finish(draft, context)).toMatchObject({ isError: true });
    expect(db.save).not.toHaveBeenCalled();
  });

  it("accepts a version-only bump, but never replays an edit onto a changed drawing", async () => {
    const { buildWhiteboardScene } = await import("@/lib/whiteboard/ai-scene");
    const { data } = await buildWhiteboardScene({ elements: [{ type: "rectangle", x: 30, y: 30, width: 100, height: 60 }] });
    const board = { ...page, kind: "whiteboard", blocks: [] };
    const context = ctx({ vision: false });
    db.find.mockResolvedValue(board);
    db.canvas.mockResolvedValue({ data });
    await runPageTool("read_note", { noteId: board.id }, context);
    db.find.mockResolvedValue({ ...board, version: 5 });
    const staged = ref(await runPageTool("propose_whiteboard_edit", {
      noteId: board.id, version: 4, draft: true,
      operations: [{ op: "update_element", elementId: data.elements[0].id, width: 120 }],
    }, context));
    db.find.mockResolvedValue({ ...board, version: 6 });
    db.canvas.mockResolvedValue({ data: { elements: [] } });
    expect(await finish(staged, context)).toMatchObject({ isError: true });
    expect(db.save).not.toHaveBeenCalled();
  });

  it("keeps verifying one newly drawn square across corrections without mistaking the draft for the saved original", async () => {
    const context = ctx({ userRequest: "正方形" });
    const initial = await runPageTool("propose_whiteboard_create", {
      draft: true, title: "Geometry", items: [{ ref: "obj", type: "rectangle", text: "正方形", width: 150, height: 64 }],
    }, context);
    const one = ref(initial);
    const id = JSON.parse(initial.content).result.created.obj;
    const correct = (patch: object) => runPageTool("propose_whiteboard_edit", {
      ...one, operations: [{ op: "update_element", elementId: id, ...patch }],
    }, context);
    expect(await correct({ height: 90 })).toMatchObject({ isError: true });
    const two = ref(await correct({ backgroundColor: "#00cc88" }));
    await finish(two, context);
    expect(db.save.mock.calls[0][0].data.payload.proposed.data.elements).toMatchObject([{
      type: "rectangle", width: 150, height: 150, roundness: null, backgroundColor: "#00cc88",
    }]);
  });

  it.each([
    ["note", {}, { fromBlock: 1 }],
    ["slides", { slideId: "s1" }, { slideId: null }],
    ["whiteboard", { elementIds: ["b", "a"] }, { elementIds: ["a", "b", "a"] }],
  ] as const)("charges equivalent %s preview areas only once", async (kind, first, again) => {
    db.find.mockResolvedValue({ ...page, kind });
    db.canvas.mockResolvedValue({ data: { slides: [{ id: "s1" }] } });
    const context = ctx({ imageBudget: createPageImageBudget(100, 1) });
    const preview = vi.spyOn(PAGE_ADAPTERS[kind] as Required<Pick<PageAdapter, "preview">>, "preview").mockResolvedValue({ mimeType: "image/png", base64: "AAAA" });
    try {
      const run = (target: object) => runPageTool("preview_page", { noteId: "note", ...target }, context);
      expect((await run(first)).images).toHaveLength(1);
      expect((await run(again)).content).toContain("already previewed");
      expect(preview).toHaveBeenCalledTimes(1);
      expect(context.imageBudget?.remainingBytes).toBe(97);
    } finally {
      preview.mockRestore();
    }
  });

  it("registers one card with the actual answer runner and prevents a second pending edit", async () => {
    const onProposalId = vi.fn();
    const runner = createToolRunner({
      userId: "own", sessionId: "chat", replacedIds: [], autoApply: false, vision: false, panelPageId: "note",
      imageInput: { provider: "openai", messages: [] }, focusSelection: undefined, cutoffSignal: new AbortController().signal,
      isClosed: () => false, onProposalId,
    });
    const target = ref(await runner("propose_note_edit", edit("first")));
    expect(onProposalId).not.toHaveBeenCalled();
    await runner("finish_page_draft", { ...target, action: "submit" });
    expect(onProposalId).toHaveBeenCalledExactlyOnceWith(db.save.mock.calls[0][0].data.id);
    expect(await runner("propose_note_edit", edit("second"))).toMatchObject({ code: "pending_proposal" });
    await runner.close();
    expect(db.save).toHaveBeenCalledTimes(1);
  });
});

describe("paired draft replacement", () => {
  it("stages a fresh edit without publishing or changing another draft", async () => {
    const runner = createToolRunner({
      userId: "own", sessionId: "chat", replacedIds: [], autoApply: true, vision: false, panelPageId: page.id,
      imageInput: { provider: "gemini", messages: [] }, focusSelection: undefined,
      cutoffSignal: new AbortController().signal, isClosed: () => false, onProposalId: vi.fn(),
    });
    const first = ref(await runner("propose_note_edit", edit("First")));
    const other = ref(await runner("propose_note_create", { title: "New", markdown: "Separate", draft: true }));
    expect(runner.pendingRefs()).toEqual([{ ...first, kind: "note", pageId: page.id }, { ...other, kind: "note" }]);
    const stale = runner.pendingRefs();
    stale[0].version++;
    expect(await runner("propose_note_edit", edit("Overwrite"), undefined, stale[0])).toMatchObject({ isError: true });
    const replacement = ref(await runner("propose_note_edit", edit("Second"), undefined, first));
    expect(replacement.noteId).not.toBe(first.noteId);
    expect(replacement.version).toBe(1);
    expect(runner.pendingRefs()).toEqual([{ ...other, kind: "note" }, { ...replacement, kind: "note", pageId: page.id }]);
    expect(await runner("read_note", first)).toMatchObject({ isError: true });
    expect((await runner("read_note", replacement)).content).toContain("Second");
    expect(db.save).not.toHaveBeenCalled();
    expect(db.apply).not.toHaveBeenCalled();
    await runner("finish_page_draft", { ...replacement, action: "discard" });
    expect(runner.pendingRefs()).toEqual([{ ...other, kind: "note" }]);
    await runner.close();
    expect(runner.pendingRefs()).toEqual([]);
  });

  it("requires the current edit revision, same owner, session, saved page and adapter, and draft true", async () => {
    const context = ctx({ autoApply: true, panelPageId: page.id });
    const first = ref(await runPageTool("propose_note_edit", edit("Keep me"), context));
    const created = ref(await runPageTool("propose_note_create", { title: "New", draft: true, markdown: "New text" }, context));
    const replace = { ...context, replacement: first };
    for (const modification of [
      { userId: "different" }, { sessionId: "other" }, { replacement: created }, { replacement: { ...first, version: 2 } },
      { drafts: new PageDrafts("own", "chat") }, { replacement: { ...first, noteId: page.id } },
    ]) {
      expect(await runPageTool("propose_note_edit", edit("Lost"), { ...replace, ...modification })).toMatchObject({ isError: true });
    }
    for (const args of [{ draft: false }, { draft: null }, { noteId: "other" }, first, { version: 3 }]) {
      expect(await runPageTool("propose_note_edit", { ...edit("Lost"), ...args }, replace)).toMatchObject({ isError: true });
    }
    for (const name of ["propose_note_create", "propose_slides_edit", "finish_page_draft"]) {
      expect(await runPageTool(name, { ...edit("Lost"), action: "discard" }, replace)).toMatchObject({ isError: true });
    }
    expect(await runPageTool("propose_note_edit", { ...edit("Lost"), replacement: first }, context)).toMatchObject({ isError: true });
    expect((await runPageTool("read_note", first, context)).content).toContain("Keep me");
    expect(context.drafts!.pending).toBe(2);
    expect(db.save).not.toHaveBeenCalled();
    expect(db.apply).not.toHaveBeenCalled();
  });

  it("keeps a slide draft correctable after a failed replacement", async () => {
    db.find.mockResolvedValue({ ...page, kind: "slides", blocks: [] });
    db.canvas.mockResolvedValue({ data: { format: 1, theme: { id: "simple", mode: "light" }, slides: [{ id: "s1", layout: "bullets", elements: [] }] } });
    const context = ctx();
    const slides = (slideId: string, notes: string) => ({
      noteId: page.id, version: page.version, draft: true, operations: [{ op: "update_slide", slideId, notes }],
    });
    const first = ref(await runPageTool("propose_slides_edit", slides("s1", "Start"), context));
    const second = ref(await runPageTool("propose_slides_edit", { ...slides("s1", "Second"), ...first }, context));
    const revised = { ...context, replacement: second };
    expect(await runPageTool("propose_slides_edit", slides("missing", "Error"), revised)).toMatchObject({ isError: true });
    const restored = ref(await finish(second, context, "undo"));
    expect((await runPageTool("read_note", restored, context)).content).toContain("Start");
    const fresh = ref(await runPageTool("propose_slides_edit", slides("s1", "Fresh"), { ...context, replacement: restored }));
    expect(context.drafts!.pendingRefs()).toEqual([{ ...fresh, pageId: page.id, kind: "slides" }]);
    expect(db.save).not.toHaveBeenCalled();
  });

  it("keeps concurrent edits protected when replacing a recovered drawing", async () => {
    db.find.mockResolvedValue({ ...page, kind: "whiteboard", blocks: [] });
    db.canvas.mockResolvedValue({ data: { elements: [] } });
    const context = ctx({ autoApply: true, panelPageId: page.id, vision: false });
    await runPageTool("read_note", { noteId: page.id }, context);
    db.find.mockResolvedValue({ ...page, kind: "whiteboard", blocks: [], version: 5, title: "New" });
    const pen = { op: "draw", elementType: "freedraw", points: [[0, 0], [10, 10]] };
    const first = ref(await runPageTool("propose_whiteboard_edit", {
      noteId: page.id, version: 4, draft: true, operations: [pen],
    }, context));
    const replace = { ...context, replacement: first };
    const next = { noteId: page.id, version: 5, draft: true, operations: [{ ...pen, points: [[10, 20], [20, 30]] }] };
    expect(await runPageTool("propose_whiteboard_edit", { ...next, title: "Overwrite" }, replace)).toMatchObject({ isError: true });
    const second = ref(await runPageTool("propose_whiteboard_edit", next, replace));
    expect(context.drafts!.pendingRefs()).toEqual([{ ...second, pageId: page.id, kind: "whiteboard" }]);
    expect(db.save).not.toHaveBeenCalled();
    expect((await finish(second, context)).events).toMatchObject([{ status: "pending", baseVersion: 5 }]);
    expect(db.apply).not.toHaveBeenCalled();
  });
});

describe("copied draft files", () => {
  const path = "note-files/own/11111111-1111-1111-1111-111111111111.png";
  const draft: CreateDraft = {
    title: "Media", icon: null, content: "[Image]", copiedFiles: [path],
    proposed: { title: "Media", icon: null, blocks: [
      { id: "image", type: "image", props: { url: `/api/pages/files?key=${path}`, name: "image.png" }, children: [] },
    ] },
  };
  const start = (context: ToolContext) => context.drafts!.stage(PAGE_ADAPTERS.note, { kind: "CREATE", draft });

  it.each(["abort", "correct", "close", "invalid", "replace"])("only releases superseded or failed replacement copies (%s)", async action => {
    const cancellation = new AbortController();
    const context = ctx({ signal: cancellation.signal });
    const first = ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
      kind: "EDIT", page, draft: { ...draft, title: undefined, changes: [] },
    }));
    const other = path.replace("11111111-", "22222222-");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const mock = vi.spyOn(PAGE_ADAPTERS.note.edit!, "propose").mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return {
        changes: [], copiedFiles: [other], proposed: { title: "New", blocks: [{
          id: "new", type: action === "invalid" ? "invalid" : "image", props: { url: `/api/pages/files?key=${other}`, name: "new.png" }, children: [],
        }] },
      };
    });
    try {
      const pending = runPageTool("propose_note_edit", edit("Replace"), { ...context, replacement: first });
      await entered.promise;
      expect(db.discard).not.toHaveBeenCalled();
      expect(context.drafts!.pendingRefs()).toEqual([{ ...first, kind: "note", pageId: page.id }]);
      if (action === "abort") cancellation.abort();
      if (action === "close") await context.drafts!.close();
      if (action === "correct") await runPageTool("propose_note_edit", edit("Correct", first), context);
      resume.resolve();
      const result = await pending;
      if (action === "replace") {
        expect(ref(result).noteId).not.toBe(first.noteId);
        expect(db.discard).toHaveBeenCalledExactlyOnceWith([path]);
      } else {
        expect(result.isError).toBe(true);
        expect(db.discard).toHaveBeenCalledWith([other]);
        if (action !== "close") {
          expect(db.discard).not.toHaveBeenCalledWith([path]);
          expect(context.drafts!.pendingRefs()).toMatchObject([{ noteId: first.noteId, version: action === "correct" ? 2 : 1 }]);
        }
      }
      expect(db.save).not.toHaveBeenCalled();
      expect(db.apply).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      mock.mockRestore();
      await context.drafts!.close();
    }
    expect(db.discard.mock.calls.flatMap(([paths]) => paths).sort()).toEqual([path, other]);
  });

  it("reclaims unsubmitted copies on close, cancellation or discard, and rejects late writes", async () => {
    const context = ctx();
    const first = ref(await start(context));
    await finish(first, context, "discard");
    expect(db.discard).toHaveBeenCalledWith([path]);
    await start(context);
    await context.drafts!.close();
    await context.drafts!.close();
    expect(db.discard).toHaveBeenCalledTimes(2);
    await expect(start(context)).rejects.toThrow();
    expect(db.discard).toHaveBeenCalledTimes(3);
    await expect(ctx().drafts!.stage(PAGE_ADAPTERS.note, { kind: "CREATE", draft }, AbortSignal.abort())).rejects.toThrow();
    expect(db.discard).toHaveBeenCalledTimes(4);
  });

  it("registers auto-applied cards before slow cleanup and drains that cleanup on close", async () => {
    const registered = vi.fn();
    let closed = false;
    const runner = createToolRunner({
      userId: "own", sessionId: "chat", replacedIds: [], autoApply: true, vision: false, panelPageId: "note",
      imageInput: { provider: "openai", messages: [] }, focusSelection: undefined, cutoffSignal: AbortSignal.timeout(20_000),
      isClosed: () => closed, onProposalId: registered,
    });
    const mock = vi.spyOn(PAGE_ADAPTERS.note.create!, "propose").mockResolvedValueOnce(draft);
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      const one = ref(await runner("propose_note_create", { title: draft.title, draft: true }));
      const two = ref(await runner("propose_note_edit", edit("no picture", one)));
      db.discard.mockImplementationOnce(() => { started.resolve(); return resume.promise; });
      const submit = runner("finish_page_draft", { ...two, action: "submit" });
      await started.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      closed = true;
      expect(registered).toHaveBeenCalledExactlyOnceWith(db.save.mock.calls[0][0].data.id);
      expect((await submit).events).toMatchObject([{ status: "applied", undoable: true }]);
      let drained = false;
      const closing = runner.close().then(() => { drained = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drained).toBe(false);
      resume.resolve();
      await closing;
      expect(drained).toBe(true);
      expect(db.discard).toHaveBeenCalledExactlyOnceWith([path]);
    } finally {
      resume.resolve();
      await runner.close();
      mock.mockRestore();
    }
  });

  it("releases superseded copies on success, keeping the final files and draft through transient failures", async () => {
    const context = ctx();
    const first = ref(await start(context));
    const fixed = ref(await runPageTool("propose_note_edit", edit("no picture", first), context));
    await finish(fixed, context);
    expect(db.discard).toHaveBeenCalledExactlyOnceWith([path]);
    const kept = ref(await start(context));
    await finish(kept, context);
    await context.drafts!.close();
    expect(db.discard).toHaveBeenCalledTimes(1);
    const failing = ctx();
    const last = ref(await start(failing));
    db.save.mockRejectedValueOnce(new Error("Offline"));
    await expect(finish(last, failing)).rejects.toThrow("Offline");
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual([path]);
    expect(failing.drafts!.pending).toBe(1);
    expect((await finish(last, failing)).events).toMatchObject([{ type: "notefable.create_proposal" }]);
    expect(failing.drafts!.pending).toBe(0);
    await failing.drafts!.close();
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual([path]);
  });

  it("keeps superseded files available for undo after a rejected save", async () => {
    const context = ctx();
    const first = ref(await start(context));
    const fixed = ref(await runPageTool("propose_note_edit", edit("removed", first), context));
    db.save.mockRejectedValueOnce(new Error("Offline"));
    await expect(finish(fixed, context)).rejects.toThrow("Offline");
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual([]);
    const restored = ref(await finish(fixed, context, "undo"));
    expect(context.drafts!.read(restored.noteId).page.blocks).toMatchObject([{ type: "image" }]);
    await context.drafts!.close();
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual([path]);
  });

  it.each([true, false])("keeps warnings only for media still present after draft corrections (kept: %s)", async kept => {
    const context = ctx();
    const first = ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
      kind: "CREATE", draft: { ...draft, fileWarnings: [{ path, message: "Incomplete snapshot" }] },
    }));
    const two = ref(await runPageTool("propose_note_edit", kept
      ? { ...first, edits: [{ op: "insert_after", block: 1, markdown: "Caption" }] } : edit("No image", first), context));
    const result = await finish(two, context);
    expect(result.content.includes("Incomplete snapshot")).toBe(kept);
    expect(result.content).not.toContain(path);
    const saved = db.save.mock.calls[0][0].data.payload;
    expect(saved).not.toHaveProperty("fileWarnings");
  });

  it("allows retrying an edit without losing the original version or the held copy", async () => {
    const context = ctx();
    const ref1 = ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
      kind: "EDIT", page, draft: { ...draft, title: undefined, changes: [{ op: "replace", block: 1 }] },
    }));
    db.save.mockRejectedValueOnce(new Error("Offline"));
    await expect(finish(ref1, context)).rejects.toThrow("Offline");
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual([]);
    expect((await finish(ref1, context)).events).toMatchObject([{ type: "notefable.proposal", baseVersion: page.version }]);
    expect(await finish(ref1, context)).toMatchObject({ isError: true });
    expect(db.save).toHaveBeenCalledTimes(2);
  });

  it.each(["saved", "rolled back", "recovered", "unknown"])("keeps files reserved through a concurrent close (%s)", async outcome => {
    const context = ctx({ autoApply: true });
    const target = ref(await start(context));
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    db.save.mockImplementationOnce(async ({ data }) => {
      entered.resolve();
      await resume.promise;
      const row = { ...data, status: "PENDING" };
      if (outcome === "saved") return row;
      if (outcome === "rolled back") throw Object.assign(new Error("Offline"), { code: "P2034" });
      if (outcome === "recovered") db.findProposal.mockResolvedValueOnce(row);
      else db.findProposal.mockRejectedValueOnce(new Error("Read failed"));
      throw new Error("Offline");
    });
    const pending = finish(target, context);
    await entered.promise;
    expect(await finish(target, context)).toMatchObject({ isError: true });
    expect(await finish(target, context, "discard")).toMatchObject({ isError: true });
    await context.drafts!.close();
    expect(db.discard).not.toHaveBeenCalled();
    resume.resolve();
    if (outcome === "saved" || outcome === "recovered") expect((await pending).events).toMatchObject([{ status: "pending" }]);
    else await expect(pending).rejects.toThrow("Offline");
    expect(db.discard.mock.calls.flatMap(([paths]) => paths)).toEqual(outcome === "rolled back" ? [path] : []);
    expect(db.apply).not.toHaveBeenCalled();
    expect(db.save).toHaveBeenCalledTimes(1);
  });

  const withThumbnail = async (context: ToolContext) => ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
    kind: "CREATE", draft: { ...draft, images: [{ change: 0, side: "after", mimeType: "image/png", base64: "AAAA" }] },
  }));

  it("discards only the rolled-back thumbnail and creates a fresh one on retry", async () => {
    const context = ctx();
    const target = await withThumbnail(context);
    db.save.mockRejectedValueOnce(Object.assign(new Error("Deadlock"), { code: "40P01" }));
    await expect(finish(target, context)).rejects.toThrow("Deadlock");
    const thumbnail = db.store.mock.calls[0][1].path;
    expect(db.discard).toHaveBeenCalledExactlyOnceWith([thumbnail]);
    expect((await finish(target, context)).events).toMatchObject([{ status: "pending" }]);
    expect(db.store).toHaveBeenCalledTimes(2);
    const replacement = db.store.mock.calls[1][1].path;
    expect(replacement).not.toBe(thumbnail);
    expect(db.save.mock.calls[1][0].data.payload.images[0].path).toBe(replacement);
    await context.drafts!.close();
    expect(db.discard).toHaveBeenCalledExactlyOnceWith([thumbnail]);
  });

  it.each(["already committed", "late commit", "not saved"])("retries one uncertain submission with the original ID and thumbnails (%s)", async state => {
    const context = ctx({ autoApply: true });
    const target = await withThumbnail(context);
    db.save.mockRejectedValueOnce(new Error("Lost acknowledgement"));
    db.findProposal.mockRejectedValueOnce(new Error("Read failed"));
    await expect(finish(target, context)).rejects.toThrow("Lost acknowledgement");
    expect(db.apply).not.toHaveBeenCalled();
    expect(db.discard).not.toHaveBeenCalled();
    const { data } = db.save.mock.calls[0][0];
    const saved = { ...data, status: "PENDING", appliedPageId: null };
    if (state === "already committed") db.findProposal.mockResolvedValueOnce(saved);
    if (state === "late commit") {
      db.findProposal.mockResolvedValueOnce(null).mockResolvedValueOnce(saved);
      db.save.mockRejectedValueOnce(Object.assign(new Error("Duplicate"), { code: "P2002" }));
    }
    expect((await finish(target, context)).events).toMatchObject([{ id: data.id, status: "applied" }]);
    expect(db.apply).toHaveBeenCalledExactlyOnceWith("own", data.id, { auto: true });
    expect(db.save).toHaveBeenCalledTimes(state === "already committed" ? 1 : 2);
    expect(db.save.mock.calls.at(-1)![0].data).toEqual(data);
    expect(db.store).toHaveBeenCalledTimes(1);
    expect(context.drafts!.pending).toBe(0);
    await context.drafts!.close();
    expect(db.discard).not.toHaveBeenCalled();
  });

  it.each(["close", "discard", "undo", "correct"])("protects only the copies an unconfirmed proposal could reference on %s", async action => {
    const context = ctx();
    const unused = path.replace("11111111-", "22222222-");
    const first = ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
      kind: "CREATE", draft: { ...draft, copiedFiles: [unused], proposed: { title: "Media", blocks: markdownToBlocks("Old") } },
    }));
    const target = ref(await context.drafts!.stage(PAGE_ADAPTERS.note, {
      kind: "EDIT", page: context.drafts!.read(first.noteId).page, draft: { ...draft, title: undefined, changes: [] },
    }));
    db.save.mockRejectedValueOnce(new Error("Offline"));
    await expect(finish(target, context)).rejects.toThrow("Offline");
    if (action === "discard" || action === "undo") await finish(target, context, action);
    if (action === "correct") {
      const fixed = ref(await runPageTool("propose_note_edit", edit("no picture", target), context));
      const result = await finish(fixed, context);
      expect(result.events).toMatchObject([{ status: "pending", id: db.save.mock.calls[1][0].data.id }]);
      expect(db.save.mock.calls[1][0].data.id).not.toBe(db.save.mock.calls[0][0].data.id);
    }
    await context.drafts!.close();
    expect(db.discard).toHaveBeenCalledExactlyOnceWith([unused]);
  });
});
