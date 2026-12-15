import XCTest
@testable import NoteFableCore

final class PageTitleTests: XCTestCase {
    func testBlankAndSentinelArePlaceholderOnly() {
        for title: String? in [nil, "", "   ", "Untitled", " Untitled ", "\nUntitled\t"] {
            XCTAssertTrue(isUntitledPageTitle(title))
            XCTAssertEqual(editablePageTitle(title), "")
            XCTAssertEqual(displayPageTitle(title, untitled: "新页面"), "新页面")
        }
    }

    func testNamedTitlesKeepTheirCaseAndOnlyTrimEdges() {
        for name in ["My note", "untitled", "Untitled 2", "新页面"] {
            let title = "  \(name)\n"
            XCTAssertFalse(isUntitledPageTitle(title))
            XCTAssertEqual(editablePageTitle(title), name)
            XCTAssertEqual(displayPageTitle(title, kind: .slides), name)
            XCTAssertEqual(displayPageTitle(title, untitled: "新規ページ"), name)
        }
    }

    func testPlaceholderByKind() {
        XCTAssertEqual(untitledPageTitleKey(), "sb_untitled")
        XCTAssertEqual(untitledPageTitleKey(for: .note), "sb_untitled")
        XCTAssertEqual(untitledPageTitleKey(for: .whiteboard), "ws_new_whiteboard")
        XCTAssertEqual(untitledPageTitleKey(for: .slides), "ws_new_slides")
        for kind in PageKind.allCases {
            XCTAssertEqual(displayPageTitle("Untitled", kind: kind), L(untitledPageTitleKey(for: kind)))
        }
    }

    func testPickerMatchesVisibleLabelOnly() {
        let pages = [ChatProjectNote(id: "a", title: "Untitled"),
                     ChatProjectNote(id: "b", title: " Untitled ", kind: .slides),
                     ChatProjectNote(id: "c", title: "My note")]
        XCTAssertEqual(filterProjectNotes(pages, " 新規 ", "新規ページ"), [pages[0]])
        XCTAssertEqual(filterProjectNotes(pages, L("ws_new_slides"), "新規ページ"), [pages[1]])
        XCTAssertTrue(filterProjectNotes(pages, "untitled", "新規ページ").isEmpty)
    }
}
