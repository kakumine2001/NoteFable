package com.kakumine.notefable.ui

import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import com.kakumine.notefable.data.ActivityStep
import com.kakumine.notefable.data.ChatCitations
import com.kakumine.notefable.data.ChatQuote
import com.kakumine.notefable.data.FailureInfo
import com.kakumine.notefable.data.MathMarkdown
import com.kakumine.notefable.data.SearchFold
import com.kakumine.notefable.data.SplitAnswerCitations
import com.kakumine.notefable.data.SystemTextTranslator
import com.mikepenz.markdown.annotator.AnnotatorSettings
import com.mikepenz.markdown.annotator.DefaultAnnotatorSettings
import com.mikepenz.markdown.annotator.buildMarkdownAnnotatedString
import com.mikepenz.markdown.model.markdownAnnotator
import org.intellij.markdown.IElementType
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.MarkdownTokenTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.ast.findChildOfType
import org.intellij.markdown.flavours.gfm.GFMElementTypes
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import org.intellij.markdown.parser.MarkdownParser

// 聊天内查找（网页 src/components/chat-find-bar.tsx + src/lib/chat-find.ts，iOS Core/Chat/ChatFind.swift）。
// 顶栏的搜索在有消息的聊天里打开（ChatScreen）：顶栏换成查找栏，输入栏让位；找的是这段聊天画出来的文字。
// 规则和网页一样：检索词去掉首尾空白后按 SearchFold 折叠（大小写、全角半角、平假名片假名），命中不重叠，
// 每条消息分成“单元”（提问的引用 / 正文；回答的每个段落、标题、列表项的段落、表格单元格、代码块）各自找，
// 一个单元就是界面上一段连续的文字（加粗等行内样式切开的字也算在一起）。公式和图片不找。
// 单元的文字用 Markdown 库自己拼文字的函数算（和 AnswerMarkdown 画出来的一样），键是它在 Markdown 里的起点。

/** 一个单元：键（同一条消息里唯一）和画出来的文字。 */
internal data class ChatFindUnit(val key: String, val text: String)

/** 一条消息的所有单元（按画面上的顺序）。 */
internal data class ChatFindEntry(val messageKey: String, val units: List<ChatFindUnit>)

/** 一处命中：哪条消息、哪个单元、单元里的第几处（从 0 起）。 */
internal data class ChatFindMatch(val messageKey: String, val unit: String, val occurrence: Int)

/** 单元里的一段命中：UTF-16 范围，`current` 是现在选中的那处。 */
internal data class ChatFindSpan(val start: Int, val end: Int, val current: Boolean)

/** 原文里的一段（UTF-16 下标，左闭右开）。 */
internal data class ChatFindRange(val start: Int, val end: Int)

internal object ChatFind {
    /** 一个字的词在很长的聊天里也不至于记太多命中（网页 MAX_MATCHES）。 */
    const val MAX_MATCHES = 5000

    /** 行内公式在单元文字里换成这个字（公式不找；长度和画出来的一样，涂色的位置才对得上）。 */
    const val INLINE_PLACEHOLDER = '￼'

    const val USER_QUOTE = "quote"
    const val USER_BODY = "body"

    /** Compose 的行内内容（公式）在 AnnotatedString 里的标记（foundation 的 INLINE_CONTENT_TAG）。 */
    private const val INLINE_CONTENT_TAG = "androidx.compose.foundation.text.inlineContent"

    fun needle(query: String): String = SearchFold.foldSearchText(query.trim())

    /** [text] 里和 [needle]（已折叠）一样的地方，从左到右、不重叠（网页 findTextRanges）。 */
    fun ranges(text: String, needle: String): List<ChatFindRange> {
        if (needle.isEmpty() || text.isEmpty()) return emptyList()
        val map = SearchFold.foldWithMap(text)
        val out = ArrayList<ChatFindRange>()
        var at = map.folded.indexOf(needle)
        while (at != -1) {
            val start = map.starts[at]
            val end = map.ends[at + needle.length - 1]
            // 展开的一个字（㌔→キロ）中间开始的命中可能和前一处指同一段原文：重叠的不要。
            if (out.isEmpty() || start >= out.last().end) out.add(ChatFindRange(start, end))
            at = map.folded.indexOf(needle, at + needle.length)
        }
        return out
    }

