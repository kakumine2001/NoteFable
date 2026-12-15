import { describe, expect, it } from "vitest";
import { MAX_SLIDE_ELEMENTS, validateCanvasData } from "@/lib/canvas-document";
import { opIndexOf } from "@/lib/page-ai/observability";
import { applySlidesEdits, buildAiSlidesDeck, SlidesEditError } from "@/lib/slides/ai-edit";
import { pendingSlideImageTasks } from "@/lib/slides/ai-images";
import { createImageElement, createShapeElement, createTableElement, createTextElement, createWhiteboardElement } from "@/lib/slides/factory";
import { lineEndpoints } from "@/lib/slides/geometry";
import { createSlide } from "@/lib/slides/layouts";
import { normalizeDeck, SHAPE_KINDS, type SlideElement } from "@/lib/slides/model";
import { richDocText } from "@/lib/slides/rich-text";
import { contrastRatio, MIN_TEXT_CONTRAST, slideBackgroundHex } from "@/lib/slides/ai-fit";
import { resolveColor, resolveTheme, SLIDE_THEMES } from "@/lib/slides/themes";

const asset = "/api/pages/files?key=note-files%2Fmine%2F123e4567-e89b-12d3-a456-426614174000.png&name=cat.png";
const properties = (values: Record<string, string>) => Object.entries(values).map(([property, value]) => ({ property, value }));
const base = (...elements: SlideElement[]) => normalizeDeck({ slides: [
  { id: "s", layout: "blank", elements, notes: "speaker", section: "Concept" },
  { id: "b", layout: "blank", elements: [] },
] });
const add = (elementType: string, fields: object = {}) => ({ op: "add_element", elementType, slideId: "s", ...fields });
const update = (elementId: string, fields: object) => ({ op: "update_element", elementId, slideId: "s", ...fields });
const arrange = (action: string, elementIds: string[], fields: object = {}) => ({ op: "arrange_elements", slideId: "s", action, elementIds, ...fields });
const rect = (id: string, x: number, y = 100) => ({ ...createShapeElement("rect"), id, x, y, w: 100, h: 100 });

