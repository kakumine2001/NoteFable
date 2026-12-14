import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { highlightCodeWithHljs } from "./code-highlight";

const readRel = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

describe("code-highlight", () => {
  it("highlights an explicit registered language", () => {
    const result = highlightCodeWithHljs("const x: number = 1;", "typescript");
    expect(result.language).toBe("typescript");
    expect(result.html).toContain("hljs-keyword");
  });

  it("falls back to escaped plaintext when auto-detection has low relevance", () => {
    const result = highlightCodeWithHljs("<hello & 'world'>", null);
    expect(result.language).toBe("plaintext");
    expect(result.html).toBe("&lt;hello &amp; &#039;world&#039;&gt;");
  });

  it("keeps heavy highlight.js, PPTX parser, and note-to-deck out of static startup imports", () => {
    const assistantMarkdown = readRel("../components/assistant-markdown-body.tsx");
    expect(assistantMarkdown).not.toMatch(/from\s+["']highlight\.js/);
    expect(assistantMarkdown).toContain('import("@/lib/code-highlight")');

    const pptxJobs = readRel("./pptx-import-jobs.ts");
    expect(pptxJobs).not.toMatch(/^import\s+(?!type\b)[^;\n]*from\s+["']@\/lib\/slides\/pptx-import["']/m);
    expect(pptxJobs).toContain('import("@/lib/slides/pptx-import")');

    const slideImageJobs = readRel("./slides-image-jobs.ts");
    expect(slideImageJobs).not.toContain("@/lib/slides/ai-build");
    expect(slideImageJobs).toContain("@/lib/slides/ai-images");
  });

  it("maps a PPTX chunk load failure to the localized fallback error message", async () => {
    vi.resetModules();
    vi.doMock("@/lib/slides/pptx-import", () => {
      throw new Error("ChunkLoadError: Loading chunk 123 failed");
    });
    try {
      const jobs = await import("./pptx-import-jobs");
      jobs.openPptxImport();
      await jobs.startPptxImport(new File([new Uint8Array([1])], "deck.pptx"));
      expect(jobs.getPptxImport()?.phase).toBe("error");
      expect(jobs.getPptxImport()?.error?.message).toBe(jobs.PPTX_IMPORT_FAILED);
      jobs.resetPptxImport();
    } finally {
      vi.doUnmock("@/lib/slides/pptx-import");
      vi.resetModules();
    }
  });

  it("asks to reload the page when the PPTX importer code fails to download", async () => {
    vi.resetModules();
    const jobs = await import("./pptx-import-jobs");
    // Turbopack の実行時がチャンクをダウンロードできなかったときと同じ形の Error。同じページでやり直しても読めない。
    jobs.setPptxImporterLoaderForTests(() => Promise.reject(Object.assign(new Error("Failed to load chunk /_next/static/chunks/pptx.js"), { name: "ChunkLoadError" })));
    try {
      jobs.openPptxImport();
      await jobs.startPptxImport(new File([new Uint8Array([1])], "deck.pptx"));
      expect(jobs.getPptxImport()?.phase).toBe("error");
      expect(jobs.getPptxImport()?.error?.message).toBe("Check your connection, then reload the page.");
      jobs.resetPptxImport();
    } finally {
      jobs.setPptxImporterLoaderForTests();
      vi.resetModules();
    }
  });
});
