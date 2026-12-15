import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { blocksToMarkdown } from "@/lib/note-markdown";
import type { AdapterPage } from "@/lib/page-ai/adapter";
import { PREVIEW_LIMITATIONS, renderPagePreview, renderSlidePreview } from "@/lib/page-ai/visual-preview";
import { noteFileUrl } from "@/lib/note-file-keys";
import { renderNoteSvg } from "@/lib/page-ai/visual-preview-note";
import { renderSlideSvg } from "@/lib/page-ai/visual-preview-slides";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_HEIGHT,
  MAX_PREVIEW_PIXELS,
  MAX_PREVIEW_WIDTH,
  formatMathDisplay,
  parseSafeColor,
} from "@/lib/page-ai/visual-preview-svg";
import { SHAPE_KINDS } from "@/lib/slides/model";
import { SLIDE_THEMES } from "@/lib/slides/themes";

const readImage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage", () => ({ readStoredImage: readImage }));

function makePage(overrides: Partial<AdapterPage>): AdapterPage {
  return {
    id: "page-1",
    kind: "note",
    title: "Test Page",
    icon: null,
    version: 1,
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    blocks: [],
    ...overrides,
  };
}

async function decodeImage(result: Awaited<ReturnType<typeof renderPagePreview>>) {
  expect(result).not.toBeNull();
  const img = result!;
  expect(["image/png", "image/webp"]).toContain(img.mimeType);
  const buf = Buffer.from(img.base64, "base64");
  expect(buf.byteLength).toBeGreaterThan(0);
  expect(buf.byteLength).toBeLessThanOrEqual(MAX_PREVIEW_BYTES);
  const meta = await sharp(buf).metadata();
  const expectedFormat = img.mimeType === "image/png" ? "png" : "webp";
  expect(meta.format).toBe(expectedFormat);
  expect(meta.width).toBeGreaterThan(0);
  expect(meta.height).toBeGreaterThan(0);
  expect(meta.width!).toBeLessThanOrEqual(MAX_PREVIEW_WIDTH);
  expect(meta.height!).toBeLessThanOrEqual(MAX_PREVIEW_HEIGHT);
  expect(meta.width! * meta.height!).toBeLessThanOrEqual(MAX_PREVIEW_PIXELS);
  const raw = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { buf, meta, raw };
}

function hasPixelNear(
  raw: { data: Buffer; info: { width: number; height: number; channels: number } },
  rgb: [number, number, number],
  tolerance = 28,
): boolean {
  const { data, info } = raw;
  const step = info.channels;
  for (let i = 0; i < data.length; i += step) {
    if (
      Math.abs(data[i] - rgb[0]) <= tolerance
      && Math.abs(data[i + 1] - rgb[1]) <= tolerance
      && Math.abs(data[i + 2] - rgb[2]) <= tolerance
    ) {
      return true;
    }
  }
  return false;
}

