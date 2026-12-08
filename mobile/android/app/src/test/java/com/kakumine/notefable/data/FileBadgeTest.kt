package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Test

class FileBadgeTest {
    @Test
    fun classifiesCommonFilesConsistently() {
        assertEquals(FileBadgeInfo(FileBadgeKind.Image, "IMG"), fileBadgeInfo("photo.png", "image/png"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Image, "IMG"), fileBadgeInfo("scan.bin", isImage = true))
        assertEquals(FileBadgeInfo(FileBadgeKind.Pdf, "PDF"), fileBadgeInfo("Export repro.pdf", "application/pdf"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Pdf, "PDF"), fileBadgeInfo("report.PDF", ""))
        assertEquals(FileBadgeInfo(FileBadgeKind.Spreadsheet, "CSV"), fileBadgeInfo("Q4_metrics.csv", "text/csv"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Spreadsheet, "TSV"), fileBadgeInfo("export.tsv", ""))
        assertEquals(FileBadgeInfo(FileBadgeKind.Code, "JSON"), fileBadgeInfo("config.json", "application/json"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Code, "YAML"), fileBadgeInfo("docker.yml", "text/plain"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Code, "CODE"), fileBadgeInfo("App.swift", "text/plain"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "MD"), fileBadgeInfo("notes.md", "text/markdown"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "MD"), fileBadgeInfo("README.markdown", ""))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "LOG"), fileBadgeInfo("server.log", "text/plain"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "TXT"), fileBadgeInfo("draft.txt", "text/plain"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "TXT"), fileBadgeInfo(".gitignore", "text/plain"))
    }

    @Test
    fun fallsBackToMimeTypeWithoutExtension() {
        assertEquals(FileBadgeInfo(FileBadgeKind.Pdf, "PDF"), fileBadgeInfo("blob", "application/pdf"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Spreadsheet, "CSV"), fileBadgeInfo("blob", "text/csv; charset=utf-8"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Code, "JSON"), fileBadgeInfo("blob", "application/json"))
        assertEquals(FileBadgeInfo(FileBadgeKind.Text, "MD"), fileBadgeInfo("blob", "text/markdown"))
    }

    @Test
    fun formatsSubtitleMeta() {
        assertEquals("PDF · 0.1 MiB", formatFileMeta("PDF", 128L * 1024L))
        assertEquals("CSV · 42 KiB", formatFileMeta("CSV", 42L * 1024L))
        assertEquals("TXT", formatFileMeta("TXT", 0L))
        assertEquals("MD", formatFileMeta("MD", -1L))
    }
}
