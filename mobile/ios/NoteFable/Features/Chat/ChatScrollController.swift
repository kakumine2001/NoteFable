import SwiftUI
import UIKit

// 消息列表的滚动（Android ChatScreen.kt 的 MessageList 里围着 LazyListState 的那部分）。
// SwiftUI（iOS 17）的 ScrollView 不给出"用户是不是在滚""离底部多远"，所以从列表内容里找到它背后的 UIScrollView，直接读它的状态：
// 位置和内容高度用 KVO，手指的拖动用它自带的 pan 手势。"要不要跟着最新内容"的规则仍是 Core 的 `followAction`（网页 followBottomRef）：
// 打开会话、发出消息、点"滚动到底部"时跟随；用户一滚离开底部就停止；滚动停在离底部 2 以内又跟随；滚动进行中不恢复。
// 聊天内查找开着时（`setFindHold`）停在找到的地方：不恢复跟随；命中处被键盘、查找栏挤出可视区时按 UIKit 量的位置拉回来。

@MainActor
final class ChatScrollController: NSObject {
    /// 跟着最新内容：回答变长时贴住底部。
    var following = true
    /// 正在定位到检索结果 / 链接里的消息：这期间不贴底、也不改跟随状态。
    var revealPending = false
    var hasItems = false
    /// 聊天内查找或行内编辑提问开着：到了底部也不恢复跟随（Core `followAction` 的 holdFollow，网页 followHoldRef）。
    var holdFollow: Bool { findHold || editHold }
    private var findHold = false
    private var editHold = false
    /// 用户自己动列表的次数（开始拖、点"滚动到底部"）：查找定位过程中用户一动就不再把命中处拉回来。
    private(set) var interactionCount = 0
    /// 离底部是否不超过 8（"滚动到底部"按钮据此显示 / 隐藏）。下一轮主循环才调用，可以直接改界面状态。
    var onAtBottomChange: ((Bool) -> Void)?

    private weak var scrollView: UIScrollView?
    private var observations: [NSKeyValueObservation] = []
    /// "滚动到底部"按钮自己发起的平滑滚动：不能当成用户往回滚而停止跟随。
    private var programmatic = false
    private var programmaticTask: Task<Void, Never>?
    private var idleTask: Task<Void, Never>?
    private var notifyTask: Task<Void, Never>?
    private var evaluating = false
    private var atBottom = true
    /// 最近一次定位到的查找命中处（滚动方块背后的 UIView）：可视区变小时还要让它留在可视区里。用户一拖就放手。
    private weak var findTarget: UIView?

    /// 离底部不超过它算"在底部"（网页 2px）。
    private static let followThreshold: Double = 2
    /// 离底部超过它才显示"滚动到底部"（网页 8px）。
    private static let atBottomThreshold: Double = 8

    // MARK: - 接上 / 断开 UIScrollView

