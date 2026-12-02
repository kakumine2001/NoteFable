import { describe, expect, it, vi } from "vitest";
import { getClipboardFiles, getUploadRequestError, getUploadSelectionError, getUploadValidationError, snapshotClipboardFiles } from "@/lib/client-files";
import { MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_TOTAL_BYTES } from "@/lib/upload-limits";
import { createTranslator } from "@/lib/i18n/translate";
import { messagesFor } from "@/lib/i18n/messages";

describe("composer attachment validation", () => {
  const options = { supportsImages: true, claudeImages: false };
  const image = (size = 100) => ({ name: "photo.png", type: "image/png", size });

  it("accepts exactly ten and rejects repeated additions without changing existing attachments", () => {
    const current = Array.from({ length: 9 }, (_, index) => index < 6
      ? image()
      : { name: `notes-${index}.txt`, type: "text/plain", size: 100 });
    expect(getUploadSelectionError(current, [image()], options)).toBe("");
    expect(getUploadSelectionError(current, [image(), image()], options)).toContain("1 more file");
    expect(current).toHaveLength(9);
    expect(getUploadSelectionError([...current, image()], [image()], options)).toContain("Remove a file");
    expect(getUploadSelectionError([], Array.from({ length: 50 }, () => image()), options)).toContain("None of these 50 files were added");
  });

  it("checks byte boundaries and combined existing/new size", () => {
    expect(getUploadSelectionError([], [image(MAX_UPLOAD_FILE_BYTES)], options)).toBe("");
    expect(getUploadSelectionError([], [image(MAX_UPLOAD_FILE_BYTES + 1)], options)).toContain("20 MiB");
    const current = Array.from({ length: 5 }, () => image(MAX_UPLOAD_FILE_BYTES));
    expect(getUploadValidationError(current, options)).toBe("");
    expect(getUploadSelectionError(current, [image(1)], options)).toContain("100 MiB in total");
    expect(current.reduce((sum, file) => sum + file.size, 0)).toBe(MAX_UPLOAD_TOTAL_BYTES);
  });

  it("validates types and changed model constraints before sending", () => {
    expect(getUploadSelectionError([], [{ name: "photo.heic", type: "image/heic", size: 100 }], options)).toContain("not supported");
    expect(getUploadSelectionError([], [{ name: "notes.md", type: "", size: 100 }], options)).toBe("");
    // 拡張子の前の「.」は文字どおりに照合する（"reportpdf" のような名前は通さない）。
    expect(getUploadSelectionError([], [{ name: "reportpdf", type: "", size: 100 }], options)).toContain("not supported");
    expect(getUploadValidationError([image()], { ...options, supportsImages: false })).toContain("cannot read images");
    expect(getUploadValidationError([image(5 * 1024 * 1024)], { ...options, claudeImages: true })).toBe("");
    expect(getUploadValidationError([image(5 * 1024 * 1024 + 1)], { ...options, claudeImages: true })).toBe("");
    expect(getUploadValidationError(Array.from({ length: 5 }, () => image(5 * 1024 * 1024)), { ...options, claudeImages: true })).toBe("");
    expect(getUploadValidationError([image(MAX_UPLOAD_FILE_BYTES)], options)).toBe("");
    expect(getUploadRequestError([image(MAX_UPLOAD_FILE_BYTES)], "hello")).toBe("");
    expect(getUploadRequestError([image(MAX_UPLOAD_FILE_BYTES)], "字".repeat(1500000))).toContain("too large");
  });

  it("preserves delimiter-like filenames across translated validation and rejected selections", () => {
    const name = "a” exceeds b.txt";
    const file = { name, type: "text/plain", size: MAX_UPLOAD_FILE_BYTES + 1 };
    const zh = createTranslator(messagesFor("zh"));
    const ja = createTranslator(messagesFor("ja"));
    expect(getUploadValidationError([file], options, zh)).toBe(`“${name}”超过了单个文件 20 MiB 的上限。请选择更小的文件。`);
    expect(getUploadSelectionError([], [file], options, zh)).toContain(name);
    expect(getUploadSelectionError([], [file], options, ja)).toContain(name);
  });
});

