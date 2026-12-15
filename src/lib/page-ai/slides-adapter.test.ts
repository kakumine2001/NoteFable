import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {}, databaseSchema: "notefable" }));
import { validateCanvasData } from "@/lib/canvas-document";
import { AdapterError, type AdapterPage } from "@/lib/page-ai/adapter";
import { slidesAdapter } from "@/lib/page-ai/slides-adapter";

const ctx = { userId: "u1", sessionId: "s1", excludeMessageIds: [] };
const updatedAt = new Date("2026-11-26T00:00:00Z");

const NULL_OP = {
  slideId: null,
  elementId: null,
  slideIds: null,
  afterSlideId: null,
  atStart: null,
  ref: null,
  title: null,
  body: null,
  notes: null,
  layout: null,
  hidden: null,
  transition: null,
  section: null,
  secondTitle: null,
  secondBody: null,
  secondNotes: null,
  secondLayout: null,
  themeId: null,
  themeMode: null,
  slideLayouts: null,
  imagePrompt: null,
};

// OpenAI / DeepSeek strict: true requires every object schema to set additionalProperties: false and list every property in required.
function assertStrictSchema(schema: Record<string, unknown>, path = "$") {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  expect(types.filter((t) => t !== "null"), path).toHaveLength(1);
  if (types.length > 1) expect(types, path).toEqual([expect.any(String), "null"]);
  if (schema.items) expect(types[0], path).toBe("array");
  if (schema.enum) expect(types[0], path).toBe("string");
  if (types.includes("object")) {
    expect(schema.type, path).toBe("object");
    expect(schema.additionalProperties, `${path}.additionalProperties`).toBe(false);
    const props = Object.keys((schema.properties ?? {}) as Record<string, unknown>).sort();
    const req = [...((schema.required ?? []) as string[])].sort();
    expect(req, `${path}.required`).toEqual(props);
    for (const [k, v] of Object.entries((schema.properties ?? {}) as Record<string, Record<string, unknown>>)) {
      expect(["src", "generated", "pendingImagePrompt", "pageId", "frameName", "sourceVersion", "dataURL"], path).not.toContain(k);
      assertStrictSchema(v, `${path}.${k}`);
    }
  }
  if (schema.items && typeof schema.items === "object") {
    assertStrictSchema(schema.items as Record<string, unknown>, `${path}[]`);
  }
}

