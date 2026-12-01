import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// 共享的按住滑动分段控件（工作区类型筛选胶囊、搜索标签胶囊、设置外观开关共用）。
//
// 行为约定：
// - 放得下（不横向滚动）：手指落到胶囊内任意位置横向拖动即可滑选（不需长按），滑块镜片实时跟随手指并在跨项时触发一次选择触感；
//   拖动中不中途切换页面/选项，松手时提交手指所在项（与系统标签栏、iOS 26 分段控件一致，避免拖动中整屏反复重绘）。点按与读屏按钮行为不变。
// - 放不下（处于可横向滚动的 ScrollView 中）：普通拖动照常横向滚动胶囊；从当前选中滑块上起手拖动则滑选，拖到可视区左右边缘时自动滚动，松手提交并滚入视野。
// - 外部联动（`externalProgress`）：工作区首页左右横滑切页时，滑块按连续页码进度同步移动并在松手后弹性落位。
// - 外观：静止态保持各控件原有样式；拖动中在 iOS 26+ 原生 Liquid Glass 路径下经 `nfSegmentLens` 呈现交互式透明玻璃镜片微微浮起效果，毛玻璃与实色路径维持原貌。
// - 防冲突：经 `NFCompetingGestureTracker` 在 `.possible` 期允许与 SwiftUI 按钮按压手势并行、确认起滑后取消按钮按压；
//   同时登记进 `DrawerSwipeExclusionRegistry`，要求抽屉与分页手势让路，从分段胶囊起手的拖动绝不会拉出侧栏。

private struct NFSegmentBoundsKey: PreferenceKey {
    static var defaultValue: [Int: Anchor<CGRect>] { [:] }

