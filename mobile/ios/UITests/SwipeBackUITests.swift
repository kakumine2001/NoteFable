import XCTest

/// 全局右滑返回手势的 XCUITest 套件（离线 fixture 模式，不触碰生产域名）：
/// 覆盖设置页二级返回与关闭、笔记编辑页下半屏 56pt 行首右滑返回（不误拉侧栏）、以及白板画布防误退保护。
final class SwipeBackUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 设置页：点进「General」后从下半屏偏里处右滑 → 回到设置首页；在设置首页再从下半屏右滑 → 关闭设置。
    func testSettingsSubpageAndHomeSwipeBack() throws {
        let app = launchScene("settings")
        let title = app.staticTexts["settings.header.title"]
        let generalRow = app.buttons["settings.row.general"]

        XCTAssertTrue(title.waitForExistence(timeout: 6), "Expected Settings header title")
        XCTAssertEqual(title.label, "Settings")
        XCTAssertTrue(generalRow.waitForExistence(timeout: 4), "Expected General settings row")

        generalRow.tap()
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { title.exists && title.label == "General" },
            "Tapping General should navigate to the General sub-page (title=\(title.label))"
        )

        // 从下半屏左侧 24% 处右滑（远非物理边框），验证二级页整屏右滑回首页。
        swipeHorizontal(in: app, fromX: app.frame.minX + app.frame.width * 0.24, toX: app.frame.minX + app.frame.width * 0.88, y: app.frame.minY + app.frame.height * 0.72)

        XCTAssertTrue(
            waitUntil(timeout: 3.5) { title.exists && title.label == "Settings" && generalRow.exists },
            "Swiping right on General sub-page should return to Settings home (title=\(title.exists ? title.label : "missing"))"
        )

        // 在设置首页继续从下半屏右滑关闭整个设置面板。
        swipeHorizontal(in: app, fromX: app.frame.minX + app.frame.width * 0.22, toX: app.frame.minX + app.frame.width * 0.88, y: app.frame.minY + app.frame.height * 0.72)

        XCTAssertTrue(
            waitUntil(timeout: 3.5) { !title.exists },
            "Swiping right on Settings home should dismiss Settings"
        )
    }

    /// 笔记编辑页：从行首 32pt 处（超出系统 ~13pt 物理边，贴合戴壳与单手下半屏拇指落点）右滑 → 返回工作区列表且不拉出侧栏。
    func testNoteEditorLeadingZoneSwipeBackReturnsToWorkspaceWithoutOpeningDrawer() throws {
        let app = launchScene("editor")
        let pageOptions = app.buttons["Page options"]
        let allFilter = app.buttons["workspace.filter.all"]
        let closeSidebar = app.buttons["sidebar.closeButton"]

        XCTAssertTrue(pageOptions.waitForExistence(timeout: 8), "Expected Note editor to open")

        let y = app.frame.minY + app.frame.height * 0.70
        swipeHorizontal(in: app, fromX: app.frame.minX + 32, toX: app.frame.minX + app.frame.width * 0.86, y: y)

        XCTAssertTrue(
            waitUntil(timeout: 4.0) { allFilter.exists && allFilter.isHittable && !pageOptions.exists },
            "Swiping right from 32pt inside leading edge of Note editor should return to Workspace home"
        )
        XCTAssertFalse(
            closeSidebar.exists && closeSidebar.isHittable,
            "Swiping back from Note editor must not open the sidebar drawer"
        )
    }

    /// 白板编辑页：从左侧边缘往右滑留在画布上，不误退回列表。
    func testWhiteboardEdgeSwipeStaysOnWhiteboard() throws {
        let app = launchScene("editor-whiteboard")
        let pageOptions = app.buttons["Page options"]
        let allFilter = app.buttons["workspace.filter.all"]

        XCTAssertTrue(pageOptions.waitForExistence(timeout: 8), "Expected Whiteboard editor to open")

        let y = app.frame.minY + app.frame.height * 0.68
        swipeHorizontal(in: app, fromX: app.frame.minX + 20, toX: app.frame.minX + app.frame.width * 0.84, y: y)

        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        XCTAssertTrue(pageOptions.exists, "Whiteboard should remain open after an edge swipe")
        XCTAssertFalse(allFilter.exists && allFilter.isHittable, "Whiteboard edge swipe must not return to Workspace home")
    }

    // MARK: - Helpers

    private func launchScene(_ scene: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", scene,
            "-NFFixtureAccount", "signed-in",
            "-NFFixtureAppLanguage", "en",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        app.launch()
        return app
    }

    private func swipeHorizontal(in app: XCUIApplication, fromX: CGFloat, toX: CGFloat, y: CGFloat) {
        let start = coordinate(x: fromX, y: y, in: app)
        let end = coordinate(x: toX, y: y, in: app)
        start.press(
            forDuration: 0.02,
            thenDragTo: end,
            withVelocity: XCUIGestureVelocity(rawValue: 650),
            thenHoldForDuration: 0.05
        )
    }

    private func coordinate(x: CGFloat, y: CGFloat, in app: XCUIApplication) -> XCUICoordinate {
        let appFrame = app.frame
        return app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: x - appFrame.minX, dy: y - appFrame.minY))
    }

    private func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        return condition()
    }
}
