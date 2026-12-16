package com.kakumine.notefable.data

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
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
    private val final = StringBuilder()
    private var interim = ""
    val pending get() = interim.isNotBlank()
    val preview get() = final.toString() + interim

    fun update(content: JsonObject) {
        content["inputTranscription"]?.jsonObject?.get("text")?.jsonPrimitive?.content?.let {
            final.append(it)
            interim = ""
        }
        content["interimInputTranscription"]?.jsonObject?.get("text")?.jsonPrimitive?.content?.let {
            interim = it
        }
    }

    fun result(interrupted: Boolean) =
        DictationResult(if (interrupted) preview else final.toString(), interrupted)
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

        suspend fun receive(message: String?): JsonObject {
            val event = NoteFableJson.parseToJsonElement(message ?: throw IOException()).jsonObject
            if ("error" in event || "goAway" in event) throw IOException()
            event["serverContent"]?.jsonObject?.let {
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
            if (!socket.send("""{"realtimeInput":{"audioStreamEnd":true}}""")) throw IOException()
            // Automatic VAD can already have finalized the last utterance, with no further turn event.
            withTimeoutOrNull(8_000) {
                while (true) {
                    val next = withTimeoutOrNull(if (transcript.pending) 8_000 else 2_500) { messages.receiveCatching() } ?: break
                    val content = receive(next.getOrNull())["serverContent"]?.jsonObject
                    if (content?.get("turnComplete")?.jsonPrimitive?.booleanOrNull == true) break
                }
            }
            return transcript.result(transcript.pending)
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
