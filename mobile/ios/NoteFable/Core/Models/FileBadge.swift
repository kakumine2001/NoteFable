import Foundation

enum FileBadgeKind: String, Equatable, Sendable {
    case image
    case pdf
    case spreadsheet
    case code
    case text
}

struct FileBadgeInfo: Equatable, Sendable {
    let kind: FileBadgeKind
    let label: String
}

private let codeExtensionLabels: [String: String] = [
    "json": "JSON",
    "yaml": "YAML",
    "yml": "YAML",
    "xml": "XML",
    "toml": "TOML",
    "ini": "INI",
    "html": "HTML",
    "htm": "HTML",
    "css": "CSS",
    "js": "JS",
    "jsx": "JSX",
    "ts": "TS",
    "tsx": "TSX",
    "py": "PY",
    "go": "GO",
    "rs": "RS",
    "java": "JAVA",
    "kt": "KT",
    // 5-char extension exceeds the 4-char square badge; use generic "CODE" instead of ambiguous "SWF".
    "swift": "CODE",
    "c": "C",
    "cpp": "CPP",
    "h": "H",
    "hpp": "HPP",
    "rb": "RB",
    "php": "PHP",
    "sql": "SQL",
    "sh": "SH",
]

private let codeMimeLabels: [String: String] = [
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
]

private func fileExtension(_ filename: String) -> String {
    let trimmed = filename.trimmingCharacters(in: .whitespacesAndNewlines)
    let base: Substring
    if let slash = trimmed.lastIndex(where: { $0 == "/" || $0 == "\\" }) {
        base = trimmed[trimmed.index(after: slash)...]
    } else {
        base = trimmed[...]
    }
    guard let dot = base.lastIndex(of: "."),
          dot > base.startIndex,
          base.index(after: dot) < base.endIndex
    else {
        return ""
    }
    return base[base.index(after: dot)...].lowercased()
}

private func normalizedMime(_ mimeType: String?) -> String {
    guard let raw = mimeType else { return "" }
    let head = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
    return head.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
}

/// Resolve a compact semantic badge kind + short uppercase label for any attachment
/// or project file. Mirrors Web (`src/lib/file-badge.ts`) and Android (`FileBadge.kt`).
func fileBadgeInfo(filename: String, mimeType: String? = nil, isImage: Bool = false) -> FileBadgeInfo {
    let mime = normalizedMime(mimeType)
    if isImage || mime.hasPrefix("image/") {
        return FileBadgeInfo(kind: .image, label: "IMG")
    }

    let ext = fileExtension(filename)

    if mime == "application/pdf" || ext == "pdf" {
        return FileBadgeInfo(kind: .pdf, label: "PDF")
    }

    if ext == "csv" || mime == "text/csv" {
        return FileBadgeInfo(kind: .spreadsheet, label: "CSV")
    }
    if ext == "tsv" || mime == "text/tab-separated-values" {
        return FileBadgeInfo(kind: .spreadsheet, label: "TSV")
    }

    if let label = codeExtensionLabels[ext] {
        return FileBadgeInfo(kind: .code, label: label)
    }
    if let label = codeMimeLabels[mime] {
        return FileBadgeInfo(kind: .code, label: label)
    }

    if ext == "md" || ext == "markdown" || mime == "text/markdown" {
        return FileBadgeInfo(kind: .text, label: "MD")
    }
    if ext == "log" {
        return FileBadgeInfo(kind: .text, label: "LOG")
    }

    return FileBadgeInfo(kind: .text, label: "TXT")
}

/// Subtitle line for non-image file cards: e.g. `PDF · 42 KiB`, or `PDF` if size is absent.
func formatFileMeta(label: String, size: Int) -> String {
    size > 0 ? "\(label) · \(formatUploadSize(size))" : label
}
