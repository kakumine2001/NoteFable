import { describe, expect, it } from "vitest";
import { LOCALES } from "@/lib/i18n/locale";
import { loadMessages } from "@/lib/i18n/messages/load";
import { createTranslator } from "@/lib/i18n/translate";
import { markdownToBlocks } from "@/lib/note-markdown";
import { applyPageEdits } from "@/lib/page-edit";
import { slideMediaRemoval } from "@/lib/slides/ai-edit";
import { createImageElement, createWhiteboardElement } from "@/lib/slides/factory";
import { describeDrawingChange, describeDrawingSummary } from "./change-text";

describe.each(LOCALES)("generated edit descriptions in %s", locale => {
  it("localizes new operation labels and leaves literal user text alone", async () => {
    const messages = await loadMessages(locale);
    const t = createTranslator(messages);
    if (locale !== "en") {
      for (const label of ["Circle", "Square", "Merge cells", "Split cell", "Underline", "Text color", "Linked page"]) {
        expect(messages[label]).toBeTruthy();
      }
    }
    expect(describeDrawingSummary("- circle: Copy", t)).toBe(`- ${t("Circle")} · Copy`);
    expect(describeDrawingChange({ op: "add", block: 0, target: { type: "elements", count: 1, name: "square" }, after: "square: (empty)" }, t))
      .toMatchObject({ target: { name: t("Square") } });
    const { changes } = applyPageEdits(markdownToBlocks("Copy\n| A | B |\n| --- | --- |\n| 1 | 2 |"), [
      { op: "edit_inline", block: 1, match: "Copy", textColor: "red", addStyles: ["underline"] },
      { op: "edit_table", block: 2, action: "merge_cells", row: 1, col: 1, endRow: 1, endCol: 2 },
    ], t);
    expect(changes[0].after).toContain("Copy");
    expect(changes[0].after).toContain(t("Underline"));
    expect(changes[0].after).toContain(t("Text color"));
    expect(changes[0].after).toContain(t("Red"));
    expect(changes[1].after).toContain(t("Merge cells"));
    const image = createImageElement("/img", 100, 100);
    const pending = { ...createImageElement("", 100, 100), pendingImagePrompt: "Private generation prompt" };
    const frame = createWhiteboardElement({ pageId: "board", frameId: "a", frameName: "Example", src: "/file", width: 100, height: 100 });
    const removed = slideMediaRemoval([image, frame, pending], t);
    for (const key of ["Remove", "Image", "Whiteboard frame", "Image description"]) {
      if (locale !== "en") expect(messages[key]).toBeTruthy();
      expect(removed).toContain(t(key));
    }
    expect(removed).not.toContain("Private generation prompt");
    const kept = new Map([image, frame, pending].map(element => [element.id, element] as const));
    expect(slideMediaRemoval([image, frame, pending], t, kept)).toBe("");
  });
});
