import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit

// 工作区首页水平分页器（All → Notes → Whiteboards → Slides）的 UIKit 手势桥接与每页纵向滚动位置记忆。
//
// 为什么与 `DrawerSwipeGesture` 一样采用 UIKit `UIPanGestureRecognizer`：
// 1. 与纵向列表 `UIScrollView` 通过 `shouldBeRequiredToFailBy` + 6pt 早期纵移失败协同，纵向滚动零延迟、横滑翻页不带竖向抖动；
// 2. 与 `DrawerOpenPanGestureRecognizer` 精确分工：在首页（All）且非宽屏常驻侧栏时，向侧栏方向（LTR 右滑 / RTL 左滑）
//    于 6pt 立即失败交还抽屉拉出；在非首页（Notes / Whiteboards / Slides）上则由分页器接管回到上一页，绝不误开侧栏；
// 3. 可直接遍历 `touch.view` 祖先链，完整避开横向 `UIScrollView`（最近编辑轮播）、可编辑输入框、文本选区、顶部胶囊与底栏。

/// 工作区首页水平翻页专用的 `UIPanGestureRecognizer` 子类：
/// 在 `.possible` 阶段按 `WorkspacePagerLogic.evaluateStart` 提前判失败（纵向占优或首页交还抽屉）。
final class WorkspacePagerPanGestureRecognizer: UIPanGestureRecognizer {
    weak var evaluator: WorkspacePagerProbeView?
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
            NFGestureDebugLog.log("PAGER touchesBegan state=\(state.rawValue) start=\(startInProbe!) idx=\(probe.currentIndex) handsOff=\(probe.handsOffLeadingToDrawer)")
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        if state == .possible, let start = startInProbe, let probe = evaluator, let touch = touches.first {
            let current = touch.location(in: probe)
            let dx = Double(current.x - start.x)
            let dy = Double(current.y - start.y)
            let decision = WorkspacePagerLogic.evaluateStart(
                dx: dx,
                dy: dy,
                currentIndex: probe.currentIndex,
                pageCount: probe.pageCount,
                rtl: probe.rtl,
                handsOffLeadingToDrawer: probe.handsOffLeadingToDrawer
            )
            if moveLogCount < 5 || decision == .fail {
                moveLogCount += 1
                NFGestureDebugLog.log("PAGER touchesMoved#\(moveLogCount) state=\(state.rawValue) dx=\(String(format: "%.1f", dx)) dy=\(String(format: "%.1f", dy)) dec=\(decision) tr=\(translation(in: probe))")
            }
            if decision == .fail {
                state = .failed
                return
            }
        }
        super.touchesMoved(touches, with: event)
    }

    override func reset() {
        NFGestureDebugLog.log("PAGER reset prevState=\(state.rawValue) hadStart=\(startInProbe != nil)")
        super.reset()
        startInProbe = nil
        moveLogCount = 0
        evaluator?.resetCompetingGestures()
    }
}

/// 挂在工作区首页分页容器内容区的背景里（严格位于顶部浮动栏与底部标签栏之间的安全区内）：
/// 不拦截点击，只把 `WorkspacePagerPanGestureRecognizer` 装到工作区标签页的宿主视图上，实时上报连续翻页进度与落点。
struct WorkspacePagerGestureProbe: UIViewRepresentable {
    let isEnabled: Bool
    let currentIndex: Int
    let pageCount: Int
    let pageWidth: CGFloat
    let rtl: Bool
    let handsOffLeadingToDrawer: Bool
    let onBegan: () -> Void
    let onChanged: (CGFloat) -> Void
    let onEnded: (Int) -> Void
    let onCancelled: () -> Void

