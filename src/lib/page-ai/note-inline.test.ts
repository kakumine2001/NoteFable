import { describe, expect, it } from "vitest";
import { validateNoteContent } from "@/lib/note-document";
import { applyInlineEdit, parseInlineMarkdown, validateInlineEditSpec, type InlineEditSpec } from "@/lib/page-ai/note-inline";
import { PageEditError } from "@/lib/page-ai/note-schema";

const baseSpec = (overrides: Partial<InlineEditSpec> = {}): InlineEditSpec => ({
  match: null,
  occurrence: null,
  addStyles: [],
  removeStyles: [],
  textColor: null,
  backgroundColor: null,
  link: null,
  markdown: null,
  ...overrides,
});

const validateInlineBlock = (content: unknown) =>
  validateNoteContent({
    title: "Test",
    blocks: [{ id: "b1", type: "paragraph", props: {}, content, children: [] }],
  });

describe("parseInlineMarkdown", () => {
  it("parses inline formatting, links, math, mentions, escapes, and block-prefix-like text safely", () => {
    expect(parseInlineMarkdown("")).toEqual([]);
    expect(parseInlineMarkdown("**bold** *italic* `code` ~~del~~")).toEqual([
      { type: "text", text: "bold", styles: { bold: true } },
      { type: "text", text: " ", styles: {} },
      { type: "text", text: "italic", styles: { italic: true } },
      { type: "text", text: " ", styles: {} },
      { type: "text", text: "code", styles: { code: true } },
      { type: "text", text: " ", styles: {} },
      { type: "text", text: "del", styles: { strike: true } },
    ]);
    // Block prefixes such as #, -, |, >, --- stay literal inline text.
    expect(parseInlineMarkdown("# not heading")).toEqual([{ type: "text", text: "# not heading", styles: {} }]);
    expect(parseInlineMarkdown("| pipe | text")).toEqual([{ type: "text", text: "| pipe | text", styles: {} }]);
    expect(parseInlineMarkdown("   padded   ")).toEqual([{ type: "text", text: "   padded   ", styles: {} }]);
    // Math and mentions work cleanly.
    expect(parseInlineMarkdown("See $x^2$ and [@Plan](page:p1) on [@2026-12-15](date:2026-12-15)")).toEqual([
      { type: "text", text: "See ", styles: {} },
      { type: "mathInline", props: { latex: "x^2" } },
      { type: "text", text: " and ", styles: {} },
      { type: "mention", props: { kind: "page", pageId: "p1", title: "Plan", date: "" } },
      { type: "text", text: " on ", styles: {} },
      { type: "mention", props: { kind: "date", pageId: "", title: "", date: "2026-12-15" } },
    ]);
    // Soft line breaks are preserved as newline text nodes.
    expect(parseInlineMarkdown("line 1\n**line 2**")).toEqual([
      { type: "text", text: "line 1\n", styles: {} },
      { type: "text", text: "line 2", styles: { bold: true } },
    ]);
    // Unsafe link protocols are never turned into link nodes.
    const unsafe = parseInlineMarkdown("[click](javascript:alert(1))");
    expect(unsafe.every((n) => n.type === "text")).toBe(true);
    expect(() => validateInlineBlock(unsafe)).not.toThrow();
  });
});

