import { describe, expect, it } from "vitest";
import { MAX_SLIDE_ELEMENTS, validateCanvasData } from "@/lib/canvas-document";
import { createImageElement, createTableElement, createTextElement, createWhiteboardElement } from "./factory";
import { applyLayout, createSlide, LAYOUTS } from "./layouts";
import { normalizeDeck, slideRows, type Deck } from "./model";
import { clipboardPayload, moveSlides, parseClipboard, renameRow } from "./ops";
import { richDocText } from "./rich-text";

describe("slide editor round trips", () => {
  it("keeps named and unnamed sections when cutting and pasting whole slides", () => {
    const slides = ["Opening", undefined, "", "Closing"].map((section, index) => ({
      ...createSlide("title", { title: String(index) }), ...(section === undefined ? {} : { section }), notes: "Notes " + index,
    }));
    const copies = parseClipboard(clipboardPayload({ slides }))!.slides;
    expect(copies.map(({ section, notes }) => [section, notes])).toEqual(slides.map(({ section, notes }) => [section, notes]));
    expect(slideRows(copies).map((row) => row.title)).toEqual(["Opening", "", "Closing"]);
    expect(() => validateCanvasData("slides", { slides: [...slides, ...copies] })).not.toThrow();
  });

  it("keeps every chapter when dropping a contiguous selection back in place", () => {
    const slides = ["Opening", undefined, "", "Closing"].map((section) => ({ ...createSlide("blank"), section }));
    const deck: Deck = { format: 1, theme: { id: "simple", mode: "light" }, slides };
    for (let from = 0; from < slides.length; from++) {
      for (let through = from; through < slides.length; through++) {
        const ids = new Set(slides.slice(from, through + 1).map((slide) => slide.id));
        for (let drop = from; drop <= through + 1; drop++) {
          expect(moveSlides(deck, ids, drop)).toEqual(deck);
        }
      }
    }
  });

  it("never turns a saveable full slide into an unsaveable one on a layout switch", () => {
    const slide = createSlide("blank");
    slide.elements = Array.from({ length: MAX_SLIDE_ELEMENTS }, (_, i) => createTextElement(String(i)));
    for (const { id } of LAYOUTS) {
      const changed = applyLayout(slide, id);
      expect(changed.elements).toEqual(slide.elements);
      expect(() => validateCanvasData("slides", { slides: [changed] })).not.toThrow();
    }
  });

  it("retains a populated second column in the new body when the first is empty", () => {
    const changed = applyLayout(createSlide("twoColumn", { body2: "The only column" }), "bullets");
    const body = changed.elements.find((e) => e.role === "body");
    expect(body?.type === "text" && richDocText(body.doc)).toBe("The only column");
  });

  it("keeps each populated text box exactly once across all 64 layout changes", () => {
    const content = { title: "Title", subtitle: "Subtitle", body: "One", body2: "Two", quote: "Quote", attribution: "Author", caption: "Caption" };
    const texts = (slide: ReturnType<typeof createSlide>) => slide.elements
      .flatMap((element) => element.type === "text" && richDocText(element.doc) ? [[element.id, element.doc]] : [])
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    for (const start of LAYOUTS) {
      const before = createSlide(start.id, content);
      for (const target of LAYOUTS) expect(texts(applyLayout(before, target.id))).toEqual(texts(before));
    }
  });

  it("does not split a surrogate pair at any persisted text boundary", () => {
    const overflow = (limit: number) => "a".repeat(limit - 1) + "🌏";
    const table = createTableElement(1, 1);
    table.rows[0].cells[0].text = overflow(2000);
    const text = createTextElement(overflow(20_000));
    text.doc.content.push(
      { type: "math_block", attrs: { latex: overflow(10_000) } },
      { type: "code_block", attrs: { language: overflow(40) }, content: [{ type: "text", text: overflow(20_000) }] },
    );
    const board = createWhiteboardElement({ src: "", pageId: "page", frameId: "", frameName: overflow(200), width: 50, height: 70 });
    const image = { ...createImageElement("", 80, 60, overflow(500)), generated: { prompt: overflow(4000) }, pendingImagePrompt: overflow(1000) };
    const slide = { ...createSlide("blank"), notes: overflow(20_000), section: overflow(200), elements: [table, text, board, image] };
    const normalized = normalizeDeck({ slides: [slide] });
    expect(() => validateCanvasData("slides", normalized)).not.toThrow();
    expect(() => validateCanvasData("slides", renameRow(normalized, slide.id, overflow(200)))).not.toThrow();
    expect(() => validateCanvasData("slides", { slides: parseClipboard(clipboardPayload({ slides: [slide] }))!.slides })).not.toThrow();
    expect(normalizeDeck(normalized)).toEqual(normalized);
  });
});