describe("visual-preview contract and helpers", () => {
  it("reads only the visible owned assets and never transfers source URLs or bytes from other pages", async () => {
    const ctx = { userId: "mine" };
    const file = "note-files/mine/12121212-1212-1212-1212-121212121212.png";
    const src = noteFileUrl(file, "photo.png");
    const own = { type: "image", x: 0, y: 0, w: 600, h: 600, src, id: "image", fit: "cover" };
    const foreign = { ...own, x: 700, id: "other", src: src.replace("mine", "someoneelse") };
    const deck = makePage({ kind: "slides", data: { slides: [
      { id: "cover", layout: "blank", elements: [own] },
      { id: "selected", layout: "blank", elements: [foreign, { ...own, id: "visible" }] },
    ] } });
    readImage.mockResolvedValue(await sharp({ create: { width: 40, height: 80, channels: 3, background: "#ab01ed" } }).png().toBuffer());
    expect(await renderSlidePreview(deck, "missing", ctx)).toBeNull();
    expect(readImage).not.toHaveBeenCalled();
    const slide = await decodeImage(await renderSlidePreview(deck, "selected", ctx));
    expect(hasPixelNear(slide.raw, [171, 1, 237], 4)).toBe(true);
    expect(readImage).toHaveBeenCalledExactlyOnceWith(file, expect.any(Number), undefined);
    const note = makePage({ blocks: [
      { id: "hidden", type: "image", props: { url: src, showPreview: false } },
      { id: "shown", type: "image", props: { url: src } },
      { id: "url", type: "image", props: { url: "https://example.org/secret.png" } },
    ] });
    const seen = await decodeImage(await renderPagePreview(note, {}, ctx));
    expect(hasPixelNear(seen.raw, [171, 1, 237], 4)).toBe(true);
    expect(readImage).toHaveBeenCalledTimes(2);
    readImage.mockRejectedValueOnce(new Error("Unavailable"));
    const fallback = await decodeImage(await renderPagePreview(note, {}, ctx));
    expect(hasPixelNear(fallback.raw, [171, 1, 237], 4)).toBe(false);
    expect(await renderPagePreview(note, {}, { ...ctx, signal: AbortSignal.abort() })).toBeNull();
    expect(readImage).toHaveBeenCalledTimes(3);
  });

  it("discloses server-side omissions in PREVIEW_LIMITATIONS", () => {
    expect(Array.isArray(PREVIEW_LIMITATIONS)).toBe(true);
    expect(PREVIEW_LIMITATIONS.length).toBeGreaterThanOrEqual(3);
    const joined = PREVIEW_LIMITATIONS.join(" ").toLowerCase();
    expect(joined).toContain("placeholder");
    expect(joined).toContain("font");
    expect(joined).toContain("math");
  });

  it("sanitizes colors and rejects CSS/SVG injection values", () => {
    expect(parseSafeColor("#abc", "#000000")).toEqual({ color: "#aabbcc" });
    expect(parseSafeColor("#1971C2", "#000000")).toEqual({ color: "#1971c2" });
    expect(parseSafeColor("#ff000080", "#000000")).toEqual({ color: "#ff0000", opacity: 0.502 });
    expect(parseSafeColor("transparent", "#000000")).toEqual({ color: "none" });
    expect(parseSafeColor("url(https://evil.example/a.svg#x)", "#1e1e1e")).toEqual({ color: "#1e1e1e" });
    expect(parseSafeColor(`#fff" onload="alert(1)`, "#1e1e1e")).toEqual({ color: "#1e1e1e" });
    expect(parseSafeColor("expression(alert(1))", "#1e1e1e")).toEqual({ color: "#1e1e1e" });
  });

  it("formats common LaTeX math into readable Unicode display text", () => {
    expect(formatMathDisplay(String.raw`\frac{a+b}{2} + \sqrt{x} \le \infty`)).toBe("(a+b)/2 + √x ≤ ∞");
    expect(formatMathDisplay(String.raw`\alpha^2 + \beta_1 \to \gamma`)).toBe("α² + β₁ → γ");
  });

  it("returns null on invalid page or target arguments", async () => {
    expect(await renderPagePreview(null as unknown as AdapterPage, {})).toBeNull();
    expect(await renderPagePreview(makePage({ kind: "unknown" as AdapterPage["kind"] }), {})).toBeNull();
    expect(await renderPagePreview(makePage({ kind: "note", blocks: [] }), "bad" as unknown as never)).toBeNull();
  });
});

