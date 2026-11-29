import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit

// 紧凑布局下“任意位置横向内滑打开侧栏抽屉”的 UIKit 手势桥接与排除注册表。
//
// 为什么用 UIKit `UIPanGestureRecognizer` 而不是 SwiftUI `.simultaneousGesture(DragGesture)`:
// 1. SwiftUI 的 `simultaneousGesture` 会和纵向 `UIScrollView` 同时生效，拖开抽屉时列表会跟着竖向抖动，
//    也不能在开始横向拖开时取消按钮按下态；
// 2. SwiftUI 无法直接查看 `touch.view` 祖先链里的横向 `UIScrollView`、`UITabBar`（iOS 26 液态玻璃底栏自带滑选）、
//    可编辑 `UITextView` / `UITextField` 或正在选字的 `SelectableText`，且 `TabView` 会截断 `PreferenceKey` 冒泡；
// 3. UIKit 的失败依赖（`shouldBeRequiredToFailBy` / `shouldRequireFailureOf`）可以让纵向 `UIScrollView` 在 6pt 纵移后
//    零延迟滚动，同时保证编辑页与推入页面的 `UIScreenEdgePanGestureRecognizer` 始终优先。

/// 登记不应触发抽屉拉出的视图区域（如玻璃分段胶囊），以及当前正在进行分段滑选的计数。
/// 和 `ReorderDragSession` 一样保持轻量无副作用；视图离开窗口时自动注销。
@MainActor
final class DrawerSwipeExclusionRegistry {
    static let shared = DrawerSwipeExclusionRegistry()

    private let views = NSHashTable<UIView>.weakObjects()
    /// 正在按住拖动某个分段控件的计数（大于 0 时抽屉手势让路）。
    var activeSlideCount = 0

    var isSlideActive: Bool { activeSlideCount > 0 }

    private init() {}

    func register(_ view: UIView) {
        views.add(view)
    }

    func unregister(_ view: UIView) {
        views.remove(view)
    }

    /// 触摸是否落在某个当前可见、未被裁切的排除视图内。
    func contains(_ touch: UITouch) -> Bool {
        for view in views.allObjects {
            if Self.isVisiblyHit(view, by: touch) {
                return true
            }
        }
        return false
    }

