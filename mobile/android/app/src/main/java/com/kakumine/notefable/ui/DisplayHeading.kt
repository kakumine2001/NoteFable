package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp
import kotlin.math.floor

/**
 * 复杂文字（阿拉伯文、天城文/印度系文字、泰文/老挝文、藏文/缅甸文/高棉文）在 Android StaticLayout 下
 * 施加负字距会破坏连写、合字与附标排版，并在 wrap-content 测量时低估宽度导致末字异常换行；
 * 这些文字（以及任意 RTL 布局）统一归零字距。
 */
internal fun usesZeroLetterSpacing(text: String, rtl: Boolean): Boolean {
    if (rtl) return true
    for (i in text.indices) {
        if (isComplexShapingChar(text[i])) return true
    }
    return false
}

private fun isComplexShapingChar(c: Char): Boolean {
    val code = c.code
    return code in 0x0600..0x06FF || // Arabic
        code in 0x0750..0x077F || // Arabic Supplement
        code in 0x08A0..0x08FF || // Arabic Extended-A
        code in 0x0900..0x0DFF || // Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Sinhala
        code in 0x0E00..0x0EFF || // Thai, Lao
        code in 0x0F00..0x109F || // Tibetan, Myanmar
        code in 0x1780..0x17FF || // Khmer
        code in 0xFB50..0xFDFF || // Arabic Presentation Forms-A
        code in 0xFE70..0xFEFF    // Arabic Presentation Forms-B
}

/** 标题换行是否属于“不自然断行”（单词内部硬断行，或末行只剩 1 个可见字符）。 */
internal fun hasAwkwardHeadingWrap(
    text: String,
    lineRanges: List<IntRange>,
    allowMultiLineIfSingleWord: Boolean = false,
): Boolean {
    if (lineRanges.size <= 1) return false
    if (!allowMultiLineIfSingleWord && text.none { it.isWhitespace() }) return true

    val lastLine = lineRanges.last().let { r ->
        val start = r.first.coerceIn(0, text.length)
        val end = r.last.coerceIn(start, text.length)
        text.substring(start, end).trim()
    }
    if (visibleCodePointCount(lastLine) <= 1) return true

    for (i in 0 until lineRanges.lastIndex) {
        val boundary = lineRanges[i].last.coerceIn(0, text.length)
        if (boundary in 1 until text.length) {
            val before = text[boundary - 1]
            val after = text[boundary]
            if (!before.isWhitespace() && !after.isWhitespace() &&
                before != '-' && before != '‐' && before != '/' &&
                !isCjkLike(before) && !isCjkLike(after)
            ) {
                return true
            }
        }
    }
    return false
}

private fun visibleCodePointCount(s: String): Int {
    var count = 0
    var i = 0
    while (i < s.length) {
        val cp = Character.codePointAt(s, i)
        val type = Character.getType(cp)
        if (type != Character.NON_SPACING_MARK.toInt() &&
            type != Character.COMBINING_SPACING_MARK.toInt() &&
            type != Character.ENCLOSING_MARK.toInt() &&
            type != Character.FORMAT.toInt()
        ) {
            count++
        }
        i += Character.charCount(cp)
    }
    return count
}

private fun isCjkLike(c: Char): Boolean {
    val code = c.code
    return code in 0x3040..0x30FF || // Hiragana, Katakana
        code in 0x3400..0x9FFF || // CJK Unified Ideographs
        code in 0xAC00..0xD7AF || // Hangul Syllables
        code in 0xF900..0xFAFF || // CJK Compatibility Ideographs
        code in 0xFF66..0xFF9F    // Halfwidth Katakana
}

/**
 * 在 `[minFontSizeSp, maxFontSizeSp]` 区间内按 1sp 步长寻找最大的不触发不自然换行的字号；
 * 若缩小到 `minFontSizeSp` 仍无法避免换行（例如无障碍超大字号），保持 `maxFontSizeSp` 交给平衡换行，
 * 不在超大字号下强行缩成小字或截断。
 */
