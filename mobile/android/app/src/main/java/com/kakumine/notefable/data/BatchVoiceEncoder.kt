package com.kakumine.notefable.data

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import java.io.File
import java.io.IOException

/** Encode the buffered beginning and subsequent PCM into the same M4A as batch-only clients. */
internal object BatchVoiceEncoder {
    suspend fun encode(cache: File, frames: ReceiveChannel<ByteArray>): ByteArray {
        val file = File.createTempFile("voice-input-", ".m4a", cache)
        try {
            val muxer = MediaMuxer(file.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            try {
                val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
                try {
                    val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, VoiceRecorder.RATE, 1)
                    format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                    format.setInteger(MediaFormat.KEY_BIT_RATE, 48_000)
                    codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                    codec.start()
                    drain(codec, muxer, frames)
                    muxer.stop()
                } finally {
                    codec.release()
                }
            } finally {
                muxer.release()
            }
            if (file.length() !in 32L..MAX_VOICE_AUDIO_BYTES.toLong()) throw IOException()
            return file.readBytes()
        } finally {
            file.delete()
        }
    }

    private suspend fun drain(codec: MediaCodec, muxer: MediaMuxer, frames: ReceiveChannel<ByteArray>) {
        val info = MediaCodec.BufferInfo()
        var track = -1
        var samples = 0L
        var ended = false
        while (true) {
            currentCoroutineContext().ensureActive()
            if (!ended) {
                val input = codec.dequeueInputBuffer(10_000)
                if (input >= 0) {
                    val frame = frames.receiveCatching().getOrNull()
                    ended = frame == null
                    if (frame != null) codec.getInputBuffer(input)!!.put(frame)
                    val size = frame?.size ?: 0
                    codec.queueInputBuffer(input, 0, size, samples * 1_000_000 / VoiceRecorder.RATE,
                        if (ended) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
                    samples += size / 2
                }
            }
            when (val output = codec.dequeueOutputBuffer(info, if (ended) 10_000 else 0)) {
                MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    track = muxer.addTrack(codec.outputFormat)
                    muxer.start()
                }
                in 0..Int.MAX_VALUE -> {
                    if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                        muxer.writeSampleData(track, codec.getOutputBuffer(output)!!, info)
                    }
                    codec.releaseOutputBuffer(output, false)
                    if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
                }
            }
        }
    }
}
