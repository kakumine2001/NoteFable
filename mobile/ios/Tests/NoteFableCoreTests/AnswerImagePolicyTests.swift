import XCTest
@testable import NoteFableCore

/// 和网页 `src/lib/answer-image-guard.test.ts` 的 `isAllowedAnswerImageUrl` 用例一一对应。
final class AnswerImagePolicyTests: XCTestCase {
    func testPatternsCompile() {
        XCTAssertTrue(AnswerImagePolicy.isValid)
    }

    func testAllowsOnlyTheAppsReadOnlyImageRoutes() {
        XCTAssertTrue(AnswerImagePolicy.isAllowed("/api/attachments/a/image"))
        XCTAssertTrue(AnswerImagePolicy.isAllowed("/api/proposals/p1/image?change=12&side=before"))
        XCTAssertTrue(AnswerImagePolicy.isAllowed("/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.webp"))
        XCTAssertTrue(AnswerImagePolicy.isAllowed("/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png&name=my%20chart%281%29.png"))
    }

    func testRejectsOtherSitesOtherRoutesAndDataOrBlobImages() {
        let rejected = [
            "DATA:image/png;base64,AA",
            "data:image/png;base64,AA",
            "blob:https://x/1",
            "//evil.example/a.png",
            "https://evil.example/a.png",
            "/apix/a.png",
            "/api/auth/apple/start",
            "/api/search?q=secret",
            "/api/attachments/a/image?x=1",
            "/api/attachments/../auth/image",
            "/api/attachments/a\\b/image",
            "/API/attachments/a/image",
            "/api/proposals/p1/image?side=after&change=0",
            "/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png&name=a..png",
            "/api/pages/files?key=other%2Fx.png",
            // ICU 的 $ 会认末尾换行前的位置；网页的式子不认。
            "/api/attachments/a/image\n",
            // 别的文字的数字（网页的 \d 只认 0-9）。
            "/api/proposals/p1/image?change=١&side=after",
        ]
        for url in rejected {
            XCTAssertFalse(AnswerImagePolicy.isAllowed(url), url)
        }
    }
}
