import XCTest

/// 侧栏行首图标（emoji）的防误触 XCUITest：手机上轻点行首图标和点标题一样打开这一行，不弹表情选择器；
/// 换图标仍可以从长按的系统菜单里做。聊天侧栏和工作区侧栏的页面行都覆盖。
/// 离线 fixture 模式（`-NFFixtures YES -NFFixtureScene drawer / workspace-drawer`），不触碰生产域名。
final class SidebarRowIconUITests: XCTestCase {
    private let ramen = "fx-session-ramen"
    private let tripPage = "fx-page-trip"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 聊天行：点行首图标打开聊天（抽屉关上），没有表情选择器。
    func testTappingChatRowIconOpensTheChat() throws {
        let app = launch(scene: "drawer", row: chatRow(ramen))
        let close = app.buttons["sidebar.closeButton"]
        XCTAssertTrue(close.exists && close.isHittable, "Drawer should start open")

        tapLeadingIcon(of: chatRow(ramen)(app), iconCenter: 21)

        XCTAssertTrue(
            waitUntil(timeout: 5) { !(close.exists && close.isHittable) },
            "Tapping the emoji of a chat row should open the chat and close the drawer"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        XCTAssertFalse(emojiPicker(in: app).exists, "Tapping the row emoji must not open the emoji picker")
        attachScreenshot(named: "chat-row-icon-tap-opens-chat")
    }

    /// 聊天行：长按菜单的「Change chat icon」打开表情选择器。
    func testChatRowMenuChangesTheIcon() throws {
        let app = launch(scene: "drawer", row: chatRow(ramen))

        chatRow(ramen)(app).press(forDuration: 1.2)
        let change = app.buttons["Change chat icon"]
        XCTAssertTrue(change.waitForExistence(timeout: 5), "The long-press menu should offer Change chat icon")
        change.tap()

        XCTAssertTrue(waitUntil(timeout: 5) { self.emojiPicker(in: app).exists }, "Change chat icon should open the emoji picker")
        attachScreenshot(named: "chat-row-menu-change-icon")
    }

    /// 工作区页面行：点行首图标打开这一页（抽屉关上），没有表情选择器。
    func testTappingPageRowIconOpensThePage() throws {
        let app = launch(scene: "workspace-drawer", row: pageRow(tripPage))
        let close = app.buttons["sidebar.closeButton"]
        XCTAssertTrue(close.exists && close.isHittable, "Drawer should start open")

        tapLeadingIcon(of: pageRow(tripPage)(app), iconCenter: 14)

        XCTAssertTrue(
            waitUntil(timeout: 5) { !(close.exists && close.isHittable) },
            "Tapping the emoji of a page row should open the page and close the drawer"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        XCTAssertFalse(emojiPicker(in: app).exists, "Tapping the row emoji must not open the emoji picker")
        attachScreenshot(named: "page-row-icon-tap-opens-page")
    }

    /// 工作区页面行：长按菜单的「Change icon」打开图标选择器。
    func testPageRowMenuChangesTheIcon() throws {
        let app = launch(scene: "workspace-drawer", row: pageRow(tripPage))

        pageRow(tripPage)(app).press(forDuration: 1.2)
        let change = app.buttons["Change icon"]
        XCTAssertTrue(change.waitForExistence(timeout: 5), "The long-press menu should offer Change icon")
        change.tap()

        XCTAssertTrue(waitUntil(timeout: 5) { self.emojiPicker(in: app).exists }, "Change icon should open the icon picker")
        attachScreenshot(named: "page-row-menu-change-icon")
    }

    // MARK: - Helpers

    private func launch(scene: String, row: (XCUIApplication) -> XCUIElement) -> XCUIApplication {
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
        let element = row(app)
        XCTAssertTrue(element.waitForExistence(timeout: 30), "Drawer rows did not appear in time")
        XCTAssertTrue(waitUntil(timeout: 10) { element.isHittable }, "Drawer did not finish opening")
        // 等抽屉滑入动画和手势探针挂载完成。
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        return app
    }

    private func chatRow(_ id: String) -> (XCUIApplication) -> XCUIElement {
        { app in app.buttons["sidebar.chatRow.\(id)"] }
    }

    private func pageRow(_ id: String) -> (XCUIApplication) -> XCUIElement {
        { app in app.buttons["workspace.pageRow.\(id)"] }
    }

    /// 点行首图标的中心（距行按钮行首 `iconCenter` pt，垂直居中）。
    private func tapLeadingIcon(of row: XCUIElement, iconCenter: CGFloat) {
        row.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
            .withOffset(CGVector(dx: iconCenter, dy: 0))
            .tap()
    }

    /// 表情选择器（iPhone 上是底部面板，读屏名 “Choose an emoji”；里面有表情检索框）。
    private func emojiPicker(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(
            NSPredicate(format: "label == %@ OR label == %@", "Choose an emoji", "Search for an emoji")
        ).firstMatch
    }

    private func waitUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        return condition()
    }

    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
