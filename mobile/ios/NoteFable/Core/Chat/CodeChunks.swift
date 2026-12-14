import Foundation

// 很长的代码块分成几段画（界面 `CodeBlock`）：一个几千行的代码块画成一个 `Text` 时，排版、绘制都是一整块，
// 聊天内查找每换一处（现在那处的颜色变了）整块重排重画，几千处命中时主线程会卡上好几秒。按行切成每段最多
// `linesPerChunk` 行，每段是一个只在自己的文字或涂色变了时才重画的视图：换一处只重画旧的和新的那一两段。
// 段与段之间的换行符不画（下一段从新的一行开始），行距和整块画时一样（每段上下各留半个额外行距，两段之间合起来是一个）。

/// 代码段里的一行：在段内的 UTF-16 起点 `start`、长度 `length`（不含行尾换行符）、这一行的原文、以及是否全是可打印 ASCII
/// （不含制表符和非 ASCII 字符，等宽字体下可直接按列数 × 字宽算高亮框，不必逐处调排版测量）。
struct CodeChunkLine: Equatable, Sendable {
    let start: Int
    let length: Int
    let text: String
    let isPlainASCII: Bool

    var end: Int { start + length }
}

/// 一处命中在某一行上的片段：第 `line` 行（段内从 0 数）、行内 UTF-16 列范围 `start..<end`、是否现在那处。
struct CodeSpanSegment: Equatable, Sendable {
    let line: Int
    let start: Int
    let end: Int
    let current: Bool
}

/// 代码块里的一段：从第 `firstLine` 行（从 0 数）开始，原文里 UTF-16 的 `start ..< start + length`，按高亮分好的 `runs`。
struct CodeChunk: Equatable, Sendable {
    let index: Int
    let firstLine: Int
    let start: Int
    let length: Int
    let runs: [CodeRun]
    /// 这一段按行拆好的索引（供查找高亮背景按行算矩形）。
    let lines: [CodeChunkLine]
    /// 这一段里是否含从右到左的字符或双向控制符。
    let hasRTL: Bool

    var end: Int { start + length }

    /// 少量双向文字保留原生底色。限制每段拆出的样式数量，避免一行包含几千处命中时反复重排。
    func usesNativeHighlight(matchCount: Int) -> Bool { hasRTL && matchCount <= 50 }

    /// 跨段命中两边都涂色，但只能在第一段放一个滚动方块。
    func containsStart(of span: ChatFindSpan?) -> Bool {
        guard let span else { return false }
        return start <= span.start && span.start < end
    }

    init(
        index: Int,
        firstLine: Int,
        start: Int,
        length: Int,
        runs: [CodeRun],
        lines: [CodeChunkLine]? = nil,
        hasRTL: Bool? = nil
    ) {
        self.index = index
        self.firstLine = firstLine
        self.start = start
        self.length = length
        self.runs = runs
        if let lines, let hasRTL {
            self.lines = lines
            self.hasRTL = hasRTL
        } else {
            let analyzed = CodeChunks.analyzeLines(runs)
            self.lines = lines ?? analyzed.lines
            self.hasRTL = hasRTL ?? analyzed.hasRTL
        }
    }
}

enum CodeChunks {
    /// 每段最多这么多行（25pt 一行，一段约 1250pt，比一屏多一点）。
    static let linesPerChunk = 50

    /// 按行把高亮好的 `runs`（拼起来就是代码原文）切成段。不超过 `linesPerChunk` 行的代码是一段。
    /// 段之间的那个换行符不放进任何一段；最后一段收下剩下的全部文字（包括末尾的换行）。
    static func split(_ runs: [CodeRun], linesPerChunk: Int = linesPerChunk) -> [CodeChunk] {
        let perChunk = max(1, linesPerChunk)
        var chunks: [CodeChunk] = []
        var current: [CodeRun] = []
        var chunkStart = 0
        var chunkLine = 0
        var linesInChunk = 1
        var offset = 0

        func close(at end: Int) {
            chunks.append(CodeChunk(index: chunks.count, firstLine: chunkLine, start: chunkStart, length: end - chunkStart, runs: current))
            current = []
        }

        for run in runs {
            var pending: [UInt16] = []
            for unit in run.text.utf16 {
                if unit == 0x0A && linesInChunk >= perChunk {
                    // 这一段满了：换行符之前的归这一段，换行符本身不画，下一段从下一个字开始。
                    if !pending.isEmpty { current.append(CodeRun(text: String(decoding: pending, as: UTF16.self), kind: run.kind)) }
                    pending = []
                    close(at: offset)
                    offset += 1
                    chunkStart = offset
                    chunkLine += linesInChunk
                    linesInChunk = 1
                    continue
                }
                if unit == 0x0A { linesInChunk += 1 }
                pending.append(unit)
                offset += 1
            }
            if !pending.isEmpty { current.append(CodeRun(text: String(decoding: pending, as: UTF16.self), kind: run.kind)) }
        }
        // 代码正好在满段的换行处结束：最后一段会是空的。把换行符还给上一段，那一段的文字和整块画时的结尾一模一样。
        if offset == chunkStart, let last = chunks.popLast() {
            chunks.append(CodeChunk(
                index: last.index,
                firstLine: last.firstLine,
                start: last.start,
                length: last.length + 1,
                runs: last.runs + [CodeRun(text: "\n", kind: nil)]
            ))
            return chunks
        }
        close(at: offset)
        return chunks
    }

