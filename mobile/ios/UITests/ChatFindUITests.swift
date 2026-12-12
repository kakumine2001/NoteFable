import XCTest

/// 聊天内查找的 XCUITest：有消息的聊天里点标签栏的搜索，在这段聊天里找（聊天留在画面上，底部换成查找栏）；
/// 侧栏顶部的搜索和空白新聊天里的搜索仍是全局检索。
/// 离线 fixture 模式（`-NFFixtures YES -NFFixtureScene chat`：京都聊天开着），不触碰生产域名。
/// 京都聊天里 “Kiyomizu” 出现在第一天回答的列表和表格里（不止一处），“zzqx” 哪里都没有。
final class ChatFindUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 点搜索：查找栏代替输入栏和标签栏，输入后显示 “1/N”，上一处 / 下一处两头接着转，没有命中时显示 No results，关掉后恢复原样。
    func testSearchTabFindsInsideTheOpenChat() throws {
        let app = launchChat()
        let workspaceTab = app.tabBars.buttons["Workspace"]

        searchTab(in: app).tap()

        let field = findField(in: app)
        XCTAssertTrue(field.waitForExistence(timeout: 5), "Search in an open chat should open the in-chat find bar")
        XCTAssertTrue(newChatButton(in: app).exists, "The chat stays on screen while finding")
        XCTAssertFalse(globalSearchField(in: app).exists, "Search in an open chat must not switch to global search")
        XCTAssertTrue(
            waitUntil(timeout: 3) { !(workspaceTab.exists && workspaceTab.isHittable) },
            "The tab bar makes room for the find bar"
        )

        field.tap()
        field.typeText("Kiyomizu")
        let position = app.staticTexts["chat.find.position"]
        XCTAssertTrue(position.waitForExistence(timeout: 5), "The match position should appear after typing")
        let total = try XCTUnwrap(matchTotal(position.label), "Expected “1/N”, got \(position.label)")
        XCTAssertTrue(position.label.hasPrefix("1/"), "Typing should select the first match, got \(position.label)")
        XCTAssertGreaterThan(total, 1, "The fixture chat mentions Kiyomizu more than once")
        attachScreenshot(named: "chat-find-first")

        app.buttons["Next match"].tap()
        XCTAssertTrue(waitUntil(timeout: 3) { position.label == "2/\(total)" }, "Next should go to the second match, got \(position.label)")
        app.buttons["Previous match"].tap()
        app.buttons["Previous match"].tap()
        XCTAssertTrue(
            waitUntil(timeout: 3) { position.label == "\(total)/\(total)" },
            "Previous from the first match should wrap to the last one, got \(position.label)"
        )
        attachScreenshot(named: "chat-find-last")

        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 8) + "zzqx")
        XCTAssertTrue(waitUntil(timeout: 3) { position.label == "No results" }, "A query with no match should say No results")
        XCTAssertFalse(app.buttons["Next match"].isEnabled, "Next is disabled without matches")

        app.buttons["chat.find.close"].tap()
        XCTAssertTrue(waitUntil(timeout: 3) { !field.exists }, "Close should remove the find bar")
        XCTAssertTrue(
            waitUntil(timeout: 5) { workspaceTab.exists && workspaceTab.isHittable },
            "Closing find should bring the tab bar back"
        )
        XCTAssertTrue(newChatButton(in: app).exists, "Closing find keeps the open chat")
    }

    /// 侧栏顶部的搜索仍是全局检索；空白的新聊天里点标签栏的搜索也是全局检索。
    func testSearchStaysGlobalFromTheDrawerAndOnANewChat() throws {
        let app = launchChat()

        app.buttons["Open sidebar"].tap()
        let drawerSearch = app.buttons["sidebar.searchButton"]
        XCTAssertTrue(drawerSearch.waitForExistence(timeout: 5), "Expected the drawer search button")
        drawerSearch.tap()
        XCTAssertTrue(globalSearchField(in: app).waitForExistence(timeout: 10), "The drawer search should open global search")
        XCTAssertFalse(findField(in: app).exists, "The drawer search must not open in-chat find")

        // 回到聊天、开一个空白新聊天：标签栏的搜索是全局检索。
        app.tabBars.buttons["Chat"].tap()
        XCTAssertTrue(newChatButton(in: app).waitForExistence(timeout: 10), "Switching back to Chat should show the open chat")
        RunLoop.current.run(until: Date().addingTimeInterval(1.2))
        app.tabBars.buttons["Chat"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["chat.emptyTitle"].waitForExistence(timeout: 5), "Expected a new empty chat")
        searchTab(in: app).tap()
        XCTAssertTrue(globalSearchField(in: app).waitForExistence(timeout: 10), "Search on an empty chat should open global search")
        XCTAssertFalse(findField(in: app).exists, "An empty chat has nothing to find in")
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
        XCTAssertTrue(searchTab(in: app).waitForExistence(timeout: 10), "Expected the Search tab")
        // 等消息列表建好、停在底部。
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        return app
    }

    private func searchTab(in app: XCUIApplication) -> XCUIElement {
        app.tabBars.buttons["Search"]
    }

    private func findField(in app: XCUIApplication) -> XCUIElement {
        app.textFields["chat.find.field"]
    }

    /// 全局检索页的检索框。
    private func globalSearchField(in app: XCUIApplication) -> XCUIElement {
        app.textFields["search.field"]
    }

    /// 顶栏的“新建聊天”：只有聊天开着时才有。
    private func newChatButton(in app: XCUIApplication) -> XCUIElement {
        app.buttons["chat.newChatButton"]
    }

    private func matchTotal(_ label: String) -> Int? {
        let parts = label.split(separator: "/")
        guard parts.count == 2 else { return nil }
        return Int(parts[1])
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
