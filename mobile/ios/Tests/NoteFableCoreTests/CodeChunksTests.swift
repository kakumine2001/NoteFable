import XCTest
@testable import NoteFableCore

// 很长的代码块分段画（CodeChunks）和代码单元的命中缓存（ChatFindSpanCache）。
final class CodeChunksTests: XCTestCase {
    /// chat-find-narrow 的代码块：1040 行、每行 5 个 "step"（FixtureCatalog.findMessagesPayload）。
    private let stepLog = Array(repeating: Array(repeating: "step", count: 5).joined(separator: " "), count: 1040)
        .joined(separator: "\n")

    private func text(_ chunk: CodeChunk) -> String { chunk.runs.map(\.text).joined() }

    private func lines(_ chunk: CodeChunk) -> Int { text(chunk).split(separator: "\n", omittingEmptySubsequences: false).count }

    func testShortCodeStaysOneChunkWithTheSameRuns() {
        let runs = CodeHighlighter.highlight("let a = 1\nprint(a)", "swift").runs("let a = 1\nprint(a)")
        let chunks = CodeChunks.split(runs)
        XCTAssertEqual(chunks.count, 1)
        XCTAssertEqual(chunks[0].runs, runs)
        XCTAssertEqual(chunks[0].start, 0)
        XCTAssertEqual(chunks[0].length, "let a = 1\nprint(a)".utf16.count)
        XCTAssertEqual(CodeChunks.split([]).map(\.length), [0])
    }

    func testLongCodeSplitsOnLinesAndJoinsBackToTheSameText() {
        let runs = CodeHighlighter.highlight(stepLog, "text").runs(stepLog)
        let chunks = CodeChunks.split(runs)
        XCTAssertEqual(chunks.count, 21)
        XCTAssertEqual(chunks.map(\.index), Array(0..<21))
        XCTAssertEqual(chunks.map(text).joined(separator: "\n"), stepLog)
        XCTAssertTrue(chunks.allSatisfy { lines($0) <= CodeChunks.linesPerChunk })
        XCTAssertEqual(chunks.map(lines).reduce(0, +), 1040)
        let units = Array(stepLog.utf16)
        var line = 0
        for chunk in chunks {
            XCTAssertEqual(chunk.firstLine, line)
            XCTAssertEqual(String(decoding: units[chunk.start..<chunk.end], as: UTF16.self), text(chunk))
            // 段之间那个换行符不在任何一段里。
            if chunk.end < units.count { XCTAssertEqual(units[chunk.end], 0x0A) }
            line += lines(chunk)
        }
    }

    func testRunsSplitInsideOneHighlightedRunKeepTheirKind() {
        // 一个跨了段边界的注释：两边各留一段同样颜色的文字。
        let comment = (0..<4).map { "# note \($0)" }.joined(separator: "\n")
        let runs = [CodeRun(text: "x = 1\n", kind: nil), CodeRun(text: comment, kind: .comment)]
        let chunks = CodeChunks.split(runs, linesPerChunk: 2)
        XCTAssertEqual(chunks.map(text), ["x = 1\n# note 0", "# note 1\n# note 2", "# note 3"])
        XCTAssertEqual(chunks[0].runs.map(\.kind), [nil, .comment])
        XCTAssertEqual(chunks[1].runs.map(\.kind), [.comment])
        XCTAssertEqual(chunks.map(\.firstLine), [0, 2, 4])
    }

    func testCodeEndingRightAtAFullChunkKeepsItsTrailingNewlineInTheLastChunk() {
        let code = "a\nb\nc\nd\n"
        let chunks = CodeChunks.split([CodeRun(text: code, kind: nil)], linesPerChunk: 2)
        XCTAssertEqual(chunks.map(text), ["a\nb", "c\nd\n"])
        XCTAssertEqual(chunks.last?.end, code.utf16.count)
    }

    func testSpansAreClippedAndShiftedIntoTheirChunk() {
        let chunk = CodeChunk(index: 1, firstLine: 2, start: 10, length: 10, runs: [])
        let spans = [
            ChatFindSpan(start: 0, end: 4, current: false),
            ChatFindSpan(start: 8, end: 12, current: true),
            ChatFindSpan(start: 14, end: 16, current: false),
            ChatFindSpan(start: 19, end: 22, current: false),
            ChatFindSpan(start: 25, end: 27, current: false),
        ]
        XCTAssertEqual(CodeChunks.spans(spans, in: chunk), [
            ChatFindSpan(start: 0, end: 2, current: true),
            ChatFindSpan(start: 4, end: 6, current: false),
            ChatFindSpan(start: 9, end: 10, current: false),
        ])
        XCTAssertEqual(CodeChunks.spans([], in: chunk), [])
    }

