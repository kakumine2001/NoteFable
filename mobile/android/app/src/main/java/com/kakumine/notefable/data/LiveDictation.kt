package com.kakumine.notefable.data

import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.IOException
import java.util.Base64
import java.util.concurrent.TimeUnit

internal data class DictationResult(val text: String, val interrupted: Boolean = false)

internal class LiveTranscript {
    private var final = ""
    private var interim = ""
    val pending get() = interim.isNotBlank()
    val preview get() = mergeTranscribedText(final, interim).text

    fun update(content: JsonObject) {
        content["inputTranscription"]?.jsonObject?.get("text")?.jsonPrimitive?.content?.let {
            final = mergeTranscribedText(final, it).text
            interim = ""
        }
        content["interimInputTranscription"]?.jsonObject?.get("text")?.jsonPrimitive?.content?.let {
            interim = it
        }
    }

    fun result(interrupted: Boolean) =
        DictationResult(if (interrupted) preview else final, interrupted)
}

internal object LiveDictation {
    // A separate client keeps NoteFable cookies and identity headers off the provider connection.
    private val client = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
        .pingInterval(15, TimeUnit.SECONDS).build()

    suspend fun run(
        config: LiveVoiceConfig,
        audio: ReceiveChannel<ByteArray>,
        preview: suspend (String) -> Unit,
    ): DictationResult {
        val request = Request.Builder().url(config.url).build()
        require(config.url.startsWith("wss://") && request.url.host == "generativelanguage.googleapis.com")
        return stream(request, config.setup, audio, preview)
    }

    internal suspend fun stream(
        request: Request,
        setup: JsonObject,
        audio: ReceiveChannel<ByteArray>,
        preview: suspend (String) -> Unit,
    ): DictationResult {
        val transcript = LiveTranscript()
        val messages = Channel<String>(Channel.UNLIMITED)
        val socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (!webSocket.send("""{"setup":$setup}""")) messages.close()
            }
            override fun onMessage(webSocket: WebSocket, text: String) { messages.trySend(text) }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) { messages.trySend(bytes.utf8()) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { messages.close() }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { messages.close() }
        })

        var speaking = false
        suspend fun receive(message: String?): JsonObject {
            val event = NoteFableJson.parseToJsonElement(message ?: throw IOException()).jsonObject
            if ("error" in event || "goAway" in event) throw IOException()
            event["voiceActivity"]?.jsonObject?.get("type")?.jsonPrimitive?.content?.let {
                speaking = it == "ACTIVITY_START"
            }
            event["serverContent"]?.jsonObject?.let {
                if ("inputTranscription" in it) speaking = false
                transcript.update(it)
                preview(transcript.preview)
            }
            return event
        }

        try {
            val ready = withTimeoutOrNull(12_000) {
                while ("setupComplete" !in receive(messages.receiveCatching().getOrNull())) Unit
                true
            }
            if (ready != true) throw IOException()
            var recording = true
            while (recording) {
                select<Unit> {
                    messages.onReceiveCatching { receive(it.getOrNull()) }
                    audio.onReceiveCatching { frame ->
                        val bytes = frame.getOrNull()
                        if (bytes == null) recording = false
                        else {
                            val data = Base64.getEncoder().encodeToString(bytes)
                            if (!socket.send("""{"realtimeInput":{"audio":{"mimeType":"audio/pcm;rate=16000","data":"$data"}}}""")) {
                                throw IOException()
                            }
                        }
                    }
                }
            }
            val end = """{"realtimeInput":{"audioStreamEnd":true}}"""
            if (!socket.send(end)) throw IOException()
            coroutineScope {
                // A burst queued during setup can outrun Google's activity detection.
                // Reassert the end marker without retransmitting any audio.
                val retry = launch {
                    for (pause in listOf(700L, 1100L, 1400L)) {
                        delay(pause)
                        if (!socket.send(end)) break
                    }
                }
                try {
                    // Automatic VAD can already have finalized the last utterance, with no further turn event.
                    var quietMillis = 1_800L
                    withTimeoutOrNull(8_000) {
                        while (true) {
                            // OkHttp commonly still has the end marker queued on
                            // the first iteration. Start quiet time after drain.
                            while (socket.queueSize() > 0) delay(30)
                            val waiting = speaking || transcript.pending
                            val next = withTimeoutOrNull(if (waiting) 6_000 else quietMillis) {
                                messages.receiveCatching()
                            } ?: break
                            val event = receive(next.getOrNull())
                            // A completion marker can precede the last transcription.
                            if (event["serverContent"]?.jsonObject?.containsKey("inputTranscription") == true) {
                                quietMillis = 500L
                            } else if (speaking) quietMillis = 1_800L
                        }
                    }
                } finally {
                    retry.cancel()
                }
            }
            return transcript.result(speaking || transcript.pending || socket.queueSize() > 0)
        } catch (_: IOException) {
            return transcript.result(true)
        } catch (_: IllegalArgumentException) {
            return transcript.result(true)
        } finally {
            messages.cancel()
            socket.cancel()
        }
    }
}
