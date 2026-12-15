package com.kakumine.notefable.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceOriginTest {
    @Test
    fun onlyTheAppOriginMayRequestAudio() {
        val base = "https://app.notefable.com"
        assertTrue(trustedVoiceOrigin("https://app.notefable.com/", base))
        assertTrue(trustedVoiceOrigin("https://APP.NoteFable.com:443", base))
        assertTrue(trustedVoiceOrigin("http://localhost:3000", "http://localhost:3000"))
        for (origin in listOf(
            "http://app.notefable.com", "https://app.notefable.com:444", "https://notefable.com",
            "https://app.notefable.com.evil.test", "https://app.notefable.com@evil.test",
            "https://evil.test@app.notefable.com", "file:///note-embed", "null", "",
        )) assertFalse(origin, trustedVoiceOrigin(origin, base))
    }
}
