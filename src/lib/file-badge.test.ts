import { describe, expect, it } from "vitest";
import { formatFileMeta, getFileBadgeInfo } from "@/lib/file-badge";

describe("getFileBadgeInfo", () => {
  it("classifies images, PDFs, spreadsheets, code/data, and text files consistently", () => {
    expect(getFileBadgeInfo({ filename: "photo.png", mimeType: "image/png" })).toEqual({ kind: "image", label: "IMG" });
    expect(getFileBadgeInfo({ filename: "scan.bin", isImage: true })).toEqual({ kind: "image", label: "IMG" });
    expect(getFileBadgeInfo({ filename: "Export repro.pdf", mimeType: "application/pdf" })).toEqual({ kind: "pdf", label: "PDF" });
    expect(getFileBadgeInfo({ filename: "report.PDF", mimeType: "" })).toEqual({ kind: "pdf", label: "PDF" });
    expect(getFileBadgeInfo({ filename: "Q4_metrics.csv", mimeType: "text/csv" })).toEqual({ kind: "spreadsheet", label: "CSV" });
    expect(getFileBadgeInfo({ filename: "export.tsv", mimeType: "" })).toEqual({ kind: "spreadsheet", label: "TSV" });
    expect(getFileBadgeInfo({ filename: "config.json", mimeType: "application/json" })).toEqual({ kind: "code", label: "JSON" });
    expect(getFileBadgeInfo({ filename: "docker.yml", mimeType: "text/plain" })).toEqual({ kind: "code", label: "YAML" });
    expect(getFileBadgeInfo({ filename: "App.swift", mimeType: "text/plain" })).toEqual({ kind: "code", label: "CODE" });
    expect(getFileBadgeInfo({ filename: "notes.md", mimeType: "text/markdown" })).toEqual({ kind: "text", label: "MD" });
    expect(getFileBadgeInfo({ filename: "README.markdown", mimeType: "" })).toEqual({ kind: "text", label: "MD" });
    expect(getFileBadgeInfo({ filename: "server.log", mimeType: "text/plain" })).toEqual({ kind: "text", label: "LOG" });
    expect(getFileBadgeInfo({ filename: "draft.txt", mimeType: "text/plain" })).toEqual({ kind: "text", label: "TXT" });
    expect(getFileBadgeInfo({ filename: "noext", mimeType: "text/plain; charset=utf-8" })).toEqual({ kind: "text", label: "TXT" });
  });

  it("falls back to MIME type when filename has no extension", () => {
    expect(getFileBadgeInfo({ filename: "blob", mimeType: "application/pdf" })).toEqual({ kind: "pdf", label: "PDF" });
    expect(getFileBadgeInfo({ filename: "blob", mimeType: "text/csv; charset=utf-8" })).toEqual({ kind: "spreadsheet", label: "CSV" });
    expect(getFileBadgeInfo({ filename: "blob", mimeType: "application/json" })).toEqual({ kind: "code", label: "JSON" });
    expect(getFileBadgeInfo({ filename: "blob", mimeType: "text/markdown" })).toEqual({ kind: "text", label: "MD" });
  });

  it("handles dotfiles and prototype property names safely", () => {
    expect(getFileBadgeInfo({ filename: ".gitignore", mimeType: "text/plain" })).toEqual({ kind: "text", label: "TXT" });
    expect(getFileBadgeInfo({ filename: "a.constructor", mimeType: "" })).toEqual({ kind: "text", label: "TXT" });
  });
});

describe("formatFileMeta", () => {
  it("appends formatted size when positive and omits it otherwise", () => {
    expect(formatFileMeta("PDF", 128 * 1024)).toBe("PDF · 0.1 MiB");
    expect(formatFileMeta("CSV", 42 * 1024)).toBe("CSV · 42 KiB");
    expect(formatFileMeta("TXT", 0)).toBe("TXT");
    expect(formatFileMeta("MD", null)).toBe("MD");
    expect(formatFileMeta("JSON", undefined)).toBe("JSON");
  });
});
