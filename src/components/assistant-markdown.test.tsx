import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/i18n-provider", () => ({ useT: () => (text: string) => text }));

const { AssistantMarkdown } = await import("./assistant-markdown");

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
});
