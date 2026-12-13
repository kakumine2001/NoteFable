import Foundation
import Observation

// 聊天内查找（网页 `src/lib/chat-find.ts` + `page-find.ts` 的 findTextRanges，Android `ui/ChatFind.kt`）：
// 在打开的这段聊天里，按画面上的顺序找画出来的文字：提问（开头的引用、正文），回答的段落、标题、列表、引用块、表格的单元格、代码块。
// 公式（画成图片）、图片、思考过程、按钮上的字不找（网页跳过 .katex 和 button）。
// 一个“单元”（unit）是画面上连成一块的文字（一个 `AnswerRichText`、一个代码块、提问的引用或正文）：一处命中不会跨过两个单元。
// 界面（Features/Chat）拿同一个单元的 key 和同一段文字，用 `ChatFindHighlight.spans` 算出要涂色的位置。

/// 画面上连成一块的一段文字。`key` 在一条消息里唯一。
struct ChatFindUnit: Equatable, Sendable {
    let key: String
    let text: String
}

/// 一条消息里能找的文字，按画面上的顺序。`messageKey` 是消息列表的行 id（`UiMessage.key`）。
struct ChatFindEntry: Equatable, Sendable {
    let messageKey: String
    let units: [ChatFindUnit]
}

/// 一处命中：哪条消息、哪个单元、单元里的第几处（从 0 数）。
struct ChatFindMatch: Equatable, Hashable, Sendable {
    let messageKey: String
    let unit: String
    let occurrence: Int
}

enum ChatFind {
    /// 输入框最多收这么多 UTF-16 单位（和页面内查找、网页的 maxLength 200 一样）。
    static let queryMax = NotePageFind.queryMax
    /// 命中最多数到这么多（一个字的词在很长的聊天里找，也不至于卡住）。网页是 5000。
    static let maxMatches = 5000
    /// 行内公式在可找的文字里占的位置：一个找不到的字，前后的字不会连起来算命中。
    static let mathPlaceholder = "\u{FFFC}"

    // ---- 单元的 key（界面画的时候用同样的规则）----

    /// 段落、标题、HTML 块里的第 `segment` 段文字（段落里夹着图片时，图片前后各是一段；`AnswerInlineSegment.split` 的下标）。
    static func paragraphKey(block: String, segment: Int) -> String { "\(block)#\(segment)" }
    /// 表格的单元格：`row` 0 是表头。
    static func cellKey(block: String, row: Int, column: Int) -> String { "\(block)#\(row).\(column)" }
    /// 代码块。
    static func codeKey(block: String) -> String { block }
    /// 提问开头的引用、提问的正文。
    static let userQuoteKey = "quote"
    static let userBodyKey = "body"

    // ---- 文字 ----

