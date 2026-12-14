import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/i18n-provider", () => ({ useT: () => (text: string) => text }));

const { AssistantMarkdownBody: AssistantMarkdown } = await import("./assistant-markdown-body");

describe("AssistantMarkdown images", () => {
  it.each([
    "![ ](https://attacker.example/p.png?d=SECRET)",
    "![x](//attacker.example/q.png)",
    "![logo][r]\n\n[r]: https://attacker.example/ref.png?d=SECRET2",
  ])("renders remote images as links, never as <img>: %s", (content) => {
    const html = renderToStaticMarkup(<AssistantMarkdown content={content} math={false} />);
    expect(html).not.toContain("<img");
    expect(html).not.toContain('rel="preload"');
    expect(html).toContain("<a href=");
    expect(html).toContain('target="_blank"');
  });

  it("uses the alt text as the link text, or the URL when there is none", () => {
    expect(renderToStaticMarkup(<AssistantMarkdown content="![a chart](https://e.example/c.png)" math={false} />)).toContain(">a chart</a>");
    expect(renderToStaticMarkup(<AssistantMarkdown content="![](https://e.example/c.png)" math={false} />)).toContain(">https://e.example/c.png</a>");
  });

  it("still shows the app's own images", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown content="![chart](/api/attachments/a1/image)" math={false} />);
    expect(html).toContain('<img src="/api/attachments/a1/image" alt="chart"');
  });

  it("does not load other app routes as images", () => {
    for (const content of ["![x](/api/auth/apple/start)", "![x](/api/search?q=secret)"]) {
      const html = renderToStaticMarkup(<AssistantMarkdown content={content} math={false} />);
      expect(html).not.toContain("<img");
      expect(html).toContain('target="_blank"');
    }
  });

  it("does not nest a link inside the link around a remote image", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown content="[![chart](https://evil.example/p.png)](https://example.com)" math={false} />);
    expect(html).not.toContain("<img");
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noreferrer"><span>chart</span></a>');
  });
});

describe("AssistantMarkdown blocks", () => {
  // 定義が 1 つでもあると、回答は 1 つのブロックとして描かれる（markdown-blocks.ts）。使われない定義は何も描かないので、
  // 同じ回答を「ブロックに分けて描いたもの」と「全体を一度に描いたもの」で比べられる。
  const wholeRender = (content: string) =>
    renderToStaticMarkup(<AssistantMarkdown content={`${content}\n\n[zz-unused]: https://example.com`} math={false} />);
  const strip = (html: string) => html.replace(/<link rel="preload"[^>]*\/>/g, "");

  it("renders split answers exactly like the whole answer, including code blocks, mentions and images", () => {
    const content = [
      "# Title",
      "Intro with a [@Page](page:abc123) mention and `inline` code.",
      "```python\ndef f():\n\n    return 1\n```",
      "- one\n- two\n\n- three",
      "![chart](/api/attachments/a1/image)",
      "| a | b |\n|---|---|\n| 1 | 2 |",
      "> quoted\n> text",
      "Last paragraph.",
    ].join("\n\n");
    expect(strip(renderToStaticMarkup(<AssistantMarkdown content={content} math={false} />))).toBe(strip(wholeRender(content)));
  });

  it("puts the blocks directly in the container without wrappers", () => {
    const html = renderToStaticMarkup(<div className="markdown-body"><AssistantMarkdown content={"First.\n\nSecond."} math={false} /></div>);
    expect(html).toBe('<div class="markdown-body"><p>First.</p>\n<p>Second.</p></div>');
  });
});