    func testEveryStepMatchLandsInExactlyOneChunkAndOnlyOneIsCurrent() {
        let runs = CodeHighlighter.highlight(stepLog, "text").runs(stepLog)
        let chunks = CodeChunks.split(runs)
        let current = ChatFindMatch(messageKey: "m", unit: "code", occurrence: 4998)
        let highlight = ChatFindHighlight(needle: ChatFind.needle("step"), current: current)
        let spans = highlight.spans(messageKey: "m", unit: "code", text: stepLog)
        XCTAssertEqual(spans.count, 5200)
        let perChunk = chunks.map { CodeChunks.spans(spans, in: $0) }
        XCTAssertEqual(perChunk.map(\.count).reduce(0, +), 5200)
        XCTAssertEqual(perChunk.map { $0.filter(\.current).count }, chunks.map { $0.index == 4998 / 250 ? 1 : 0 })
        // 每段的涂色落在这一段自己的文字上：都是 "step"。
        for (chunk, local) in zip(chunks, perChunk) {
            let units = Array(text(chunk).utf16)
            for span in local {
                XCTAssertEqual(String(decoding: units[span.start..<span.end], as: UTF16.self), "step")
            }
        }
    }

    /// 性能回归：上一处 / 下一处只改动一两段的涂色（界面只重画这几段，其余段 `.equatable()` 跳过），不是整块 21 段。
    func testSteppingTheCurrentMatchRepaintsAtMostTwoChunks() {
        let chunks = CodeChunks.split(CodeHighlighter.highlight(stepLog, "text").runs(stepLog))
        let cache = ChatFindSpanCache()
        let needle = ChatFind.needle("step")
        func painted(_ occurrence: Int?) -> [[ChatFindSpan]] {
            let current = occurrence.map { ChatFindMatch(messageKey: "m", unit: "code", occurrence: $0) }
            let spans = cache.spans(ChatFindHighlight(needle: needle, current: current), messageKey: "m", unit: "code", text: stepLog)
            return chunks.map { CodeChunks.spans(spans, in: $0) }
        }
        func changed(_ a: [[ChatFindSpan]], _ b: [[ChatFindSpan]]) -> Int { zip(a, b).filter { $0 != $1 }.count }
        // 1 → 5000 → 4999（chat-find-narrow）、段内一步、跨段一步、打开后第一次选中。
        XCTAssertEqual(changed(painted(0), painted(4999)), 2)
        XCTAssertEqual(changed(painted(4999), painted(4998)), 1)
        XCTAssertEqual(changed(painted(249), painted(250)), 2)
        XCTAssertEqual(changed(painted(nil), painted(0)), 1)
    }

    func testSpanCacheMatchesTheHighlightAndFollowsTheCurrentMatch() {
        let cache = ChatFindSpanCache()
        let needle = ChatFind.needle("step")
        for occurrence in [0, 4998, 4999] {
            let highlight = ChatFindHighlight(needle: needle, current: ChatFindMatch(messageKey: "m", unit: "code", occurrence: occurrence))
            XCTAssertEqual(
                cache.spans(highlight, messageKey: "m", unit: "code", text: stepLog),
                highlight.spans(messageKey: "m", unit: "code", text: stepLog)
            )
        }
        // 现在那处在别的单元：一处都不是 current。
        let elsewhere = ChatFindHighlight(needle: needle, current: ChatFindMatch(messageKey: "m", unit: "other", occurrence: 1))
        XCTAssertFalse(cache.spans(elsewhere, messageKey: "m", unit: "code", text: stepLog).contains(where: \.current))
        // 换了词、换了文字都重新数。
        let other = ChatFindHighlight(needle: ChatFind.needle("ste"), current: nil)
        XCTAssertEqual(cache.spans(other, messageKey: "m", unit: "code", text: "steps ste"), other.spans(messageKey: "m", unit: "code", text: "steps ste"))
        XCTAssertEqual(cache.spans(other, messageKey: "m", unit: "code", text: "x"), [])
    }

    func testAnalyzeLinesClassifiesPlainASCIIAndRTL() {
        let asciiChunk = CodeChunks.split([CodeRun(text: "let x = 1\nreturn x", kind: nil)])[0]
        XCTAssertFalse(asciiChunk.hasRTL)
        XCTAssertEqual(asciiChunk.lines.map(\.text), ["let x = 1", "return x"])
        XCTAssertEqual(asciiChunk.lines.map(\.start), [0, 10])
        XCTAssertEqual(asciiChunk.lines.map(\.length), [9, 8])
        XCTAssertEqual(asciiChunk.lines.map(\.isPlainASCII), [true, true])

        let mixedChunk = CodeChunks.split([CodeRun(text: "\tindented\n你好 world\nplain", kind: nil)])[0]
        XCTAssertFalse(mixedChunk.hasRTL)
        XCTAssertEqual(mixedChunk.lines.map(\.isPlainASCII), [false, false, true])

        let arabicChunk = CodeChunks.split([CodeRun(text: "let msg = \"مرحبا\"", kind: nil)])[0]
        XCTAssertTrue(arabicChunk.hasRTL)
        XCTAssertEqual(arabicChunk.lines.map(\.isPlainASCII), [false])

        let hebrewChunk = CodeChunks.split([CodeRun(text: "// שלום", kind: .comment)])[0]
        XCTAssertTrue(hebrewChunk.hasRTL)
    }