describe("slides visual preview", () => {
  const sampleDeck = {
    format: 1,
    theme: { id: "editorial", mode: "dark" },
    slides: [
      {
        id: "slide-1",
        layout: "title",
        elements: [
          {
            id: "s1-title",
            type: "text",
            role: "title",
            x: 120,
            y: 340,
            w: 1680,
            h: 180,
            rotation: 0,
            fill: null,
            autoHeight: false,
            style: { font: "heading", size: 88, color: "heading", align: "center", valign: "middle", lineHeight: 1.15, bold: true, italic: false },
            doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Q4 Architecture Review" }] }] },
          },
          {
            // Empty role placeholder should be omitted in view preview.
            id: "s1-empty-sub",
            type: "text",
            role: "subtitle",
            x: 120,
            y: 540,
            w: 1680,
            h: 80,
            rotation: 0,
            fill: null,
            autoHeight: false,
            style: { font: "body", size: 36, color: "muted", align: "center", valign: "top", lineHeight: 1.3, bold: false, italic: false },
            doc: { type: "doc", content: [{ type: "paragraph" }] },
          },
        ],
      },
      {
        id: "slide-2",
        layout: "blank",
        background: "#ffffff",
        elements: [
          {
            id: "s2-rich",
            type: "text",
            x: 80,
            y: 60,
            w: 860,
            h: 480,
            rotation: 0,
            fill: "#f8fafc",
            autoHeight: false,
            style: { font: "body", size: 32, color: "#1f2328", align: "left", valign: "top", lineHeight: 1.35, bold: false, italic: false },
            doc: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "Key ", marks: [{ type: "strong" }] },
                    { type: "text", text: "metrics", marks: [{ type: "em" }, { type: "underline" }, { type: "color", attrs: { color: "#dc2626" } }] },
                    { type: "text", text: " and " },
                    { type: "math_inline", attrs: { latex: String.raw`\sum_{i=1}^n x_i` } },
                  ],
                },
                {
                  type: "bullet_list",
                  content: [
                    { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Latency under 120ms", marks: [{ type: "code" }] }] }] },
                    { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Zero external fetches", marks: [{ type: "strike" }] }] }] },
                  ],
                },
                {
                  type: "code_block",
                  attrs: { language: "ts" },
                  content: [{ type: "text", text: "export const ok = true;" }],
                },
                {
                  type: "math_block",
                  attrs: { latex: String.raw`\frac{1}{N} \sum x_i` },
                },
              ],
            },
          },
          {
            id: "s2-star",
            type: "shape",
            shape: "star",
            x: 1020,
            y: 70,
            w: 220,
            h: 220,
            rotation: 15,
            fill: "#f59e0b",
            stroke: "#92400e",
            strokeWidth: 4,
            dash: "dash",
            style: { font: "body", size: 28, color: "#111827", align: "center", valign: "middle", lineHeight: 1.2, bold: true, italic: false },
            doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "NEW" }] }] },
          },
          {
            id: "s2-line",
            type: "line",
            x: 1270,
            y: 120,
            w: 220,
            h: 120,
            rotation: 0,
            stroke: "#2563eb",
            strokeWidth: 6,
            dash: "dot",
            start: "oval",
            end: "triangle",
            flipH: true,
            flipV: false,
          },
          {
            id: "s2-table",
            type: "table",
            x: 80,
            y: 600,
            w: 860,
            h: 360,
            rotation: 0,
            header: true,
            cols: [2, 1, 1],
            rows: [
              { cells: [{ text: "Service" }, { text: "P50" }, { text: "P99" }] },
              { cells: [{ text: "Preview" }, { text: "42ms" }, { text: "110ms" }] },
            ],
            style: { size: 28, color: "#1f2328", border: "#cbd5e1", headerFill: "#dbeafe", font: "body" },
          },
          {
            id: "s2-img",
            type: "image",
            x: 1020,
            y: 350,
            w: 380,
            h: 260,
            rotation: 0,
            src: "/api/pages/files?key=note-files/u1/11111111-2222-4333-8444-555555555555.png",
            alt: "Revenue chart",
            fit: "cover",
            radius: 16,
          },
          {
            id: "s2-pending-img",
            type: "image",
            x: 1440,
            y: 350,
            w: 380,
            h: 260,
            rotation: 0,
            src: "",
            alt: "",
            fit: "cover",
            radius: 12,
            pendingImagePrompt: "Minimalist server rack illustration",
          },
          {
            id: "s2-wb",
            type: "whiteboard",
            x: 1020,
            y: 650,
            w: 800,
            h: 300,
            rotation: 0,
            src: "/api/pages/files?key=note-files/u1/22222222-3333-4444-8555-666666666666.png",
            pageId: "wb-1",
            frameId: "f-1",
            frameName: "System Map",
          },
        ],
      },
    ],
  };

  it("renders slide 1 by default and specified 1-based slideNumber with theme colors, shapes, lines, tables, and placeholders", async () => {
    const page = makePage({ kind: "slides", title: "Deck", data: sampleDeck });

    // Slide 1: editorial dark background (#1a1714).
    const s1 = await decodeImage(await renderPagePreview(page, {}));
    expect(s1.meta.width).toBe(1440);
    expect(s1.meta.height).toBe(810);
    expect(hasPixelNear(s1.raw, [0x1a, 0x17, 0x14], 8)).toBe(true);

    // Slide 2: white background (#ffffff), amber star (#f59e0b), blue header table (#dbeafe).
    const s2Svg = renderSlideSvg(sampleDeck, 2);
    expect(s2Svg).not.toBeNull();
    expect(s2Svg!.svg).toContain("Revenue chart");
    expect(s2Svg!.svg).toContain("Pending AI image");
    expect(s2Svg!.svg).toContain("Whiteboard: System Map");
    expect(s2Svg!.svg).toContain("<marker");
    expect(s2Svg!.svg).not.toContain("/api/pages/files");
    expect(s2Svg!.svg).not.toContain("<image");

    const s2 = await decodeImage(await renderPagePreview(page, { slideNumber: 2 }));
    expect(hasPixelNear(s2.raw, [0xff, 0xff, 0xff], 4)).toBe(true);
    expect(hasPixelNear(s2.raw, [0xf5, 0x9e, 0x0b], 20)).toBe(true);
    expect(hasPixelNear(s2.raw, [0xdb, 0xea, 0xfe], 20)).toBe(true);
    expect(s1.buf.equals(s2.buf)).toBe(false);
  });

  it("keeps foreground content above 500 background elements and refuses an incomplete SVG", () => {
    const lines = Array.from({ length: 999 }, (_, i) => ({ id: "line" + i, type: "line", x: 0, y: i, w: 100, h: 2 }));
    const label = { id: "front", type: "text", x: 300, y: 100, w: 1000, h: 120, doc: {
      type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Frontmost" }] }],
    } };
    const render = (elements: object[]) => renderSlideSvg({ slides: [{ id: "s", elements }] }, 1);
    expect(render([...lines, label])?.svg).toContain("Frontmost");
    const dense = Array.from({ length: 90 }, (_, i) => ({
      ...label, id: "dense" + i, doc: { type: "doc", content: Array(152).fill(label.doc.content[0]) },
    }));
    expect(render(dense)).toBeNull();
  });

  it("returns null for out-of-range or invalid slideNumber and empty decks", async () => {
    const page = makePage({ kind: "slides", data: sampleDeck });
    expect(await renderPagePreview(page, { slideNumber: 0 })).toBeNull();
    expect(await renderPagePreview(page, { slideNumber: -2 })).toBeNull();
    expect(await renderPagePreview(page, { slideNumber: 1.5 })).toBeNull();
    expect(await renderPagePreview(page, { slideNumber: Number.NaN })).toBeNull();
    expect(await renderPagePreview(page, { slideNumber: 3 })).toBeNull();
    expect(await renderPagePreview(page, { slideNumber: "1" as unknown as number })).toBeNull();

    expect(await renderPagePreview(makePage({ kind: "slides", data: { format: 1, theme: { id: "simple", mode: "light" }, slides: [] } }), {})).toBeNull();
    expect(await renderPagePreview(makePage({ kind: "slides", data: null }), {})).toBeNull();
  });

  it("renders all 15 slide shape kinds and all built-in themes in light and dark mode", async () => {
    const shapeElements = SHAPE_KINDS.map((shape, idx) => ({
      id: `sh-${idx}`,
      type: "shape",
      shape,
      x: 80 + (idx % 5) * 350,
      y: 80 + Math.floor(idx / 5) * 310,
      w: 280,
      h: 220,
      rotation: (idx % 3) * 15,
      fill: idx % 2 === 0 ? "accent" : "accent2",
      stroke: "line",
      strokeWidth: 3,
      dash: idx % 3 === 0 ? "solid" : idx % 3 === 1 ? "dash" : "dot",
      style: { font: "body", size: 22, color: "background", align: "center", valign: "middle", lineHeight: 1.2, bold: true, italic: false },
      doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: shape }] }] },
    }));
    const deck = { format: 1, theme: { id: "tech", mode: "dark" }, slides: [{ id: "all-shapes", layout: "blank", elements: shapeElements }] };
    const img = await decodeImage(await renderPagePreview(makePage({ kind: "slides", data: deck }), { slideNumber: 1 }));
    expect(hasPixelNear(img.raw, [0x0b, 0x11, 0x20], 10)).toBe(true);

    for (const theme of SLIDE_THEMES) {
      for (const mode of ["light", "dark"] as const) {
        const svg = renderSlideSvg({
          format: 1,
          theme: { id: theme.id, mode },
          slides: [{
            id: `sl-${theme.id}-${mode}`,
            layout: "title",
            elements: [{
              id: "title-el",
              type: "text",
              role: "title",
              x: 100,
              y: 300,
              w: 1720,
              h: 200,
              rotation: 0,
              fill: null,
              autoHeight: false,
              style: { font: "heading", size: 72, color: "heading", align: "center", valign: "middle", lineHeight: 1.2, bold: true, italic: false },
              doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${theme.id} ${mode} テスト` }] }] },
            }],
          }],
        }, 1);
        expect(svg).not.toBeNull();
        expect(svg!.svg).toContain(theme[mode].background);
      }
    }
  });
});

describe("note visual preview", () => {
  const richNoteBlocks = [
    {
      id: "b1",
      type: "heading",
      props: { level: 1, isToggleable: false },
      content: [{ type: "text", text: "Overview", styles: {} }],
      children: [],
    },
    {
      id: "b2",
      type: "paragraph",
      props: { backgroundColor: "yellow" },
      content: [
        { type: "text", text: "Read ", styles: {} },
        { type: "text", text: "carefully", styles: { bold: true, italic: true, textColor: "red" } },
        { type: "text", text: " with ", styles: {} },
        { type: "mention", props: { kind: "page", pageId: "p2", title: "Spec Doc", date: "" } },
        { type: "text", text: " and ", styles: {} },
        { type: "mathInline", props: { latex: "a^2 + b^2 = c^2" } },
      ],
      children: [],
    },
    {
      id: "b3",
      type: "tableOfContents",
      props: {},
      children: [],
    },
    {
      id: "b4",
      type: "checkListItem",
      props: { checked: true },
      content: [{ type: "text", text: "Ship server preview", styles: {} }],
      children: [
        {
          id: "b4-child",
          type: "bulletListItem",
          props: {},
          content: [{ type: "text", text: "Nested bullet item", styles: { code: true } }],
          children: [],
        },
      ],
    },
    {
      id: "b5",
      type: "numberedListItem",
      props: { start: 5 },
      content: [{ type: "text", text: "Fifth item", styles: {} }],
      children: [],
    },
    {
      id: "b6",
      type: "callout",
      props: { emoji: "🚀", backgroundColor: "blue" },
      content: [{ type: "text", text: "Important callout", styles: { bold: true } }],
      children: [
        {
          id: "b6-child",
          type: "paragraph",
          props: {},
          content: [{ type: "text", text: "Inside callout", styles: {} }],
          children: [],
        },
      ],
    },
    {
      id: "b7",
      type: "columnList",
      props: {},
      children: [
        {
          id: "col-1",
          type: "column",
          props: { width: 1 },
          children: [
            { id: "c1-p", type: "paragraph", props: {}, content: [{ type: "text", text: "Left column text", styles: {} }], children: [] },
          ],
        },
        {
          id: "col-2",
          type: "column",
          props: { width: 2 },
          children: [
            { id: "c2-p", type: "quote", props: {}, content: [{ type: "text", text: "Right column quote", styles: {} }], children: [] },
          ],
        },
      ],
    },
    {
      id: "b8",
      type: "table",
      props: {},
      content: {
        type: "tableContent",
        headerRows: 1,
        headerCols: 0,
        columnWidths: [200, 120, 120],
        rows: [
          {
            cells: [
              { type: "tableCell", props: { colspan: 2, backgroundColor: "green" }, content: [{ type: "text", text: "Merged Header", styles: {} }] },
              { type: "tableCell", props: {}, content: [{ type: "text", text: "Status", styles: {} }] },
            ],
          },
          {
            cells: [
              { type: "tableCell", props: { rowspan: 2 }, content: [{ type: "text", text: "Core" }] },
              [{ type: "text", text: "Whiteboard", styles: {} }],
              [{ type: "text", text: "OK", styles: {} }],
            ],
          },
          {
            cells: [
              [{ type: "text", text: "Slides", styles: {} }],
              [{ type: "text", text: "OK", styles: {} }],
            ],
          },
        ],
      },
      children: [],
    },
    {
      id: "b9",
      type: "codeBlock",
      props: { language: "typescript" },
      content: [{ type: "text", text: "const x = 1;\nconsole.log(x);", styles: {} }],
      children: [],
    },
    {
      id: "b10",
      type: "mathBlock",
      props: { latex: String.raw`\int_0^\infty e^{-x} dx = 1` },
      children: [],
    },
    {
      id: "b11",
      type: "image",
      props: { url: "/api/pages/files?key=note-files/u1/pic.png", name: "diagram.png", caption: "Flow overview", previewWidth: 360 },
      children: [],
    },
    {
      id: "b12",
      type: "whiteboard",
      props: { pageId: "wb-42", frameId: "fr-1" },
      children: [],
    },
    {
      id: "b13",
      type: "divider",
      props: {},
      children: [],
    },
  ];

  it("matches read_note [n] block numbering across nested children and columns", async () => {
    const embeddedWhiteboards = new Map([
      ["wb-42", { title: "Roadmap Board", frames: new Map([["fr-1", "Phase 1"]]) }],
    ]);
    const page = makePage({
      kind: "note",
      title: "Engineering Notes",
      icon: "📝",
      blocks: richNoteBlocks,
      embeddedWhiteboards,
    });

    // Compare exact [n] count against blocksToMarkdown (read_note's source of truth).
    const markdown = blocksToMarkdown(richNoteBlocks, 0, { n: 0 }, { whiteboards: embeddedWhiteboards });
    const mdNumbers = [...markdown.matchAll(/\[(\d+)\] /g)].map((m) => Number(m[1]));
    expect(mdNumbers.length).toBe(16);

    const rendered = renderNoteSvg(page, 1);
    expect(rendered).not.toBeNull();
    for (const num of mdNumbers) {
      expect(rendered!.svg).toContain(`>[${num}]<`);
    }
    expect(rendered!.svg).toContain("Engineering Notes");
    expect(rendered!.svg).toContain("Table of Contents");
    expect(rendered!.svg).toContain("Merged Header");
    expect(rendered!.svg).toContain("Whiteboard: Roadmap Board — Phase 1");
    expect(rendered!.svg).toContain("diagram.png");
    expect(rendered!.svg).not.toContain("/api/pages/files");

    const img = await decodeImage(await renderPagePreview(page, {}));
    // Yellow paragraph highlight (#fbf3db) and blue callout (#e7f3f8) should be visibly rasterized.
    expect(hasPixelNear(img.raw, [0xfb, 0xf3, 0xdb], 16)).toBe(true);
    expect(hasPixelNear(img.raw, [0xe7, 0xf3, 0xf8], 16)).toBe(true);
  });

  it("supports 1-based fromBlock pagination and renders continuation footer on long notes", async () => {
    const manyBlocks = Array.from({ length: 80 }, (_, idx) => ({
      id: `p-${idx + 1}`,
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: `Block number ${idx + 1} with enough content to occupy vertical space.`, styles: {} }],
      children: [],
    }));
    const page = makePage({ kind: "note", title: "Long Note", blocks: manyBlocks });

    const page1Svg = renderNoteSvg(page, 1);
    expect(page1Svg).not.toBeNull();
    expect(page1Svg!.svg).toContain(">[1]<");
    expect(page1Svg!.svg).toContain("Continue with fromBlock:");
    const nextMatch = /Continue with fromBlock: (\d+)/.exec(page1Svg!.svg);
    expect(nextMatch).not.toBeNull();
    const nextBlock = Number(nextMatch![1]);
    expect(nextBlock).toBeGreaterThan(10);
    expect(nextBlock).toBeLessThan(80);

    const page2Svg = renderNoteSvg(page, nextBlock);
    expect(page2Svg).not.toBeNull();
    expect(page2Svg!.svg).toContain(`from block [${nextBlock}] of 80`);
    expect(page2Svg!.svg).toContain(`>[${nextBlock}]<`);
    expect(page2Svg!.svg).not.toContain(">[1]<");

    await decodeImage(await renderPagePreview(page, { fromBlock: 1 }));
    await decodeImage(await renderPagePreview(page, { fromBlock: nextBlock }));
  });

  it("handles empty notes and rejects invalid or out-of-range fromBlock", async () => {
    const emptyNote = makePage({ kind: "note", title: "Blank", blocks: [] });
    const emptySvg = renderNoteSvg(emptyNote, 1);
    expect(emptySvg!.svg).toContain("(Empty note)");
    await decodeImage(await renderPagePreview(emptyNote, {}));
    expect(await renderPagePreview(emptyNote, { fromBlock: 2 })).toBeNull();

    const oneBlock = makePage({
      kind: "note",
      blocks: [{ id: "only", type: "paragraph", props: {}, content: [{ type: "text", text: "Hi", styles: {} }], children: [] }],
    });
    expect(await renderPagePreview(oneBlock, { fromBlock: 0 })).toBeNull();
    expect(await renderPagePreview(oneBlock, { fromBlock: -1 })).toBeNull();
    expect(await renderPagePreview(oneBlock, { fromBlock: 1.5 })).toBeNull();
    expect(await renderPagePreview(oneBlock, { fromBlock: Number.NaN })).toBeNull();
    expect(await renderPagePreview(oneBlock, { fromBlock: 2 })).toBeNull();
    expect(await renderPagePreview(makePage({ kind: "note", blocks: "not-an-array" }), {})).toBeNull();
  });

  it("handles fromBlock inside nested children, columns, and remaining block variants (toggles, files, outlined callout)", async () => {
    const blocks = [
      {
        id: "h-toggle",
        type: "heading",
        props: { level: 2, isToggleable: true },
        content: [{ type: "text", text: "Toggle Section", styles: {} }],
        children: [
          { id: "t-child", type: "toggleListItem", props: {}, content: [{ type: "text", text: "Inner toggle", styles: {} }], children: [] },
        ],
      },
      {
        id: "c-out",
        type: "callout",
        props: { emoji: "📌", backgroundColor: "default" },
        content: [{ type: "text", text: "Outlined callout", styles: {} }],
        children: [],
      },
      {
        id: "f-1",
        type: "file",
        props: { url: "/api/pages/files?key=note-files/u1/33333333-4444-4555-8666-777777777777.pdf", name: "spec.pdf", caption: "Design spec" },
        children: [],
      },
      {
        id: "img-link",
        type: "image",
        props: { url: "/api/pages/files?key=note-files/u1/44444444-5555-4666-8777-888888888888.png", name: "raw.png", caption: "Collapsed image", showPreview: false },
        children: [],
      },
      {
        id: "cols-2",
        type: "columnList",
        props: {},
        children: [
          { id: "col-a", type: "column", props: { width: 1 }, children: [{ id: "ca-1", type: "paragraph", props: {}, content: [{ type: "text", text: "Col A", styles: {} }], children: [] }] },
          { id: "col-b", type: "column", props: { width: 1 }, children: [{ id: "cb-1", type: "paragraph", props: {}, content: [{ type: "text", text: "Col B target", styles: {} }], children: [] }] },
        ],
      },
    ];
    const page = makePage({ kind: "note", title: "Variants Note", blocks });
    // Block numbers: [1] h-toggle, [2] t-child, [3] c-out, [4] f-1, [5] img-link, [6] ca-1, [7] cb-1
    const fullSvg = renderNoteSvg(page, 1);
    expect(fullSvg).not.toBeNull();
    for (let n = 1; n <= 7; n++) expect(fullSvg!.svg).toContain(`>[${n}]<`);
    expect(fullSvg!.svg).toContain("spec.pdf");
    expect(fullSvg!.svg).toContain("raw.png");

    // Starting at nested child [2] omits [1] and renders [2]..[7].
    const fromNested = renderNoteSvg(page, 2);
    expect(fromNested).not.toBeNull();
    expect(fromNested!.svg).not.toContain(">[1]<");
    expect(fromNested!.svg).toContain(">[2]<");
    expect(fromNested!.svg).toContain("Inner toggle");

    // Starting at column 2 block [7] omits [1]..[6] and renders [7].
    const fromCol2 = renderNoteSvg(page, 7);
    expect(fromCol2).not.toBeNull();
    expect(fromCol2!.svg).not.toContain(">[6]<");
    expect(fromCol2!.svg).toContain(">[7]<");
    expect(fromCol2!.svg).toContain("Col B target");

    await decodeImage(await renderPagePreview(page, { fromBlock: 1 }));
    await decodeImage(await renderPagePreview(page, { fromBlock: 2 }));
    await decodeImage(await renderPagePreview(page, { fromBlock: 7 }));
  });
});

describe("security, pathological inputs, resource caps, and global DOM isolation", () => {
  it("neutralizes SVG/HTML injection payloads, control characters, and lone surrogates for notes and slides", async () => {
    const xss = `</text><script>alert(1)</script><image href="https://evil.example/pwn.png"/><text onload="x">`;
    const evilId = `id"><script>alert(2)</script><g id="`;
    const dirtyChars = `ok\u0000\u0007\u000C\uD800end`;

    const assertSafeSvgMarkup = (svg: string) => {
      // Inspect all XML opening tags and attributes outside escaped text content.
      const tags = svg.match(/<[^>]+>/g) ?? [];
      expect(tags.length).toBeGreaterThan(2);
      for (const tag of tags) {
        const lower = tag.toLowerCase();
        expect(lower).not.toMatch(/^<\s*(script|image|foreignobject|iframe|a|use|style|!entity|!doctype)\b/);
        expect(lower).not.toMatch(/\son[a-z]+\s*=/);
        expect(lower).not.toMatch(/\b(?:xlink:)?href\s*=/);
        expect(lower).not.toContain("https://evil.example");
        expect(lower).not.toContain("javascript:");
      }
      expect(svg).not.toContain("<script");
      expect(svg).not.toContain("<image");
      expect(svg).not.toContain("<foreignObject");
      expect(svg).not.toContain("\u0000");
      expect(svg).not.toContain("\u0007");
      expect(svg).not.toContain("\u000C");
    };

    const slideData = {
      format: 1,
      theme: { id: "simple", mode: "light" },
      slides: [{
        id: evilId,
        layout: "blank",
        background: `url(https://evil.example/s.svg)`,
        elements: [{
          id: `el-${evilId}`,
          type: "text",
          x: 40,
          y: 40,
          w: 800,
          h: 200,
          rotation: 0,
          fill: null,
          autoHeight: false,
          style: { font: "body", size: 32, color: "text", align: "left", valign: "top", lineHeight: 1.3, bold: false, italic: false },
          doc: {
            type: "doc",
            content: [{
              type: "paragraph",
              content: [{
                type: "text",
                text: `${xss} ${dirtyChars}`,
                marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
              }],
            }],
          },
        }],
      }],
    };
    const slideSvg = renderSlideSvg(slideData, 1);
    expect(slideSvg).not.toBeNull();
    assertSafeSvgMarkup(slideSvg!.svg);
    await decodeImage(await renderPagePreview(makePage({ kind: "slides", data: slideData }), { slideNumber: 1 }));

    const notePage = makePage({
      kind: "note",
      title: `${xss} ${dirtyChars}`,
      blocks: [
        {
          id: evilId,
          type: "paragraph",
          props: { textColor: `red" onload="x` },
          content: [{ type: "text", text: `${xss} ${dirtyChars}`, styles: {} }],
          children: [],
        },
      ],
    });
    const noteSvg = renderNoteSvg(notePage, 1);
    expect(noteSvg).not.toBeNull();
    assertSafeSvgMarkup(noteSvg!.svg);
    await decodeImage(await renderPagePreview(notePage, {}));
  });

  it("handles pathological note structures (deep nesting, cycles, huge tables, long code) safely", async () => {
    // Deep nesting beyond MAX_DEPTH=8 + cyclic pointer + huge colspan/rowspan table + 1000-line code block.
    const leaf: Record<string, unknown> = {
      id: "deep-leaf",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "Deepest", styles: {} }],
      children: [],
    };
    let nested = leaf;
    for (let d = 0; d < 18; d++) {
      nested = {
        id: `deep-${d}`,
        type: "bulletListItem",
        props: {},
        content: [{ type: "text", text: `Level ${d}`, styles: {} }],
        children: [nested],
      };
    }
    const cyclic: Record<string, unknown> = {
      id: "cyc-1",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "Cyclic parent", styles: {} }],
      children: [],
    };
    (cyclic.children as unknown[]).push(cyclic);

    const hugeTable = {
      id: "huge-tbl",
      type: "table",
      props: {},
      content: {
        type: "tableContent",
        headerRows: 1,
        rows: Array.from({ length: 60 }, (_, r) => ({
          cells: Array.from({ length: 24 }, (_, c) => ({
            type: "tableCell",
            props: r === 0 && c === 0 ? { colspan: 500, rowspan: 500 } : {},
            content: [{ type: "text", text: `R${r}C${c}`, styles: {} }],
          })),
        })),
      },
      children: [],
    };

    const hugeCode = {
      id: "huge-code",
      type: "codeBlock",
      props: { language: "python" },
      content: [{ type: "text", text: Array.from({ length: 1_000 }, (_, i) => `print(${i})`).join("\n"), styles: {} }],
      children: [],
    };

    const page = makePage({ kind: "note", title: "Pathological Note", blocks: [cyclic, nested, hugeTable, hugeCode] });
    await decodeImage(await renderPagePreview(page, {}));
  });

  it("does not pollute globalThis with DOM globals for notes and slides", async () => {
    const before = {
      hasDocument: Object.prototype.hasOwnProperty.call(globalThis, "document"),
      hasWindow: Object.prototype.hasOwnProperty.call(globalThis, "window"),
      hasDOMParser: Object.prototype.hasOwnProperty.call(globalThis, "DOMParser"),
      documentType: typeof (globalThis as Record<string, unknown>).document,
      windowType: typeof (globalThis as Record<string, unknown>).window,
    };

    await decodeImage(await renderPagePreview(makePage({
      kind: "slides",
      data: { format: 1, theme: { id: "simple", mode: "light" }, slides: [{ id: "s1", layout: "blank", elements: [{ id: "e1", type: "shape", shape: "rect", x: 50, y: 50, w: 300, h: 200, rotation: 0, fill: "accent", stroke: null, strokeWidth: 0, dash: "solid", doc: { type: "doc", content: [{ type: "paragraph" }] }, style: { font: "body", size: 32, color: "background", align: "center", valign: "middle", lineHeight: 1.2, bold: false, italic: false } }] }] },
    }), {}));
    await decodeImage(await renderPagePreview(makePage({
      kind: "note",
      blocks: [{ id: "n1", type: "paragraph", props: {}, content: [{ type: "text", text: "Clean global", styles: {} }], children: [] }],
    }), {}));

    expect(Object.prototype.hasOwnProperty.call(globalThis, "document")).toBe(before.hasDocument);
    expect(Object.prototype.hasOwnProperty.call(globalThis, "window")).toBe(before.hasWindow);
    expect(Object.prototype.hasOwnProperty.call(globalThis, "DOMParser")).toBe(before.hasDOMParser);
    expect(typeof (globalThis as Record<string, unknown>).document).toBe(before.documentType);
    expect(typeof (globalThis as Record<string, unknown>).window).toBe(before.windowType);
  });
});
