package com.kakumine.notefable.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatFindTest {
    private fun units(markdown: String) = ChatFind.answerUnits(markdown)
    private fun texts(markdown: String) = units(markdown).map { it.text }

    @Test
    fun rangesFoldCaseWidthAndKana() {
        val needle = ChatFind.needle("  ＫＹＯＴＯ ")
        assertEquals("kyoto", needle)
        assertEquals(listOf(ChatFindRange(0, 5), ChatFindRange(10, 15)), ChatFind.ranges("Kyoto and kyoto", needle))
        // 平假名和片假名、全角和半角当成一样（网页 search-fold）。
        assertEquals(listOf(ChatFindRange(2, 5)), ChatFind.ranges("京都カフェ", ChatFind.needle("かふぇ")).map { it })
    }

    @Test
    fun rangesUseUtf16OffsetsAndDoNotOverlap() {
        // 😀 是两个 UTF-16 字（和网页一样数）。
        assertEquals(listOf(ChatFindRange(3, 6)), ChatFind.ranges("😀 abc", "abc"))
        assertEquals(listOf(ChatFindRange(0, 2), ChatFindRange(2, 4)), ChatFind.ranges("aaaa", "aa"))
        assertTrue(ChatFind.ranges("text", ChatFind.needle("   ")).isEmpty())
    }

    @Test
    fun userUnitsSplitQuoteAndBody() {
        assertEquals(
            listOf(ChatFindUnit(ChatFind.USER_QUOTE, "the quote"), ChatFindUnit(ChatFind.USER_BODY, "why?")),
            ChatFind.userUnits("> the quote\n\nwhy?"),
        )
        assertEquals(listOf(ChatFindUnit(ChatFind.USER_BODY, "plain")), ChatFind.userUnits("plain"))
        assertTrue(ChatFind.userUnits("").isEmpty())
    }

    @Test
    fun answerUnitsFollowTheRenderedBlocks() {
        val markdown = """
            ## Day 1 — **Higashiyama**

            Walk to *Kiyomizu*-dera, then [Ninenzaka](https://example.com).

            - **Morning:** Kiyomizu-dera
            - Afternoon: Yasaka

            | Time | Stop |
            |---|---|
            | 09:00 | Kiyomizu-dera |

            ```kotlin
            val kiyomizu = 1
            ```
        """.trimIndent()
        assertEquals(
            listOf(
                "Day 1 — Higashiyama",
                "Walk to Kiyomizu-dera, then Ninenzaka.",
                "Morning: Kiyomizu-dera",
                "Afternoon: Yasaka",
                "Time", "Stop", "09:00", "Kiyomizu-dera",
                "val kiyomizu = 1",
            ),
            texts(markdown).map { it.trim() },
        )
        // 键在同一条回答里不重复。
        val keys = units(markdown).map { it.key }
        assertEquals(keys.size, keys.toSet().size)
    }

    @Test
    fun boldSplitTextStillMatchesAsOne() {
        val entries = listOf(ChatFindEntry("a1", units("Visit **Kiyo**mizu early.")))
        assertEquals(listOf(ChatFindMatch("a1", ChatFind.paragraphKey("", firstNodeAt(0)), 0)), ChatFind.matches(entries, "kiyomizu"))
    }

    @Test
    fun blockQuotesAreSearchedWithTheirOwnKeys() {
        val list = units("Intro\n\n> Quoted kyoto line\n\nOutro")
        assertEquals(listOf("Intro", "Quoted kyoto line", "Outro"), list.map { it.text.trim() })
        assertTrue(list[1].key.startsWith("q"))
    }

    @Test
    fun mathIsNotSearched() {
        val list = units("Energy ${'$'}E = mc^2${'$'} here\n\n${'$'}${'$'}\nx^2\n${'$'}${'$'}")
        // 行内公式换成占位符（长度不变），独立公式整段不找。
        assertEquals(1, list.size)
        assertTrue(ChatFind.INLINE_PLACEHOLDER in list[0].text)
        assertTrue(ChatFind.ranges(list[0].text, "mc").isEmpty())
        assertEquals(1, ChatFind.ranges(list[0].text, "here").size)
    }

    @Test
    fun controllerStepsWrapsAndRefreshKeepsThePosition() {
        val find = ChatFindController()
        val entries = listOf(
            ChatFindEntry("u1", ChatFind.userUnits("kyoto kyoto")),
            ChatFindEntry("a1", units("Kyoto station")),
        )
        find.open("s1")
        assertEquals("s1", find.openFor)
        find.setQuery("kyoto", entries)
        assertEquals(3, find.count)
        assertEquals(0, find.index)
        assertEquals(1, find.revealTick)
        find.step(forward = false)
        assertEquals(2, find.index)
        assertEquals(ChatFindMatch("a1", units("Kyoto station")[0].key, 0), find.current)
        find.step(forward = true)
        assertEquals(0, find.index)
        find.step(forward = true)
        find.step(forward = true)
        // 内容变短：停在最后一处，不滚（revealTick 不变）。
        val tick = find.revealTick
        find.refresh(entries.take(1))
        assertEquals(2, find.count)
        assertEquals(1, find.index)
        assertEquals(tick, find.revealTick)
        find.close()
        assertNull(find.openFor)
        assertEquals("", find.query)
        assertEquals(0, find.count)
        assertNull(find.highlight)
    }

    @Test
    fun noMatchLeavesNothingSelected() {
        val find = ChatFindController()
        find.setQuery("zzqx", listOf(ChatFindEntry("a1", units("Kyoto"))))
        assertEquals(0, find.count)
        assertEquals(-1, find.index)
        assertNull(find.current)
        find.step(forward = true)
        assertEquals(-1, find.index)
    }

    @Test
    fun highlightMarksOnlyTheCurrentOccurrence() {
        val highlight = ChatFindHighlight("ab", ChatFindMatch("m", "body", 1))
        assertEquals(
            listOf(ChatFindSpan(0, 2, current = false), ChatFindSpan(3, 5, current = true)),
            highlight.spans("m", "body", "ab ab"),
        )
        assertEquals(listOf(false, false), highlight.spans("other", "body", "ab ab").map { it.current })
    }

    @Test
    fun rangesKeepComplexEmojiIntactAndMatchVoicedWa() {
        val emoji = "👩🏾‍💻"
        val text = "${emoji}漢字"
        assertEquals(listOf(ChatFindRange(0, emoji.length)), ChatFind.ranges(text, ChatFind.needle("👩")))
        assertEquals(listOf(ChatFindRange(0, emoji.length)), ChatFind.ranges(text, ChatFind.needle("💻")))
        assertEquals(listOf(ChatFindRange(emoji.length, text.length)), ChatFind.ranges(text, ChatFind.needle("漢字")))
        val voiced = "わﾞとヷ"
        assertEquals(listOf(ChatFindRange(0, 2), ChatFindRange(3, 4)), ChatFind.ranges(voiced, ChatFind.needle("わﾞ")))
        assertEquals(listOf(ChatFindRange(0, 2), ChatFindRange(3, 4)), ChatFind.ranges(voiced, ChatFind.needle("ヷ")))
    }

    @Test
    fun entriesReuseUnitsOfUnchangedMessages() {
        val find = ChatFindController()
        val messages = listOf(UiMessage("1", MessageRole.User, "hello kyoto"), UiMessage("2", MessageRole.Assistant, "Kyoto **trip**"))
        val first = find.entries(messages) { it.content }
        val second = find.entries(messages) { it.content }
        assertTrue(first[1].units === second[1].units)
        assertEquals(listOf("u" to "hello kyoto"), listOf("u" to first[0].units.single().text))
    }

    /** 回答里第一个块（段落）的节点（测试里用它的起点算键）。 */
    private fun firstNodeAt(offset: Int) = object : org.intellij.markdown.ast.ASTNode {
        override val type = org.intellij.markdown.MarkdownElementTypes.PARAGRAPH
        override val startOffset = offset
        override val endOffset = offset
        override val parent: org.intellij.markdown.ast.ASTNode? = null
        override val children: List<org.intellij.markdown.ast.ASTNode> = emptyList()
    }
}
