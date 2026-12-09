import Foundation
import XCTest
@testable import NoteFableCore

final class SearchApiTests: XCTestCase {
    func testSendsTheQueryScopeAndProjectFilterAndParsesBothResultKinds() async throws {
        let server = FakeTransport()
        server.enqueue(#"""
        {"query":"a b","notes":[{"kind":"note","id":"n1","title":"N","icon":null,"snippet":"s","blockId":"b1","updatedAt":"2026-01-02T03:04:05.000Z"}],
        "chats":[{"kind":"chat","id":"c1","title":"C","icon":"x","snippet":"x","messageId":"m1","role":"USER","attachmentName":"f.pdf","projectId":"p1","titleMatch":false,"updatedAt":""}]}
        """#)
        server.enqueue(#"{"query":"x","notes":[],"chats":[]}"#)
        let api = SearchApi(http: makeApi(server).http)
        let result = try await api.search(query: "a b&c", scope: .chats, projectId: "p1", kind: nil)
        XCTAssertEqual(server.next().path, "/api/search?q=a%20b%26c&scope=chats&projectId=p1")
        XCTAssertEqual(result.notes.map(\.blockId), ["b1"])
        XCTAssertEqual(result.chats.map(\.messageId), ["m1"])
        XCTAssertEqual(result.chats.first?.attachmentName, "f.pdf")
        _ = try await api.search(query: "x", scope: .all, projectId: nil, kind: nil)
        XCTAssertEqual(server.next().path, "/api/search?q=x&scope=all")
    }

    func testSendsTheSearchStageAsModeOnlyForKeywordAndSemantic() async throws {
        let server = FakeTransport()
        server.enqueue(#"{"query":"x","notes":[],"chats":[]}"#)
        server.enqueue(#"{"query":"x","notes":[],"chats":[]}"#)
        let api = SearchApi(http: makeApi(server).http)
        _ = try await api.search(query: "x", scope: .notes, projectId: nil, kind: "slides", mode: .keyword)
        XCTAssertEqual(server.next().path, "/api/search?q=x&scope=notes&kind=slides&mode=keyword")
        _ = try await api.search(query: "x", scope: .all, projectId: "p1", kind: nil, mode: .semantic)
        XCTAssertEqual(server.next().path, "/api/search?q=x&scope=all&projectId=p1&mode=semantic")
    }

    func testSemanticNotesAreAskedForAndMergedLikeTheWeb() {
        XCTAssertTrue(SearchStages.wantsSemanticNotes(.all, "plan", 3))
        XCTAssertTrue(SearchStages.wantsSemanticNotes(.notes, "a b", 14))
        XCTAssertTrue(SearchStages.wantsSemanticNotes(.all, "猫犬", 0))
        XCTAssertFalse(SearchStages.wantsSemanticNotes(.chats, "plan", 0))
        XCTAssertFalse(SearchStages.wantsSemanticNotes(.all, "plan", SearchStages.RESULT_LIMIT))
        XCTAssertFalse(SearchStages.wantsSemanticNotes(.all, " a ", 0))
        let notes = { (ids: [String]) in ids.map { NoteSearchResult(id: $0) } }
        XCTAssertEqual(SearchStages.mergeSemanticNotes(notes(["a", "b"]), notes(["b", "c", "c", "a", "d"])).map(\.id), ["a", "b", "c", "d"])
        let many = notes((0..<14).map { "k\($0)" })
        XCTAssertEqual(SearchStages.mergeSemanticNotes(many, notes(["s1", "s2"])).map(\.id), many.map(\.id) + ["s1"])
    }

    func testAServerErrorThrows() async {
        let server = FakeTransport()
        server.enqueue(#"{"error":"Database is unavailable.","notes":[],"chats":[]}"#, status: 503)
        let error = await errorThrown(try await SearchApi(http: makeApi(server).http).search(query: "x", scope: .all, projectId: nil, kind: nil))
        XCTAssertTrue(error is ApiException)
    }
}