    /// 检索词的折叠（网页 findTextRanges：去掉前后空白再折叠）。空白的词返回空字符串。
    static func needle(_ query: String) -> String {
        SearchFold.foldSearchText(query.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// `text` 里和 `needle`（已折叠）一样的地方：原文的 UTF-16 范围，从左到右、不重叠（网页 findTextRanges）。
    static func ranges(_ text: String, needle: String) -> [SearchFold.TextRange] {
        let target = Array(needle.utf16)
        guard !target.isEmpty, !text.isEmpty else { return [] }
        let map = SearchFold.foldWithMap(text)
        let folded = Array(map.folded.utf16)
        guard folded.count >= target.count else { return [] }
        var out: [SearchFold.TextRange] = []
        var at = 0
        let last = folded.count - target.count
        while at <= last {
            if folded[at] == target[0] && folded[at..<(at + target.count)].elementsEqual(target) {
                let start = map.starts[at]
                let end = map.ends[at + target.count - 1]
                // 展开的一个字（㌔→キロ）中间开始的命中可能和前一处指同一段原文：重叠的不要。
                if out.isEmpty || start >= out[out.count - 1].end { out.append(SearchFold.TextRange(start: start, end: end)) }
                at += target.count
            } else {
                at += 1
            }
        }
        return out
    }

    /// 一个 `AnswerRichText` 画出来的文字：公式是一个占位符，图片（表格单元格里的）是替代文字。
    static func searchableText(_ pieces: [AnswerInlinePiece]) -> String {
        var out = ""
        for piece in pieces {
            switch piece {
            case .text(let text, _): out += text
            case .math: out += mathPlaceholder
            case .image(_, let alt, _): out += alt
            }
        }
        return out
    }

    /// 提问的单元：开头的引用、正文（`ChatQuote.split`，和 `UserTurnText` 一样）。
    static func userUnits(_ content: String) -> [ChatFindUnit] {
        guard !content.isEmpty else { return [] }
        let parts = ChatQuote.split(content)
        var out: [ChatFindUnit] = []
        if let quote = parts.quote { out.append(ChatFindUnit(key: userQuoteKey, text: quote)) }
        out.append(ChatFindUnit(key: userBodyKey, text: parts.body))
        return out
    }

    /// 回答正文（Markdown 原文）的单元，按画面的顺序。
    static func answerUnits(_ markdown: String) -> [ChatFindUnit] {
        guard !markdown.isEmpty else { return [] }
        return answerUnits(MarkdownDocument.parse(markdown))
    }

    static func answerUnits(_ document: MarkdownDocument) -> [ChatFindUnit] {
        var out: [ChatFindUnit] = []
        appendUnits(document.blocks, to: &out)
        return out
    }

    private static func appendUnits(_ blocks: [MarkdownBlock], to out: inout [ChatFindUnit]) {
        for block in blocks {
            switch block.content {
            case .paragraph(let inlines), .heading(_, let inlines):
                appendParagraph(inlines, block: block.id, to: &out)
            case .html(let text):
                // 界面把 HTML 块当一段普通文字画（`AnswerParagraph(inlines: [.text(text)])`）。
                appendParagraph([.text(text)], block: block.id, to: &out)
            case .list(let list):
                for item in list.items { appendUnits(item.blocks, to: &out) }
            case .blockQuote(let children):
                appendUnits(children, to: &out)
            case .codeBlock(_, let code):
                out.append(ChatFindUnit(key: codeKey(block: block.id), text: code))
            case .table(let table):
                for (row, cells) in ([table.header] + table.rows).enumerated() {
                    for (column, cell) in cells.enumerated() {
                        let text = searchableText(AnswerInlinePiece.flatten(cell))
                        out.append(ChatFindUnit(key: cellKey(block: block.id, row: row, column: column), text: text))
                    }
                }
            case .thematicBreak, .math:
                break
            }
        }
    }

    private static func appendParagraph(_ inlines: [MarkdownInline], block: String, to out: inout [ChatFindUnit]) {
        for (index, segment) in AnswerInlineSegment.split(inlines).enumerated() {
            guard case .text(let pieces) = segment else { continue }
            out.append(ChatFindUnit(key: paragraphKey(block: block, segment: index), text: searchableText(pieces)))
        }
    }

    /// 所有命中，按画面的顺序（消息、单元、单元里的位置），最多 `maxMatches` 处。
    static func matches(_ entries: [ChatFindEntry], needle: String) -> [ChatFindMatch] {
        guard !needle.isEmpty else { return [] }
        var out: [ChatFindMatch] = []
        for entry in entries {
            for unit in entry.units {
                let found = ranges(unit.text, needle: needle)
                for occurrence in found.indices {
                    if out.count >= maxMatches { return out }
                    out.append(ChatFindMatch(messageKey: entry.messageKey, unit: unit.key, occurrence: occurrence))
                }
            }
        }
        return out
    }
}

/// 查找栏的状态：词、所有命中、现在是第几处（网页 PageFindSession）。
struct ChatFindState: Equatable, Sendable {
    private(set) var query = ""
    private(set) var matches: [ChatFindMatch] = []
    private(set) var index = -1

    var count: Int { matches.count }
    var needle: String { ChatFind.needle(query) }
    var current: ChatFindMatch? { matches.indices.contains(index) ? matches[index] : nil }

    /// 输入框旁边的 "3/12"；还没输入时是空的，没找到时是 nil（界面显示 "No results"）。
    var position: String? {
        if needle.isEmpty { return "" }
        return count > 0 ? "\(index + 1)/\(count)" : nil
    }

    /// 改了词：从头找，停在第一处；和当前词相同时不动（避免 TextField 聚焦或重排回写同一文本把位置重置回 1/N）。
    mutating func setQuery(_ text: String, entries: [ChatFindEntry]) {
        let clamped = NotePageFind.clamp(text)
        guard clamped != query else { return }
        query = clamped
        matches = ChatFind.matches(entries, needle: needle)
        index = matches.isEmpty ? -1 : 0
    }

    /// 上一处 / 下一处，两头接着转。
    mutating func step(forward: Bool) {
        guard !matches.isEmpty else { return }
        index = ((index + (forward ? 1 : -1)) % matches.count + matches.count) % matches.count
    }

    /// 聊天的内容变了（回答还在生成、换了版本）：重新数，位置尽量不动（网页 refresh：超过了就停在最后一处）。
    mutating func refresh(entries: [ChatFindEntry]) {
        guard !needle.isEmpty else { return }
        matches = ChatFind.matches(entries, needle: needle)
        index = matches.isEmpty ? -1 : min(max(index, 0), matches.count - 1)
    }
}

/// 一个单元里要涂色的一段：原文的 UTF-16 范围，`current` 是现在选中的那处。
struct ChatFindSpan: Equatable, Sendable {
    let start: Int
    let end: Int
    let current: Bool

    /// 单元里的一小段文字 `text`（从单元的第 `base` 个 UTF-16 位置开始）按命中的边界切开：每段带着盖住它的命中（没有是 nil）。
    /// 界面一段一段拼文字时用：行内样式切开的小段、代码高亮的一段颜色，各自只涂落在自己身上的那部分。
    static func slices(_ text: String, base: Int, spans: [ChatFindSpan]) -> [(text: String, span: ChatFindSpan?)] {
        let units = Array(text.utf16)
        let end = base + units.count
        let hits = spans.filter { $0.end > base && $0.start < end }
        guard !hits.isEmpty else { return [(text, nil)] }
        var out: [(text: String, span: ChatFindSpan?)] = []
        var cursor = base
        func emit(_ from: Int, _ to: Int, _ span: ChatFindSpan?) {
            guard to > from else { return }
            out.append((String(decoding: units[(from - base)..<(to - base)], as: UTF16.self), span))
        }
        for hit in hits {
            let from = max(hit.start, base)
            let to = min(hit.end, end)
            emit(cursor, from, nil)
            emit(from, to, hit)
            cursor = to
        }
        emit(cursor, end, nil)
        return out
    }
}

/// 不折行的代码里的一处在哪：第几行（从 0 数）、这一行开头到命中前的文字、命中的文字。界面按等宽字量出这一处的位置。
struct ChatFindCodePosition: Equatable, Sendable {
    let line: Int
    let prefix: String
    let text: String
}

extension ChatFindSpan {
    /// 这一处在代码 `code` 里的位置；超出原文时是 nil。
    func codePosition(in code: String) -> ChatFindCodePosition? {
        let units = Array(code.utf16)
        guard start >= 0, end > start, end <= units.count else { return nil }
        var line = 0
        var lineStart = 0
        for index in 0..<start where units[index] == 0x0A {
            line += 1
            lineStart = index + 1
        }
        return ChatFindCodePosition(
            line: line,
            prefix: String(decoding: units[lineStart..<start], as: UTF16.self),
            text: String(decoding: units[start..<end], as: UTF16.self)
        )
    }
}

/// 界面涂色用：检索词（已折叠）和现在选中的那处。没在查找时不给。
struct ChatFindHighlight: Equatable, Sendable {
    let needle: String
    let current: ChatFindMatch?

    /// 消息 `messageKey` 的单元 `unit`（文字是 `text`）里要涂色的地方。
    func spans(messageKey: String, unit: String, text: String) -> [ChatFindSpan] {
        let found = ChatFind.ranges(text, needle: needle)
        guard !found.isEmpty else { return [] }
        let selected = current.flatMap { $0.messageKey == messageKey && $0.unit == unit ? $0.occurrence : nil }
        return found.enumerated().map { offset, range in
            ChatFindSpan(start: range.start, end: range.end, current: offset == selected)
        }
    }
}

extension UiMessage {
    /// 回答正文实际画出来的 Markdown（`AssistantTurn`）：额度用完的提示和失败说明按界面语言换掉。
    func displayedAnswer(_ systemText: SystemTextTranslator) -> String {
        if usageLimit { return systemText.t(content) }
        return systemText.localizeFailure(content, failure ?? activityFailure)
    }

    /// 回答过程里记下的失败（`failure` 没带时用）。
    var activityFailure: FailureInfo? {
        for step in activity {
            if case .failure(_, let offset, let detail) = step { return FailureInfo(offset: offset, detail: detail) }
        }
        return nil
    }
}

/// 聊天内查找：开着没有、查找栏的状态、什么时候滚到现在那处（网页 ChatFindBar + PageFindSession）。
/// 底部标签栏的搜索（`AppRouter.tabBarTapped`）在有消息的聊天里打开它；换了聊天、离开聊天、聊天变空时关掉（`ChatWorkspace`）。
@MainActor
@Observable
final class ChatFindModel {
    private(set) var isOpen = false
    private(set) var state = ChatFindState()
    /// 每次打开（或已开着时再点搜索）加一：查找框获得焦点。
    private(set) var focusTick = 0
    /// 换了词、上一处 / 下一处时加一：消息列表滚到现在那处。内容变了重新数时不加（画面不动）。
    private(set) var revealTick = 0

    /// 各条消息的单元（Markdown 解析的结果）按消息和画出来的文字记着：打字时只重算变了的消息。
    @ObservationIgnored private var unitCache: [String: (text: String, units: [ChatFindUnit])] = [:]

    init() {}

    func open() {
        isOpen = true
        focusTick &+= 1
    }

    func close() {
        guard isOpen || !state.query.isEmpty else { return }
        isOpen = false
        state = ChatFindState()
        unitCache = [:]
    }

    func setQuery(_ text: String, messages: [UiMessage], systemText: SystemTextTranslator) {
        let clamped = NotePageFind.clamp(text)
        guard clamped != state.query else { return }
        state.setQuery(clamped, entries: entries(messages, systemText: systemText))
        revealTick &+= 1
    }

    func step(forward: Bool) {
        guard state.count > 0 else { return }
        state.step(forward: forward)
        revealTick &+= 1
    }

    /// 聊天的内容变了：重新数，位置尽量不动、画面不滚。
    func refresh(messages: [UiMessage], systemText: SystemTextTranslator) {
        guard isOpen else { return }
        state.refresh(entries: entries(messages, systemText: systemText))
    }

    /// 消息里要涂色的：开着、而且输入了词的时候才有。
    var highlight: ChatFindHighlight? {
        let needle = state.needle
        guard isOpen, !needle.isEmpty else { return nil }
        return ChatFindHighlight(needle: needle, current: state.current)
    }

    func entries(_ messages: [UiMessage], systemText: SystemTextTranslator) -> [ChatFindEntry] {
        var next: [String: (text: String, units: [ChatFindUnit])] = [:]
        let out = messages.map { message -> ChatFindEntry in
            let isUser = message.role == .user
            let text = isUser ? message.content : (message.content.isEmpty ? "" : message.displayedAnswer(systemText))
            let cacheKey = "\(isUser ? "u" : "a"):\(message.key)"
            let units: [ChatFindUnit]
            if let cached = unitCache[cacheKey], cached.text == text {
                units = cached.units
            } else {
                units = isUser ? ChatFind.userUnits(text) : ChatFind.answerUnits(text)
            }
            next[cacheKey] = (text, units)
            return ChatFindEntry(messageKey: message.key, units: units)
        }
        unitCache = next
        return out
    }
}