function clipboardItem({
  kind = "file",
  type,
  file,
}: {
  kind?: string;
  type: string;
  file: File | null;
}) {
  return {
    kind,
    type,
    getAsFile: () => file,
  } as DataTransferItem;
}

describe("clipboard attachment files", () => {
  it("returns supported clipboard images and documents", () => {
    const png = { name: "image.png", type: "image/png" } as File;
    const webp = { name: "image.webp", type: "image/webp" } as File;
    const pdf = { name: "report.pdf", type: "application/pdf" } as File;
    const md = { name: "notes.md", type: "" } as File;

    expect(
      getClipboardFiles([
        clipboardItem({ type: "image/png", file: png }),
        clipboardItem({ type: "image/webp", file: webp }),
        clipboardItem({ type: "application/pdf", file: pdf }),
        clipboardItem({ type: "", file: md }),
      ]),
    ).toEqual([png, webp, pdf, md]);
  });

  it("ignores unsupported files when text is also on the clipboard, and surfaces unsupported file-only pastes for validation", () => {
    expect(
      getClipboardFiles([
        clipboardItem({ kind: "string", type: "text/plain", file: null }),
        clipboardItem({ type: "image/gif", file: { name: "anim.gif", type: "image/gif" } as File }),
        clipboardItem({ type: "image/png", file: null }),
      ]),
    ).toEqual([]);

    const zip = new File([new Uint8Array([80, 75])], "archive.zip", { type: "application/zip" });
    expect(getClipboardFiles([clipboardItem({ type: "application/zip", file: zip })])).toEqual([zip]);
  });

  it("recovers clipboard files with missing item.type, empty filename, or fallback files list", () => {
    const fromFileType = new File([new Uint8Array([1, 2, 3])], "", { type: "image/jpeg" });
    const fromItemType = new File([new Uint8Array([4, 5, 6])], "", { type: "" });
    const pngByName = new File([new Uint8Array([7, 8])], "shot.png", { type: "" });
    const extracted = getClipboardFiles([
      clipboardItem({ type: "", file: fromFileType }),
      clipboardItem({ type: "image/webp", file: fromItemType }),
      clipboardItem({ type: "", file: pngByName }),
    ]);
    expect(extracted.map((file) => ({ name: file.name, type: file.type, size: file.size }))).toEqual([
      { name: "image.jpg", type: "image/jpeg", size: 3 },
      { name: "image.webp", type: "image/webp", size: 3 },
      { name: "shot.png", type: "image/png", size: 2 },
    ]);

    const fallbackPng = new File([new Uint8Array([7, 8])], "clip.png", { type: "image/png" });
    const fallbackPdf = new File([new Uint8Array([9])], "doc.pdf", { type: "application/pdf" });
    expect(getClipboardFiles([], [fallbackPng, fallbackPdf])).toEqual([fallbackPng, fallbackPdf]);
  });

  it("snapshots pasted files into independent Files while preserving MIME types and skipping oversized files", async () => {
    const sourceImage = new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" });
    const sourceMarkdown = new File(["# hi"], "notes.md", { type: "" });
    const [imageCopy, markdownCopy] = await snapshotClipboardFiles([sourceImage, sourceMarkdown]);
    expect(imageCopy).not.toBe(sourceImage);
    expect(imageCopy.name).toBe("image.png");
    expect(imageCopy.type).toBe("image/png");
    expect(Array.from(new Uint8Array(await imageCopy.arrayBuffer()))).toEqual([137, 80, 78, 71]);
    expect(markdownCopy).not.toBe(sourceMarkdown);
    expect(markdownCopy.name).toBe("notes.md");
    expect(markdownCopy.type).toBe("");
    expect(new TextDecoder().decode(await markdownCopy.arrayBuffer())).toBe("# hi");

    const oversizedRead = vi.fn();
    const oversized = {
      name: "huge.png",
      type: "image/png",
      size: MAX_UPLOAD_FILE_BYTES + 1,
      lastModified: 1,
      arrayBuffer: oversizedRead,
    } as unknown as File;
    const [untouched] = await snapshotClipboardFiles([oversized]);
    expect(oversizedRead).not.toHaveBeenCalled();
    expect(untouched).toBe(oversized);
  });
});
