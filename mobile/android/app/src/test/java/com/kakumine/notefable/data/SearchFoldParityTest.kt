package com.kakumine.notefable.data

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 用网页实现算出的用例（scripts/gen-native-search-fold-cases.ts 生成的 search-fold-cases.json）核对 Kotlin 版折叠。
 * 输入和 src/lib/search-fold.test.ts 相同。
 */
class SearchFoldParityTest {
    private val cases: JsonObject by lazy {
        val text = javaClass.classLoader!!.getResourceAsStream("search-fold-cases.json")!!.readBytes().decodeToString()
        Json.parseToJsonElement(text).jsonObject
    }

    private fun JsonObject.str(key: String) = this[key]!!.jsonPrimitive.content
    private fun JsonObject.strings(key: String) = this[key]!!.jsonArray.map { it.jsonPrimitive.content }
    private fun JsonObject.ints(key: String) = this[key]!!.jsonArray.map { it.jsonPrimitive.int }
    private fun list(key: String) = (cases[key] as JsonArray).map { it.jsonObject }

    @Test
    fun `folding and the position map match the web`() {
        val fold = list("fold")
        assertTrue(fold.size > 20)
        for (case in fold) {
            val input = case.str("input")
            assertEquals(input, case.str("folded"), SearchFold.foldSearchText(input))
            val map = SearchFold.foldWithMap(input)
            assertEquals(input, case.str("mapped"), map.folded)
            assertEquals(input, case.ints("starts"), map.starts.toList())
            assertEquals(input, case.ints("ends"), map.ends.toList())
        }
    }

    @Test
    fun `match ranges and term counts match the web`() {
        for (case in list("ranges")) {
            val text = case.str("text")
            val expected = case["ranges"]!!.jsonArray.map { it.jsonObject.let { r -> SearchFold.TextRange(r["start"]!!.jsonPrimitive.int, r["end"]!!.jsonPrimitive.int) } }
            assertEquals(text, expected, SearchFold.findTermRanges(text, case.strings("terms")))
        }
        for (case in list("counts")) {
            assertEquals(case.str("text"), case["count"]!!.jsonPrimitive.int, SearchFold.countMatchedTerms(case.str("text"), case.strings("terms")))
        }
    }

    @Test
    fun `snippets and parsed terms match the web`() {
        for (case in list("snippets")) {
            val body = case["body"].takeIf { it != JsonNull }?.jsonPrimitive?.content
            assertEquals(body, case.str("snippet"), SearchFold.buildSearchSnippet(body, case.strings("terms")))
        }
        for (case in list("terms")) {
            assertEquals(case.str("query"), case.strings("terms"), SearchFold.parseSearchTerms(case.str("query")))
        }
    }

    @Test
    fun `split highlight keeps the original characters`() {
        assertEquals(
            listOf("ＡＰＩ" to true, "設計と " to false, "Api" to true),
            SearchFold.splitHighlight("ＡＰＩ設計と Api", listOf("api")),
        )
        assertEquals(emptyList<Pair<String, Boolean>>(), SearchFold.splitHighlight("", listOf("a")))
    }

    @Test
    fun `unifies hiragana wa with voiced mark and katakana va`() {
        for (variant in listOf("わﾞ", "わ\u3099", "ﾜﾞ", "ワ\u3099", "ヷ")) {
            assertEquals(variant, "ヷ", SearchFold.foldSearchText(variant))
        }
        assertEquals("ヸ", SearchFold.foldSearchText("ゐﾞ"))
        assertEquals("ヹ", SearchFold.foldSearchText("ゑﾞ"))
        assertEquals("ヺ", SearchFold.foldSearchText("をﾞ"))
        val sample = "わﾞとﾜﾞとヷ"
        val marked = SearchFold.findTermRanges(sample, listOf(SearchFold.foldSearchText("わﾞ"))).map { sample.substring(it.start, it.end) }
        assertEquals(listOf("わﾞ", "ﾜﾞ", "ヷ"), marked)
    }

    @Test
    fun `keeps emoji modifiers, flags and ZWJ sequences intact when highlighting components`() {
        val sample = "中👩🏾‍💻🇯🇵👍🏽文"
        val marked = SearchFold.findTermRanges(sample, listOf("💻", "🇯", "👍")).map { sample.substring(it.start, it.end) }
        assertEquals(listOf("👩🏾‍💻", "🇯🇵", "👍🏽"), marked)
        val womanMarked = SearchFold.findTermRanges("👩🏾‍💻漢字", listOf("👩")).map { "👩🏾‍💻漢字".substring(it.start, it.end) }
        assertEquals(listOf("👩🏾‍💻"), womanMarked)
    }

    @Test
    fun `snippet preserves composed emoji, flags, dakuten clusters and long half-width matches`() {
        for (cluster in listOf("👩🏾‍💻", "🇯🇵", "ﾃﾞ", "e\u0301")) {
            val body = "x".repeat(159) + cluster + "y".repeat(50)
            assertEquals("x".repeat(159) + cluster + "…", SearchFold.buildSearchSnippet(body, emptyList()))
            val before = cluster + "前".repeat(39)
            assertEquals("…" + before + "会議", SearchFold.buildSearchSnippet("x".repeat(100) + before + "会議", listOf("会議")))
        }
        val long = "ﾃﾞ".repeat(80)
        assertTrue(SearchFold.buildSearchSnippet("前".repeat(100) + long, listOf("デ".repeat(80))).contains(long))
        // 超过边界上限的超大组合串不会抛 StringIndexOutOfBoundsException。
        val zalgo = "a" + "\u0301".repeat(250) + "target"
        val snippet = SearchFold.buildSearchSnippet(zalgo, listOf("target"))
        assertTrue(snippet.contains("target"))
        // 即使超大组合串横跨整个窗口两端（start > end），也不会越界崩溃。
        SearchFold.buildSearchSnippet("x".repeat(10) + "a" + "\u0301".repeat(250) + "y", listOf("y"))
    }
}
