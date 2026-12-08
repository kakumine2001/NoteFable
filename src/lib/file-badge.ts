import { formatUploadSize } from "@/lib/client-files";

export type FileBadgeKind = "image" | "pdf" | "spreadsheet" | "code" | "text";

export type FileBadgeInfo = {
  kind: FileBadgeKind;
  label: string;
};

const CODE_EXTENSION_LABELS: Record<string, string> = {
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  xml: "XML",
  toml: "TOML",
  ini: "INI",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  js: "JS",
  jsx: "JSX",
  ts: "TS",
  tsx: "TSX",
  py: "PY",
  go: "GO",
  rs: "RS",
  java: "JAVA",
  kt: "KT",
  // 5-char extension exceeds the 4-char square badge; use generic "CODE" instead of ambiguous "SWF".
  swift: "CODE",
  c: "C",
  cpp: "CPP",
  h: "H",
  hpp: "HPP",
  rb: "RB",
  php: "PHP",
  sql: "SQL",
  sh: "SH",
};

const CODE_MIME_LABELS: Record<string, string> = {
  "application/json": "JSON",
  "text/json": "JSON",
  "application/xml": "XML",
  "text/xml": "XML",
  "application/javascript": "JS",
  "text/javascript": "JS",
  "text/html": "HTML",
  "text/css": "CSS",
  "application/x-yaml": "YAML",
  "text/yaml": "YAML",
  "application/sql": "SQL",
  "application/x-sh": "SH",
};

function fileExtension(filename: string): string {
  const base = filename.trim().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

function normalizedMime(mimeType?: string | null): string {
  return (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * Resolve a compact semantic badge kind + short uppercase label for any attachment
 * or project file. Mirrors Android (`FileBadge.kt`) and iOS (`FileBadge.swift`).
 */
export function getFileBadgeInfo(file: {
  filename: string;
  mimeType?: string | null;
  isImage?: boolean;
}): FileBadgeInfo {
  const mime = normalizedMime(file.mimeType);
  if (file.isImage || mime.startsWith("image/")) {
    return { kind: "image", label: "IMG" };
  }

  const ext = fileExtension(file.filename);

  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", label: "PDF" };
  }

  if (ext === "csv" || mime === "text/csv") {
    return { kind: "spreadsheet", label: "CSV" };
  }
  if (ext === "tsv" || mime === "text/tab-separated-values") {
    return { kind: "spreadsheet", label: "TSV" };
  }

  if (ext && Object.prototype.hasOwnProperty.call(CODE_EXTENSION_LABELS, ext)) {
    return { kind: "code", label: CODE_EXTENSION_LABELS[ext] };
  }
  if (mime && Object.prototype.hasOwnProperty.call(CODE_MIME_LABELS, mime)) {
    return { kind: "code", label: CODE_MIME_LABELS[mime] };
  }

  if (ext === "md" || ext === "markdown" || mime === "text/markdown") {
    return { kind: "text", label: "MD" };
  }
  if (ext === "log") {
    return { kind: "text", label: "LOG" };
  }

  return { kind: "text", label: "TXT" };
}

/** Subtitle line for non-image file cards: e.g. `PDF · 42 KiB`, or `PDF` if size is absent. */
export function formatFileMeta(label: string, size?: number | null): string {
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    return `${label} · ${formatUploadSize(size)}`;
  }
  return label;
}
