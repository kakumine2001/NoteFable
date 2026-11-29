import Foundation

/// 工作区首页左右翻页手势在 `.possible` 阶段的方向判定：
/// 纵向占优或在首页（All）紧凑布局下往侧栏方向拖时立即判失败，分别让给纵向滚动与抽屉拉出。
enum WorkspacePagerAxisDecision: Equatable, Sendable {
    case undecided
    case begin
    case fail
}

/// 工作区首页水平分页器（All → Notes → Whiteboards → Slides）的纯几何与状态决策逻辑。
/// 不依赖 SwiftUI / UIKit，LTR 与 RTL 统一通过 `rtl` 参数镜像，供 Core 单元测试直接覆盖。
enum WorkspacePagerLogic {
    /// 纵向或无效方向超过该位移立即判失败，让纵向列表零延迟滚动、或让首页右滑零延迟拉出侧栏。
    static let earlyFailDistance: Double = 6
    /// 水平优势比（与 `DrawerSwipeLogic.fullWidthHorizontalDominance` 一致：`absDx >= absDy * 1.6`）。
    static let horizontalDominance: Double = 1.6
    /// 进入拖动所需的最小水平位移（pt）。
    static let minPanDistance: Double = 8
    /// 松手时拖动超过页宽该比例即切到相邻页（约 1/3 页宽）。
    static let settleThresholdRatio: Double = 1.0 / 3.0
    /// 快速轻扫切页的最低速度（pt/s）与最小位移（pt）。
    static let flickMinVelocity: Double = 450
    static let flickMinDistance: Double = 20
    /// `shouldBeginOnPan` 里拒绝明显反方向抖动速度的容差（pt/s）。
    static let reverseVelocityTolerance: Double = -40
    /// 首尾页越界拖动时的最大微弹性偏移（pt）。
    static let edgeRubberBandLimit: Double = 36

    /// 把物理水平位移或速度换算为“前往下一页（前进）”的有符号量：
    /// - LTR：手指向左移动（`dx < 0`）前往下一页（`forward > 0`），向右移动回上一页（`forward < 0`）；
    /// - RTL：手指向右移动（`dx > 0`）前往下一页（`forward > 0`），向左移动回上一页（`forward < 0`）。
    static func forwardDelta(_ physicalDeltaX: Double, rtl: Bool) -> Double {
        rtl ? physicalDeltaX : -physicalDeltaX
    }

    /// 触摸移动早期（`.possible`）的方向评估：
    /// - 纵向占优超过 6pt → `.fail`（交还纵向滚动）；
    /// - 第 0 页（All）且紧凑布局（`handsOffLeadingToDrawer == true`）往回拖（LTR 右滑 / RTL 左滑）超过 6pt → `.fail`（交还抽屉手势）；
    /// - 明确水平且允许翻页 / 弹性 → `.begin`。
    static func evaluateStart(
        dx: Double,
        dy: Double,
        currentIndex: Int,
        pageCount: Int,
        rtl: Bool,
        handsOffLeadingToDrawer: Bool
    ) -> WorkspacePagerAxisDecision {
        guard pageCount > 1,
              currentIndex >= 0, currentIndex < pageCount,
              dx.isFinite, dy.isFinite
        else { return .fail }

        let absDx = abs(dx)
        let absDy = abs(dy)
        let forward = forwardDelta(dx, rtl: rtl)

        if absDy >= earlyFailDistance && absDx < absDy * horizontalDominance {
            return .fail
        }
        if currentIndex == 0 && handsOffLeadingToDrawer && forward <= -earlyFailDistance {
            return .fail
        }
        if absDx >= minPanDistance && absDx >= absDy * horizontalDominance {
            if currentIndex == 0 && handsOffLeadingToDrawer && forward < 0 {
                return .fail
            }
            return .begin
        }
        return .undecided
    }

    /// `UIPanGestureRecognizer` 即将进入 `.began`（`gestureRecognizerShouldBegin`）时的最终闸门。
    static func shouldBeginOnPan(
        dx: Double,
        dy: Double,
        velocityX: Double,
        velocityY: Double,
        currentIndex: Int,
        pageCount: Int,
        rtl: Bool,
        handsOffLeadingToDrawer: Bool
    ) -> Bool {
        guard pageCount > 1,
              currentIndex >= 0, currentIndex < pageCount,
              dx.isFinite, dy.isFinite, velocityX.isFinite, velocityY.isFinite
        else { return false }

        let absDx = abs(dx)
        let absDy = abs(dy)
        guard absDx >= minPanDistance, absDx >= absDy * horizontalDominance else { return false }

        let forwardDx = forwardDelta(dx, rtl: rtl)
        let forwardVel = forwardDelta(velocityX, rtl: rtl)

        if currentIndex == 0 && handsOffLeadingToDrawer && forwardDx <= 0 {
            return false
        }
        // 速度与位移方向明确相反时不启动（允许单帧轻微抖动）。
        if forwardDx > 0 && forwardVel < reverseVelocityTolerance {
            return false
        }
        if forwardDx < 0 && -forwardVel < reverseVelocityTolerance {
            return false
        }
        return true
    }

