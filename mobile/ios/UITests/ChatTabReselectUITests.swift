import XCTest

/// 标签栏「Chat」再点一下开新聊天的 XCUITest。
/// 离线 fixture 模式（`-NFFixtures YES -NFFixtureScene chat`：京都聊天开着），不触碰生产域名。
final class ChatTabReselectUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 聊天开着时再点一下「Chat」：换成空白的新聊天。
    func testTappingChatTabAgainStartsNewChat() throws {
        let app = launchChat()

        chatTab(in: app).tap()

        XCTAssertTrue(
            emptyTitle(in: app).waitForExistence(timeout: 5),
            "Tapping the selected Chat tab again should start a new chat"
        )
        // 顶栏的“新建聊天”带着淡出动画拿掉。
        XCTAssertTrue(
            waitUntil(timeout: 3) { !self.newChatButton(in: app).exists },
            "The empty new chat has no New chat button in the top bar"
        )
        attachScreenshot(named: "chat-tab-reselect-new-chat")

        // 已经是空白的新聊天：再点不变。
        chatTab(in: app).tap()
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        XCTAssertTrue(emptyTitle(in: app).exists, "Tapping Chat again on an empty new chat should keep it")
    }

    /// 从工作区切回「Chat」只是切回来，聊天还在；之后再点一下才开新聊天。
    func testSwitchingBackFromWorkspaceKeepsChatUntilTappedAgain() throws {
        let app = launchChat()

        app.tabBars.buttons["Workspace"].tap()
        XCTAssertTrue(app.staticTexts["workspace.title"].waitForExistence(timeout: 10), "Expected Workspace home")

        chatTab(in: app).tap()
        XCTAssertTrue(newChatButton(in: app).waitForExistence(timeout: 10), "Switching back to Chat should show the open chat")
        // 等过切换动画和“刚切过来不算再点一下”的时间。
        RunLoop.current.run(until: Date().addingTimeInterval(1.2))
        XCTAssertTrue(newChatButton(in: app).exists, "Switching back to Chat must keep the open chat")
        XCTAssertFalse(emptyTitle(in: app).exists, "Switching back to Chat must not start a new chat")

        chatTab(in: app).tap()
        XCTAssertTrue(
            emptyTitle(in: app).waitForExistence(timeout: 5),
            "Tapping Chat again after switching back should start a new chat"
        )
    }

    /// 往上翻旧消息后标签栏收起（iOS 26）：点收起的标签栏只是展开它，不开新聊天。
    func testTappingMinimizedTabBarKeepsChat() throws {
        let app = launchChat()
        let workspaceTab = app.tabBars.buttons["Workspace"]
        XCTAssertTrue(workspaceTab.isHittable, "Tab bar should start expanded")

        // 手指往下拖 = 往上翻旧消息。
        for _ in 0..<3 {
            let start = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.35, in: app)
            let end = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.7, in: app)
            start.press(forDuration: 0.02, thenDragTo: end, withVelocity: XCUIGestureVelocity(rawValue: 650), thenHoldForDuration: 0.05)
            RunLoop.current.run(until: Date().addingTimeInterval(0.4))
            if !(workspaceTab.exists && workspaceTab.isHittable) { break }
        }
        attachScreenshot(named: "chat-tab-minimized")
        try XCTSkipIf(workspaceTab.exists && workspaceTab.isHittable, "The tab bar did not minimize on this simulator")

        // 收起的标签栏只剩当前标签（和独立的搜索键）：点「Chat」；读不到这个名字时点栏里不是搜索的那个键。
        let chat = chatTab(in: app)
        if chat.exists && chat.isHittable {
            chat.tap()
        } else {
            let others = app.tabBars.buttons.allElementsBoundByIndex.filter { $0.isHittable && $0.label != "Search" }
            let collapsed = try XCTUnwrap(others.first, "The minimized tab bar exposes no button to tap: \(app.tabBars.debugDescription)")
            collapsed.tap()
        }
        XCTAssertTrue(
            waitUntil(timeout: 3) { workspaceTab.exists && workspaceTab.isHittable },
            "Tapping the minimized tab bar should expand it"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(1.2))

        attachScreenshot(named: "chat-tab-minimized-tapped")
        XCTAssertTrue(newChatButton(in: app).exists, "Tapping the minimized tab bar must keep the open chat")
        XCTAssertFalse(emptyTitle(in: app).exists, "Tapping the minimized tab bar must not start a new chat")

        // 底栏重新展开后直接点输入框，确认渐隐层不挡触摸，键盘也不遮住输入框。
        let composer = app.textViews["Ask anything..."]
        XCTAssertTrue(composer.isHittable)
        composer.tap()
        let keyboard = app.keyboards.firstMatch
        if keyboard.waitForExistence(timeout: 5) {
            XCTAssertTrue(waitUntil(timeout: 3) { composer.frame.maxY <= keyboard.frame.minY })
            RunLoop.current.run(until: Date().addingTimeInterval(0.4))
            attachScreenshot(named: "chat-tab-composer-keyboard")
        }
    }

    // MARK: - Helpers

    private func launchChat() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", "chat",
            "-NFFixtureAccount", "signed-in",
            "-NFFixtureAppLanguage", "en",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        app.launch()
        XCTAssertTrue(newChatButton(in: app).waitForExistence(timeout: 30), "The fixture chat did not open in time")
        XCTAssertTrue(chatTab(in: app).waitForExistence(timeout: 10), "Expected the Chat tab")
        // 等消息列表建好、停在底部。
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        return app
    }

    private func chatTab(in app: XCUIApplication) -> XCUIElement {
        app.tabBars.buttons["Chat"]
    }

    /// 顶栏的“新建聊天”：只有聊天开着时才有。
    private func newChatButton(in app: XCUIApplication) -> XCUIElement {
        app.buttons["chat.newChatButton"]
    }

    /// 空白新聊天页面中间的标题。
    private func emptyTitle(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["chat.emptyTitle"]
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

    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