    static func reduce(value: inout [Int: Anchor<CGRect>], nextValue: () -> [Int: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

@MainActor
struct NFSegmentedControl<Item: Hashable, ThumbShape: InsettableShape, SegmentLabel: View, Thumb: View>: View {
    private let items: [Item]
    private let selection: Item
    private let spacing: CGFloat
    private let padding: CGFloat
    private let thumbShape: ThumbShape
    private let pressCornerRadius: CGFloat
    private let pressScale: CGFloat
    private let externalProgress: CGFloat?
    private let slideEnabled: Bool
    private let itemIdentifier: ((Item) -> String)?
    private let onDragStateChange: ((Bool) -> Void)?
    private let onSelect: (Item) -> Void
    private let thumb: (Item, Bool) -> Thumb
    private let label: (Item, Bool) -> SegmentLabel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var isEnabled
    @State private var dragX: CGFloat? = nil
    @State private var dragGrabOffset: CGFloat = 0
    @State private var dragHoverIndex: Int? = nil
    @State private var lastDragEnd: Date? = nil

    init(
        items: [Item],
        selection: Item,
        spacing: CGFloat = 2,
        padding: CGFloat = 4,
        thumbShape: ThumbShape,
        pressCornerRadius: CGFloat,
        pressScale: CGFloat = 0.98,
        externalProgress: CGFloat? = nil,
        slideEnabled: Bool = true,
        itemIdentifier: ((Item) -> String)? = nil,
        onDragStateChange: ((Bool) -> Void)? = nil,
        onSelect: @escaping (Item) -> Void,
        @ViewBuilder thumb: @escaping (_ item: Item, _ isDragging: Bool) -> Thumb,
        @ViewBuilder label: @escaping (_ item: Item, _ isSelected: Bool) -> SegmentLabel
    ) {
        self.items = items
        self.selection = selection
        self.spacing = spacing
        self.padding = padding
        self.thumbShape = thumbShape
        self.pressCornerRadius = pressCornerRadius
        self.pressScale = pressScale
        self.externalProgress = externalProgress
        self.slideEnabled = slideEnabled
        self.itemIdentifier = itemIdentifier
        self.onDragStateChange = onDragStateChange
        self.onSelect = onSelect
        self.thumb = thumb
        self.label = label
    }

    private var isDragging: Bool { dragX != nil }

    var body: some View {
        let selectedIndex = items.firstIndex(of: selection)
        let visualSelectedIndex = dragHoverIndex ?? selectedIndex
        let displayItem: Item = {
            if let visualSelectedIndex, items.indices.contains(visualSelectedIndex) {
                return items[visualSelectedIndex]
            }
            return selection
        }()
        let tracksContinuously = isDragging || externalProgress != nil

        HStack(spacing: spacing) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                let committed = item == selection
                let highlighted = (visualSelectedIndex == index)
                Button {
                    guard !swallowsTap() else { return }
                    Haptics.selection()
                    onSelect(item)
                } label: {
                    label(item, highlighted)
                }
                .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: pressCornerRadius, scale: pressScale))
                .accessibilityAddTraits(committed ? .isSelected : [])
                .modifier(NFOptionalAccessibilityIdentifier(identifier: itemIdentifier?(item)))
                .id(item)
                .anchorPreference(key: NFSegmentBoundsKey.self, value: .bounds) { [index: $0] }
            }
        }
        .padding(padding)
        .backgroundPreferenceValue(NFSegmentBoundsKey.self) { anchors in
            GeometryReader { proxy in
                let rects: [Int: CGRect] = anchors.mapValues { proxy[$0] }
                let slots: [SegmentSlot] = items.indices.compactMap { idx in
                    guard let rect = rects[idx], rect.width > 0 else { return nil }
                    return SegmentSlot(index: idx, minX: Double(rect.minX), maxX: Double(rect.maxX))
                }
                let thumbRect = resolveThumbRect(
                    rects: rects,
                    slots: slots,
                    selectedIndex: selectedIndex
                )
                // proxy[anchor] 与 UIKit probeView 均使用物理左→右坐标：
                // 滑块画布固定为 .leftToRight，保证阿拉伯语 RTL 下 offset(x:) 不会二次镜像。
                ZStack(alignment: .topLeading) {
                    if let thumbRect {
                        thumb(displayItem, isDragging)
                            .nfSegmentLens(active: isDragging, in: thumbShape, reduceMotion: reduceMotion)
                            .frame(width: thumbRect.width, height: thumbRect.height)
                            .offset(x: thumbRect.minX, y: thumbRect.minY)
                            .animation(
                                tracksContinuously ? nil : NFMotion.unlessReduced(NFMotion.iosSpring, reduceMotion),
                                value: thumbRect
                            )
                    }
                }
                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
                .environment(\.layoutDirection, .leftToRight)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .background {
                    NFSegmentGestureProbe(
                        isEnabled: isEnabled && slideEnabled && items.count > 1,
                        slots: slots,
                        rects: rects,
                        selectedIndex: selectedIndex,
                        onBegin: { x, grab, hover in
                            dragGrabOffset = grab
                            dragX = x
                            dragHoverIndex = hover
                            onDragStateChange?(true)
                        },
                        onMove: { x, hover in
                            dragX = x
                            if dragHoverIndex != hover {
                                dragHoverIndex = hover
                            }
                        },
                        onEnd: { committedIndex in
                            lastDragEnd = Date()
                            dragX = nil
                            dragGrabOffset = 0
                            dragHoverIndex = nil
                            onDragStateChange?(false)
                            if let committedIndex,
                               committedIndex >= 0,
                               committedIndex < items.count,
                               items[committedIndex] != selection {
                                onSelect(items[committedIndex])
                            }
                        }
                    )
                }
            }
        }
    }

    private func resolveThumbRect(
        rects: [Int: CGRect],
        slots: [SegmentSlot],
        selectedIndex: Int?
    ) -> CGRect? {
        guard let selectedIndex, let selectedRect = rects[selectedIndex], selectedRect.width > 0 else {
            return nil
        }
        if let dragX,
           let span = SegmentedControlLogic.thumbSpan(
               at: Double(dragX),
               grabOffset: Double(dragGrabOffset),
               slots: slots
           ) {
            return CGRect(
                x: CGFloat(span.minX),
                y: selectedRect.minY,
                width: CGFloat(span.width),
                height: selectedRect.height
            )
        }
        if let externalProgress,
           let span = SegmentedControlLogic.thumbSpan(
               forProgress: Double(externalProgress),
               slots: slots
           ) {
            return CGRect(
                x: CGFloat(span.minX),
                y: selectedRect.minY,
                width: CGFloat(span.width),
                height: selectedRect.height
            )
        }
        return selectedRect
    }

    private func swallowsTap() -> Bool {
        if isDragging { return true }
        guard let lastDragEnd else { return false }
        return Date().timeIntervalSince(lastDragEnd) < 0.15
    }
}

private struct NFOptionalAccessibilityIdentifier: ViewModifier {
    let identifier: String?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let identifier {
            content.accessibilityIdentifier(identifier)
        } else {
            content
        }
    }
}

// MARK: - UIKit 滑动手势与可滚动自动跟滚