    func attach(_ view: UIScrollView) {
        if scrollView === view { return }
        detach()
        scrollView = view
        view.panGestureRecognizer.addTarget(self, action: #selector(handlePan(_:)))
        observations = [
            view.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.geometryChanged() }
            },
            view.observe(\.contentSize, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.geometryChanged() }
            },
            view.observe(\.bounds, options: [.new]) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.geometryChanged() }
            },
        ]
        geometryChanged()
    }

    func detach() {
        observations.forEach { $0.invalidate() }
        observations = []
        scrollView?.panGestureRecognizer.removeTarget(self, action: #selector(handlePan(_:)))
        scrollView = nil
        // 等着的检查都是对旧的 UIScrollView 的：一起取消。
        cancelProgrammatic()
        idleTask?.cancel()
        idleTask = nil
    }

    // MARK: - 给消息列表用的

    /// 开始跟随并贴到底（换了会话、消息条数变了）。内容还没排好时，排好后的高度变化会再贴一次。
    /// 聊天内查找开着时不抢位置（停在找到的地方）。
    func follow() {
        if !holdFollow { following = true }
        evaluate()
    }

    /// 可视区的大小变了（键盘升降、输入栏变高）：下一轮主循环等 UIScrollView 的 bounds 更新后再看。
    /// 查找命中处因此被挤出可视区时拉回来。
    func viewportChanged() {
        Task { [weak self] in
            guard let self else { return }
            self.evaluate()
            self.keepFindTargetVisible()
        }
    }

    // MARK: - 聊天内查找

    /// 聊天内查找打开 / 关闭（网页 page.tsx 的 followHoldRef 那段）：打开时停止跟随；关掉后恢复平常的规则，停在底部的又跟随。
    func setFindHold(_ hold: Bool) {
        guard hold != findHold else { return }
        findHold = hold
        findTarget = nil
        if hold { following = false }
        evaluate()
    }

    /// 正在行内编辑提问：期间键盘弹起 / 安全区变化不再贴回底部，避免把编辑框与「取消 / 发送」滚出顶边。
    func setEditHold(_ hold: Bool) {
        guard hold != editHold else { return }
        editHold = hold
        if hold { following = false }
        evaluate()
    }

    /// 开始定位到新的命中处：先忘掉上一处。
    func beginFindReveal() {
        findTarget = nil
        following = false
    }

    /// `view`（命中处的滚动方块）是否整个在可视区里（去掉浮动顶栏、查找栏和键盘占的安全区）。
    /// 比半个可视区还高的方块（量不出位置时盖住整个单元）只看上面那半屏。
    func isFindTargetVisible(_ view: UIView) -> Bool {
        guard let scrollView, let rect = contentRect(of: view, in: scrollView) else { return false }
        return Self.isVisible(rect, in: visibleRect(scrollView))
    }

    /// 让 `view`（命中处的滚动方块）进到可视区：已经整个看得见就不动，否则对到可视区中间（太高的方块让上边留在顶栏下面），
    /// 并记住它，之后可视区变小时也让它留在可视区里。返回它现在是否在这个列表里。
    @discardableResult
    func revealFindTarget(_ view: UIView) -> Bool {
        guard let scrollView, let rect = contentRect(of: view, in: scrollView) else { return false }
        findTarget = view
        following = false
        if !isUserScrolling(scrollView) { show(rect, in: scrollView) }
        return true
    }

    /// "滚动到底部"：生成中、或离得很远时直接跳到底（动画追不上变长的末尾），否则平滑滚动（网页 scrollChatToBottom）。
    func scrollToBottom(animated: Bool) {
        following = true
        findTarget = nil
        interactionCount &+= 1
        guard let scrollView else { return }
        let target = CGPoint(x: scrollView.contentOffset.x, y: bottomOffset(scrollView))
        let far = distanceToBottom > Double(scrollView.bounds.height) * 2
        if animated, !far {
            programmatic = true
            programmaticTask?.cancel()
            programmaticTask = Task { [weak self] in
                // UIScrollView 的 setContentOffset(animated:) 大约 0.3 秒，结束时没有可以 KVO 的信号。
                try? await Task.sleep(nanoseconds: 400_000_000)
                guard !Task.isCancelled, let self else { return }
                self.programmatic = false
                self.evaluate()
            }
            scrollView.setContentOffset(target, animated: true)
        } else {
            cancelProgrammatic()
            scrollView.setContentOffset(target, animated: false)
            evaluate()
        }
    }

    /// 按现在的位置决定跟随 / 停止 / 贴底，并更新"是否在底部"。
    func evaluate() {
        guard let scrollView, !evaluating else { return }
        evaluating = true
        defer { evaluating = false }
        let action = followAction(
            following: following,
            distanceToBottom: distanceToBottom,
            threshold: Self.followThreshold,
            scrolling: isUserScrolling(scrollView) || programmatic,
            programmaticScroll: programmatic,
            hasItems: hasItems,
            revealPending: revealPending,
            holdFollow: holdFollow
        )
        switch action {
        case .follow:
            following = true
        case .unfollow:
            following = false
        case .pin:
            // 回答变高了（或刚开始跟随）：贴底，不带动画，新的文字直接出现在底部。
            pin(scrollView)
        case .none:
            break
        }
        reportAtBottom()
    }

    // MARK: - 内部

    private func keepFindTargetVisible() {
        guard findHold, let view = findTarget, let scrollView, !isUserScrolling(scrollView) else { return }
        guard let rect = contentRect(of: view, in: scrollView) else {
            findTarget = nil
            return
        }
        show(rect, in: scrollView)
    }

    /// 方块在列表内容里的位置；方块已不在这个列表里（行被懒加载栈回收、换了列表）时是 nil。
    private func contentRect(of view: UIView, in scrollView: UIScrollView) -> CGRect? {
        guard view.window != nil, view.isDescendant(of: scrollView) else { return nil }
        return view.convert(view.bounds, to: scrollView)
    }

    /// 可视区在列表内容里的位置：去掉安全区（浮动顶栏、查找栏 / 输入栏、键盘）。
    private func visibleRect(_ scrollView: UIScrollView) -> CGRect {
        let insets = scrollView.adjustedContentInset
        let bounds = scrollView.bounds
        return CGRect(
            x: bounds.minX,
            y: bounds.minY + insets.top,
            width: bounds.width,
            height: max(0, bounds.height - insets.top - insets.bottom)
        )
    }

    private static func isVisible(_ rect: CGRect, in visible: CGRect) -> Bool {
        let need = min(rect.height, visible.height / 2)
        return rect.minY >= visible.minY - 0.5 && rect.minY + need <= visible.maxY + 0.5
    }

    private func show(_ rect: CGRect, in scrollView: UIScrollView) {
        let visible = visibleRect(scrollView)
        guard !Self.isVisible(rect, in: visible) else { return }
        let insets = scrollView.adjustedContentInset
        let target: CGFloat
        if rect.height > visible.height / 2 {
            target = rect.minY - 12 - insets.top
        } else {
            target = rect.midY - insets.top - visible.height / 2
        }
        let y = min(max(target, -insets.top), bottomOffset(scrollView))
        guard abs(scrollView.contentOffset.y - y) > 0.5 else { return }
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: y), animated: false)
    }

    /// 列表末尾（含底部内边距）离可视区底边还有多远。
    private var distanceToBottom: Double {
        guard let scrollView else { return 0 }
        return max(0, Double(bottomOffset(scrollView) - scrollView.contentOffset.y))
    }

    /// 贴底时的 contentOffset.y；内容不满一屏时是顶部。
    private func bottomOffset(_ scrollView: UIScrollView) -> CGFloat {
        let insets = scrollView.adjustedContentInset
        return max(-insets.top, scrollView.contentSize.height + insets.bottom - scrollView.bounds.height)
    }

    private func isUserScrolling(_ scrollView: UIScrollView) -> Bool {
        scrollView.isTracking || scrollView.isDragging || scrollView.isDecelerating
    }

    private func pin(_ scrollView: UIScrollView) {
        let target = bottomOffset(scrollView)
        guard abs(scrollView.contentOffset.y - target) > 0.5 else { return }
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: target), animated: false)
    }

    private func geometryChanged() {
        evaluate()
        if let scrollView, isUserScrolling(scrollView) { scheduleIdleCheck() }
    }

    /// 惯性滚动停下时没有通知：位置不再变化后过一小会儿再看一次（"滚动停在底部又跟随"）。
    private func scheduleIdleCheck() {
        idleTask?.cancel()
        idleTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 80_000_000)
            guard !Task.isCancelled, let self else { return }
            if let scrollView = self.scrollView, self.isUserScrolling(scrollView) {
                self.scheduleIdleCheck()
            } else {
                self.evaluate()
            }
        }
    }

    private func cancelProgrammatic() {
        programmaticTask?.cancel()
        programmaticTask = nil
        programmatic = false
    }

    private func reportAtBottom() {
        let now = distanceToBottom <= Self.atBottomThreshold
        guard now != atBottom else { return }
        atBottom = now
        // 这里可能正处在 SwiftUI 的布局过程中（内容高度变了）：改界面状态放到下一轮。
        notifyTask?.cancel()
        notifyTask = Task { [weak self] in
            guard !Task.isCancelled, let self else { return }
            self.onAtBottomChange?(self.atBottom)
        }
    }

    @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
        switch recognizer.state {
        case .began:
            // 手指开始拖：先停止跟随（Android 的 DragInteraction.Start），松手时还在底部再恢复。
            cancelProgrammatic()
            following = false
            interactionCount &+= 1
            findTarget = nil
        case .ended, .cancelled, .failed:
            // 查找开着时停在底部也不恢复（不抢找到的位置；关掉查找时再看）。
            if !holdFollow, distanceToBottom <= Self.followThreshold { following = true }
            scheduleIdleCheck()
        default:
            break
        }
        reportAtBottom()
    }
}

