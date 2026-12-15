import XCTest
@testable import NoteFableCore

final class GeneratedImageReadTests: XCTestCase {
    func testRetriesUseFreshGrantsThenUniqueSameOriginReads() {
        let base = "https://app.example"
        let path = "/api/attachments/pic-1/image"
        for url in [path, base + path] {
            let image = GeneratedImageDto(id: "pic-1", dataUrl: url, modelLabel: "Generator")
            XCTAssertEqual(image.readSource(attempt: 0, baseURL: base), image)
            XCTAssertEqual(image.readSource(attempt: 1, baseURL: base).dataUrl, url + "?retry=1")
            XCTAssertEqual(image.readSource(attempt: 2, baseURL: base).dataUrl, url + "?retry=2&direct=1")
            let manual = image.readSource(attempt: 3, baseURL: base)
            XCTAssertEqual(manual.dataUrl, url + "?retry=3&direct=1")
            XCTAssertEqual(manual.modelLabel, image.modelLabel)
        }
        for url in ["data:image/png;base64,abc", "https://external.invalid" + path, "/api/pages/files?key=x"] {
            let image = GeneratedImageDto(id: "pic-1", dataUrl: url)
            XCTAssertEqual(image.readSource(attempt: 2, baseURL: base), image)
        }
    }
}