    /** 提问：开头的引用、正文（和 UserTurn 一样用 ChatQuote.split）。 */
    fun userUnits(content: String): List<ChatFindUnit> {
        if (content.isEmpty()) return emptyList()
        val (quote, body) = ChatQuote.split(content)
        return buildList {
            if (quote != null) add(ChatFindUnit(USER_QUOTE, quote))
            add(ChatFindUnit(USER_BODY, body))
        }
    }

    /** 回答（[content] 是画出来的那份 Markdown，见 [displayedAnswer]）：按 AnswerMarkdown 的画法分成单元。 */
    fun answerUnits(content: String): List<ChatFindUnit> {
        if (content.isEmpty()) return emptyList()
        val math = MathMarkdown.prepare(content)
        val out = ArrayList<ChatFindUnit>()
        collect(math.text, math.formulas, "", out)
        return out
    }

    private fun collect(text: String, formulas: List<MathMarkdown.Formula>, prefix: String, out: MutableList<ChatFindUnit>) {
        val tree = MarkdownParser(GFMFlavourDescriptor()).buildMarkdownTreeFromString(text)
        val settings = DefaultAnnotatorSettings(
            linkTextSpanStyle = TextLinkStyles(),
            codeSpanStyle = SpanStyle(),
            annotator = if (formulas.isEmpty()) markdownAnnotator() else mathAnnotator(formulas),
        )
        tree.children.forEach { walk(it, text, formulas, prefix, settings, out) }
    }

    private fun walk(
        node: ASTNode,
        content: String,
        formulas: List<MathMarkdown.Formula>,
        prefix: String,
        settings: AnnotatorSettings,
        out: MutableList<ChatFindUnit>,
    ) {
        when (node.type) {
            MarkdownElementTypes.PARAGRAPH -> {
                // 整段只有一个独立公式：画成居中的公式，不找。
                if (MathMarkdown.displayFormula(content.substring(node.startOffset, node.endOffset), formulas) != null) return
                out += ChatFindUnit(paragraphKey(prefix, node), inlineText(content, node, settings))
            }
            MarkdownElementTypes.ATX_1, MarkdownElementTypes.ATX_2, MarkdownElementTypes.ATX_3,
            MarkdownElementTypes.ATX_4, MarkdownElementTypes.ATX_5, MarkdownElementTypes.ATX_6 ->
                out += ChatFindUnit(paragraphKey(prefix, node), inlineText(content, node, settings, MarkdownTokenTypes.ATX_CONTENT))
            MarkdownElementTypes.SETEXT_1, MarkdownElementTypes.SETEXT_2 ->
                out += ChatFindUnit(paragraphKey(prefix, node), inlineText(content, node, settings, MarkdownTokenTypes.SETEXT_CONTENT))
            MarkdownElementTypes.CODE_FENCE -> {
                val code = codeFenceText(content, node) ?: return
                // ```math 的代码块是独立公式。
                if (codeFenceLanguage(content, node) == "math" && code.isNotBlank()) return
                out += ChatFindUnit(codeKey(prefix, node), code.removeSuffix("\n"))
            }
            MarkdownElementTypes.CODE_BLOCK -> out += ChatFindUnit(codeKey(prefix, node), codeBlockText(content, node).removeSuffix("\n"))
            GFMElementTypes.TABLE -> node.children
                .filter { it.type == GFMElementTypes.HEADER || it.type == GFMElementTypes.ROW }
                .forEach { row ->
                    row.children.filter { it.type == GFMTokenTypes.CELL }.forEach { cell ->
                        out += ChatFindUnit(cellKey(prefix, cell), maskInline(content.buildMarkdownAnnotatedString(cell, TextStyle(), settings)))
                    }
                }
            MarkdownElementTypes.BLOCK_QUOTE -> collect(blockQuoteBody(content, node), formulas, quotePrefix(prefix, node), out)
            MarkdownElementTypes.ORDERED_LIST, MarkdownElementTypes.UNORDERED_LIST -> node.children
                .filter { it.type == MarkdownElementTypes.LIST_ITEM }
                .forEach { item -> item.children.forEach { walk(it, content, formulas, prefix, settings, out) } }
            // 图片、分隔线、零散的文字记号：画出来没有可找的正文。
            MarkdownTokenTypes.TEXT, MarkdownTokenTypes.EOL, MarkdownElementTypes.IMAGE, MarkdownTokenTypes.HORIZONTAL_RULE -> Unit
            else -> node.children.forEach { walk(it, content, formulas, prefix, settings, out) }
        }
    }

