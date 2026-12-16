package com.kakumine.notefable.data

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.abs
import kotlin.math.sqrt

internal object VoiceRecorder {
    const val RATE = 16_000
    private const val FRAME_SAMPLES = RATE * 60 / 1000

    fun sweep(cache: File) {
        cache.listFiles { _, name -> name.startsWith("voice-input-") && name.endsWith(".m4a") }?.forEach { it.delete() }
    }

    suspend fun record(
        backend: ChatBackend,
        cache: File,
        finish: CompletableDeferred<Unit>,
        onSample: (seconds: Int, level: Float) -> Unit,
        onFinish: () -> Unit,
        onPreview: (String) -> Unit,
    ): DictationResult = withContext(Dispatchers.IO) {
        // Capture independently of issuance and the handshake. The sample cap bounds the queue
        // even when the provider stalls (at most 9.6 MB of PCM per take).
        val frames = Channel<ByteArray>(Channel.UNLIMITED)
        val started = CompletableDeferred<Boolean>()
        val capture = launch {
            try {
                capture(finish) { bytes, seconds, level ->
                    frames.send(bytes)
                    started.complete(true)
                    withContext(Dispatchers.Main.immediate) { onSample(seconds, level) }
                }
                started.complete(false)
                withContext(Dispatchers.Main.immediate) { onFinish() }
            } finally {
                frames.close()
            }
        }
        try {
            if (!started.await()) return@withContext DictationResult("")
            val config = backend.liveVoice()
            if (config == null) {
                val audio = BatchVoiceEncoder.encode(cache, frames)
                ensureActive()
                DictationResult(backend.transcribe(audio, "audio/mp4", "voice.m4a"))
            } else {
                LiveDictation.run(config, frames) { withContext(Dispatchers.Main.immediate) { onPreview(it) } }
            }
        } finally {
            capture.cancel()
            frames.cancel()
        }
    }

    @SuppressLint("MissingPermission") // VoiceInput checks RECORD_AUDIO immediately before starting.
    private suspend fun capture(
        finish: CompletableDeferred<Unit>,
        emit: suspend (ByteArray, Int, Float) -> Unit,
    ) {
        val mono = AudioFormat.CHANNEL_IN_MONO
        val pcm = AudioFormat.ENCODING_PCM_16BIT
        val minimum = AudioRecord.getMinBufferSize(RATE, mono, pcm)
        if (minimum <= 0) error("Audio capture unavailable")
        val recorder = AudioRecord(MediaRecorder.AudioSource.MIC, RATE, mono, pcm, maxOf(minimum, RATE))
        try {
            currentCoroutineContext().ensureActive()
            if (finish.isCompleted) return
            recorder.startRecording()
            if (recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING) error("Audio capture unavailable")
            val start = SystemClock.elapsedRealtime()
            val samples = ShortArray(FRAME_SAMPLES)
            var count = 0
            while (!finish.isCompleted && count < RATE * MAX_VOICE_DURATION_SEC) {
                currentCoroutineContext().ensureActive()
                if (SystemClock.elapsedRealtime() - start >= MAX_VOICE_DURATION_SEC * 1000L) break
                val size = recorder.read(samples, 0, minOf(samples.size, RATE * MAX_VOICE_DURATION_SEC - count))
                if (size <= 0) error("Audio capture unavailable")
                count += size
                var peak = 0
                val bytes = ByteArray(size * 2)
                for (i in 0 until size) {
                    val sample = samples[i].toInt()
                    peak = maxOf(peak, abs(sample))
                    bytes[2 * i] = sample.toByte()
                    bytes[2 * i + 1] = (sample shr 8).toByte()
                }
                emit(bytes, count / RATE, sqrt(peak / 32768f))
            }
        } finally {
            recorder.release()
        }
    }
}
