package com.kakumine.notefable.data

enum class FileBadgeKind {
    Image,
    Pdf,
    Spreadsheet,
    Code,
    Text,
}

data class FileBadgeInfo(
    val kind: FileBadgeKind,
    val label: String,
)

private val CODE_EXTENSION_LABELS = mapOf(
    "json" to "JSON",
    "yaml" to "YAML",
    "yml" to "YAML",
    "xml" to "XML",
    "toml" to "TOML",
    "ini" to "INI",
    "html" to "HTML",
    "htm" to "HTML",
    "css" to "CSS",
    "js" to "JS",
    "jsx" to "JSX",
    "ts" to "TS",
    "tsx" to "TSX",
    "py" to "PY",
    "go" to "GO",
    "rs" to "RS",
    "java" to "JAVA",
    "kt" to "KT",
    // 5-char extension exceeds the 4-char square badge; use generic "CODE" instead of ambiguous "SWF".
    "swift" to "CODE",
    "c" to "C",
    "cpp" to "CPP",
    "h" to "H",
    "hpp" to "HPP",
    "rb" to "RB",
    "php" to "PHP",
    "sql" to "SQL",
    "sh" to "SH",
)

private val CODE_MIME_LABELS = mapOf(
    "application/json" to "JSON",
    "text/json" to "JSON",
    "application/xml" to "XML",
    "text/xml" to "XML",
    "application/javascript" to "JS",
    "text/javascript" to "JS",
    "text/html" to "HTML",
    "text/css" to "CSS",
    "application/x-yaml" to "YAML",
    "text/yaml" to "YAML",
    "application/sql" to "SQL",
    "application/x-sh" to "SH",
)

private fun fileExtension(filename: String): String {
    val trimmed = filename.trim()
    val slash = maxOf(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    val base = if (slash >= 0) trimmed.substring(slash + 1) else trimmed
    val dot = base.lastIndexOf('.')
    if (dot <= 0 || dot == base.lastIndex) return ""
    return base.substring(dot + 1).lowercase()
}

private fun normalizedMime(mimeType: String?): String =
    mimeType.orEmpty().substringBefore(';').trim().lowercase()

/**
 * Resolve a compact semantic badge kind + short uppercase label for any attachment
 * or project file. Mirrors Web (`src/lib/file-badge.ts`) and iOS (`FileBadge.swift`).
 */
fun fileBadgeInfo(filename: String, mimeType: String? = null, isImage: Boolean = false): FileBadgeInfo {
    val mime = normalizedMime(mimeType)
    if (isImage || mime.startsWith("image/")) {
        return FileBadgeInfo(FileBadgeKind.Image, "IMG")
    }

    val ext = fileExtension(filename)

    if (mime == "application/pdf" || ext == "pdf") {
        return FileBadgeInfo(FileBadgeKind.Pdf, "PDF")
    }

    if (ext == "csv" || mime == "text/csv") {
        return FileBadgeInfo(FileBadgeKind.Spreadsheet, "CSV")
    }
    if (ext == "tsv" || mime == "text/tab-separated-values") {
        return FileBadgeInfo(FileBadgeKind.Spreadsheet, "TSV")
    }

    CODE_EXTENSION_LABELS[ext]?.let { return FileBadgeInfo(FileBadgeKind.Code, it) }
    CODE_MIME_LABELS[mime]?.let { return FileBadgeInfo(FileBadgeKind.Code, it) }

    if (ext == "md" || ext == "markdown" || mime == "text/markdown") {
        return FileBadgeInfo(FileBadgeKind.Text, "MD")
    }
    if (ext == "log") {
        return FileBadgeInfo(FileBadgeKind.Text, "LOG")
    }

    return FileBadgeInfo(FileBadgeKind.Text, "TXT")
}

/** Subtitle line for non-image file cards: e.g. `PDF · 42 KiB`, or `PDF` if size is absent. */
fun formatFileMeta(label: String, size: Long): String =
    if (size > 0L) "$label · ${formatUploadSize(size)}" else label
