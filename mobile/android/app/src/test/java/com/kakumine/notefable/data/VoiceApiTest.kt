package com.kakumine.notefable.data

import kotlinx.coroutines.runBlocking
import okhttp3.CookieJar
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class VoiceApiTest {
    private val audio = byteArrayOf(0, 1, 2, -1, -128, 127)
    private fun MockWebServer.api() = NoteFableApi(url("/").toString().trimEnd('/'), CookieJar.NO_COOKIES)

    @Test
    fun liveUsesEmptyPostAndOnlyFallsBackWhenUnavailable() = runBlocking {
        MockWebServer().use { server ->
            val api = server.api()
            val url = "wss://generativelanguage.googleapis.com/ws?access_token=test"
            server.enqueue(MockResponse().setBody("""{"url":"$url","setup":{"mode":"VERBATIM"}}"""))
            val config = api.liveVoice()!!
            assertEquals(url, config.url)
            assertEquals("""{"mode":"VERBATIM"}""", config.setup.toString())
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/transcribe/live", request.path)
            assertEquals(0L, request.bodySize)
            assertTrue(!request.getHeader("Accept-Language").isNullOrEmpty())
            for (status in listOf(404, 502, 503, 504)) {
                server.enqueue(MockResponse().setResponseCode(status).setHeader("Retry-After", "0"))
                assertEquals(null, api.liveVoice())
            }
            for (status in listOf(401, 403, 429, 307)) {
                server.enqueue(MockResponse().setResponseCode(status))
                val failure = runCatching { api.liveVoice() }.exceptionOrNull()
                assertEquals(status, (failure as ApiException).status)
            }
            server.enqueue(MockResponse().setBody("{}"))
            assertTrue(runCatching { api.liveVoice() }.isFailure)
            assertEquals(10, server.requestCount)
        }
    }

    @Test
    fun multipartVoiceUploadAndSilence() = runBlocking {
        MockWebServer().use { server ->
            val api = server.api()
            server.enqueue(MockResponse().setBody("""{"text":"Hello 世界"}"""))
            server.enqueue(MockResponse().setBody("""{"text":""}"""))
            assertEquals("Hello 世界", api.transcribe(audio, "audio/mp4", "take.m4a"))
            val request = server.takeRequest()
            assertEquals("POST", request.method)
            assertEquals("/api/transcribe", request.path)
            assertTrue(request.getHeader("Content-Type")!!.startsWith("multipart/form-data; boundary="))
            assertTrue(!request.getHeader("Accept-Language").isNullOrEmpty())
            val body = request.body.readByteArray().toString(Charsets.ISO_8859_1)
            assertTrue(body.contains("""Content-Disposition: form-data; name="audio"; filename="take.m4a""""))
            assertTrue(body.contains("Content-Type: audio/mp4"))
            assertTrue(body.contains("\r\n\r\n${audio.toString(Charsets.ISO_8859_1)}\r\n"))
            assertEquals("", api.transcribe(audio, "audio/mp4", "take.m4a"))
        }
    }

    @Test
    fun preservesServerErrorsWithoutRetrying() = runBlocking {
        MockWebServer().use { server ->
            val api = server.api()
            val failures = mapOf(
                429 to "You've used today's voice inputs. Try again tomorrow.",
                413 to "Recording is too long. Please keep it under 5 minutes.",
                503 to "The AI service is not available right now. Please try again later.",
                504 to "The AI service stopped responding. Please try again.",
            )
            for ((status, message) in failures) {
                server.enqueue(MockResponse().setResponseCode(status).setHeader("Retry-After", "0").setBody("""{"error":"$message"}"""))
            }
            server.enqueue(MockResponse().setBody("""{"text":"unexpected retry"}"""))
            for ((status, message) in failures) {
                val error = runCatching { api.transcribe(audio, "audio/mp4", "voice.m4a") }.exceptionOrNull()
                assertTrue(error is ApiException)
                assertEquals(status, (error as ApiException).status)
                assertEquals(message, error.message)
            }
            assertEquals(failures.size, server.requestCount)
        }
    }

    @Test
    fun neverForwardsRecordingOnRedirect() = runBlocking {
        MockWebServer().use { server ->
            val api = server.api()
            server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", server.url("/other")))
            server.enqueue(MockResponse().setBody("""{"text":"unexpected replay"}"""))
            val error = runCatching { api.transcribe(audio, "audio/mp4", "take.m4a") }.exceptionOrNull()
            assertEquals(307, (error as ApiException).status)
            assertEquals(1, server.requestCount)
        }
    }

    @Test
    fun disconnectAfterUploadDoesNotReplayAudio() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setBody("""{"text":"unexpected retry"}"""))
            val error = runCatching { server.api().transcribe(audio, "audio/mp4", "voice.m4a") }.exceptionOrNull()
            assertTrue(error is IOException)
            assertEquals(1, server.requestCount)
        }
    }
}
