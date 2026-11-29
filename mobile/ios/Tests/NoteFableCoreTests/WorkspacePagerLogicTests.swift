import Foundation
import XCTest
@testable import NoteFableCore

final class WorkspacePagerLogicTests: XCTestCase {
    // MARK: - evaluateStart

    func testEvaluateStartHandsOffFirstPageLeadingDragToDrawerWhenCompact() {
        // LTR 第 0 页（All）紧凑布局：向右滑交还抽屉（fail），向左滑切到下一页（begin）。
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 8, dy: 0, currentIndex: 0, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .fail
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -12, dy: 2, currentIndex: 0, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .begin
        )

        // RTL 第 0 页紧凑布局：向左滑交还抽屉（fail），向右滑切到下一页（begin）。
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -8, dy: 0, currentIndex: 0, pageCount: 4, rtl: true, handsOffLeadingToDrawer: true),
            .fail
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 12, dy: 2, currentIndex: 0, pageCount: 4, rtl: true, handsOffLeadingToDrawer: true),
            .begin
        )
    }

    func testEvaluateStartAllowsRubberBandOnFirstPageWhenDockedAndBothDirectionsOnInnerPages() {
        // 常驻侧栏（iPad / 展开态 iPhone Duo）：第 0 页向右滑也由分页器承接做小幅回弹，不交还抽屉。
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 12, dy: 2, currentIndex: 0, pageCount: 4, rtl: false, handsOffLeadingToDrawer: false),
            .begin
        )
        // 非第 0 页（如 Notes）：左右都能开始翻页。
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 12, dy: 2, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .begin
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -12, dy: 2, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .begin
        )
        // 末页往后拖允许进入手势并做微弹性回弹。
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -12, dy: 2, currentIndex: 3, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .begin
        )
    }

    func testEvaluateStartFailsFastOnVerticalOrDiagonalDragAndSinglePage() {
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 2, dy: 7, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .fail
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: 8, dy: 8, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .fail
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -4, dy: 2, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true),
            .undecided
        )
        XCTAssertEqual(
            WorkspacePagerLogic.evaluateStart(dx: -16, dy: 0, currentIndex: 0, pageCount: 1, rtl: false, handsOffLeadingToDrawer: true),
            .fail
        )
    }

    // MARK: - shouldBeginOnPan

    func testShouldBeginOnPanRespectsDrawerHandoffDominanceAndVelocity() {
        // 第 0 页紧凑右滑拒绝，留给抽屉；左滑允许。
        XCTAssertFalse(WorkspacePagerLogic.shouldBeginOnPan(
            dx: 12, dy: 2, velocityX: 180, velocityY: 0, currentIndex: 0, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true
        ))
        XCTAssertTrue(WorkspacePagerLogic.shouldBeginOnPan(
            dx: -12, dy: 2, velocityX: -180, velocityY: 0, currentIndex: 0, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true
        ))
        // 第 1 页右滑允许回到第 0 页。
        XCTAssertTrue(WorkspacePagerLogic.shouldBeginOnPan(
            dx: 12, dy: 3, velocityX: 200, velocityY: 0, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true
        ))
        // 斜向（11 / 8 < 1.6）拒绝。
        XCTAssertFalse(WorkspacePagerLogic.shouldBeginOnPan(
            dx: -11, dy: 8, velocityX: -120, velocityY: 90, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true
        ))
        // 速度明确反向拒绝。
        XCTAssertFalse(WorkspacePagerLogic.shouldBeginOnPan(
            dx: -12, dy: 0, velocityX: 120, velocityY: 0, currentIndex: 1, pageCount: 4, rtl: false, handsOffLeadingToDrawer: true
        ))
    }

    // MARK: - dragPosition

    func testDragPositionTracksFingerInLTRAndRTLAndRubberBandsAtEdges() {
        let w = 400.0
        // LTR 从第 0 页向左拖 210pt（扣除起手 10pt）：正好在 0.5。
        XCTAssertEqual(
            WorkspacePagerLogic.dragPosition(currentIndex: 0, rawDeltaX: -210, beganDeltaX: -10, pageWidth: w, pageCount: 4, rtl: false),
            0.5,
            accuracy: 0.0001
        )
        // RTL 从第 0 页向右拖 210pt（扣除起手 10pt）：同样在 0.5。
        XCTAssertEqual(
            WorkspacePagerLogic.dragPosition(currentIndex: 0, rawDeltaX: 210, beganDeltaX: 10, pageWidth: w, pageCount: 4, rtl: true),
            0.5,
            accuracy: 0.0001
        )
        // 末页（3）继续向左拖：小幅弹性不超过 edgeRubberBandLimit / w。
        let overLast = WorkspacePagerLogic.dragPosition(currentIndex: 3, rawDeltaX: -300, beganDeltaX: -10, pageWidth: w, pageCount: 4, rtl: false)
        XCTAssertGreaterThan(overLast, 3.0)
        XCTAssertLessThan(overLast, 3.0 + WorkspacePagerLogic.edgeRubberBandLimit / w)

        // 首页（0）常驻侧栏向右拖：负向小幅弹性不低于 -edgeRubberBandLimit / w。
        let overFirst = WorkspacePagerLogic.dragPosition(currentIndex: 0, rawDeltaX: 300, beganDeltaX: 10, pageWidth: w, pageCount: 4, rtl: false)
        XCTAssertLessThan(overFirst, 0.0)
        XCTAssertGreaterThan(overFirst, -WorkspacePagerLogic.edgeRubberBandLimit / w)
    }

    // MARK: - settleIndex

    func testSettleIndexSwitchesPastOneThirdOrOnFlickAndSnapsBackOtherwise() {
        let w = 390.0
        // 超过 1/3（130pt）：从 0 → 1。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 0, pageCount: 4, rawDeltaX: -145, beganDeltaX: -10, velocityX: -100, pageWidth: w, rtl: false),
            1
        )
        // 未满 1/3 且无轻扫：弹回 0。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 0, pageCount: 4, rawDeltaX: -100, beganDeltaX: -10, velocityX: -100, pageWidth: w, rtl: false),
            0
        )
        // 未满 1/3 但快速轻扫（> 450pt/s 且 > 20pt）：0 → 1。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 0, pageCount: 4, rawDeltaX: -50, beganDeltaX: -10, velocityX: -650, pageWidth: w, rtl: false),
            1
        )
        // 超过 1/3 但松手前猛烈反向甩回：留在 0。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 0, pageCount: 4, rawDeltaX: -160, beganDeltaX: -10, velocityX: 600, pageWidth: w, rtl: false),
            0
        )
        // 第 2 页向右拖超过 1/3：2 → 1。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 2, pageCount: 4, rawDeltaX: 150, beganDeltaX: 10, velocityX: 80, pageWidth: w, rtl: false),
            1
        )
        // 末页继续向左甩：留在末页。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 3, pageCount: 4, rawDeltaX: -200, beganDeltaX: -10, velocityX: -800, pageWidth: w, rtl: false),
            3
        )
        // RTL：向右拖过 1/3 前往下一页（0 → 1），向左拖回上一页（1 → 0）。
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 0, pageCount: 4, rawDeltaX: 150, beganDeltaX: 10, velocityX: 100, pageWidth: w, rtl: true),
            1
        )
        XCTAssertEqual(
            WorkspacePagerLogic.settleIndex(currentIndex: 1, pageCount: 4, rawDeltaX: -150, beganDeltaX: -10, velocityX: -100, pageWidth: w, rtl: true),
            0
        )
    }

    // MARK: - renderedIndices

    func testRenderedIndicesOnlyMountsCurrentAndNeighborsPlusTransitionRange() {
        XCTAssertEqual(
            WorkspacePagerLogic.renderedIndices(currentIndex: 0, position: 0, settlingFromIndex: nil, pageCount: 4),
            [0, 1]
        )
        XCTAssertEqual(
            WorkspacePagerLogic.renderedIndices(currentIndex: 1, position: 1, settlingFromIndex: nil, pageCount: 4),
            [0, 1, 2]
        )
        XCTAssertEqual(
            WorkspacePagerLogic.renderedIndices(currentIndex: 3, position: 3, settlingFromIndex: nil, pageCount: 4),
            [2, 3]
        )
        // 胶囊点击从 0 跳到 3 期间临时保留沿途页面，落稳后清空 settlingFromIndex 恢复只挂 [2, 3]。
        XCTAssertEqual(
            WorkspacePagerLogic.renderedIndices(currentIndex: 3, position: 1.5, settlingFromIndex: 0, pageCount: 4),
            [0, 1, 2, 3]
        )
    }
}