describe("applyInlineEdit", () => {
  it("retains editor-valid colors that are not new tool choices", () => {
    const content = [
      { type: "text", text: "untouched", styles: { textColor: "teal", backgroundColor: "mint" } },
      { type: "text", text: " change", styles: {} },
    ];
    validateInlineBlock(content);
    const edited = applyInlineEdit(content, baseSpec({ match: "change", addStyles: ["italic"] }), "paragraph");
    expect(edited[0]).toEqual(content[0]);
    expect(() => validateInlineEditSpec(baseSpec({ textColor: "teal" as never }), "paragraph")).toThrow("textColor");
  });

  it("changes many matches in one pass and rejects a replacement larger than the note can store", () => {
    const input = [{ type: "text", text: "ab".repeat(30_000), styles: { underline: true } }];
    const edited = applyInlineEdit(input, baseSpec({ match: "a", occurrence: 0, markdown: "✅" }), "b1");
    expect(edited).toEqual([{ type: "text", text: "✅b".repeat(30_000), styles: { underline: true } }]);
    expect(() => applyInlineEdit(input, baseSpec({ match: "b", occurrence: 0, markdown: "x".repeat(20_000) }), "b1")).toThrow(/size limit/);
    expect(() => applyInlineEdit(input, baseSpec({ match: "", occurrence: 0, markdown: "abc" }), "b1")).toThrow(/non-empty/);
  });

  it("applies and removes inline styles and colors on targeted substrings without touching other spans", () => {
    const initial = [
      { type: "text", text: "Important ", styles: { textColor: "red" } },
      { type: "text", text: "deadline: May 5", styles: {} },
    ];
    const step1 = applyInlineEdit(
      initial,
      baseSpec({ match: "deadline", addStyles: ["bold", "underline"], backgroundColor: "yellow" }),
      "block 1",
    );
    expect(step1).toEqual([
      { type: "text", text: "Important ", styles: { textColor: "red" } },
      { type: "text", text: "deadline", styles: { bold: true, underline: true, backgroundColor: "yellow" } },
      { type: "text", text: ": May 5", styles: {} },
    ]);

    // Clearing a color via "default" and removing a single style preserves the rest.
    const step2 = applyInlineEdit(
      step1,
      baseSpec({ match: "deadline", removeStyles: ["bold"], backgroundColor: "default" }),
      "block 1",
    );
    expect(step2).toEqual([
      { type: "text", text: "Important ", styles: { textColor: "red" } },
      { type: "text", text: "deadline", styles: { underline: true } },
      { type: "text", text: ": May 5", styles: {} },
    ]);
    expect(() => validateInlineBlock(step2)).not.toThrow();
  });

  it("handles whole-block formatting and skips atomic math/mention nodes cleanly", () => {
    const initial = [
      { type: "text", text: "Formula ", styles: {} },
      { type: "mathInline", props: { latex: "a+b" } },
      { type: "text", text: " for ", styles: {} },
      { type: "mention", props: { kind: "date", pageId: "", title: "", date: "2026-12-15" } },
    ];
    const styled = applyInlineEdit(
      initial,
      baseSpec({ addStyles: ["underline"], textColor: "blue" }),
      "block 1",
    );
    expect(styled).toEqual([
      { type: "text", text: "Formula ", styles: { underline: true, textColor: "blue" } },
      { type: "mathInline", props: { latex: "a+b" } },
      { type: "text", text: " for ", styles: { underline: true, textColor: "blue" } },
      { type: "mention", props: { kind: "date", pageId: "", title: "", date: "2026-12-15" } },
    ]);
    expect(() => validateInlineBlock(styled)).not.toThrow();
  });

  it("handles unique, indexed, and all-occurrence matching (including length-changing replacement)", () => {
    const initial = [{ type: "text", text: "foo bar foo baz foo", styles: { underline: true } }];

    // Ambiguous match without occurrence fails with actionable count.
    expect(() => applyInlineEdit(initial, baseSpec({ match: "foo", addStyles: ["bold"] }), "block 1"))
      .toThrow(/appears 3 times.*occurrence \(1-3\) or 0/);

    // Out-of-range occurrence fails cleanly.
    expect(() => applyInlineEdit(initial, baseSpec({ match: "foo", occurrence: 4, addStyles: ["bold"] }), "block 1"))
      .toThrow(/out of range/);

    // Specific occurrence hits only that instance.
    const second = applyInlineEdit(initial, baseSpec({ match: "foo", occurrence: 2, textColor: "green" }), "block 1");
    expect(second).toEqual([
      { type: "text", text: "foo bar ", styles: { underline: true } },
      { type: "text", text: "foo", styles: { underline: true, textColor: "green" } },
      { type: "text", text: " baz foo", styles: { underline: true } },
    ]);

    // occurrence: 0 replaces every instance right-to-left while preserving underline.
    const allReplaced = applyInlineEdit(initial, baseSpec({ match: "foo", occurrence: 0, markdown: "FOOBAR" }), "block 1");
    expect(allReplaced).toEqual([{ type: "text", text: "FOOBAR bar FOOBAR baz FOOBAR", styles: { underline: true } }]);
    expect(() => validateInlineBlock(allReplaced)).not.toThrow();
  });

  it("sets, updates, styles inside, and removes links non-destructively without nesting links", () => {
    const initial = [{ type: "text", text: "Read OpenAI docs now", styles: { textColor: "purple" } }];
    const linked = applyInlineEdit(
      initial,
      baseSpec({ match: "OpenAI docs", link: "https://platform.openai.com", addStyles: ["bold"] }),
      "block 1",
    );
    expect(linked).toEqual([
      { type: "text", text: "Read ", styles: { textColor: "purple" } },
      { type: "link", href: "https://platform.openai.com", content: [{ type: "text", text: "OpenAI docs", styles: { bold: true, textColor: "purple" } }] },
      { type: "text", text: " now", styles: { textColor: "purple" } },
    ]);

    // Styling one word inside a link keeps a single link node.
    const innerStyled = applyInlineEdit(
      linked,
      baseSpec({ match: "docs", addStyles: ["underline"] }),
      "block 1",
    );
    expect(innerStyled).toEqual([
      { type: "text", text: "Read ", styles: { textColor: "purple" } },
      {
        type: "link",
        href: "https://platform.openai.com",
        content: [
          { type: "text", text: "OpenAI ", styles: { bold: true, textColor: "purple" } },
          { type: "text", text: "docs", styles: { bold: true, underline: true, textColor: "purple" } },
        ],
      },
      { type: "text", text: " now", styles: { textColor: "purple" } },
    ]);

    // Unlinking a middle word splits the link cleanly while preserving styles.
    const partialUnlink = applyInlineEdit(
      innerStyled,
      baseSpec({ match: "docs", link: "" }),
      "block 1",
    );
    expect(partialUnlink).toEqual([
      { type: "text", text: "Read ", styles: { textColor: "purple" } },
      { type: "link", href: "https://platform.openai.com", content: [{ type: "text", text: "OpenAI ", styles: { bold: true, textColor: "purple" } }] },
      { type: "text", text: "docs", styles: { bold: true, underline: true, textColor: "purple" } },
      { type: "text", text: " now", styles: { textColor: "purple" } },
    ]);

    // Replacing text inside a link inherits the link and styles; replacing with a new link never nests.
    const replacedInLink = applyInlineEdit(
      linked,
      baseSpec({ match: "OpenAI", markdown: "API" }),
      "block 1",
    );
    expect(replacedInLink[1]).toEqual({
      type: "link",
      href: "https://platform.openai.com",
      content: [{ type: "text", text: "API docs", styles: { bold: true, textColor: "purple" } }],
    });

    const swappedLink = applyInlineEdit(
      linked,
      baseSpec({ match: "OpenAI", markdown: "[Guide](https://example.com)" }),
      "block 1",
    );
    expect(() => validateInlineBlock(swappedLink)).not.toThrow();
    expect(swappedLink).toEqual([
      { type: "text", text: "Read ", styles: { textColor: "purple" } },
      { type: "link", href: "https://example.com", content: [{ type: "text", text: "Guide", styles: { bold: true, textColor: "purple" } }] },
      { type: "link", href: "https://platform.openai.com", content: [{ type: "text", text: " docs", styles: { bold: true, textColor: "purple" } }] },
      { type: "text", text: " now", styles: { textColor: "purple" } },
    ]);
  });

  it("converts text to inline math, reverts inline math to plain text, and guards atomic nodes from partial matches and links", () => {
    const textBlock = [{ type: "text", text: "Energy E=mc^2 matters", styles: { textColor: "blue" } }];
    const withMath = applyInlineEdit(textBlock, baseSpec({ match: "E=mc^2", markdown: "$E=mc^2$" }), "block 1");
    expect(withMath).toEqual([
      { type: "text", text: "Energy ", styles: { textColor: "blue" } },
      { type: "mathInline", props: { latex: "E=mc^2" } },
      { type: "text", text: " matters", styles: { textColor: "blue" } },
    ]);

    // Partial match inside $E=mc^2$ is rejected with a clear hint.
    expect(() => applyInlineEdit(withMath, baseSpec({ match: "mc^2", addStyles: ["bold"] }), "block 1"))
      .toThrow(/overlaps part of an inline equation or mention/);

    // Attempting to put a link over an inline equation is rejected.
    expect(() => applyInlineEdit(withMath, baseSpec({ match: "$E=mc^2$", link: "https://example.com" }), "block 1"))
      .toThrow(/Links cannot contain inline equations or mentions/);

    // Matching the full $E=mc^2$ reverts it back to plain text cleanly.
    const reverted = applyInlineEdit(withMath, baseSpec({ match: "$E=mc^2$", markdown: "E=mc^2" }), "block 1");
    expect(reverted).toEqual([
      { type: "text", text: "Energy ", styles: { textColor: "blue" } },
      { type: "text", text: "E=mc^2", styles: {} },
      { type: "text", text: " matters", styles: { textColor: "blue" } },
    ]);

    // Deleting a matched phrase with markdown: "" preserves surrounding styles.
    const deleted = applyInlineEdit(textBlock, baseSpec({ match: " E=mc^2", markdown: "" }), "block 1");
    expect(deleted).toEqual([{ type: "text", text: "Energy matters", styles: { textColor: "blue" } }]);
    expect(() => validateInlineBlock(reverted)).not.toThrow();
    expect(() => validateInlineBlock(deleted)).not.toThrow();
  });

  it("rejects invalid inline edit specs and unsafe links", () => {
    expect(() => validateInlineEditSpec(baseSpec(), "edits[0]")).toThrow(PageEditError);
    expect(() => validateInlineEditSpec(baseSpec({ addStyles: ["bold"], removeStyles: ["bold"] }), "edits[0]")).toThrow(/both add and remove/);
    expect(() => validateInlineEditSpec(baseSpec({ link: "javascript:alert(1)" }), "edits[0]")).toThrow(/http, https, mailto or tel/);
    expect(() => validateInlineEditSpec(baseSpec({ link: "data:text/html,x" }), "edits[0]")).toThrow(/http, https, mailto or tel/);
    expect(() => validateInlineEditSpec(baseSpec({ match: "", addStyles: ["bold"] }), "edits[0]")).toThrow(/non-empty string/);
    expect(() => validateInlineEditSpec(baseSpec({ match: null, occurrence: 1, addStyles: ["bold"] }), "edits[0]")).toThrow(/only be used when match/);
    expect(() => validateInlineEditSpec(baseSpec({ match: "x", occurrence: -1, addStyles: ["bold"] }), "edits[0]")).toThrow(/0 \(all matches\) or a positive integer/);

    // Styling an empty block without markdown fails cleanly.
    expect(() => applyInlineEdit([], baseSpec({ addStyles: ["bold"] }), "block 1")).toThrow(/no text to format/);
    // Populating an empty block with markdown + style works.
    const populated = applyInlineEdit([], baseSpec({ markdown: "Hello", addStyles: ["underline"], textColor: "orange" }), "block 1");
    expect(populated).toEqual([{ type: "text", text: "Hello", styles: { underline: true, textColor: "orange" } }]);
  });
});
