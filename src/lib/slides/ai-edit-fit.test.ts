import { describe, expect, it } from "vitest";
import { validateCanvasData } from "@/lib/canvas-document";
import { pendingSlideImageTasks } from "@/lib/slides/ai-build";
import { applySlidesEdits, buildAiSlidesDeck, SlidesEditError } from "@/lib/slides/ai-edit";
import { contrastRatio, slideFitProblems } from "@/lib/slides/ai-fit";
import { createSlide } from "@/lib/slides/layouts";
import { DECK_FORMAT, normalizeDeck, type Deck, type ImageElement, type Slide, type TextElement } from "@/lib/slides/model";
import { richDocFromText, richDocText } from "@/lib/slides/rich-text";
import { resolveColor, resolveTheme } from "@/lib/slides/themes";

// PowerPoint から取り込んだような（版式 blank・固定の暗い背景・固定の文字色・本文が自由な文字枠にある）スライドでの、
// 書き換え・収まり・色・生成待ちの画像の確かめ。

const NULL_OP = {
  slideId: null, elementId: null, slideIds: null, afterSlideId: null, atStart: null, ref: null,
  title: null, body: null, notes: null, layout: null, hidden: null, transition: null, section: null,
  secondTitle: null, secondBody: null, secondNotes: null, secondLayout: null,
  themeId: null, themeMode: null, slideLayouts: null, imagePrompt: null,
};
const op = (fields: Record<string, unknown>) => ({ ...NULL_OP, ...fields });

const DARK = "#0b1f3a";
const IMAGE_SRC = "/api/pages/files?key=note-files/u1/123e4567-e89b-12d3-a456-426614174000.png&name=a.png";

function text(id: string, frame: { x: number; y: number; w: number; h: number }, content: string, extra: Partial<TextElement> & { color?: string; size?: number; valign?: "top" | "middle" | "bottom" } = {}): TextElement {
  const { color = "#ffffff", size = 32, valign = "top", ...rest } = extra;
  return {
    id,
    type: "text",
    ...frame,
    rotation: 0,
    doc: richDocFromText(content),
    style: { font: "body", size, color: color as TextElement["style"]["color"], align: "left", valign, lineHeight: 1.3, bold: false, italic: false },
    fill: null,
    autoHeight: false,
    ...rest,
  };
}

function importedDeck(slides: { id: string; elements: Slide["elements"] }[]): Deck {
  return normalizeDeck({
    format: DECK_FORMAT,
    theme: { id: "simple", mode: "light" },
    slides: slides.map((slide) => ({ id: slide.id, layout: "blank", background: DARK, elements: slide.elements })),
  });
}

// 取り込んだ表紙：題名・副題（役目つき）と、下の出典（自由な文字枠）。
function importedCover(): Deck {
  return importedDeck([{
    id: "cover",
    elements: [
      text("t_title", { x: 120, y: 300, w: 1680, h: 180 }, "Annual Results", { role: "title", size: 72, valign: "bottom" }),
      text("t_sub", { x: 120, y: 520, w: 1680, h: 90 }, "Presented by the Finance Team", { role: "subtitle", size: 36 }),
      text("t_source", { x: 120, y: 960, w: 1680, h: 50 }, "Source: internal ledger, audited", { color: "#c8d2e0", size: 20 }),
    ],
  }]);
}

const allText = (slides: readonly Slide[]) => slides.flatMap((slide) => slide.elements).map((el) => (el.type === "text" ? richDocText(el.doc) : "")).join("\n");
const color = (deck: Deck, el: TextElement) => resolveColor(el.style.color, resolveTheme(deck.theme), "text");