#if DEBUG
extension ChatScrollController {
    /// CI 截图（chat-find-narrow）用：按列表安全区确认横向和竖直都完整可见。
    /// 日志写列表内容坐标，连续采样用可视区内的相对坐标，滚动尚未停稳时不能通过。
    func findTargetCheck(_ view: UIView, tick: Int) -> ChatFindTargetCheck {
        guard let scrollView else { return ChatFindTargetCheck(visible: false, detail: "list=nil") }
        guard let rect = contentRect(of: view, in: scrollView) else { return ChatFindTargetCheck(visible: false, detail: "marker=detached") }
        let visible = visibleRect(scrollView)
        let detail = String(
            format: "x=%.1f,w=%.1f,y=%.0f,h=%.0f,view=%.0f-%.0f",
            rect.minX, rect.width, rect.minY, rect.height, visible.minY, visible.maxY
        )
        let shown = !rect.isEmpty && visible.insetBy(dx: -0.5, dy: -0.5).contains(rect)
        let frame = rect.offsetBy(dx: -visible.minX, dy: -visible.minY)
        return ChatFindTargetCheck(visible: shown, detail: detail, tick: tick, frame: shown ? frame : nil)
    }

    /// 长回答排版期间列表高度还会变，按实测距离确认正文已滚到输入栏后面再截图。
    func fixtureScrollIntoAnswer() async -> Bool {
        var stable = 0
        for _ in 0..<40 {
            guard !Task.isCancelled else { return false }
            if let view = scrollView, view.window != nil {
                let target = max(-view.adjustedContentInset.top, bottomOffset(view) - 480)
                if distanceToBottom >= 360, abs(view.contentOffset.y - target) <= 1 {
                    stable += 1
                    if stable == 4 { return true }
                } else {
                    stable = 0
                    following = false
                    view.setContentOffset(CGPoint(x: view.contentOffset.x, y: target), animated: false)
                    evaluate()
                }
            } else {
                stable = 0
            }
            try? await Task.sleep(for: .milliseconds(75))
        }
        return false
    }

