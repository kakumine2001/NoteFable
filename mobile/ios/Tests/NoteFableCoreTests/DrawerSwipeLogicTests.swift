import Foundation
import XCTest
@testable import NoteFableCore

final class DrawerSwipeLogicTests: XCTestCase {
    // MARK: - openMode

    func testOpenModeDistinguishesListScreensEditorsAndDisabledStates() {
        // 列表类画面（聊天 / 工作区首页 / 搜索）在紧凑布局下允许整屏内侧滑拉出。
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: false, isOpen: false, allowEdgeDrawer: true, isEditorVisible: false, hasModalOverlay: false),
            .fullWidth
        )
        // 编辑页（笔记 / 幻灯片 / 白板）禁用抽屉拉出，把左侧横滑完整留给返回手势（白板留给画布），抽屉回到列表再开。
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: false, isOpen: false, allowEdgeDrawer: true, isEditorVisible: true, hasModalOverlay: false),
            .disabled
        )
        // 常驻侧栏（iPad / 展开态 iPhone Duo）、抽屉已打开、白板或放映中、或有根叠加层（设置 / 登录 / 对话框）时禁用。
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: true, isOpen: false, allowEdgeDrawer: true, isEditorVisible: false, hasModalOverlay: false),
            .disabled
        )
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: false, isOpen: true, allowEdgeDrawer: true, isEditorVisible: false, hasModalOverlay: false),
            .disabled
        )
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: false, isOpen: false, allowEdgeDrawer: false, isEditorVisible: true, hasModalOverlay: false),
            .disabled
        )
        XCTAssertEqual(
            DrawerSwipeLogic.openMode(docked: false, isOpen: false, allowEdgeDrawer: true, isEditorVisible: false, hasModalOverlay: true),
            .disabled
        )
    }

    // MARK: - canStartTouch

    func testCanStartTouchFullWidthAllowsMiddleOfScreenAndRespectsExclusions() {
        // 屏幕正中起手：fullWidth 允许，edgeOnly 拒绝。
        XCTAssertTrue(DrawerSwipeLogic.canStartTouch(
            mode: .fullWidth, startX: 200, containerWidth: 412, rtl: false, shown: 0, reorderActive: false, excluded: false
        ))
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .edgeOnly, startX: 200, containerWidth: 412, rtl: false, shown: 0, reorderActive: false, excluded: false
        ))
        // 边缘 24pt 内：edgeOnly 允许（LTR 左侧、RTL 右侧）。
        XCTAssertTrue(DrawerSwipeLogic.canStartTouch(
            mode: .edgeOnly, startX: 24, containerWidth: 412, rtl: false, shown: 0, reorderActive: false, excluded: false
        ))
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .edgeOnly, startX: 24.5, containerWidth: 412, rtl: false, shown: 0, reorderActive: false, excluded: false
        ))
        XCTAssertTrue(DrawerSwipeLogic.canStartTouch(
            mode: .edgeOnly, startX: 388, containerWidth: 412, rtl: true, shown: 0, reorderActive: false, excluded: false
        ))
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .edgeOnly, startX: 387, containerWidth: 412, rtl: true, shown: 0, reorderActive: false, excluded: false
        ))
        // 列表拖动排序中、位于排除区（如分段胶囊）、或抽屉尚未完全收起时拒绝。
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .fullWidth, startX: 100, containerWidth: 412, rtl: false, shown: 0, reorderActive: true, excluded: false
        ))
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .fullWidth, startX: 100, containerWidth: 412, rtl: false, shown: 0, reorderActive: false, excluded: true
        ))
        XCTAssertFalse(DrawerSwipeLogic.canStartTouch(
            mode: .fullWidth, startX: 100, containerWidth: 412, rtl: false, shown: 0.2, reorderActive: false, excluded: false
        ))
    }

    // MARK: - evaluateStart & shouldBeginOnPan

    func testFullWidthRequiresStrongHorizontalDominanceAndFailsFastOnVerticalOrOutward() {
        // 微小抖动保持 undecided。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 4, dy: 2, mode: .fullWidth, rtl: false), .undecided)
        // 明确向右滑（LTR）：开始拉出。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 16, dy: 4, mode: .fullWidth, rtl: false), .begin)
        // RTL 下明确向左滑：开始拉出；向右滑立即失败。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: -16, dy: 4, mode: .fullWidth, rtl: true), .begin)
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 8, dy: 0, mode: .fullWidth, rtl: true), .fail)
        // LTR 下向左滑（往外）：立即失败。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: -7, dy: 0, mode: .fullWidth, rtl: false), .fail)
        // 纵向滚动（含 45° 斜拖）：超过 6pt 立即失败，绝不拖慢或抢占纵向滚动。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 2, dy: 7, mode: .fullWidth, rtl: false), .fail)
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 8, dy: 8, mode: .fullWidth, rtl: false), .fail)
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 10, dy: -8, mode: .fullWidth, rtl: false), .fail)
    }

    func testEdgeOnlyKeepsOriginalFortyFiveDegreeTolerance() {
        // 边缘拖只需 |dx| > |dy| 且往内。
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 12, dy: 10, mode: .edgeOnly, rtl: false), .begin)
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: -12, dy: 10, mode: .edgeOnly, rtl: true), .begin)
        XCTAssertEqual(DrawerSwipeLogic.evaluateStart(dx: 6, dy: 7, mode: .edgeOnly, rtl: false), .fail)
    }

    func testShouldBeginOnPanEnforcesDominanceAndDirection() {
        // LTR 明显横向右滑通过。
        XCTAssertTrue(DrawerSwipeLogic.shouldBeginOnPan(dx: 11, dy: 4, velocityX: 180, velocityY: 20, mode: .fullWidth, rtl: false))
        // 斜向（11 / 8 = 1.375 < 1.6）拒绝。
        XCTAssertFalse(DrawerSwipeLogic.shouldBeginOnPan(dx: 11, dy: 8, velocityX: 120, velocityY: 100, mode: .fullWidth, rtl: false))
        // RTL 明显横向左滑通过，向右速度明显反向拒绝。
        XCTAssertTrue(DrawerSwipeLogic.shouldBeginOnPan(dx: -11, dy: 3, velocityX: -200, velocityY: 10, mode: .fullWidth, rtl: true))
        XCTAssertFalse(DrawerSwipeLogic.shouldBeginOnPan(dx: -11, dy: 3, velocityX: 120, velocityY: 0, mode: .fullWidth, rtl: true))
        // 非法数值拒绝。
        XCTAssertFalse(DrawerSwipeLogic.shouldBeginOnPan(dx: .nan, dy: 0, velocityX: 100, velocityY: 0, mode: .fullWidth, rtl: false))
    }

    // MARK: - isHorizontalScrollView

    func testHorizontalScrollViewDetectionSeparatesOverflowingAndFittingContainers() {
        // 轮播默认 alwaysBounceHorizontal = true：始终按横向滚动保护。
        XCTAssertTrue(DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: true, alwaysBounceHorizontal: true, contentWidth: 168, boundsWidth: 372, horizontalInset: 0
        ))
        // 代码块 / 表格启用 .scrollBounceBehavior(.basedOnSize) 且内容超出：保护横向滚动。
        XCTAssertTrue(DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: true, alwaysBounceHorizontal: false, contentWidth: 520, boundsWidth: 364, horizontalInset: 0
        ))
        // 代码块 / 表格内容未超出，或纯纵向滚动列表：不拦截抽屉手势。
        XCTAssertFalse(DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: true, alwaysBounceHorizontal: false, contentWidth: 364, boundsWidth: 364, horizontalInset: 0
        ))
        // 禁用滚动的视图不拦截。
        XCTAssertFalse(DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: false, alwaysBounceHorizontal: true, contentWidth: 800, boundsWidth: 364, horizontalInset: 0
        ))
    }

    // MARK: - progress & completion

    func testOpenProgressSubtractsInitialOffsetAndClamps() {
        XCTAssertEqual(DrawerSwipeLogic.openProgress(inwardTranslation: 10, beganInwardOffset: 10, drawerWidth: 300), 0, accuracy: 0.0001)
        XCTAssertEqual(DrawerSwipeLogic.openProgress(inwardTranslation: 160, beganInwardOffset: 10, drawerWidth: 300), 0.5, accuracy: 0.0001)
        XCTAssertEqual(DrawerSwipeLogic.openProgress(inwardTranslation: 400, beganInwardOffset: 10, drawerWidth: 300), 1, accuracy: 0.0001)
        XCTAssertEqual(DrawerSwipeLogic.openProgress(inwardTranslation: -20, beganInwardOffset: 10, drawerWidth: 300), 0, accuracy: 0.0001)
        XCTAssertEqual(DrawerSwipeLogic.openProgress(inwardTranslation: 50, beganInwardOffset: 10, drawerWidth: 0), 0, accuracy: 0.0001)
    }

    func testShouldCompleteOpenMatchesThresholdAndFlickRules() {
        // 超过 33% 抽屉宽即打开，未到且非轻扫则弹回。
        XCTAssertTrue(DrawerSwipeLogic.shouldCompleteOpen(inwardTranslation: 105, inwardVelocity: 0, drawerWidth: 312))
        XCTAssertFalse(DrawerSwipeLogic.shouldCompleteOpen(inwardTranslation: 100, inwardVelocity: 200, drawerWidth: 312))
        // 快速轻扫（速度 > 500 且位移 > 24）打开；位移不够不打开。
        XCTAssertTrue(DrawerSwipeLogic.shouldCompleteOpen(inwardTranslation: 30, inwardVelocity: 600, drawerWidth: 312))
        XCTAssertFalse(DrawerSwipeLogic.shouldCompleteOpen(inwardTranslation: 20, inwardVelocity: 900, drawerWidth: 312))
    }
}
