import XCTest

/// 工作区首页手势与类型筛选胶囊的 XCUITest 套件（Issue #269）：
/// 离线 fixture 模式（`-NFFixtures YES -NFFixtureScene workspace`），不触碰生产域名。
final class WorkspaceGestureUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    // MARK: - (a) 胶囊按住滑动选型

    /// (a1) 从当前选中项「All」按住拖到第 3 项「Whiteboards」再松手 → 选中「Whiteboards」（不依赖长按）。
    func testACapsuleSlideFromSelectedItem() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let whiteboards = filterButton("whiteboard", in: app)
        let slides = filterButton("slides", in: app)

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        XCTAssertTrue(notes.exists && whiteboards.exists && slides.exists, "Expected all four filter buttons")

        dragFinger(from: center(of: all, in: app), to: center(of: whiteboards, in: app), duration: 0.05, velocity: 320)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { whiteboards.isSelected },
            "Sliding from All to Whiteboards should select Whiteboards (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected), slides=\(slides.isSelected))"
        )
        XCTAssertFalse(all.isSelected, "All should no longer be selected after sliding to Whiteboards")
    }

    /// (a2) 从未选中项按住拖到另一项再松手 → 选中落点项。
    func testACapsuleSlideFromNonSelectedItem() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let whiteboards = filterButton("whiteboard", in: app)
        let slides = filterButton("slides", in: app)

        XCTAssertTrue(all.isSelected, "Expected All to start selected")

        // 从未选中的 Notes 起手拖到 Slides，区分于普通点按 Notes。
        dragFinger(from: center(of: notes, in: app), to: center(of: slides, in: app), duration: 0.05, velocity: 320)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { slides.isSelected },
            "Sliding from non-selected Notes to Slides should select Slides (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected), slides=\(slides.isSelected))"
        )
        XCTAssertFalse(notes.isSelected, "Slide from Notes to Slides must not leave Notes selected")
    }

    /// (a3) 日语界面复现（与真机报告一致：四项不滚动，按住从第 1 项滑到第 3 项）。
    func testACapsuleSlideJapaneseUI() throws {
        let app = launchWorkspace(language: "ja", locale: "ja_JP")
        let all = filterButton("all", in: app)
        let whiteboards = filterButton("whiteboard", in: app)

        XCTAssertTrue(all.isSelected, "Expected All (ja) to start selected")
        XCTAssertTrue(whiteboards.exists, "Expected Whiteboards (ja) to exist")

        dragFinger(from: center(of: all, in: app), to: center(of: whiteboards, in: app), duration: 0.05, velocity: 320)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { whiteboards.isSelected },
            "Sliding from All to Whiteboards in Japanese UI should select Whiteboards"
        )
    }

    // MARK: - (b) 内容区左右滑切页

    /// (b) 在 All 上内容区向左滑 → Notes，再向左滑 → Whiteboards，再向右滑 → 回到 Notes。
    func testBPageSwipeSwitchesFilterKinds() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let whiteboards = filterButton("whiteboard", in: app)

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        let y = contentSwipeY(in: app)

        // 手指向左移动：All → Notes
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { notes.isSelected },
            "Swiping content left from All should select Notes (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected))"
        )

        // 再次手指向左移动：Notes → Whiteboards
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { whiteboards.isSelected },
            "Swiping content left from Notes should select Whiteboards (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected))"
        )

        // 手指向右移动：Whiteboards → Notes
        swipeHorizontal(in: app, fromXRatio: 0.18, toXRatio: 0.82, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { notes.isSelected },
            "Swiping content right from Whiteboards should return to Notes (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected))"
        )
    }

    // MARK: - (c) All 页右滑打开侧栏

    /// (c) 在 All 上内容区向右滑 → 打开侧栏抽屉。
    func testCSwipeRightOnAllOpensSidebar() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let closeSidebar = app.buttons["sidebar.closeButton"]

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        XCTAssertFalse(closeSidebar.exists && closeSidebar.isHittable, "Sidebar should start closed")

        let y = contentSwipeY(in: app)
        swipeHorizontal(in: app, fromXRatio: 0.22, toXRatio: 0.86, y: y)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { closeSidebar.exists && closeSidebar.isHittable },
            "Swiping right on All content should open the sidebar drawer"
        )
    }

    // MARK: - (d) 纵向滚动列表不切类型

    /// (d) 内容区纵向拖动照常滚动列表，且不改变当前类型。
    func testDVerticalDragScrollsListWithoutChangingType() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let title = app.staticTexts["workspace.title"]

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        XCTAssertTrue(title.waitForExistence(timeout: 5), "Expected Workspace title")
        let beforeMinY = title.frame.minY

        let start = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.78, in: app)
        let end = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.25, in: app)
        dragFinger(from: start, to: end, duration: 0.02, velocity: 650)

        let scrolled = waitUntil(timeout: 2.0) {
            !title.exists || title.frame.minY < beforeMinY - 40
        }
        XCTAssertTrue(scrolled, "Expected vertical drag to scroll the Workspace list (beforeMinY=\(beforeMinY), afterMinY=\(title.exists ? title.frame.minY : -999))")
        XCTAssertTrue(all.isSelected, "Vertical drag must not change the selected type")
    }

    // MARK: - (e) 最近编辑轮播横滑不切类型

    /// (e) 从「最近编辑」卡片轮播起手的横滑只滚动轮播，不改变当前类型也不打开侧栏。
    func testEHorizontalDragOnRecentCarouselScrollsCarouselOnly() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let firstCard = app.buttons["workspace.recentCard.fx-page-trip"]
        let closeSidebar = app.buttons["sidebar.closeButton"]

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        XCTAssertTrue(firstCard.waitForExistence(timeout: 5), "Expected first recent card")
        let initialMinX = firstCard.frame.minX
        let carouselY = firstCard.frame.midY

        let dragLeftStart = coordinate(x: app.frame.minX + app.frame.width * 0.85, y: carouselY, in: app)
        let dragLeftEnd = coordinate(x: app.frame.minX + app.frame.width * 0.15, y: carouselY, in: app)
        dragFinger(from: dragLeftStart, to: dragLeftEnd, duration: 0.02, velocity: 500)

        let scrolledLeft = waitUntil(timeout: 2.0) {
            firstCard.frame.minX < initialMinX - 25
        }
        XCTAssertTrue(scrolledLeft, "Expected horizontal drag on recent carousel to scroll it left (initial=\(initialMinX), after=\(firstCard.frame.minX))")
        XCTAssertTrue(all.isSelected, "Dragging left on recent carousel must not switch page type")

        // 滚回右侧：同样不应打开侧栏或切页。
        let scrolledMinX = firstCard.frame.minX
        let dragRightStart = coordinate(x: app.frame.minX + app.frame.width * 0.20, y: carouselY, in: app)
        let dragRightEnd = coordinate(x: app.frame.minX + app.frame.width * 0.85, y: carouselY, in: app)
        dragFinger(from: dragRightStart, to: dragRightEnd, duration: 0.02, velocity: 500)

        let scrolledRight = waitUntil(timeout: 2.0) {
            firstCard.frame.minX > scrolledMinX + 25
        }
        XCTAssertTrue(scrolledRight, "Expected dragging right on scrolled recent carousel to scroll it back")
        XCTAssertTrue(all.isSelected, "Dragging right on recent carousel must not change page type")
        XCTAssertFalse(closeSidebar.exists && closeSidebar.isHittable, "Dragging right on recent carousel must not open sidebar")
    }

    // MARK: - (f) 点按胶囊项仍可选中

    /// (f) 点按胶囊中的各项仍正常切换选中状态。
    func testFTappingCapsuleItemsSelectsThem() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let whiteboards = filterButton("whiteboard", in: app)
        let slides = filterButton("slides", in: app)

        XCTAssertTrue(all.isSelected, "Expected All to start selected")

        notes.tap()
        XCTAssertTrue(waitUntil(timeout: 2.0) { notes.isSelected }, "Tapping Notes should select Notes")

        whiteboards.tap()
        XCTAssertTrue(waitUntil(timeout: 2.0) { whiteboards.isSelected }, "Tapping Whiteboards should select Whiteboards")

        slides.tap()
        XCTAssertTrue(waitUntil(timeout: 2.0) { slides.isSelected }, "Tapping Slides should select Slides")

        all.tap()
        XCTAssertTrue(waitUntil(timeout: 2.0) { all.isSelected }, "Tapping All should select All")
    }

    // MARK: - 辅助方法

    private func launchWorkspace(language: String, locale: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", "workspace",
            "-NFGestureDebug", "YES",
            "-AppleLanguages", "(\(language))",
            "-AppleLocale", locale,
        ]
        app.launch()

        let all = filterButton("all", in: app)
        XCTAssertTrue(all.waitForExistence(timeout: 20), "Workspace filter bar did not appear in time")
        let title = app.staticTexts["workspace.title"]
        XCTAssertTrue(title.waitForExistence(timeout: 10), "Workspace title did not appear in time")
        // 等首帧排版与 UIKit 手势探针挂载完成。
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        return app
    }

    private func filterButton(_ key: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons["workspace.filter.\(key)"]
    }

    private func center(of element: XCUIElement, in app: XCUIApplication) -> XCUICoordinate {
        let f = element.frame
        return coordinate(x: f.midX, y: f.midY, in: app)
    }

    private func coordinate(x: CGFloat, y: CGFloat, in app: XCUIApplication) -> XCUICoordinate {
        let appFrame = app.frame
        return app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: x - appFrame.minX, dy: y - appFrame.minY))
    }

    private func dragFinger(
        from start: XCUICoordinate,
        to end: XCUICoordinate,
        duration: TimeInterval,
        velocity: CGFloat
    ) {
        start.press(
            forDuration: duration,
            thenDragTo: end,
            withVelocity: XCUIGestureVelocity(rawValue: velocity),
            thenHoldForDuration: 0.05
        )
    }

    private func swipeHorizontal(in app: XCUIApplication, fromXRatio: CGFloat, toXRatio: CGFloat, y: CGFloat) {
        let f = app.frame
        let start = coordinate(x: f.minX + f.width * fromXRatio, y: y, in: app)
        let end = coordinate(x: f.minX + f.width * toXRatio, y: y, in: app)
        dragFinger(from: start, to: end, duration: 0.02, velocity: 650)
    }

    /// 避开顶栏、AI 输入卡和最近编辑轮播，落在下方页面内容列表区域。
    private func contentSwipeY(in app: XCUIApplication) -> CGFloat {
        let f = app.frame
        let card = app.buttons["workspace.recentCard.fx-page-trip"]
        let minY = card.exists ? (card.frame.maxY + 48) : (f.minY + f.height * 0.65)
        let maxY = f.maxY - 140
        return min(maxY, max(minY, f.minY + f.height * 0.70))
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
