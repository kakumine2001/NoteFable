import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { describe, expect, it } from "vitest";
import { createMarkdownBlockSplitter, splitMarkdownBlocks, type MarkdownBlockSplit } from "./markdown-blocks";

const plainPlugins = { remarkPlugins: [remarkGfm] };
const mathPlugins = {
  remarkPlugins: [remarkGfm, [remarkMath, { singleDollarTextMath: true }]],
  rehypePlugins: [[rehypeKatex, { throwOnError: false, strict: false, errorColor: "currentColor" }]],
};

function render(text: string, math: boolean) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- プラグインの組の型は react-markdown の Options に合わせる
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { ...(math ? mathPlugins : plainPlugins), skipHtml: true } as any, text));
  // サーバー描画だけが画像の先読み（<link rel="preload">）を先頭へ集める。ブラウザの描画には出ないので比べない。
  return html.replace(/<link rel="preload"[^>]*\/>/g, "");
}

// 分けて描いたもの（ブロックの間は、全体を描いたときと同じく改行 1 つ）が、全体を一度に描いたものと同じか。
function expectSameRender(text: string, math: boolean, split = splitMarkdownBlocks(text, { math })) {
  expect(split.blocks.join("")).toBe(text);
  expect(split.blocks.map((block) => render(block, math)).join("\n")).toBe(render(text, math));
}

function blocksOf(text: string, math = false) {
  return splitMarkdownBlocks(text, { math }).blocks;
}

// 期待するブロックを「中身ごと」に書き、間の空行は次のブロックの頭へ移す（splitMarkdownBlocks の決まり）。
function withBlankLinesMoved(blocks: string[]) {
  const moved = [...blocks];
  for (let index = 0; index < moved.length - 1; index++) {
    const blankLines = /\n((?:[ \t]*\n)+)$/.exec(moved[index])?.[1];
    if (!blankLines) continue;
    moved[index] = moved[index].slice(0, -blankLines.length);
    moved[index + 1] = blankLines + moved[index + 1];
  }
  return moved;
}

// 決まった並びの乱数（テストを毎回同じにする）。
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  "Plain paragraph with *emphasis*, `code` and a [link](https://example.com).",
  "# Heading",
  "Setext heading\n======",
  "- item one\n- item two",
  "- loose one\n\n- loose two",
  "1. first\n2. second\n\n3. third",
  "1. Install:\n   ```bash\n   npm install\n\n   npm test\n   ```\n2. Run it",
  "```js\nconst a = 1;\n\nconst b = 2;\n```",
  "~~~\ncode with ``` inside\n\n~~~",
  "````md\n```\ninner\n```\n\nstill code\n````",
  "```\nunclosed fence\n\nmore",
  "> quote line\n> more quote",
  "> ```\n> quoted code\n\nafter quote",
  "- ```\n  list code\n\n  more list code\n  ```",
  "- ```\n  list code\n```\n\nafter",
  "  ```\n  indented fence\n\nnot code?\n  ```",
  "   ```\n   three\n    ```\n\nstill?\n   ```",
  "    indented code\n\n    more indented",
  "Paragraph\n    lazy indented",
  "| a | b |\n|---|---|\n| 1 | 2 |",
  "$$\nx^2\n\ny^2\n$$",
  "Inline $a+b$ and $$c$$ math",
  "$$x = 1$$",
  "$$ meta\n\\frac{1}{2}\n$$",
  "<div>\nhtml block\n\n</div>",
  "<!--\ncomment\n\n-->",
  "<pre>\npre\n\ntext\n</pre>",
  "Reference [link][r] and note[^1].",
  "***",
  "- - -",
  "Text\n```\nfence interrupts paragraph\n\nx\n```",
  "* star item\n\n  continued paragraph",
  "10. ten\n\n    nested code?",
  "\tTabbed line",
  "- a\n  - b\n\n    ```\n    deep\n\n    code\n    ```",
  "``inline `` code``",
  "Line with trailing spaces  \nhard break",
  "<https://autolink.example>",
  "![image](https://e.example/x.png)",
  "- [x] task\n- [ ] open",
  "+ plus\n\n+ plus again",
  "1) paren\n\n2) paren",
  "Term with $5 and $10 prices",
  "```\n$$\n```",
  "$$\n```\n$$",
  "> a\n>\n> b",
  "  - indented item\n\n  more",
];

