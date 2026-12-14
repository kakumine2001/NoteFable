package com.kakumine.notefable.data

import android.content.Context
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.io.IOException
import kotlin.math.sqrt

internal object VoiceRecorder {
    private const val PREFIX = "voice-input-"

    /** Called before any composer can start a recording. Only remove our own interrupted takes. */
    fun sweep(cache: File) {
        cache.listFiles { _, name -> name.startsWith(PREFIX) && name.endsWith(".m4a") }?.forEach { it.delete() }
    }

    @Suppress("DEPRECATION")
    private fun recorder(context: Context) =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(context) else MediaRecorder()

    // The file never survives this scope, including prepare/start/stop failures or coroutine cancellation.
    suspend fun record(
        context: Context,
        finish: CompletableDeferred<Unit>,
        onSample: (seconds: Int, level: Float) -> Unit,
    ): ByteArray = withContext(Dispatchers.IO) {
        val file = File.createTempFile(PREFIX, ".m4a", context.cacheDir)
        try {
            val recorder = recorder(context)
            try {
                recorder.setOnErrorListener { _, _, _ -> finish.completeExceptionally(IOException()) }
                recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
                recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                recorder.setAudioChannels(1)
                recorder.setAudioSamplingRate(16_000)
                recorder.setAudioEncodingBitRate(48_000)
                recorder.setOutputFile(file)
                recorder.prepare()
                ensureActive()
                recorder.start()
                val start = SystemClock.elapsedRealtime()
                while (true) {
                    val elapsed = SystemClock.elapsedRealtime() - start
                    val level = sqrt((recorder.maxAmplitude / 32767f).coerceIn(0f, 1f))
                    withContext(Dispatchers.Main.immediate) {
                        onSample((elapsed / 1000).toInt().coerceAtMost(MAX_VOICE_DURATION_SEC), level)
                    }
                    val remaining = MAX_VOICE_DURATION_SEC * 1000L - elapsed
                    if (remaining <= 0 || withTimeoutOrNull(minOf(60L, remaining)) { finish.await() } != null) break
                }
                recorder.stop()
            } finally {
                recorder.release()
            }
            ensureActive()
            if (file.length() > MAX_VOICE_AUDIO_BYTES) {
                throw ApiException(413, "Recording is too long. Please keep it under 5 minutes.")
            }
            file.readBytes()
        } finally {
            file.delete()
        }
    }
}