describe("slides engine: imported slides keep their text and colors", () => {
  it("keeps the subtitle and a source footnote when update_slide adds a long body to an imported cover", () => {
    const deck = importedCover();
    const bullets = Array.from({ length: 6 }, (_, i) => `- Highlight number ${i + 1} with a short explanation`).join("\n");
    const res = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "cover", body: bullets })]);

    const cover = res.deck.slides.find((slide) => slide.id === "cover")!;
    const sub = cover.elements.find((el) => el.id === "t_sub");
    expect(sub?.type === "text" ? richDocText(sub.doc) : "").toBe("Presented by the Finance Team");
    const source = cover.elements.find((el) => el.id === "t_source");
    expect(source).toMatchObject({ x: 120, y: 960, w: 1680, h: 50 });
    // 本文はすべてどこかのスライドにあり、どのスライドにも新しい重なり・切れは無い。
    const added = res.deck.slides.filter((slide) => slide.id === "cover" || !deck.slides.some((old) => old.id === slide.id));
    for (let i = 1; i <= 6; i++) expect(allText(added)).toContain(`Highlight number ${i}`);
    expect(slideFitProblems(deck.slides[0], cover)).toEqual([]);

    // 新しい本文は主題の濃い文字色ではなく、暗い背景の上で読める色になる。
    const body = cover.elements.find((el): el is TextElement => el.type === "text" && el.role === "body" && richDocText(el.doc).includes("Highlight"))!;
    expect(body.style.color).not.toBe("text");
    expect(contrastRatio(color(res.deck, body), DARK)).toBeGreaterThanOrEqual(3);
    for (const extra of added.filter((slide) => slide.id !== "cover")) {
      expect(extra.background).toBe(DARK);
      for (const el of extra.elements) {
        if (el.type === "text" && richDocText(el.doc).trim()) expect(contrastRatio(color(res.deck, el), DARK)).toBeGreaterThanOrEqual(3);
      }
    }
    expect(() => validateCanvasData("slides", res.data)).not.toThrow();
  });

  it("rewrites a free-text body in place instead of stacking a second body over it", () => {
    const deck = importedDeck([{
      id: "content",
      elements: [
        text("c_title", { x: 120, y: 80, w: 1680, h: 140 }, "Market Overview", { role: "title", size: 56, valign: "bottom" }),
        text("c_box", { x: 120, y: 260, w: 1680, h: 600 }, "Old point one\nOld point two", { color: "#e6edf5" }),
      ],
    }]);
    const res = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "content", body: "- New point A\n- New point B" })]);
    const slide = res.deck.slides[0];
    expect(slide.elements).toHaveLength(2);
    const box = slide.elements.find((el) => el.id === "c_box") as TextElement;
    expect(box).toMatchObject({ x: 120, y: 260, w: 1680, h: 600 });
    expect(box.style.color).toBe("#e6edf5");
    expect(richDocText(box.doc)).toContain("New point A");
    expect(allText([slide])).not.toContain("Old point");
    expect(slide.elements.some((el) => el.type === "text" && el.role === "body")).toBe(false);
  });

  it("keeps a leading heading as a bold line when rewriting a free-text body, without repeating it on continuation pages", () => {
    const deck = importedDeck([{
      id: "content",
      elements: [
        text("c_title", { x: 120, y: 80, w: 1680, h: 140 }, "Market Overview", { role: "title", size: 56, valign: "bottom" }),
        text("c_box", { x: 120, y: 260, w: 1680, h: 600 }, "Old point one\nOld point two", { color: "#e6edf5" }),
      ],
    }]);
    const res = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "content", body: "### Summary\n- alpha\n- beta" })]);
    const box = res.deck.slides[0].elements.find((el) => el.id === "c_box") as TextElement;
    expect(richDocText(box.doc)).toBe("Summary\nalpha\nbeta");
    const heading = box.doc.content[0];
    expect(heading.type === "paragraph" ? heading.content?.[0] : null).toMatchObject({ text: "Summary", marks: [{ type: "strong" }] });

    const long = `### Summary\n${Array.from({ length: 16 }, (_, i) => `- Item ${i + 1} with enough words to take most of a line`).join("\n")}`;
    const longRes = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "content", body: long })]);
    const textAll = allText(longRes.deck.slides);
    expect(textAll.match(/Summary/g)).toHaveLength(1);
    for (let i = 1; i <= 16; i++) expect(textAll).toContain(`Item ${i} `);
  });

  it("rewrites the free-text body in place when the body placeholder is empty", () => {
    const base = createSlide("bullets", { title: "Market" });
    const deck = normalizeDeck({
      format: DECK_FORMAT,
      theme: { id: "simple", mode: "light" },
      slides: [{ ...base, id: "d", elements: [...base.elements, text("d_box", { x: 120, y: 260, w: 1680, h: 600 }, "Old one\nOld two", { color: "#111111" })] }],
    });
    const res = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "d", body: "- New A\n- New B" })]);
    const slide = res.deck.slides[0];
    expect(richDocText((slide.elements.find((el) => el.id === "d_box") as TextElement).doc)).toBe("New A\nNew B");
    const body = slide.elements.find((el): el is TextElement => el.type === "text" && el.role === "body");
    expect(body ? richDocText(body.doc).trim() : "").toBe("");
    expect(allText([slide])).not.toContain("Old one");
  });

  it("rejects an ambiguous free-text body and names the boxes", () => {
    const deck = importedDeck([{
      id: "two",
      elements: [
        text("l_box", { x: 120, y: 260, w: 820, h: 600 }, "Left column text"),
        text("r_box", { x: 980, y: 260, w: 820, h: 600 }, "Right column text"),
      ],
    }]);
    expect(() => applySlidesEdits(deck, [op({ op: "update_slide", slideId: "two", body: "- Replacement" })]))
      .toThrow(/"l_box", "r_box".*update_element/);
  });

  it("split_slide keeps the subtitle and free text on the first slide and gives the second slide the dark look", () => {
    const deck = importedCover();
    const res = applySlidesEdits(deck, [op({
      op: "split_slide", slideId: "cover", title: "Results (1/2)", body: "- Revenue up 12%", secondTitle: "Results (2/2)", secondBody: "- Costs down 4%",
    })]);
    const [first, second] = res.deck.slides;
    expect(first.id).toBe("cover");
    expect(first.elements.map((el) => el.id)).toEqual(expect.arrayContaining(["t_sub", "t_source"]));
    expect(allText([first])).toContain("Revenue up 12%");
    expect(second.background).toBe(DARK);
    expect(allText([second])).toContain("Costs down 4%");
    for (const el of second.elements) {
      if (el.type === "text" && richDocText(el.doc).trim()) expect(contrastRatio(color(res.deck, el), DARK)).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps imported text colors when set_layout moves placeholders", () => {
    const deck = importedDeck([{
      id: "s",
      elements: [
        text("s_title", { x: 120, y: 80, w: 1680, h: 140 }, "Roadmap", { role: "title", size: 56 }),
        text("s_body", { x: 120, y: 260, w: 1680, h: 600 }, "First step\nSecond step", { role: "body" }),
      ],
    }]);
    const res = applySlidesEdits(deck, [op({ op: "set_layout", slideId: "s", layout: "bullets" })]);
    const slide = res.deck.slides[0];
    expect(slide.layout).toBe("bullets");
    for (const id of ["s_title", "s_body"]) {
      const el = slide.elements.find((item) => item.id === id) as TextElement;
      expect(el.style.color).toBe("#ffffff");
    }
  });
});

