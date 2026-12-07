import { describe, expect, it } from "vitest";
import { dropsUnwritableFormatting, transferUnwritableMarks, unwritableMarkTypes } from "@/lib/slides/ai-marks";
import type { RichDoc, RichInline, RichMark } from "@/lib/slides/rich-text";

const red = { type: "color" as const, attrs: { color: "#dc2626" } };
const doc = (...paragraphs: unknown[][]): RichDoc => ({ type: "doc", content: paragraphs.map((content) => ({ type: "paragraph", attrs: { align: null }, content })) }) as RichDoc;
const text = (value: string, marks?: RichMark[]): RichInline => (marks ? { type: "text", text: value, marks } : { type: "text", text: value });

describe("slide mark transfer", () => {
  it("keeps color, underline and size on the unchanged start and end of a rewritten paragraph", () => {
    const before = doc([text("Revenue", [red]), text(" grew 1O% "), text("this year", [{ type: "underline" }])]);
    const after = doc([text("Revenue grew 10% this year")]);
    const merged = transferUnwritableMarks(before, after);
    expect(merged.content[0]).toEqual({
      type: "paragraph", attrs: { align: null },
      content: [text("Revenue", [red]), text(" grew 10% "), text("this year", [{ type: "underline" }])],
    });
    expect(dropsUnwritableFormatting([before], [merged])).toBe(false);
  });

  it("colors replaced text when every replaced character was colored", () => {
    const before = doc([text("Total: 1O units", [red])]);
    const merged = transferUnwritableMarks(before, doc([text("Total: 10 units")]));
    expect(merged.content[0]).toEqual({ type: "paragraph", attrs: { align: null }, content: [text("Total: 10 units", [red])] });
  });

  it("matches paragraphs by text when the model inserts a new one, and keeps the paragraph alignment", () => {
    const before: RichDoc = { type: "doc", content: [
      { type: "paragraph", attrs: { align: "center" }, content: [text("First", [{ type: "size", attrs: { size: 60 } }])] },
      { type: "paragraph", attrs: { align: null }, content: [text("Second", [red])] },
    ] };
    const merged = transferUnwritableMarks(before, doc([text("Inserted")], [text("First")], [text("Second")]));
    expect(merged.content.map((block) => block.type === "paragraph" ? block : null)).toEqual([
      { type: "paragraph", attrs: { align: null }, content: [text("Inserted")] },
      { type: "paragraph", attrs: { align: "center" }, content: [text("First", [{ type: "size", attrs: { size: 60 } }])] },
      { type: "paragraph", attrs: { align: null }, content: [text("Second", [red])] },
    ]);
  });

  it("lets the model's own Markdown marks win and keeps list structure", () => {
    const before: RichDoc = { type: "doc", content: [{ type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [text("Point", [{ type: "strong" }, red])] }] }] }] };
    const after: RichDoc = { type: "doc", content: [{ type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [text("Point")] }] }] }] };
    const merged = transferUnwritableMarks(before, after);
    expect(merged).toEqual({ type: "doc", content: [{ type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", attrs: { align: null }, content: [text("Point", [red])] }] }] }] });
  });

  it("keeps heading color and size from new Markdown on the unchanged start of the paragraph", () => {
    const heading: RichMark[] = [{ type: "strong" }, { type: "color", attrs: { color: "heading" } }, { type: "size", attrs: { size: 42 } }];
    const merged = transferUnwritableMarks(doc([text("Q4 Metrics")]), doc([text("Q4 Metrics Overview", heading)]));
    expect(merged.content[0]).toEqual({ type: "paragraph", attrs: { align: null }, content: [text("Q4 Metrics Overview", heading)] });
    // 新しい書式に無い種類だけ元から足す。
    const underlined = transferUnwritableMarks(doc([text("Q4", [{ type: "underline" }, red])]), doc([text("Q4 more", heading)]));
    expect(underlined.content[0]).toEqual({ type: "paragraph", attrs: { align: null }, content: [text("Q4", [...heading, { type: "underline" }]), text(" more", heading)] });
  });

  it("never splits an emoji between two runs", () => {
    const before = doc([text("🎉", [red]), text(" party")]);
    const merged = transferUnwritableMarks(before, doc([text("🎉 parties")]));
    const content = merged.content[0].type === "paragraph" ? merged.content[0].content ?? [] : [];
    expect(content.every((node) => node.type !== "text" || node.text.isWellFormed())).toBe(true);
    expect(content).toEqual([text("🎉", [red]), text(" parties")]);
  });

  it("reports formatting lost only when the formatted text is still there", () => {
    const before = doc([text("Keep", [{ type: "underline" }]), text(" and drop")]);
    expect(dropsUnwritableFormatting([before], [doc([text("Keep and drop")])])).toBe(true);
    expect(dropsUnwritableFormatting([before], [doc([text("Something else")])])).toBe(false);
    expect(unwritableMarkTypes(before)).toEqual(["underline"]);
  });
});