describe("slidesAdapter", () => {
  it("uses fixed tool names and portable strict schemas for both automatic and precise edits", () => {
    expect(slidesAdapter.kind).toBe("slides");
    expect(slidesAdapter.needsData).toBe(true);
    expect(slidesAdapter.create?.tool.name).toBe("propose_slides_create");
    expect(slidesAdapter.edit?.tool.name).toBe("propose_slides_edit");
    expect(slidesAdapter.create?.direct).toBeFalsy();

    assertStrictSchema(slidesAdapter.create!.tool.parameters);
    assertStrictSchema(slidesAdapter.edit!.tool.parameters);
    const edit = slidesAdapter.edit!.tool.parameters as { properties: { operations: { items: { properties: Record<string, { enum?: string[] }> } } } };
    const fields = edit.properties.operations.items.properties;
    expect(fields.op.enum).toEqual(expect.arrayContaining(["add_element", "arrange_elements", "update_element", "update_slides", "restyle_deck"]));
    expect(fields.action.enum).toEqual(expect.arrayContaining(["group", "ungroup", "duplicate", "move", "front", "distribute_x"]));
    expect(fields.x).toEqual({ type: ["number", "null"] });
    expect(fields.elementType.enum).toContain("whiteboard");
    expect(fields.boardId).toMatchObject({ type: ["string", "null"] });
    expect(fields.frameId).toMatchObject({ type: ["string", "null"] });
    expect(Object.keys(fields).length).toBeLessThan(50);
    for (const tool of [slidesAdapter.create!.tool, slidesAdapter.edit!.tool]) {
      expect(tool.description).toContain("1920×1080");
      expect(tool.description).not.toContain("Never output pixel coordinates");
    }
  });

  it("names both inline and display math in the create tool description", () => {
    expect(slidesAdapter.create!.tool.description).toContain("LaTeX math $...$ / $$...$$");
  });

  it("proposes creating a slide deck with theme, slides, icon, and parentId, and rejects bad inputs", async () => {
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Q4 Review",
      icon: "📊",
      parentId: "p_parent",
      theme: { themeId: "editorial", mode: "dark" },
      slides: [
        { title: "Q4 Review", body: "Highlights & Metrics", notes: "Open strongly.", layout: "title", section: null },
        { title: "Metrics", body: "- ARR +40%\n- Churn -12%", notes: null, layout: "bullets", section: "Results" },
      ],
    });

    expect(created.title).toBe("Q4 Review");
    expect(created.icon).toBe("📊");
    expect(created.parentId).toBe("p_parent");
    expect(created.content).toContain("Theme: editorial (dark)");
    expect(created.changes?.length).toBe(2);
    expect(created.focusIds?.length).toBe(2);
    expect(() => validateCanvasData("slides", created.proposed.data)).not.toThrow();

    await expect(
      slidesAdapter.create!.propose(ctx, {
        title: "   ",
        icon: null,
        parentId: null,
        theme: { themeId: null, mode: null },
        slides: [],
      }),
    ).rejects.toThrow(AdapterError);

    await expect(
      slidesAdapter.create!.propose(ctx, {
        title: "Deck",
        icon: "not-an-emoji",
        parentId: null,
        theme: { themeId: null, mode: null },
        slides: [],
      }),
    ).rejects.toThrow(AdapterError);
  });

  it("proposes edits, restyle_deck, renaming, focusIds, and flags no-ops as unchanged", async () => {
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Pitch",
      icon: null,
      parentId: null,
      theme: { themeId: "simple", mode: "light" },
      slides: [
        { title: "Pitch", body: "Seed Round", notes: null, layout: "title", section: null },
        { title: "Problem", body: "- Slow workflows", notes: "Keep crisp.", layout: "bullets", section: null },
      ],
    });
    const slides = (created.proposed.data as { slides: { id: string }[] }).slides;
    const page: AdapterPage = {
      id: "deck1",
      kind: "slides",
      title: "Pitch",
      icon: null,
      version: 1,
      updatedAt,
      blocks: [],
      data: created.proposed.data,
    };

    const noop = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "deck1",
      version: 1,
      title: null,
      operations: [],
    });
    expect(noop.unchanged).toBe(true);

    const edited = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "deck1",
      version: 1,
      title: "Pitch v2",
      operations: [
        { ...NULL_OP, op: "update_slide", slideId: slides[1].id, body: "- Slow manual workflows\n- Fragmented tools" },
        { ...NULL_OP, op: "restyle_deck", themeId: "geometric", themeMode: "dark" },
      ],
    });
    expect(edited.unchanged).toBe(false);
    expect(edited.title).toEqual({ before: "Pitch", after: "Pitch v2" });
    expect(edited.changes).toHaveLength(2);
    expect(edited.focusIds).toContain(slides[1].id);
    expect(() => validateCanvasData("slides", edited.proposed.data)).not.toThrow();

    await expect(
      slidesAdapter.edit!.propose(ctx, page, {
        noteId: "deck1",
        version: 1,
        title: null,
        operations: [{ ...NULL_OP, op: "update_slide", slideId: "nonexistent", title: "X" }],
      }),
    ).rejects.toThrow(AdapterError);

    // ログのために、何番目の操作で断ったかと種類を持つ（モデルへの文には出さない）。
    const rejected = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "deck1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "update_slide", slideId: slides[1].id, title: "Fine" }, { ...NULL_OP, op: "update_slide", slideId: "nonexistent", title: "X" }],
    }).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(AdapterError);
    expect((rejected as AdapterError).meta).toEqual({ code: "slides_edit", opIndex: 1, counts: { slides: 2 } });
    // モデルへの文は、直す操作の位置と対象のスライドから始まる。
    expect((rejected as AdapterError).message).toMatch(/^operations\[1\] \(update_slide nonexistent\): Slide "nonexistent" was not found/);
  });

  it("rejects another user's note file in a proposal instead of saving an un-applicable card", async () => {
    const other = "/api/pages/files?key=note-files%2Fu2%2F123e4567-e89b-12d3-a456-426614174000.png&name=x.png";
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [{ title: "A", body: `![x](${other})`, notes: null, layout: null, section: null, imagePrompt: null }],
    }).catch((error: unknown) => error);
    expect(created).toBeInstanceOf(AdapterError);
    expect((created as AdapterError).meta).toMatchObject({ code: "validation" });

    const own = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [{ title: "A", body: "Hello", notes: null, layout: null, section: null, imagePrompt: null }],
    });
    const slideId = (own.proposed.data as { slides: { id: string }[] }).slides[0].id;
    const page: AdapterPage = { id: "deck1", kind: "slides", title: "Deck", icon: null, version: 1, updatedAt, blocks: [], data: own.proposed.data };
    const edited = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "deck1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "update_slide", slideId, body: `Hello\n\n![x](${other})` }],
    }).catch((error: unknown) => error);
    expect(edited).toBeInstanceOf(AdapterError);
    expect((edited as AdapterError).meta).toMatchObject({ code: "validation" });
  });

  it("returns a structural summary: new slide IDs with refs, final count and continuation warnings", async () => {
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Pitch", icon: null, parentId: null, theme: { themeId: "simple", mode: "light" },
      slides: [
        { title: "Pitch", body: "Seed Round", notes: null, layout: "title", section: null },
        { title: "Problem", body: "- Slow workflows", notes: null, layout: "bullets", section: null },
      ],
    });
    expect(created.summary).toEqual({ slides: 2 });
    const slides = (created.proposed.data as { slides: { id: string }[] }).slides;
    const page: AdapterPage = { id: "deck1", kind: "slides", title: "Pitch", icon: null, version: 1, updatedAt, blocks: [], data: created.proposed.data };
    const longBody = Array.from({ length: 16 }, (_, i) => `- Point ${i + 1} with enough words to take a full line`).join("\n");
    const edited = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "deck1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "update_slide", slideId: slides[1].id, body: longBody },
        { ...NULL_OP, op: "add_slide", afterSlideId: slides[0].id, title: "Agenda", body: "- One", ref: "agenda" },
        { ...NULL_OP, op: "delete_slides", slideIds: [slides[0].id] },
      ],
    });
    const summary = edited.summary as { slides: number; created: { id: string; slide: number; title: string; ref?: string }[]; deleted: number; warnings: string[] };
    expect(summary.deleted).toBe(1);
    expect(summary.created[0]).toMatchObject({ slide: 1, title: "Agenda", ref: "agenda" });
    expect(summary.created.length).toBeGreaterThan(1);
    expect(summary.slides).toBe(1 + 1 + summary.created.length - 1);
    expect(summary.warnings).toEqual([expect.stringContaining(`The body of slide ${slides[1].id} did not fit`)]);
  });
});
