import XCTest
@testable import NoteFableCore

final class NotePageFindTests: XCTestCase {
    func testParsesFindResults() {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"find","query":"plan","count":12,"index":2}"#), .find(query: "plan", count: 12, index: 2))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"find","query":"x","count":0,"index":-1}"#), .find(query: "x", count: 0, index: -1))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"find","query":"x","count":2,"index":2}"#))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"find","count":2,"index":0}"#))
    }

    func testPositionText() {
        XCTAssertEqual(NotePageFind().position, "")
        XCTAssertEqual(NotePageFind(query: "  ").position, "")
        XCTAssertEqual(NotePageFind(query: "plan", count: 12, index: 2).position, "3/12")
        XCTAssertNil(NotePageFind(query: "plan").position)
    }

    func testClampCountsUtf16UnitsAndKeepsWholeCharacters() {
        XCTAssertEqual(NotePageFind.clamp("plan"), "plan")
        XCTAssertEqual(NotePageFind.clamp(String(repeating: "a", count: 250)).utf16.count, 200)
        // 每个表情 2 个 UTF-16 单位：199 个字母后面放不下一个完整的表情。
        let mixed = String(repeating: "a", count: 199) + "😀😀"
        XCTAssertEqual(NotePageFind.clamp(mixed), String(repeating: "a", count: 199))
    }

    func testFindScripts() {
        XCTAssertTrue(NoteEmbedScripts.find(.search("a\"b")).contains(#"e.find({action:'search',query:"a\"b"})"#))
        XCTAssertTrue(NoteEmbedScripts.find(.next).contains("e.find({action:'next'})"))
        XCTAssertTrue(NoteEmbedScripts.find(.previous).contains("e.find({action:'previous'})"))
        XCTAssertTrue(NoteEmbedScripts.find(.close).contains("e.find({action:'close'})"))
    }
}
