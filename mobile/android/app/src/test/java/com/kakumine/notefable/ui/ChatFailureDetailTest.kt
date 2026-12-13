package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ApiException
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.ProtocolException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

class ChatFailureDetailTest {
    @Test
    fun connectionFailuresUseTheDictionarySentence() {
        assertEquals(CONNECTION_FAILED, chatFailureDetail(ConnectException("Failed to connect to localhost/127.0.0.1:3400")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(UnknownHostException("Unable to resolve host \"example.com\"")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(SocketTimeoutException("timeout")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(InterruptedIOException("timeout")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(java.net.SocketException("Software caused connection abort")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(EOFException("\\n not found")))
        assertEquals(CONNECTION_FAILED, chatFailureDetail(ProtocolException("unexpected end of stream")))
        assertEquals(
            CONNECTION_FAILED,
            chatFailureDetail(IOException("unexpected end of stream on http://127.0.0.1:47321/...", EOFException("\\n not found"))),
        )
        assertEquals(
            CONNECTION_FAILED,
            chatFailureDetail(IOException("unexpected end of stream on https://app.notefable.com/...")),
        )
        assertEquals(CONNECTION_FAILED, chatFailureDetail(IOException("")))
    }

    @Test
    fun serverAndOtherErrorsKeepTheirOwnText() {
        assertEquals("Note not found.", chatFailureDetail(ApiException(404, "Note not found.")))
        assertEquals("Daily limit reached", chatFailureDetail(ApiException(429, "Daily limit reached")))
        assertEquals("Failed to generate image.", chatFailureDetail(IOException("Failed to generate image.")))
        assertEquals("IllegalStateException", chatFailureDetail(IllegalStateException()))
    }
}
