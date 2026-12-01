import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit

// 全局统一右滑返回手势（RTL 自动镜像为左滑）的 UIKit 桥接与水平手势排除修饰符。
//
// 为什么采用 UIKit `UIPanGestureRecognizer` 而不是 `UIScreenEdgePanGestureRecognizer` 或 SwiftUI `DragGesture`：
// 1. `UIScreenEdgePanGestureRecognizer` 只在物理屏幕最外侧 ~13pt 生效：戴手机壳或单手拇指稍偏里就频繁失灵，
//    且在 iPad / 展开态 iPhone Duo 常驻侧栏分屏时详情栏并不贴屏幕物理边，根本无法触发；
// 2. 与 `DrawerSwipeGesture` / `WorkspacePagerGesture` 共享同一套 UIKit 早期 6pt 纵移失败机制与
//    `NFCompetingGestureTracker`，既保证纵向 `UIScrollView` / `WKWebView` 零延迟滚动、列表行零延迟点按，
//    又能精确检查 `touch.view` 祖先链里的横向滚动区、输入框、文本选区、滑块 / 开关、系统底栏与弹出层。

/// 专用于右滑返回的 `UIPanGestureRecognizer` 子类：
/// 在 `.possible` 阶段按 `SwipeBackLogic.evaluateStart` 提前判失败（纵向或反方向超过 6pt 立即失败），
/// 让等待它的纵向 `UIScrollView` 几乎无感立即起滚。
final class SwipeBackPanGestureRecognizer: UIPanGestureRecognizer {
    weak var evaluator: SwipeBackProbeView?
    private var startInHost: CGPoint?
    /// 从触摸落下起在静止宿主坐标系里的真实累计位移：
    /// 避开 UIKit 滞后阈值扣减导致 `translation(in:)` 过小，也避免被移动中的视图自身坐标系干扰。
    private(set) var rawDeltaInHost: CGPoint?

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if touches.count > 1 || (event.allTouches?.count ?? 0) > 1 {
            if state == .possible { state = .failed }
            return
        }
        if state == .possible, let touch = touches.first, let target = view {
            startInHost = touch.location(in: target)
            rawDeltaInHost = .zero
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        if state == .possible, let start = startInHost, let target = view, let probe = evaluator, let touch = touches.first {
            let current = touch.location(in: target)
            let delta = CGPoint(x: current.x - start.x, y: current.y - start.y)
            rawDeltaInHost = delta
            let decision = SwipeBackLogic.evaluateStart(
                dx: Double(delta.x),
                dy: Double(delta.y),
                mode: probe.mode,
                rtl: probe.rtl
            )
            if decision == .fail {
                state = .failed
                return
            }
        }
        super.touchesMoved(touches, with: event)
    }

    override func reset() {
        super.reset()
        startInHost = nil
        rawDeltaInHost = nil
        evaluator?.resetCompetingGestures()
    }
}

/// 挂在静止容器（不要放进被 `.offset(x:)` 推移的子视图内部）的背景里：零显示、不拦触摸，
/// 把 `SwipeBackPanGestureRecognizer` 装到当前视图控制器宿主视图上，并按本容器的真实边界与模式上报返回拖动。
struct SwipeBackGestureProbe: UIViewRepresentable {
    let mode: SwipeBackMode
    let rtl: Bool
    /// 是否要求 `WKWebView` 内部纵向 `UIScrollView` 等待本手势（编辑页和网页向导为 true，原生列表为 false）。
    let allowWebViewScrollWait: Bool
    /// 是否主动避让原生 `UITextField` / 可编辑 `UITextView`（设置页、登录验证码页为 true）。
    let ignoreTextInputs: Bool
    /// 外层存在阻塞状态（如弹窗遮挡、正在滑出退场）时为 false。
    let isIdle: Bool
    let onBegan: () -> Void
    let onChanged: (_ inwardTranslation: CGFloat, _ beganOffset: CGFloat, _ containerWidth: CGFloat) -> Void
    let onEnded: (_ inwardTranslation: CGFloat, _ inwardVelocity: CGFloat, _ containerWidth: CGFloat) -> Void
    let onCancelled: () -> Void

