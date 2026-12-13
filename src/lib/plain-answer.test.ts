import { describe, expect, it } from "vitest";
import { plainAnswerBlocks } from "./plain-answer";

const texts = (markdown: string) => plainAnswerBlocks(markdown).map((block) => `${block.kind}:${block.text}`);

describe("plainAnswerBlocks", () => {
  it("drops block markers but keeps the words and line structure", () => {
    expect(texts("## Steps\n\n1. First\n2. Second\n\n- one\n- two\n  - nested\n\n> quoted\n> text\n\n---\n\nEnd")).toEqual([
      "text:Steps",
      "text:1. First\n2. Second",
      "text:• one\n• two\n  • nested",
      "text:quoted\ntext",
      "text:End",
    ]);
    expect(texts("- [ ] todo\n- [x] done")).toEqual(["text:☐ todo\n☑ done"]);
    expect(texts("Heading\n=======\n\nClosed heading ##")).toEqual(["text:Heading", "text:Closed heading ##"]);
    expect(texts("### Closed ###")).toEqual(["text:Closed"]);
  });

  it("drops inline markers, link targets and escapes, but not the text inside code spans", () => {
    expect(texts("Some **bold**, __strong__, *em*, _em_, ~~gone~~ and `**raw**` text.")).toEqual([
      "text:Some bold, strong, em, em, gone and **raw** text.",
    ]);
    expect(texts("See [the docs](https://example.com/a?b=c) and ![chart](/api/attachments/a1/image) or <https://x.example>.")).toEqual([
      "text:See the docs and chart or https://x.example.",
    ]);
    expect(texts("snake_case_name and 2*3*4 and \\*literal\\* and [@Page](page:abc123)")).toEqual([
      "text:snake_case_name and 2*3*4 and *literal* and @Page",
    ]);
  });

  it("keeps code blocks verbatim as code", () => {
    expect(texts("Before\n\n```python\ndef f():\n\n    return **1**\n```\n\nAfter")).toEqual([
      "text:Before",
      "code:def f():\n\n    return **1**",
      "text:After",
    ]);
    // 閉じていない囲みは最後までコード（生成途中の回答）。
    expect(texts("~~~\nopen")).toEqual(["code:open"]);
  });

  it("turns tables into rows of cells without the grid", () => {
    expect(texts("| a | b |\n|---|:--:|\n| 1 | **2** |")).toEqual(["text:a · b\n1 · 2"]);
  });

  it("never shows what the full renderer hides (HTML, comments, link definitions)", () => {
    const hidden = texts([
      "Visible <span>inline</span> text<!-- secret comment -->",
      "<div>\nsecret html block\n</div>",
      "<!--\nmulti-line secret\n-->",
      "<script>secret()</script>",
      "[ref]: https://secret.example/token",
      "Last [ref] word",
    ].join("\n\n"));
    expect(hidden).toEqual(["text:Visible inline text", "text:Last ref word"]);
    expect(hidden.join("\n")).not.toMatch(/secret/);
    // タグだけの行で始まるまとまりは HTML ブロック（出さない）。文が続く行は段落で、タグだけ外す。
    expect(texts("<span>\nsecret\n\n<b>Note</b>: shown\n\n<DIV class=\"x\">secret</DIV>\n\n<br>\nsecret")).toEqual(["text:Note: shown"]);
    // 定義の無い [ ] は Markdown でもただの文字。
    expect(texts("Array [0] and [1]")).toEqual(["text:Array [0] and [1]"]);
  });

  it("keeps math as written (the full renderer shows the source until KaTeX loads, too)", () => {
    expect(texts("Inline $x^2$ and\n\n$$\n\\frac{a}{b}\n$$")).toEqual(["text:Inline $x^2$ and", "text:$$\n\\frac{a}{b}\n$$"]);
  });

  it("returns nothing for blank content", () => {
    expect(plainAnswerBlocks(" \n\n ")).toEqual([]);
  });
});
