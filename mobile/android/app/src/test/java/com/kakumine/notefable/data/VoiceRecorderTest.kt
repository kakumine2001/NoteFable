package com.kakumine.notefable.data

import kotlinx.coroutines.CancellationException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class VoiceRecorderTest {
    @Test
    fun veryShortTakesOnlyCountAsEmptyWhenTheEncoderFailedToStop() {
        assertTrue(VoiceRecorder.stopRecording(200) {})
        assertFalse(VoiceRecorder.stopRecording(200) { throw RuntimeException("no frames") })
        val error = RuntimeException("recorder failed")
        assertSame(error, runCatching { VoiceRecorder.stopRecording(1200) { throw error } }.exceptionOrNull())
        for (failure in listOf(CancellationException(), SecurityException())) {
            assertSame(failure, runCatching { VoiceRecorder.stopRecording(100) { throw failure } }.exceptionOrNull())
        }
    }

    @Test
    fun startupRemovesOnlyInterruptedDictationFiles() {
        val cache = Files.createTempDirectory("voice-cache").toFile()
        try {
            val take = cache.resolve("voice-input-123.m4a")
            val attachment = cache.resolve("meeting.m4a")
            val unrelated = cache.resolve("voice-input-123.jpg")
            listOf(take, attachment, unrelated).forEach { it.createNewFile() }
            VoiceRecorder.sweep(cache)
            assertFalse(take.exists())
            assertTrue(attachment.exists())
            assertTrue(unrelated.exists())
        } finally {
            cache.deleteRecursively()
        }
    }
}