/// 轻量自定义手势识别器：6pt 横移即刻起滑（不需长按），纵移占优立即失败让给父级纵向滚动，
/// 未达阈值松手时失败，不阻挡或延迟底层 SwiftUI `Button` 的点按。
final class NFSegmentSlideGestureRecognizer: UIGestureRecognizer {
    weak var evaluator: NFSegmentProbeView?
    private(set) var trackedTouch: UITouch?
    private var startInWindow: CGPoint?
    private(set) var initialXInProbe: CGFloat = 0
    private(set) var currentXInProbe: CGFloat = 0

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if trackedTouch != nil || touches.count > 1 || (event.allTouches?.count ?? 0) > 1 {
            if state == .possible { state = .failed }
            return
        }
        guard let touch = touches.first, let probe = evaluator else {
            state = .failed
            return
        }
        trackedTouch = touch
        startInWindow = touch.location(in: nil)
        let x = touch.location(in: probe).x
        initialXInProbe = x
        currentXInProbe = x
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch), let probe = evaluator else { return }
        currentXInProbe = touch.location(in: probe).x

        if state == .possible {
            let now = touch.location(in: nil)
            let start = startInWindow ?? now
            switch SegmentedControlLogic.evaluateSlideStart(
                dx: Double(now.x - start.x),
                dy: Double(now.y - start.y)
            ) {
            case .begin:
                state = .began
            case .fail:
                state = .failed
            case .undecided:
                break
            }
        } else if state == .began || state == .changed {
            state = .changed
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        if let probe = evaluator {
            currentXInProbe = touch.location(in: probe).x
        }
        if state == .began || state == .changed {
            state = .ended
        } else {
            state = .failed
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        if state == .began || state == .changed {
            state = .cancelled
        } else {
            state = .failed
        }
    }

    override func reset() {
        super.reset()
        trackedTouch = nil
        startInWindow = nil
        initialXInProbe = 0
        currentXInProbe = 0
        evaluator?.resetCompetingGestures()
    }
}

private struct NFSegmentGestureProbe: UIViewRepresentable {
    let isEnabled: Bool
    let slots: [SegmentSlot]
    let rects: [Int: CGRect]
    let selectedIndex: Int?
    let onBegin: (CGFloat, CGFloat, Int?) -> Void
    let onMove: (CGFloat, Int?) -> Void
    let onEnd: (Int?) -> Void

    func makeUIView(context: Context) -> NFSegmentProbeView {
        let view = NFSegmentProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: NFSegmentProbeView, context: Context) {
        uiView.update(
            isEnabled: isEnabled,
            slots: slots,
            rects: rects,
            selectedIndex: selectedIndex,
            onBegin: onBegin,
            onMove: onMove,
            onEnd: onEnd
        )
    }

    static func dismantleUIView(_ uiView: NFSegmentProbeView, coordinator: ()) {
        uiView.teardown()
    }
}

/// 避免 `CADisplayLink` 强引用 `NFSegmentProbeView` 的弱代理。
@MainActor
private final class NFDisplayLinkProxy: NSObject {
    weak var target: NFSegmentProbeView?

    init(target: NFSegmentProbeView) {
        self.target = target
    }

    @objc func tick(_ link: CADisplayLink) {
        target?.handleAutoScrollTick(link)
    }
}

final class NFSegmentProbeView: UIView, UIGestureRecognizerDelegate {
    private var interactionEnabled = true
    private var slots: [SegmentSlot] = []
    private var dragSlots: [SegmentSlot] = []
    private var rects: [Int: CGRect] = [:]
    private var selectedIndex: Int? = nil
    private var onBegin: ((CGFloat, CGFloat, Int?) -> Void)?
    private var onMove: ((CGFloat, Int?) -> Void)?
    private var onEnd: ((Int?) -> Void)?

    private weak var host: UIView?
    private weak var nearestScrollView: UIScrollView?
    private var recognizer: NFSegmentSlideGestureRecognizer?
    private let competingGestures = NFCompetingGestureTracker()
    private var hasActiveSlide = false
    private var dragHoveredIndex: Int? = nil
    private var haptics: UISelectionFeedbackGenerator?
    private var displayLink: CADisplayLink?
    private var lastDisplayTimestamp: CFTimeInterval = 0

    func resetCompetingGestures() {
        competingGestures.reset()
    }

