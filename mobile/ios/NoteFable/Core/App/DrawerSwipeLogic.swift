import Foundation

/// 紧凑布局下从内容区滑动拉出侧栏抽屉的模式：
/// - `disabled`：宽屏常驻侧栏、抽屉已开、打开着页面编辑器（笔记 / 幻灯片左侧滑用于返回、白板留给画布）、放映或全屏 / 根叠加层遮挡时禁用。
/// - `edgeOnly`：仅行首 24pt 边缘触发（保留给需要的场景与纯逻辑复用）。
/// - `fullWidth`：列表类页面（聊天、工作区首页、搜索）允许在内容区任意位置明显横向往里滑拉出抽屉。
enum DrawerOpenSwipeMode: Equatable, Sendable {
    case disabled
    case edgeOnly
    case fullWidth
}

/// 拖动初期的方向判定，用来在真正接管触摸前尽早给纵向滚动让路。
enum DrawerSwipeAxisDecision: Equatable, Sendable {
    case undecided
    case begin
    case fail
}

/// 侧栏抽屉拉出手势的纯决策逻辑（与 UIKit / SwiftUI 解耦，方便在 Core 单元测试里覆盖 LTR / RTL 与各类边界）。
enum DrawerSwipeLogic {
    /// 行首边缘触发带宽度（编辑页 `edgeOnly` 模式沿用原有 24pt）。
    static let edgeWidth: Double = 24
    /// `edgeOnly` 模式开始拉出前的最小行内位移。
    static let edgeMinDistance: Double = 10
    /// `fullWidth` 模式在 `touchesMoved` 阶段确认横向拉出的最小行内位移。
    static let fullWidthMinDistance: Double = 12
    /// `UIPanGestureRecognizer` 已经跨过系统位移阈值进入 `gestureRecognizerShouldBegin` 时的最小行内位移
    /// （系统约 10pt 总位移搭配 1.6× 横向优势时，横向分量约 ≥ 8.5pt）。
    static let fullWidthPanMinInward: Double = 8
    /// `fullWidth` 模式的横向优势比：要求 `inwardDx >= |dy| * 1.6`（约 ±32° 以内），容忍拇指自然弧线同时拒绝斜向/纵向滚动。
    static let fullWidthHorizontalDominance: Double = 1.6
    /// 纵向或反方向（往外）超过该位移立即判为失败，让纵向 `UIScrollView` 无延迟接管。
    static let earlyFailDistance: Double = 6
    /// 允许 `shouldBeginOnPan` 里单帧轻微抖动速度的容差（只拒绝明确往外拉的速度）。
    static let panReverseVelocityTolerance: Double = -40
    /// 松手时超过抽屉宽度的这个比例就打开（与原有手势一致）。
    static let completionRatio: Double = 0.33
    /// 快速轻扫打开的速度与位移门槛（与原有手势一致）。
    static let flickMinVelocity: Double = 500
    static let flickMinDistance: Double = 24
    /// 水平滚动区内容超出可视宽度的判定容差（避开亚像素舍入误差）。
    static let horizontalOverflowTolerance: Double = 1

    /// 根据当前布局和页面状态决定抽屉拉出手势的模式。
    /// 打开编辑页（笔记 / 幻灯片 / 白板）时禁用抽屉拉出，避免左侧偏里一点的返回手势误拉出侧栏。
    static func openMode(
        docked: Bool,
        isOpen: Bool,
        allowEdgeDrawer: Bool,
        isEditorVisible: Bool,
        hasModalOverlay: Bool
    ) -> DrawerOpenSwipeMode {
        guard !docked, !isOpen, allowEdgeDrawer, !isEditorVisible, !hasModalOverlay else { return .disabled }
        return .fullWidth
    }

    /// 触点在物理坐标系下距离行首边缘的距离（LTR 看左边，RTL 看右边）。
    static func distanceFromLeadingEdge(startX: Double, containerWidth: Double, rtl: Bool) -> Double {
        rtl ? (containerWidth - startX) : startX
    }

    /// 把物理水平位移或速度换算为“往抽屉展开方向（向内）”的有符号量。
    static func inward(_ deltaX: Double, rtl: Bool) -> Double {
        rtl ? -deltaX : deltaX
    }

    /// 触摸刚落下（`shouldReceive`）时判断这次触摸有没有资格竞争拉出抽屉。
    static func canStartTouch(
        mode: DrawerOpenSwipeMode,
        startX: Double,
        containerWidth: Double,
        rtl: Bool,
        shown: Double,
        reorderActive: Bool,
        excluded: Bool
    ) -> Bool {
        guard mode != .disabled, !reorderActive, !excluded else { return false }
        guard startX.isFinite, containerWidth.isFinite, shown.isFinite, containerWidth > 0 else { return false }
        guard shown <= 0.001 else { return false }
        guard startX >= 0 && startX <= containerWidth else { return false }
        switch mode {
        case .disabled:
            return false
        case .edgeOnly:
            return distanceFromLeadingEdge(startX: startX, containerWidth: containerWidth, rtl: rtl) <= edgeWidth
        case .fullWidth:
            return true
        }
    }