    init(
        mode: SwipeBackMode,
        rtl: Bool,
        allowWebViewScrollWait: Bool = false,
        ignoreTextInputs: Bool = true,
        isIdle: Bool = true,
        onBegan: @escaping () -> Void = {},
        onChanged: @escaping (_ inwardTranslation: CGFloat, _ beganOffset: CGFloat, _ containerWidth: CGFloat) -> Void = { _, _, _ in },
        onEnded: @escaping (_ inwardTranslation: CGFloat, _ inwardVelocity: CGFloat, _ containerWidth: CGFloat) -> Void,
        onCancelled: @escaping () -> Void = {}
    ) {
        self.mode = mode
        self.rtl = rtl
        self.allowWebViewScrollWait = allowWebViewScrollWait
        self.ignoreTextInputs = ignoreTextInputs
        self.isIdle = isIdle
        self.onBegan = onBegan
        self.onChanged = onChanged
        self.onEnded = onEnded
        self.onCancelled = onCancelled
    }

    func makeUIView(context: Context) -> SwipeBackProbeView {
        let view = SwipeBackProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: SwipeBackProbeView, context: Context) {
        uiView.update(
            mode: mode,
            rtl: rtl,
            allowWebViewScrollWait: allowWebViewScrollWait,
            ignoreTextInputs: ignoreTextInputs,
            isIdle: isIdle,
            onBegan: onBegan,
            onChanged: onChanged,
            onEnded: onEnded,
            onCancelled: onCancelled
        )
    }

    static func dismantleUIView(_ uiView: SwipeBackProbeView, coordinator: ()) {
        uiView.detach()
    }
}

final class SwipeBackProbeView: UIView, UIGestureRecognizerDelegate {
    var mode: SwipeBackMode = .disabled
    var rtl = false
    var allowWebViewScrollWait = false
    var ignoreTextInputs = true
    var isIdle = true
    var onBegan: (() -> Void)?
    var onChanged: ((CGFloat, CGFloat, CGFloat) -> Void)?
    var onEnded: ((CGFloat, CGFloat, CGFloat) -> Void)?
    var onCancelled: (() -> Void)?

    private weak var host: UIView?
    private var recognizer: SwipeBackPanGestureRecognizer?
    private let competingGestures = NFCompetingGestureTracker()
    private var activeDrag = false
    private var beganInwardOffset: CGFloat = 0

    func resetCompetingGestures() {
        competingGestures.reset()
    }