    /// 应用商店的回答、表格截图：回到顶部，露出提问。
    func fixtureScrollToTop() async {
        guard let scrollView else { return }
        following = false
        scrollView.setContentOffset(
            CGPoint(x: scrollView.contentOffset.x, y: -scrollView.adjustedContentInset.top),
            animated: false
        )
        try? await Task.sleep(nanoseconds: 100_000_000)
        // 等的时候列表可能换了（换了会话）：用现在接着的那个。
        guard let current = self.scrollView else { return }
        let target = -current.adjustedContentInset.top
        current.setContentOffset(CGPoint(x: current.contentOffset.x, y: target), animated: true)
        try? await Task.sleep(nanoseconds: 450_000_000)
        evaluate()
    }
}
#endif

/// 放在滚动内容的背景里，只用来找到外面的 UIScrollView 并交给 `ChatScrollController`。不显示任何东西、不接触摸。
struct ChatScrollProbe: UIViewRepresentable {
    let controller: ChatScrollController

    func makeUIView(context: Context) -> ChatScrollProbeView {
        let view = ChatScrollProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        view.controller = controller
        return view
    }

    func updateUIView(_ uiView: ChatScrollProbeView, context: Context) {
        uiView.controller = controller
        uiView.locate()
    }
}

final class ChatScrollProbeView: UIView {
    weak var controller: ChatScrollController?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        locate()
        // 刚进窗口时上面的视图层级可能还没接好：下一轮主循环再找一次（已经接上的话 attach 直接返回）。
        Task { @MainActor [weak self] in
            self?.locate()
        }
    }

    /// 往上找第一个 UIScrollView（SwiftUI 的 ScrollView 背后就是它）。
    func locate() {
        guard window != nil else { return }
        var ancestor = superview
        while let view = ancestor {
            if let scrollView = view as? UIScrollView {
                controller?.attach(scrollView)
                return
            }
            ancestor = view.superview
        }
    }
}
