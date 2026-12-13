package com.kakumine.notefable.data

import com.kakumine.notefable.ui.CONNECTION_FAILED
import com.kakumine.notefable.ui.chatFailureDetail
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class ChatStreamDisconnectTest {
    private fun memoryCookies() = object : CookieJar {
        private val store = mutableListOf<Cookie>()
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
            synchronized(store) { store += cookies }
        }

        override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(store) { store.toList() }
    }

    /** 预热多条并发空闲连接（模拟应用启动后的连接池状态）。 */
    private suspend fun warmConnectionPool(api: NoteFableApi, connections: Int = 4) {
        api.sessions()
        coroutineScope {
            repeat(connections) {
                launch(Dispatchers.IO) { api.sessions() }
            }
        }
        assertTrue(
            "expected multiple idle pooled connections",
            api.httpClient.connectionPool.idleConnectionCount() >= 2,
        )
    }

    @Test
    fun `streamChat sends POST only once when pooled connection disconnects after request`() = runBlocking {
        val chatPosts = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse =
                    if (request.path == "/api/chat") {
                        chatPosts.incrementAndGet()
                        MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    } else {
                        MockResponse()
                            .setBodyDelay(150, TimeUnit.MILLISECONDS)
                            .setHeader("Content-Type", "application/json")
                            .setBody("""{"sessions":[]}""")
                    }
            }
            server.start()
            val api = NoteFableApi("http://127.0.0.1:${server.port}", memoryCookies())
            warmConnectionPool(api)

            val error = runCatching {
                api.streamChat(ChatRequest("hi", sessionId = "s1", model = null, reasoning = null)).toList()
            }.exceptionOrNull()

            assertNotNull("expected disconnect failure", error)
            assertEquals("non-idempotent /api/chat must not replay on disconnect", 1, chatPosts.get())
            val detail = chatFailureDetail(error!!)
            assertEquals(CONNECTION_FAILED, detail)
            assertFalse(detail.contains("http://", ignoreCase = true))
            assertFalse(detail.contains("127.0.0.1"))
        }
    }

    @Test
    fun `streamChat keeps partial deltas and maps mid-stream disconnect to localized network prompt`() = runBlocking {
        val chatPosts = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse =
                    if (request.path == "/api/chat") {
                        chatPosts.incrementAndGet()
                        MockResponse()
                            .setHeader("Content-Type", "text/event-stream")
                            .setHeader("X-Session-Id", "s1")
                            .setChunkedBody("data: \"partial\"\n\n" + "x".repeat(64), 16)
                            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
                    } else {
                        MockResponse()
                            .setBodyDelay(150, TimeUnit.MILLISECONDS)
                            .setHeader("Content-Type", "application/json")
                            .setBody("""{"sessions":[]}""")
                    }
            }
            server.start()
            val api = NoteFableApi("http://127.0.0.1:${server.port}", memoryCookies())
            warmConnectionPool(api)

            val received = mutableListOf<ChatStreamEvent>()
            val error = runCatching {
                api.streamChat(ChatRequest("hi", sessionId = null, model = null, reasoning = null)).collect {
                    received += it
                }
            }.exceptionOrNull()

            assertNotNull("expected mid-stream disconnect error", error)
            assertEquals(1, chatPosts.get())
            assertTrue(received.any { it is ChatStreamEvent.Started && it.sessionId == "s1" })
            assertTrue(received.any { it is ChatStreamEvent.Delta && it.text == "partial" })
            assertEquals(CONNECTION_FAILED, chatFailureDetail(error!!))
        }
    }

    @Test
    fun `normal streamChat succeeds with warmed connection pool`() = runBlocking {
        val chatPosts = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse =
                    if (request.path == "/api/chat") {
                        chatPosts.incrementAndGet()
                        MockResponse()
                            .setHeader("Content-Type", "text/event-stream")
                            .setHeader("X-Session-Id", "s1")
                            .setBody("data: \"hello\"\n\ndata: \" world\"\n\n")
                    } else {
                        MockResponse()
                            .setBodyDelay(150, TimeUnit.MILLISECONDS)
                            .setHeader("Content-Type", "application/json")
                            .setBody("""{"sessions":[]}""")
                    }
            }
            server.start()
            val api = NoteFableApi("http://127.0.0.1:${server.port}", memoryCookies())
            warmConnectionPool(api)

            val events = api.streamChat(ChatRequest("hi", sessionId = "s1", model = null, reasoning = null)).toList()

            assertEquals(1, chatPosts.get())
            assertEquals(
                listOf(
                    ChatStreamEvent.Started("s1"),
                    ChatStreamEvent.Delta("hello"),
                    ChatStreamEvent.Delta(" world"),
                ),
                events,
            )
        }
    }

    @Test
    fun `generateImage, createPageFromChat and drawDiagram do not replay on pooled disconnect`() = runBlocking {
        val imagePosts = AtomicInteger(0)
        val pagePosts = AtomicInteger(0)
        val diagramPosts = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                    "/api/images" -> {
                        imagePosts.incrementAndGet()
                        MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    "/api/sessions/s1/page" -> {
                        pagePosts.incrementAndGet()
                        MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    "/api/pages/diagram" -> {
                        diagramPosts.incrementAndGet()
                        MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    else -> MockResponse()
                        .setBodyDelay(150, TimeUnit.MILLISECONDS)
                        .setHeader("Content-Type", "application/json")
                        .setBody("""{"sessions":[]}""")
                }
            }
            server.start()
            val api = NoteFableApi("http://127.0.0.1:${server.port}", memoryCookies())
            val exportApi = ExportApi(api.httpClient, api::absoluteUrl)
            val diagramApi = DiagramApi(api.httpClient, api::absoluteUrl)

            warmConnectionPool(api)
            val imageError = runCatching {
                api.generateImage(ChatRequest("draw a cat", sessionId = "s1", model = null, reasoning = null))
            }.exceptionOrNull()
            assertNotNull(imageError)
            assertEquals(1, imagePosts.get())
            assertEquals(CONNECTION_FAILED, chatFailureDetail(imageError!!))

            warmConnectionPool(api)
            val pageError = runCatching {
                exportApi.createPageFromChat("s1", model = null, savedOn = "2026-12-13")
            }.exceptionOrNull()
            assertNotNull(pageError)
            assertEquals(1, pagePosts.get())

            warmConnectionPool(api)
            val diagramError = runCatching {
                diagramApi.drawDiagram(DiagramSource.Answer("s1", "m1"), model = null, clientRequestId = "req-1")
            }.exceptionOrNull()
            assertNotNull(diagramError)
            assertEquals(1, diagramPosts.get())
        }
    }

    @Test
    fun `normal GET requests still recover from a dropped pooled connection`() = runBlocking {
        val getAttempts = AtomicInteger(0)
        val failNextGet = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (failNextGet.compareAndSet(1, 0)) {
                        getAttempts.incrementAndGet()
                        return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    getAttempts.incrementAndGet()
                    return MockResponse()
                        .setBodyDelay(150, TimeUnit.MILLISECONDS)
                        .setHeader("Content-Type", "application/json")
                        .setBody("""{"sessions":[]}""")
                }
            }
            server.start()
            val api = NoteFableApi("http://127.0.0.1:${server.port}", memoryCookies())
            warmConnectionPool(api)

            val before = getAttempts.get()
            failNextGet.set(1)
            val sessions = api.sessions()

            assertEquals(emptyList<SessionSummary>(), sessions)
            assertEquals("GET should retry once on dropped pooled connection", 2, getAttempts.get() - before)
        }
    }
}