    func testLineSegmentsMapSingleMultiLineAndStressSpans() {
        let chunk = CodeChunks.split([CodeRun(text: "aa bb\n\ncc dd", kind: nil)])[0]
        let spans = [
            ChatFindSpan(start: 0, end: 2, current: false),   // "aa" on line 0
            ChatFindSpan(start: 3, end: 5, current: true),    // "bb" on line 0
            ChatFindSpan(start: 5, end: 9, current: false),   // spans across empty line 1 into "cc" on line 2
            ChatFindSpan(start: 10, end: 12, current: false), // "dd" on line 2
        ]
        XCTAssertEqual(CodeChunks.lineSegments(spans, in: chunk.lines), [
            CodeSpanSegment(line: 0, start: 0, end: 2, current: false),
            CodeSpanSegment(line: 0, start: 3, end: 5, current: true),
            CodeSpanSegment(line: 2, start: 0, end: 2, current: false),
            CodeSpanSegment(line: 2, start: 3, end: 5, current: false),
        ])

        // 1040 行 / 5200 命中：全部 21 段纯 ASCII、无 RTL，所有片段精确对应 "step"。
        let chunks = CodeChunks.split(CodeHighlighter.highlight(stepLog, "text").runs(stepLog))
        XCTAssertTrue(chunks.allSatisfy { !$0.hasRTL && $0.lines.allSatisfy(\.isPlainASCII) })
        let highlight = ChatFindHighlight(
            needle: ChatFind.needle("step"),
            current: ChatFindMatch(messageKey: "m", unit: "code", occurrence: 4996)
        )
        let allSpans = highlight.spans(messageKey: "m", unit: "code", text: stepLog)
        var totalSegments = 0
        var currentSegments = 0
        for chunk in chunks {
            let local = CodeChunks.spans(allSpans, in: chunk)
            let segments = CodeChunks.lineSegments(local, in: chunk.lines)
            totalSegments += segments.count
            for seg in segments {
                if seg.current { currentSegments += 1 }
                let units = Array(chunk.lines[seg.line].text.utf16)
                XCTAssertEqual(String(decoding: units[seg.start..<seg.end], as: UTF16.self), "step")
            }
        }
        XCTAssertEqual(totalSegments, 5200)
        XCTAssertEqual(currentSegments, 1)
    }

    func testSpanningMatchPaintsBothPiecesButHasOnlyOneMarker() {
        let chunks = CodeChunks.split([CodeRun(text: "x step\nstep y", kind: nil)], linesPerChunk: 1)
        let span = ChatFindSpan(start: 2, end: 11, current: true)
        XCTAssertEqual(chunks.map { $0.containsStart(of: span) }, [true, false])
        XCTAssertEqual(chunks.map { CodeChunks.spans([span], in: $0).first?.current }, [true, true])
        XCTAssertFalse(chunks.contains { $0.containsStart(of: nil) })
    }

    func testLongSingleLinesKeepUTF16OffsetsWithTabsAndBidirectionalText() {
        for prefix in ["\t", "漢字🙂 ", "ش ", "𞤈 ", "\u{2068}"] {
            let text = prefix + String(repeating: "step ", count: 5200)
            let chunk = CodeChunks.split([CodeRun(text: text, kind: nil)])[0]
            let rtl = !["\t", "漢字🙂 "].contains(prefix)
            XCTAssertEqual(chunk.hasRTL, rtl)
            XCTAssertEqual(chunk.usesNativeHighlight(matchCount: 1), rtl)
            XCTAssertFalse(chunk.usesNativeHighlight(matchCount: 5200))
            XCTAssertFalse(chunk.lines[0].isPlainASCII)
            let current = ChatFindMatch(messageKey: "m", unit: "code", occurrence: 4996)
            let spans = ChatFindHighlight(needle: "step", current: current).spans(messageKey: "m", unit: "code", text: text)
            let segments = CodeChunks.lineSegments(spans, in: chunk.lines)
            XCTAssertEqual(segments.count, 5200)
            let lower = prefix.utf16.count + 4996 * 5
            XCTAssertEqual(segments.first(where: \.current), CodeSpanSegment(line: 0, start: lower, end: lower + 4, current: true))
        }
    }
}