describe("slides engine: layouts are checked for fit", () => {
  const longBullets = Array.from({ length: 6 }, (_, i) => `Point ${i + 1}: a fairly long sentence that explains the idea in some detail`).join("\n");
  const busyDeck = () => normalizeDeck({
    format: DECK_FORMAT,
    theme: { id: "simple", mode: "light" },
    slides: [{ ...createSlide("bullets", { title: "Plan", body: longBullets }), id: "busy" }],
  });

  it("set_layout rejects a layout the text does not fit and lists the layouts that do", () => {
    let message = "";
    try {
      applySlidesEdits(busyDeck(), [op({ op: "set_layout", slideId: "busy", layout: "quote" })]);
    } catch (error) {
      expect(error).toBeInstanceOf(SlidesEditError);
      message = (error as Error).message;
    }
    expect(message).toMatch(/Layout "quote" does not fit slide busy/);
    expect(message).toMatch(/Layouts that fit its text as is: [a-zA-Z, ]+\./);
    expect(message).not.toMatch(/Layouts that fit[^.]*imageText/);
  });

  it("restyle_deck keeps the layout of a slide that would not fit, or that has no image for an image layout, and says so", () => {
    const deck = normalizeDeck({
      ...busyDeck(),
      slides: [...busyDeck().slides, { ...createSlide("bullets", { title: "Short", body: "One" }), id: "short" }],
    });
    const res = applySlidesEdits(deck, [op({
      op: "restyle_deck",
      slideLayouts: [{ slideId: "busy", layout: "quote" }, { slideId: "short", layout: "imageText" }],
    })]);
    expect(res.deck.slides.map((slide) => slide.layout)).toEqual(["bullets", "bullets"]);
    expect(res.summary.warnings?.join("\n")).toMatch(/kept the current layout of slides busy \(quote: .*\); short \(imageText would leave an empty image area\)/);
  });

  it("add_slide with imageText moves body text that does not fit into continuation slides", () => {
    const body = Array.from({ length: 12 }, (_, i) => `- Item ${i + 1} with enough words to take a full line`).join("\n");
    const res = applySlidesEdits(busyDeck(), [op({ op: "add_slide", title: "Gallery", body, layout: "imageText" })]);
    const created = res.deck.slides.slice(1);
    expect(created.length).toBeGreaterThan(1);
    expect(created[0].layout).toBe("imageText");
    for (const slide of created) expect(slideFitProblems(null, slide)).toEqual([]);
    for (let i = 1; i <= 12; i++) expect(allText(created)).toContain(`Item ${i} `);
  });

  it("update_slide with a new layout replaces the old layout's quote, attribution and subtitle text", () => {
    const quoteDeck = () => normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("quote", { quote: "Stay hungry", attribution: "Steve Jobs" }), id: "q" }] });
    for (const title of ["Lessons", null]) {
      const res = applySlidesEdits(quoteDeck(), [op({ op: "update_slide", slideId: "q", layout: "bullets", title, body: "- one\n- two" })]);
      const slideText = allText(res.deck.slides);
      expect(slideText).toContain("one");
      expect(slideText).not.toContain("Stay hungry");
      expect(slideText).not.toContain("Steve Jobs");
    }
    const cover = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("title", { title: "Deck", subtitle: "By me" }), id: "t" }] });
    const res = applySlidesEdits(cover, [op({ op: "update_slide", slideId: "t", layout: "bullets", body: "- one\n- two" })]);
    expect(allText(res.deck.slides)).toContain("Deck");
    expect(allText(res.deck.slides)).not.toContain("By me");
  });

  it("switching a titled slide to fullImage without a title leaves the old title out instead of copying it", () => {
    // fullImage には題名の置き場所が無い。題名を指定しなければ、旧版式の題名は（quote へ替えるときと同じく）新しい説明文で置き換える。
    const cases: [Parameters<typeof createSlide>[0], Parameters<typeof createSlide>[1]][] = [
      ["title", { title: "Deck", subtitle: "By me" }],
      ["section", { title: "Part one", subtitle: "Intro" }],
      ["bullets", { title: "Launch", body: "Old" }],
      ["twoColumn", { title: "Compare", body: "Left", body2: "Right" }],
      ["imageText", { title: "Pic", body: "Old text" }],
    ];
    for (const [layout, content] of cases) {
      for (const edit of [
        op({ op: "update_slide", slideId: "s", layout: "fullImage", title: null, body: "Sunset caption", imagePrompt: "Sunset" }),
        op({ op: "set_layout", slideId: "s", layout: "fullImage", title: "", body: "Sunset caption", imagePrompt: "Sunset" }),
        op({ op: "update_slide", slideId: "s", layout: "fullImage", title: null, body: "Sunset caption" }),
      ]) {
        const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide(layout, content), id: "s" }] });
        const slide = applySlidesEdits(deck, [edit]).deck.slides[0];
        expect(slide.layout).toBe("fullImage");
        const texts = slide.elements.flatMap((el) => (el.type === "text" && richDocText(el.doc).trim() ? [richDocText(el.doc).trim()] : []));
        expect(texts).toEqual(["Sunset caption"]);
        expect(slide.elements.some((el) => el.type === "text" && el.role === "title")).toBe(false);
        if (edit.imagePrompt) expect(slide.elements.some((el) => el.type === "image" && el.pendingImagePrompt === "Sunset")).toBe(true);
      }
    }
  });

  it("replaces the old title when a title-only update moves a titled slide to a layout without a title place", () => {
    // fullImage と blank には題名の置き場所が無い。題名だけを指定して替えるとき、旧題名を自由な文字枠に落として新しい題名と二重にしない。
    const cases: [Parameters<typeof createSlide>[0], Parameters<typeof createSlide>[1]][] = [
      ["title", { title: "Old title", subtitle: "By me" }],
      ["section", { title: "Old title", subtitle: "Intro" }],
      ["bullets", { title: "Old title", body: "Point" }],
      ["twoColumn", { title: "Old title", body: "Left", body2: "Right" }],
      ["imageText", { title: "Old title", body: "Text" }],
    ];
    for (const [layout, content] of cases) {
      for (const target of ["fullImage", "blank"] as const) {
        for (const title of ["New title", ""]) {
          const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide(layout, content), id: "s" }] });
          const label = `${layout} -> ${target} with title "${title}"`;
          const slide = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "s", layout: target, title, body: null })]).deck.slides[0];
          expect(slide.layout, label).toBe(target);
          const texts = slide.elements.flatMap((el) => (el.type === "text" && richDocText(el.doc).trim() ? [richDocText(el.doc).trim()] : []));
          expect(texts, label).not.toContain("Old title");
          expect(texts.filter((value) => value === "New title"), label).toHaveLength(title ? 1 : 0);
          expect(slide.elements.filter((el) => el.type === "text" && el.role === "title"), label).toHaveLength(title ? 1 : 0);
        }
      }
    }
  });

  it("keeps a title box already on a fullImage slide once, in place, when its caption is rewritten", () => {
    const base = createSlide("fullImage", { caption: "Old caption" });
    const stray = { ...createSlide("bullets", { title: "Kept title" }).elements[0], id: "stray_title" } as TextElement;
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...base, id: "f", elements: [...base.elements, stray] }] });
    // 1 行はその場で書き換え、箇条書きは作り直す。どちらでも題名の枠はそのまま 1 つだけ残る。
    for (const body of ["New caption", "- one\n- two"]) {
      const slide = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "f", body })]).deck.slides[0];
      expect(slide.layout).toBe("fullImage");
      const texts = slide.elements.flatMap((el) => (el.type === "text" && richDocText(el.doc).trim() ? [richDocText(el.doc).trim()] : []));
      expect(texts.filter((value) => value === "Kept title")).toHaveLength(1);
      expect(slide.elements.find((el) => el.id === "stray_title")).toMatchObject({ x: stray.x, y: stray.y, w: stray.w, h: stray.h });
      expect(texts.join("\n")).toMatch(/New caption|one\ntwo/);
      expect(texts).not.toContain("Old caption");
    }
  });

  it("update_element rejects text that would grow into another element", () => {
    const deck = importedDeck([{
      id: "e",
      elements: [
        text("e_top", { x: 120, y: 200, w: 1680, h: 80 }, "Short", { autoHeight: true, color: "#ffffff" }),
        text("e_below", { x: 120, y: 400, w: 1680, h: 80 }, "Below", { color: "#ffffff" }),
      ],
    }]);
    const long = Array.from({ length: 8 }, (_, i) => `Line ${i + 1}`).join("\n\n");
    expect(() => applySlidesEdits(deck, [op({ op: "update_element", slideId: "e", elementId: "e_top", body: long })]))
      .toThrow(/would overlap text box e_below/);
  });
});