    func update(
        mode: SwipeBackMode,
        rtl: Bool,
        allowWebViewScrollWait: Bool,
        ignoreTextInputs: Bool,
        isIdle: Bool,
        onBegan: @escaping () -> Void,
        onChanged: @escaping (CGFloat, CGFloat, CGFloat) -> Void,
        onEnded: @escaping (CGFloat, CGFloat, CGFloat) -> Void,
        onCancelled: @escaping () -> Void
    ) {
        self.mode = mode
        self.rtl = rtl
        self.allowWebViewScrollWait = allowWebViewScrollWait
        self.ignoreTextInputs = ignoreTextInputs
        self.isIdle = isIdle
        self.onBegan = onBegan
        self.onChanged = onChanged
        self.onEnded = onEnded
        self.onCancelled = onCancelled
        if window != nil, recognizer == nil {
            attach()
        }
        recognizer?.isEnabled = (mode != .disabled)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            detach()
        } else {
            attach()
            Task { @MainActor [weak self] in
                self?.attach()
            }
        }
    }

    private func attach() {
        guard window != nil else { return }
        let target: UIView? = DrawerSwipeExclusionRegistry.nearestViewControllerView(of: self) ?? {
            var top: UIView?
            var current = superview
            while let view = current, !(view is UIWindow) {
                top = view
                current = view.superview
            }
            return top
        }()
        guard let target else { return }
        if host === target, recognizer != nil {
            recognizer?.isEnabled = (mode != .disabled)
            return
        }
        detach()
        let pan = SwipeBackPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        pan.evaluator = self
        pan.delegate = self
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
        pan.isEnabled = (mode != .disabled)
        target.addGestureRecognizer(pan)
        host = target
        recognizer = pan
    }

    func detach() {
        if activeDrag {
            activeDrag = false
            onCancelled?()
        }
        if let recognizer {
            recognizer.view?.removeGestureRecognizer(recognizer)
        }
        recognizer = nil
        host = nil
    }

    // MARK: - UIGestureRecognizerDelegate

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard gestureRecognizer === self.recognizer else { return true }
        guard window != nil, let host else { return false }
        guard mode != .disabled, isIdle else { return false }
        guard !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else { return false }

        let rootVC = rootViewController(from: host)
        if let rootVC, hasActiveModalPresentation(in: rootVC) {
            return false
        }
        if DrawerSwipeExclusionRegistry.shared.contains(touch) {
            return false
        }
        // 只接收真正落在本容器可见区域内的触摸（宽屏分栏下自然排除另一栏，且坐标相对本容器行首计算）。
        guard DrawerSwipeExclusionRegistry.isVisiblyHit(self, by: touch) else {
            return false
        }

        let point = touch.location(in: self)
        guard SwipeBackLogic.canStartTouch(
            mode: mode,
            startX: Double(point.x),
            containerWidth: Double(bounds.width),
            rtl: rtl,
            excluded: false
        ) else {
            return false
        }

        // 检查命中视图的祖先链：保护系统控件、文本选区手柄、输入框选区与横向滚动区。
        var node: UIView? = touch.view
        while let current = node, current !== host {
            if current is UITabBar || current is UISlider
                || current is UISwitch || current is UISegmentedControl || current is UIDatePicker {
                return false
            }
            let viewType = String(describing: type(of: current))
            if viewType.contains("SelectionHandle") || viewType.contains("Grabber") {
                return false
            }
            if ignoreTextInputs {
                if let field = current as? UITextField {
                    if case .fullWidth = mode { return false }
                    if field.isFirstResponder { return false }
                }
                if let textView = current as? UITextView {
                    if textView.isEditable || textView.selectedRange.length > 0 {
                        return false
                    }
                }
            }
            if let scrollView = current as? UIScrollView, !(current is UITextView) {
                let inset = scrollView.adjustedContentInset
                let isHorizontal = DrawerSwipeLogic.isHorizontalScrollView(
                    scrollEnabled: scrollView.isScrollEnabled,
                    alwaysBounceHorizontal: scrollView.alwaysBounceHorizontal,
                    contentWidth: Double(scrollView.contentSize.width),
                    boundsWidth: Double(scrollView.bounds.width),
                    horizontalInset: Double(inset.left + inset.right)
                )
                if isHorizontal {
                    if scrollView.isDecelerating {
                        return false
                    }
                    if case .leadingEdge = mode, isInsideWebView(scrollView) {
                        let minOffset = -Double(inset.left)
                        let maxOffset = max(minOffset, Double(scrollView.contentSize.width) - Double(scrollView.bounds.width) + Double(inset.right))
                        if SwipeBackLogic.horizontalScrollCanRetreat(
                            contentOffsetX: Double(scrollView.contentOffset.x),
                            minOffsetX: minOffset,
                            maxOffsetX: maxOffset,
                            rtl: rtl
                        ) {
                            return false
                        }
                    } else {
                        return false
                    }
                } else if case .fullWidth = mode, scrollView.isDecelerating {
                    // 整屏返回模式下尊重纵向惯性滚动停顿；行首边缘返回不因长文惯性滚动被挡掉。
                    return false
                }
            }
            node = current.superview
        }

        return true
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === self.recognizer else {
            return super.gestureRecognizerShouldBegin(gestureRecognizer)
        }
        guard let pan = gestureRecognizer as? SwipeBackPanGestureRecognizer, let host else { return false }
        guard mode != .disabled, isIdle, !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else {
            return false
        }
        let delta = pan.rawDeltaInHost ?? pan.translation(in: host)
        let velocity = pan.velocity(in: host)
        return SwipeBackLogic.shouldBeginOnPan(
            dx: Double(delta.x),
            dy: Double(delta.y),
            velocityX: Double(velocity.x),
            velocityY: Double(velocity.y),
            mode: mode,
            rtl: rtl
        )
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        if gestureRecognizer.state == .possible {
            return competingGestures.shouldAllowSimultaneous(with: otherGestureRecognizer)
        }
        if gestureRecognizer.state == .began {
            competingGestures.cancelIfCompeting(otherGestureRecognizer)
        }
        return false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        if otherGestureRecognizer is NFSegmentSlideGestureRecognizer { return true }
        // 注意：不要对 WKContentView 的 Selection / Loupe 等常驻手势返回 true，它们在拖动期间不会提前失败，
        // 会把右滑返回死锁掉；笔记选中文本时的选区手柄保护已由 SwipeBackLogic.editorMode(hasTextSelection:) 收紧到 16pt 负责。
        if String(describing: type(of: otherGestureRecognizer)).contains("SwipeAction") { return true }
        return false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        if otherGestureRecognizer is DrawerOpenPanGestureRecognizer { return true }
        if otherGestureRecognizer is WorkspacePagerPanGestureRecognizer { return true }
        guard let scrollView = otherGestureRecognizer.view as? UIScrollView,
              otherGestureRecognizer === scrollView.panGestureRecognizer,
              !(scrollView is UITextView)
        else {
            return false
        }
        let inset = scrollView.adjustedContentInset
        let horizontal = DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: scrollView.isScrollEnabled,
            alwaysBounceHorizontal: scrollView.alwaysBounceHorizontal,
            contentWidth: Double(scrollView.contentSize.width),
            boundsWidth: Double(scrollView.bounds.width),
            horizontalInset: Double(inset.left + inset.right)
        )
        if horizontal {
            if case .leadingEdge = mode, isInsideWebView(scrollView) {
                let minOffset = -Double(inset.left)
                let maxOffset = max(minOffset, Double(scrollView.contentSize.width) - Double(scrollView.bounds.width) + Double(inset.right))
                return !SwipeBackLogic.horizontalScrollCanRetreat(
                    contentOffsetX: Double(scrollView.contentOffset.x),
                    minOffsetX: minOffset,
                    maxOffsetX: maxOffset,
                    rtl: rtl
                )
            }
            return false
        }
        if isInsideWebView(scrollView) {
            return allowWebViewScrollWait
        }
        return true
    }

    // MARK: - 动作

    @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
        guard let host else { return }
        switch pan.state {
        case .began:
            competingGestures.cancelCompetingRecognizers()
            let translation = pan.translation(in: host)
            beganInwardOffset = CGFloat(max(0, SwipeBackLogic.inward(Double(translation.x), rtl: rtl)))
            activeDrag = true
            onBegan?()
            onChanged?(beganInwardOffset, beganInwardOffset, bounds.width)
        case .changed:
            guard activeDrag else { return }
            let translation = pan.translation(in: host)
            let inward = CGFloat(SwipeBackLogic.inward(Double(translation.x), rtl: rtl))
            onChanged?(inward, beganInwardOffset, bounds.width)
        case .ended:
            guard activeDrag else { return }
            activeDrag = false
            let translation = pan.translation(in: host)
            let velocity = pan.velocity(in: host)
            let inward = CGFloat(SwipeBackLogic.inward(Double(translation.x), rtl: rtl))
            let inwardVel = CGFloat(SwipeBackLogic.inward(Double(velocity.x), rtl: rtl))
            onEnded?(inward, inwardVel, bounds.width)
        case .cancelled, .failed:
            guard activeDrag else { return }
            activeDrag = false
            onCancelled?()
        default:
            break
        }
    }

    // MARK: - 视图层级辅助

    private func isInsideWebView(_ view: UIView) -> Bool {
        var current: UIView? = view
        while let node = current {
            if node is WKWebView { return true }
            current = node.superview
        }
        return false
    }

    private func rootViewController(from view: UIView) -> UIViewController? {
        var responder: UIResponder? = view
        var highest: UIViewController?
        while let next = responder {
            if let vc = next as? UIViewController {
                highest = vc
            }
            responder = next.next
        }
        return highest ?? view.window?.rootViewController
    }

    private func hasActiveModalPresentation(in controller: UIViewController) -> Bool {
        if let presented = controller.presentedViewController, !presented.isBeingDismissed {
            return true
        }
        for child in controller.children {
            if hasActiveModalPresentation(in: child) { return true }
        }
        return false
    }
}

// MARK: - 水平手势排除修饰符

extension View {
    /// 将当前视图区域登记到 `DrawerSwipeExclusionRegistry`，使抽屉拉出、工作区分页与右滑返回手势在落点位于此区域时让路
    /// （例如底部横向格式编辑栏 `NoteEditBar`）。
    func nfExcludeFromHorizontalSwipe() -> some View {
        background {
            NFSwipeExclusionBridge()
        }
    }
}

private struct NFSwipeExclusionBridge: UIViewRepresentable {
    func makeUIView(context: Context) -> NFSwipeExclusionView {
        let view = NFSwipeExclusionView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: NFSwipeExclusionView, context: Context) {}

    static func dismantleUIView(_ uiView: NFSwipeExclusionView, coordinator: ()) {
        DrawerSwipeExclusionRegistry.shared.unregister(uiView)
    }
}

private final class NFSwipeExclusionView: UIView {
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil {
            DrawerSwipeExclusionRegistry.shared.register(self)
        } else {
            DrawerSwipeExclusionRegistry.shared.unregister(self)
        }
    }
}
