package com.kakumine.notefable.ui

import androidx.compose.ui.text.style.LineBreak
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DisplayHeadingTest {

    @Test
    fun usesZeroLetterSpacing_disablesNegativeTrackingForComplexScriptsAndRtl() {
        assertTrue(usesZeroLetterSpacing("वर्कस्पेस", rtl = false))
        assertTrue(usesZeroLetterSpacing("नई चैट", rtl = false))
        assertTrue(usesZeroLetterSpacing("พื้นที่ทำงาน", rtl = false))
        assertTrue(usesZeroLetterSpacing("محادثة جديدة", rtl = true))
        assertTrue(usesZeroLetterSpacing("مساحة العمل", rtl = false))
        assertTrue(usesZeroLetterSpacing("New chat", rtl = true))

        assertFalse(usesZeroLetterSpacing("New chat", rtl = false))
        assertFalse(usesZeroLetterSpacing("新しいチャット", rtl = false))
        assertFalse(usesZeroLetterSpacing("ワークスペース", rtl = false))
        assertFalse(usesZeroLetterSpacing("Пространство", rtl = false))
        assertFalse(usesZeroLetterSpacing("Arbeitsbereich", rtl = false))
        assertFalse(usesZeroLetterSpacing("Đoạn chat mới", rtl = false))
    }

    @Test
    fun hasAwkwardHeadingWrap_flagsOrphanAndMidWordBreaksButAllowsBalancedMultiWord() {
        // Single line is never awkward.
        assertFalse(hasAwkwardHeadingWrap("新しいチャット", listOf(0..7)))

        // Japanese single-character orphan ("新しいチャッ" / "ト").
        assertTrue(hasAwkwardHeadingWrap("新しいチャット", listOf(0..6, 6..7)))

        // Japanese workspace single-character orphan ("ワークスペー" / "ス").
        assertTrue(hasAwkwardHeadingWrap("ワークスペース", listOf(0..6, 6..7)))

        // Russian single word split mid-word ("Пространств" / "о").
        assertTrue(hasAwkwardHeadingWrap("Пространство", listOf(0..11, 11..12)))

        // Multi-word French wrapping cleanly at whitespace ("Nouvelle " / "discussion") is fine.
        assertFalse(hasAwkwardHeadingWrap("Nouvelle discussion", listOf(0..9, 9..19)))

        // Multi-word string leaving a 1-character orphan on the last line is awkward.
        assertTrue(hasAwkwardHeadingWrap("Hello world a", listOf(0..12, 12..13)))

        // Multi-word string breaking mid-word ("Nouvelle discus" / "sion") is awkward.
        assertTrue(hasAwkwardHeadingWrap("Nouvelle discussion", listOf(0..15, 15..19)))
    }

    @Test
    fun selectDisplayHeadingFontSizeSp_stepsDownForNarrowSingleWordAndPreservesLargeFontFallback() {
        val ja = "新しいチャット"
        // Fits on 1 line at 30sp, wraps as 6+1 at 31-32sp.
        val chosen = selectDisplayHeadingFontSizeSp(
            text = ja,
            maxFontSizeSp = 32f,
            minFontSizeSp = 24f,
        ) { size ->
            if (size <= 30f) listOf(0..7) else listOf(0..6, 6..7)
        }
        assertEquals(30f, chosen, 0.001f)

        // Accessibility large font: even at minFontSizeSp it still wraps awkwardly -> keep maxFontSizeSp
        // so we don't shrink accessibility text pointlessly.
        val fallback = selectDisplayHeadingFontSizeSp(
            text = ja,
            maxFontSizeSp = 32f,
            minFontSizeSp = 24f,
        ) { listOf(0..6, 6..7) }
        assertEquals(32f, fallback, 0.001f)

        // Balanced multi-word wrap keeps maxFontSizeSp immediately.
        val fr = selectDisplayHeadingFontSizeSp(
            text = "Nouvelle discussion",
            maxFontSizeSp = 32f,
            minFontSizeSp = 24f,
        ) { listOf(0..9, 9..19) }
        assertEquals(32f, fr, 0.001f)
    }

    @Test
    fun headingLineBreakFor_usesPhraseSimpleForCjkAndBalancedHeadingForOthers() {
        val jaBreak = headingLineBreakFor("ワークスペースから追加")
        assertEquals(LineBreak.Strategy.Simple, jaBreak.strategy)
        assertEquals(LineBreak.WordBreak.Phrase, jaBreak.wordBreak)

        val enBreak = headingLineBreakFor("Add from Workspace")
        assertEquals(LineBreak.Strategy.Balanced, enBreak.strategy)
    }
}
