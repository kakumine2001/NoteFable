package com.kakumine.notefable.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import java.util.concurrent.TimeUnit

@Serializable
private data class Transcript(val text: String)

internal class VoiceApi(private val http: NoteFableHttp) {
    private val client = http.client.newBuilder()
        .retryOnConnectionFailure(false)
        .followRedirects(false)
        // Allow for mobile upload time and the server's 60 s deadline (including refunds).
        .readTimeout(70, TimeUnit.SECONDS)
        .writeTimeout(70, TimeUnit.SECONDS)
        .callTimeout(70, TimeUnit.SECONDS)
        .build()

    suspend fun transcribe(audio: ByteArray, mimeType: String, filename: String): String = withContext(Dispatchers.IO) {
        // Quota-consuming POST. Even an explicit Retry-After: 0 must not replay the audio.
        val part = object : RequestBody() {
            override fun contentType() = mimeType.toMediaType()
            override fun contentLength() = audio.size.toLong()
            override fun writeTo(sink: BufferedSink) { sink.write(audio) }
            override fun isOneShot() = true
        }
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("audio", filename, part)
            .build()
        http.send<Transcript>(Request.Builder().url(http.absoluteUrl("/api/transcribe")).post(body), client).text
    }
}
