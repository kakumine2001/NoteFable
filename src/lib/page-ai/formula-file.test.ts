import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { StorageLimitError } from "@/lib/usage-plans";
import { parseNoteFileUrl } from "@/lib/note-file-keys";
import { AdapterError } from "./adapter";
import { renderFormulaFile } from "./formula-file";

const save = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stored-files", () => ({ storeFile: save }));

const context = { userId: "u1", sessionId: "chat", excludeMessageIds: [] };

describe("whiteboard equations", () => {
  beforeEach(() => save.mockReset());

  it("loads mathematical alphabets and less common symbols locally, including on concurrent first use", async () => {
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network"));
    const warnings = vi.spyOn(console, "warn");
    try {
      const formulas = [
        String.raw`\mathbb{R}^n`, String.raw`\forall x \in \mathbb{R}`,
        String.raw`\mathcal{F}\{f\}(\omega)`, String.raw`\mathfrak{g}`,
        String.raw`\mathsf{ABC} \Longrightarrow \mathtt{XYZ}`,
      ];
      await Promise.all(formulas.map(tex => renderFormulaFile(context, tex)));
      expect(save).toHaveBeenCalledTimes(formulas.length);
      for (const [, file] of save.mock.calls) {
        const { channels } = await sharp(file.buffer).stats();
        expect(channels[0].min).toBeLessThan(70);
      }
      expect(network).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      warnings.mockRestore();
      network.mockRestore();
    }
  });

  it("rasterizes real formulas into nonempty bounded images without registering browser globals", async () => {
    const formulas = [String.raw`\int_0^1 \sqrt{x}\,dx=\frac{2}{3}`, String.raw`\begin{pmatrix}a&b\\c&d\end{pmatrix}`, String.raw`\sum_{i=1}^n i^2`];
    const results = await Promise.all(formulas.map(tex => renderFormulaFile(context, tex)));
    for (const result of results) {
      expect(parseNoteFileUrl(result.url)).toMatchObject({ ownerId: "u1", path: result.path, extension: "png" });
      expect(result.width).toBeGreaterThan(48);
      expect(result.height).toBeGreaterThan(36);
      const [userId, file, options] = save.mock.calls.find(([, file]) => file.path === result.path)!;
      expect(userId).toBe("u1");
      expect(options).toEqual({ held: true });
      expect(file).toMatchObject({ kind: "NOTE_FILE", mimeType: "image/png" });
      const image = sharp(file.buffer);
      expect(await image.metadata()).toMatchObject({ format: "png", width: 2 * result.width, height: 2 * result.height });
      const { channels } = await image.stats();
      expect(channels[0].min).toBeLessThan(70);
      expect(channels[0].max).toBe(255);
    }
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });

  it("rejects invalid math, links, HTML, external images and unbounded input before storage", async () => {
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No network"));
    try {
      for (const latex of [
        "", String.raw`\frac{1`, String.raw`\href{https://example.org/}{a}`,
        String.raw`\includegraphics{https://example.org/a.png}`, String.raw`\htmlClass{x}{a}`,
        String.raw`\def\a{\a}\a`, "a".repeat(10_001), "a\0b", "a\ud855",
      ]) {
        await expect(renderFormulaFile(context, latex)).rejects.toThrow(AdapterError);
      }
      expect(save).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it("propagates storage limits as correctable tool errors without leaking storage paths", async () => {
    save.mockRejectedValueOnce(new StorageLimitError("private details", "guest", 100, 100));
    await expect(renderFormulaFile(context, "x^2")).rejects.toThrow("not enough file storage");
    save.mockRejectedValueOnce(new Error("outage"));
    await expect(renderFormulaFile(context, "x^2")).rejects.toThrow("outage");
  });
});
