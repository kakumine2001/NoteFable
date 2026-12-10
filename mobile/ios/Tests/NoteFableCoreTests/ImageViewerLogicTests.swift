import XCTest
@testable import NoteFableCore

final class ImageViewerLogicTests: XCTestCase {
    func testClampScaleAndIsZoomed() {
        XCTAssertEqual(ImageViewerLogic.clampScale(0.3), 1.0, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.clampScale(2.5), 2.5, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.clampScale(8.0), 5.0, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.clampScale(.nan), 1.0, accuracy: 0.0001)
        XCTAssertFalse(ImageViewerLogic.isZoomed(1.0))
        XCTAssertFalse(ImageViewerLogic.isZoomed(1.005))
        XCTAssertTrue(ImageViewerLogic.isZoomed(1.2))
    }

    func testDoubleTapTargetScaleTogglesBetween1xAnd2_5x() {
        XCTAssertEqual(ImageViewerLogic.doubleTapTargetScale(currentScale: 1.0), 2.5, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.doubleTapTargetScale(currentScale: 2.5), 1.0, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.doubleTapTargetScale(currentScale: 4.0), 1.0, accuracy: 0.0001)
    }

    func testDoubleTapZoomRectCentersAndClampsToContent() {
        // 400x400 image fitted inside 400x800 viewport, tapping at (200, 200) -> 160x320 zoom rect centered at (200, 200).
        let centered = ImageViewerLogic.doubleTapZoomRect(
            tapX: 200, tapY: 200,
            contentWidth: 400, contentHeight: 400,
            viewportWidth: 400, viewportHeight: 800
        )
        XCTAssertEqual(centered.width, 160, accuracy: 0.01)
        XCTAssertEqual(centered.height, 320, accuracy: 0.01)
        XCTAssertEqual(centered.x, 120, accuracy: 0.01)
        XCTAssertEqual(centered.y, 40, accuracy: 0.01)

        // Tapping near top-left edge clamps origin to (0, 0).
        let topLeft = ImageViewerLogic.doubleTapZoomRect(
            tapX: 10, tapY: 10,
            contentWidth: 400, contentHeight: 400,
            viewportWidth: 400, viewportHeight: 800
        )
        XCTAssertEqual(topLeft.x, 0, accuracy: 0.01)
        XCTAssertEqual(topLeft.y, 0, accuracy: 0.01)

        // Tapping near bottom-right edge clamps origin so rect stays inside content.
        let bottomRight = ImageViewerLogic.doubleTapZoomRect(
            tapX: 395, tapY: 395,
            contentWidth: 400, contentHeight: 400,
            viewportWidth: 400, viewportHeight: 800
        )
        XCTAssertEqual(bottomRight.x, 240, accuracy: 0.01)
        XCTAssertEqual(bottomRight.y, 80, accuracy: 0.01)
    }

    func testBackdropOpacityAndDismissThresholds() {
        XCTAssertEqual(ImageViewerLogic.backdropOpacity(dragY: 0, viewportHeight: 800), 1.0, accuracy: 0.001)
        XCTAssertEqual(ImageViewerLogic.backdropOpacity(dragY: -40, viewportHeight: 800), 1.0, accuracy: 0.001)
        XCTAssertLessThan(ImageViewerLogic.backdropOpacity(dragY: 180, viewportHeight: 800), 0.7)
        XCTAssertEqual(ImageViewerLogic.backdropOpacity(dragY: 1000, viewportHeight: 800), 0.15, accuracy: 0.001)

        XCTAssertFalse(ImageViewerLogic.shouldDismiss(dragY: -120, velocityY: -800, viewportHeight: 800))
        XCTAssertFalse(ImageViewerLogic.shouldDismiss(dragY: 40, velocityY: 100, viewportHeight: 800))
        XCTAssertTrue(ImageViewerLogic.shouldDismiss(dragY: 120, velocityY: 0, viewportHeight: 800))
        XCTAssertTrue(ImageViewerLogic.shouldDismiss(dragY: 30, velocityY: 700, viewportHeight: 800))

        XCTAssertTrue(ImageViewerLogic.isDismissDragDirection(dx: 0, dy: 20))
        XCTAssertTrue(ImageViewerLogic.isDismissDragDirection(dx: -25, dy: 20))
        XCTAssertTrue(ImageViewerLogic.isDismissDragDirection(dx: 25, dy: 20))
        XCTAssertFalse(ImageViewerLogic.isDismissDragDirection(dx: 50, dy: 10))
        XCTAssertFalse(ImageViewerLogic.isDismissDragDirection(dx: 0, dy: -20))

        XCTAssertEqual(ImageViewerLogic.dismissScale(dragX: 0, dragY: 0, viewportHeight: 800), 1.0, accuracy: 0.001)
        XCTAssertLessThan(ImageViewerLogic.dismissScale(dragX: 60, dragY: 180, viewportHeight: 800), 0.95)
        XCTAssertEqual(ImageViewerLogic.dismissScale(dragX: 0, dragY: 1000, viewportHeight: 800), 0.78, accuracy: 0.001)
        XCTAssertLessThan(ImageViewerLogic.backdropOpacity(dragX: 120, dragY: 140, viewportHeight: 800), 0.7)

        XCTAssertEqual(ImageViewerLogic.snapPinchReleaseScale(1.03), 1.0, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.snapPinchReleaseScale(1.05), 1.0, accuracy: 0.0001)
        XCTAssertEqual(ImageViewerLogic.snapPinchReleaseScale(1.2), 1.2, accuracy: 0.0001)
    }
}