    func update(
        isEnabled: Bool,
        slots: [SegmentSlot],
        rects: [Int: CGRect],
        selectedIndex: Int?,
        onBegin: @escaping (CGFloat, CGFloat, Int?) -> Void,
        onMove: @escaping (CGFloat, Int?) -> Void,
        onEnd: @escaping (Int?) -> Void
    ) {
        self.interactionEnabled = isEnabled
        self.slots = slots
        self.rects = rects
        self.selectedIndex = selectedIndex
        self.onBegin = onBegin
        self.onMove = onMove
        self.onEnd = onEnd
        if window != nil {
            if isEnabled {
                DrawerSwipeExclusionRegistry.shared.register(self)
            } else {
                DrawerSwipeExclusionRegistry.shared.unregister(self)
            }
            if recognizer == nil {
                attach()
            }
        }
        recognizer?.isEnabled = isEnabled
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            teardown()
        } else {
            if interactionEnabled {
                DrawerSwipeExclusionRegistry.shared.register(self)
            } else {
                DrawerSwipeExclusionRegistry.shared.unregister(self)
            }
            attach()
            Task { @MainActor [weak self] in
                self?.attach()
            }
        }
    }

    private func attach() {
        guard window != nil else { return }
        var scroll: UIScrollView?
        var vcRoot: UIView?
        var top: UIView?
        var current = superview
        while let view = current, !(view is UIWindow) {
            if scroll == nil, let found = view as? UIScrollView, !(found is UITextView) {
                scroll = found
            }
            if vcRoot == nil, view.next is UIViewController {
                // 停在所在标签页 / 面板自己的 UIViewController.view，不跨到外层覆盖抽屉或 NFOverlayStack 上。
                vcRoot = view
                break
            }
            top = view
            current = view.superview
        }
        guard let target = scroll ?? vcRoot ?? top else { return }
        if host === target, recognizer != nil {
            nearestScrollView = scroll
            recognizer?.isEnabled = interactionEnabled
            return
        }
        detachRecognizer()
        let slide = NFSegmentSlideGestureRecognizer(target: self, action: #selector(handleSlide(_:)))
        slide.evaluator = self
        slide.delegate = self
        slide.cancelsTouchesInView = true
        slide.delaysTouchesBegan = false
        slide.delaysTouchesEnded = false
        slide.isEnabled = interactionEnabled
        target.addGestureRecognizer(slide)
        host = target
        nearestScrollView = scroll
        recognizer = slide
    }

    func teardown() {
        DrawerSwipeExclusionRegistry.shared.unregister(self)
        detachRecognizer()
    }

    private func detachRecognizer() {
        if hasActiveSlide {
            endSlideSession(commitFinalX: nil)
        }
        if let recognizer {
            recognizer.view?.removeGestureRecognizer(recognizer)
        }
        recognizer = nil
        host = nil
        nearestScrollView = nil
    }

    private var horizontalScrollView: UIScrollView? {
        guard let sv = nearestScrollView, sv.isScrollEnabled else { return nil }
        let inset = sv.adjustedContentInset
        let overflow = sv.contentSize.width + inset.left + inset.right - sv.bounds.width
        return overflow > DrawerSwipeLogic.horizontalOverflowTolerance ? sv : nil
    }

    // MARK: - UIGestureRecognizerDelegate

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer === self.recognizer else { return true }
        guard interactionEnabled, slots.count > 1, !ReorderDragSession.isActive else { return false }
        if let host, let touchView = touch.view, !touchView.isDescendant(of: host) {
            return false
        }
        if let ownerVC = DrawerSwipeExclusionRegistry.nearestViewControllerView(of: self)?.next as? UIViewController,
           let presented = ownerVC.presentedViewController,
           !presented.isBeingDismissed {
            return false
        }
        guard DrawerSwipeExclusionRegistry.isVisiblyHit(self, by: touch) else { return false }
        let x = Double(touch.location(in: self).x)
        let isScrollable = horizontalScrollView != nil
        return SegmentedControlLogic.canBeginSlide(
            touchX: x,
            slots: slots,
            selectedIndex: selectedIndex,
            isScrollable: isScrollable
        )
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        guard gestureRecognizer.state == .possible else { return false }
        return competingGestures.shouldAllowSimultaneous(with: otherGestureRecognizer)
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        // 拖选中滑块时压过自身横向滚动、父级纵向滚动、工作区分页手势与抽屉拉出手势。
        if otherGestureRecognizer is DrawerOpenPanGestureRecognizer { return true }
        if otherGestureRecognizer is WorkspacePagerPanGestureRecognizer { return true }
        if let scrollView = otherGestureRecognizer.view as? UIScrollView,
           otherGestureRecognizer === scrollView.panGestureRecognizer,
           !(scrollView is UITextView) {
            return true
        }
        return false
    }

    // MARK: - 拖动生命周期

    @objc private func handleSlide(_ gesture: NFSegmentSlideGestureRecognizer) {
        switch gesture.state {
        case .began:
            guard !hasActiveSlide else { return }
            competingGestures.cancelCompetingRecognizers()
            hasActiveSlide = true
            dragSlots = slots
            DrawerSwipeExclusionRegistry.shared.activeSlideCount += 1
            let generator = UISelectionFeedbackGenerator()
            generator.prepare()
            haptics = generator
            dragHoveredIndex = selectedIndex

            let grab = SegmentedControlLogic.grabOffset(
                startX: Double(gesture.initialXInProbe),
                slots: dragSlots,
                selectedIndex: selectedIndex
            )
            updateHover(at: gesture.currentXInProbe)
            onBegin?(gesture.currentXInProbe, CGFloat(grab), dragHoveredIndex)
            if horizontalScrollView != nil {
                startAutoScroll()
            }
        case .changed:
            guard hasActiveSlide else { return }
            updateHover(at: gesture.currentXInProbe)
            onMove?(gesture.currentXInProbe, dragHoveredIndex)
        case .ended:
            guard hasActiveSlide else { return }
            endSlideSession(commitFinalX: gesture.currentXInProbe)
        case .cancelled, .failed:
            guard hasActiveSlide else { return }
            endSlideSession(commitFinalX: nil)
        default:
            break
        }
    }

    private func updateHover(at x: CGFloat) {
        let activeSlots = dragSlots.isEmpty ? slots : dragSlots
        guard let hit = SegmentedControlLogic.segmentIndex(at: Double(x), slots: activeSlots),
              hit != dragHoveredIndex
        else { return }
        dragHoveredIndex = hit
        haptics?.selectionChanged()
        haptics?.prepare()
    }

    private func endSlideSession(commitFinalX: CGFloat?) {
        stopAutoScroll()
        if let finalX = commitFinalX {
            updateHover(at: finalX)
        }
        let committedIndex = (commitFinalX != nil) ? dragHoveredIndex : nil
        hasActiveSlide = false
        dragHoveredIndex = nil
        dragSlots = []
        haptics = nil
        DrawerSwipeExclusionRegistry.shared.activeSlideCount = max(
            0,
            DrawerSwipeExclusionRegistry.shared.activeSlideCount - 1
        )
        onEnd?(committedIndex)

        // 放手后若最终选中项贴在可滚动胶囊边缘外，平缓滚入视野。
        if let committedIndex,
           let sv = horizontalScrollView,
           let rect = rects[committedIndex] {
            let rectInScroll = convert(rect, to: sv).insetBy(dx: -8, dy: 0)
            sv.scrollRectToVisible(rectInScroll, animated: !UIAccessibility.isReduceMotionEnabled)
        }
    }

    // MARK: - 可滚动胶囊边缘自动跟滚

    private func startAutoScroll() {
        stopAutoScroll()
        lastDisplayTimestamp = 0
        let proxy = NFDisplayLinkProxy(target: self)
        let link = CADisplayLink(target: proxy, selector: #selector(NFDisplayLinkProxy.tick(_:)))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stopAutoScroll() {
        displayLink?.invalidate()
        displayLink = nil
        lastDisplayTimestamp = 0
    }

    fileprivate func handleAutoScrollTick(_ link: CADisplayLink) {
        guard hasActiveSlide,
              let sv = horizontalScrollView,
              let touch = recognizer?.trackedTouch
        else {
            stopAutoScroll()
            return
        }
        let now = link.timestamp
        defer { lastDisplayTimestamp = now }
        guard lastDisplayTimestamp > 0 else { return }
        let dt = min(0.05, max(0, now - lastDisplayTimestamp))
        guard dt > 0 else { return }

        let viewportX = touch.location(in: sv).x - sv.bounds.origin.x
        let velocity = SegmentedControlLogic.autoScrollVelocity(
            viewportX: Double(viewportX),
            viewportWidth: Double(sv.bounds.width)
        )
        guard velocity != 0 else { return }

        let inset = sv.adjustedContentInset
        let minOffsetX = -inset.left
        let maxOffsetX = max(minOffsetX, sv.contentSize.width + inset.right - sv.bounds.width)
        let nextOffsetX = min(maxOffsetX, max(minOffsetX, sv.contentOffset.x + CGFloat(velocity * dt)))
        guard abs(nextOffsetX - sv.contentOffset.x) > 0.1 else { return }

        sv.setContentOffset(CGPoint(x: nextOffsetX, y: sv.contentOffset.y), animated: false)
        let updatedX = touch.location(in: self).x
        updateHover(at: updatedX)
        onMove?(updatedX, dragHoveredIndex)
    }
}