    func makeUIView(context: Context) -> WorkspacePagerProbeView {
        let view = WorkspacePagerProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: WorkspacePagerProbeView, context: Context) {
        uiView.update(
            isEnabled: isEnabled,
            currentIndex: currentIndex,
            pageCount: pageCount,
            pageWidth: pageWidth,
            rtl: rtl,
            handsOffLeadingToDrawer: handsOffLeadingToDrawer,
            onBegan: onBegan,
            onChanged: onChanged,
            onEnded: onEnded,
            onCancelled: onCancelled
        )
    }

    static func dismantleUIView(_ uiView: WorkspacePagerProbeView, coordinator: ()) {
        uiView.detach()
    }
}

final class WorkspacePagerProbeView: UIView, UIGestureRecognizerDelegate {
    var interactionEnabled = true
    var currentIndex = 0
    var pageCount = 1
    var pageWidth: CGFloat = 390
    var rtl = false
    var handsOffLeadingToDrawer = true
    var onBegan: (() -> Void)?
    var onChanged: ((CGFloat) -> Void)?
    var onEnded: ((Int) -> Void)?
    var onCancelled: (() -> Void)?

    private weak var host: UIView?
    private var recognizer: WorkspacePagerPanGestureRecognizer?
    private let competingGestures = NFCompetingGestureTracker()
    private var activeDrag = false
    private var beganDeltaX: Double = 0
    private var dragStartIndex = 0

    func resetCompetingGestures() {
        competingGestures.reset()
    }

