import XCTest
@testable import NoteFableCore

// 聊天内查找（ChatFind / ChatFindState / ChatFindHighlight）。规则对照网页 src/lib/page-find.test.ts 的 findTextRanges 和 PageFindSession。
final class ChatFindTests: XCTestCase {
    private func ranges(_ text: String, _ query: String) -> [[Int]] {
        ChatFind.ranges(text, needle: ChatFind.needle(query)).map { [$0.start, $0.end] }
    }

    func testRangesFoldCaseWidthAndKana() {
        XCTAssertEqual(ranges("Tokyo, tokyo and ＴＯＫＹＯ", "tokyo"), [[0, 5], [7, 12], [17, 22]])
        XCTAssertEqual(ranges("きょうと と キョウト", "キョウト"), [[0, 4], [7, 11]])
        // ㌔ は「キロ」に畳まれる：原文では 1 文字。
        XCTAssertEqual(ranges("5㌔", "キロ"), [[1, 2]])
    }

    func testRangesDoNotOverlapAndIgnoreBlankQueries() {
        XCTAssertEqual(ranges("aaaa", "aa"), [[0, 2], [2, 4]])
        XCTAssertEqual(ranges("abc", "  "), [])
        XCTAssertEqual(ranges("", "a"), [])
        // 前後の空白は落とす（網頁の trim）。
        XCTAssertEqual(ranges("museum café", "  café "), [[7, 11]])
    }

    func testRangesUseUtf16Offsets() {
        // 絵文字（サロゲートペア）の後ろの位置は UTF-16 で数える。
        XCTAssertEqual(ranges("🖼️ 美術館と美術館", "美術館"), [[4, 7], [8, 11]])
    }

    func testSearchableTextSkipsMathAndUsesImageAlt() {
        let pieces: [AnswerInlinePiece] = [
            .text("x", AnswerInlineAttributes()),
            .math("y", AnswerInlineAttributes()),
            .text("z", AnswerInlineAttributes(code: true)),
            .image(source: "https://example.com/a.png", alt: "map", link: nil),
        ]
        XCTAssertEqual(ChatFind.searchableText(pieces), "x\u{FFFC}zmap")
        // 公式をまたいだ一致はない。
        XCTAssertEqual(ranges(ChatFind.searchableText(pieces), "xz"), [])
    }

    func testUserUnitsSplitQuoteAndBody() {
        XCTAssertEqual(ChatFind.userUnits("> quoted line\n\nWhat does it mean?"), [
            ChatFindUnit(key: ChatFind.userQuoteKey, text: "quoted line"),
            ChatFindUnit(key: ChatFind.userBodyKey, text: "What does it mean?"),
        ])
        XCTAssertEqual(ChatFind.userUnits("plain"), [ChatFindUnit(key: ChatFind.userBodyKey, text: "plain")])
        XCTAssertEqual(ChatFind.userUnits(""), [])
    }

    func testAnswerUnitsFollowTheRenderedBlocks() {
        let markdown = """
        ## Museums

        Visit **the museum** and $x^2$ more.

        - one
        - two

        > quoted

        | Name | Place |
        | --- | --- |
        | Mori | Roppongi |

        ```
        museum = 1
        ```

        $$
        a+b
        $$

        ---
        """
        let document = MarkdownDocument.parse(markdown)
        let units = ChatFind.answerUnits(document)
        XCTAssertEqual(units.map(\.text), [
            "Museums",
            "Visit the museum and \u{FFFC} more.",
            "one",
            "two",
            "quoted",
            "Name", "Place", "Mori", "Roppongi",
            "museum = 1",
        ])
        // key は画面の側が同じ規則で作る：見出し・段落は block id + 段の番号、表はセル、コードは block id。
        let blocks = document.blocks
        XCTAssertEqual(units[0].key, ChatFind.paragraphKey(block: blocks[0].id, segment: 0))
        XCTAssertEqual(units[1].key, ChatFind.paragraphKey(block: blocks[1].id, segment: 0))
        guard case .table = blocks[4].content, case .codeBlock = blocks[5].content else {
            return XCTFail("unexpected blocks: \(blocks.map(\.content.tag))")
        }
        XCTAssertEqual(units[5].key, ChatFind.cellKey(block: blocks[4].id, row: 0, column: 0))
        XCTAssertEqual(units[8].key, ChatFind.cellKey(block: blocks[4].id, row: 1, column: 1))
        XCTAssertEqual(units[9].key, ChatFind.codeKey(block: blocks[5].id))
        XCTAssertEqual(Set(units.map(\.key)).count, units.count)
    }

