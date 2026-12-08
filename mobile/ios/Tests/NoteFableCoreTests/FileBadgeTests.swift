import XCTest
@testable import NoteFableCore

final class FileBadgeTests: XCTestCase {
    func testClassifiesCommonFilesConsistently() {
        XCTAssertEqual(fileBadgeInfo(filename: "photo.png", mimeType: "image/png"), FileBadgeInfo(kind: .image, label: "IMG"))
        XCTAssertEqual(fileBadgeInfo(filename: "scan.bin", isImage: true), FileBadgeInfo(kind: .image, label: "IMG"))
        XCTAssertEqual(fileBadgeInfo(filename: "Export repro.pdf", mimeType: "application/pdf"), FileBadgeInfo(kind: .pdf, label: "PDF"))
        XCTAssertEqual(fileBadgeInfo(filename: "report.PDF", mimeType: ""), FileBadgeInfo(kind: .pdf, label: "PDF"))
        XCTAssertEqual(fileBadgeInfo(filename: "Q4_metrics.csv", mimeType: "text/csv"), FileBadgeInfo(kind: .spreadsheet, label: "CSV"))
        XCTAssertEqual(fileBadgeInfo(filename: "export.tsv", mimeType: ""), FileBadgeInfo(kind: .spreadsheet, label: "TSV"))
        XCTAssertEqual(fileBadgeInfo(filename: "config.json", mimeType: "application/json"), FileBadgeInfo(kind: .code, label: "JSON"))
        XCTAssertEqual(fileBadgeInfo(filename: "docker.yml", mimeType: "text/plain"), FileBadgeInfo(kind: .code, label: "YAML"))
        XCTAssertEqual(fileBadgeInfo(filename: "App.swift", mimeType: "text/plain"), FileBadgeInfo(kind: .code, label: "CODE"))
        XCTAssertEqual(fileBadgeInfo(filename: "notes.md", mimeType: "text/markdown"), FileBadgeInfo(kind: .text, label: "MD"))
        XCTAssertEqual(fileBadgeInfo(filename: "README.markdown", mimeType: ""), FileBadgeInfo(kind: .text, label: "MD"))
        XCTAssertEqual(fileBadgeInfo(filename: "server.log", mimeType: "text/plain"), FileBadgeInfo(kind: .text, label: "LOG"))
        XCTAssertEqual(fileBadgeInfo(filename: "draft.txt", mimeType: "text/plain"), FileBadgeInfo(kind: .text, label: "TXT"))
        XCTAssertEqual(fileBadgeInfo(filename: ".gitignore", mimeType: "text/plain"), FileBadgeInfo(kind: .text, label: "TXT"))
    }

    func testFallsBackToMimeTypeWithoutExtension() {
        XCTAssertEqual(fileBadgeInfo(filename: "blob", mimeType: "application/pdf"), FileBadgeInfo(kind: .pdf, label: "PDF"))
        XCTAssertEqual(fileBadgeInfo(filename: "blob", mimeType: "text/csv; charset=utf-8"), FileBadgeInfo(kind: .spreadsheet, label: "CSV"))
        XCTAssertEqual(fileBadgeInfo(filename: "blob", mimeType: "application/json"), FileBadgeInfo(kind: .code, label: "JSON"))
        XCTAssertEqual(fileBadgeInfo(filename: "blob", mimeType: "text/markdown"), FileBadgeInfo(kind: .text, label: "MD"))
    }

    func testFormatsSubtitleMeta() {
        XCTAssertEqual(formatFileMeta(label: "PDF", size: 128 * 1024), "PDF · 0.1 MiB")
        XCTAssertEqual(formatFileMeta(label: "CSV", size: 42 * 1024), "CSV · 42 KiB")
        XCTAssertEqual(formatFileMeta(label: "TXT", size: 0), "TXT")
        XCTAssertEqual(formatFileMeta(label: "MD", size: -1), "MD")
    }
}
