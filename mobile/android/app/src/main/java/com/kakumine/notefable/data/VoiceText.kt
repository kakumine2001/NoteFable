package com.kakumine.notefable.data

const val MAX_VOICE_DURATION_SEC = 300
const val MAX_VOICE_AUDIO_BYTES = 4 * 1024 * 1024

fun formatDuration(seconds: Int): String {
    val whole = seconds.coerceAtLeast(0)
    return "${whole / 60}:${(whole % 60).toString().padStart(2, '0')}"
}

data class VoiceText(val text: String, val cursor: Int)

// Match the web composer's UTF-16 offsets and spacing (src/lib/voice-text.ts).
private fun Char.isVoiceWord(): Boolean = isDigit() || when (Character.UnicodeScript.of(code)) {
    Character.UnicodeScript.LATIN, Character.UnicodeScript.CYRILLIC,
    Character.UnicodeScript.ARABIC, Character.UnicodeScript.DEVANAGARI -> true
    else -> false
}

private fun gap(left: String, right: String): String {
    if (left.isEmpty() || right.isEmpty() || !right[0].isVoiceWord()) return ""
    var i = left.lastIndex
    if (i > 0 && left[i] in ".," && left[i - 1].isDigit() && right[0].isDigit()) return ""
    while (i >= 0 && left[i] in ".!?,:;…،؛؟।॥\"’”»)") i--
    while (i >= 0 && left[i].category in marks) i--
    return if (i >= 0 && left[i].isVoiceWord()) " " else ""
}

private val marks = setOf(CharCategory.NON_SPACING_MARK, CharCategory.COMBINING_SPACING_MARK, CharCategory.ENCLOSING_MARK)

fun mergeTranscribedText(
    existing: String,
    spoken: String,
    selectionStart: Int = existing.length,
    selectionEnd: Int = selectionStart,
): VoiceText {
    val start = selectionStart.coerceIn(0, existing.length)
    val end = selectionEnd.coerceIn(start, existing.length)
    val phrase = spoken.trim { it == '\uFEFF' || (it.isWhitespace() && it !in '\u001C'..'\u001F') }
    if (phrase.isEmpty()) return VoiceText(existing, start)
    val left = existing.substring(0, start)
    val right = existing.substring(end)
    val inserted = left + gap(left, phrase) + phrase
    return VoiceText(inserted + gap(phrase, right) + right, inserted.length)
}
