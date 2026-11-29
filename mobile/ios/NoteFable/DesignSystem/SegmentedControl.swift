import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// 共享的按住滑动分段控件（工作区类型筛选胶囊、搜索标签胶囊、设置外观开关共用）。
//
// 行为约定：
// - 放得下（不横向滚动）：按住胶囊内任意位置横向拖动即可滑选，滑块实时跟随手指并在跨项时触发一次选择触感；松手停在手指所在项。点按与读屏按钮行为不变。
// - 放不下（处于可横向滚动的 ScrollView 中）：普通拖动照常横向滚动胶囊；从当前选中滑块上起手拖动则滑选，拖到可视区左右边缘时自动滚动并保持选中项可见。
// - 外观：静止态保持各控件原有样式；拖动中在 iOS 26+ 原生 Liquid Glass 路径下经 `nfSegmentLens` 呈现交互式透明玻璃镜片微微浮起效果，毛玻璃与实色路径维持原貌。
// - 防冲突：自身登记进 `DrawerSwipeExclusionRegistry`，并要求抽屉手势让路，从分段胶囊起手的拖动绝不会拉出侧栏。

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
    private let itemIdentifier: ((Item) -> String)?
    private let onDragStateChange: ((Bool) -> Void)?
    private let onSelect: (Item) -> Void
    private let thumb: (Item, Bool) -> Thumb
    private let label: (Item, Bool) -> SegmentLabel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.isEnabled) private var isEnabled
    @State private var dragX: CGFloat? = nil
    @State private var dragGrabOffset: CGFloat = 0
    @State private var lastDragEnd: Date? = nil

    init(
        items: [Item],
        selection: Item,
        spacing: CGFloat = 2,
        padding: CGFloat = 4,
        thumbShape: ThumbShape,
        pressCornerRadius: CGFloat,
        pressScale: CGFloat = 0.98,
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
        self.itemIdentifier = itemIdentifier
        self.onDragStateChange = onDragStateChange
        self.onSelect = onSelect
        self.thumb = thumb
        self.label = label
    }

    private var isDragging: Bool { dragX != nil }

    var body: some View {
        let selectedIndex = items.firstIndex(of: selection)
        HStack(spacing: spacing) {
            ForEach(Array(items.enumerated()), id: \.offset) { index, item in
                let selected = item == selection
                Button {
                    guard !swallowsTap() else { return }
                    Haptics.selection()
                    onSelect(item)
                } label: {
                    label(item, selected)
                }
                .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: pressCornerRadius, scale: pressScale))
                .accessibilityAddTraits(selected ? .isSelected : [])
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
                        thumb(selection, isDragging)
                            .nfSegmentLens(active: isDragging, in: thumbShape, reduceMotion: reduceMotion)
                            .frame(width: thumbRect.width, height: thumbRect.height)
                            .offset(x: thumbRect.minX, y: thumbRect.minY)
                            .animation(
                                isDragging ? nil : NFMotion.unlessReduced(NFMotion.spring(0.28), reduceMotion),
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
                        isEnabled: isEnabled && items.count > 1,
                        slots: slots,
                        rects: rects,
                        selectedIndex: selectedIndex,
                        onBegin: { x, grab in
                            dragGrabOffset = grab
                            dragX = x
                            onDragStateChange?(true)
                        },
                        onMove: { x in
                            dragX = x
                        },
                        onSelectIndex: { index in
                            guard index >= 0, index < items.count else { return }
                            onSelect(items[index])
                        },
                        onEnd: {
                            lastDragEnd = Date()
                            dragX = nil
                            dragGrabOffset = 0
                            onDragStateChange?(false)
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
        guard let dragX,
              let span = SegmentedControlLogic.thumbSpan(
                  at: Double(dragX),
                  grabOffset: Double(dragGrabOffset),
                  slots: slots
              )
        else {
            return selectedRect
        }
        return CGRect(
            x: CGFloat(span.minX),
            y: selectedRect.minY,
            width: CGFloat(span.width),
            height: selectedRect.height
        )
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

/// 轻量自定义手势识别器：6pt 横移即刻起滑（比系统 10pt pan 更跟手），纵移占优立即失败让给纵向滚动，
/// 未达阈值松手时失败，不阻挡或延迟底层 SwiftUI `Button` 的点按。
final class NFSegmentSlideGestureRecognizer: UIGestureRecognizer {
    weak var evaluator: NFSegmentProbeView?
    private(set) var trackedTouch: UITouch?
    private var startInWindow: CGPoint?
    private(set) var initialXInProbe: CGFloat = 0
    private(set) var currentXInProbe: CGFloat = 0

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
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
        #if DEBUG
        NFGestureDebugLog.write("SlideGR.touchesBegan win=(\(Int(startInWindow?.x ?? 0)),\(Int(startInWindow?.y ?? 0))) x=\(Int(x)) state=\(state.rawValue)")
        #endif
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let touch = trackedTouch, touches.contains(touch), let probe = evaluator else { return }
        currentXInProbe = touch.location(in: probe).x

        if state == .possible {
            let now = touch.location(in: nil)
            let start = startInWindow ?? now
            let decision = SegmentedControlLogic.evaluateSlideStart(
                dx: Double(now.x - start.x),
                dy: Double(now.y - start.y)
            )
            #if DEBUG
            NFGestureDebugLog.write("SlideGR.touchesMoved(possible) dx=\(Int(now.x - start.x)) dy=\(Int(now.y - start.y)) -> \(decision)")
            #endif
            switch decision {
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
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        if let probe = evaluator {
            currentXInProbe = touch.location(in: probe).x
        }
        #if DEBUG
        NFGestureDebugLog.write("SlideGR.touchesEnded prevState=\(state.rawValue) x=\(Int(currentXInProbe))")
        #endif
        if state == .began || state == .changed {
            state = .ended
        } else {
            state = .failed
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        #if DEBUG
        NFGestureDebugLog.write("SlideGR.touchesCancelled prevState=\(state.rawValue)")
        #endif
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
    }
}

private struct NFSegmentGestureProbe: UIViewRepresentable {
    let isEnabled: Bool
    let slots: [SegmentSlot]
    let rects: [Int: CGRect]
    let selectedIndex: Int?
    let onBegin: (CGFloat, CGFloat) -> Void
    let onMove: (CGFloat) -> Void
    let onSelectIndex: (Int) -> Void
    let onEnd: () -> Void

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
            onSelectIndex: onSelectIndex,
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
    private var rects: [Int: CGRect] = [:]
    private var selectedIndex: Int? = nil
    private var onBegin: ((CGFloat, CGFloat) -> Void)?
    private var onMove: ((CGFloat) -> Void)?
    private var onSelectIndex: ((Int) -> Void)?
    private var onEnd: (() -> Void)?

    private weak var host: UIView?
    private weak var nearestScrollView: UIScrollView?
    private var recognizer: NFSegmentSlideGestureRecognizer?
    private var hasActiveSlide = false
    private var dragSelectedIndex: Int? = nil
    private var haptics: UISelectionFeedbackGenerator?
    private var displayLink: CADisplayLink?
    private var lastDisplayTimestamp: CFTimeInterval = 0

    func update(
        isEnabled: Bool,
        slots: [SegmentSlot],
        rects: [Int: CGRect],
        selectedIndex: Int?,
        onBegin: @escaping (CGFloat, CGFloat) -> Void,
        onMove: @escaping (CGFloat) -> Void,
        onSelectIndex: @escaping (Int) -> Void,
        onEnd: @escaping () -> Void
    ) {
        self.interactionEnabled = isEnabled
        self.slots = slots
        self.rects = rects
        self.selectedIndex = selectedIndex
        self.onBegin = onBegin
        self.onMove = onMove
        self.onSelectIndex = onSelectIndex
        self.onEnd = onEnd
        if window != nil, recognizer == nil {
            attach()
        }
        recognizer?.isEnabled = isEnabled
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            teardown()
        } else {
            DrawerSwipeExclusionRegistry.shared.register(self)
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
        #if DEBUG
        let targetKind = scroll != nil ? "scroll" : (vcRoot != nil ? "vcRoot" : "top")
        let grs = (target.gestureRecognizers ?? []).map { String(describing: type(of: $0)) }.joined(separator: ",")
        NFGestureDebugLog.write("SegmentProbe.attach targetKind=\(targetKind) target=\(type(of: target)) slots=\(slots.count) probeBounds=\(bounds) grs=[\(grs)] chain=\(NFGestureDebugLog.chain(of: self))")
        #endif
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
        guard interactionEnabled, slots.count > 1, !ReorderDragSession.isActive else {
            #if DEBUG
            NFGestureDebugLog.write("SegmentProbe.shouldReceive=false gate en=\(interactionEnabled) slots=\(slots.count) reorder=\(ReorderDragSession.isActive)")
            #endif
            return false
        }
        if let host, let touchView = touch.view, !touchView.isDescendant(of: host) {
            #if DEBUG
            NFGestureDebugLog.write("SegmentProbe.shouldReceive=false !isDescendant touchView=\(NFGestureDebugLog.chain(of: touchView))")
            #endif
            return false
        }
        if let ownerVC = DrawerSwipeExclusionRegistry.nearestViewControllerView(of: self)?.next as? UIViewController,
           let presented = ownerVC.presentedViewController,
           !presented.isBeingDismissed {
            #if DEBUG
            NFGestureDebugLog.write("SegmentProbe.shouldReceive=false presentedVC=\(type(of: presented))")
            #endif
            return false
        }
        guard DrawerSwipeExclusionRegistry.isVisiblyHit(self, by: touch) else {
            #if DEBUG
            NFGestureDebugLog.write("SegmentProbe.shouldReceive=false !isVisiblyHit winPt=\(touch.location(in: nil)) localPt=\(touch.location(in: self)) bounds=\(bounds)")
            #endif
            return false
        }
        let x = Double(touch.location(in: self).x)
        let isScrollable = horizontalScrollView != nil
        let allowed = SegmentedControlLogic.canBeginSlide(
            touchX: x,
            slots: slots,
            selectedIndex: selectedIndex,
            isScrollable: isScrollable
        )
        #if DEBUG
        NFGestureDebugLog.write("SegmentProbe.shouldReceive=\(allowed) x=\(Int(x)) selected=\(String(describing: selectedIndex)) isScrollable=\(isScrollable) slots=\(slots.map { "\($0.index):[\(Int($0.minX))..\(Int($0.maxX))]" }.joined(separator: ","))")
        #endif
        return allowed
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        // 拖选中滑块时压过自身横向滚动与父级纵向滚动；同时也优先于抽屉拉出手势。
        if otherGestureRecognizer is DrawerOpenPanGestureRecognizer { return true }
        if let scrollView = otherGestureRecognizer.view as? UIScrollView,
           otherGestureRecognizer === scrollView.panGestureRecognizer,
           !(scrollView is UITextView) {
            return true
        }
        return false
    }

    // MARK: - 拖动生命周期

    @objc private func handleSlide(_ gesture: NFSegmentSlideGestureRecognizer) {
        #if DEBUG
        NFGestureDebugLog.write("SegmentProbe.handleSlide state=\(gesture.state.rawValue) hasActive=\(hasActiveSlide) x=\(Int(gesture.currentXInProbe))")
        #endif
        switch gesture.state {
        case .began:
            guard !hasActiveSlide else { return }
            hasActiveSlide = true
            DrawerSwipeExclusionRegistry.shared.activeSlideCount += 1
            let generator = UISelectionFeedbackGenerator()
            generator.prepare()
            haptics = generator
            dragSelectedIndex = selectedIndex

            let grab = SegmentedControlLogic.grabOffset(
                startX: Double(gesture.initialXInProbe),
                slots: slots,
                selectedIndex: selectedIndex
            )
            onBegin?(gesture.currentXInProbe, CGFloat(grab))
            updateSelection(at: gesture.currentXInProbe)
            if horizontalScrollView != nil {
                startAutoScroll()
            }
        case .changed:
            guard hasActiveSlide else { return }
            onMove?(gesture.currentXInProbe)
            updateSelection(at: gesture.currentXInProbe)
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

    private func updateSelection(at x: CGFloat) {
        guard let hit = SegmentedControlLogic.segmentIndex(at: Double(x), slots: slots),
              hit != dragSelectedIndex
        else { return }
        dragSelectedIndex = hit
        haptics?.selectionChanged()
        haptics?.prepare()
        onSelectIndex?(hit)
    }

    private func endSlideSession(commitFinalX: CGFloat?) {
        stopAutoScroll()
        if let finalX = commitFinalX {
            updateSelection(at: finalX)
        }
        let finalIndex = dragSelectedIndex
        hasActiveSlide = false
        dragSelectedIndex = nil
        haptics = nil
        DrawerSwipeExclusionRegistry.shared.activeSlideCount = max(
            0,
            DrawerSwipeExclusionRegistry.shared.activeSlideCount - 1
        )
        onEnd?()

        // 放手后若最终选中项贴在可滚动胶囊边缘外，平缓滚入视野。
        if commitFinalX != nil,
           let sv = horizontalScrollView,
           let finalIndex,
           let rect = rects[finalIndex] {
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
        onMove?(updatedX)
        updateSelection(at: updatedX)
    }
}