    func testAnswerUnitsSplitParagraphsAroundImages() {
        let units = ChatFind.answerUnits("before ![alt](https://example.com/a.png) after")
        XCTAssertEqual(units.map(\.text), ["before ", " after"])
        XCTAssertTrue(units[0].key.hasSuffix("#0"))
        XCTAssertTrue(units[1].key.hasSuffix("#2"))
    }

    private let entries = [
        ChatFindEntry(messageKey: "q1", units: [ChatFindUnit(key: "body", text: "museum in Tokyo")]),
        ChatFindEntry(messageKey: "a1", units: [
            ChatFindUnit(key: "0:p#0", text: "The museum shop, the MUSEUM café"),
            ChatFindUnit(key: "1:code", text: "museum = 1"),
        ]),
    ]

    func testMatchesKeepScreenOrder() {
        XCTAssertEqual(ChatFind.matches(entries, needle: ChatFind.needle("Museum")), [
            ChatFindMatch(messageKey: "q1", unit: "body", occurrence: 0),
            ChatFindMatch(messageKey: "a1", unit: "0:p#0", occurrence: 0),
            ChatFindMatch(messageKey: "a1", unit: "0:p#0", occurrence: 1),
            ChatFindMatch(messageKey: "a1", unit: "1:code", occurrence: 0),
        ])
        XCTAssertEqual(ChatFind.matches(entries, needle: ""), [])
    }

    func testMatchesStopAtTheLimit() {
        let long = ChatFindEntry(messageKey: "a", units: [ChatFindUnit(key: "u", text: String(repeating: "a", count: ChatFind.maxMatches + 10))])
        XCTAssertEqual(ChatFind.matches([long], needle: "a").count, ChatFind.maxMatches)
    }

    func testStateStepsAndWrapsAround() {
        var state = ChatFindState()
        XCTAssertEqual(state.position, "")
        state.setQuery("museum", entries: entries)
        XCTAssertEqual(state.count, 4)
        XCTAssertEqual(state.position, "1/4")
        state.step(forward: false)
        XCTAssertEqual(state.position, "4/4")
        XCTAssertEqual(state.current, ChatFindMatch(messageKey: "a1", unit: "1:code", occurrence: 0))
        state.step(forward: true)
        XCTAssertEqual(state.position, "1/4")
        state.setQuery("zzz", entries: entries)
        XCTAssertNil(state.position)
        XCTAssertNil(state.current)
        state.step(forward: true)
        XCTAssertEqual(state.index, -1)
        state.setQuery("   ", entries: entries)
        XCTAssertEqual(state.position, "")
    }

    func testStateClampsTheQueryLength() {
        var state = ChatFindState()
        state.setQuery(String(repeating: "あ", count: ChatFind.queryMax + 5), entries: [])
        XCTAssertEqual(state.query.utf16.count, ChatFind.queryMax)
    }

    func testRefreshKeepsThePositionWithoutJumpingBack() {
        var state = ChatFindState()
        state.setQuery("museum", entries: entries)
        state.step(forward: true)
        state.step(forward: true)
        XCTAssertEqual(state.index, 2)
        // 回答が伸びて一致が増えても、いまの位置（3 番目）はそのまま。
        let grown = entries + [ChatFindEntry(messageKey: "q2", units: [ChatFindUnit(key: "body", text: "another museum")])]
        state.refresh(entries: grown)
        XCTAssertEqual(state.position, "3/5")
        // 減ったら最後の一致に収める。
        state.refresh(entries: Array(entries.prefix(1)))
        XCTAssertEqual(state.position, "1/1")
        state.refresh(entries: [])
        XCTAssertNil(state.position)
    }

    func testHighlightMarksOnlyTheCurrentOccurrence() {
        let highlight = ChatFindHighlight(needle: ChatFind.needle("museum"), current: ChatFindMatch(messageKey: "a1", unit: "0:p#0", occurrence: 1))
        let text = "The museum shop, the MUSEUM café"
        XCTAssertEqual(highlight.spans(messageKey: "a1", unit: "0:p#0", text: text), [
            ChatFindSpan(start: 4, end: 10, current: false),
            ChatFindSpan(start: 21, end: 27, current: true),
        ])
        // 別のメッセージの同じ key の単元は、いまの一致ではない。
        XCTAssertEqual(highlight.spans(messageKey: "a2", unit: "0:p#0", text: text).filter(\.current), [])
        XCTAssertEqual(highlight.spans(messageKey: "a1", unit: "0:p#0", text: "nothing here"), [])
    }

