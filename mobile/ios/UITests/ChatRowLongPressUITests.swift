import XCTest

/// 侧栏聊天行的长按（系统菜单 + 预览）和长按后拖动排序的 XCUITest。
/// 离线 fixture 模式（`-NFFixtures YES -NFFixtureScene drawer`），不触碰生产域名。
/// fixture 的 Chats 组里从上到下是「Weeknight miso ramen」「Summarize meeting notes」。
final class ChatRowLongPressUITests: XCTestCase {
    private let ramen = "fx-session-ramen"
    private let meeting = "fx-session-meeting"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 按住不动：出系统菜单（和“更多”同一组项目）和聊天预览；选「Rename」打开改名对话框。
    func testLongPressShowsMenuAndRenameOpensDialog() throws {
        let app = launchDrawer()
        let row = chatRow(ramen, in: app)

        row.press(forDuration: 1.2)

        let rename = app.buttons["Rename"]
        XCTAssertTrue(rename.waitForExistence(timeout: 5), "Long press on a chat row should show the system menu with Rename")
        XCTAssertTrue(app.buttons["Pin"].exists, "The menu should offer Pin")
        XCTAssertTrue(app.buttons["Delete"].exists, "The menu should offer Delete")
        attachScreenshot(named: "chat-row-context-menu")

        rename.tap()
        XCTAssertTrue(
            app.staticTexts["Rename chat"].waitForExistence(timeout: 5),
            "Choosing Rename from the long-press menu should open the rename dialog"
        )
    }

    /// 按住（菜单已经出来）后拖：菜单收起，行被拖到另一行前面，松手后顺序换了。
    func testLongPressThenDragReordersRows() throws {
        let app = launchDrawer()
        let ramenRow = chatRow(ramen, in: app)
        let meetingRow = chatRow(meeting, in: app)
        XCTAssertLessThan(ramenRow.frame.minY, meetingRow.frame.minY, "Fixture order: ramen above meeting")

        let start = meetingRow.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let end = ramenRow.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15))
        start.press(forDuration: 1.0, thenDragTo: end, withVelocity: XCUIGestureVelocity(rawValue: 90), thenHoldForDuration: 0.4)

        XCTAssertTrue(
            waitUntil(timeout: 5) { meetingRow.exists && ramenRow.exists && meetingRow.frame.minY < ramenRow.frame.minY },
            "Dragging the meeting chat above the ramen chat should reorder them (ramen=\(ramenRow.frame), meeting=\(meetingRow.frame))"
        )
        XCTAssertFalse(app.buttons["Rename"].exists, "The long-press menu must be gone after a drag")
        attachScreenshot(named: "chat-row-reordered")
    }

    // TEMP（诊断用，合并前删）：换几种按法，看系统拖放什么时候起得来。
    func testDiagFarFastDrag() throws {
        try dragDiag(press: 1.0, velocity: 400, hold: 1.0, plainMenu: false)
    }

    func testDiagShortPressDrag() throws {
        try dragDiag(press: 0.6, velocity: 200, hold: 1.0, plainMenu: false)
    }

    func testDiagPlainMenuDrag() throws {
        try dragDiag(press: 1.0, velocity: 200, hold: 1.0, plainMenu: true)
    }

    func testDiagPlainMenuShortPressDrag() throws {
        try dragDiag(press: 0.6, velocity: 200, hold: 1.0, plainMenu: true)
    }

    private func dragDiag(press: TimeInterval, velocity: CGFloat, hold: TimeInterval, plainMenu: Bool) throws {
        let app = launchDrawer(extra: plainMenu ? ["-NFChatRowPlainMenu", "YES"] : [])
        let ramenRow = chatRow(ramen, in: app)
        let meetingRow = chatRow(meeting, in: app)
        let start = meetingRow.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let end = ramenRow.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15))
        start.press(forDuration: press, thenDragTo: end, withVelocity: XCUIGestureVelocity(rawValue: velocity), thenHoldForDuration: hold)
        attachScreenshot(named: "diag-after-drag")
        XCTAssertTrue(
            waitUntil(timeout: 5) { meetingRow.exists && ramenRow.exists && meetingRow.frame.minY < ramenRow.frame.minY },
            "diag press=\(press) velocity=\(velocity) plain=\(plainMenu): not reordered, menuShown=\(app.buttons["Rename"].exists)"
        )
    }

    /// 点按照常打开聊天（抽屉关上）。
    func testTapStillOpensChat() throws {
        let app = launchDrawer()
        let close = app.buttons["sidebar.closeButton"]
        XCTAssertTrue(close.exists && close.isHittable, "Drawer should start open")

        chatRow(ramen, in: app).tap()

        XCTAssertTrue(
            waitUntil(timeout: 5) { !(close.exists && close.isHittable) },
            "Tapping a chat row should open the chat and close the drawer"
        )
        XCTAssertFalse(app.buttons["Rename"].exists, "A tap must not show the long-press menu")
    }

    // MARK: - Helpers

    private func launchDrawer(extra: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", "drawer",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ] + extra
        app.launch()
        XCTAssertTrue(chatRow(ramen, in: app).waitForExistence(timeout: 30), "Chat drawer rows did not appear in time")
        XCTAssertTrue(waitUntil(timeout: 10) { self.chatRow(self.ramen, in: app).isHittable }, "Chat drawer did not finish opening")
        // 等抽屉滑入动画和手势探针挂载完成。
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        return app
    }

    private func chatRow(_ id: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons["sidebar.chatRow.\(id)"]
    }

    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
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
