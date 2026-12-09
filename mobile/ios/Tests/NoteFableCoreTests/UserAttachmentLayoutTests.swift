import XCTest
@testable import NoteFableCore

final class UserAttachmentLayoutTests: XCTestCase {
    func testImageGridModesAndCornerRadii() {
        XCTAssertEqual(UserAttachmentLayout.imageGridMode(count: 1), .single)
        XCTAssertEqual(UserAttachmentLayout.imageGridMode(count: 2), .pair)
        XCTAssertEqual(UserAttachmentLayout.imageGridMode(count: 3), .grid)
        XCTAssertEqual(UserAttachmentLayout.imageGridMode(count: 8), .grid)

        XCTAssertEqual(UserAttachmentLayout.imageCornerRadius(for: 1), 18)
        XCTAssertEqual(UserAttachmentLayout.imageCornerRadius(for: 2), 16)
        XCTAssertEqual(UserAttachmentLayout.imageCornerRadius(for: 4), 14)
    }

    func testBubbleMaxWidthClampsAcrossCompactAndWideWindows() {
        XCTAssertEqual(UserAttachmentLayout.bubbleMaxWidth(for: 345), 345 * 0.82, accuracy: 0.01)
        XCTAssertEqual(UserAttachmentLayout.bubbleMaxWidth(for: 760), 560)
        XCTAssertEqual(UserAttachmentLayout.bubbleMaxWidth(for: 220), 200)
        XCTAssertEqual(UserAttachmentLayout.bubbleMaxWidth(for: 180), 180)
    }

    func testSingleImageSizePreservesPortraitAndLandscapeAndClampsExtremes() {
        // Loading placeholder is square.
        let loading = UserAttachmentLayout.singleImageSize(naturalWidth: nil, naturalHeight: nil, columnWidth: 345)
        XCTAssertEqual(loading.width, 200)
        XCTAssertEqual(loading.height, 200)

        // Portrait photo (3:4): taller than wide, fits within 240x260.
        let portrait = UserAttachmentLayout.singleImageSize(naturalWidth: 900, naturalHeight: 1200, columnWidth: 345)
        XCTAssertLessThan(portrait.width, portrait.height)
        XCTAssertEqual(portrait.height, 260)
        XCTAssertEqual(portrait.width, 195)

        // Landscape photo (16:9): wider than tall, capped at maxWidth.
        let landscape = UserAttachmentLayout.singleImageSize(naturalWidth: 1600, naturalHeight: 900, columnWidth: 345)
        XCTAssertGreaterThan(landscape.width, landscape.height)
        XCTAssertEqual(landscape.width, 240)
        XCTAssertEqual(landscape.height, 135)

        // Ultra-wide panorama clamps height at minSide (120) instead of becoming a thin sliver.
        let panorama = UserAttachmentLayout.singleImageSize(naturalWidth: 3000, naturalHeight: 300, columnWidth: 345)
        XCTAssertEqual(panorama.width, 240)
        XCTAssertEqual(panorama.height, 120)

        // Ultra-tall screenshot clamps width at minSide (120).
        let tall = UserAttachmentLayout.singleImageSize(naturalWidth: 300, naturalHeight: 3000, columnWidth: 345)
        XCTAssertEqual(tall.width, 120)
        XCTAssertEqual(tall.height, 260)
    }

    func testMultiImageSidesScaleCleanly() {
        let pairCompact = UserAttachmentLayout.multiImageSide(count: 2, columnWidth: 345)
        XCTAssertGreaterThanOrEqual(pairCompact, 108)
        XCTAssertLessThanOrEqual(pairCompact, 132)

        let gridCompact = UserAttachmentLayout.multiImageSide(count: 5, columnWidth: 345)
        XCTAssertGreaterThanOrEqual(gridCompact, 84)
        XCTAssertLessThanOrEqual(gridCompact, 104)
    }

    func testRecentPhotosTrayPolicyStates() {
        XCTAssertTrue(RecentPhotosTrayPolicy.showsPhotoStrip(access: .authorized, photoCount: 5))
        XCTAssertTrue(RecentPhotosTrayPolicy.showsPhotoStrip(access: .limited, photoCount: 1))
        XCTAssertFalse(RecentPhotosTrayPolicy.showsPhotoStrip(access: .authorized, photoCount: 0))
        XCTAssertFalse(RecentPhotosTrayPolicy.showsPhotoStrip(access: .denied, photoCount: 10))
        XCTAssertFalse(RecentPhotosTrayPolicy.showsPhotoStrip(access: .loading, photoCount: 0))

        XCTAssertTrue(RecentPhotosTrayPolicy.showsOpenSettings(access: .denied))
        XCTAssertFalse(RecentPhotosTrayPolicy.showsOpenSettings(access: .authorized))
        XCTAssertFalse(RecentPhotosTrayPolicy.showsOpenSettings(access: .limited))
    }
}
