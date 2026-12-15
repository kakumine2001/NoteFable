import { describe, expect, it } from "vitest";
import { markdownToBlocks } from "@/lib/note-markdown";
import { applyPageEdits } from "@/lib/page-edit";
import { validateNoteContent } from "@/lib/note-document";
import { AdapterError, type AdapterPage } from "./adapter";
import { verifyDraft } from "./verify";

const page: AdapterPage = { id: "d", version: 1, title: "Study", kind: "note", blocks: [], icon: null, updatedAt: new Date() };
const check = (target: string | null, property: string, expected: string) => ({ target, property, expected });

describe("postconditions on normalized results", () => {
  it("allows only storage rounding in degrees and treats coterminal angles as equal", () => {
    const board = { ...page, kind: "whiteboard" as const, data: { elements: [
      { id: "a", type: "rectangle", angle: 1.5708, width: 101.24 },
    ] } };
    verifyDraft(board, [check("a", "rotation", "90"), check("a", "rotation", "-270"), check("a", "width", "101.237")]);
    expect(() => verifyDraft(board, [check("a", "rotation", "90.1")])).toThrow("rotation");
    expect(() => verifyDraft(board, [check("a", "width", "101.23")])).toThrow("width");
  });

  it("rejects a labeled rectangular diagram node even when the label promises a square", () => {
    const conditions = [check("shape", "type", "rectangle"), check("shape", "rounded", "false"), check("shape", "equalSides", "true"), check("shape", "text", "")];
    const square = { id: "shape", type: "rectangle", x: 0, y: 0, width: 150, height: 150 };
    const verify = (elements: object[]) => verifyDraft({ ...page, kind: "whiteboard", data: { elements } }, conditions);
    expect(() => verify([{ ...square, height: 64, roundness: { type: 3 } }, { type: "text", id: "t", containerId: "shape", text: "正方形" }]))
      .toThrow(/rounded: got true.*equalSides: got false.*text: mismatch/);
    expect(() => verify([{ ...square, height: 149.99 }])).toThrow("equalSides");
    expect(() => verify([square])).not.toThrow();
    expect(() => verify([{ ...square, isDeleted: true }])).toThrow("missing target");
  });

  it("checks exact unformatted note content and numbered nesting without exposing it in a failure", () => {
    const note = { ...page, blocks: markdownToBlocks("- Topic\n  - **private** value") };
    verifyDraft(note, [check(null, "count", "2"), check("2", "text", "private value"), check(null, "contains", "private"), check("3", "exists", "false")]);
    try {
      verifyDraft(note, [check("2", "text", "secret")]);
      expect.fail("A mismatch must stop submission");
    } catch (error) {
      expect(error).toBeInstanceOf(AdapterError);
      expect(String(error)).not.toMatch(/secret|private/);
    }
    expect(() => verifyDraft(note, [check("2", "__proto__", "x")])).toThrow("Invalid");
    expect(() => verifyDraft(note, Array(41).fill(check(null, "count", "1")))).toThrow("40");
    expect(() => verifyDraft(note, "broken")).toThrow("40");
  });

  it("checks deck, slide and element facts with stable IDs and logical pixels", () => {
    const deck = { ...page, kind: "slides" as const, data: { slides: [{ id: "s", layout: "blank", elements: [
      { type: "shape", shape: "rect", id: "e", x: 100, y: 200, w: 150, h: 150, rotation: 30 },
    ] }] } };
    verifyDraft(deck, [check(null, "title", "Study"), check("s", "count", "1"), check("e", "width", "150"), check("e", "rotation", "30"), check("e", "equalSides", "true")]);
    expect(() => verifyDraft(deck, [check("e", "x", "1"), check("e", "height", "0")])).toThrow(/x: got 100.*height: got 150/);
    verifyDraft(deck, [check("e", "shape", "rect"), check("e", "layer", "1"), check("e", "opacity", "1")]);
    expect(() => verifyDraft(deck, [check("e", "shape", "ellipse")])).toThrow("shape: mismatch");
  });

  it("measures exact inline styles across runs and links, distinguishing missing or mixed styles from false", () => {
    const note = { ...page, blocks: [{ type: "paragraph", props: { textColor: "blue", textAlignment: "center" }, content: [
      { type: "text", text: "x ", styles: {} },
      { type: "text", text: "能", styles: { bold: true, underline: true, textColor: "red" } },
      { type: "link", href: "https://example.org", content: [{ type: "text", text: "量", styles: { bold: true, textColor: "red" } }] },
      { type: "text", text: " x", styles: {} },
    ] }] };
    const inline = (property: string, expected: string, match: unknown) => ({ ...check("1", property, expected), match });
    verifyDraft(note, [
      inline("bold", "true", "能量"), inline("textColor", "red", "能量"), inline("underline", "false", "量"),
      check("1", "textColor", "blue"), check("1", "textAlignment", "center"), check("1", "italic", "false"),
    ]);
    for (const match of ["能量", "missing", "x", null]) {
      expect(() => verifyDraft(note, [inline("underline", "false", match)])).toThrow("uniform formatting");
    }
    expect(() => verifyDraft(note, [inline("type", "paragraph", "能")])).toThrow("Invalid");
    expect(() => verifyDraft(note, [inline("bold", "true", 123)])).toThrow("Invalid");
  });

  it("uses logical table coordinates for merged cells and verifies task and heading properties", () => {
    const note = { ...page, blocks: [
      ...markdownToBlocks("## Goals\n- [x] Done"),
      { type: "table", content: { type: "tableContent", headerRows: 1, rows: [
        { cells: [{ type: "tableCell", props: { colspan: 2, backgroundColor: "green" },
          content: [{ type: "text", text: "Group", styles: { bold: true } }] }] },
        { cells: [[], []] },
      ] } },
    ] };
    verifyDraft(note, [
      check("1", "level", "2"), check("2", "checked", "true"), check("3", "rows", "2"), check("3", "cols", "2"),
      check("3", "headerRows", "1"), check("3:1:2", "colspan", "2"), check("3:1:1", "text", "Group"),
      check("3:1:2", "backgroundColor", "green"), check("3:1:2", "bold", "true"), check("3:3:1", "exists", "false"),
    ]);
    expect(() => verifyDraft(note, [check("3:1:2", "rowspan", "2")])).toThrow("rowspan: got 1");
  });

  it("matches the same editable text next to an equation and mention as edit_inline", () => {
    const input = markdownToBlocks("Compare $energy$ and [@energy](page:law) with energy.");
    const { blocks } = applyPageEdits(input, [{ op: "edit_inline", block: 1, match: "energy", addStyles: ["bold"] }]);
    verifyDraft({ ...page, blocks }, [{ ...check("1", "bold", "true"), match: "energy" }]);
    expect(() => verifyDraft({ ...page, blocks }, [{ ...check("1", "bold", "false"), match: "$energy$" }])).toThrow("uniform formatting");
  });

  it("measures supported block properties independently of inline content and table grid limits", () => {
    const { blocks } = applyPageEdits(markdownToBlocks("| A | B |\n| --- | --- |\n| X | Y |"), [
      { op: "edit_table", action: "set_table", block: 1, textColor: "red" },
    ]);
    const note = { ...page, blocks: [
      ...blocks,
      { type: "mathBlock", props: { latex: "x", textColor: "blue" } },
      { type: "tableOfContents", props: { backgroundColor: "green" } },
      { type: "image", props: { textAlignment: "center" } },
      { type: "file", props: { backgroundColor: "red" } },
    ] };
    verifyDraft(note, [check("1", "textColor", "red"), check("2", "textColor", "blue"), check("3", "backgroundColor", "green"),
      check("4", "textAlignment", "center"), check("5", "backgroundColor", "red")]);
    expect(() => verifyDraft(note, [check("1", "textAlignment", "left")])).toThrow("unsupported");
    const large = { ...page, blocks: [{ id: "table", type: "table", props: {}, children: [], content: {
      type: "tableContent", rows: Array.from({ length: 201 }, () => ({ cells: Array.from({ length: 100 }, () => []) })),
    } }] };
    validateNoteContent(large);
    verifyDraft(large, [check("1", "type", "table"), check("1", "exists", "true"), check("1", "textColor", "default")]);
    expect(() => verifyDraft(large, [check("1", "cols", "100")])).toThrow(/cell limit/);
  });
});