    /** 段落 / 标题画出来的文字（库的 MarkdownParagraph / MarkdownHeader 一样的拼法）。 */
    private fun inlineText(content: String, node: ASTNode, settings: AnnotatorSettings, childType: IElementType? = null): String {
        val child = childType?.let { node.findChildOfType(it) } ?: node
        return maskInline(buildAnnotatedString { buildMarkdownAnnotatedString(content, child, settings) })
    }

    /** 行内公式（行内内容）的位置换成 [INLINE_PLACEHOLDER]，长度不变。 */
    fun maskInline(text: AnnotatedString): String {
        val inline = text.getStringAnnotations(INLINE_CONTENT_TAG, 0, text.length)
        if (inline.isEmpty()) return text.text
        val chars = text.text.toCharArray()
        inline.forEach { for (i in it.start until it.end) chars[i] = INLINE_PLACEHOLDER }
        return String(chars)
    }

    fun paragraphKey(prefix: String, node: ASTNode) = "${prefix}p${node.startOffset}"
    fun codeKey(prefix: String, node: ASTNode) = "${prefix}c${node.startOffset}"
    fun cellKey(prefix: String, cell: ASTNode) = "${prefix}t${cell.startOffset}"
    /** 引用块里的内容另外排（AnswerMarkdown 去掉 ">" 后递归），里面的键带上引用块的起点。 */
    fun quotePrefix(prefix: String, node: ASTNode) = "${prefix}q${node.startOffset}/"

    /** 引用块去掉每行开头的 ">" 后的 Markdown（AnswerMarkdown 用同一份递归排版）。 */
    fun blockQuoteBody(content: String, node: ASTNode): String =
        content.substring(node.startOffset, node.endOffset)
            .lines().joinToString("\n") { it.trimStart().removePrefix(">").removePrefix(" ") }

    fun codeFenceLanguage(content: String, node: ASTNode): String? =
        node.findChildOfType(MarkdownTokenTypes.FENCE_LANG)?.let { content.substring(it.startOffset, it.endOffset) }

    /** 围栏代码块的代码（库的 MarkdownCodeFence 一样的取法）；不完整的代码块是 null。 */
    fun codeFenceText(content: String, node: ASTNode): String? {
        if (node.children.size < 3) return null
        val language = codeFenceLanguage(content, node)
        val start = node.children[2].startOffset
        val minCodeFenceCount = if (language != null && node.children.size > 3) 3 else 2
        val end = node.children[(node.children.size - 2).coerceAtLeast(minCodeFenceCount)].endOffset
        return content.substring(start, end).replaceIndent()
    }

    /** 缩进代码块的代码（库的 MarkdownCodeBlock 一样的取法）。 */
    fun codeBlockText(content: String, node: ASTNode): String =
        content.substring(node.children.first().startOffset, node.children.last().endOffset).replaceIndent()

    /** 所有命中，按消息、单元、单元里的位置排（最多 [MAX_MATCHES] 处）。 */
    fun matches(entries: List<ChatFindEntry>, needle: String): List<ChatFindMatch> {
        if (needle.isEmpty()) return emptyList()
        val out = ArrayList<ChatFindMatch>()
        for (entry in entries) {
            for (unit in entry.units) {
                val found = ranges(unit.text, needle)
                for (i in found.indices) {
                    out += ChatFindMatch(entry.messageKey, unit.key, i)
                    if (out.size >= MAX_MATCHES) return out
                }
            }
        }
        return out
    }
}

