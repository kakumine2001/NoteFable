import XCTest
@testable import NoteFableCore

/// 聊天行长按预览取哪些消息（`chatPreviewLines`）。
final class ChatPreviewTests: XCTestCase {
    private func message(_ id: String, _ role: String, _ content: String) -> MessageDto {
        MessageDto(id: id, role: role, content: content)
    }

    func testKeepsTheLastMessagesInOrder() {
        let history = (0..<5).flatMap { [message("q\($0)", "USER", "Question \($0)"), message("a\($0)", "ASSISTANT", "Answer \($0)")] }
        let lines = chatPreviewLines(history, limit: 3)
        XCTAssertEqual(lines.map(\.id), ["a3", "q4", "a4"])
        XCTAssertEqual(lines.map(\.fromUser), [false, true, false])
        XCTAssertEqual(lines.last?.text, "Answer 4")
    }

    func testSkipsSystemAndEmptyMessages() {
        let history = [
            message("s", "SYSTEM", "Hidden"),
            message("q", "user", "  Hello \n"),
            message("images", "USER", ""),
            message("pending", "ASSISTANT", "   "),
        ]
        XCTAssertEqual(chatPreviewLines(history), [ChatPreviewLine(id: "q", fromUser: true, text: "Hello")])
    }

    func testCutsLongMessages() {
        let lines = chatPreviewLines([message("a", "ASSISTANT", String(repeating: "x", count: 50))], maxChars: 10)
        XCTAssertEqual(lines.first?.text, String(repeating: "x", count: 10) + "…")
    }

    func testAnswersDropBlockMarkers() {
        let answer = "## Summary\n> quoted **bold**\n```swift\nlet x = 1 # not a heading\n```\n#hashtag stays"
        XCTAssertEqual(chatPreviewPlain(answer), "Summary\nquoted **bold**\nlet x = 1 # not a heading\n#hashtag stays")
        // 提问照原样。
        let lines = chatPreviewLines([message("q", "USER", "# my question"), message("a", "ASSISTANT", "# Title")])
        XCTAssertEqual(lines.map(\.text), ["# my question", "Title"])
    }

    func testEmptyHistory() {
        XCTAssertEqual(chatPreviewLines([]), [])
    }
}