    func testSlicesCutAPieceAtTheMatchBoundaries() {
        let spans = [ChatFindSpan(start: 2, end: 5, current: false), ChatFindSpan(start: 8, end: 12, current: true)]
        // 単元の [4, 10) にあたる小段："ab|cdef" の後半から 2 つ目の一致の途中まで。
        let slices = ChatFindSpan.slices("efghij", base: 4, spans: spans)
        XCTAssertEqual(slices.map(\.text), ["e", "fgh", "ij"])
        XCTAssertEqual(slices.map(\.span), [spans[0], nil, spans[1]])
        XCTAssertEqual(ChatFindSpan.slices("xyz", base: 20, spans: spans).map(\.text), ["xyz"])
        XCTAssertNil(ChatFindSpan.slices("xyz", base: 20, spans: spans)[0].span)
        // サロゲートペアの前後で切っても壊れない。
        let emoji = ChatFindSpan.slices("🖼️museum", base: 0, spans: [ChatFindSpan(start: 3, end: 9, current: true)])
        XCTAssertEqual(emoji.map(\.text), ["🖼️", "museum"])
    }

    func testCodePositionGivesTheLineAndTheTextBeforeTheMatch() {
        let code = "let a = 1\nprint(museum)\n  museum()"
        let first = ChatFindSpan(start: 16, end: 22, current: true).codePosition(in: code)
        XCTAssertEqual(first, ChatFindCodePosition(line: 1, prefix: "print(", text: "museum"))
        let last = ChatFindSpan(start: 26, end: 32, current: true).codePosition(in: code)
        XCTAssertEqual(last, ChatFindCodePosition(line: 2, prefix: "  ", text: "museum"))
        XCTAssertEqual(ChatFindSpan(start: 0, end: 3, current: true).codePosition(in: code), ChatFindCodePosition(line: 0, prefix: "", text: "let"))
        // UTF-16 の位置：絵文字の後ろでも同じ行の前置き文字がそのまま残る。
        XCTAssertEqual(
            ChatFindSpan(start: 3, end: 6, current: true).codePosition(in: "🖼️abc"),
            ChatFindCodePosition(line: 0, prefix: "🖼️", text: "abc")
        )
        XCTAssertNil(ChatFindSpan(start: 30, end: 40, current: true).codePosition(in: code))
        XCTAssertNil(ChatFindSpan(start: 4, end: 4, current: true).codePosition(in: code))
    }

    func testFindFieldKeepsRoomToEditAndShortensTheCountFirst() {
        // 量る前（幅 0）はいつも通り全部出す。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 0, fullWidth: 120, shortWidth: 22), .full)
        // 広い：アイコンも「Keine Ergebnisse」も入る。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 280, fullWidth: 105, shortWidth: 22), .full)
        // 320pt の窓：長い文言は 0/0 に縮め、入力欄に最低 56 を残す。
        let narrow = FindFieldFit.resolve(fieldWidth: 152, fullWidth: 115, shortWidth: 22)
        XCTAssertEqual(narrow, FindFieldFit(showsIcon: true, showsFull: false))
        XCTAssertGreaterThanOrEqual(152 - FindFieldFit.horizontalPadding - 25 - 30, FindFieldFit.minInput)
        // 長い件数（4999/5000 は元から短い表記）が入らないときは検索アイコンを外す。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 152, fullWidth: 66, shortWidth: 66), FindFieldFit(showsIcon: false, showsFull: false))
        // まだ入力していない（件数なし）ならアイコンは残る。入力欄の最低幅も取れないほど狭いときだけ外す。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 120, fullWidth: 0, shortWidth: 0), .full)
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 100, fullWidth: 0, shortWidth: 0), FindFieldFit(showsIcon: false, showsFull: false))
    }

    func testDisplayedAnswerLocalizesUsageLimitText() {
        let translator = SystemText.empty.translator("ja")
        let message = UiMessage("a1", .assistant, "plain answer")
        XCTAssertEqual(message.displayedAnswer(translator), "plain answer")
        XCTAssertNil(message.activityFailure)
    }
}