/** 界面涂色用：检索词（已折叠）和现在选中的那处。 */
internal data class ChatFindHighlight(val needle: String, val current: ChatFindMatch?) {
    /** 消息 [messageKey] 的单元 [unit]（文字是 [text]）里要涂的地方。 */
    fun spans(messageKey: String, unit: String, text: String): List<ChatFindSpan> {
        val found = ChatFind.ranges(text, needle)
        if (found.isEmpty()) return emptyList()
        val selected = current?.takeIf { it.messageKey == messageKey && it.unit == unit }?.occurrence
        return found.mapIndexed { i, range -> ChatFindSpan(range.start, range.end, i == selected) }
    }
}

/** 回答正文实际画出来的 Markdown（AssistantTurn）。系统报错单独显示，末尾出处移到操作行。 */
internal fun UiMessage.displayedAnswer(systemText: SystemTextTranslator): String =
    displayedAnswerWithCitations(systemText).body

internal val UiMessage.answerFailure: FailureInfo?
    get() = failure ?: activity.firstNotNullOfOrNull { (it as? ActivityStep.Failure)?.info }

internal val UiMessage.answerMarkdown: String
    get() = if (role == MessageRole.Assistant && !usageLimit) answerFailure?.answerMarkdown(content) ?: content else content

internal fun UiMessage.displayedAnswerWithCitations(systemText: SystemTextTranslator, markdown: String = answerMarkdown): SplitAnswerCitations {
    if (usageLimit) return SplitAnswerCitations(systemText.t(content), emptyList())
    if (role != MessageRole.Assistant || errorDetail != null) return SplitAnswerCitations(markdown, emptyList())
    return ChatCitations.split(markdown)
}

/**
 * 查找栏的状态（网页 PageFindSession）：开在哪个聊天、词、所有命中、现在第几处。
 * 换了词或上一处 / 下一处时 [revealTick] 加一，消息列表把现在那处滚出来；内容变了重新数（[refresh]）时不滚。
 */
@Stable
internal class ChatFindController {
    /** 查找栏开着的聊天（换了聊天就不算开着，见 ChatScreen）。 */
    var openFor by mutableStateOf<String?>(null)
        private set
    var query by mutableStateOf("")
        private set
    var matches by mutableStateOf<List<ChatFindMatch>>(emptyList())
        private set
    var index by mutableIntStateOf(-1)
        private set
    var revealTick by mutableIntStateOf(0)
        private set

    /** 各条消息的单元按画出来的文字记着：打字和回答流式输出时只重算变了的消息。 */
    private var cache: Map<String, Pair<String, List<ChatFindUnit>>> = emptyMap()

    val needle: String get() = ChatFind.needle(query)
    val count: Int get() = matches.size
    val current: ChatFindMatch? get() = matches.getOrNull(index)

    /** 消息里要涂色的：输入了词才有。 */
    val highlight: ChatFindHighlight?
        get() = needle.takeIf { it.isNotEmpty() }?.let { ChatFindHighlight(it, current) }

    fun open(sessionKey: String) {
        openFor = sessionKey
    }

    fun close() {
        openFor = null
        query = ""
        matches = emptyList()
        index = -1
        cache = emptyMap()
    }

    /** 改了词：从头找，停在第一处。词和网页一样最多 [FIND_QUERY_MAX] 个 UTF-16 字。 */
    fun setQuery(text: String, entries: List<ChatFindEntry>) {
        query = text.take(FIND_QUERY_MAX)
        matches = ChatFind.matches(entries, needle)
        index = if (matches.isEmpty()) -1 else 0
        revealTick++
    }

    /** 上一处 / 下一处，两头接着转。 */
    fun step(forward: Boolean) {
        if (matches.isEmpty()) return
        index = ((index + if (forward) 1 else -1) % matches.size + matches.size) % matches.size
        revealTick++
    }

