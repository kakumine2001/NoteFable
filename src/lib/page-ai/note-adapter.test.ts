import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  attachmentFindFirst: vi.fn(),
  pageFindMany: vi.fn(),
  readImage: vi.fn(),
  storeFile: vi.fn(),
  discardStoredFiles: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {
    attachment: { findFirst: mocks.attachmentFindFirst },
    notePage: { findMany: mocks.pageFindMany },
  },
}));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.readImage }));
vi.mock("@/lib/stored-files", () => ({
  storeFile: async (_owner: unknown, file: { path: string; buffer: Buffer; mimeType: string }) => {
    await mocks.storeFile(file.path, file.buffer, file.mimeType);
    return file.path;
  },
  discardStoredFiles: mocks.discardStoredFiles,
}));

import { buildAnthropicRequest } from "@/lib/anthropic-messages";
import { noteFileUrl } from "@/lib/note-file-keys";
import { validateNoteContent } from "@/lib/note-document";
import { markdownToBlocks, type NoteBlock } from "@/lib/note-markdown";
import { toResponsesTools } from "@/lib/responses-tool-loop";
import { AdapterError, type AdapterPage } from "@/lib/page-ai/adapter";
import { noteAdapter } from "@/lib/page-ai/note-adapter";
import { NOTE_EDIT_ITEM_SCHEMA } from "@/lib/page-ai/note-schema";

const ctx = { userId: "u1", sessionId: "s1", excludeMessageIds: [] };
const updatedAt = new Date("2026-12-15T00:00:00Z");
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

// OpenAI / DeepSeek strict: true, Anthropic Messages, and Gemini Interactions compatibility check.
function assertStrictSchema(schema: Record<string, unknown>, path = "$") {
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : [];
  const nonNullTypes = types.filter((t) => t !== "null");
  expect(nonNullTypes.length, `${path}.type must have exactly one non-null type`).toBe(1);
  if (Array.isArray(schema.type)) {
    expect(types.length, `${path}.type array must be [<type>, "null"]`).toBe(2);
    expect(types, `${path}.type array must include "null"`).toContain("null");
    expect(nonNullTypes[0], `${path} must not be a nullable object`).not.toBe("object");
  }
  if ("items" in schema) {
    expect(nonNullTypes[0], `${path}.items requires array type`).toBe("array");
  }
  if (Array.isArray(schema.enum)) {
    expect(nonNullTypes[0], `${path}.enum is only portable on string schemas`).toBe("string");
  }
  if (nonNullTypes[0] === "object") {
    expect(schema.additionalProperties, `${path}.additionalProperties`).toBe(false);
    const props = Object.keys((schema.properties ?? {}) as Record<string, unknown>).sort();
    const req = [...((schema.required ?? []) as string[])].sort();
    expect(req, `${path}.required`).toEqual(props);
    for (const [k, v] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      assertStrictSchema(v, `${path}.${k}`);
    }
  }
  if (schema.items && typeof schema.items === "object") {
    assertStrictSchema(schema.items as Record<string, unknown>, `${path}[]`);
  }
}

function strictEdit(overrides: Record<string, unknown>) {
  const blank = Object.fromEntries(NOTE_EDIT_ITEM_SCHEMA.required.map((key) => [key, null]));
  return { ...blank, ...overrides };
}

function makePage(blocks: NoteBlock[], title = "Study Note"): AdapterPage {
  return { id: "note1", kind: "note", title, icon: null, version: 3, updatedAt, blocks };
}