const SEPARATORS = ["\n", "\n\n", "\n\n\n", "\n \n", "\n\t\n"];

function makeDocument(next: () => number) {
  const count = 2 + Math.floor(next() * 6);
  let text = "";
  for (let index = 0; index < count; index++) {
    if (index) text += SEPARATORS[Math.floor(next() * SEPARATORS.length)];
    text += FRAGMENTS[Math.floor(next() * FRAGMENTS.length)];
  }
  return next() < 0.5 ? text : `${text}\n`;
}

// 描画して比べる数が多いので、全体のテストを並べて走らせても時間切れにならないよう余裕を持たせる。
const FUZZ_TIMEOUT_MS = 60_000;

describe("splitMarkdownBlocks", () => {
  it("splits paragraphs and headings at blank lines, starting each later block with the blank lines before it", () => {
    expect(blocksOf("# Title\n\nFirst paragraph.\n\n\nSecond paragraph.")).toEqual(withBlankLinesMoved(["# Title\n\n", "First paragraph.\n\n\n", "Second paragraph."]));
    expect(blocksOf("one\ntwo\n\nthree\n")).toEqual(withBlankLinesMoved(["one\ntwo\n\n", "three\n"]));
    expect(blocksOf("a\n\n\nb")).toEqual(["a\n", "\n\nb"]);
  });

  it("returns a single block for text without a safe boundary", () => {
    expect(blocksOf("")).toEqual([""]);
    expect(blocksOf("just one paragraph")).toEqual(["just one paragraph"]);
    expect(blocksOf("\n\nleading blank lines")).toEqual(["\n\nleading blank lines"]);
  });

  it("never splits inside fenced code", () => {
    expect(blocksOf("```py\na = 1\n\nb = 2\n```\n\nafter")).toEqual(withBlankLinesMoved(["```py\na = 1\n\nb = 2\n```\n\n", "after"]));
    expect(blocksOf("~~~\n```\n\ntext\n~~~\n\nafter")).toEqual(withBlankLinesMoved(["~~~\n```\n\ntext\n~~~\n\n", "after"]));
    // 開きより短い囲み・後ろに文字のある囲みは閉じではない。
    expect(blocksOf("````\n```\n\nx\n```js\n\ny\n````\n\nz")).toEqual(withBlankLinesMoved(["````\n```\n\nx\n```js\n\ny\n````\n\n", "z"]));
    // 閉じていない囲みは最後まで続く。
    expect(blocksOf("intro\n\n```\ncode\n\nmore\n\nend")).toEqual(withBlankLinesMoved(["intro\n\n", "```\ncode\n\nmore\n\nend"]));
    // ``` の後ろに ` があればインラインのコードで、囲みではない。
    expect(blocksOf("```a`b```\n\nnext")).toEqual(withBlankLinesMoved(["```a`b```\n\n", "next"]));
  });

  it("tracks $$ blocks only when math is rendered", () => {
    const text = "$$\nx\n\ny\n$$\n\nafter";
    expect(blocksOf(text, true)).toEqual(withBlankLinesMoved(["$$\nx\n\ny\n$$\n\n", "after"]));
    expect(blocksOf(text, false)).toEqual(withBlankLinesMoved(["$$\nx\n\n", "y\n$$\n\n", "after"]));
    // 同じ行に閉じの $ があるものは行内の数式。
    expect(blocksOf("$$x$$\n\nnext", true)).toEqual(withBlankLinesMoved(["$$x$$\n\n", "next"]));
  });

  it("keeps lists, list continuations, quotes and indented code together", () => {
    expect(blocksOf("- a\n\n- b")).toEqual(["- a\n\n- b"]);
    expect(blocksOf("1. a\n\n2. b\n\n10. c")).toEqual(["1. a\n\n2. b\n\n10. c"]);
    expect(blocksOf("- a\n\n  continued\n\nafter")).toEqual(withBlankLinesMoved(["- a\n\n  continued\n\n", "after"]));
    expect(blocksOf("> a\n\n> b\n\nafter")).toEqual(withBlankLinesMoved(["> a\n\n> b\n\n", "after"]));
    expect(blocksOf("    code\n\n    more\n\nafter")).toEqual(withBlankLinesMoved(["    code\n\n    more\n\n", "after"]));
    expect(blocksOf("text\n\n\tTabbed")).toEqual(["text\n\n\tTabbed"]);
  });

  it("keeps a list item's fenced code with blank lines in one block", () => {
    const text = "1. Install:\n   ```bash\n   npm install\n\n   npm test\n   ```\n2. Run\n\nDone.";
    expect(blocksOf(text)).toEqual(withBlankLinesMoved(["1. Install:\n   ```bash\n   npm install\n\n   npm test\n   ```\n2. Run\n\n", "Done."]));
  });

  it("stops splitting when an indented fence cannot be closed unambiguously", () => {
    // 字下げした開きより浅い行は、リストの項目の終わりか、いちばん外側の囲みの中身か見分けられない。
    expect(blocksOf("  ```\n  code\nshallower\n\nx\n  ```\n\nafter")).toHaveLength(1);
    // 字下げの無い ``` は、リストの項目を閉じて始まる囲みでも、いちばん外側の囲みとして確かに読める。
    expect(blocksOf("- ```\n  code\n```\n\nx\n\n```\n\nafter")).toEqual(withBlankLinesMoved(["- ```\n  code\n```\n\nx\n\n```\n\n", "after"]));
    expect(blocksOf("a\n\nb\n  ```\n  code\nnot sure\n\nc")).toEqual(withBlankLinesMoved(["a\n\n", "b\n  ```\n  code\nnot sure\n\nc"]));
  });

  it("stops splitting after a raw HTML block", () => {
    expect(blocksOf("a\n\n<!--\n\n-->\n\nb")).toEqual(withBlankLinesMoved(["a\n\n", "<!--\n\n-->\n\nb"]));
    expect(blocksOf("a\n\n<div>\n\nb")).toEqual(withBlankLinesMoved(["a\n\n", "<div>\n\nb"]));
    // 自動リンクは HTML ではない。
    expect(blocksOf("<https://example.com>\n\nb")).toEqual(withBlankLinesMoved(["<https://example.com>\n\n", "b"]));
  });

  it("renders the whole text as one block when it has reference or footnote definitions", () => {
    expect(blocksOf("See [docs][d].\n\nMore.\n\n[d]: https://example.com")).toHaveLength(1);
    expect(blocksOf("Fact[^1].\n\nMore.\n\n[^1]: Source.")).toHaveLength(1);
    expect(blocksOf("x\n\n- [d]: https://example.com\n\ny")).toHaveLength(1);
    expect(blocksOf("x\n\n> [d]: https://example.com\n\ny")).toHaveLength(1);
    // ラベルが 2 行にまたがる定義。
    expect(blocksOf("x\n\n[multi\nline]: https://example.com\n\ny")).toHaveLength(1);
    // 定義の無い参照の書き方は、分けても同じ文字のまま。
    expect(blocksOf("[text][ref] and [^1]\n\nnext")).toEqual(withBlankLinesMoved(["[text][ref] and [^1]\n\n", "next"]));
    // タスクリストやふつうのリンクは定義ではない。
    expect(blocksOf("- [x] done\n\n[link](https://e.example)\n\nnext")).toHaveLength(3);
  });

  it("does not split CRLF text", () => {
    expect(blocksOf("a\r\n\r\nb")).toEqual(["a\r\n\r\nb"]);
  });

  it("renders exactly like the whole text for targeted tricky documents", () => {
    for (const math of [false, true]) {
      for (const fragment of FRAGMENTS) {
        expectSameRender(`Intro.\n\n${fragment}\n\nOutro paragraph.`, math);
        expectSameRender(`${fragment}\n\n${fragment}`, math);
      }
    }
  });

  it("renders exactly like the whole text for random documents", () => {
    const next = random(20261209);
    for (let index = 0; index < 600; index++) {
      const text = makeDocument(next);
      expectSameRender(text, index % 2 === 0);
    }
  }, FUZZ_TIMEOUT_MS);

  it("renders every streamed prefix like the whole prefix, and resuming matches a fresh split", () => {
    const next = random(42);
    for (let index = 0; index < 24; index++) {
      const text = makeDocument(next);
      const math = index % 2 === 1;
      let previous: MarkdownBlockSplit | null = null;
      for (let length = 0; length <= text.length; length++) {
        const prefix = text.slice(0, length);
        const resumed = splitMarkdownBlocks(prefix, { math, previous });
        expect(resumed.blocks).toEqual(splitMarkdownBlocks(prefix, { math }).blocks);
        // 最後の 2 つより前のブロックは、伸びても文字が変わらない（描画を使い回せる）。
        if (previous && previous.blocks.length > 2) {
          expect(resumed.blocks.slice(0, previous.blocks.length - 2)).toEqual(previous.blocks.slice(0, -2));
        }
        if (length % 9 === 0 || length === text.length) expectSameRender(prefix, math, resumed);
        previous = resumed;
      }
    }
  }, FUZZ_TIMEOUT_MS);

  it("rescans from scratch when the text is not a continuation", () => {
    const first = splitMarkdownBlocks("a\n\nb\n\nc");
    const changed = splitMarkdownBlocks("x\n\nb\n\nc", { previous: first });
    expect(changed.blocks).toEqual(withBlankLinesMoved(["x\n\n", "b\n\n", "c"]));
    const otherMode = splitMarkdownBlocks("$$\n\n$$\n\nc", { math: true, previous: splitMarkdownBlocks("$$\n\n$$\n\nc") });
    expect(otherMode.blocks).toEqual(withBlankLinesMoved(["$$\n\n$$\n\n", "c"]));
  });

  it("does not reuse a boundary when text after it changed (switching between note revisions)", () => {
    // 前の切れ目より後ろが書き換わると、その切れ目を決めた行（段落の続き・表の行・リストの項目）も変わりうる。
    const cases: [string, string][] = [
      ["X\n\nY\n\nZ\n\nW", "X\n\nY\nmore\n\nZ"],
      ["X\n\n| h |\n|---|\n\nP\n\nQ", "X\n\n| h |\n|---|\n| 1 |\n\nQ"],
      ["X\n\n- a\n\nP\n\nQ", "X\n\n- a\n- b\n\nQ"],
      ["X\n\nY\n\nZ\n\nW", "X\n\nY"],
    ];
    for (const [before, after] of cases) {
      const changed = splitMarkdownBlocks(after, { previous: splitMarkdownBlocks(before) });
      expect(changed).toEqual(splitMarkdownBlocks(after));
      expectSameRender(after, false);
    }
    const split = createMarkdownBlockSplitter();
    split("X\n\nY\n\nZ\n\nW", false);
    expect(split("X\n\nY\nmore\n\nZ", false).blocks).toEqual(splitMarkdownBlocks("X\n\nY\nmore\n\nZ").blocks);
  });

  it("keeps earlier block strings when the last block grows", () => {
    const split = createMarkdownBlockSplitter();
    const first = split("Para one.\n\nPara two", false);
    const second = split("Para one.\n\nPara two continues", false);
    expect(second.blocks[0]).toBe(first.blocks[0]);
    expect(second.blocks[1]).toBe("\nPara two continues");
    expect(split("Para one.\n\nPara two continues", false)).toBe(second);
  });
});
