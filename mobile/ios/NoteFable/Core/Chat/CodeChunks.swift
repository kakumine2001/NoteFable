import Foundation

// 很长的代码块分成几段画（界面 `CodeBlock`）：一个几千行的代码块画成一个 `Text` 时，排版、绘制都是一整块，
// 聊天内查找每换一处（现在那处的颜色变了）整块重排重画，几千处命中时主线程会卡上好几秒。按行切成每段最多
// `linesPerChunk` 行，每段是一个只在自己的文字或涂色变了时才重画的视图：换一处只重画旧的和新的那一两段。
// 段与段之间的换行符不画（下一段从新的一行开始），行距和整块画时一样（每段上下各留半个额外行距，两段之间合起来是一个）。

/// 代码块里的一段：从第 `firstLine` 行（从 0 数）开始，原文里 UTF-16 的 `start ..< start + length`，按高亮分好的 `runs`。
struct CodeChunk: Equatable, Sendable {
    let index: Int
    let firstLine: Int
    let start: Int
    let length: Int
    let runs: [CodeRun]

    var end: Int { start + length }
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