describe("noteAdapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.attachmentFindFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id.startsWith("att") ? { filename: `${where.id}.png`, size: 512, imageStoragePath: `images/${where.id}.png` } : null,
    );
    mocks.pageFindMany.mockResolvedValue([]);
    mocks.readImage.mockResolvedValue(png);
    mocks.storeFile.mockResolvedValue(undefined);
    mocks.discardStoredFiles.mockResolvedValue(undefined);
  });

  it("keeps fixed tool names and compact strict-portable schemas across OpenAI, DeepSeek, Anthropic, and Gemini", () => {
    expect(noteAdapter.kind).toBe("note");
    expect(noteAdapter.edit?.tool.name).toBe("propose_note_edit");
    expect(noteAdapter.create?.tool.name).toBe("propose_note_create");
    expect(noteAdapter.create?.direct).toBeFalsy();

    assertStrictSchema(noteAdapter.edit!.tool.parameters);
    assertStrictSchema(noteAdapter.create!.tool.parameters);

    const tools = [noteAdapter.edit!.tool, noteAdapter.create!.tool];
    const responsesTools = toResponsesTools(tools);
    expect(responsesTools.every((tool) => tool.strict === true)).toBe(true);
    const anthropic = buildAnthropicRequest({
      model: "claude-haiku-5-5",
      instructions: "hi",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      effort: "medium",
      webSearchMode: "off",
      customTools: tools,
    });
    expect(anthropic.tools).toHaveLength(2);
  });

  it("handles strict-mode null-filled payloads end-to-end and round-trips through validate and snapshot/undo", async () => {
    const page = makePage(markdownToBlocks("# Plan\nReview draft\n| K | V |\n| --- | --- |\n| a | 1 |") as NoteBlock[]);
    const draft = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [
        strictEdit({ op: "update_block", block: 1, textColor: "blue", textAlignment: "center" }),
        strictEdit({ op: "edit_inline", block: 2, match: "draft", addStyles: ["underline", "bold"], backgroundColor: "yellow", link: "https://example.com" }),
        strictEdit({ op: "edit_table", block: 3, action: "set_cell", row: 2, col: 2, backgroundColor: "green", textAlignment: "right" }),
        strictEdit({ op: "columns", block: 3, action: "create", items: ["Left col", "Right col"], widths: [1, 2] }),
      ],
    });

    expect(draft.unchanged).toBe(false);
    expect(draft.changes).toHaveLength(4);
    expect(draft.summary).toEqual({ blockCount: 5 });

    // Storage validate + snapshot/undo round-trip must succeed cleanly.
    const validated = noteAdapter.validate(ctx.userId, draft.proposed);
    expect(() => validateNoteContent({ title: validated.title, blocks: validated.blocks })).not.toThrow();
    const restored = noteAdapter.fromSnapshot({ title: page.title, icon: page.icon, blocks: page.blocks, data: null });
    expect(() => noteAdapter.validate(ctx.userId, restored)).not.toThrow();
  });

  it("resolves attachments in columns:create items and discards copied files on failure or non-use", async () => {
    const page = makePage(markdownToBlocks("Intro") as NoteBlock[]);

    // Attachments inside columns:create items are copied and kept.
    const ok = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [
        strictEdit({ op: "columns", block: 1, action: "create", items: ["Caption", "![Chart](attachment:att1)"] }),
      ],
    });
    expect(ok.copiedFiles).toHaveLength(1);
    expect(mocks.storeFile).toHaveBeenCalledTimes(1);
    expect(mocks.discardStoredFiles).not.toHaveBeenCalled();

    // edit_inline / edit_table must NOT copy attachments (images aren't inline content).
    mocks.storeFile.mockClear();
    mocks.attachmentFindFirst.mockClear();
    await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "edit_inline", block: 1, match: "Intro", markdown: "![x](attachment:att1)" })],
    });
    expect(mocks.attachmentFindFirst).not.toHaveBeenCalled();
    expect(mocks.storeFile).not.toHaveBeenCalled();

    // Failed edit after copying an attachment discards the copied file and reports opIndex + block count.
    mocks.storeFile.mockClear();
    mocks.discardStoredFiles.mockClear();
    await expect(noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [
        strictEdit({ op: "insert_after", block: 1, markdown: "![Chart](attachment:att1)" }),
        strictEdit({ op: "update_block", block: 99, textColor: "red" }),
      ],
    })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(AdapterError);
      const ae = err as AdapterError;
      expect(ae.meta).toEqual({ code: "note_edit", opIndex: 1, counts: { blocks: 1 } });
      return true;
    });
    expect(mocks.discardStoredFiles).toHaveBeenCalledWith([expect.stringMatching(/^note-files\/u1\//)]);
  });

  it("enforces file ownership and whiteboard embed ownership on edits and creation", async () => {
    const foreignUrl = noteFileUrl("note-files/otheruser/00000000-0000-0000-0000-000000000000.png", "stolen.png");
    const page = makePage([
      { id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] },
      { id: "w1", type: "whiteboard", props: { pageId: "existing-wb", frameId: "" }, children: [] },
    ]);

    // Reject foreign file URL inside columns:create.
    await expect(noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "columns", block: 1, action: "create", items: ["Text", `![x](${foreignUrl})`] })],
    })).rejects.toThrow(/not yours/);

    // Reject updating whiteboard block to an unowned / missing whiteboard.
    mocks.pageFindMany.mockResolvedValueOnce([]);
    await expect(noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "update_block", block: 2, props: [{ key: "pageId", value: "foreign-wb" }] })],
    })).rejects.toThrow(/whiteboard/i);

    // Allow updating whiteboard block to an owned live whiteboard.
    mocks.pageFindMany.mockResolvedValueOnce([{ id: "owned-wb" }]);
    const allowed = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "update_block", block: 2, props: [{ key: "pageId", value: "owned-wb" }, { key: "frameId", value: "f1" }] })],
    });
    expect((allowed.proposed.blocks as NoteBlock[])[1].props).toEqual({ pageId: "owned-wb", frameId: "f1" });

    // Editing another block while keeping an already-embedded whiteboard stays allowed even if that whiteboard was trashed.
    mocks.pageFindMany.mockResolvedValueOnce([]);
    const keptExisting = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "update_block", block: 1, textColor: "green" })],
    });
    expect(keptExisting.unchanged).toBe(false);
  });

  it("detects unchanged proposals when non-destructive edits cancel out or change nothing", async () => {
    const blocks = markdownToBlocks("Hello") as NoteBlock[];
    blocks[0].props = { textColor: "red" };
    const page = makePage(blocks);

    const sameColor = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [strictEdit({ op: "update_block", block: 1, textColor: "red" })],
    });
    expect(sameColor.unchanged).toBe(true);

    const cancelOut = await noteAdapter.edit!.propose(ctx, page, {
      noteId: "note1",
      version: 3,
      title: null,
      edits: [
        strictEdit({ op: "update_block", block: 1, textColor: "blue" }),
        strictEdit({ op: "update_block", block: 1, textColor: "red" }),
      ],
    });
    expect(cancelOut.unchanged).toBe(true);
  });

  it("disambiguates the final block being styled on a new note without displaying intermediate text", async () => {
    const create = (block: number) => noteAdapter.create!.propose(ctx, {
      title: "Review", markdown: "Good\nBad", edits: [{ op: "update_block", block, textColor: "green" }],
    });
    const first = await create(1), second = await create(2);
    expect(first.content).toContain("Green · block 1");
    expect(second.content).toContain("Green · block 2");
    expect(first.changes).toBeUndefined();
    expect(second.changes).toBeUndefined();
  });

  it("supports rich propose_note_create with optional edits, columns, styled tables, and shared attachment cap", async () => {
    const rich = await noteAdapter.create!.propose(ctx, {
      title: "Comparison",
      markdown: "Key takeaway\n| Option | Score |\n| --- | --- |\n| A | 9 |",
      icon: "📊",
      parentId: null,
      edits: [
        strictEdit({ op: "update_block", block: 1, backgroundColor: "yellow", textAlignment: "center" }),
        strictEdit({ op: "edit_inline", block: 1, match: "Key", addStyles: ["underline", "bold"] }),
        strictEdit({ op: "edit_table", block: 2, action: "set_cell", row: 2, col: 2, backgroundColor: "green" }),
        strictEdit({ op: "columns", block: 2, action: "create", items: ["Pros\n![Pic](attachment:att1)", "Cons"] }),
      ],
    });
    expect(rich.title).toBe("Comparison");
    expect(rich.copiedFiles).toHaveLength(1);
    expect(rich.changes).toBeUndefined();
    expect(rich.content).toContain("Underline");
    expect(rich.content).toContain("Green");
    expect(rich.content).toContain("2 columns");
    expect(() => validateNoteContent({ title: rich.title, icon: rich.icon, blocks: rich.proposed.blocks })).not.toThrow();

    // Shared 5-image cap holds across markdown + edits combined.
    await expect(noteAdapter.create!.propose(ctx, {
      title: "Too many",
      markdown: "![](attachment:att1)\n![](attachment:att2)\n![](attachment:att3)",
      icon: null,
      parentId: null,
      edits: [
        strictEdit({ op: "columns", block: 3, action: "create", items: ["![](attachment:att4)\n![](attachment:att5)", "![](attachment:att6)"] }),
      ],
    })).rejects.toThrow(/At most 5/);

    // Creating a columns-only note from markdown: null + edits works cleanly.
    const colsOnly = await noteAdapter.create!.propose(ctx, {
      title: "Two Columns",
      markdown: null,
      icon: null,
      parentId: null,
      edits: [strictEdit({ op: "columns", block: 0, action: "create", items: ["Left", "Right"], widths: [1, 1] })],
    });
    expect((colsOnly.proposed.blocks as NoteBlock[])[0].type).toBe("columnList");
    expect(() => validateNoteContent({ title: colsOnly.title, icon: colsOnly.icon, blocks: colsOnly.proposed.blocks })).not.toThrow();

    // Unused copied attachment (replaced away inside the same proposal) is discarded cleanly.
    mocks.discardStoredFiles.mockClear();
    const replacedAway = await noteAdapter.create!.propose(ctx, {
      title: "Drop unused",
      markdown: "![Temp](attachment:att1)",
      icon: null,
      parentId: null,
      edits: [strictEdit({ op: "replace", block: 1, markdown: "Text only" })],
    });
    expect(replacedAway.copiedFiles).toEqual([]);
    expect(replacedAway.content).toBe("Text only");
    expect(JSON.stringify(replacedAway)).not.toMatch(/Temp|note-files|dropsMedia/);
    expect(mocks.discardStoredFiles).toHaveBeenCalledWith([expect.stringMatching(/^note-files\/u1\//)]);

    // Non-array edits rejected cleanly.
    await expect(noteAdapter.create!.propose(ctx, {
      title: "Bad",
      markdown: null,
      icon: null,
      parentId: null,
      edits: "bad",
    })).rejects.toThrow(/edits must be an array/);
  });
});
