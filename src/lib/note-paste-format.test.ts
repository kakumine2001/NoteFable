import { describe, expect, it } from "vitest";
import { noteFileUrl } from "./note-file-keys";
import { validateNoteContent } from "./note-document";
import { flattenNoteLevel, normalizeNoteProps, repairDraftFormatting } from "./note-paste-format";

const text = (value: string) => ({ type: "text", text: value, styles: { bold: true } });
const paragraph = (id: string, children: unknown[] = []) => ({ id, type: "paragraph", props: {}, content: [text(id)], children });
const url = noteFileUrl("note-files/user1/00000000-0000-0000-0000-000000000000.png", "screen.png");

describe("note paste and recovery limits", () => {
  it("normalizes the same invalid properties when typing, pasting and restoring a draft", () => {
    expect(normalizeNoteProps("numberedListItem", { start: 0 })).toEqual({ start: 1 });
    const valid = { start: 8 };
    expect(normalizeNoteProps("numberedListItem", valid)).toBe(valid);
    expect(normalizeNoteProps("image", { url, caption: "a\tb", previewWidth: 1 }))
      .toEqual({ url, caption: "a b", previewWidth: 16 });
    expect(normalizeNoteProps("file", { url, name: "a\nb" })).toEqual({ url, name: "a b" });
  });

  it("preserves text, IDs and owned file references when lifting excess indentation", () => {
    const image = { id: "shot", type: "image", props: { url, previewWidth: 640 }, children: [] };
    const root = paragraph("a", [paragraph("b", [image]), paragraph("c")]);
    const flat = flattenNoteLevel(root);
    expect(flat).toEqual([paragraph("a"), paragraph("b"), image, paragraph("c")]);
    expect(root.children).toHaveLength(2);

    let nested = root;
    for (let i = 0; i < 8; i++) nested = paragraph(String(i), [nested]);
    expect(() => validateNoteContent({ title: "", blocks: [nested] })).toThrow("unsupported");
    const recovered = validateNoteContent({ title: "", blocks: repairDraftFormatting([nested]) });
    let level = recovered.blocks;
    for (let i = 0; i < 8; i++) level = level[0].children;
    expect(level).toEqual(flat);
  });

  it("never drops unknown blocks, accepts foreign URLs or repairs broken IDs by discarding content", () => {
    for (const blocks of [
      [{ ...paragraph("p"), type: "unsupported" }],
      [{ id: "shot", type: "image", props: { url: "https://example.test/image.png" }, children: [] }],
      [paragraph("p"), paragraph("p")],
    ]) {
      expect(() => validateNoteContent({ title: "", blocks: repairDraftFormatting(blocks) })).toThrow("unsupported");
    }
  });
});