    func update(
        isEnabled: Bool,
        currentIndex: Int,
        pageCount: Int,
        pageWidth: CGFloat,
        rtl: Bool,
        handsOffLeadingToDrawer: Bool,
        onBegan: @escaping () -> Void,
        onChanged: @escaping (CGFloat) -> Void,
        onEnded: @escaping (Int) -> Void,
        onCancelled: @escaping () -> Void
    ) {
        self.interactionEnabled = isEnabled
        self.currentIndex = currentIndex
        self.pageCount = pageCount
        self.pageWidth = pageWidth
        self.rtl = rtl
        self.handsOffLeadingToDrawer = handsOffLeadingToDrawer
        self.onBegan = onBegan
        self.onChanged = onChanged
        self.onEnded = onEnded
        self.onCancelled = onCancelled
        if window != nil, recognizer == nil {
            attach()
        }
        recognizer?.isEnabled = isEnabled && pageCount > 1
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
        var vcRoot: UIView?
        var top: UIView?
        var current = superview
        while let view = current, !(view is UIWindow) {
            if vcRoot == nil, view.next is UIViewController {
                vcRoot = view
                break
            }
            top = view
            current = view.superview
        }
        guard let target = vcRoot ?? top else { return }
        if host === target, recognizer != nil {
            recognizer?.isEnabled = interactionEnabled && pageCount > 1
            return
        }
        detach()
        let pan = WorkspacePagerPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
        pan.evaluator = self
        pan.delegate = self
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delaysTouchesBegan = false
        pan.delaysTouchesEnded = false
        pan.isEnabled = interactionEnabled && pageCount > 1
        target.addGestureRecognizer(pan)
        host = target
        recognizer = pan
        NFGestureDebugLog.log("PAGER attach target=\(type(of: target)) bounds=\(bounds) safe=\(safeAreaInsets) pageCount=\(pageCount) enabled=\(pan.isEnabled)")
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
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=noWindowOrHost")
            return false
        }
        guard interactionEnabled, pageCount > 1 else {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=disabled enabled=\(interactionEnabled) pageCount=\(pageCount)")
            return false
        }
        guard !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=activeOther")
            return false
        }

        if let touchView = touch.view, !touchView.isDescendant(of: host) {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=notDescendant touchView=\(type(of: touchView)) host=\(type(of: host))")
            return false
        }
        let rootVC = rootViewController(from: host)
        if let rootVC, hasActiveModalPresentation(in: rootVC) {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=modal")
            return false
        }
        if hitsVisibleTabBar(touch, from: rootVC) {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=tabBar")
            return false
        }
        if DrawerSwipeExclusionRegistry.shared.contains(touch) {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=excluded")
            return false
        }
        // `self` 铺在顶栏安全区之下、底栏安全区之上的内容区里：落点必须在扣除安全区后的内容可见范围内。
        guard DrawerSwipeExclusionRegistry.isVisiblyHit(self, by: touch, debugTag: "PAGER") else {
            return false
        }
        let contentBounds = bounds.inset(by: safeAreaInsets)
        let localPt = touch.location(in: self)
        guard contentBounds.width > 0, contentBounds.height > 0,
              contentBounds.contains(localPt) else {
            NFGestureDebugLog.log("PAGER shouldReceive=false reason=contentBounds pt=\(localPt) bounds=\(bounds) safe=\(safeAreaInsets) content=\(contentBounds)")
            return false
        }

        // 保护横向滚动容器（最近编辑轮播）、可编辑输入框、已激活的文本选区和原生交互控件。
        var node: UIView? = touch.view
        while let current = node, current !== host {
            if current is UITabBar || current is UITextField || current is UISlider
                || current is UISwitch || current is UISegmentedControl || current is UIDatePicker {
                NFGestureDebugLog.log("PAGER shouldReceive=false reason=control(\(type(of: current)))")
                return false
            }
            if let textView = current as? UITextView {
                if textView.isEditable || textView.selectedRange.length > 0 {
                    NFGestureDebugLog.log("PAGER shouldReceive=false reason=textView editable=\(textView.isEditable)")
                    return false
                }
            } else if let scrollView = current as? UIScrollView {
                if scrollView.isDecelerating {
                    NFGestureDebugLog.log("PAGER shouldReceive=false reason=decelerating")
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
                    NFGestureDebugLog.log("PAGER shouldReceive=false reason=hScroll sv=\(type(of: scrollView)) alwaysBounceH=\(scrollView.alwaysBounceHorizontal) contentW=\(scrollView.contentSize.width) boundsW=\(scrollView.bounds.width) hInset=\(inset.left + inset.right)")
                    return false
                }
            }
            node = current.superview
        }

        NFGestureDebugLog.log("PAGER shouldReceive=TRUE pt=\(localPt) touchView=\(touch.view.map { "\(type(of: $0))" } ?? "nil") idx=\(currentIndex)")
        return true
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard gestureRecognizer === self.recognizer else {
            return super.gestureRecognizerShouldBegin(gestureRecognizer)
        }
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
        guard interactionEnabled, pageCount > 1, !ReorderDragSession.isActive, !DrawerSwipeExclusionRegistry.shared.isSlideActive else {
            NFGestureDebugLog.log("PAGER shouldBegin=false reason=guard")
            return false
        }
        let translation = pan.translation(in: self)
        let velocity = pan.velocity(in: self)
        let ok = WorkspacePagerLogic.shouldBeginOnPan(
            dx: Double(translation.x),
            dy: Double(translation.y),
            velocityX: Double(velocity.x),
            velocityY: Double(velocity.y),
            currentIndex: currentIndex,
            pageCount: pageCount,
            rtl: rtl,
            handsOffLeadingToDrawer: handsOffLeadingToDrawer
        )
        NFGestureDebugLog.log("PAGER shouldBegin=\(ok) tr=\(translation) vel=\(velocity) idx=\(currentIndex) handsOff=\(handsOffLeadingToDrawer)")
        return ok
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        guard gestureRecognizer.state == .possible else {
            NFGestureDebugLog.log("PAGER sim=false(state=\(gestureRecognizer.state.rawValue)) other=\(type(of: otherGestureRecognizer))(\(otherGestureRecognizer.state.rawValue))")
            return false
        }
        let ok = competingGestures.shouldAllowSimultaneous(with: otherGestureRecognizer)
        NFGestureDebugLog.log("PAGER sim=\(ok) other=\(type(of: otherGestureRecognizer))(state=\(otherGestureRecognizer.state.rawValue),view=\(otherGestureRecognizer.view.map { "\(type(of: $0))" } ?? "nil"))")
        return ok
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRequireFailureOf otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        if otherGestureRecognizer is UIScreenEdgePanGestureRecognizer { return true }
        if otherGestureRecognizer is NFSegmentSlideGestureRecognizer { return true }
        if String(describing: type(of: otherGestureRecognizer)).contains("SwipeAction") { return true }
        return false
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        guard gestureRecognizer === self.recognizer else { return false }
        // 非首页右滑时由分页器胜出，阻止侧栏抽屉同时拉出；首页紧凑布局下分页器会提前失败交还抽屉。
        if otherGestureRecognizer is DrawerOpenPanGestureRecognizer {
            NFGestureDebugLog.log("PAGER beReqFailBy=TRUE other=DrawerOpenPan")
            return true
        }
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
        NFGestureDebugLog.log("PAGER beReqFailBy=TRUE other=ScrollPan(\(type(of: scrollView)))")
        return true
    }

    // MARK: - 拖动生命周期

    @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            NFGestureDebugLog.log("PAGER handlePan BEGAN tr=\(pan.translation(in: self))")
            competingGestures.cancelCompetingRecognizers()
            let translation = pan.translation(in: self)
            beganDeltaX = Double(translation.x)
            dragStartIndex = currentIndex
            activeDrag = true
            onBegan?()
            onChanged?(CGFloat(dragStartIndex))
        case .changed:
            guard activeDrag else { return }
            if ReorderDragSession.isActive {
                activeDrag = false
                pan.isEnabled = false
                pan.isEnabled = interactionEnabled && pageCount > 1
                onCancelled?()
                return
            }
            let translation = pan.translation(in: self)
            let width = Double(pageWidth > 0 ? pageWidth : bounds.width)
            let pos = WorkspacePagerLogic.dragPosition(
                currentIndex: dragStartIndex,
                rawDeltaX: Double(translation.x),
                beganDeltaX: beganDeltaX,
                pageWidth: width,
                pageCount: pageCount,
                rtl: rtl
            )
            onChanged?(CGFloat(pos))
        case .ended:
            guard activeDrag else { return }
            activeDrag = false
            let translation = pan.translation(in: self)
            let velocity = pan.velocity(in: self)
            let width = Double(pageWidth > 0 ? pageWidth : bounds.width)
            let target = WorkspacePagerLogic.settleIndex(
                currentIndex: dragStartIndex,
                pageCount: pageCount,
                rawDeltaX: Double(translation.x),
                beganDeltaX: beganDeltaX,
                velocityX: Double(velocity.x),
                pageWidth: width,
                rtl: rtl
            )
            onEnded?(target)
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

