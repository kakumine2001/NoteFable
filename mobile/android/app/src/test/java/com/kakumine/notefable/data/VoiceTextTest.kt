package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceTextTest {
    @Test
    fun duration() {
        assertEquals("0:00", formatDuration(-1))
        assertEquals("0:00", formatDuration(0))
        assertEquals("0:59", formatDuration(59))
        assertEquals("1:05", formatDuration(65))
        assertEquals("5:00", formatDuration(MAX_VOICE_DURATION_SEC))
    }

    @Test
    fun append() {
        fun checkMerge(draft: String, spoken: String, expected: String) {
            assertEquals(VoiceText(expected, expected.length), mergeTranscribedText(draft, spoken))
        }
        checkMerge("", "  Hello  ", "Hello")
        checkMerge("One", "two", "One two")
        checkMerge("Café", "42", "Café 42")
        checkMerge("line\n", " word ", "line\nword")
        checkMerge("two  ", "spaces", "two  spaces")
        checkMerge("Hello.", "Next sentence.", "Hello. Next sentence.")
        checkMerge("Really?!", "Yes.", "Really?! Yes.")
        checkMerge("She said “Hello.”", "Then left.", "She said “Hello.” Then left.")
        checkMerge("日本語！？", "Next", "日本語！？Next")
        checkMerge("Please bring 3.", "Thanks!", "Please bring 3. Thanks!")
        checkMerge("كيف حالك؟", "أنا بخير.", "كيف حالك؟ أنا بخير.")
        checkMerge("यह ठीक है।", "अब आगे चलें।", "यह ठीक है। अब आगे चलें।")
        checkMerge("Cafe\u0301", "au lait", "Cafe\u0301 au lait")
        checkMerge("3.", "14", "3.14")
        checkMerge("你好。", "Hello", "你好。Hello")
        checkMerge("Look", ", here!", "Look, here!")
        checkMerge("¿", "Qué?", "¿Qué?")
        checkMerge("東京", "Station", "東京Station")
        checkMerge("Hello", "世界", "Hello世界")
        checkMerge("はじめ", "まして", "はじめまして")
        checkMerge("안녕", "하세요", "안녕하세요")
        checkMerge("صباح", "الخير", "صباح الخير")
        checkMerge("Hello", " \n ", "Hello")
        checkMerge("Привет!", "Мир", "Привет! Мир")
        checkMerge("3,", "14", "3,14")
    }

    @Test
    fun insertionAndSelectionUseUtf16Offsets() {
        assertEquals(VoiceText("a one b", 5), mergeTranscribedText("ab", "one", 1))
        assertEquals(VoiceText("Hi\n李!", 4), mergeTranscribedText("Hi\nSam!", "李", 3, 6))
        assertEquals(VoiceText("🎙️", 3), mergeTranscribedText("old", "🎙️", -2, 999))
        assertEquals(VoiceText("a b", 3), mergeTranscribedText("a", "b", 99, 100))
        assertEquals(VoiceText("🌏y", 3), mergeTranscribedText("🌏x", "y", 2, 3))
        assertEquals(VoiceText("draft", 1), mergeTranscribedText("draft", "   ", 1, 4))
    }
}
