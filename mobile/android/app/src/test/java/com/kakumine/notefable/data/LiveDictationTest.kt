package com.kakumine.notefable.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString.Companion.encodeUtf8
import org.junit.Assert.assertEquals
import org.junit.Test

class LiveDictationTest {
    @Test
    fun buffersUntilSetupReplacesInterimAndAppendsVerbatimFinals() = runBlocking {
        MockWebServer().use { server ->
            val received = mutableListOf<String>()
            val previews = mutableListOf<String>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    received.add(text)
                    when (received.size) {
                        1 -> webSocket.send("""{"setupComplete":{}}""")
                        2 -> {
                            webSocket.send("""{"serverContent":{"interimInputTranscription":{"text":"Hi"}}}""".encodeUtf8())
                            webSocket.send("""{"serverContent":{"interimInputTranscription":{"text":"Hello"}}}""")
                            webSocket.send("""{"serverContent":{"inputTranscription":{"text":"Hello"}}}""")
                        }
                        3 -> webSocket.send("""{"serverContent":{"inputTranscription":{"text":"world"},"turnComplete":true}}""")
                    }
                }
            }))
            val frames = Channel<ByteArray>(1)
            frames.send(byteArrayOf(1, 2))
            frames.close()
            val result = withTimeout(5_000) {
                LiveDictation.stream(Request.Builder().url(server.url("/")).build(), JsonObject(emptyMap()), frames) {
                    previews.add(it)
                }
            }
            assertEquals(DictationResult("Hello world"), result)
            assertEquals(listOf("Hi", "Hello", "Hello", "Hello world"), previews)
            assertEquals(listOf(
                """{"setup":{}}""",
                """{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"AQI="}}}""",
                """{"realtimeInput":{"audioStreamEnd":true}}""",
            ), received)
        }
    }

    @Test
    fun preservesAuthoritativeSpacing() {
        val transcript = LiveTranscript()
        for (text in listOf("Total 3.", " 14 more.")) {
            transcript.update(NoteFableJson.decodeFromString<JsonObject>("""{"inputTranscription":{"text":"$text"}}"""))
        }
        assertEquals("Total 3. 14 more.", transcript.preview)
    }

    @Test
    fun cancelWhileWaitingForSetupDiscardsBufferedAudio() = runBlocking {
        MockWebServer().use { server ->
            val opened = CompletableDeferred<Unit>()
            val received = mutableListOf<String>()
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    received.add(text)
                    opened.complete(Unit)
                }
            }))
            val frames = Channel<ByteArray>(1)
            frames.send(byteArrayOf(1, 2))
            val session = launch {
                LiveDictation.stream(Request.Builder().url(server.url("/")).build(), JsonObject(emptyMap()), frames) {
                    error("Unexpected preview")
                }
            }
            withTimeout(5_000) { opened.await() }
            session.cancelAndJoin()
            assertEquals(listOf("""{"setup":{}}"""), received)
            assertEquals(2, frames.tryReceive().getOrThrow().size)
        }
    }

    @Test
    fun disconnectRetainsPartialWithoutWaitingForCaptureToEnd() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("""{"setupComplete":{}}""")
                    webSocket.send("""{"serverContent":{"inputTranscription":{"text":"我"}}}""")
                    webSocket.send("""{"serverContent":{"interimInputTranscription":{"text":"听见"}}}""")
                    webSocket.close(1000, null)
                }
            }))
            val result = withTimeout(5_000) {
                LiveDictation.stream(Request.Builder().url(server.url("/")).build(), JsonObject(emptyMap()), Channel()) {}
            }
            assertEquals(DictationResult("我听见", true), result)
        }
    }
}
