import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/components/i18n-provider", () => ({ useT: () => (text: string) => text }));

const loader = await import("@/lib/assistant-markdown-loader");
const { AssistantMarkdown } = await import("./assistant-markdown");

describe("AssistantMarkdown before and after the renderer loads", () => {
  const content = "# Title\n\nSome **bold** text with [a link](https://example.com).\n\n```js\nconst a = 1;\n```";

  it("shows readable text without Markdown markers until the renderer is there", () => {
    loader.resetAssistantMarkdownForTests();
    const html = renderToStaticMarkup(<AssistantMarkdown content={content} />);
    expect(html).toBe(
      '<p class="whitespace-pre-wrap">Title</p><p class="whitespace-pre-wrap">Some bold text with a link.</p>'
        + '<div class="markdown-code-shell"><pre><code>const a = 1;</code></pre></div>',
    );
  });

  it("renders the full Markdown once the renderer module is loaded (it registers itself)", async () => {
    loader.resetAssistantMarkdownForTests();
    await import("./assistant-markdown-body").then((mod) => loader.provideAssistantMarkdownBody(mod.AssistantMarkdownBody));
    // サーバーの描画は常に記号を外した文字（hydration と食い違わない）。描き手を使うのはブラウザーでの描画。
    expect(renderToStaticMarkup(<AssistantMarkdown content={content} />)).toContain('<p class="whitespace-pre-wrap">Title</p>');
    const dom = parseHTML("<!doctype html><html><body><div></div></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let html = "";
    try {
      const container = dom.document.querySelector("div")!;
      const root = createRoot(container as unknown as HTMLElement);
      await act(async () => root.render(<AssistantMarkdown content={content} />));
      html = container.innerHTML;
      await act(async () => root.unmount());
    } finally {
      vi.unstubAllGlobals();
    }
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toMatch(/<a [^>]*href="https:\/\/example\.com"[^>]*>a link<\/a>/);
    expect(html).toContain("markdown-code-header");
  });
});

describe("assistant-markdown loader", () => {
  it("falls back to text for good when the renderer cannot be loaded", async () => {
    vi.resetModules();
    vi.doMock("@/components/assistant-markdown-body", () => {
      throw new Error("ChunkLoadError: Loading chunk 123 failed");
    });
    vi.stubGlobal("window", {});
    try {
      const fresh = await import("@/lib/assistant-markdown-loader");
      expect(fresh.getAssistantMarkdownStatus()).toBe("loading");
      fresh.loadAssistantMarkdown();
      await vi.waitFor(() => expect(fresh.getAssistantMarkdownStatus()).toBe("fallback"));
      // 打包の実行時は失敗した断片を覚えているので、同じページの中では読み直さない。
      fresh.requireAssistantMarkdown();
      expect(fresh.getAssistantMarkdownStatus()).toBe("fallback");
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("@/components/assistant-markdown-body");
      vi.resetModules();
    }
  });
});
