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
        assertNoteEditorDidNotOpen(in: app)

        // 再次手指向左移动：Notes → Whiteboards
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { whiteboards.isSelected },
            "Swiping content left from Notes should select Whiteboards (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected))"
        )
        assertNoteEditorDidNotOpen(in: app)

        // 手指向右移动：Whiteboards → Notes
        swipeHorizontal(in: app, fromXRatio: 0.18, toXRatio: 0.82, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { notes.isSelected },
            "Swiping content right from Whiteboards should return to Notes (all=\(all.isSelected), notes=\(notes.isSelected), whiteboards=\(whiteboards.isSelected))"
        )
        assertNoteEditorDidNotOpen(in: app)
    }

    // MARK: - (c) All 页右滑打开侧栏

    /// (c) 在 All 上内容区向右滑 → 打开侧栏抽屉，且不误打开笔记编辑页。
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
        closeSidebar.tap()
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { all.exists && all.isSelected },
            "Closing sidebar after drawer swipe should still show Workspace home on All"
        )
        assertNoteEditorDidNotOpen(in: app)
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

    // MARK: - (g) 翻页保留共享 AI 输入草稿并收起键盘

    /// (g) 在 All 输入 AI 草稿后横滑切到 Notes：草稿保留且不被清空，键盘自动收起。
    func testGPageSwipePreservesSharedAiDraftAndDismissesKeyboard() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let notes = filterButton("note", in: app)
        let title = app.staticTexts["workspace.title"]
        let textField = aiPromptField(in: app)

        XCTAssertTrue(textField.waitForExistence(timeout: 5), "Expected Workspace AI prompt field")
        textField.tap()
        textField.typeText("Draft stays shared")
        let keyboardOpened = waitUntil(timeout: 1.5) {
            app.keyboards.firstMatch.exists && app.keyboards.firstMatch.isHittable
        }

        // 避开弹出的键盘与可编辑输入框，在顶栏下方的「Workspace」标题行区域向左横滑切页。
        let swipeY: CGFloat = {
            if title.exists && title.frame.height > 0 {
                return title.frame.midY
            }
            if keyboardOpened {
                return max(app.frame.minY + 190, app.keyboards.firstMatch.frame.minY - 36)
            }
            return contentSwipeY(in: app)
        }()
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: swipeY)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { notes.isSelected },
            "Swiping left after typing in AI composer should switch to Notes (swipeY=\(swipeY))"
        )
        let nextField = aiPromptField(in: app)
        XCTAssertTrue(nextField.waitForExistence(timeout: 3), "Expected AI prompt field on Notes page")
        let value = (nextField.value as? String) ?? ""
        XCTAssertTrue(value.contains("Draft stays shared"), "Expected shared AI draft to survive page swipe (got '\(value)')")
        if keyboardOpened {
            XCTAssertTrue(
                waitUntil(timeout: 2.0) { !app.keyboards.firstMatch.exists || !app.keyboards.firstMatch.isHittable },
                "Expected keyboard to dismiss on page swipe"
            )
        }
    }

    // MARK: - (h) 各类型保留独立纵向滚动位置

    /// (h) All 向下滚动后切到 Notes（顶部），滑回 All 与跨页跳到 Slides 再跳回 All 均保留先前滚动位置。
    func testHPerPageVerticalScrollPositionPreserved() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let slides = filterButton("slides", in: app)
        let title = app.staticTexts["workspace.title"]

        XCTAssertTrue(title.waitForExistence(timeout: 5))
        let topMinY = title.frame.minY

        let scrollStart = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.78, in: app)
        let scrollEnd = coordinate(x: app.frame.midX, y: app.frame.minY + app.frame.height * 0.28, in: app)
        dragFinger(from: scrollStart, to: scrollEnd, duration: 0.02, velocity: 650)

        XCTAssertTrue(
            waitUntil(timeout: 2.0) { !title.exists || title.frame.minY < topMinY - 40 },
            "Expected All page to scroll down"
        )
        let scrolledMinY = title.exists ? title.frame.minY : -999

        let y = contentSwipeY(in: app)
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: y)
        XCTAssertTrue(waitUntil(timeout: 3.0) { notes.isSelected }, "Expected swipe left to Notes")
        XCTAssertTrue(
            waitUntil(timeout: 2.0) { title.exists && abs(title.frame.minY - topMinY) < 25 },
            "Expected Notes page to start at top (topMinY=\(topMinY), notesMinY=\(title.exists ? title.frame.minY : -999))"
        )

        swipeHorizontal(in: app, fromXRatio: 0.18, toXRatio: 0.82, y: y)
        XCTAssertTrue(waitUntil(timeout: 3.0) { all.isSelected }, "Expected swipe right back to All")
        XCTAssertTrue(
            waitUntil(timeout: 2.0) { !title.exists || title.frame.minY < topMinY - 30 },
            "Expected All page to preserve its scrolled position (topMinY=\(topMinY), scrolledBefore=\(scrolledMinY), afterReturn=\(title.exists ? title.frame.minY : -999))"
        )

        // 跳到非相邻页 Slides（卸载 All）再点回 All（重建后由 WorkspaceScrollMemory 恢复滚动位置）。
        slides.tap()
        XCTAssertTrue(waitUntil(timeout: 3.0) { slides.isSelected }, "Expected tapping Slides to select Slides")
        RunLoop.current.run(until: Date().addingTimeInterval(0.7))

        all.tap()
        XCTAssertTrue(waitUntil(timeout: 3.0) { all.isSelected }, "Expected tapping All to return to All")
        XCTAssertTrue(
            waitUntil(timeout: 2.5) { !title.exists || title.frame.minY < topMinY - 30 },
            "Expected All page to restore scrolled position after remounting from Slides (topMinY=\(topMinY), afterRemount=\(title.exists ? title.frame.minY : -999))"
        )
    }

    // MARK: - (i) Notes 页右滑回到 All 且不打开侧栏

    /// (i) 在第二页 Notes 上向右滑内容区：回到 All，且不会打开侧栏抽屉或笔记编辑页。
    func testIRightSwipeOnNotesReturnsToAllWithoutOpeningSidebar() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let closeSidebar = app.buttons["sidebar.closeButton"]

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        let y = contentSwipeY(in: app)

        // 先左滑进入第二页 Notes。
        swipeHorizontal(in: app, fromXRatio: 0.82, toXRatio: 0.18, y: y)
        XCTAssertTrue(waitUntil(timeout: 3.0) { notes.isSelected }, "Expected swipe left to select Notes")

        // 在 Notes 上向右滑：应退回 All，绝不拉出侧栏抽屉。
        swipeHorizontal(in: app, fromXRatio: 0.18, toXRatio: 0.82, y: y)
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { all.isSelected },
            "Swiping right on Notes should return to All (all=\(all.isSelected), notes=\(notes.isSelected))"
        )
        XCTAssertFalse(notes.isSelected, "Notes should no longer be selected after returning to All")
        XCTAssertFalse(
            closeSidebar.exists && closeSidebar.isHittable,
            "Swiping right on Notes must not open the sidebar drawer"
        )
        assertNoteEditorDidNotOpen(in: app)
    }

    // MARK: - (j) 从笔记行起手的水平翻页与拉抽屉都不误开编辑页

    /// (j) 明确从可点击的笔记行（带长按排序把手）起手左滑翻页与右滑开抽屉：两次均不得误打开笔记编辑页。
    func testJHorizontalSwipeOnNoteRowDoesNotOpenEditor() throws {
        let app = launchWorkspace(language: "en", locale: "en_US")
        let all = filterButton("all", in: app)
        let notes = filterButton("note", in: app)
        let closeSidebar = app.buttons["sidebar.closeButton"]
        let noteRow = app.buttons["workspace.noteRow.fx-page-trip"]

        XCTAssertTrue(all.isSelected, "Expected All to start selected")
        XCTAssertTrue(noteRow.waitForExistence(timeout: 5), "Expected Travel note row to exist")
        let rowFrame = noteRow.frame
        XCTAssertGreaterThan(rowFrame.width, 80, "Expected note row button to have full row width")

        // 1. 翻页情形：从笔记行内向左横滑 → 切到 Notes，不打开笔记编辑页。
        let pagerStart = coordinate(x: rowFrame.maxX - 20, y: rowFrame.midY, in: app)
        let pagerEnd = coordinate(x: app.frame.minX + 24, y: rowFrame.midY, in: app)
        dragFinger(from: pagerStart, to: pagerEnd, duration: 0.02, velocity: 650)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { notes.isSelected },
            "Swiping left starting on a note row should switch to Notes"
        )
        assertNoteEditorDidNotOpen(in: app)

        // 回到 All 并确认笔记行重新可见。
        all.tap()
        XCTAssertTrue(waitUntil(timeout: 3.0) { all.isSelected }, "Expected tapping All to return to All")
        XCTAssertTrue(noteRow.waitForExistence(timeout: 3), "Expected note row back on All")
        let drawerRowFrame = noteRow.frame

        // 2. 抽屉情形：从笔记行内向右横滑 → 打开侧栏，关闭侧栏后仍停在工作区首页，未打开笔记编辑页。
        let drawerStart = coordinate(x: drawerRowFrame.minX + 24, y: drawerRowFrame.midY, in: app)
        let drawerEnd = coordinate(x: app.frame.maxX - 24, y: drawerRowFrame.midY, in: app)
        dragFinger(from: drawerStart, to: drawerEnd, duration: 0.02, velocity: 650)

        XCTAssertTrue(
            waitUntil(timeout: 3.0) { closeSidebar.exists && closeSidebar.isHittable },
            "Swiping right starting on a note row on All should open the sidebar"
        )
        closeSidebar.tap()
        XCTAssertTrue(
            waitUntil(timeout: 3.0) { all.exists && all.isSelected },
            "Closing sidebar after swiping right on a note row must return to Workspace home, not the note editor"
        )
        assertNoteEditorDidNotOpen(in: app)
    }

    // MARK: - 辅助方法

    private func launchWorkspace(language: String, locale: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", "workspace",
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

    private func aiPromptField(in app: XCUIApplication) -> XCUIElement {
        let tf = app.textFields["workspace.aiPrompt"]
        if tf.exists || tf.waitForExistence(timeout: 1.5) { return tf }
        return app.textViews["workspace.aiPrompt"]
    }

    private func assertNoteEditorDidNotOpen(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        XCTAssertTrue(
            app.buttons["workspace.filter.all"].exists,
            "Expected Workspace home filter bar to remain visible (note editor must not open)",
            file: file,
            line: line
        )
        XCTAssertFalse(
            app.buttons["Version history"].exists,
            "Note editor ('Version history') must not open from a horizontal swipe",
            file: file,
            line: line
        )
        XCTAssertFalse(
            app.buttons["Page options"].exists,
            "Note editor ('Page options') must not open from a horizontal swipe",
            file: file,
            line: line
        )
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
