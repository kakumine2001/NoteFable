package com.kakumine.notefable.data

import com.kakumine.notefable.newFaviconOkHttpClient
import com.kakumine.notefable.ui.ChatFind
import com.kakumine.notefable.ui.MessageRole
import com.kakumine.notefable.ui.UiMessage
import com.kakumine.notefable.ui.answerMarkdown
import com.kakumine.notefable.ui.displayedAnswer
import com.kakumine.notefable.ui.displayedAnswerWithCitations
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatCitationsTest {
    @Test
    fun separatesAnInterruptedAnswerFromTheNoticeWhileKeepingCitations() {
        val body = "Reply 🦉"
        val markdown = "$body\n\nSources:\n- [Docs](<https://example.org/a>)"
        val failure = FailureInfo(markdown.length + 2, "Stream ended.")
        val message = UiMessage(
            "a", MessageRole.Assistant, "$markdown\n\nRequest failed: Stream ended.",
            activity = listOf(ActivityStep.Failure("f", failure)),
        )
        val parts = message.displayedAnswerWithCitations(SystemText.Empty.translator("en"))
        assertEquals(markdown, message.answerMarkdown)
        assertEquals(body, parts.body)
        assertEquals(1, parts.citations.size)
        assertEquals("", message.copy(content = "Request failed: Stream ended.", failure = failure.copy(offset = 0)).answerMarkdown)
        assertEquals(message.content, message.copy(activity = emptyList()).answerMarkdown)
    }

    @Test
    fun sourceIconMatchesWebWithoutArticlePathOrQuery() {
        val result = ChatCitations.split("Answer\n\nSources:\n- [YOUTRUST](<https://youtrust.jp/articles/1?q=test#post>)")
        assertEquals("https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://youtrust.jp", result.citations.single().faviconUrl)
    }

    @Test
    fun fencedListItems() {
        val footer = "\n\nSources:\n- [Docs](<https://developer.mozilla.org/>)"
        for (body in listOf("- ```js\n  f()\n  ```\n\nConclusion", "10. ~~~js\n    f()\n    ~~~", "* ```js\n  f()\n\nConclusion")) {
            assertEquals(body, ChatCitations.split(body + footer).body)
        }
        assertTrue(ChatCitations.split("~~~md\n- ~~~" + footer).citations.isEmpty())
    }

    @Test
    fun legacyLineEndingsAndDomainOnlyTitles() {
        val parsed = ChatCitations.split("Answer\r\n\r\nSources:\r\n- [note.com](<https://note.com/1>)\r\n- [Second](<https://note.com/2>)")
        assertEquals("Answer", parsed.body)
        assertEquals(listOf(false, true), parsed.citations.map { it.hasDistinctTitle })
    }


    @Test
    fun `parses exact trailing formatWebCitations including old chats and encoded urls`() {
        val raw = buildString {
            append("通常の回答です。\n\n詳しくはこちら。")
            append("\n\nSources:\n")
            append("- [Qiita](<https://www.qiita.com/>)\n")
            append("- [Docs Guide](<https://example.com/a_(b)?x=%3C1%3E>)\n")
            append("- [AI時代に始める大企業での内製開発](<https://note.com/marui_unite/n/nbca5a4604840>)")
        }

        val split = ChatCitations.split(raw)
        assertEquals("通常の回答です。\n\n詳しくはこちら。", split.body)
        assertEquals(3, split.citations.size)

        assertEquals("Qiita", split.citations[0].title)
        assertEquals("https://www.qiita.com/", split.citations[0].url)
        assertEquals("qiita.com", split.citations[0].host)
        assertEquals("qiita.com", split.citations[0].faviconDomain)
        assertEquals(ChatCitations.FAVICON_ENDPOINT + "qiita.com", split.citations[0].faviconUrl)

        assertEquals("Docs Guide", split.citations[1].title)
        assertEquals("https://example.com/a_(b)?x=%3C1%3E", split.citations[1].url)
        assertEquals("example.com", split.citations[1].host)

        assertEquals("AI時代に始める大企業での内製開発", split.citations[2].title)
        assertEquals("note.com", split.citations[2].host)
    }

    @Test
    fun `deduplicates citations by URL while keeping distinct articles on same site`() {
        val raw = """
            Summary text.

            Sources:
            - [First](<https://note.com/a/1>)
            - [Duplicate](<https://note.com/a/1>)
            - [Second on Note](<https://note.com/a/2>)
            - [Qiita](<https://qiita.com/>)
            - [CodeZine](<https://codezine.jp/>)
            - [Marui](<https://marui-unite.co.jp/about>)
        """.trimIndent()

        val split = ChatCitations.split(raw)
        assertEquals("Summary text.", split.body)
        assertEquals(5, split.citations.size)
        assertEquals(
            listOf("First", "Second on Note", "Qiita", "CodeZine", "Marui"),
            split.citations.map { it.title },
        )

        val distinct = ChatCitations.distinctSiteCitations(split.citations, limit = 3)
        assertEquals(listOf("note.com", "qiita.com", "codezine.jp"), distinct.map { it.host })
    }

    @Test
    fun `handles Google redirect links with domain as title`() {
        val raw = """
            Answer body.

            Sources:
            - [qiita.com](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ1>)
            - [www.marui-unite.co.jp](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ2>)
            - [qiita.com](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ3>)
            - [Jetpack Compose](<https://www.google.com/url?q=https://developer.android.com/compose&sa=U>)
            - [Opaque Title](<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ4>)
        """.trimIndent()

        val split = ChatCitations.split(raw)
        assertEquals(5, split.citations.size)

        // Vertex grounding redirect with bare domain title uses that domain for host & favicon, while keeping redirect URL.
        assertEquals("qiita.com", split.citations[0].host)
        assertEquals("qiita.com", split.citations[0].faviconDomain)
        assertEquals("https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQ1", split.citations[0].url)
        assertEquals(ChatCitations.FAVICON_ENDPOINT + "qiita.com", split.citations[0].faviconUrl)

        assertEquals("marui-unite.co.jp", split.citations[1].host)
        assertEquals("marui-unite.co.jp", split.citations[1].faviconDomain)

        // google.com/url extracts target host when title is not a domain.
        assertEquals("developer.android.com", split.citations[3].host)
        assertEquals("developer.android.com", split.citations[3].faviconDomain)

        // Opaque Vertex redirect whose title is not a domain does not request a Google favicon.
        assertEquals("vertexaisearch.cloud.google.com", split.citations[4].host)
        assertNull(split.citations[4].faviconDomain)
        assertNull(split.citations[4].faviconUrl)

        // Distinct sites collapse duplicate qiita.com redirect entries.
        val distinct = ChatCitations.distinctSiteCitations(split.citations, limit = 3)
        assertEquals(listOf("qiita.com", "marui-unite.co.jp", "developer.android.com"), distinct.map { it.host })
    }

    @Test
    fun `preserves normal markdown when format does not strictly match formatWebCitations`() {
        val cases = listOf(
            // Standard markdown links without <...>
            "Answer\n\nSources:\n- [Qiita](https://qiita.com/)",
            // Sources section in the middle of the message
            "Intro\n\nSources:\n- [Qiita](<https://qiita.com/>)\n\nClosing paragraph.",
            // Only single newline before Sources:
            "Answer\nSources:\n- [Qiita](<https://qiita.com/>)",
            // Markdown heading instead of exact "Sources:"
            "Answer\n\n## Sources:\n- [Qiita](<https://qiita.com/>)",
            // Non-citation bullet mixed into the list
            "Answer\n\nSources:\n- [Qiita](<https://qiita.com/>)\n- plain note",
            // Unsafe scheme
            "Answer\n\nSources:\n- [Bad](<javascript:alert(1)>)",
            "Answer\n\nSources:\n- [Mail](<mailto:test@example.com>)",
            // Embedded userinfo credentials
            "Answer\n\nSources:\n- [Phish](<https://qiita.com@evil.com/>)",
            // Inside an unclosed fenced code block
            "```markdown\nExample\n\nSources:\n- [Qiita](<https://qiita.com/>)",
            // Brackets inside title (formatWebCitations strips them)
            "Answer\n\nSources:\n- [Bad [Title]](<https://qiita.com/>)",
        )

        for (raw in cases) {
            val split = ChatCitations.split(raw)
            assertEquals("Expected untouched body for: $raw", raw, split.body)
            assertTrue("Expected empty citations for: $raw", split.citations.isEmpty())
        }
    }

    @Test
    fun `validates public DNS hostnames only and never passes full URLs or private hosts to favicon endpoint`() {
        assertEquals("qiita.com", ChatCitations.validatedPublicDnsHost("qiita.com"))
        assertEquals("qiita.com", ChatCitations.validatedPublicDnsHost("WWW.QIITA.COM"))
        assertEquals("docs.marui-unite.co.jp", ChatCitations.validatedPublicDnsHost("docs.marui-unite.co.jp"))
        assertEquals("www.com", ChatCitations.validatedPublicDnsHost("www.com"))
        assertEquals("xn--wgv71a119e.jp", ChatCitations.validatedPublicDnsHost("日本語.jp"))

        val rejected = listOf(
            "",
            "localhost",
            "intranet",
            "printer.local",
            "app.internal",
            "service.lan",
            "router.home.arpa",
            "hidden.onion",
            "127.0.0.1",
            "192.168.1.10",
            "8.8.8.8",
            "::1",
            "[::1]",
            "https://qiita.com",
            "qiita.com/articles/1",
            "qiita.com?a=1",
            "qiita.com:8080",
            "qiita.com#frag",
            "user@qiita.com",
            "-bad.com",
            "bad-.com",
            "a..b.com",
            ".qiita.com",
            "qiita.com.",
            "foo.123",
            "a.b",
        )
        for (bad in rejected) {
            assertNull("Expected rejected host: $bad", ChatCitations.validatedPublicDnsHost(bad))
            assertNull("Expected null faviconUrl for: $bad", ChatCitations.faviconUrl(bad))
        }
    }

    @Test
    fun `non-public http urls stay tappable but get no external favicon request and use letter or globe fallback`() {
        val raw = """
            Local links.

            Sources:
            - [Local Docs](<http://localhost:3000/docs>)
            - [Router](<http://192.168.1.1/status>)
        """.trimIndent()

        val split = ChatCitations.split(raw)
        assertEquals(2, split.citations.size)

        assertEquals("localhost", split.citations[0].host)
        assertNull(split.citations[0].faviconDomain)
        assertNull(split.citations[0].faviconUrl)
        assertEquals("L", split.citations[0].fallbackMonogram)
        assertTrue(ChatCitations.isSafeHttpUrl(split.citations[0].url))

        assertEquals("192.168.1.1", split.citations[1].host)
        assertNull(split.citations[1].faviconDomain)
        assertNull(split.citations[1].faviconUrl)
        assertNull(split.citations[1].fallbackMonogram) // IP falls back to globe
    }

    @Test
    fun `favicon http client never stores or sends cookies`() {
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).addHeader("Set-Cookie", "sid=secret; Path=/").setBody("ok"))
        server.enqueue(MockResponse().setResponseCode(200).setBody("ok"))
        server.start()
        try {
            val client = newFaviconOkHttpClient()
            val url = server.url("/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&size=64&url=https://qiita.com")
            client.newCall(Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code) }
            client.newCall(Request.Builder().url(url).build()).execute().use { assertEquals(200, it.code) }

            val first = server.takeRequest()
            val second = server.takeRequest()
            assertNull(first.getHeader("Cookie"))
            assertNull(second.getHeader("Cookie"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `displayedAnswer splits only normal assistant answers and keeps raw content and ChatFind aligned`() {
        val translator = SystemText.Empty.translator("en")
        val raw = "Main answer body.\n\nSources:\n- [Qiita](<https://qiita.com/>)"

        val assistant = UiMessage(id = "a1", role = MessageRole.Assistant, content = raw)
        val split = assistant.displayedAnswerWithCitations(translator)
        assertEquals("Main answer body.", split.body)
        assertEquals(1, split.citations.size)
        assertEquals("Main answer body.", assistant.displayedAnswer(translator))
        // Raw content is completely untouched for copy & export.
        assertEquals(raw, assistant.content)
        // ChatFind only indexes rendered body, never ghost matches from hidden trailing Sources:.
        val units = ChatFind.answerUnits(assistant.displayedAnswer(translator))
        assertTrue(units.none { it.text.contains("Qiita") })

        // User message, usageLimit, and failed assistant messages are never stripped.
        val user = UiMessage(id = "u1", role = MessageRole.User, content = raw)
        assertEquals(raw, user.displayedAnswer(translator))
        assertTrue(user.displayedAnswerWithCitations(translator).citations.isEmpty())

        val limit = UiMessage(id = "a2", role = MessageRole.Assistant, content = raw, usageLimit = true)
        assertTrue(limit.displayedAnswerWithCitations(translator).citations.isEmpty())

        val failed = UiMessage(id = "a3", role = MessageRole.Assistant, content = raw, errorDetail = "boom")
        assertEquals(raw, failed.displayedAnswer(translator))
        assertTrue(failed.displayedAnswerWithCitations(translator).citations.isEmpty())

        assertFalse(ChatCitations.isSafeHttpUrl("javascript:alert(1)"))
        assertFalse(ChatCitations.isSafeHttpUrl("file:///etc/passwd"))
        assertTrue(ChatCitations.isSafeHttpUrl("https://qiita.com/"))
    }
}
