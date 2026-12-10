import { describe, expect, it } from "vitest";
import { fitNoteFileName, noteFileUrl, parseNoteFileUrl, sniffImage } from "@/lib/note-file-keys";

const path = "note-files/user1234/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0.png";

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

const SNIFF_CASES: ReadonlyArray<readonly [string, readonly number[], string | null]> = [
  ["PNG signature exact", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/png"],
  ["PNG with payload", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d], "image/png"],
  ["PNG one byte short", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a], null],
  ["PNG wrong last signature byte", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b], null],
  ["JPEG signature exact", [0xff, 0xd8, 0xff], "image/jpeg"],
  ["JPEG with JFIF marker", [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], "image/jpeg"],
  ["JPEG one byte short", [0xff, 0xd8], null],
  ["JPEG wrong third byte", [0xff, 0xd8, 0xfe, 0xe0], null],
  ["GIF87a exact", ascii("GIF87a"), "image/gif"],
  ["GIF87a with payload", [...ascii("GIF87a"), 0x01, 0x00], "image/gif"],
  ["GIF89a exact", ascii("GIF89a"), "image/gif"],
  ["GIF89a with payload", [...ascii("GIF89a"), 0x01, 0x00], "image/gif"],
  ["GIF87a one byte short", ascii("GIF87"), null],
  ["GIF89a one byte short", ascii("GIF89"), null],
  ["GIF invalid version GIF88a", ascii("GIF88a"), null],
  ["WebP exact 12 bytes", [...ascii("RIFF"), 0x24, 0x00, 0x00, 0x00, ...ascii("WEBP")], "image/webp"],
  ["WebP with payload", [...ascii("RIFF"), 0xde, 0xad, 0xbe, 0xef, ...ascii("WEBP"), ...ascii("VP8 ")], "image/webp"],
  ["WebP one byte short", [...ascii("RIFF"), 0x24, 0x00, 0x00, 0x00, ...ascii("WEB")], null],
  ["RIFF non-WebP (WAVE)", [...ascii("RIFF"), 0x24, 0x00, 0x00, 0x00, ...ascii("WAVE")], null],
  ["non-RIFF with WEBP at offset 8", [...ascii("RIFX"), 0x24, 0x00, 0x00, 0x00, ...ascii("WEBP")], null],
  ["empty input", [], null],
  ["single byte", [0x89], null],
  ["unknown plain text", ascii("hello world!"), null],
  ["unknown SVG", ascii("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"), null],
  ["unknown PDF", ascii("%PDF-1.7\n"), null],
];

describe("sniffImage", () => {
  it.each(SNIFF_CASES)("Buffer: %s", (_label, bytes, expected) => {
    expect(sniffImage(Buffer.from(bytes))).toBe(expected);
  });

  it.each(SNIFF_CASES)("Buffer subarray with non-zero byteOffset: %s", (_label, bytes, expected) => {
    const padded = Buffer.from([0xaa, 0xbb, ...bytes, 0xcc]);
    expect(sniffImage(padded.subarray(2, 2 + bytes.length))).toBe(expected);
  });

  it.each(SNIFF_CASES)("Uint8Array: %s", (_label, bytes, expected) => {
    expect(sniffImage(new Uint8Array(bytes))).toBe(expected);
  });

  it.each(SNIFF_CASES)("Uint8Array subarray with non-zero byteOffset: %s", (_label, bytes, expected) => {
    const padded = new Uint8Array([0xaa, 0xbb, ...bytes, 0xcc]);
    expect(sniffImage(padded.subarray(2, 2 + bytes.length))).toBe(expected);
  });
});

describe("fitNoteFileName", () => {
  it("keeps short names as they are", () => {
    expect(fitNoteFileName(path, "board.png", "file.png")).toBe("board.png");
  });

  it("shortens a long CJK name so the URL still passes the saved-content check, keeping the extension", () => {
    // PDF の取り込みは「ファイル名-ページ番号」。CJK は 1 文字が URL で 9 文字になり、そのままだと 600 文字を超える。
    const long = `${"会議資料".repeat(30)}-12.png`;
    expect(parseNoteFileUrl(noteFileUrl(path, long))).toBeNull();
    const fitted = fitNoteFileName(path, long, "file.png");
    expect(fitted.endsWith(".png")).toBe(true);
    expect(fitted.length).toBeLessThan(long.length);
    expect(parseNoteFileUrl(noteFileUrl(path, fitted))).not.toBeNull();
  });

  it("never splits an emoji (surrogate pair) when it shortens", () => {
    const fitted = fitNoteFileName(path, `${"😀".repeat(80)}.png`, "file.png");
    expect(fitted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(parseNoteFileUrl(noteFileUrl(path, fitted))).not.toBeNull();
  });

  it("never leaves half an emoji behind (extension or name cut), so the URL can always be built", () => {
    for (const name of [`x.${"😀".repeat(8)}`, `${"a".repeat(119)}😀`, `a${"😀".repeat(60)}`, "bad\uD83D.png"]) {
      const fitted = fitNoteFileName(path, name, "file.png");
      expect(() => noteFileUrl(path, fitted)).not.toThrow();
      expect(fitted).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });
});
