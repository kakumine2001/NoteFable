import XCTest

/// 聊天侧栏与工作区侧栏的项目行拖动排序 XCUITest（#330 Phase 2）。
/// 离线 fixture 模式，不触碰生产域名。
/// fixture 的 Projects 列表从上到下是「NoteFable iOS」(fx-project-app) 与「Study」(fx-project-study)。
final class ProjectReorderUITests: XCTestCase {
    private let appProject = "fx-project-app"
    private let studyProject = "fx-project-study"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 聊天侧栏：按住 Study 项目行拖到 NoteFable iOS 上方，松手后顺序互换且不留长按菜单。
    func testLongPressThenDragReordersProjectsInChatDrawer() throws {
        let app = launch(scene: "drawer", rowPrefix: "sidebar.projectRow")
        let first = app.buttons["sidebar.projectRow.\(appProject)"]
        let second = app.buttons["sidebar.projectRow.\(studyProject)"]
        XCTAssertLessThan(first.frame.minY, second.frame.minY, "Fixture order: NoteFable iOS above Study")

        XCTAssertTrue(
            dragAbove(app, moving: second, above: first, label: "chat-project"),
            "Dragging Study above NoteFable iOS in Chat drawer should reorder projects (first=\(first.frame), second=\(second.frame))"
        )
        XCTAssertFalse(app.buttons["Edit project"].exists, "The long-press menu must be gone after dragging a project")
        attachScreenshot(named: "chat-project-reordered")
    }

    /// 工作区侧栏：按住 Study 项目行拖到 NoteFable iOS 上方，松手后顺序互换且不留长按菜单。
    func testLongPressThenDragReordersProjectsInWorkspaceDrawer() throws {
        let app = launch(scene: "workspace-drawer", rowPrefix: "workspace.projectRow")
        let first = app.buttons["workspace.projectRow.\(appProject)"]
        let second = app.buttons["workspace.projectRow.\(studyProject)"]
        XCTAssertLessThan(first.frame.minY, second.frame.minY, "Fixture order: NoteFable iOS above Study")

        XCTAssertTrue(
            dragAbove(app, moving: second, above: first, label: "workspace-project"),
            "Dragging Study above NoteFable iOS in Workspace drawer should reorder projects (first=\(first.frame), second=\(second.frame))"
        )
        XCTAssertFalse(app.buttons["Edit project"].exists, "The long-press menu must be gone after dragging a project")
        attachScreenshot(named: "workspace-project-reordered")
    }

    // MARK: - Helpers

    /// 按住 `second` 拖到 `first` 上方，直到顺序互换。模拟器上系统拖放的“提起”对按住时长很敏感（按得短会被当成滚动）：
    /// 没换成就按得更久再试，每次都留下截图，方便区分“没提起来”和“放下了但顺序没变”。
    private func dragAbove(_ app: XCUIApplication, moving second: XCUIElement, above first: XCUIElement, label: String) -> Bool {
        let presses: [TimeInterval] = [0.6, 0.9, 1.2]
        for (index, press) in presses.enumerated() {
            let start = second.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            let end = first.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15))
            start.press(forDuration: press, thenDragTo: end, withVelocity: XCUIGestureVelocity(rawValue: 200), thenHoldForDuration: 1.0)
            attachScreenshot(named: "\(label)-attempt\(index + 1)-after-drop")
            if waitUntil(timeout: 6, { second.exists && first.exists && second.frame.minY < first.frame.minY }) {
                return true
            }
            attachScreenshot(named: "\(label)-attempt\(index + 1)-not-reordered")
            // 按住的时间到了却没拖起来时长按菜单会留着：点菜单外面关掉再试。
            if app.buttons["Edit project"].exists {
                app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)).tap()
                RunLoop.current.run(until: Date().addingTimeInterval(1.0))
            }
        }
        return false
    }

    private func launch(scene: String, rowPrefix: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", scene,
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        app.launch()
        let first = app.buttons["\(rowPrefix).\(appProject)"]
        let second = app.buttons["\(rowPrefix).\(studyProject)"]
        XCTAssertTrue(first.waitForExistence(timeout: 30), "First project row did not appear in \(scene)")
        XCTAssertTrue(second.waitForExistence(timeout: 10), "Second project row did not appear in \(scene)")
        XCTAssertTrue(waitUntil(timeout: 10) { first.isHittable && second.isHittable }, "Drawer did not finish opening in \(scene)")
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        return app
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