    /// 检查 `touch` 是否命中 `view` 且所有祖先可见、未在裁切框或滚动区遮挡安全区之外，
    /// 并确认 `touch.view` 属于同一 `UIViewController` 子树（防止非激活标签页或遮罩后面的视图误命中）。
    static func isVisiblyHit(_ view: UIView, by touch: UITouch, debugTag: String? = nil) -> Bool {
        guard let window = view.window, window === touch.window else {
            if let debugTag { NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=windowMismatch") }
            return false
        }
        guard view.bounds.width > 0, view.bounds.height > 0 else {
            if let debugTag { NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=zeroBounds bounds=\(view.bounds)") }
            return false
        }
        let local = touch.location(in: view)
        guard view.bounds.contains(local) else {
            if let debugTag { NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=outsideBounds local=\(local) bounds=\(view.bounds)") }
            return false
        }

        if let ownerRoot = nearestViewControllerView(of: view),
           let touchView = touch.view,
           !touchView.isDescendant(of: ownerRoot) {
            if let debugTag {
                NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=vcMismatch ownerRoot=\(type(of: ownerRoot)) touchView=\(type(of: touchView))")
            }
            return false
        }

        var current: UIView? = view
        while let node = current {
            if node.isHidden || node.alpha <= 0.01 {
                if let debugTag { NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=hidden node=\(type(of: node))") }
                return false
            }
            if let scrollView = node as? UIScrollView {
                // 滚到浮动顶栏 / 底栏安全区后面的内容不算可见命中，避免滚走后的控件挡住顶栏手势。
                let visible = scrollView.bounds.inset(by: scrollView.adjustedContentInset)
                if !visible.contains(touch.location(in: scrollView)) {
                    if let debugTag {
                        NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=scrollInset sv=\(type(of: scrollView)) pt=\(touch.location(in: scrollView)) visible=\(visible)")
                    }
                    return false
                }
            } else if node.clipsToBounds {
                if !node.bounds.contains(touch.location(in: node)) {
                    if let debugTag {
                        NFGestureDebugLog.log("\(debugTag) isVisiblyHit=false reason=clips node=\(type(of: node)) pt=\(touch.location(in: node)) bounds=\(node.bounds)")
                    }
                    return false
                }
            }
            current = node.superview
        }
        return true
    }

    /// 沿父视图向上找最近的 `UIViewController.view`（每个标签页各自的 `UIHostingController.view`）。
    static func nearestViewControllerView(of view: UIView) -> UIView? {
        var current: UIView? = view
        while let node = current {
            if node.next is UIViewController {
                return node
            }
            current = node.superview
        }
        return nil
    }
}

/// 侧栏抽屉专用的 `UIPanGestureRecognizer` 子类：
/// 在 `.possible` 阶段按 `DrawerSwipeLogic.evaluateStart` 提前判失败（纵向或向外超过 6pt 即刻失败），
/// 让等待它的纵向 `UIScrollView` 几乎无感立即起滚。
final class DrawerOpenPanGestureRecognizer: UIPanGestureRecognizer {
    weak var evaluator: DrawerOpenProbeView?
    private var startInProbe: CGPoint?
    private var moveLogCount = 0

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        if touches.count > 1 || (event.allTouches?.count ?? 0) > 1 {
            if state == .possible { state = .failed }
            return
        }
        if state == .possible, let touch = touches.first, let probe = evaluator {
            startInProbe = touch.location(in: probe)
            moveLogCount = 0
            NFGestureDebugLog.log("DRAWER touchesBegan state=\(state.rawValue) start=\(startInProbe!) mode=\(probe.mode)")
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        if state == .possible, let start = startInProbe, let probe = evaluator, let touch = touches.first {
            let current = touch.location(in: probe)
            let dx = Double(current.x - start.x)
            let dy = Double(current.y - start.y)
            let decision = DrawerSwipeLogic.evaluateStart(
                dx: dx,
                dy: dy,
                mode: probe.mode,
                rtl: probe.rtl
            )
            if moveLogCount < 5 || decision == .fail {
                moveLogCount += 1
                NFGestureDebugLog.log("DRAWER touchesMoved#\(moveLogCount) state=\(state.rawValue) dx=\(String(format: "%.1f", dx)) dy=\(String(format: "%.1f", dy)) dec=\(decision) tr=\(translation(in: probe))")
            }
            if decision == .fail {
                state = .failed
                return
            }
        }
        super.touchesMoved(touches, with: event)
    }

    override func reset() {
        NFGestureDebugLog.log("DRAWER reset prevState=\(state.rawValue) hadStart=\(startInProbe != nil)")
        super.reset()
        startInProbe = nil
        moveLogCount = 0
        evaluator?.resetCompetingGestures()
    }
}

/// 挂在 `AdaptiveSidebarShell` 的 `content` 背景里：零显示、不拦触摸，仅负责把 `DrawerOpenPanGestureRecognizer`
/// 装到根宿主视图并把有效拖动的进度回调给 `AdaptiveSidebarShell`。
struct DrawerOpenGestureProbe: UIViewRepresentable {
    let mode: DrawerOpenSwipeMode
    let rtl: Bool
    let drawerWidth: CGFloat
    let isIdle: Bool
    let onBegan: () -> Void
    let onChanged: (CGFloat) -> Void
    let onEnded: (Bool) -> Void
    let onCancelled: () -> Void

    func makeUIView(context: Context) -> DrawerOpenProbeView {
        let view = DrawerOpenProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: DrawerOpenProbeView, context: Context) {
        uiView.update(
            mode: mode,
            rtl: rtl,
            drawerWidth: drawerWidth,
            isIdle: isIdle,
            onBegan: onBegan,
            onChanged: onChanged,
            onEnded: onEnded,
            onCancelled: onCancelled
        )
    }

    static func dismantleUIView(_ uiView: DrawerOpenProbeView, coordinator: ()) {
        uiView.detach()
    }
}

final class DrawerOpenProbeView: UIView, UIGestureRecognizerDelegate {
    var mode: DrawerOpenSwipeMode = .disabled
    var rtl = false
    var drawerWidth: CGFloat = 312
    var isIdle = true
    var onBegan: (() -> Void)?
    var onChanged: ((CGFloat) -> Void)?
    var onEnded: ((Bool) -> Void)?
    var onCancelled: (() -> Void)?

    private weak var host: UIView?
    private var recognizer: DrawerOpenPanGestureRecognizer?
    private let competingGestures = NFCompetingGestureTracker()
    private var activeDrag = false
    private var beganInwardOffset: Double = 0

    func resetCompetingGestures() {
        competingGestures.reset()
    }

    func update(
        mode: DrawerOpenSwipeMode,
        rtl: Bool,
        drawerWidth: CGFloat,
        isIdle: Bool,
        onBegan: @escaping () -> Void,
        onChanged: @escaping (CGFloat) -> Void,
        onEnded: @escaping (Bool) -> Void,
        onCancelled: @escaping () -> Void
    ) {
        self.mode = mode
        self.rtl = rtl
        self.drawerWidth = drawerWidth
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
        var top: UIView?
        var current = superview
        while let view = current, !(view is UIWindow) {
            top = view
            current = view.superview
        }
        guard let target = top else { return }
        if host === target, recognizer != nil {
            recognizer?.isEnabled = (mode != .disabled)
            return
        }
        detach()
        let pan = DrawerOpenPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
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
        NFGestureDebugLog.log("DRAWER attach target=\(type(of: target)) bounds=\(bounds) mode=\(mode) isIdle=\(isIdle)")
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
        guard window != nil, let host else {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=noWindowOrHost")
            return false
        }
        guard mode != .disabled, isIdle else {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=modeOrIdle mode=\(mode) isIdle=\(isIdle)")
            return false
        }
        guard !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=activeOther")
            return false
        }

        let rootVC = rootViewController(from: host)
        if let rootVC, hasActiveModalPresentation(in: rootVC) {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=modal")
            return false
        }
        // iOS 26 液态玻璃底栏自带按住滑选标签的手势：落点在可见标签栏内时不抢占。
        if hitsVisibleTabBar(touch, from: rootVC) {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=tabBar")
            return false
        }

        let point = touch.location(in: self)
        let excluded = DrawerSwipeExclusionRegistry.shared.contains(touch)
        guard DrawerSwipeLogic.canStartTouch(
            mode: mode,
            startX: Double(point.x),
            containerWidth: Double(bounds.width),
            rtl: rtl,
            shown: isIdle ? 0 : 1,
            reorderActive: ReorderDragSession.isActive,
            excluded: excluded
        ) else {
            NFGestureDebugLog.log("DRAWER shouldReceive=false reason=canStartTouch pt=\(point) bounds=\(bounds) excluded=\(excluded)")
            return false
        }

        // 检查命中视图的祖先链：保护横向滚动区、输入框、激活中的文本选区、滑块 / 开关、系统底栏。
        var node: UIView? = touch.view
        while let current = node, current !== host {
            if current is UITabBar || current is UITextField || current is UISlider
                || current is UISwitch || current is UISegmentedControl || current is UIDatePicker {
                NFGestureDebugLog.log("DRAWER shouldReceive=false reason=control(\(type(of: current)))")
                return false
            }
            if let textView = current as? UITextView {
                // 聊天回答的 SelectableText 是不可编辑的 UITextView：没选字时允许横滑开抽屉，
                // 有选区（拖选区手柄）或可编辑输入区时全部让路。
                if textView.isEditable || textView.selectedRange.length > 0 {
                    NFGestureDebugLog.log("DRAWER shouldReceive=false reason=textView editable=\(textView.isEditable)")
                    return false
                }
            } else if let scrollView = current as? UIScrollView {
                // 惯性滚动中被点住时先让列表停下，不误拉抽屉。
                if scrollView.isDecelerating {
                    NFGestureDebugLog.log("DRAWER shouldReceive=false reason=decelerating")
                    return false
                }
                let inset = scrollView.adjustedContentInset
                if DrawerSwipeLogic.isHorizontalScrollView(
                    scrollEnabled: scrollView.isScrollEnabled,
                    alwaysBounceHorizontal: scrollView.alwaysBounceHorizontal,
                    contentWidth: Double(scrollView.contentSize.width),
                    boundsWidth: Double(scrollView.bounds.width),
                    horizontalInset: Double(inset.left + inset.right)
                ) {
                    NFGestureDebugLog.log("DRAWER shouldReceive=false reason=hScroll sv=\(type(of: scrollView)) alwaysBounceH=\(scrollView.alwaysBounceHorizontal) contentW=\(scrollView.contentSize.width) boundsW=\(scrollView.bounds.width) hInset=\(inset.left + inset.right)")
                    return false
                }
            }
            node = current.superview
        }

        NFGestureDebugLog.log("DRAWER shouldReceive=TRUE pt=\(point) touchView=\(touch.view.map { "\(type(of: $0))" } ?? "nil")")
        return true
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === self.recognizer else {
            return super.gestureRecognizerShouldBegin(gestureRecognizer)
        }
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
        guard mode != .disabled, isIdle, !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else {
            NFGestureDebugLog.log("DRAWER shouldBegin=false reason=guard")
            return false
        }
        let translation = pan.translation(in: self)
        let velocity = pan.velocity(in: self)
        let ok = DrawerSwipeLogic.shouldBeginOnPan(
            dx: Double(translation.x),
            dy: Double(translation.y),
            velocityX: Double(velocity.x),
            velocityY: Double(velocity.y),
            mode: mode,
            rtl: rtl
        )
        NFGestureDebugLog.log("DRAWER shouldBegin=\(ok) tr=\(translation) vel=\(velocity) mode=\(mode)")
        return ok
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        guard gestureRecognizer.state == .possible else {
            NFGestureDebugLog.log("DRAWER sim=false(state=\(gestureRecognizer.state.rawValue)) other=\(type(of: otherGestureRecognizer))(\(otherGestureRecognizer.state.rawValue))")
            return false
        }
        let ok = competingGestures.shouldAllowSimultaneous(with: otherGestureRecognizer)
        NFGestureDebugLog.log("DRAWER sim=\(ok) other=\(type(of: otherGestureRecognizer))(state=\(otherGestureRecognizer.state.rawValue),view=\(otherGestureRecognizer.view.map { "\(type(of: $0))" } ?? "nil"))")
        return ok
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        // 推入页的系统边缘返回和笔记编辑页的 UIScreenEdgePanGestureRecognizer 始终优先；
        // 分段胶囊滑选、工作区首页翻页与系统列表行侧滑操作也始终优先。
        let req = (otherGestureRecognizer is UIScreenEdgePanGestureRecognizer)
            || (otherGestureRecognizer is NFSegmentSlideGestureRecognizer)
            || (otherGestureRecognizer is WorkspacePagerPanGestureRecognizer)
            || String(describing: type(of: otherGestureRecognizer)).contains("SwipeAction")
        if req {
            NFGestureDebugLog.log("DRAWER reqFailOf=TRUE other=\(type(of: otherGestureRecognizer))")
        }
        return req
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        // 只要求纵向滚动列表的内置 pan 等我们确认/放弃（6pt 纵移就会立刻放弃），避免横滑开抽屉时列表跟着上下抖动；
        // 横向 ScrollView、WKWebView、长按排序和普通点按不等待。
        guard let scrollView = otherGestureRecognizer.view as? UIScrollView,
              otherGestureRecognizer === scrollView.panGestureRecognizer,
              !(scrollView is UITextView)
        else {
            return false
        }
        let inset = scrollView.adjustedContentInset
        if DrawerSwipeLogic.isHorizontalScrollView(
            scrollEnabled: scrollView.isScrollEnabled,
            alwaysBounceHorizontal: scrollView.alwaysBounceHorizontal,
            contentWidth: Double(scrollView.contentSize.width),
            boundsWidth: Double(scrollView.bounds.width),
            horizontalInset: Double(inset.left + inset.right)
        ) {
            return false
        }
        if isInsideWebView(scrollView) {
            return false
        }
        return true
    }

    // MARK: - 动作

    @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            NFGestureDebugLog.log("DRAWER handlePan BEGAN tr=\(pan.translation(in: self))")
            competingGestures.cancelCompetingRecognizers()
            let translation = pan.translation(in: self)
            beganInwardOffset = max(0, DrawerSwipeLogic.inward(Double(translation.x), rtl: rtl))
            activeDrag = true
            onBegan?()
            onChanged?(0)
        case .changed:
            guard activeDrag else { return }
            if ReorderDragSession.isActive {
                activeDrag = false
                pan.isEnabled = false
                pan.isEnabled = (mode != .disabled)
                onCancelled?()
                return
            }
            let translation = pan.translation(in: self)
            let inward = DrawerSwipeLogic.inward(Double(translation.x), rtl: rtl)
            let progress = DrawerSwipeLogic.openProgress(
                inwardTranslation: inward,
                beganInwardOffset: beganInwardOffset,
                drawerWidth: Double(drawerWidth)
            )
            onChanged?(CGFloat(progress))
        case .ended:
            guard activeDrag else { return }
            activeDrag = false
            let translation = pan.translation(in: self)
            let velocity = pan.velocity(in: self)
            let inward = DrawerSwipeLogic.inward(Double(translation.x), rtl: rtl)
            let inwardVel = DrawerSwipeLogic.inward(Double(velocity.x), rtl: rtl)
            let shouldOpen = DrawerSwipeLogic.shouldCompleteOpen(
                inwardTranslation: inward,
                inwardVelocity: inwardVel,
                drawerWidth: Double(drawerWidth)
            )
            onEnded?(shouldOpen)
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

    private func hitsVisibleTabBar(_ touch: UITouch, from root: UIViewController?) -> Bool {
        guard let root else { return false }
        return findVisibleTabBarHit(touch, in: root)
    }

    private func findVisibleTabBarHit(_ touch: UITouch, in controller: UIViewController) -> Bool {
        if let tbc = controller as? UITabBarController {
            let tabBar = tbc.tabBar
            if !tabBar.isHidden, tabBar.alpha > 0.01, tabBar.window === touch.window {
                let pt = touch.location(in: tabBar)
                if tabBar.bounds.contains(pt) {
                    return true
                }
            }
        }
        for child in controller.children {
            if findVisibleTabBarHit(touch, in: child) { return true }
        }
        return false
    }
}

/// 供 `NFSegmentSlideGestureRecognizer`、`WorkspacePagerPanGestureRecognizer` 与 `DrawerOpenPanGestureRecognizer`
/// 共用的 SwiftUI 触摸手势协同器：
/// SwiftUI 按钮的内部 `UIGestureRecognizer` 会在 `touchesBegan` 当帧进入 `.began` 点亮按压态；
/// 若外层自定义/拖动手势不允许在 `.possible` 期并行，UIKit 会立刻静默判失败并丢弃后续 `touchesMoved`。
/// 允许并行接收并在我方真正进入 `.began` 时通过 `isEnabled` 开关取消并行手势，既保住零延迟点按，又防止拖动松手误点。
@MainActor
final class NFCompetingGestureTracker {
    private let recognizers = NSHashTable<UIGestureRecognizer>.weakObjects()

    func shouldAllowSimultaneous(with other: UIGestureRecognizer) -> Bool {
        if other is UIPanGestureRecognizer
            || other is UISwipeGestureRecognizer
            || other is UILongPressGestureRecognizer
            || other is UIPinchGestureRecognizer
            || other is UIRotationGestureRecognizer
            || other is NFSegmentSlideGestureRecognizer {
            return false
        }
        if String(describing: type(of: other)).contains("SwipeAction") {
            return false
        }
        recognizers.add(other)
        return true
    }

    func cancelCompetingRecognizers() {
        let active = recognizers.allObjects
        recognizers.removeAllObjects()
        for other in active {
            guard other.isEnabled else { continue }
            switch other.state {
            case .possible, .began, .changed:
                other.isEnabled = false
                other.isEnabled = true
            default:
                break
            }
        }
    }

    func reset() {
        recognizers.removeAllObjects()
    }
}

#if DEBUG
@MainActor
enum NFGestureDebugLog {
    private static let enabled: Bool = UserDefaults.standard.bool(forKey: "NFGestureDebug")
    private static var wroteHeader = false
    private static let fileURL: URL = FileManager.default.temporaryDirectory
        .appendingPathComponent("nf-gesture-debug.log")

    static func log(_ message: String) {
        guard enabled else { return }
        var prefix = ""
        if !wroteHeader {
            wroteHeader = true
            prefix = "=== PROCESS pid=\(ProcessInfo.processInfo.processIdentifier) ===\n"
        }
        let line = "\(prefix)[\(String(format: "%.3f", ProcessInfo.processInfo.systemUptime))] \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: fileURL.path) {
            if let fh = try? FileHandle(forWritingTo: fileURL) {
                defer { try? fh.close() }
                _ = try? fh.seekToEnd()
                try? fh.write(contentsOf: data)
            }
        } else {
            try? data.write(to: fileURL)
        }
    }
}
#else
@MainActor
enum NFGestureDebugLog {
    static func log(_ message: String) {}
}
#endif