describe("slides engine: images", () => {
  it("queues a generated image with imagePrompt on add_slide and create without spending anything", () => {
    const res = applySlidesEdits(normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] }), [
      op({ op: "add_slide", title: "Our team", body: "- Five people\n- Two cities", imagePrompt: "A friendly team photo in a bright office" }),
    ]);
    const added = res.deck.slides[1];
    expect(added.layout).toBe("imageText");
    expect(pendingSlideImageTasks(res.deck)).toEqual([expect.objectContaining({ slideId: added.id, prompt: "A friendly team photo in a bright office" })]);
    expect(res.summary.warnings?.join("\n")).toMatch(/Images to generate were queued on slide/);

    const created = buildAiSlidesDeck({ title: "Deck", slides: [{ title: "Hero", body: "", layout: "fullImage", imagePrompt: "Mountains at dawn" }] });
    expect(pendingSlideImageTasks(created.deck)).toEqual([expect.objectContaining({ prompt: "Mountains at dawn" })]);
  });

  it("update_slide imagePrompt moves a text slide to imageText and keeps its text", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("bullets", { title: "Why", body: "Fast\nSimple" }), id: "w" }] });
    const res = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "w", imagePrompt: "A rocket" })]);
    const slide = res.deck.slides[0];
    expect(slide.layout).toBe("imageText");
    expect(allText([slide])).toContain("Fast");
    expect(slide.elements.some((el) => el.type === "image" && el.pendingImagePrompt === "A rocket" && !el.src)).toBe(true);
  });

  it("rejects imagePrompt on a non-image layout or over an existing image", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("imageText", { title: "Pic", body: "Text" }), id: "p" }] });
    const slot = deck.slides[0].elements.find((el): el is ImageElement => el.type === "image")!;
    slot.src = IMAGE_SRC;
    expect(() => applySlidesEdits(deck, [op({ op: "update_slide", slideId: "p", imagePrompt: "x" })])).toThrow(/already has an image.*delete_element/);
    expect(() => applySlidesEdits(deck, [op({ op: "set_layout", slideId: "p", layout: "quote", imagePrompt: "x" })])).toThrow(/imagePrompt needs layout/);
  });

  it("replaces a deleted image with a generated one by re-adding the layout's image slot", () => {
    for (const layout of ["imageText", "fullImage"] as const) {
      const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide(layout, { title: "Pic", body: "Text", caption: "Cap" }), id: "p" }] });
      const slot = deck.slides[0].elements.find((el): el is ImageElement => el.type === "image")!;
      slot.src = IMAGE_SRC;
      const res = applySlidesEdits(deck, [
        op({ op: "delete_element", slideId: "p", elementId: slot.id }),
        op({ op: "update_slide", slideId: "p", imagePrompt: "A cat" }),
      ]);
      const slide = res.deck.slides[0];
      expect(slide.layout).toBe(layout);
      const images = slide.elements.filter((el): el is ImageElement => el.type === "image");
      expect(images).toHaveLength(1);
      expect(images[0]).toMatchObject({ role: "image", src: "", pendingImagePrompt: "A cat" });
    }
  });

  it("does not cut an emoji in half in the created slide titles of the summary", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    const res = applySlidesEdits(deck, [op({ op: "add_slide", title: `${"a".repeat(59)}\u{1F600}x`, body: "- x" })]);
    expect(res.summary.created?.[0]?.title).toBe("a".repeat(59));
  });

  it("puts a chat image line from the body on the slide", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    const res = applySlidesEdits(deck, [op({ op: "add_slide", title: "Chart", body: `Sales grew fast.\n\n![Sales chart](${IMAGE_SRC})` })]);
    const added = res.deck.slides.slice(1);
    expect(added.flatMap((slide) => slide.elements).some((el) => el.type === "image" && el.src === IMAGE_SRC)).toBe(true);
    expect(allText(added)).not.toContain("Sales chart](");
  });

  it("keeps a chat image whose caption has parentheses, after an inline triple-backtick line, and leaves look-alike marks as text", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    for (const body of [
      `Sales grew.\n\n![Revenue (Q4)](${IMAGE_SRC})`,
      `\`\`\`x\`\`\` is inline code.\n\n![Sales](${IMAGE_SRC})`,
      `NFSLIDEIMAGE99X\n\nNFSLIDEIMAGE0X\n\n![Sales](${IMAGE_SRC})`,
    ]) {
      const added = applySlidesEdits(deck, [op({ op: "add_slide", title: "Chart", body })]).deck.slides.slice(1);
      expect(added.flatMap((slide) => slide.elements).filter((el) => el.type === "image" && el.src === IMAGE_SRC)).toHaveLength(1);
      if (body.startsWith("NFSLIDEIMAGE")) expect(allText(added)).toMatch(/NFSLIDEIMAGE99X[\s\S]*NFSLIDEIMAGE0X/);
    }
  });

  it("reads image lines in the body only outside code, the same way the chat image scan does", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    const placed = (body: string) => applySlidesEdits(deck, [op({ op: "add_slide", title: "Chart", body })]).deck.slides.slice(1);
    // 字下げしたコードの後ろ・表の後ろで閉じた囲みの後ろ・U+2028 で終わる囲みの後ろの画像は画像のまま。
    for (const body of [
      `Intro\n\n    const a = 1;\n    \`\`\`\n\n![Sales](${IMAGE_SRC})`,
      `| A | B |\n| --- | --- |\n| 1 | 2 |\n~~~ a | b\ncode\n~~~\n\n![Sales](${IMAGE_SRC})`,
      `\`\`\` \ncode\n\`\`\`\n\n![Sales](${IMAGE_SRC})`,
    ]) {
      const added = placed(body);
      expect(added.flatMap((slide) => slide.elements).filter((el) => el.type === "image" && el.src === IMAGE_SRC), body).toHaveLength(1);
      expect(JSON.stringify(added), body).not.toContain("NFSLIDEIMAGE");
    }
    // コードの中の画像の行はコードの文字のまま。
    for (const body of [`Intro\n\n    ![Sales](${IMAGE_SRC})`, `\`\`\` \n![Sales](${IMAGE_SRC})\n\`\`\``]) {
      const added = placed(body);
      expect(added.flatMap((slide) => slide.elements).some((el) => el.type === "image"), body).toBe(false);
      expect(JSON.stringify(added), body).toContain("![Sales](/api/pages/files");
      expect(JSON.stringify(added), body).not.toContain("NFSLIDEIMAGE");
    }
  });

  it("never shows the internal image mark when a multi-line $$ formula takes in an image line", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    const added = applySlidesEdits(deck, [op({ op: "add_slide", title: "Math", body: `$$\n![Sales](${IMAGE_SRC})\n$$` })]).deck.slides.slice(1);
    expect(JSON.stringify(added)).not.toContain("NFSLIDEIMAGE");
  });

  it("keeps display math intact around image lines, normalizes indented math under images, and guards dropped external images", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [createSlide("title", { title: "Deck" })] });
    const add = (body: string) => applySlidesEdits(deck, [op({ op: "add_slide", title: "Slide", body })]).deck.slides.slice(1);

    // 別の数式がある本文中の $$ や \[ ... \] に囲まれた画像行も、数式を壊さず画像のままにはしない。
    for (const body of [`Note $x$\n$$\n![Sales](${IMAGE_SRC})\n$$`, `\\[\n![Sales](${IMAGE_SRC})\n\\]`, `$$\n![Chart](attachment:att1)\n$$`]) {
      const added = add(body);
      expect(added.flatMap((slide) => slide.elements).filter((el) => el.type === "image"), body).toHaveLength(0);
      const saved = JSON.stringify(added);
      expect(saved, body).toContain('"math_block"');
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
      if (body.includes("Note $x$")) expect(saved, body).toContain('"math_inline","attrs":{"latex":"x"}');
      if (body.includes("attachment:att1")) expect(saved, body).toContain("![Chart](attachment:att1)");
    }

    // 画像の直後に 4 スペース字下げした \(a+b\) も、通常の段落の後ろと同じく行内数式になる。
    const withMath = add(`![Chart](${IMAGE_SRC})\n    \\(a+b\\)`);
    expect(withMath.flatMap((slide) => slide.elements).filter((el) => el.type === "image")).toHaveLength(1);
    expect(JSON.stringify(withMath)).toContain('"math_inline","attrs":{"latex":"a+b"}');

    // 未解決の attachment 参照が単独の行なら画像だけ落とし、下の字下げ行は残す。
    const unresolved = add("![Chart](attachment:att1)\n  - Kept child");
    expect(unresolved.flatMap((slide) => slide.elements).filter((el) => el.type === "image")).toHaveLength(0);
    expect(allText(unresolved)).toContain("Kept child");
    expect(JSON.stringify(unresolved)).not.toContain("NFSLIDEIMAGE");

    // 外部画像を落としても、同じ行の後ろの ``` や $$ が新しいコード・数式ブロックを開かない。
    for (const body of [`![ext](https://example.com/a.png)\`\`\`\n![Sales](${IMAGE_SRC})`, `![ext](https://example.com/a.png)$$\n\n![Sales](${IMAGE_SRC})\n$$`]) {
      const added = add(body);
      expect(added.flatMap((slide) => slide.elements).filter((el) => el.type === "image"), body).toHaveLength(1);
      expect(JSON.stringify(added), body).not.toContain('"code_block"');
      expect(JSON.stringify(added), body).not.toContain('"math_block"');
      expect(JSON.stringify(added), body).not.toContain("NFSLIDEIMAGE");
    }
  });

  it("does not lay title or body text over a chat image added to a slide whose layout has no image area", () => {
    const deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("bullets", { title: "Why", body: "Fast\nSimple" }), id: "w" }] });
    const body = `- Fast\n- Simple\n\n![Chart](${IMAGE_SRC})`;
    // 版式を指定しなければ（元の版式は「できれば」）、画像の版式で組む。
    const slide = applySlidesEdits(deck, [op({ op: "update_slide", slideId: "w", body })]).deck.slides[0];
    expect(slide.layout).toBe("imageText");
    const image = slide.elements.find((el): el is ImageElement => el.type === "image" && el.src === IMAGE_SRC)!;
    const covering = slide.elements.filter((el) => el.type === "text" && richDocText(el.doc).trim()
      && el.x < image.x + image.w && image.x < el.x + el.w && el.y < image.y + image.h && image.y < el.y + el.h);
    expect(covering).toEqual([]);
    // 画像の置き場所の無い版式を指定したら、画像を文字の下に入れずに断る。
    for (const layout of ["bullets", "twoColumn"]) {
      expect(() => applySlidesEdits(deck, [op({ op: "update_slide", slideId: "w", layout, body })])).toThrow(/has no image area/);
    }
    expect(() => applySlidesEdits(deck, [op({ op: "split_slide", slideId: "w", layout: "bullets", body, secondTitle: "More", secondBody: "- More" })])).toThrow(/has no image area/);
    expect(() => applySlidesEdits(deck, [op({ op: "add_slide", layout: "twoColumn", title: "Pic", body })])).toThrow(/has no image area/);
  });
});
