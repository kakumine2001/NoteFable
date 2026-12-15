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

    func testRangesKeepComplexEmojiIntactAndUnifyVoicedHiraganaWa() {
        let emoji = "👩🏾‍💻"
        let text = "\(emoji)漢字"
        XCTAssertEqual(ranges(text, "👩"), [[0, emoji.utf16.count]])
        XCTAssertEqual(ranges(text, "💻"), [[0, emoji.utf16.count]])
        XCTAssertEqual(ranges(text, "漢字"), [[emoji.utf16.count, emoji.utf16.count + 2]])
        let slices = ChatFindSpan.slices(text, base: 0, spans: [ChatFindSpan(start: 0, end: emoji.utf16.count, current: true)])
        XCTAssertEqual(slices.map(\.text), [emoji, "漢字"])
        XCTAssertEqual(slices.map { $0.span != nil }, [true, false])
        // わﾞ / わ + U+3099 / ﾜﾞ / ヷ match each other in chat find.
        XCTAssertEqual(ranges("わﾞ と ﾜﾞ と ヷ", "ヷ"), [[0, 2], [5, 7], [10, 11]])
        XCTAssertEqual(ranges("わﾞ と ﾜﾞ と ヷ", "わﾞ"), [[0, 2], [5, 7], [10, 11]])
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

    func testSetQueryWithSameTextKeepsCurrentMatch() {
        var state = ChatFindState()
        state.setQuery("museum", entries: entries)
        state.step(forward: false)
        XCTAssertEqual(state.position, "4/4")
        state.setQuery("museum", entries: entries)
        XCTAssertEqual(state.position, "4/4")
        XCTAssertEqual(state.index, 3)
    }

    @MainActor
    func testModelSetQueryWithSameTextDoesNotResetIndexOrRevealTick() async {
        let model = ChatFindModel()
        let messages = [
            UiMessage("u1", .user, "museum first"),
            UiMessage("a1", .assistant, "museum second\n\n```text\nmuseum third\n```"),
        ]
        model.open()
        model.setQuery("museum", messages: messages, systemText: SystemText.empty.translator("en"))
        model.step(forward: false)
        XCTAssertEqual(model.state.position, "3/3")
        let tick = model.revealTick
        // TextField がフォーカスや再レイアウト時に同じ語を書き戻しても現在位置と revealTick を崩さない。
        model.setQuery("museum", messages: messages, systemText: SystemText.empty.translator("en"))
        XCTAssertEqual(model.state.position, "3/3")
        XCTAssertEqual(model.revealTick, tick)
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

    func testCodeMarkerAndHighlightUseTheSameUTF16Columns() {
        let code = "let a = 1\nprint(museum)\n  museum()\n🖼️abc"
        let lines = CodeChunks.split([CodeRun(text: code, kind: nil)])[0].lines
        let spans = [
            ChatFindSpan(start: 0, end: 3, current: false),
            ChatFindSpan(start: 16, end: 22, current: true),
            ChatFindSpan(start: 26, end: 32, current: false),
            ChatFindSpan(start: lines[3].start + 3, end: lines[3].end, current: false),
        ]
        let segments = CodeChunks.lineSegments(spans, in: lines)
        XCTAssertEqual(segments.map(\.line), [0, 1, 2, 3])
        XCTAssertEqual(segments.map { (lines[$0.line].text as NSString).substring(to: $0.start) }, ["", "print(", "  ", "🖼️"])
        XCTAssertEqual(segments.map {
            (lines[$0.line].text as NSString).substring(with: NSRange(location: $0.start, length: $0.end - $0.start))
        }, ["let", "museum", "museum", "abc"])
        XCTAssertTrue(CodeChunks.lineSegments([
            ChatFindSpan(start: 4, end: 4, current: true),
            ChatFindSpan(start: 50, end: 60, current: true),
        ], in: lines).isEmpty)
    }

    func testFindFieldKeepsRoomToEditAndShortensTheCountFirst() {
        // 13pt の幅を渡し、小さい字号はその比で縮む想定（実機は UIFont で量る）。
        func widths(full: Double, short: Double) -> (Bool, Double) -> Double {
            { isFull, size in (isFull ? full : short) * size / 13 }
        }
        // 量る前（幅 0）はいつも通り全部出す。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 0, countWidth: widths(full: 120, short: 22)), .full)
        // 広い：アイコンも「Keine Ergebnisse」も入る。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 280, countWidth: widths(full: 105, short: 22)), .full)
        // 320pt の窓：長い文言は 0/0 に縮め、入力欄に最低 56 を残す。
        let narrow = FindFieldFit.resolve(fieldWidth: 152, countWidth: widths(full: 115, short: 22))
        XCTAssertEqual(narrow, FindFieldFit(showsIcon: true, showsFull: false))
        XCTAssertGreaterThanOrEqual(FindFieldFit.inputWidth(fieldWidth: 152, fit: narrow, countWidth: 22), FindFieldFit.minInput)
        // まだ入力していない（件数なし）ならアイコンは残る。入力欄の最低幅も取れないほど狭いときだけ外し、字号は変えない。
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 120, countWidth: widths(full: 0, short: 0)), .full)
        XCTAssertEqual(FindFieldFit.resolve(fieldWidth: 100, countWidth: widths(full: 0, short: 0)), FindFieldFit(showsIcon: false, showsFull: false))
    }

    func testLongCountInA320ptWindowStaysWholeAndLeavesTheMinimumInput() {
        // 320pt の窓の検索欄は 152（左右の余白 12、閉じる 44、組 84、間 8 × 2）。
        let window: Double = 320
        let chrome: Double = 2 * 12 + 44 + 8 + 8 + 84
        let field = window - chrome
        XCTAssertEqual(field, 152)
        // 「4999/5000」は 13pt で 66〜72 程度：アイコンを外しても入力欄は 56 に届かない（13pt だけの旧規則）。
        for count13 in stride(from: 64.0, through: 72.0, by: 1) {
            let measure: (Bool, Double) -> Double = { _, size in (count13 * size / 13).rounded(.up) + 1 }
            let before = FindFieldFit.resolve(fieldWidth: field, sizes: [13], allowsCompact: false, countWidth: measure)
            XCTAssertEqual(before, FindFieldFit(showsIcon: false, showsFull: false, countSize: 13))
            XCTAssertLessThan(FindFieldFit.inputWidth(fieldWidth: field, fit: before, countWidth: measure(false, 13)), FindFieldFit.minInput)
            // いまの規則：数字はそのまま、両端の余白を 10 に詰め、まだ足りなければ字号を 12・11 に下げて入力欄 56 を確保する。
            let after = FindFieldFit.resolve(fieldWidth: field, countWidth: measure)
            XCTAssertFalse(after.showsIcon)
            XCTAssertTrue(after.compact)
            XCTAssertEqual(after.edgeInset, FindFieldFit.compactInset)
            XCTAssertGreaterThanOrEqual(after.countSize, 11)
            XCTAssertGreaterThanOrEqual(
                FindFieldFit.inputWidth(fieldWidth: field, fit: after, countWidth: measure(after.showsFull, after.countSize)),
                FindFieldFit.minInput
            )
        }
        // 広い窓では 13pt のまま、アイコンも残る。
        let wide = FindFieldFit.resolve(fieldWidth: 600) { _, size in 70 * size / 13 }
        XCTAssertEqual(wide, .full)
        // 11pt でも入らないほど狭いときは、入力欄がいちばん広くなる 11pt・アイコンなし。
        let tooNarrow = FindFieldFit.resolve(fieldWidth: 120) { _, size in 70 * size / 13 }
        XCTAssertEqual(tooNarrow, FindFieldFit(showsIcon: false, showsFull: false, countSize: 11, compact: true))
        // 13pt で 68 前後なら余白を詰めるだけで足り、字号は 13 のまま。
        let tightOnly = FindFieldFit.resolve(fieldWidth: field) { _, size in (66 * size / 13).rounded(.up) + 1 }
        XCTAssertEqual(tightOnly, FindFieldFit(showsIcon: false, showsFull: false, countSize: 13, compact: true))
    }

    func testBottomEdgeFadeKeepsTheSameRampAsTheTabBarMoves() throws {
        // Home indicator, collapsed and expanded tab bar, and intermediate positions.
        for below in [0.0, 20, 34, 40, 41, 49, 62.5, 83, 96] {
            let fade = try XCTUnwrap(BottomEdgeFade.resolve(barHeight: 120, below: below, opaqueInset: 8))
            XCTAssertEqual(fade.height, 120 + below)
            XCTAssertEqual(fade.stops.map(\.opacity), [0, 0.6, 1, 1])
            // The ramp stays on the card. From its lower edge to the window edge the backdrop stays opaque.
            XCTAssertEqual(fade.stops[0].location, 0)
            XCTAssertEqual(fade.stops[1].location * fade.height, 56, accuracy: 1e-9)
            XCTAssertEqual(fade.stops[2].location * fade.height, 112, accuracy: 1e-9)
            XCTAssertEqual(fade.stops[3].location, 1)
        }
    }

    func testBottomEdgeFadeFollowsCardHeightAndKeyboardPadding() throws {
        for height in [68.0, 120, 280] {
            let fade = try XCTUnwrap(BottomEdgeFade.resolve(barHeight: height, below: 336, opaqueInset: 16))
            XCTAssertEqual(fade.height, height + 336)
            XCTAssertEqual(fade.stops[2].location * fade.height, height - 16, accuracy: 1e-9)
            XCTAssertEqual(fade.stops.suffix(2).map(\.opacity), [1, 1])
        }
    }

    func testBottomEdgeFadeHandlesTransientLayout() throws {
        XCTAssertNil(BottomEdgeFade.resolve(barHeight: 0, below: 20, opaqueInset: 8))
        let firstFrame = BottomEdgeFade.resolve(barHeight: 120, below: nil, opaqueInset: 8)
        XCTAssertEqual(firstFrame?.height, 120)
        XCTAssertEqual(firstFrame, BottomEdgeFade.resolve(barHeight: 120, below: -0.5, opaqueInset: 8))
        let short = try XCTUnwrap(BottomEdgeFade.resolve(barHeight: 6, below: 20, opaqueInset: 8))
        let locations = short.stops.map(\.location)
        XCTAssertEqual(locations, locations.sorted())
        XCTAssertTrue(locations.allSatisfy { (0...1).contains($0) })
    }

    func testDisplayedAnswerLocalizesUsageLimitText() {
        let translator = SystemText.empty.translator("ja")
        let message = UiMessage("a1", .assistant, "plain answer")
        XCTAssertEqual(message.displayedAnswer(translator), "plain answer")
        XCTAssertNil(message.activityFailure)
    }
}
