import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveExportFile } from "@/lib/export-file";
import { exportDeckFiles, exportFileBase, notesPageEnd, type SlideCapture } from "./export-files";
import { createImageElement, createShapeElement, createTextElement } from "./factory";
import { createSlide } from "./layouts";
import { DEFAULT_THEME, type Deck } from "./model";
import { richDocFromText } from "./rich-text";

vi.mock("@/lib/export-file", () => ({ saveExportFile: vi.fn(async () => "download") }));

function capture(): SlideCapture {
  return { renderSlide: vi.fn(), renderNotesPage: vi.fn(), done: vi.fn() };
}

const deck = (): Deck => ({ format: 1, theme: DEFAULT_THEME, slides: [createSlide("blank")] });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("raster and notes export", () => {
  it("splits at the first clipped line and keeps every character up to the notes limit", () => {
    const notes = "City🌏東京\n".repeat(2500);
    let remaining = notes;
    const pages: string[] = [];
    while (remaining) {
      const end = notesPageEnd(remaining, (i) => i < (pages.length ? 900 : 5));
      expect(end).toBeGreaterThan(0);
      pages.push(remaining.slice(0, end));
      remaining = remaining.slice(end);
    }
    expect(pages[0]).toBe("City");
    expect(pages.every((page) => page.isWellFormed())).toBe(true);
    expect(pages.join("")).toBe(notes);
    expect(notesPageEnd("", () => false)).toBe(0);
    expect(exportFileBase("x".repeat(119) + "🌏")).toBe("x".repeat(119));
  });

  it.each(["png", "pdf", "pdf-notes"] as const)("aborts %s without saving a broken image", async (format) => {
    const job = capture();
    job.renderSlide = async () => ({ querySelectorAll: () => [{ complete: true, naturalWidth: 0 }] }) as unknown as HTMLElement;
    await expect(exportDeckFiles(deck(), "Tokyo", format, job)).rejects.toThrow("Slide image unavailable");
    expect(saveExportFile).not.toHaveBeenCalled();
    expect(job.done).toHaveBeenCalledOnce();
  });
});

describe("PowerPoint export", () => {
  it("preserves explicit breaks, text insets, shape geometry, notes and hidden slides in the actual archive", async () => {
    const data = deck();
    const box = createTextElement();
    box.opacity = 0.6;
    box.doc.content = [{ type: "paragraph", content: [
      { type: "hard_break" }, { type: "text", text: "Alpha" }, { type: "hard_break" }, { type: "hard_break" },
      { type: "text", text: "Beta" }, { type: "hard_break" },
    ] }];
    const shape = { ...createShapeElement("ellipse"), doc: richDocFromText("Disc") };
    data.slides[0].elements = [box, shape];
    data.slides[0].notes = "A & B\n備考";
    data.slides.push({ ...createSlide("title", { title: "Private" }), hidden: true });

    const job = capture();
    await exportDeckFiles(data, "Tokyo", "pptx", job);
    expect(job.done).toHaveBeenCalledOnce();
    const [blob, name] = vi.mocked(saveExportFile).mock.calls[0];
    expect(name).toBe("Tokyo.pptx");
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    const xml = await zip.file("ppt/slides/slide1.xml")!.async("string");
    const [text, ellipse] = xml.match(/<p:sp>[\s\S]*?<\/p:sp>/g)!;
    expect(text.match(/<a:br\/>/g)).toHaveLength(4);
    expect(text).toContain('<a:alpha val="60000"');
    expect(text).toContain('lIns="91440"');
    expect(text).toContain('rIns="91440"');
    expect(text).toContain('tIns="45720"');
    expect(text).toContain('bIns="45720"');
    expect(ellipse).toContain('prst="ellipse"');
    expect(ellipse).not.toContain('txBox="1"');
    expect(ellipse).toContain(">Disc<");
    expect(await zip.file("ppt/slides/slide2.xml")!.async("string")).toContain('show="0"');
    expect(await zip.file("ppt/notesSlides/notesSlide1.xml")!.async("string")).toMatch(/A &amp; B\r?\n備考/);
  });

  it("omits the default empty caption but keeps a populated caption", async () => {
    const data = deck();
    data.slides = [createSlide("fullImage"), createSlide("fullImage", { caption: "Caption" })];
    await exportDeckFiles(data, "Tokyo", "pptx", capture());
    const [blob] = vi.mocked(saveExportFile).mock.calls[0];
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    expect(await zip.file("ppt/slides/slide1.xml")!.async("string")).not.toContain("<p:sp>");
    expect(await zip.file("ppt/slides/slide2.xml")!.async("string")).toContain(">Caption<");
  });

  it("does not silently save an incomplete deck when an embedded image cannot be fetched", async () => {
    const data = deck();
    data.slides[0].elements = [createImageElement("/api/pages/files?key=missing", 200, 120)];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    const job = capture();
    await expect(exportDeckFiles(data, "Tokyo", "pptx", job)).rejects.toThrow();
    expect(saveExportFile).not.toHaveBeenCalled();
    expect(job.done).toHaveBeenCalledOnce();
  });
});