    /// 触摸移动早期（手势仍处于 `.possible`）的方向评估：
    /// 往外拖或纵向占优时尽早返回 `.fail`，不拖慢纵向列表滚动。
    static func evaluateStart(
        dx: Double,
        dy: Double,
        mode: DrawerOpenSwipeMode,
        rtl: Bool
    ) -> DrawerSwipeAxisDecision {
        guard mode != .disabled, dx.isFinite, dy.isFinite else { return .fail }
        let inwardDx = inward(dx, rtl: rtl)
        let absDy = abs(dy)

        if inwardDx <= -earlyFailDistance {
            return .fail
        }

        switch mode {
        case .disabled:
            return .fail
        case .edgeOnly:
            if absDy >= earlyFailDistance && inwardDx <= absDy {
                return .fail
            }
            if inwardDx >= edgeMinDistance && inwardDx > absDy {
                return .begin
            }
            return .undecided
        case .fullWidth:
            if absDy >= earlyFailDistance && inwardDx < absDy * fullWidthHorizontalDominance {
                return .fail
            }
            if inwardDx >= fullWidthMinDistance && inwardDx >= absDy * fullWidthHorizontalDominance {
                return .begin
            }
            return .undecided
        }
    }

    /// `UIPanGestureRecognizer` 即将进入 `.began`（`gestureRecognizerShouldBegin`）时的最终闸门。
    static func shouldBeginOnPan(
        dx: Double,
        dy: Double,
        velocityX: Double,
        velocityY: Double,
        mode: DrawerOpenSwipeMode,
        rtl: Bool
    ) -> Bool {
        guard mode != .disabled, dx.isFinite, dy.isFinite, velocityX.isFinite, velocityY.isFinite else { return false }
        let inwardDx = inward(dx, rtl: rtl)
        let absDy = abs(dy)
        let inwardVelocity = inward(velocityX, rtl: rtl)

        guard inwardVelocity >= panReverseVelocityTolerance else { return false }

        switch mode {
        case .disabled:
            return false
        case .edgeOnly:
            return inwardDx > 0 && inwardDx > absDy
        case .fullWidth:
            return inwardDx >= fullWidthPanMinInward && inwardDx >= absDy * fullWidthHorizontalDominance
        }
    }

    /// 判断某个 `UIScrollView` 是否属于会消费横向拖动的横向滚动容器。
    /// 像代码块、表格那样启用 `.scrollBounceBehavior(.basedOnSize)` 且未超出宽度时，`alwaysBounceHorizontal` 为 false 且
    /// `overflow <= 1`，返回 false，不挡住拉出抽屉；内容溢出或本身允许横向回弹的轮播返回 true，优先保留横向滚动。
    static func isHorizontalScrollView(
        scrollEnabled: Bool,
        alwaysBounceHorizontal: Bool,
        contentWidth: Double,
        boundsWidth: Double,
        horizontalInset: Double
    ) -> Bool {
        guard scrollEnabled,
              contentWidth.isFinite, boundsWidth.isFinite, horizontalInset.isFinite
        else { return false }
        let overflow = contentWidth + horizontalInset - boundsWidth
        return alwaysBounceHorizontal || overflow > horizontalOverflowTolerance
    }

    /// 拖动过程中的抽屉展开比例（0…1）；扣除进入 `.began` 时的起始偏移，避免抽屉刚出现时跳一下。
    static func openProgress(
        inwardTranslation: Double,
        beganInwardOffset: Double,
        drawerWidth: Double
    ) -> Double {
        guard inwardTranslation.isFinite, beganInwardOffset.isFinite, drawerWidth.isFinite, drawerWidth > 0 else {
            return 0
        }
        let effective = max(0, inwardTranslation - max(0, beganInwardOffset))
        return min(1, max(0, effective / drawerWidth))
    }

    /// 松手时决定把抽屉打开还是弹回关闭（与原有 33% / 500pt/s 阈值完全一致）。
    static func shouldCompleteOpen(
        inwardTranslation: Double,
        inwardVelocity: Double,
        drawerWidth: Double
    ) -> Bool {
        guard inwardTranslation.isFinite, inwardVelocity.isFinite, drawerWidth.isFinite, drawerWidth > 0 else {
            return false
        }
        let offset = max(0, inwardTranslation)
        let flicked = inwardVelocity > flickMinVelocity && offset > flickMinDistance
        return offset > drawerWidth * completionRatio || flicked
    }
}
