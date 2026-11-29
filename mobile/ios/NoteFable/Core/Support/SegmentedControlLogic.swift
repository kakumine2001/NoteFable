import Foundation

/// 分段控件中某一项在轨道物理坐标系（左→右）里的水平区间。
struct SegmentSlot: Equatable, Sendable {
    let index: Int
    let minX: Double
    let maxX: Double

    var width: Double { max(0, maxX - minX) }
    var midX: Double { (minX + maxX) * 0.5 }
}

/// 滑块在轨道物理坐标系（左→右）里应该占据的水平位置与宽度。
struct SegmentSpan: Equatable, Sendable {
    let minX: Double
    let width: Double

    var maxX: Double { minX + width }
    var midX: Double { minX + width * 0.5 }
}

/// 分段滑动手势初期的方向判定：横向移动够了就接管，纵向明显占优就让给父级纵向滚动。
enum SegmentSlideAxisDecision: Equatable, Sendable {
    case undecided
    case begin
    case fail
}

/// 玻璃分段胶囊按住滑动的纯几何与决策逻辑（不依赖 SwiftUI / UIKit，LTR 与 RTL 共用物理坐标）。
enum SegmentedControlLogic {
    /// 开始滑动切换所需的最小水平位移（pt）；小于它松手视为普通点按。
    static let dragActivationDistance: Double = 6
    /// 可横向滚动的胶囊里，判断触摸是否落在当前选中滑块上的左右容差（pt）。
    static let thumbHitSlop: Double = 4
    /// 拖到超出首尾项中心时的最大微弹性越界量（pt），贴合轨道内边距不裁切。
    static let endRubberBandLimit: Double = 3
    /// 可滚动胶囊边缘自动滚动的触发区宽度（pt）与最高速度（pt/s）。
    static let autoScrollEdgeZone: Double = 28
    static let autoScrollMaxSpeed: Double = 260

    /// 触摸落下时判断是否允许走分段滑动手势：
    /// - 放得下（不滚动）：点按并拖动胶囊内任意位置都可滑动滑块；
    /// - 放不下（可横向滚动）：只有从当前选中滑块上起手的拖动才滑选（其余位置的普通拖动照常横向滚动）。
    static func canBeginSlide(
        touchX: Double,
        slots: [SegmentSlot],
        selectedIndex: Int?,
        isScrollable: Bool
    ) -> Bool {
        guard touchX.isFinite, slots.count > 1 else { return false }
        if !isScrollable { return true }
        guard let selectedIndex, let selected = slots.first(where: { $0.index == selectedIndex }) else {
            return false
        }
        return touchX >= selected.minX - thumbHitSlop && touchX <= selected.maxX + thumbHitSlop
    }

    /// 拖动初期的方向判定：纵向超过阈值且更陡时立刻放弃，让外层页面正常上下滚动。
    static func evaluateSlideStart(dx: Double, dy: Double) -> SegmentSlideAxisDecision {
        guard dx.isFinite, dy.isFinite else { return .fail }
        let absDx = abs(dx)
        let absDy = abs(dy)
        if absDy >= dragActivationDistance && absDy > absDx {
            return .fail
        }
        if absDx >= dragActivationDistance && absDx >= absDy {
            return .begin
        }
        return .undecided
    }

    /// 给定轨道物理坐标 `x`，返回手指正下方对应的分段下标（RTL 下由外层布局镜像，物理坐标从左到右排序，两端自动夹紧）。
    static func segmentIndex(at x: Double, slots: [SegmentSlot]) -> Int? {
        guard x.isFinite else { return nil }
        let ordered = visualOrder(slots)
        guard let first = ordered.first, let last = ordered.last else { return nil }
        if x <= first.maxX { return first.index }
        if x >= last.minX { return last.index }

        for i in 0..<ordered.count {
            let current = ordered[i]
            if x >= current.minX && x <= current.maxX {
                return current.index
            }
            if i + 1 < ordered.count {
                let next = ordered[i + 1]
                if x > current.maxX && x < next.minX {
                    let midpoint = (current.maxX + next.minX) * 0.5
                    return x < midpoint ? current.index : next.index
                }
            }
        }
        return last.index
    }

    /// 计算起手时的抓取偏移：如果手指按在当前选中项上，记住相对中心的偏移让滑块起步不跳动；
    /// 如果是在未选中项上起手拖动（非滚动模式），偏移归零让滑块直接跟到手指下方。
    static func grabOffset(startX: Double, slots: [SegmentSlot], selectedIndex: Int?) -> Double {
        guard startX.isFinite,
              let selectedIndex,
              let selected = slots.first(where: { $0.index == selectedIndex }),
              startX >= selected.minX - thumbHitSlop && startX <= selected.maxX + thumbHitSlop
        else {
            return 0
        }
        return startX - selected.midX
    }

