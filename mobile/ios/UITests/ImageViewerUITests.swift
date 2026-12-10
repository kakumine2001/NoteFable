import XCTest

/// 聊天生成图片卡片与全屏图片查看器的 XCUITest 套件（离线 fixture 模式，不触碰生产域名）：
/// 覆盖点击生成图片打开查看器、检查关闭 / 下载 / 分享按钮、双击放大与复位、按钮关闭与下滑手势关闭。
final class ImageViewerUITests: XCTestCase {
    private let cardOpenId = "generated-image.open.fx-img-postcard"
    private let cardDownloadId = "generated-image.download.fx-img-postcard"
    private let viewerImageId = "image-viewer.image"
    private let viewerCloseId = "image-viewer.close"
    private let viewerDownloadId = "image-viewer.download"
    private let viewerShareId = "image-viewer.share"

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// 打开生成图片 → 检查查看器与全部控件存在 → 双击放大并再双击复原 → 点击关闭按钮关闭。
    func testOpenDoubleTapZoomAndCloseWithButton() throws {
        let app = launchImageChat()
        let openCard = app.buttons[cardOpenId]
        let downloadCard = app.buttons[cardDownloadId]
        XCTAssertTrue(openCard.waitForExistence(timeout: 15), "Generated image card button should exist")
        XCTAssertTrue(downloadCard.exists, "Generated image card download button should exist")
        attachScreenshot(named: "image-card")

        openCard.tap()

        let closeButton = app.buttons[viewerCloseId]
        let downloadButton = app.buttons[viewerDownloadId]
        let shareButton = app.buttons[viewerShareId]
        let viewerImage = app.images[viewerImageId]

        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Viewer close button should appear")
        XCTAssertTrue(downloadButton.exists && downloadButton.isHittable, "Viewer download button should be visible")
        XCTAssertTrue(shareButton.exists && shareButton.isHittable, "Viewer share button should be visible")
        XCTAssertTrue(viewerImage.exists, "Viewer image should be visible")
        RunLoop.current.run(until: Date().addingTimeInterval(0.4))
        attachScreenshot(named: "image-viewer-open")

        XCTAssertEqual(viewerImage.value as? String, "100%", "Viewer should start at 100% scale")

        viewerImage.doubleTap()
        XCTAssertTrue(
            waitUntil(timeout: 4.0) { (viewerImage.value as? String) != "100%" },
            "Double-tapping the image should zoom in (value=\(String(describing: viewerImage.value)))"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        attachScreenshot(named: "image-viewer-zoomed")

        viewerImage.doubleTap()
        XCTAssertTrue(
            waitUntil(timeout: 4.0) { (viewerImage.value as? String) == "100%" },
            "Double-tapping again should reset zoom to 100% (value=\(String(describing: viewerImage.value)))"
        )

        closeButton.tap()
        XCTAssertTrue(
            waitUntil(timeout: 5.0) { !closeButton.exists && openCard.exists && openCard.isHittable },
            "Tapping Close should dismiss the viewer and return to chat"
        )
    }

    /// 打开生成图片 → 1× 状态下向下滑动关闭查看器。
    func testSwipeDownDismissesViewer() throws {
        let app = launchImageChat()
        let openCard = app.buttons[cardOpenId]
        XCTAssertTrue(openCard.waitForExistence(timeout: 15), "Generated image card button should exist")

        openCard.tap()

        let closeButton = app.buttons[viewerCloseId]
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Viewer close button should appear")
        RunLoop.current.run(until: Date().addingTimeInterval(0.4))

        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
        start.press(forDuration: 0.05, thenDragTo: end)

        XCTAssertTrue(
            waitUntil(timeout: 5.0) { !closeButton.exists && openCard.exists && openCard.isHittable },
            "Swiping down at 1x should dismiss the image viewer"
        )
        attachScreenshot(named: "image-viewer-dismissed")
    }

    /// 打开生成图片 → 斜向单手下拉关闭，以及双击放大复位后再下拉关闭。
    func testDiagonalSwipeAndSwipeAfterZoomResetDismissViewer() throws {
        let app = launchImageChat()
        let openCard = app.buttons[cardOpenId]
        XCTAssertTrue(openCard.waitForExistence(timeout: 15), "Generated image card button should exist")

        openCard.tap()
        let closeButton = app.buttons[viewerCloseId]
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Viewer close button should appear")
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))

        // 自然单手斜向下方拖移关闭（模拟 ChatGPT / 照片式拖拽）。
        let diagStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.58, dy: 0.35))
        let diagEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.28, dy: 0.82))
        diagStart.press(forDuration: 0.05, thenDragTo: diagEnd)

        XCTAssertTrue(
            waitUntil(timeout: 5.0) { !closeButton.exists && openCard.exists && openCard.isHittable },
            "Diagonal downward swipe at 1x should dismiss the image viewer"
        )

        // 重新打开 → 双击放大并再双击复原 → 下滑关闭仍应可用。
        openCard.tap()
        let viewerImage = app.images[viewerImageId]
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Viewer should reopen")
        XCTAssertTrue(viewerImage.waitForExistence(timeout: 5), "Viewer image should exist")
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))

        viewerImage.doubleTap()
        XCTAssertTrue(
            waitUntil(timeout: 4.0) { (viewerImage.value as? String) != "100%" },
            "Double-tapping should zoom in"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))

        // 放大状态下向下拖动应平移图片而不是误关查看器。
        let zoomedStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        let zoomedEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
        zoomedStart.press(forDuration: 0.05, thenDragTo: zoomedEnd)
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        XCTAssertTrue(closeButton.exists && viewerImage.exists, "Swiping down while zoomed in must keep the image viewer open")

        viewerImage.doubleTap()
        XCTAssertTrue(
            waitUntil(timeout: 4.0) { (viewerImage.value as? String) == "100%" },
            "Double-tapping again should reset zoom to 100%"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))

        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
        start.press(forDuration: 0.05, thenDragTo: end)

        XCTAssertTrue(
            waitUntil(timeout: 5.0) { !closeButton.exists && openCard.exists && openCard.isHittable },
            "Swiping down after zooming out back to 1x should dismiss the image viewer"
        )
    }

    // MARK: - Helpers

    private func launchImageChat() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "-NFFixtures", "YES",
            "-NFFixtureScene", "chat-image",
            "-AppleLanguages", "(en)",
            "-AppleLocale", "en_US",
        ]
        app.launch()
        let openCard = app.buttons[cardOpenId]
        XCTAssertTrue(openCard.waitForExistence(timeout: 30), "Generated image card did not appear in time")
        XCTAssertTrue(waitUntil(timeout: 10) { openCard.isHittable }, "Generated image card did not become hittable")
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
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
