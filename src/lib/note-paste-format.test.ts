import { describe, expect, it } from "vitest";
import { noteFileUrl } from "./note-file-keys";
import { validateNoteContent } from "./note-document";
import { flattenNoteLevel, looksLikeMarkdown, normalizeNoteProps, repairDraftFormatting, resolveMarkdownPaste } from "./note-paste-format";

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

function makeClipboard(entries: Record<string, string>) {
  return {
    types: Object.keys(entries),
    getData: (type: string) => entries[type] ?? "",
  };
}

describe("resolveMarkdownPaste", () => {
  it("parses Markdown copied from VS Code / Monaco instead of wrapping it in a code block", () => {
    const md = "# Title\n\n- Item 1\n- Item 2\n";
    const data = makeClipboard({
      "vscode-editor-data": JSON.stringify({ version: 1, mode: "markdown" }),
      "text/plain": md,
      "text/html": "<pre><code># Title</code></pre>",
    });
    expect(resolveMarkdownPaste(data)).toEqual({ kind: "markdown", text: md });
  });

  it("parses Markdown copied from an untitled VS Code plaintext buffer", () => {
    const md = "## Summary\n\n**Bold** text";
    const data = makeClipboard({
      "vscode-editor-data": JSON.stringify({ version: 1, mode: "plaintext" }),
      "text/plain": md,
    });
    expect(resolveMarkdownPaste(data)).toEqual({ kind: "markdown", text: md });
  });

  it("keeps plain non-Markdown text from a VS Code plaintext buffer as plain text", () => {
    const data = makeClipboard({
      "vscode-editor-data": JSON.stringify({ version: 1, mode: "plaintext" }),
      "text/plain": "Just a plain sentence without formatting.",
    });
    expect(resolveMarkdownPaste(data)).toEqual({ kind: "text", text: "Just a plain sentence without formatting." });
  });

  it("leaves non-Markdown code copied from VS Code to BlockNote default code block handling", () => {
    const data = makeClipboard({
      "vscode-editor-data": JSON.stringify({ version: 1, mode: "typescript" }),
      "text/plain": "const x = 1;\n",
    });
    expect(resolveMarkdownPaste(data)).toBeNull();
  });

  it("parses Markdown wrapped in HTML <pre><code> from web pages", () => {
    const md = "# Heading\n\n```mermaid\nflowchart TD\n  A --> B\n```";
    const data = makeClipboard({
      "text/html": `<!--StartFragment--><pre><code>${md}</code></pre><!--EndFragment-->`,
      "text/plain": md,
    });
    expect(resolveMarkdownPaste(data)).toEqual({ kind: "markdown", text: md });
  });

  it("ignores internal blocknote/html clipboard payloads", () => {
    const data = makeClipboard({
      "blocknote/html": "<p>hello</p>",
      "vscode-editor-data": JSON.stringify({ mode: "markdown" }),
      "text/plain": "# Heading",
    });
    expect(resolveMarkdownPaste(data)).toBeNull();
  });

  it("keeps non-Markdown code snippets with comments or YAML lists as code blocks", () => {
    const python = "# Configure logging\nimport logging\nlogging.info('ok')\n";
    expect(resolveMarkdownPaste(makeClipboard({
      "text/html": `<pre><code class="language-python">${python}</code></pre>`,
      "text/plain": python,
    }))).toBeNull();
    expect(resolveMarkdownPaste(makeClipboard({
      "text/html": `<pre><code>${python}</code></pre>`,
      "text/plain": python,
    }))).toBeNull();

    const bash = "# Install dependencies\nnpm ci\nnpm test\n";
    expect(resolveMarkdownPaste(makeClipboard({
      "text/html": `<pre class="language-bash"><code>${bash}</code></pre>`,
      "text/plain": bash,
    }))).toBeNull();

    const yaml = "# Services\nservices:\n- web\n- worker\n";
    expect(resolveMarkdownPaste(makeClipboard({
      "text/html": `<pre><code>${yaml}</code></pre>`,
      "text/plain": yaml,
    }))).toBeNull();
    expect(resolveMarkdownPaste(makeClipboard({
      "vscode-editor-data": JSON.stringify({ mode: "plaintext" }),
      "text/plain": yaml,
    }))).toEqual({ kind: "text", text: yaml });
  });

  it("detects common Markdown constructs without matching ordinary prose or shell/YAML snippets", () => {
    expect(looksLikeMarkdown("# Heading\n\nParagraph with **bold** text")).toBe(true);
    expect(looksLikeMarkdown("- [x] Done\n- [ ] Todo")).toBe(true);
    expect(looksLikeMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |")).toBe(true);
    expect(looksLikeMarkdown("See [docs](https://example.com)")).toBe(true);
    expect(looksLikeMarkdown("# comment only\nfoo = 1")).toBe(false);
    expect(looksLikeMarkdown("- web\n- worker")).toBe(false);
    expect(looksLikeMarkdown("Hello world")).toBe(false);
  });
});