describe("precise slide edits", () => {
  it("accepts empty provider placeholders without clearing data or selecting a board", () => {
    const deck = buildAiSlidesDeck({ title: "T", slides: [{ layout: "blank", elements: [
      { elementType: "text", body: "Example", x: 100, y: 50, group: "", boardId: "", frameId: "" },
    ] }] }).deck;
    expect(deck.slides[0].elements[0].group).toBeUndefined();
    const input = base({ ...createTableElement(2, 2), id: "table", x: 50, y: 50 },
      { ...createImageElement(asset, 120, 120), id: "im", alt: "Photo" }, rect("box", 1500));
    const result = applySlidesEdits(input, [
      update("table", { cells: [{ row: 1, column: 1, text: "Value" }], rows: [], cols: [] }),
      update("im", { body: "   ", x: 160, alt: "" }),
      arrange("duplicate", ["box"], { offset: [], ref: "", toSlideId: "" }),
    ]);
    const elements = result.deck.slides[0].elements;
    expect(elements[0]).toMatchObject({ rows: [expect.objectContaining({ cells: [{ text: "Value" }, { text: "" }] }), expect.anything()] });
    expect(elements[1]).toMatchObject({ alt: "Photo", x: 160 });
    expect(elements.at(-1)).toMatchObject({ x: 1524 });
  });

  it("measures dense lists with the actual element style, and allows the same fit tolerance at page edges", () => {
    const body = Array.from({ length: 16 }, (_, i) => `- Item ${i + 1}: important content`).join("\n");
    const full = { x: 100, y: 50, w: 1700, h: 900, style: properties({ size: "18" }) };
    const result = applySlidesEdits(base(), [add("text", { ...full, body })]);
    const el = result.deck.slides[0].elements[0];
    if (el.type !== "text") throw Error("missing text");
    expect(richDocText(el.doc)).toContain("Item 16");
    expect(() => applySlidesEdits(base(), [add("text", { ...full, h: 90, body })])).toThrow(/overflow/);
    expect(() => applySlidesEdits(base(), [add("shape", { x: 100, y: 0, w: 400, h: 84, body: "Banner" })])).not.toThrow();
  });

  it("keeps default text and table colors readable on dark fixed and token backgrounds, respecting explicit styling", () => {
    const source = base({ ...createTextElement("Readable"), id: "t" });
    for (const op of [{ op: "update_slide", slideId: "s" }, { op: "update_slides", allSlides: true }]) {
      for (const background of ["#000000", "heading"]) {
        const { deck } = applySlidesEdits(source, [{ ...op, background },
          add("table", { x: 40, y: 40, style: properties({ border: "#556677" }) })]);
        const [text, table] = deck.slides[0].elements;
        if (text.type !== "text" || table.type !== "table") throw new Error("missing content");
        const bg = slideBackgroundHex(deck.slides[0], deck.theme);
        for (const el of [text, table]) {
          expect(contrastRatio(resolveColor(el.style.color, resolveTheme(deck.theme)), bg)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
        }
        expect(table.style.border).toBe("#556677");
      }
    }
    const defaulted = { ...source, slides: source.slides.map(slide => ({ ...slide, background: null })) };
    expect(applySlidesEdits(defaulted, [{ op: "update_slides", allSlides: true, background: "background" }]).unchanged).toBe(true);
  });

  it("clears a singleton group and flags disappearing media even when deleting the whole slide", () => {
    const source = base({ ...rect("a", 100), group: "pair" }, { ...rect("b", 400), group: "pair" }, createImageElement(asset, 400, 200));
    const result = applySlidesEdits(source, [{ op: "delete_element", slideId: "s", elementId: "a" }]);
    expect(result.deck.slides[0].elements[0].group).toBeUndefined();
    const deleted = applySlidesEdits(source, [{ op: "delete_slides", slideIds: ["s"] }]);
    expect(deleted.changes[0].dropsMedia).toBeUndefined();
    expect(deleted.changes[0].before).toContain("[Remove · Image × 1]");
  });

  it("allows intentional replacement of overlong table content and image alt, guarding unrelated edits", () => {
    const source = base({ ...createTableElement(1, 1), id: "table" }, { ...createImageElement(asset, 120, 120), id: "image" });
    const [table, image] = source.slides[0].elements;
    if (table.type !== "table" || image.type !== "image") throw Error("missing content");
    table.rows[0].cells[0].text = "x".repeat(2001);
    image.alt = "y".repeat(501);
    expect(() => applySlidesEdits(source, [update("table", { x: 500 })])).toThrow();
    const repaired = applySlidesEdits(source, [update("table", { rows: [["Fixed"]] }), update("image", { alt: "Photo" })]);
    expect(repaired.deck.slides[0].elements).toMatchObject([{ rows: [{ cells: [{ text: "Fixed" }] }] }, { alt: "Photo" }]);
  });

  it("builds editable custom slides and maps a local group to an internal ID", () => {
    const out = buildAiSlidesDeck({ title: "Review", slides: [{
      layout: "blank", hidden: true, transition: "slide", background: "#111111", sectionBreak: true,
      elements: [
        { elementType: "shape", shape: "roundRect", x: 50, y: 50, w: 1200, h: 400, group: "card" },
        { elementType: "text", body: "**Key** result", x: 80, y: 80, group: "card", style: properties({ color: "background", size: "48" }) },
        { elementType: "line", x: 80, y: 300, w: 500, h: 0 },
      ],
    }] });
    const slide = out.deck.slides[0];
    expect(slide).toMatchObject({ layout: "blank", hidden: true, transition: "slide", background: "#111111", section: "" });
    expect(slide.elements.map((el) => el.type)).toEqual(["shape", "text", "line"]);
    expect(slide.elements[0].group).not.toBe("card");
    expect(slide.elements[1]).toMatchObject({ group: slide.elements[0].group, style: { color: "background", size: 48 }, autoHeight: true });
    expect(validateCanvasData("slides", out.data).data).toEqual(out.deck);
  });

  it("combines Markdown, a geometry edit, inline marks across nodes, and later refs without losing existing content", () => {
    const result = applySlidesEdits(base(), [
      add("text", { x: 250, y: 110, w: 940, h: 340, body: "One **two** three\n\n- Next $x^2$", ref: "intro" }),
      update("intro", { x: 300.5, rotation: -4, opacity: 0.8, style: properties({ align: "left", valign: "middle", lineHeight: "1.25", size: "32", color: "muted", font: "heading", bold: "false", italic: "true", fill: "#f9f9f9" }),
        spans: [
          { text: "ne two t", property: "underline", value: "true" },
          { text: "two", property: "color", value: "#334455" },
          { text: "two", property: "size", value: "38" },
          { text: "Next", property: "link", value: "https://example.com" },
          { text: "Next", property: "align", value: "right" },
        ] }),
      update("intro", { y: 200 }),
    ]);
    const el = result.deck.slides[0].elements[0];
    expect(result.summary.createdElements).toEqual([{ id: el.id, ref: "intro", slideId: "s" }]);
    expect(el).toMatchObject({ x: 300.5, y: 200, rotation: -4, opacity: 0.8, autoHeight: false, style: { size: 32, valign: "middle", italic: true } });
    if (el.type !== "text") throw new Error("missing text");
    expect(richDocText(el.doc)).toBe("One two three\nNext $x^2$");
    const first = el.doc.content[0];
    if (first.type !== "paragraph") throw new Error("missing paragraph");
    expect(first.content?.[2]).toMatchObject({ type: "text", text: "two", marks: [
      { type: "strong" }, { type: "underline" }, { type: "color", attrs: { color: "#334455" } }, { type: "size", attrs: { size: 38 } },
    ] });
    expect(el.doc.content[1]).toMatchObject({ type: "bullet_list", content: [{ content: [{ attrs: { align: "right" } }] }] });
    expect(JSON.stringify(el.doc)).toContain("https://example.com");
    expect(result.changes.every((c) => !c.dropsFormatting)).toBe(true);
    expect(result.focusIds).toEqual(["s"]);
  });

  it("styles the requested occurrence, removes only named marks and preserves math and code", () => {
    const result = applySlidesEdits(base(), [
      add("text", { x: 100, y: 100, body: "😀 **test** and test\n\n```ts\nlet x = 1\n```", ref: "t" }),
      update("t", { spans: [
        { text: "test", occurrence: 2, property: "strike", value: "true" },
        { text: "test", occurrence: 2, property: "code", value: "true" },
        { text: "test", occurrence: 2, property: "strike", value: "false" },
      ] }),
    ]);
    const el = result.deck.slides[0].elements[0];
    if (el.type !== "text" || el.doc.content[0].type !== "paragraph") throw new Error("missing paragraph");
    expect(el.doc.content[0].content?.at(-1)).toEqual({ type: "text", text: "test", marks: [{ type: "code" }] });
    expect(el.doc.content[1]).toMatchObject({ type: "code_block", attrs: { language: "ts" } });
  });

  it("preserves stable IDs, text and style for all shape kinds, line directions and caps", () => {
    const initial = base(rect("a", 150));
    const result = applySlidesEdits(initial, [
      ...SHAPE_KINDS.map((shape) => update("a", { shape, body: "✓", style: properties({ size: "18", stroke: "accent", fill: "none", dash: "dot" }) })),
      add("line", { ref: "arrow", w: 480, h: 80, x: 160, y: 900, style: properties({ strokeWidth: "7.5", dash: "dash", start: "oval", end: "arrow", flipH: "true" }) }),
      update("arrow", { style: properties({ flipV: "true", stroke: "accent2" }) }),
    ]);
    const [shape, arrow] = result.deck.slides[0].elements;
    expect(shape).toMatchObject({ id: "a", shape: SHAPE_KINDS.at(-1), stroke: "accent", strokeWidth: 4, dash: "dot", fill: null });
    expect(arrow).toMatchObject({ stroke: "accent2", strokeWidth: 7.5, start: "oval", end: "arrow", dash: "dash" });
    if (arrow.type !== "line") throw new Error("missing line");
    expect(lineEndpoints(arrow)).toEqual({ x1: 640, y1: 980, x2: 160, y2: 900 });
    expect(initial.slides[0].elements[0]).toMatchObject({ fill: "accent", shape: "rect", stroke: null });
  });

  it("edits cells, extends and shrinks tables without resetting unrelated cells or column widths", () => {
    const result = applySlidesEdits(base(), [
      add("table", { ref: "t", x: 80, y: 160, w: 840, rows: [["Quarter", "Sales"], ["Q1", "20"]], cols: [1, 1.5] }),
      update("t", { rowCount: 3, columnCount: 3, cells: [
        { row: 2, column: 2, text: "32" }, { row: 3, column: 1, text: "Q2" }, { row: 3, column: 2, text: "28" },
      ], style: properties({ header: "false", border: "#040404", headerFill: "accent3", color: "text", font: "mono", size: "26" }) }),
      update("t", { columnCount: 2 }),
    ]);
    const table = result.deck.slides[0].elements[0];
    expect(table).toMatchObject({ type: "table", w: 840, h: 270, cols: [1, 1.5], header: false, style: { font: "mono", headerFill: "accent3", border: "#040404" } });
    expect(table.type === "table" && table.rows.map((r) => r.cells.map((c) => c.text))).toEqual([["Quarter", "Sales"], ["Q1", "32"], ["Q2", "28"]]);
  });

  it("moves or recolors existing text without changing its contents, height or unmentioned styles", () => {
    const deck = base({ ...createTextElement("Example"), id: "text", x: 100, y: 100 });
    const old = deck.slides[0].elements[0];
    if (old.type !== "text") throw new Error("missing text");
    expect(applySlidesEdits(deck, [update("text", { x: 120, style: properties({ color: "accent2" }) })]).deck.slides[0].elements[0])
      .toEqual({ ...old, x: 120, style: { ...old.style, color: "accent2" } });
    expect(applySlidesEdits(deck, [update("text", { spans: [{ text: "amp", property: "underline", value: "false" }] })]).unchanged).toBe(true);
  });

  it("preserves explicit colors and makes newly inserted default text readable on a fixed dark background", () => {
    const deck = buildAiSlidesDeck({ title: "Pitch", slides: [{ background: "#000000", layout: "blank", elements: [
      { elementType: "text", body: "A", x: 10, y: 10 },
      { elementType: "text", body: "B", x: 10, y: 210, style: properties({ color: "accent" }) },
    ] }] }).deck;
    const first = deck.slides[0].elements[0];
    if (first.type !== "text") throw new Error("missing text");
    expect(contrastRatio(resolveColor(first.style.color, resolveTheme(deck.theme)), "#000000")).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    for (const op of [{ op: "update_slide", slideId: deck.slides[0].id }, { op: "update_slides", allSlides: true }]) {
      const switched = applySlidesEdits(deck, [{ ...op, background: "#ffffff" }]).deck;
      const text = switched.slides[0].elements[0];
      if (text.type !== "text") throw new Error("missing text");
      expect(contrastRatio(resolveColor(text.style.color, resolveTheme(switched.theme)), "#ffffff")).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    }
    expect(deck.slides[0].elements[1]).toMatchObject({ style: { color: "accent" } });
    expect(() => buildAiSlidesDeck({ title: "Pitch", slides: [{ elements: [{ elementType: "shape", group: "solo" }] }] })).toThrow(/two elements/);
  });

  it("retains contrast through theme and mode changes against fixed backgrounds without changing pinned colors", () => {
    const { deck } = buildAiSlidesDeck({ title: "Contrast", theme: { themeId: "simple", mode: "light" }, slides: [{
      layout: "blank", background: "#000000", elements: [
        { elementType: "text", body: "Auto", x: 50, y: 50, w: 500, h: 140 },
        { elementType: "text", body: "Pinned", x: 650, y: 50, w: 500, h: 140, style: properties({ color: "#ffcc55" }) },
        { elementType: "shape", body: "Shape", x: 50, y: 400, w: 500, h: 220, style: properties({ fill: "#ffffff" }) },
        { elementType: "table", x: 650, y: 400, w: 900, h: 450, rows: [["A", "B"], ["1", "2"]] },
      ],
    }] });
    for (const theme of SLIDE_THEMES) {
      let current = deck;
      for (const [themeMode, background] of [["dark", "#000000"], ["light", "#ffffff"], ["light", "#000000"], ["dark", "#ffffff"]] as const) {
        current = applySlidesEdits(current, [
          { op: "update_slides", allSlides: true, background },
          { op: "restyle_deck", themeId: theme.id, themeMode },
        ]).deck;
        const palette = resolveTheme(current.theme);
        const [auto, pinned, shape, table] = current.slides[0].elements;
        for (const el of [auto, shape, table]) {
          if (!("style" in el)) throw Error("missing style");
          const bg = el.type === "shape" ? "#ffffff" : background;
          expect(contrastRatio(resolveColor(el.style.color, palette), bg)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
          if (el.type === "table") {
            const header = resolveColor(el.style.headerFill, palette);
            expect(contrastRatio(resolveColor(el.style.color, palette), header)).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
          }
        }
        expect(pinned).toMatchObject({ style: { color: "#ffcc55" } });
      }
    }
  });

  it.each(["text", "shape"])("distinguishes an explicit clear from a null body when moving a %s", elementType => {
    const source = applySlidesEdits(base(), [add(elementType, { body: "Visible", x: 40, y: 40, w: 600, h: 200 })]).deck;
    const id = source.slides[0].elements[0].id;
    for (const body of ["", null]) {
      const changed = applySlidesEdits(source, [update(id, { x: 160, body })]).deck.slides[0].elements[0];
      if (changed.type !== "text" && changed.type !== "shape") throw Error("missing text");
      expect(changed.x).toBe(160);
      expect(richDocText(changed.doc)).toBe(body === null ? "Visible" : "");
    }
  });

  it("keeps image provenance when only the file display name changes", () => {
    const image = { ...createImageElement(asset, 480, 300), id: "i", generated: { prompt: "original" } };
    const changed = applySlidesEdits(base(image), [update("i", { body: `![new](${asset.replace("cat.png", "photo.png")})` })]);
    expect(changed.deck.slides[0].elements[0]).toMatchObject({ generated: image.generated, alt: "new" });
    expect(changed.changes[0].dropsMedia).toBeUndefined();
    expect(changed.changes[0].before).not.toContain("[Remove");
  });

  it("supports the existing deferred generation flow and protects generated provenance and embedded whiteboards", () => {
    const generated = { ...createImageElement(asset, 240, 180, "cat"), id: "im", generated: { prompt: "cat in a hat" } };
    const board = { ...createWhiteboardElement({ width: 480, height: 360, src: asset, pageId: "p", frameId: "frame", frameName: "Diagram", sourceVersion: 4 }), id: "board" };
    const result = applySlidesEdits(base(generated, board), [
      update("im", { x: 5, y: 12, alt: "Top hat", style: properties({ fit: "contain", radius: "15.5" }) }),
      update("board", { x: 100, y: 400, opacity: 0.5 }),
      add("image", { x: 970, y: 200, w: 620, h: 500, imagePrompt: "A kitten", ref: "cat" }),
      update("cat", { imagePrompt: "A kitten at dawn" }),
      arrange("duplicate", ["im", "board"], { toSlideId: "b" }),
      { op: "restyle_deck", themeId: "editorial" },
    ]);
    const [image, frame] = result.deck.slides[1].elements;
    expect(image).toMatchObject({ src: asset, generated: generated.generated, fit: "contain", radius: 15.5, alt: "Top hat", x: 5, y: 12 });
    expect(frame).toMatchObject({ ...board, id: expect.any(String), x: 100, y: 400, opacity: 0.5 });
    expect(frame.id).not.toBe(board.id);
    expect(pendingSlideImageTasks(result.deck)).toMatchObject([{ slideId: "s", prompt: "A kitten at dawn" }]);
    expect(result.summary.warnings?.[0]).toContain("Resume");
  });
});

describe("slide selections", () => {
  const source = base(rect("a", 100), rect("b", 400), rect("c", 700), rect("d", 1600));
  it("moves and layers groups as units, duplicates with fresh IDs, and supports stable refs", () => {
    const result = applySlidesEdits(source, [
      arrange("group", ["a", "c"]), arrange("back", ["c"]), arrange("move", ["a"], { offset: [10, 5] }),
      arrange("duplicate", ["c"], { offset: [0, 400] }), arrange("duplicate", ["b"], { offset: [0, 200], ref: "copied" }),
      update("copied", { shape: "triangle" }), arrange("front", ["a"]),
    ]);
    const els = result.deck.slides[0].elements;
    expect(els.map((el) => el.id)).toEqual(["b", "d", expect.any(String), expect.any(String), expect.any(String), "a", "c"]);
    expect(els[2].group).toBe(els[3].group);
    expect(els[2].group).not.toBe(els[5].group);
    expect(els[2]).toMatchObject({ x: 110, y: 505 });
    expect(els[4]).toMatchObject({ shape: "triangle" });
    expect(els.at(-1)).toMatchObject({ x: 710, y: 105 });
    expect(result.summary.createdElements).toContainEqual({ id: els[4].id, slideId: "s", ref: "copied" });
  });

  it("uses editor align/distribute semantics including one selection vs the slide, then ungroups", () => {
    const result = applySlidesEdits(source, [
      arrange("group", ["a", "b"]), arrange("vcenter", ["b"]), arrange("bottom", ["b", "c", "d"]),
      arrange("distribute_x", ["a", "c", "d"]), arrange("ungroup", ["a"]),
      arrange("forward", ["a"]), arrange("backward", ["d"]),
    ]);
    const els = result.deck.slides[0].elements;
    expect(els.map((el) => el.id)).toEqual(["b", "a", "d", "c"]);
    expect(els.map((el) => el.y)).toEqual([490, 490, 490, 490]);
    expect(els.map((el) => el.x)).toEqual([400, 100, 1600, 1000]);
    expect(els.every((el) => !el.group)).toBe(true);
  });

  it("moves grouped elements to a slide ref, deletes the entire selection and excludes deleted refs from summaries", () => {
    const result = applySlidesEdits(source, [
      { op: "add_slide", layout: "blank", ref: "new", background: "surface", sectionBreak: true },
      add("shape", { ref: "tmp" }), arrange("group", ["tmp", "a"]),
      arrange("move", ["tmp"], { toSlideId: "new" }),
      arrange("delete", ["a"], { slideId: "new" }),
    ]);
    expect(result.deck.slides[0].elements.map((el) => el.id)).toEqual(["b", "c", "d"]);
    expect(result.deck.slides[2]).toMatchObject({ section: "", background: "surface", elements: [] });
    expect(result.summary.createdElements).toBeUndefined();
  });

  it("lets a copy be customized by original element ID, applies batch settings and resets a background", () => {
    const slide = createSlide("title", { title: "Version A" });
    const deck = normalizeDeck({ slides: [slide, { ...createSlide("blank"), section: "Appendix" }] });
    const result = applySlidesEdits(deck, [
      { op: "duplicate_slide", slideId: slide.id, ref: "copy" },
      { op: "update_slides", allSlides: true, background: "#223344", transition: "fade" },
      { op: "update_slides", slideIds: ["copy"], hidden: true, transition: "none" },
      { op: "update_slide", slideId: "copy", sectionBreak: true, background: "background" },
      update(slide.elements[0].id, { slideId: "copy", body: "Version B" }),
    ]);
    const [original, copy, appendix] = result.deck.slides;
    expect(original).toMatchObject({ background: "#223344", transition: "fade" });
    expect(appendix).toMatchObject({ section: "Appendix", background: "#223344", transition: "fade" });
    expect(copy).toMatchObject({ section: "", hidden: true });
    expect(copy.background).toBeUndefined();
    expect(copy.transition).toBeUndefined();
    expect(copy.elements[0].id).not.toBe(original.elements[0].id);
    expect(JSON.stringify(copy)).toContain("Version B");
    expect(JSON.stringify(original)).toContain("Version A");
  });
});

describe("precision edit safeguards", () => {
  const source = base({ ...createTextElement("Keep Keep"), id: "t", x: 100, y: 100 }, { ...createImageElement(asset, 400, 300), id: "im" }, { ...createTableElement(2, 2), id: "tbl", x: 100, y: 600 });
  it.each([
    add("shape", { shape: "unknown" }), add("shape", { opacity: 0 }), add("shape", { w: -5 }),
    add("text", { body: "too big", x: 0, y: 0, w: 10, h: 10 }), add("text", { body: "cut", x: 1900, w: 800 }),
    add("shape", { x: 0, y: 0, rotation: 45 }), add("line", { rotation: 180 }), add("line", { w: 0, h: 0 }),
    add("line", { style: properties({ stroke: "none" }) }), add("line", { style: properties({ end: "unsafe" }) }),
    add("text", { style: properties({ color: "red" }) }), add("text", { style: properties({ size: "801" }) }),
    add("shape", { style: properties({ strokeWidth: "1e9" }) }), update("t", { x: NaN }), update("t", { rotation: Infinity }),
    update("t", { style: properties({ bold: "yes" }) }), update("t", { style: properties({ stroke: "text" }) }),
    update("t", { style: [{ property: "fill", value: "text" }, { property: "fill", value: "muted" }] }),
    update("t", { spans: [{ text: "Keep", value: "true", property: "underline" }] }),
    update("t", { spans: [{ text: "Keep", occurrence: 3, value: "true", property: "underline" }] }),
    update("t", { spans: [{ text: "Keep", occurrence: 1, value: "javascript:alert(1)", property: "link" }] }),
    update("t", { rows: [["x"]] }), update("t", { elementType: "line" }), update("t", { style: properties({ src: asset }) }),
    update("t", { body: "|Column|\n|---|\n|Row|" }), update("t", { w: 80, h: 50 }),
    update(" t", { x: 5 }), { op: "delete_element", slideId: "s", elementId: "t " },
    update("tbl", { rows: [["x"], ["y", "z"]] }), update("tbl", { rows: [["x".repeat(2001)]] }),
    update("tbl", { rowCount: 51 }), update("tbl", { columnCount: 21 }), update("tbl", { cols: [1, 30] }),
    update("tbl", { cells: [{ row: 3, column: 1, text: "out" }] }), update("tbl", { cells: [{ row: 1, column: 1, text: "x".repeat(1200) }] }),
    update("tbl", { cells: [{ row: 1, column: 1, text: "one" }, { row: 1, column: 1, text: "two" }] }),
    update("im", { body: "![bad](https://example.com/bad.png)" }), update("im", { body: `![pdf](${asset.replaceAll(".png", ".pdf")})` }),
    update("im", { imagePrompt: "overwrite" }), update("im", { alt: "x".repeat(501) }),
    add("image", { imagePrompt: "x".repeat(501) }), add("image", { body: `![bad](${asset})\nmore` }),
    add("text", { locked: false }), update("t", { id: "forged" }), add("image", { src: asset }), add("image", { generated: { prompt: "fake" } }), add("whiteboard", { pageId: "evil" }),
    add("image", { imagePrompt: "description", body: `![cat](${asset})` }), add("text", { ref: "t" }),
    arrange("group", ["t"]), arrange("ungroup", ["im"]), arrange("distribute_y", ["im", "t"]),
    arrange("delete", ["t", "t"]), arrange("delete", ["missing"]), arrange("move", ["t"], { offset: [0, 500] }),
    arrange("move", ["t"], { offset: [0, 9000] }), arrange("front", ["im"], { toSlideId: "b" }),
    arrange("duplicate", ["t"], { offset: [0, 0] }), arrange("back", ["t"], { offset: [0, 0] }),
    { op: "update_slides", allSlides: true, slideIds: ["s"], hidden: true }, { op: "update_slides", background: "surface" },
    { op: "update_slide", slideId: "s", section: "Break", sectionBreak: false }, { op: "update_slide", slideId: "s", background: "#fff" },
    { op: "constructor" }, { op: "__proto__" },
  ])("atomically rejects invalid input at index 1 (case %#)", (operation) => {
    const initial = JSON.stringify(source);
    let error: unknown;
    try { applySlidesEdits(source, [{ op: "update_slide", slideId: "s", notes: "new" }, operation]); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(SlidesEditError);
    expect(opIndexOf(error)).toBe(1);
    expect((error as Error).message).toMatch(/^operations\[1\]/);
    expect(JSON.stringify(source)).toBe(initial);
  });

  it("rejects newly overlapping text in shapes, rotated boxes and tables", () => {
    expect(() => applySlidesEdits(source, [add("shape", { body: "Hello", x: 80, y: 80, w: 220, h: 120 })])).toThrow(/overlap/);
    expect(() => applySlidesEdits(source, [add("text", { body: "Label", x: 120, y: 500, w: 240, h: 120, rotation: 90 })])).not.toThrow();
    expect(() => applySlidesEdits(source, [add("text", { body: "Rotated", x: 120, y: 500, w: 240, h: 120, rotation: 90 })])).toThrow(/overlap/);
    expect(() => applySlidesEdits(source, [update("tbl", { y: 120 })])).toThrow(/overlap/);
  });

  it("rejects capacity overflows and lossy normalization of untouched data", () => {
    const full = base(...Array.from({ length: MAX_SLIDE_ELEMENTS }, (_, i) => rect(String(i), 0)));
    expect(() => applySlidesEdits(full, [add("line")])).toThrow(/1000/);
    expect(() => applySlidesEdits(full, [arrange("duplicate", ["0"])])).toThrow(/1000/);
    const bad = structuredClone(source);
    const table = bad.slides[0].elements[2];
    if (table.type !== "table") throw new Error("missing table");
    table.rows[0].cells[0].text = "x".repeat(2001);
    expect(() => applySlidesEdits(bad, [update("im", { style: properties({ fit: "contain" }) })])).toThrow(/truncated/);
  });
});
