import Foundation
import XCTest
@testable import NoteFableCore

final class SwipeBackLogicTests: XCTestCase {
    // MARK: - editorMode & settingsMode

    func testEditorModeCoversNotesSlidesWhiteboardsPresentationAndOverlays() {
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .note, presenting: false, hasModalWebOverlay: false),
            .leadingEdge(SwipeBackLogic.noteEdgeWidth)
        )
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .slides, presenting: false, hasModalWebOverlay: false),
            .leadingEdge(SwipeBackLogic.slidesEdgeWidth)
        )
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .whiteboard, presenting: false, hasModalWebOverlay: false),
            .disabled
        )
        // 白板上盖着 AI 生成 / 幻灯片向导 / 导入窗口时，仍允许边缘返回关闭向导。
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .whiteboard, presenting: false, hasModalWebOverlay: true),
            .leadingEdge(SwipeBackLogic.overlayEdgeWidth)
        )
        // 放映中收紧为 24pt 贴边退放映，不干扰放映中的左右切页。
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .slides, presenting: true, hasModalWebOverlay: false),
            .leadingEdge(SwipeBackLogic.presentationEdgeWidth)
        )
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .note, presenting: true, hasModalWebOverlay: false),
            .leadingEdge(SwipeBackLogic.presentationEdgeWidth)
        )
        // 正文存在激活文本选区时收紧到 16pt，避免拖动行首文字选区手柄误退页面。
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .note, presenting: false, hasModalWebOverlay: false, hasTextSelection: true),
            .leadingEdge(SwipeBackLogic.noteSelectionEdgeWidth)
        )
        // 横屏带刘海安全区时，笔记 / 幻灯片自动覆盖安全区外缘，放映仍保持贴边 24pt。
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .note, presenting: false, hasModalWebOverlay: false, leadingSafeAreaInset: 59),
            .leadingEdge(79)
        )
        XCTAssertEqual(
            SwipeBackLogic.editorMode(kind: .slides, presenting: true, hasModalWebOverlay: false, leadingSafeAreaInset: 59),
            .leadingEdge(SwipeBackLogic.presentationEdgeWidth)
        )
    }

    func testSettingsModeDistinguishesCompactSplitAndBlockingStates() {
        XCTAssertEqual(
            SwipeBackLogic.settingsMode(split: false, photoCropping: false, pickerOpen: false),
            .fullWidth
        )
        XCTAssertEqual(
            SwipeBackLogic.settingsMode(split: true, photoCropping: false, pickerOpen: false),
            .leadingEdge(SwipeBackLogic.splitSettingsEdgeWidth)
        )
        XCTAssertEqual(
            SwipeBackLogic.settingsMode(split: false, photoCropping: true, pickerOpen: false),
            .disabled
        )
        XCTAssertEqual(
            SwipeBackLogic.settingsMode(split: false, photoCropping: false, pickerOpen: true),
            .disabled
        )
    }

    // MARK: - canStartTouch

    func testCanStartTouchEnforcesEdgeZoneMirroringAndExclusions() {
        // 笔记 56pt 行首触发带：LTR 左侧 0..56pt 允许，超过拒绝；RTL 镜像为右侧 56pt。
        XCTAssertTrue(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(56), startX: 0, containerWidth: 393, rtl: false, excluded: false
        ))
        XCTAssertTrue(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(56), startX: 56, containerWidth: 393, rtl: false, excluded: false
        ))
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(56), startX: 56.5, containerWidth: 393, rtl: false, excluded: false
        ))
        XCTAssertTrue(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(56), startX: 337, containerWidth: 393, rtl: true, excluded: false
        ))
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(56), startX: 336.5, containerWidth: 393, rtl: true, excluded: false
        ))

        // fullWidth 允许屏幕正中起手；排除区或 disabled 拒绝。
        XCTAssertTrue(SwipeBackLogic.canStartTouch(
            mode: .fullWidth, startX: 210, containerWidth: 393, rtl: false, excluded: false
        ))
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .fullWidth, startX: 210, containerWidth: 393, rtl: false, excluded: true
        ))
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .disabled, startX: 10, containerWidth: 393, rtl: false, excluded: false
        ))
        // 非法或越界坐标拒绝。
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .fullWidth, startX: -1, containerWidth: 393, rtl: false, excluded: false
        ))
        XCTAssertFalse(SwipeBackLogic.canStartTouch(
            mode: .leadingEdge(0), startX: 0, containerWidth: 393, rtl: false, excluded: false
        ))
    }

    // MARK: - evaluateStart & shouldBeginOnPan

    func testEvaluateStartFailsFastOnVerticalOrBackwardDrag() {
        // 微小抖动保持 undecided。
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 4, dy: 2, mode: .fullWidth, rtl: false), .undecided)
        // fullWidth 明确向右滑（LTR）开始，RTL 向左滑开始。
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 14, dy: 4, mode: .fullWidth, rtl: false), .begin)
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: -14, dy: 4, mode: .fullWidth, rtl: true), .begin)
        // 反方向超过 6pt 立即失败。
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: -6, dy: 0, mode: .fullWidth, rtl: false), .fail)
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 6, dy: 0, mode: .fullWidth, rtl: true), .fail)
        // 纵向滚动超过 6pt 立即失败。
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 3, dy: 7, mode: .fullWidth, rtl: false), .fail)
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 9, dy: 8, mode: .fullWidth, rtl: false), .fail)

        // leadingEdge 允许 45° 内且 8pt 即起拖。
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 10, dy: 7, mode: .leadingEdge(56), rtl: false), .begin)
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: -10, dy: 7, mode: .leadingEdge(56), rtl: true), .begin)
        XCTAssertEqual(SwipeBackLogic.evaluateStart(dx: 5, dy: 7, mode: .leadingEdge(56), rtl: false), .fail)
    }

    func testShouldBeginOnPanChecksDominanceAndReverseVelocity() {
        XCTAssertTrue(SwipeBackLogic.shouldBeginOnPan(dx: 12, dy: 5, velocityX: 200, velocityY: 20, mode: .fullWidth, rtl: false))
        XCTAssertFalse(SwipeBackLogic.shouldBeginOnPan(dx: 10, dy: 8, velocityX: 200, velocityY: 100, mode: .fullWidth, rtl: false))
        XCTAssertTrue(SwipeBackLogic.shouldBeginOnPan(dx: -12, dy: 5, velocityX: -200, velocityY: 20, mode: .fullWidth, rtl: true))
        XCTAssertFalse(SwipeBackLogic.shouldBeginOnPan(dx: -12, dy: 5, velocityX: 120, velocityY: 0, mode: .fullWidth, rtl: true))
        XCTAssertTrue(SwipeBackLogic.shouldBeginOnPan(dx: 6, dy: 4, velocityX: 80, velocityY: 20, mode: .leadingEdge(56), rtl: false))
        XCTAssertFalse(SwipeBackLogic.shouldBeginOnPan(dx: .nan, dy: 0, velocityX: 100, velocityY: 0, mode: .leadingEdge(56), rtl: false))
    }

    // MARK: - dragDistance & commit thresholds

    func testDragDistanceSupportsLinearFollowAndBlockedRubberBand() {
        XCTAssertEqual(
            SwipeBackLogic.dragDistance(inwardTranslation: 10, beganInwardOffset: 10, containerWidth: 400, blocked: false),
            0, accuracy: 0.001
        )
        XCTAssertEqual(
            SwipeBackLogic.dragDistance(inwardTranslation: 160, beganInwardOffset: 10, containerWidth: 400, blocked: false),
            150, accuracy: 0.001
        )
        XCTAssertEqual(
            SwipeBackLogic.dragDistance(inwardTranslation: 520, beganInwardOffset: 10, containerWidth: 400, blocked: false),
            400, accuracy: 0.001
        )
        // 被拦住（例如设置未保存修改）：走平滑阻尼，严格小于 blockedRubberBandMax 且单调递增。
        let near = SwipeBackLogic.dragDistance(inwardTranslation: 70, beganInwardOffset: 10, containerWidth: 400, blocked: true)
        let far = SwipeBackLogic.dragDistance(inwardTranslation: 310, beganInwardOffset: 10, containerWidth: 400, blocked: true)
        XCTAssertGreaterThan(near, 0)
        XCTAssertGreaterThan(far, near)
        XCTAssertLessThan(far, SwipeBackLogic.blockedRubberBandMax)
    }

    func testCommitAndBlockedThresholds() {
        // 超过 35% 宽即提交；往回甩时不提交。
        XCTAssertTrue(SwipeBackLogic.shouldCommitInteractive(inwardTranslation: 145, inwardVelocity: 0, containerWidth: 400))
        XCTAssertFalse(SwipeBackLogic.shouldCommitInteractive(inwardTranslation: 145, inwardVelocity: -600, containerWidth: 400))
        XCTAssertFalse(SwipeBackLogic.shouldCommitInteractive(inwardTranslation: 100, inwardVelocity: 200, containerWidth: 400))
        // 快速轻扫（>= 500pt/s 且 >= 20pt）提交，位移太短不提交。
        XCTAssertTrue(SwipeBackLogic.shouldCommitInteractive(inwardTranslation: 25, inwardVelocity: 550, containerWidth: 400))
        XCTAssertFalse(SwipeBackLogic.shouldCommitInteractive(inwardTranslation: 12, inwardVelocity: 900, containerWidth: 400))

        // 非跟手提交（向导 / 查找栏 / 放映 / 登录验证码）。
        XCTAssertTrue(SwipeBackLogic.shouldCommitNonInteractive(inwardTranslation: 50, inwardVelocity: 0))
        XCTAssertFalse(SwipeBackLogic.shouldCommitNonInteractive(inwardTranslation: 40, inwardVelocity: 100))
        XCTAssertTrue(SwipeBackLogic.shouldCommitNonInteractive(inwardTranslation: 25, inwardVelocity: 520))

        // 拦截反馈阈值。
        XCTAssertTrue(SwipeBackLogic.shouldTriggerBlockedFeedback(inwardTranslation: 40, inwardVelocity: 0))
        XCTAssertFalse(SwipeBackLogic.shouldTriggerBlockedFeedback(inwardTranslation: 25, inwardVelocity: 100))
        XCTAssertTrue(SwipeBackLogic.shouldTriggerBlockedFeedback(inwardTranslation: 22, inwardVelocity: 600))
    }

    // MARK: - horizontalScrollCanRetreat

    func testHorizontalScrollCanRetreatChecksScrollOriginForLtrAndRtl() {
        // LTR：停在最左侧（offset == minOffset）时不能再往左滚，不挡返回；滚到右边时让给水平滚动。
        XCTAssertFalse(SwipeBackLogic.horizontalScrollCanRetreat(contentOffsetX: 0, minOffsetX: 0, maxOffsetX: 300, rtl: false))
        XCTAssertTrue(SwipeBackLogic.horizontalScrollCanRetreat(contentOffsetX: 18, minOffsetX: 0, maxOffsetX: 300, rtl: false))
        // RTL：停在最右侧（offset == maxOffset）时不挡返回；往左滚开后让给水平滚动。
        XCTAssertFalse(SwipeBackLogic.horizontalScrollCanRetreat(contentOffsetX: 300, minOffsetX: 0, maxOffsetX: 300, rtl: true))
        XCTAssertTrue(SwipeBackLogic.horizontalScrollCanRetreat(contentOffsetX: 280, minOffsetX: 0, maxOffsetX: 300, rtl: true))
    }
}