    /// 拖动过程中滑块的连续位置与宽度：中心紧跟手指，跨过不同宽度的选项时宽度线性变形，到达两端时带轻微弹性阻力。
    static func thumbSpan(
        at pointerX: Double,
        grabOffset: Double,
        slots: [SegmentSlot]
    ) -> SegmentSpan? {
        guard pointerX.isFinite, grabOffset.isFinite else { return nil }
        let ordered = visualOrder(slots)
        guard let first = ordered.first, let last = ordered.last else { return nil }
        if ordered.count == 1 {
            return SegmentSpan(minX: first.minX, width: first.width)
        }

        let targetMid = pointerX - grabOffset
        if targetMid <= first.midX {
            let overshoot = rubberBand(first.midX - targetMid, limit: endRubberBandLimit)
            return SegmentSpan(minX: first.minX - overshoot, width: first.width)
        }
        if targetMid >= last.midX {
            let overshoot = rubberBand(targetMid - last.midX, limit: endRubberBandLimit)
            return SegmentSpan(minX: last.minX + overshoot, width: last.width)
        }

        for i in 0..<(ordered.count - 1) {
            let left = ordered[i]
            let right = ordered[i + 1]
            if targetMid >= left.midX && targetMid <= right.midX {
                let distance = right.midX - left.midX
                let progress = distance > 0.0001 ? (targetMid - left.midX) / distance : 0
                let width = left.width + (right.width - left.width) * progress
                let rawMinX = targetMid - width * 0.5
                let minAllowed = first.minX - endRubberBandLimit
                let maxAllowed = last.maxX + endRubberBandLimit - width
                let clampedMinX = min(max(rawMinX, minAllowed), max(minAllowed, maxAllowed))
                return SegmentSpan(minX: clampedMinX, width: width)
            }
        }
        return SegmentSpan(minX: last.minX, width: last.width)
    }

    /// 根据外部连续页码进度（如工作区首页左右横滑 `0.0...Double(count - 1)`，按逻辑项下标而非物理顺序）
    /// 计算滑块在轨道物理坐标系（左→右）里的连续位置与宽度：兼容 LTR 与 RTL，两端越界时带微弹性。
    static func thumbSpan(
        forProgress progress: Double,
        slots: [SegmentSlot]
    ) -> SegmentSpan? {
        guard progress.isFinite else { return nil }
        let byIndex = slots
            .filter { $0.minX.isFinite && $0.maxX.isFinite && $0.maxX > $0.minX }
            .sorted { $0.index < $1.index }
        guard let first = byIndex.first, let last = byIndex.last else { return nil }
        if byIndex.count == 1 {
            return SegmentSpan(minX: first.minX, width: first.width)
        }

        let dir: Double = byIndex[1].midX >= byIndex[0].midX ? 1 : -1
        let maxIdx = Double(byIndex.count - 1)
        if progress <= 0 {
            let overshoot = rubberBand(-progress * max(first.width, 40), limit: endRubberBandLimit)
            return SegmentSpan(minX: first.minX - dir * overshoot, width: first.width)
        }
        if progress >= maxIdx {
            let overshoot = rubberBand((progress - maxIdx) * max(last.width, 40), limit: endRubberBandLimit)
            return SegmentSpan(minX: last.minX + dir * overshoot, width: last.width)
        }

        let lower = Int(floor(progress))
        let upper = min(byIndex.count - 1, lower + 1)
        let t = progress - Double(lower)
        let a = byIndex[lower]
        let b = byIndex[upper]
        let width = a.width + (b.width - a.width) * t
        let midX = a.midX + (b.midX - a.midX) * t
        return SegmentSpan(minX: midX - width * 0.5, width: width)
    }

    /// 可横向滚动的胶囊里，手指靠近可视区左右边缘时的自动滚动速度（pt/s；负值向左滚，正值向右滚，0 不滚）。
    static func autoScrollVelocity(viewportX: Double, viewportWidth: Double) -> Double {
        guard viewportX.isFinite, viewportWidth.isFinite, viewportWidth > 0 else { return 0 }
        let zone = min(autoScrollEdgeZone, viewportWidth * 0.25)
        guard zone > 0 else { return 0 }
        if viewportX < zone {
            let ratio = min(1, max(0, (zone - viewportX) / zone))
            return -autoScrollMaxSpeed * ratio * ratio
        }
        if viewportX > viewportWidth - zone {
            let ratio = min(1, max(0, (viewportX - (viewportWidth - zone)) / zone))
            return autoScrollMaxSpeed * ratio * ratio
        }
        return 0
    }

    /// 按物理 `minX` 升序排列有效选项（兼容 LTR 与 RTL）。
    private static func visualOrder(_ slots: [SegmentSlot]) -> [SegmentSlot] {
        slots
            .filter { $0.minX.isFinite && $0.maxX.isFinite && $0.maxX > $0.minX }
            .sorted { $0.minX < $1.minX }
    }

    private static func rubberBand(_ distance: Double, limit: Double) -> Double {
        guard distance > 0, limit > 0 else { return 0 }
        return (distance * limit) / (distance + limit * 4)
    }
}