    /// 拖动过程中的连续页码位置（`0.0 ... Double(pageCount - 1)`，两端带柔和微弹性）。
    /// 扣除进入 `.began` 时的起始水平偏移，避免手势刚生效时页面跳动。
    static func dragPosition(
        currentIndex: Int,
        rawDeltaX: Double,
        beganDeltaX: Double,
        pageWidth: Double,
        pageCount: Int,
        rtl: Bool
    ) -> Double {
        guard pageCount > 1,
              currentIndex >= 0, currentIndex < pageCount,
              pageWidth.isFinite, pageWidth > 0,
              rawDeltaX.isFinite, beganDeltaX.isFinite
        else { return Double(max(0, min(currentIndex, max(0, pageCount - 1)))) }

        let effectiveForward = forwardDelta(rawDeltaX - beganDeltaX, rtl: rtl)
        let rawPages = effectiveForward / pageWidth
        let maxIndex = Double(pageCount - 1)
        let unclamped = Double(currentIndex) + rawPages

        if unclamped < 0 {
            let overshootPx = -unclamped * pageWidth
            let dampedPx = rubberBand(overshootPx, limit: edgeRubberBandLimit)
            return -(dampedPx / pageWidth)
        }
        if unclamped > maxIndex {
            let overshootPx = (unclamped - maxIndex) * pageWidth
            let dampedPx = rubberBand(overshootPx, limit: edgeRubberBandLimit)
            return maxIndex + (dampedPx / pageWidth)
        }
        // 单次拖动最多跨一页，超出 1 页宽的距离同样柔和限位。
        let minAllowed = max(0.0, Double(currentIndex - 1))
        let maxAllowed = min(maxIndex, Double(currentIndex + 1))
        if unclamped < minAllowed {
            let extraPx = (minAllowed - unclamped) * pageWidth
            return minAllowed - rubberBand(extraPx, limit: edgeRubberBandLimit) / pageWidth
        }
        if unclamped > maxAllowed {
            let extraPx = (unclamped - maxAllowed) * pageWidth
            return maxAllowed + rubberBand(extraPx, limit: edgeRubberBandLimit) / pageWidth
        }
        return unclamped
    }

    /// 松手时决定落到哪一页：超过约 1/3 页宽或同向快速轻扫则切到相邻页，否则弹回当前页。
    /// 若已超过阈值但松手瞬间明显反向轻扫回拉，尊重反向甩回留在当前页。
    static func settleIndex(
        currentIndex: Int,
        pageCount: Int,
        rawDeltaX: Double,
        beganDeltaX: Double,
        velocityX: Double,
        pageWidth: Double,
        rtl: Bool
    ) -> Int {
        guard pageCount > 1,
              currentIndex >= 0, currentIndex < pageCount,
              pageWidth.isFinite, pageWidth > 0,
              rawDeltaX.isFinite, beganDeltaX.isFinite, velocityX.isFinite
        else { return max(0, min(currentIndex, max(0, pageCount - 1))) }

        let forwardDx = forwardDelta(rawDeltaX - beganDeltaX, rtl: rtl)
        let forwardVel = forwardDelta(velocityX, rtl: rtl)
        let threshold = pageWidth * settleThresholdRatio

        if currentIndex + 1 < pageCount {
            let pastDistance = forwardDx > threshold && forwardVel > -flickMinVelocity
            let flickedForward = forwardVel > flickMinVelocity && forwardDx > flickMinDistance
            if pastDistance || flickedForward {
                return currentIndex + 1
            }
        }
        if currentIndex > 0 {
            let pastDistance = forwardDx < -threshold && forwardVel < flickMinVelocity
            let flickedBackward = forwardVel < -flickMinVelocity && forwardDx < -flickMinDistance
            if pastDistance || flickedBackward {
                return currentIndex - 1
            }
        }
        return currentIndex
    }

    /// 计算当前需要挂载渲染的页码下标集合（升序去重）：
    /// 常态仅渲染当前页及其左右相邻页；拖动或胶囊跨页跳转动画期间临时包含经过/离开的页，结束后卸载远页。
    static func renderedIndices(
        currentIndex: Int,
        position: Double,
        settlingFromIndex: Int?,
        pageCount: Int
    ) -> [Int] {
        guard pageCount > 0 else { return [] }
        let clampedCurrent = max(0, min(pageCount - 1, currentIndex))
        var set: Set<Int> = [clampedCurrent]
        if clampedCurrent > 0 { set.insert(clampedCurrent - 1) }
        if clampedCurrent + 1 < pageCount { set.insert(clampedCurrent + 1) }

        if position.isFinite {
            let lo = max(0, min(pageCount - 1, Int(floor(position))))
            let hi = max(0, min(pageCount - 1, Int(ceil(position))))
            set.insert(lo)
            set.insert(hi)
        }
        if let from = settlingFromIndex {
            let clampedFrom = max(0, min(pageCount - 1, from))
            let low = min(clampedFrom, clampedCurrent)
            let high = max(clampedFrom, clampedCurrent)
            for idx in low...high {
                set.insert(idx)
            }
        }
        return set.sorted()
    }

    private static func rubberBand(_ distance: Double, limit: Double) -> Double {
        guard distance > 0, limit > 0 else { return 0 }
        return (distance * limit) / (distance + limit * 2.5)
    }
}