// MARK: - 每页纵向滚动位置记忆（仅挂载相邻页时，远页重建后仍恢复上次滚到的位置）

/// 轻量引用容器（不触发 SwiftUI 重绘）：按类型保存工作区各页距离顶部的纵向滚动位移。
@MainActor
final class WorkspaceScrollMemory {
    var offsets: [PageKind?: CGFloat] = [:]

    func clear() {
        offsets.removeAll()
    }
}

/// 挂在单个工作区页面 `ScrollView(.vertical)` 内容的 `.background` 里：
/// 经 KVO 记录滚动位移，并在页面卸载重挂时一次性恢复（不接管 `UIScrollView.delegate`）。
struct WorkspaceVerticalScrollBridge: UIViewRepresentable {
    let pageKey: PageKind?
    let memory: WorkspaceScrollMemory

    func makeUIView(context: Context) -> WorkspaceScrollTrackerView {
        let view = WorkspaceScrollTrackerView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: WorkspaceScrollTrackerView, context: Context) {
        uiView.configure(pageKey: pageKey, memory: memory)
    }

    static func dismantleUIView(_ uiView: WorkspaceScrollTrackerView, coordinator: ()) {
        uiView.detach()
    }
}

final class WorkspaceScrollTrackerView: UIView {
    private var pageKey: PageKind?
    private weak var memory: WorkspaceScrollMemory?
    private weak var scrollView: UIScrollView?
    private var offsetObservation: NSKeyValueObservation?
    private var sizeObservation: NSKeyValueObservation?
    private var pendingRestoreOffset: CGFloat?

