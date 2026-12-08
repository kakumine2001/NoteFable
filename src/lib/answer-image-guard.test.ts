import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { describe, expect, it } from "vitest";
import { prepareMath } from "@/lib/math-markdown";
import { AnswerImageGuard, isAllowedAnswerImageUrl, rewriteAnswerImages } from "./answer-image-guard";

// 1 文字ずつ流したとき、あらゆる 2 分割で流したとき、乱数で何か所にも切って流したときの結果。
// どれも一度に流したときと同じでなければならない。
function streamed(text: string) {
  const outputs = new Set<string>();
  const run = (pieces: string[]) => {
    const guard = new AnswerImageGuard();
    outputs.add(pieces.map((piece) => guard.push(piece)).join("") + guard.finish());
  };
  run([...text]);
  for (let cut = 0; cut <= text.length; cut += 1) run([text.slice(0, cut), text.slice(cut)]);
  // 決まった種の乱数（毎回同じ切り方になる）。
  let seed = text.length + 1;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let n = 0; n < 20; n += 1) {
    const cuts = Array.from({ length: 1 + Math.floor(random() * 8) }, () => Math.floor(random() * (text.length + 1))).sort((a, b) => a - b);
    run([0, ...cuts].map((start, index) => text.slice(start, [...cuts, text.length][index])));
  }
  return [...outputs];
}