    /** 聊天的内容变了（回答还在生成、换了版本）：重新数，位置尽量不动（超过了停在最后一处），画面不滚。 */
    fun refresh(entries: List<ChatFindEntry>) {
        if (needle.isEmpty()) return
        matches = ChatFind.matches(entries, needle)
        index = if (matches.isEmpty()) -1 else index.coerceIn(0, matches.size - 1)
    }

    /** 这段聊天里每条消息的单元（[answerText] 给出回答画出来的 Markdown）。 */
    fun entries(messages: List<UiMessage>, answerText: (UiMessage) -> String): List<ChatFindEntry> {
        val next = HashMap<String, Pair<String, List<ChatFindUnit>>>(messages.size)
        val out = messages.map { message ->
            val user = message.role == MessageRole.User
            val text = if (user) message.content else if (message.content.isEmpty()) "" else answerText(message)
            val key = (if (user) "u:" else "a:") + message.key
            val units = cache[key]?.takeIf { it.first == text }?.second
                ?: if (user) ChatFind.userUnits(text) else ChatFind.answerUnits(text)
            next[key] = text to units
            ChatFindEntry(message.key, units)
        }
        cache = next
        return out
    }
}

/** 消息列表给每条消息的：查找时要涂的和“现在那处要滚出来”的次数（只给现在那处所在的消息）。没在查找时是 null。 */
internal data class ChatFindRow(val messageKey: String, val highlight: ChatFindHighlight, val revealToken: Int)

internal val LocalChatFindRow = compositionLocalOf<ChatFindRow?> { null }

/** 命中的颜色（网页 rgba(255,207,0,.4) / rgba(255,138,0,.75)；深色同色，文字颜色不变）。 */
internal object ChatFindPaint {
    val Match = Color(0x66FFCF00)
    val Current = Color(0xBFFF8A00)
}

/** [spans] 涂上底色。 */
internal fun AnnotatedString.withFind(spans: List<ChatFindSpan>): AnnotatedString {
    if (spans.isEmpty()) return this
    val builder = AnnotatedString.Builder(this)
    spans.forEach { span ->
        val end = span.end.coerceAtMost(length)
        if (span.start < end) builder.addStyle(SpanStyle(background = if (span.current) ChatFindPaint.Current else ChatFindPaint.Match), span.start, end)
    }
    return builder.toAnnotatedString()
}

/** 当前这一行（消息）里单元 [unit] 要涂的地方；不在查找时是空的。 */
@Composable
internal fun chatFindSpans(unit: String?, text: String): List<ChatFindSpan> {
    val row = LocalChatFindRow.current ?: return emptyList()
    if (unit == null) return emptyList()
    return row.highlight.spans(row.messageKey, unit, text)
}

/**
 * 现在那处在这个单元里时：每次要滚出来（[ChatFindRow.revealToken] 变了）就把它带进可视区。
 * 有排版结果时只带那几个字所在的范围（长段落也能对准），否则带整个单元。
 */
@Composable
internal fun ChatFindReveal(requester: BringIntoViewRequester, spans: List<ChatFindSpan>, layout: () -> TextLayoutResult? = { null }) {
    val token = LocalChatFindRow.current?.revealToken ?: 0
    val current = spans.firstOrNull { it.current } ?: return
    LaunchedEffect(token, current) {
        if (token == 0) return@LaunchedEffect
        val rect = layout()?.let { result ->
            val last = (current.end - 1).coerceAtLeast(current.start)
            if (last >= result.layoutInput.text.length) null
            else runCatching { result.getBoundingBox(current.start).let { first -> first.union(result.getBoundingBox(last)) } }.getOrNull()
        }
        // 上下各多留一行的余量，命中不贴着顶栏或底边。
        requester.bringIntoView(rect?.let { Rect(it.left, it.top - it.height * 2, it.right, it.bottom + it.height * 2) })
    }
}

private fun Rect.union(other: Rect) = Rect(minOf(left, other.left), minOf(top, other.top), maxOf(right, other.right), maxOf(bottom, other.bottom))
