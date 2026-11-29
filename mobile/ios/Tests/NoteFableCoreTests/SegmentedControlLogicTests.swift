import Foundation
import XCTest
@testable import NoteFableCore

final class SegmentedControlLogicTests: XCTestCase {
    private let ltrSlots: [SegmentSlot] = [
        SegmentSlot(index: 0, minX: 4, maxX: 54),      // 宽 50, 中心 29
        SegmentSlot(index: 1, minX: 56, maxX: 126),    // 宽 70, 中心 91
        SegmentSlot(index: 2, minX: 128, maxX: 238),   // 宽 110, 中心 183
    ]

    /// 阿拉伯语 RTL 下 HStack 把下标 0 排在最右侧、下标 2 排在最左侧。
    private let rtlSlots: [SegmentSlot] = [
        SegmentSlot(index: 0, minX: 188, maxX: 238),   // 宽 50, 中心 213（右）
        SegmentSlot(index: 1, minX: 116, maxX: 186),   // 宽 70, 中心 151（中）
        SegmentSlot(index: 2, minX: 4, maxX: 114),     // 宽 110, 中心 59（左）
    ]

    // MARK: - canBeginSlide

    func testCanBeginSlideAllowsAnywhereWhenFittingAndOnlySelectedThumbWhenScrollable() {
        // 放得下时：点在选中项或未选中项上都能开始滑选。
        XCTAssertTrue(SegmentedControlLogic.canBeginSlide(touchX: 20, slots: ltrSlots, selectedIndex: 0, isScrollable: false))
        XCTAssertTrue(SegmentedControlLogic.canBeginSlide(touchX: 180, slots: ltrSlots, selectedIndex: 0, isScrollable: false))

        // 放不下可横向滚动时：只有落在选中滑块（含 4pt 容差）上才走滑选，其余让给普通横向滚动。
        XCTAssertTrue(SegmentedControlLogic.canBeginSlide(touchX: 90, slots: ltrSlots, selectedIndex: 1, isScrollable: true))
        XCTAssertTrue(SegmentedControlLogic.canBeginSlide(touchX: 53, slots: ltrSlots, selectedIndex: 1, isScrollable: true))
        XCTAssertFalse(SegmentedControlLogic.canBeginSlide(touchX: 20, slots: ltrSlots, selectedIndex: 1, isScrollable: true))
        XCTAssertFalse(SegmentedControlLogic.canBeginSlide(touchX: 180, slots: ltrSlots, selectedIndex: 1, isScrollable: true))

        // 少于两项不允许拖动。
        XCTAssertFalse(SegmentedControlLogic.canBeginSlide(touchX: 20, slots: [ltrSlots[0]], selectedIndex: 0, isScrollable: false))
    }

    // MARK: - evaluateSlideStart

    func testEvaluateSlideStartPrefersHorizontalAndFailsFastOnVertical() {
        XCTAssertEqual(SegmentedControlLogic.evaluateSlideStart(dx: 3, dy: 2), .undecided)
        XCTAssertEqual(SegmentedControlLogic.evaluateSlideStart(dx: 7, dy: 2), .begin)
        XCTAssertEqual(SegmentedControlLogic.evaluateSlideStart(dx: -7, dy: 6), .begin)
        XCTAssertEqual(SegmentedControlLogic.evaluateSlideStart(dx: 2, dy: 7), .fail)
        XCTAssertEqual(SegmentedControlLogic.evaluateSlideStart(dx: 5, dy: -8), .fail)
    }

    // MARK: - segmentIndex (LTR & RTL)