internal fun selectDisplayHeadingFontSizeSp(
    text: String,
    maxFontSizeSp: Float,
    minFontSizeSp: Float,
    measureLineRanges: (fontSizeSp: Float) -> List<IntRange>,
): Float {
    val maxRanges = measureLineRanges(maxFontSizeSp)
    if (!hasAwkwardHeadingWrap(text, maxRanges)) return maxFontSizeSp

    var candidate = floor(maxFontSizeSp) - 1f
    if (candidate >= maxFontSizeSp) candidate = maxFontSizeSp - 1f
    while (candidate >= minFontSizeSp) {
        val ranges = measureLineRanges(candidate)
        if (!hasAwkwardHeadingWrap(text, ranges)) return candidate
        candidate -= 1f
    }
    return maxFontSizeSp
}

/**
 * 标题换行策略：
 * - CJK（中日韩）采用 `Strategy.Simple + WordBreak.Phrase`，尊重日语/韩语短语边界，
 *   避免 `Strategy.Balanced` 为均衡行宽而把片假名词从中间劈开（如「ワークスペー」/「スから追加」）；
 * - 空格分词语言保留 `LineBreak.Heading`（平衡换行）。
 */
internal fun headingLineBreakFor(text: String): LineBreak =
    if (text.any(::isCjkLike)) {
        LineBreak.Simple.copy(wordBreak = LineBreak.WordBreak.Phrase)
    } else {
        LineBreak.Heading
    }

/**
 * 大标题（空聊天、工作区首页、工作区空状态）：
 * - 复杂文字与 RTL 自动归零字距，避免连写断裂与 StaticLayout 误换行；
 * - 窄屏（如 320dp）下单个长词或无空格短语（如日文「新しいチャット」「ワークスペース」）
 *   只差几 dp 导致末字孤立换行时，在 `[minFontSize, maxFontSize]`（sp）内温和微调字号；
 * - 保留 sp 缩放与短语感知换行（`headingLineBreakFor`），不粗暴截断，兼容无障碍大字号。
 */
@Composable
internal fun DisplayHeading(
    text: String,
    maxFontSize: TextUnit,
    minFontSize: TextUnit,
    lineHeightRatio: Float,
    letterSpacingRatio: Float,
    fontWeight: FontWeight,
    color: Color,
    modifier: Modifier = Modifier,
    textAlign: TextAlign = TextAlign.Start,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Clip,
) {
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val zeroTracking = remember(text, rtl) { usesZeroLetterSpacing(text, rtl) }
    val lineBreak = remember(text) { headingLineBreakFor(text) }
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current

    fun styleFor(sizeSp: Float): TextStyle = TextStyle(
        color = color,
        fontSize = sizeSp.sp,
        lineHeight = (sizeSp * lineHeightRatio).sp,
        fontWeight = fontWeight,
        letterSpacing = if (zeroTracking) 0.sp else (sizeSp * letterSpacingRatio).sp,
        textAlign = textAlign,
        lineBreak = lineBreak,
    )

    BoxWithConstraints(modifier) {
        val maxWidthPx = constraints.maxWidth
        val chosenSizeSp = remember(
            text, maxWidthPx, maxFontSize, minFontSize, lineHeightRatio,
            letterSpacingRatio, fontWeight, zeroTracking, rtl, measurer, density.density, density.fontScale,
        ) {
            if (maxWidthPx <= 0 || maxWidthPx == Constraints.Infinity) {
                maxFontSize.value
            } else {
                selectDisplayHeadingFontSizeSp(
                    text = text,
                    maxFontSizeSp = maxFontSize.value,
                    minFontSizeSp = minFontSize.value,
                ) { sizeSp ->
                    val layout: TextLayoutResult = measurer.measure(
                        text = text,
                        style = styleFor(sizeSp),
                        constraints = Constraints(maxWidth = maxWidthPx),
                    )
                    (0 until layout.lineCount).map { line ->
                        layout.getLineStart(line)..layout.getLineEnd(line, visibleEnd = true)
                    }
                }
            }
        }
        Text(
            text = text,
            modifier = Modifier.fillMaxWidth(),
            style = styleFor(chosenSizeSp),
            maxLines = maxLines,
            overflow = overflow,
        )
    }
}
