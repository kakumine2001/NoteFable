package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatStreamParserTest {
    @Test
    fun `only a true generation flag starts the card`() {
        assertEquals(ChatStreamEvent.ImageGenerating, ChatStreamParser.parseLine("""data: {"generatingImage":true}"""))
        listOf("false", "{}", "\"true\"", "null").forEach {
            assertNull(ChatStreamParser.parseLine("""data: {"generatingImage":$it}"""))
        }
    }

    @Test
    fun `plain JSON string is a text delta`() {
        val event = ChatStreamParser.parseLine("data: \"Hello\\n世界\"")
        assertEquals(ChatStreamEvent.Delta("Hello\n世界"), event)
    }

    @Test
    fun `activity object is surfaced as an activity event`() {
        val event = ChatStreamParser.parseLine("""data: {"activity":{"type":"thought","id":"t1","delta":"hmm"}}""")
        assertTrue(event is ChatStreamEvent.Activity)
        assertEquals("\"thought\"", (event as ChatStreamEvent.Activity).payload["type"].toString())
    }

    @Test
    fun `done object is surfaced with its ids, and incomplete ones are ignored`() {
        val event = ChatStreamParser.parseLine(
            """data: {"done":{"sessionId":"s1","userMessageId":"cu","assistantMessageId":"ca","parentId":"root","active":true,"versions":false,""" +
                """"attachments":false,"proposals":0,"thinkingMs":1200,"model":"gpt-6-luna","reasoningEffort":"MEDIUM",""" +
                """"updatedAt":"2026-12-09T00:00:00.000Z","title":"Plan","future":1}}""",
        )
        assertTrue(event is ChatStreamEvent.Done)
        val done = (event as ChatStreamEvent.Done).info
        assertEquals("ca", done.assistantMessageId)
        assertEquals(1200L, done.thinkingMs)
        assertEquals("Plan", done.title)
        assertEquals("root", done.parentId)
        assertEquals("gpt-6-luna", done.model)
        assertTrue(done.reconcilesLocally)
        assertNull(ChatStreamParser.parseLine("""data: {"done":{"sessionId":"s1"}}"""))
        // 缺少的标志按"需要重读"处理。
        val partial = ChatStreamParser.parseLine("""data: {"done":{"sessionId":"s1","userMessageId":"cu","assistantMessageId":"ca"}}""")
        assertTrue(partial is ChatStreamEvent.Done)
        assertTrue(!(partial as ChatStreamEvent.Done).info.reconcilesLocally)
    }

    @Test
    fun `done marker, blank lines, comments and non data lines are ignored`() {
        listOf("data: [DONE]", "", "   ", ": keep-alive", "event: message", "data:").forEach {
            assertNull("'$it' should be ignored", ChatStreamParser.parseLine(it))
        }
    }

    @Test
    fun `unreadable payloads are ignored instead of ending the stream`() {
        listOf("data: {not json", "data: 42", "data: {\"other\":1}", "data: [1,2]").forEach {
            assertNull("'$it' should be ignored", ChatStreamParser.parseLine(it))
        }
    }

    @Test
    fun `data prefix without a space and trailing carriage return both work`() {
        assertEquals(ChatStreamEvent.Delta("a"), ChatStreamParser.parseLine("data:\"a\"\r"))
    }
}