    func testSegmentIndexHitsInteriorGapsAndClampsOutsideInLTR() {
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: -20, slots: ltrSlots), 0)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 25, slots: ltrSlots), 0)
        // 54…56 缝隙中点 55：左边归 0，中点及右边归 1。
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 54.5, slots: ltrSlots), 0)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 55.0, slots: ltrSlots), 1)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 100, slots: ltrSlots), 1)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 200, slots: ltrSlots), 2)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 400, slots: ltrSlots), 2)
    }

    func testSegmentIndexWorksIdenticallyInRTLPhysicalOrder() {
        // 最左归下标 2，中间归下标 1，最右归下标 0。
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: -10, slots: rtlSlots), 2)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 50, slots: rtlSlots), 2)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 150, slots: rtlSlots), 1)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 210, slots: rtlSlots), 0)
        XCTAssertEqual(SegmentedControlLogic.segmentIndex(at: 300, slots: rtlSlots), 0)
    }

    // MARK: - grabOffset & thumbSpan

    func testGrabOffsetPreservesOffsetInsideSelectedAndZerosOutside() {
        // 按在选中项（中心 91）右侧 10pt 处：记住 +10 偏移，起步不跳。
        XCTAssertEqual(SegmentedControlLogic.grabOffset(startX: 101, slots: ltrSlots, selectedIndex: 1), 10, accuracy: 0.0001)
        // 按在未选中项上起手：偏移 0，滑块直接跟到手指下。
        XCTAssertEqual(SegmentedControlLogic.grabOffset(startX: 180, slots: ltrSlots, selectedIndex: 1), 0, accuracy: 0.0001)
    }

    func testThumbSpanInterpolatesPositionAndWidthAcrossVariableWidthSegments() throws {
        // 正好对准第 0 项中心（29）：完全重合第 0 项。
        let at0 = try XCTUnwrap(SegmentedControlLogic.thumbSpan(at: 29, grabOffset: 0, slots: ltrSlots))
        XCTAssertEqual(at0.minX, 4, accuracy: 0.001)
        XCTAssertEqual(at0.width, 50, accuracy: 0.001)

        // 位于第 0 项（中心 29、宽 50）与第 1 项（中心 91、宽 70）正中（60）：宽 60，中心 60。
        let mid01 = try XCTUnwrap(SegmentedControlLogic.thumbSpan(at: 60, grabOffset: 0, slots: ltrSlots))
        XCTAssertEqual(mid01.width, 60, accuracy: 0.001)
        XCTAssertEqual(mid01.midX, 60, accuracy: 0.001)

        // 拖出最右端外很远：微弹性受限于 endRubberBandLimit（3pt）。
        let beyondRight = try XCTUnwrap(SegmentedControlLogic.thumbSpan(at: 500, grabOffset: 0, slots: ltrSlots))
        XCTAssertGreaterThan(beyondRight.minX, 128)
        XCTAssertLessThan(beyondRight.minX, 128 + SegmentedControlLogic.endRubberBandLimit)
        XCTAssertEqual(beyondRight.width, 110, accuracy: 0.001)

        // RTL 下同样平滑插值（从最右 0 号 213 滑到中间 1 号 151 的中点 182：宽 60，中心 182）。
        let rtlMid = try XCTUnwrap(SegmentedControlLogic.thumbSpan(at: 182, grabOffset: 0, slots: rtlSlots))
        XCTAssertEqual(rtlMid.width, 60, accuracy: 0.001)
        XCTAssertEqual(rtlMid.midX, 182, accuracy: 0.001)
    }

    func testThumbSpanForProgressInterpolatesByLogicalIndexInLTRAndRTL() throws {
        // LTR：progress = 0.5 位于第 0 项（中心 29、宽 50）与第 1 项（中心 91、宽 70）正中。
        let ltrHalf = try XCTUnwrap(SegmentedControlLogic.thumbSpan(forProgress: 0.5, slots: ltrSlots))
        XCTAssertEqual(ltrHalf.midX, 60, accuracy: 0.001)
        XCTAssertEqual(ltrHalf.width, 60, accuracy: 0.001)

        // LTR 末项越界：向右微弹性。
        let ltrOver = try XCTUnwrap(SegmentedControlLogic.thumbSpan(forProgress: 2.4, slots: ltrSlots))
        XCTAssertGreaterThan(ltrOver.minX, 128)
        XCTAssertLessThan(ltrOver.minX, 128 + SegmentedControlLogic.endRubberBandLimit)

        // RTL：progress = 0.5 位于第 0 项（最右中心 213）与第 1 项（中间中心 151）正中 182。
        let rtlHalf = try XCTUnwrap(SegmentedControlLogic.thumbSpan(forProgress: 0.5, slots: rtlSlots))
        XCTAssertEqual(rtlHalf.midX, 182, accuracy: 0.001)
        XCTAssertEqual(rtlHalf.width, 60, accuracy: 0.001)

        // RTL 首项越界（progress < 0）：向右（视觉行首）微弹性。
        let rtlBefore = try XCTUnwrap(SegmentedControlLogic.thumbSpan(forProgress: -0.3, slots: rtlSlots))
        XCTAssertGreaterThan(rtlBefore.minX, 188)
        XCTAssertLessThan(rtlBefore.minX, 188 + SegmentedControlLogic.endRubberBandLimit)
    }

    // MARK: - autoScrollVelocity

    func testAutoScrollVelocityEngagesNearEdgesAndStopsInMiddle() {
        // 中间区域不滚。
        XCTAssertEqual(SegmentedControlLogic.autoScrollVelocity(viewportX: 120, viewportWidth: 240), 0, accuracy: 0.0001)
        // 贴近左边向左滚（负值），越靠边越快。
        let nearLeft = SegmentedControlLogic.autoScrollVelocity(viewportX: 14, viewportWidth: 240)
        let atLeft = SegmentedControlLogic.autoScrollVelocity(viewportX: 0, viewportWidth: 240)
        XCTAssertLessThan(nearLeft, 0)
        XCTAssertLessThan(atLeft, nearLeft)
        XCTAssertEqual(atLeft, -SegmentedControlLogic.autoScrollMaxSpeed, accuracy: 0.001)
        // 贴近右边向右滚（正值）。
        let nearRight = SegmentedControlLogic.autoScrollVelocity(viewportX: 226, viewportWidth: 240)
        let atRight = SegmentedControlLogic.autoScrollVelocity(viewportX: 240, viewportWidth: 240)
        XCTAssertGreaterThan(nearRight, 0)
        XCTAssertGreaterThan(atRight, nearRight)
        XCTAssertEqual(atRight, SegmentedControlLogic.autoScrollMaxSpeed, accuracy: 0.001)
    }
}