describe("AnswerImageGuard", () => {
  it.each([
    ["![secret](https://evil.example/p.png?d=SALARY)", "[secret](https://evil.example/p.png?d=SALARY)"],
    ["Look: ![ ](//evil.example/q.png) done", "Look: [ ](//evil.example/q.png) done"],
    ["![logo][r]\n\n[r]: https://evil.example/ref.png?d=X", "[logo][r]\n\n[r]: https://evil.example/ref.png?d=X"],
    ["![logo]", "[logo]"],
    ['![a](<https://evil.example/x y.png> "t")', '[a](<https://evil.example/x y.png> "t")'],
    ["![nested ![x](https://e.example/a)](https://e.example/b)", "[nested [x](https://e.example/a)](https://e.example/b)"],
    ["![a `b`](https://evil.example/c)", "[a `b`](https://evil.example/c)"],
  ])("turns remote images into links at every stream boundary: %s", (text, expected) => {
    expect(streamed(text)).toEqual([expected]);
  });

  it.each([
    "![chart](/api/attachments/abc/image)",
    '![chart](/api/proposals/p1/image?change=0&side=after "preview")',
    "![x](/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png&name=ai-image.png)",
  ])("keeps the app's own read-only images: %s", (text) => {
    expect(streamed(text)).toEqual([text]);
  });

  it.each([
    "![x](data:image/png;base64,AAAA)",
    "![x](blob:https://notefable.app/1234)",
    "![x](/api/auth/apple/start)",
    "![x](/api/search?q=secret)",
    // ( の中の改行や、スペース・タブ以外の空白（Markdown では宛先の一部になる）を挟んだものは、許す画像と見なさない。
    "![x](/api/attachments/abc/image\n)",
    "![x]( /api/attachments/abc/image)",
    '![x](/api/attachments/abc/image "t")',
  ])("rewrites data, blob and other app routes: %s", (text) => {
    expect(streamed(text)).toEqual([text.slice(1)]);
  });

  // Markdown（GFM と数式）が実際に描く画像。書き換えたあとの本文に、外のサイトの画像が 1 つも残らないこと。
  function renderedImages(markdown: string) {
    return [false, true].flatMap((math) => {
      const html = renderToStaticMarkup(createElement(
        ReactMarkdown,
        { remarkPlugins: math ? [remarkGfm, remarkMath] : [remarkGfm], skipHtml: true },
        math ? prepareMath(markdown).text : markdown,
      ));
      return [...html.matchAll(/<img[^>]*src="([^"]*)"/g)].map((match) => match[1]);
    });
  }

  it.each([
    ["an escaped ] in the alt text", "![a\\](/api/attachments/x/image)](https://evil.example/p.png?d=S)"],
    ["a line that looks like HTML before a comment", "<x> text\n<!-- a\n\n```\n-->\n![x](https://evil.example/p)\n```"],
    ["a closing fence that is not one", "```\nx\n      ```\n```\n![x](https://evil.example/p)\n```"],
    ["an indented opening fence", " ```\nx\n```\n![x](https://evil.example/p)\n```"],
    ["a single-line $$ block", "$$x$$\n```\n$$\n![x](https://evil.example/a)\n```\n![x](https://evil.example/p)\n```"],
    ["a blank-looking line with a no-break space", "<div>\n \n```\n</div>\n\n![x](https://evil.example/p)\n```"],
    ["\\( math around a backtick", "\\(a`b\\) ![i](https://evil.example/p) `"],
    ["an autolink around a backtick", "see https://a.example/`x ![i](https://evil.example/p) `"],
    ["a code span split by a table pipe", "`a|b` ![i](https://evil.example/p) `c`"],
    ["a code span over two lines", "`a\nb` ![i](https://evil.example/p) `c`"],
    ["carriage returns", "```\ncode\r```\r![x](https://evil.example/p)\n```\n"],
  ])("does not let the parser disagree with Markdown: %s", (_name, text) => {
    const outputs = streamed(text);
    expect(outputs).toHaveLength(1);
    expect(renderedImages(outputs[0]).filter((src) => src.includes("evil"))).toEqual([]);
  });

  // リンクの宛先・題・参照のラベル・脚注のラベルは、中のバッククォートをインラインコードより先に取る。
  // 長い行（4,096 文字を超える）は、流し方しだいで途中までしか見えない。どれも、Markdown が実際に描く外の画像を残さないこと。
  const evil = "![i](https://evil.example/p.png)";
  it.each([
    ["a backtick in a link destination", `[a](/x\`y) ${evil} \``],
    ["a backtick in a double-quoted link title", `[a](/x "\`") ${evil} \``],
    ["a backtick in a single-quoted link title", `[a](/x '\`') ${evil} \``],
    ["a backtick in a parenthesized link title", `[a](/x (\`)) ${evil} \``],
    ["a link destination on the next line", `[a](\n/x\`y) ${evil} \``],
    ["a link title on the next line", `[a](/x\n"\`") ${evil} \``],
    ["a rewritten image with a backtick in the title", `![a](/api/attachments/x/image "\`") ${evil} \``],
    ["a backtick in a defined reference label", `[a][b\`c] ${evil} \`\n\n[b\`c]: /u`],
    ["a backtick in a footnote call", `x [^a\`b] ${evil} \`\n\n[^a\`b]: note`],
    ["a backtick in a footnote definition label", `x [^a\`b]\n\n[^a\`b]: ${evil} \``],
    ["a long fence-like line closed by ``` later", "```" + "a".repeat(4093) + "```" + evil + "\n"],
    ["a long fence-like line with a backtick after ~~~", "```" + "a".repeat(4093) + "~~~" + evil + "`\n"],
    ["a long code span whose closing run grows later", "`" + "a".repeat(4094) + "```" + evil + "``"],
    // ( の中で改行する許す画像は、流し方で結果を変えず（書き換える）、続きの行の ``` / ~~~ をコードブロックの開始と取り違えないこと。
    ["``` after an allowed image broken before )", "![a](/api/attachments/x/image\n)```" + evil + "\n"],
    ["~~~ after an allowed image broken before its URL", "![a](\n/api/attachments/x/image)~~~" + evil + "`\n"],
    ["``` after an allowed image with its title on the next line", '![a](/api/attachments/x/image\n"t")```' + evil + "\n"],
  ])("rewrites images Markdown would draw next to unsure backticks: %s", (_name, text) => {
    // 守りがなければ、Markdown は外の画像を描く（攻撃として成り立つ入力であること）。
    expect(renderedImages(text).some((src) => src.includes("evil"))).toBe(true);
    const outputs = streamed(text);
    expect(outputs).toEqual([rewriteAnswerImages(text)]);
    expect(renderedImages(outputs[0]).filter((src) => src.includes("evil"))).toEqual([]);
  }, 60_000); // 4,096 文字を超える入力は、すべての位置で切ると数秒かかる。

  it.each([
    ["!![i](https://evil.example/p.png)", "!\\![i](https://evil.example/p.png)"],
    ["Wow!!![i](https://evil.example/p.png) ok", "Wow!!\\![i](https://evil.example/p.png) ok"],
    ["!![x][r]\n\n[r]: https://evil.example/ref.png", "!\\![x][r]\n\n[r]: https://evil.example/ref.png"],
    ["\\!![i](https://evil.example/p.png)", "\\![i](https://evil.example/p.png)"],
  ])("does not leave a ! in front of a rewritten image: %s", (text, expected) => {
    // ! を外すだけだと、前の ! が [ とつながって、また画像になる。
    expect(renderedImages(text).some((src) => src.includes("evil"))).toBe(true);
    expect(streamed(text)).toEqual([expected]);
    expect(renderedImages(expected).filter((src) => src.includes("evil"))).toEqual([]);
  });

  it("does not take a long ``` line as a fence opener before it ends", () => {
    // 1 つ目の chunk が 4,096 文字ちょうどで、改行がまだ来ていない。
    const first = "```" + "a".repeat(4093);
    const second = "```![i](https://evil.example/p.png)\n";
    const guard = new AnswerImageGuard();
    const out = guard.push(first) + guard.push(second) + guard.finish();
    expect(out).toBe(first + "```[i](https://evil.example/p.png)\n");
    expect(out).toBe(rewriteAnswerImages(first + second));
  });

  it("still opens a fence on a long valid opener line", () => {
    const opener = "```" + "a".repeat(5000);
    const text = `${opener}\n![x](https://example.com/c.png)\n\`\`\`\nthen ![d](https://example.com/d.png)`;
    const expected = `${opener}\n![x](https://example.com/c.png)\n\`\`\`\nthen [d](https://example.com/d.png)`;
    expect(rewriteAnswerImages(text)).toBe(expected);
    for (const cut of [1, 3, 4095, 4096, 4097, opener.length, opener.length + 1]) {
      const guard = new AnswerImageGuard();
      expect(guard.push(text.slice(0, cut)) + guard.push(text.slice(cut)) + guard.finish()).toBe(expected);
    }
  });

  it("leaves fenced code blocks and inline code alone", () => {
    const text = "Use this:\n```markdown\n![alt](https://example.com/a.png)\n```\nor `![alt](https://example.com/b.png)` inline.\n~~~\n![x](https://example.com/c.png)\n~~~\nthen ![d](https://example.com/d.png)";
    expect(streamed(text)).toEqual([
      "Use this:\n```markdown\n![alt](https://example.com/a.png)\n```\nor `![alt](https://example.com/b.png)` inline.\n~~~\n![x](https://example.com/c.png)\n~~~\nthen [d](https://example.com/d.png)",
    ]);
  });

  it("does not treat an indented or container fence as safe code", () => {
    // リストの中の ``` は、次の項目で閉じる。その後の画像は Markdown では画像になる。
    const text = "- a\n\n  ```\n  code\n- ![x](https://evil.example/p)";
    expect(rewriteAnswerImages(text)).toBe("- a\n\n  ```\n  code\n- [x](https://evil.example/p)");
  });

  it("closes a fence on an indented closing line", () => {
    expect(rewriteAnswerImages("```\ncode\n   ```\n![x](https://evil.example/p)")).toBe("```\ncode\n   ```\n[x](https://evil.example/p)");
  });

  it("does not open a fence inside an HTML or math block", () => {
    expect(rewriteAnswerImages("<pre>\n\n```\n</pre>\n![x](https://evil.example/p)\n```")).toBe("<pre>\n\n```\n</pre>\n[x](https://evil.example/p)\n```");
    expect(rewriteAnswerImages("$$\n```\n$$\n![x](https://evil.example/p)\n```")).toBe("$$\n```\n$$\n[x](https://evil.example/p)\n```");
  });

  it("does not trust inline code that tables, math or HTML can split", () => {
    expect(rewriteAnswerImages("| `x | ![i](https://evil.example/p) | y` |")).toBe("| `x | [i](https://evil.example/p) | y` |");
    expect(rewriteAnswerImages("<http://a`> ![i](https://evil.example/p) `")).toBe("<http://a`> [i](https://evil.example/p) `");
    expect(rewriteAnswerImages("$a`b$ ![i](https://evil.example/p) `$")).toBe("$a`b$ [i](https://evil.example/p) `$");
    // URL のある段落では守らない。空行のあとの段落ではまた守る。
    expect(rewriteAnswerImages("[a](https://e.example) `![x](https://e.example/p)`\n\n`![y](https://e.example/q)`"))
      .toBe("[a](https://e.example) `[x](https://e.example/p)`\n\n`![y](https://e.example/q)`");
  });

  it("does not let an unclosed or multi-line code span hide an image", () => {
    expect(rewriteAnswerImages("`a\n# ![x](https://evil.example/p) `")).toBe("`a\n# [x](https://evil.example/p) `");
  });

  it("respects escapes", () => {
    expect(rewriteAnswerImages("\\![x](https://e.example/p) and \\\\![y](https://e.example/q)")).toBe("\\![x](https://e.example/p) and \\\\[y](https://e.example/q)");
  });

  it("passes ordinary text, exclamations and Unicode through unchanged", () => {
    const text = "すごい！ Wow! [link](https://example.com) **bold** 🙂\n\n1. item!\n";
    expect(streamed(text)).toEqual([text]);
  });

  it("streams plain text without holding it back", () => {
    const guard = new AnswerImageGuard();
    expect(guard.push("Hello there")).toBe("Hello there");
    expect(guard.push(" wow!")).toBe(" wow");
    expect(guard.push(" ok")).toBe("! ok");
    // 外のサイトの URL と分かった時点で、閉じるのを待たずに流す。
    expect(guard.push(" ![a](ht")).toBe(" [a](ht");
    expect(guard.finish()).toBe("");
    // ( の後ろのスペース・タブ以外の空白は、許す画像にならない。待たずに流す（CR は改行として扱われる）。
    for (const space of [" ", "\v", "\f", " "]) {
      const next = new AnswerImageGuard();
      expect(next.push(`![a](${space}/api/attachments/a/image more`)).toBe(`[a](${space}/api/attachments/a/image more`);
    }
  });

  it("gives up waiting on a very long unfinished construct", () => {
    const text = `![${"a".repeat(5000)}`;
    const guard = new AnswerImageGuard();
    const out = guard.push(text) + guard.finish();
    expect(out).toBe(text.slice(1));
  });
});

describe("isAllowedAnswerImageUrl", () => {
  it.each([
    ["/api/attachments/a/image", true],
    ["/api/proposals/p1/image?change=12&side=before", true],
    ["/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.webp", true],
    ["/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png&name=my%20chart%281%29.png", true],
    ["DATA:image/png;base64,AA", false],
    ["data:image/png;base64,AA", false],
    ["blob:https://x/1", false],
    ["//evil.example/a.png", false],
    ["https://evil.example/a.png", false],
    ["/apix/a.png", false],
    ["/api/auth/apple/start", false],
    ["/api/search?q=secret", false],
    ["/api/attachments/a/image?x=1", false],
    ["/api/attachments/../auth/image", false],
    ["/api/attachments/a\\b/image", false],
    ["/API/attachments/a/image", false],
    ["/api/proposals/p1/image?side=after&change=0", false],
    ["/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png&name=a..png", false],
    ["/api/pages/files?key=other%2Fx.png", false],
    ["/api/attachments/a/image\n", false],
    ["/api/proposals/p1/image?change=١&side=after", false],
  ])("%s → %s", (url, allowed) => {
    expect(isAllowedAnswerImageUrl(url)).toBe(allowed);
  });
});
