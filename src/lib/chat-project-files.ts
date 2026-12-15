import { randomUUID } from "crypto";
import { MAX_PROJECT_FILE_BYTES, MAX_PROJECT_FILE_TEXT_CHARS, PROJECT_TEXT_EXTENSIONS } from "@/lib/chat-project-meta";
import { NOTE_IMAGE_EXTENSIONS, safeFileName, sniffImage, uploadFileExtension } from "@/lib/note-file-keys";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";
import { safeSlice } from "@/lib/page-ai/clip";
import { cleanUploadText, decodeUploadText } from "@/lib/upload-text";

const TEXT_EXT_SET = new Set<string>(PROJECT_TEXT_EXTENSIONS);

const TEXT_MIME_BY_EXT: Record<string, string> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  xml: "application/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  jsx: "text/javascript",
  ts: "text/typescript",
  tsx: "text/typescript",
  py: "text/x-python",
  sql: "application/sql",
};

export type ClassifiedProjectFile = {
  kind: "image" | "pdf" | "text";
  extension: string;
  mimeType: string;
  filename: string;
  extractedText: string | null;
};

export function newProjectFilePath(userId: string, extension: string) {
  return `project-files/${userId}/${randomUUID()}.${extension}`;
}

export function isPdfMagic(buffer: Buffer) {
  return buffer.byteLength >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

// Validate & extract text from an uploaded project knowledge file.
export async function prepareProjectFile(buffer: Buffer, rawName: string, rawMimeType?: string): Promise<ClassifiedProjectFile> {
  if (buffer.byteLength === 0) {
    throw new NoteValidationError(msg("Choose a non-empty file to upload."), 400);
  }
  if (buffer.byteLength > MAX_PROJECT_FILE_BYTES) {
    throw new NoteValidationError(msg("Files must be 4 MB or smaller."), 413);
  }

  const filename = safeFileName(rawName) || "file";
  const ext = uploadFileExtension(rawName);

  const sniffedImage = sniffImage(buffer);
  if (sniffedImage) {
    const extension = NOTE_IMAGE_EXTENSIONS[sniffedImage];
    return { kind: "image", extension, mimeType: sniffedImage, filename, extractedText: null };
  }

  if (ext === "pdf" || rawMimeType === "application/pdf") {
    if (!isPdfMagic(buffer)) {
      throw new NoteValidationError(msg("This PDF file could not be read."), 400);
    }
    let extracted = "";
    try {
      const { PDFParse } = await import("pdf-parse");
      const parser = new PDFParse({ data: buffer });
      try {
        const parsed = await parser.getText();
        extracted = safeSlice(cleanUploadText(parsed.text).trim(), MAX_PROJECT_FILE_TEXT_CHARS);
      } finally {
        await parser.destroy();
      }
    } catch {
      throw new NoteValidationError(msg("This PDF file could not be read."), 400);
    }
    return { kind: "pdf", extension: "pdf", mimeType: "application/pdf", filename, extractedText: extracted || null };
  }

  const isAllowedTextExt = Boolean(ext && TEXT_EXT_SET.has(ext));
  const isGenericTextMime = Boolean(rawMimeType?.startsWith("text/")) && !ext;
  if (isAllowedTextExt || isGenericTextMime) {
    // バイナリ判定は復号後に行う。UTF-16 の ASCII 文字にも 0 バイトは含まれる。
    const text = decodeUploadText(buffer);
    if (text.includes("\0")) {
      throw new NoteValidationError(msg("This file type is not supported. Use a PDF, text or code file, or an image (JPEG, PNG, WebP, GIF)."), 400);
    }
    const extension = isAllowedTextExt ? ext : "txt";
    const mimeType = TEXT_MIME_BY_EXT[extension] ?? "text/plain";
    const extracted = safeSlice(text.replace(/\r\n?/g, "\n").trim(), MAX_PROJECT_FILE_TEXT_CHARS);
    return { kind: "text", extension, mimeType, filename, extractedText: extracted || null };
  }

  throw new NoteValidationError(
    msg("This file type is not supported. Use a PDF, text or code file, or an image (JPEG, PNG, WebP, GIF)."),
    400,
  );
}
