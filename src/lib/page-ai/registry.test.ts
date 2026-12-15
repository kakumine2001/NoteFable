import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {}, databaseSchema: "notefable" }));
import { PAGE_KIND_FEATURES, PAGE_KINDS } from "@/lib/page-kinds";
import { NOTE_BLOCK_TYPES } from "@/lib/note-document";
import { COLUMN, COLUMN_LIST } from "@/lib/note-columns";
import { NOTE_TEXT_BLOCKS } from "@/lib/note-block-actions";
import { SHAPE_KINDS } from "@/lib/slides/model";
import { WHITEBOARD_ELEMENT_TYPES } from "@/lib/whiteboard/scene";
import { BLOCK_ALLOWED_PROPS, NOTE_CONVERTIBLE_TYPES } from "./note-schema";
import { PAGE_STORAGE } from "./storage";
import { storedToolText, toAnthropicToolContent, toResponsesToolOutput } from "@/lib/chat-tools";
import { PAGE_ADAPTERS } from "./registry";
import { pageToolDefinitions } from "./tools";

describe("page adapters", () => {
  it("covers each editor with the same checked draft, inspection and persistence contract", () => {
    const definitions = pageToolDefinitions({ vision: true });
    for (const kind of PAGE_KINDS) {
      const adapter = PAGE_ADAPTERS[kind];
      if (!PAGE_KIND_FEATURES[kind].aiEdit) continue;
      for (const action of ["inspect", "read", "preview", "reconcile"] as const) expect(adapter[action], kind + "." + action).toBeTypeOf("function");
      expect(adapter.validate).toBe(PAGE_STORAGE[kind].validate);
      expect(adapter.write).toBe(PAGE_STORAGE[kind].write);
      for (const action of [adapter.edit, adapter.create]) {
        const tool = definitions.find(def => def.name === action?.tool.name);
        expect(tool?.parameters).toMatchObject({ required: expect.arrayContaining(["draft"]), properties: { draft: { type: ["boolean", "null"] } } });
      }
    }
  });

  it("tracks editor block, element and shape families as the native content models evolve", () => {
    type Field = { enum?: unknown[]; items?: Field; properties?: Record<string, Field> };
    const operations = (kind: keyof typeof PAGE_ADAPTERS) => {
      const params = PAGE_ADAPTERS[kind].edit!.tool.parameters as Field;
      return (params.properties!.operations ?? params.properties!.edits).items!.properties!;
    };
    expect([...Object.keys(BLOCK_ALLOWED_PROPS), COLUMN, COLUMN_LIST].sort()).toEqual([...NOTE_BLOCK_TYPES].sort());
    for (const action of NOTE_TEXT_BLOCKS) expect(NOTE_CONVERTIBLE_TYPES).toContain(action.type);
    expect(operations("note").op.enum).toEqual(expect.arrayContaining(["edit_inline", "convert", "edit_table", "columns", "move", "duplicate"]));
    const board = operations("whiteboard");
    expect(board.elementType.enum).toEqual(expect.arrayContaining([...WHITEBOARD_ELEMENT_TYPES].filter(type => type !== "frame")));
    expect(board.op.enum).toEqual(expect.arrayContaining(["add_frame", "draw", "update_element", "arrange", "layer_elements", "set_mindmap"]));
    const slides = operations("slides");
    expect(slides.shape.enum).toEqual(expect.arrayContaining([...SHAPE_KINDS]));
    expect(slides.elementType.enum).toEqual(expect.arrayContaining(["shape", "line", "text", "table", "image", "whiteboard"]));
  });

  it("has one adapter per page kind, and the client's aiEdit flag matches whether the adapter can edit", () => {
    for (const kind of PAGE_KINDS) {
      expect(PAGE_ADAPTERS[kind].kind).toBe(kind);
      // 画面（AI パネルの「自動適用」・メニュー）は aiEdit を見る。アダプターに操作を足したら、表も一緒に変える。
      expect(PAGE_KIND_FEATURES[kind].aiEdit).toBe(Boolean(PAGE_ADAPTERS[kind].edit));
    }
  });

  it("keeps the tool names that are stored in conversation history", () => {
    expect(PAGE_ADAPTERS.note.edit?.tool.name).toBe("propose_note_edit");
    expect(PAGE_ADAPTERS.note.create?.tool.name).toBe("propose_note_create");
    expect(PAGE_ADAPTERS.whiteboard.edit?.tool.name).toBe("propose_whiteboard_edit");
    expect(PAGE_ADAPTERS.whiteboard.create?.tool.name).toBe("propose_whiteboard_create");
    expect(PAGE_ADAPTERS.slides.edit?.tool.name).toBe("propose_slides_edit");
    expect(PAGE_ADAPTERS.slides.create?.tool.name).toBe("propose_slides_create");
    // ノート・ホワイトボード・スライドの新規作成は、確認してから作る（「自動適用」のときだけすぐ作る）。
    expect(PAGE_ADAPTERS.note.create?.direct).toBeFalsy();
    expect(PAGE_ADAPTERS.whiteboard.create?.direct).toBeFalsy();
    expect(PAGE_ADAPTERS.slides.create?.direct).toBeFalsy();
  });

  it("gives every tool a unique name (a duplicate would be rejected by the providers and send calls to the wrong adapter)", () => {
    const names = pageToolDefinitions({ vision: true }).map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("tool results with preview images", () => {
  const run = { content: "Preview of “Deck”.", label: "Previewed", images: [{ mimeType: "image/png" as const, base64: "AAAA" }] };

  it("sends images next to the text to every provider, and keeps plain text when there are none", () => {
    expect(toResponsesToolOutput(run)).toEqual([{ type: "input_text", text: run.content }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }]);
    expect(toAnthropicToolContent(run)).toEqual([{ type: "text", text: run.content }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]);
    expect(toResponsesToolOutput({ content: "x", label: "y" })).toBe("x");
    expect(toAnthropicToolContent({ content: "x", label: "y" })).toBe("x");
  });

  it("does not keep the images in the stored conversation context", () => {
    expect(storedToolText(run)).toBe("Preview of “Deck”.\n\n[The preview image is not kept in the conversation history.]");
    expect(storedToolText({ content: "x", label: "y" })).toBe("x");
  });
});