    /// 落在 `chunk` 里的涂色，换成这一段自己的 UTF-16 位置（跨过段边界的一处两边各涂自己那部分）。`spans` 按位置排好。
    static func spans(_ spans: [ChatFindSpan], in chunk: CodeChunk) -> [ChatFindSpan] {
        guard !spans.isEmpty, chunk.length > 0 else { return [] }
        var lower = 0
        var upper = spans.count
        // 第一个结束在这一段开头之后的（二分）。
        while lower < upper {
            let middle = (lower + upper) / 2
            if spans[middle].end <= chunk.start { lower = middle + 1 } else { upper = middle }
        }
        var out: [ChatFindSpan] = []
        var index = lower
        while index < spans.count, spans[index].start < chunk.end {
            let span = spans[index]
            let start = max(span.start, chunk.start) - chunk.start
            let end = min(span.end, chunk.end) - chunk.start
            if end > start { out.append(ChatFindSpan(start: start, end: end, current: span.current)) }
            index += 1
        }
        return out
    }

    /// 按行分析一段代码（每行的段内 UTF-16 起点、长度、原文、是否纯可打印 ASCII，以及整段是否含 RTL 字符）。
    static func analyzeLines(_ runs: [CodeRun]) -> (lines: [CodeChunkLine], hasRTL: Bool) {
        var lines: [CodeChunkLine] = []
        var lineUnits: [UInt16] = []
        var lineStart = 0
        var offset = 0
        var plainASCII = true
        var hasRTL = false

        func flushLine() {
            let text = String(decoding: lineUnits, as: UTF16.self)
            if !plainASCII && !hasRTL { hasRTL = rtl.test(text) }
            lines.append(CodeChunkLine(start: lineStart, length: lineUnits.count, text: text, isPlainASCII: plainASCII))
            lineUnits.removeAll(keepingCapacity: true)
            plainASCII = true
        }

        for run in runs {
            for unit in run.text.utf16 {
                if unit == 0x0A {
                    flushLine()
                    offset += 1
                    lineStart = offset
                    continue
                }
                if unit < 0x20 || unit > 0x7E { plainASCII = false }
                lineUnits.append(unit)
                offset += 1
            }
        }
        flushLine()
        return (lines, hasRTL)
    }

    /// 把段内的查找命中（已按 `start` 排好、不重叠）映射到每一行的列范围（跨行命中自动拆到各行）。
    static func lineSegments(_ spans: [ChatFindSpan], in lines: [CodeChunkLine]) -> [CodeSpanSegment] {
        guard !spans.isEmpty, !lines.isEmpty else { return [] }
        var out: [CodeSpanSegment] = []
        out.reserveCapacity(spans.count)
        var lineIndex = 0
        for span in spans {
            guard span.end > span.start else { continue }
            while lineIndex < lines.count && lines[lineIndex].end <= span.start {
                lineIndex += 1
            }
            var idx = lineIndex
            while idx < lines.count && lines[idx].start < span.end {
                let line = lines[idx]
                let segStart = max(span.start, line.start) - line.start
                let segEnd = min(span.end, line.end) - line.start
                if segEnd > segStart {
                    out.append(CodeSpanSegment(line: idx, start: segStart, end: segEnd, current: span.current))
                }
                if span.end <= line.end { break }
                idx += 1
            }
            lineIndex = idx
        }
        return out
    }

    /// 按完整 Unicode 标量检查，不能只看 UTF-16 的单个码元（例如 Adlam 在增补平面）。
    private static let rtl = ChatRegex(#"[\p{Bidi_Class=R}\p{Bidi_Class=AL}\p{Bidi_Control}]"#)
}

/// 一个代码单元的涂色记着：同一段代码、同一个检索词只数一遍命中（几千行的代码每次重画都重新折叠、查找要几十毫秒），
/// 换了现在那处只改 `current`。
final class ChatFindSpanCache {
    private var text: String?
    private var needle: String?
    private var ranges: [SearchFold.TextRange] = []

    init() {}

    func spans(_ highlight: ChatFindHighlight, messageKey: String, unit: String, text: String) -> [ChatFindSpan] {
        if text != self.text || highlight.needle != needle {
            ranges = ChatFind.ranges(text, needle: highlight.needle)
            self.text = text
            needle = highlight.needle
        }
        guard !ranges.isEmpty else { return [] }
        let selected = highlight.current.flatMap { $0.messageKey == messageKey && $0.unit == unit ? $0.occurrence : nil }
        return ranges.enumerated().map { offset, range in
            ChatFindSpan(start: range.start, end: range.end, current: offset == selected)
        }
    }
}
