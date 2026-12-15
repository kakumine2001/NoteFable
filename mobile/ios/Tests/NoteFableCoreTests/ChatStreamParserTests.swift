import Foundation
import XCTest
@testable import NoteFableCore

final class ChatStreamParserTests: XCTestCase {
    func testPlainJSONStringIsATextDelta() {
        XCTAssertEqual(ChatStreamParser.parseLine("data: \"Hello\\n世界\""), .delta(text: "Hello\n世界"))
    }

    func testImageGeneratingIsTransientAndRequiresTrue() {
        XCTAssertEqual(ChatStreamParser.parseLine(#"data: {"generatingImage":true}"#), .imageGenerating)
        XCTAssertNil(ChatStreamParser.parseLine(#"data: {"generatingImage":false}"#))
        XCTAssertNil(ChatStreamParser.parseLine(#"data: {"generatingImage":"true"}"#))
    }

    func testActivityObjectIsSurfacedAsAnActivityEvent() {
        let event = ChatStreamParser.parseLine(#"data: {"activity":{"type":"thought","id":"t1","delta":"hmm"}}"#)
        guard case .activity(let payload)? = event else { return XCTFail("expected an activity event") }
        XCTAssertEqual(payload["type"]?.stringValue, "thought")
    }

    func testDoneObjectIsSurfacedWithItsIdsAndIncompleteOnesAreIgnored() {
        let line = #"data: {"done":{"sessionId":"s1","userMessageId":"u1","assistantMessageId":"a1","parentId":"root","active":true,"versions":false,"attachments":false,"proposals":0,"thinkingMs":1200,"model":"gpt-6-luna","reasoningEffort":"MEDIUM","updatedAt":"2026-12-09T00:00:00.000Z","title":"Hi","icon":"👋"}}"#
        guard case .done(let done)? = ChatStreamParser.parseLine(line) else { return XCTFail("expected a done event") }
        XCTAssertEqual(done, ChatStreamDone(
            sessionId: "s1", userMessageId: "u1", assistantMessageId: "a1", parentId: "root", active: true, versions: false, attachments: false,
            proposals: 0, thinkingMs: 1200, model: "gpt-6-luna", reasoningEffort: "MEDIUM", updatedAt: "2026-12-09T00:00:00.000Z",
            title: "Hi", icon: "👋"
        ))
        XCTAssertTrue(done.reconcilesLocally)

        // 缺少的标志按"需要重读"处理。
        guard case .done(let partial)? = ChatStreamParser.parseLine(#"data: {"done":{"sessionId":"s1","userMessageId":"u1","assistantMessageId":"a1"}}"#) else {
            return XCTFail("expected a done event")
        }
        XCTAssertFalse(partial.reconcilesLocally)

        for line in [#"data: {"done":{"sessionId":"s1","userMessageId":"u1"}}"#, #"data: {"done":true}"#, #"data: {"done":{"sessionId":"","userMessageId":"u1","assistantMessageId":"a1"}}"#] {
            XCTAssertNil(ChatStreamParser.parseLine(line), "'\(line)' should be ignored")
        }
    }

    func testDoneAcceptsOnlyTheMatchingPrivateImagePath() {
        func parse(_ url: String, active: Bool = true) -> ChatStreamDone? {
            let line = #"data: {"done":{"sessionId":"s","userMessageId":"u","assistantMessageId":"a","active":\#(active),"attachments":true,"generatedImage":{"id":"img-1","mimeType":"image/png","dataUrl":"\#(url)","modelLabel":"Nano Banana 3"}}}"#
            guard case .done(let done)? = ChatStreamParser.parseLine(line) else { return nil }
            return done
        }
        let url = "/api/attachments/img-1/image"
        XCTAssertEqual(parse(url)?.generatedImage, GeneratedImageDto(id: "img-1", dataUrl: url, modelLabel: "Nano Banana 3"))
        XCTAssertEqual(parse(url)?.reconcilesLocally, false)
        XCTAssertNil(parse(url, active: false)?.generatedImage)
        XCTAssertNil(parse("/api/attachments/other/image")?.generatedImage)
        XCTAssertNil(parse("https://example.org" + url)?.generatedImage)
    }

    func testDoneMarkerBlankLinesCommentsAndNonDataLinesAreIgnored() {
        for line in ["data: [DONE]", "", "   ", ": keep-alive", "event: message", "data:"] {
            XCTAssertNil(ChatStreamParser.parseLine(line), "'\(line)' should be ignored")
        }
    }

    func testUnreadablePayloadsAreIgnoredInsteadOfEndingTheStream() {
        for line in ["data: {not json", "data: 42", "data: {\"other\":1}", "data: [1,2]", "data: {\"activity\":\"x\"}"] {
            XCTAssertNil(ChatStreamParser.parseLine(line), "'\(line)' should be ignored")
        }
    }

    func testDataPrefixWithoutASpaceAndTrailingCarriageReturnBothWork() {
        XCTAssertEqual(ChatStreamParser.parseLine("data:\"a\"\r"), .delta(text: "a"))
    }

    func testTheLineBufferSplitsOnNewlinesAcrossChunksAndKeepsTheLastLine() {
        var buffer = ChatStreamLineBuffer()
        let bytes = Data("a\r\nb世\n\nlast".utf8)
        var lines: [String] = []
        // 一个字节一个字节地喂：多字节字符和 \r\n 都会被切开。
        for byte in bytes { lines += buffer.append(Data([byte])) }
        XCTAssertEqual(lines, ["a", "b世", ""])
        XCTAssertEqual(buffer.finish(), "last")
        XCTAssertNil(buffer.finish())
    }
}