    func configure(pageKey: PageKind?, memory: WorkspaceScrollMemory) {
        let keyChanged = self.pageKey != pageKey || self.memory !== memory
        self.pageKey = pageKey
        self.memory = memory
        if keyChanged {
            detach()
        }
        if window != nil, scrollView == nil {
            attach()
        }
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
        var current = superview
        var found: UIScrollView?
        while let view = current, !(view is UIWindow) {
            if let sv = view as? UIScrollView, !(sv is UITextView) {
                found = sv
                break
            }
            current = view.superview
        }
        guard let sv = found else { return }
        if scrollView === sv, offsetObservation != nil { return }
        detach()
        scrollView = sv

        if let saved = memory?.offsets[pageKey], saved > 0.5 {
            pendingRestoreOffset = saved
        } else {
            pendingRestoreOffset = nil
        }

        offsetObservation = sv.observe(\.contentOffset, options: [.new]) { [weak self] sv, _ in
            MainActor.assumeIsolated {
                self?.handleOffsetChange(sv)
            }
        }
        if pendingRestoreOffset != nil {
            sizeObservation = sv.observe(\.contentSize, options: [.new]) { [weak self] sv, _ in
                MainActor.assumeIsolated {
                    self?.tryRestoreIfReady(sv)
                }
            }
            tryRestoreIfReady(sv)
            Task { @MainActor [weak self, weak sv] in
                try? await Task.sleep(for: .milliseconds(50))
                if let self, let sv { self.tryRestoreIfReady(sv) }
                try? await Task.sleep(for: .milliseconds(120))
                if let self, let sv { self.tryRestoreIfReady(sv) }
                try? await Task.sleep(for: .milliseconds(350))
                if let self {
                    self.pendingRestoreOffset = nil
                    self.sizeObservation?.invalidate()
                    self.sizeObservation = nil
                }
            }
        }
    }

    private func handleOffsetChange(_ sv: UIScrollView) {
        if pendingRestoreOffset != nil {
            if sv.isTracking || sv.isDragging || sv.isDecelerating {
                // 用户已经主动开始滚，取消待恢复位置。
                pendingRestoreOffset = nil
                sizeObservation?.invalidate()
                sizeObservation = nil
            } else {
                return
            }
        }
        let yFromTop = max(0, sv.contentOffset.y + sv.adjustedContentInset.top)
        memory?.offsets[pageKey] = yFromTop
    }

    private func tryRestoreIfReady(_ sv: UIScrollView) {
        guard let saved = pendingRestoreOffset else { return }
        guard !sv.isTracking, !sv.isDragging, !sv.isDecelerating else {
            pendingRestoreOffset = nil
            sizeObservation?.invalidate()
            sizeObservation = nil
            return
        }
        let inset = sv.adjustedContentInset
        let minY = -inset.top
        let maxY = max(minY, sv.contentSize.height + inset.bottom - sv.bounds.height)
        guard maxY > minY + 1 else { return }
        let targetY = min(maxY, max(minY, minY + saved))
        pendingRestoreOffset = nil
        sizeObservation?.invalidate()
        sizeObservation = nil
        if abs(sv.contentOffset.y - targetY) > 0.5 {
            sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: targetY), animated: false)
        }
    }

    func detach() {
        offsetObservation?.invalidate()
        offsetObservation = nil
        sizeObservation?.invalidate()
        sizeObservation = nil
        pendingRestoreOffset = nil
        scrollView = nil
    }
}
