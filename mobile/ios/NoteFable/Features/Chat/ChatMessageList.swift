import SwiftUI

/// 定位请求（检索结果、?chat=&message= 链接）要重新看一遍的时机：请求本身、当前会话、读取状态、消息条数任何一个变了
/// （Android `revealMessage` 里 LaunchedEffect 的 key）。
struct ChatRevealTrigger: Equatable {
    let token: Int?
    let sessionId: String?
    let loading: Bool
    let failed: Bool
    let count: Int

    init(_ state: ChatUiState) {
        token = state.reveal?.token
        sessionId = state.activeSessionId
        loading = state.messagesLoading
        failed = state.messagesFailed
        count = state.messages.count
    }
}

/// 消息列表（Android ChatScreen.kt 的 `MessageList` 里有消息的那一支）：正向排列，短对话从顶部开始。
/// 左右 24、顶部 4、底部 96（网页消息列的 pb-12 + 输入栏区顶部"滚动到底部"那一行），消息间距 36。
/// 列表铺到浮动顶栏和输入栏下面，两条栏通过安全区为消息留出空间。
/// 提问由 `UserTurn` 画，回答交给 `AssistantTurn`。跟随底部的规则在 `ChatScrollController`。
@MainActor
struct ChatMessageList: View {
    /// 这个聊天在发送、上传或读取：提问下面的编辑、版本切换不能点（Android TurnActions.busy）。
    let busy: Bool
    /// 提问的编辑框最高到多少（窗口高度的 40%）。
    let maxEditorHeight: CGFloat

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var scroll = ChatScrollController()
    /// 聊天内查找现在那处的滚动方块背后的 UIView（`revealFind` 按它确认那一处真的在可视区里）。
    @State private var findMarkers = ChatFindMarkerRegistry()
    @State private var atBottom = true
    @State private var flash: RevealFlash?
    /// iOS 27 起哪些行放在懒加载栈里（`turns`）；跟着这个列表走，换对话时是新的列表（`ChatListRepair`）。
    @State private var split = ChatTailSplit()
    /// 正在行内编辑的提问行 key：键盘弹出时暂停贴底，免得把正在编辑的输入框滚出顶边。
    @State private var editingKeys: Set<String> = []
    /// 刚进入行内编辑的提问行 key：等编辑器与键盘安全区到位后把它滚进可视区。
    @State private var editingScrollTarget: String?

    var body: some View {
        let state = app.chat.state
        let messages = state.messages
        // 检索结果 / 链接要定位到某条消息：定位完之前不贴底（网页 openChatFromLink 关掉 pinToBottom）。
        let revealPending = state.reveal != nil && state.reveal?.sessionId == state.activeSessionId
        ScrollViewReader { proxy in
            ScrollView(.vertical) {
                turns(state)
                    .padding(.horizontal, ChatMetrics.pageGutter)
                    .padding(.top, 4)
                    .padding(.bottom, ChatMetrics.listBottomPadding)
                    // 对照网页 .notion-page-column：常规上限 47.5rem，1440 起按 48vw 在 50–55rem 间变化。
                    // 只收窄消息列；滚动视图仍铺满可用宽度，横向调整时也不会重建消息行。
                    .containerRelativeFrame(.horizontal) { width, _ in
                        let maxWidth: CGFloat = width < 1440 ? 760 : min(880, max(800, width * 0.48))
                        return min(width, maxWidth)
                    }
                    .frame(maxWidth: .infinity)
                    .environment(\.chatFindMarkers, findMarkers)
                    .background { ChatScrollProbe(controller: scroll) }
            }
            // 往下拖列表时键盘跟着手指收起。
            .scrollDismissesKeyboard(.interactively)
            .nfOnSizeChange { _ in scroll.viewportChanged() }
            // 浮动的顶栏 / 底栏、键盘、标签栏改的是安全区（UIScrollView 的 adjustedContentInset），不改列表的大小：
            // 安全区变了也重新看一遍跟随和贴底。
            .nfOnSafeAreaChange { _ in scroll.viewportChanged() }
            .onAppear {
                // 打开会话先到最底部；懒加载的列表按 id 跳最稳，剩下的底部留白由跟随规则贴齐。
                if let last = messages.last, !revealPending { proxy.scrollTo(last.key, anchor: .bottom) }
            }
            .task(id: ChatRevealTrigger(state)) { await reveal(proxy) }
            // 聊天内查找换了词、上一处 / 下一处：滚到现在那处。
            .task(id: router.chatFind.revealTick) { await revealFind(proxy) }
            // 行内编辑提问打开时：等键盘安全区落位，把正在编辑的提问滚进可视区。
            .task(id: editingScrollTarget) { await revealEditingTurn(proxy) }
        }
        .overlay(alignment: .bottom) {
            ChatScrollToBottomButton(visible: !atBottom) {
                Haptics.light()
                scroll.scrollToBottom(animated: !state.sending && !reduceMotion)
            }
        }
        .onAppear {
            scroll.hasItems = !messages.isEmpty
            scroll.onAtBottomChange = { value in atBottom = value }
            installFindProbe()
        }
        // 换了会话、发出或收到新消息：重新跟随（Android LaunchedEffect(activeSessionId, messages.size)）。
        // 几个 onChange 的先后没有保证：跟随前先同步定位状态，打开另一段聊天的检索结果时不先贴一次底。
        .onChange(of: state.activeSessionId) { _, _ in
            scroll.revealPending = revealPending
            // 换了聊天时查找会被关掉（`ChatWorkspace`），但哪个 onChange 先到没有保证：先放开查找与编辑停留，新的聊天照常贴底。
            editingKeys.removeAll()
            editingScrollTarget = nil
            scroll.setFindHold(false)
            scroll.setEditHold(false)
            scroll.follow()
        }
        .onChange(of: messages.count) { _, count in
            scroll.hasItems = count > 0
            scroll.revealPending = revealPending
            scroll.follow()
        }
        .onChange(of: revealPending, initial: true) { _, pending in
            scroll.revealPending = pending
            scroll.evaluate()
        }
        // 聊天内查找开着时停在找到的地方（不恢复跟随、不贴底）；关掉后恢复平常的规则，停在底部的又跟随。
        .onChange(of: router.chatFind.isOpen, initial: true) { _, open in
            scroll.setFindHold(open)
        }
        // 闪完就作废（网页 clearFlash 在 2 秒后去掉 class）：从侧栏重开这段聊天时不再闪。
        .task(id: flash) {
            guard let current = flash else { return }
            try? await Task.sleep(nanoseconds: UInt64(RevealFlash.durationMs + 50) * 1_000_000)
            if !Task.isCancelled, flash == current { flash = nil }
        }
        .task(id: "\(ScreenshotHooks.sceneTick)-\(messages.count)") {
            installFindProbe()
            await runScrolledHook(hasMessages: !messages.isEmpty)
        }
    }

    /// CI 截图 chat-scrolled：离开底部，让消息在玻璃顶栏下面、"滚动到底部"按钮也显示出来。
    /// 应用商店的回答、表格两张（store-answer / store-table）滚回最上面，提问也在画面里。
    private func runScrolledHook(hasMessages: Bool) async {
        guard ScreenshotHooks.isActive, hasMessages, let scene = ScreenshotHooks.scene,
              scene == .chatScrolled || scene == .storeAnswer || scene == .storeTable
        else { return }
        // 等打开会话时的贴底先做完。
        try? await Task.sleep(for: .milliseconds(250))
        if Task.isCancelled { return }
        guard ScreenshotHooks.consume(scene) else { return }
        #if DEBUG
        if scene == .chatScrolled {
            guard await scroll.fixtureScrollIntoAnswer() else { return }
        } else {
            await scroll.fixtureScrollToTop()
        }
        #endif
        ScreenshotHooks.markReady(scene)
    }

    /// 所有消息。iOS 26 及更早是一个懒加载栈。iOS 27 起分成两段（`ChatTailSplit`）：历史仍然懒加载，最后一个回合和
    /// 之后新来的行放在下面的普通栈里（超过上限时最早的几行归进历史），它们换掉、变短时懒加载栈里不会留下旧高度
    /// （`ChatListRepair`）。
    @ViewBuilder
    private func turns(_ state: ChatUiState) -> some View {
        let count = state.messages.count
        if ChatListRepair.isNeeded {
            let history = split.historyCount(state.messages)
            VStack(alignment: .leading, spacing: 0) {
                LazyVStack(alignment: .leading, spacing: ChatMetrics.turnGap) {
                    rows(state, in: 0..<history)
                }
                VStack(alignment: .leading, spacing: ChatMetrics.turnGap) {
                    rows(state, in: history..<count)
                }
                // 两段之间也是消息间距；有一段是空的时不留。
                .padding(.top, history > 0 && history < count ? ChatMetrics.turnGap : 0)
            }
        } else {
            LazyVStack(alignment: .leading, spacing: ChatMetrics.turnGap) {
                rows(state, in: 0..<count)
            }
        }
    }

    private func rows(_ state: ChatUiState, in range: Range<Int>) -> some View {
        let messages = state.messages
        let find = router.chatFind
        let highlight = find.highlight
        let revealTick = find.revealTick
        return ForEach(Array(messages.enumerated())[range], id: \.element.key) { index, message in
            let holdsCurrent = highlight?.current?.messageKey == message.key
            row(
                message,
                reply: index + 1 < messages.count ? messages[index + 1] : nil,
                isLatest: index == messages.count - 1,
                sessionId: state.activeSessionId,
                rejectedEdit: state.rejectedEdit
            )
            // 聊天内查找：每行只拿到和自己有关的“现在那处”，换到别的消息的命中时这一行不用重画。
            .environment(\.chatFindMessageKey, message.key)
            .environment(\.chatFindHighlight, Self.rowHighlight(highlight, messageKey: message.key))
            .environment(\.chatFindRevealTick, holdsCurrent ? revealTick : 0)
        }
    }

    /// 一行拿到的查找涂色：现在那处只给它所在的那一行。
    private static func rowHighlight(_ highlight: ChatFindHighlight?, messageKey: String) -> ChatFindHighlight? {
        guard let highlight else { return nil }
        let current: ChatFindMatch? = highlight.current?.messageKey == messageKey ? highlight.current : nil
        return ChatFindHighlight(needle: highlight.needle, current: current)
    }

    @ViewBuilder
    private func row(_ message: UiMessage, reply: UiMessage?, isLatest: Bool, sessionId: String?, rejectedEdit: RejectedEdit?) -> some View {
        Group {
            if message.role == .user {
                // 生成图片的提问不能编辑（改写后会按文字回答重做；网页 page.tsx 的 canEdit）。
                let imageReply = reply?.role == .assistant && reply?.isImageAnswer == true
                UserTurn(
                    message: message,
                    canEdit: !imageReply,
                    editDraft: rejectedEdit?.messageId == message.id ? rejectedEdit?.text : nil,
                    busy: busy,
                    maxEditorHeight: maxEditorHeight
                ) { isEditing in
                    if isEditing {
                        let inserted = editingKeys.insert(message.key).inserted
                        scroll.setEditHold(true)
                        if inserted { editingScrollTarget = message.key }
                    } else {
                        editingKeys.remove(message.key)
                        if editingScrollTarget == message.key { editingScrollTarget = nil }
                        if editingKeys.isEmpty { scroll.setEditHold(false) }
                    }
                }
            } else {
                AssistantTurn(message: message, sessionId: sessionId, isLatest: isLatest)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .modifier(ChatRevealFlashModifier(flash: flash?.messageId == message.id ? flash : nil))
    }

    /// 聊天内查找的现在那处：先跳到那条消息（可能还没被懒加载出来），再把那一处高亮平滑地对到中间。不再跟随底部。
    /// 第二次滚的是那一处自己的滚动方块（id 就是 `ChatFindMatch`，按原生排版放在高亮的位置，`ChatFindMarker.swift`）：
    /// 同一段长文字、同一个多屏的代码块里的几处各停在各的位置；代码块、宽表格里的那一处由它们自己横向滚进来。
    /// scrollTo 不告诉滚完停在哪，而打开查找时键盘、查找栏、标签栏的安全区变化会在滚动前后陆续到达：之后约 2 秒里
    /// 按方块背后 UIView 的实际位置确认那一处在可视区里，不在就拉回来（行还没排好就再跳一次）。用户一拖、点"滚动到底部"就停。
    private func revealFind(_ proxy: ScrollViewProxy) async {
        let find = router.chatFind
        guard find.isOpen, find.revealTick > 0, let match = find.state.current else { return }
        let tick = find.revealTick
        scroll.setFindHold(true)
        scroll.beginFindReveal()
        let interactions = scroll.interactionCount
        let target: ChatFindMatch = match
        let started = Date()
        if findMarkers.view(for: target) == nil {
            proxy.scrollTo(target.messageKey, anchor: .center)
            try? await Task.sleep(nanoseconds: 60_000_000)
            if Task.isCancelled {
                ScreenshotHooks.noteChatFindReveal("tick=\(tick),checks=0,stop=cancelled-before-scroll")
                return
            }
        }
        withAnimation(reduceMotion ? nil : Animation.easeOut(duration: 0.22)) {
            proxy.scrollTo(target, anchor: .center)
        }
        // 至少看 20 次（约 2 秒，跟着陆续到达的安全区变化拉回来）；那时还没连续 3 次停在可视区里（很长的回答、
        // 几千处命中时排版慢）就接着看，最多再看 20 次。
        var visibleChecks = 0
        var attempts = 0
        var missingMarker = 0
        while attempts < 40 {
            // 第一次等平滑滚动做完。
            try? await Task.sleep(nanoseconds: attempts == 0 ? 280_000_000 : 100_000_000)
            if let stop = Self.findRevealStop(
                cancelled: Task.isCancelled,
                interacted: scroll.interactionCount != interactions,
                open: router.chatFind.isOpen,
                tickChanged: router.chatFind.revealTick != tick
            ) {
                ScreenshotHooks.noteChatFindReveal(Self.revealNote(tick, attempts, visibleChecks, missingMarker, stop, started))
                return
            }
            attempts += 1
            if let view = findMarkers.view(for: target) {
                scroll.revealFindTarget(view)
                visibleChecks = scroll.isFindTargetVisible(view) ? visibleChecks + 1 : 0
            } else {
                visibleChecks = 0
                missingMarker += 1
                proxy.scrollTo(target.messageKey, anchor: .center)
                try? await Task.sleep(nanoseconds: 60_000_000)
                if Task.isCancelled { continue }
                proxy.scrollTo(target, anchor: .center)
            }
            if attempts >= 20 && visibleChecks >= 3 { break }
        }
        ScreenshotHooks.noteChatFindReveal(Self.revealNote(tick, attempts, visibleChecks, missingMarker, "done", started))
        // CI 截图（chat-find）等它：真正滚完、画面稳定后那一处在可视区里。
        if visibleChecks >= 3 { ScreenshotHooks.noteChatFindVisible(tick: tick) }
    }

    /// 截图日志里的一次定位：看了几次、最后连续几次在可视区里、几次没找到方块、为什么停、花了几秒（主线程卡住时远超 4 秒）。
    private static func revealNote(_ tick: Int, _ checks: Int, _ stable: Int, _ missing: Int, _ stop: String, _ started: Date) -> String {
        let seconds = String(format: "%.1f", Date().timeIntervalSince(started))
        return "tick=\(tick),checks=\(checks),stable=\(stable),nomarker=\(missing),stop=\(stop),t=\(seconds)s"
    }

    /// 定位中途为什么停下（没有就是 nil）：任务被取消、用户动了列表、查找关了、又换了一处。
    private static func findRevealStop(cancelled: Bool, interacted: Bool, open: Bool, tickChanged: Bool) -> String? {
        if cancelled { return "cancelled" }
        if interacted { return "interaction" }
        if !open { return "closed" }
        if tickChanged { return "retick" }
        return nil
    }

    /// CI 截图：登记现量“现在那处此刻在不在可视区里”的方法（截图场景每次轮询都量，Release 什么也不做）。
    private func installFindProbe() {
        #if DEBUG
        guard ScreenshotHooks.isActive else { return }
        let find = router.chatFind
        let markers = findMarkers
        let controller = scroll
        ScreenshotHooks.installChatFindProbe {
            guard find.isOpen, let match = find.state.current else {
                return ChatFindTargetCheck(visible: false, detail: "match=nil")
            }
            guard let marker = markers.measuredMarker(for: match) else {
                return ChatFindTargetCheck(visible: false, detail: "marker=nil")
            }
            return controller.findTargetCheck(marker.view, tick: marker.tick)
        }
        #endif
    }

    /// 正在行内编辑某条提问时，等编辑器与键盘安全区到位后把它带进可视区；用户一拖就不再干预。
    private func revealEditingTurn(_ proxy: ScrollViewProxy) async {
        guard let target = editingScrollTarget else { return }
        let interactions = scroll.interactionCount
        for delay in [UInt64(120_000_000), UInt64(260_000_000)] {
            try? await Task.sleep(nanoseconds: delay)
            guard !Task.isCancelled, editingKeys.contains(target), scroll.interactionCount == interactions else { return }
            withAnimation(reduceMotion ? nil : Animation.easeOut(duration: 0.22)) {
                proxy.scrollTo(target, anchor: .center)
            }
        }
    }

    /// 读完后滚到那条消息、放在可视区中间并闪一下；滚到了就停止跟随（否则马上被拉回底部），
    /// 消息已不存在就恢复跟随，和平常一样停在最底部（Android SearchScreen.kt 的 revealMessage）。
    private func reveal(_ proxy: ScrollViewProxy) async {
        let state = app.chat.state
        guard let request = state.reveal else { return }
        let step = revealStep(
            requestSessionId: request.sessionId,
            activeSessionId: state.activeSessionId,
            messagesLoading: state.messagesLoading,
            messagesFailed: state.messagesFailed,
            messageIds: state.messages.map(\.id),
            messageId: request.messageId
        )
        switch step {
        case .wait:
            return
        case .notFound:
            scroll.following = true
            app.chat.consumeReveal(request.token)
        case .scroll(let index):
            guard index < state.messages.count else { return }
            let key = state.messages[index].key
            // 等这段聊天的列表排好再滚。
            try? await Task.sleep(nanoseconds: 60_000_000)
            if Task.isCancelled { return }
            scroll.following = false
            // 先跳过去（目标可能还没被懒加载出来），行高量准后再平滑地对到中间。
            proxy.scrollTo(key, anchor: .center)
            try? await Task.sleep(nanoseconds: 80_000_000)
            if Task.isCancelled { return }
            withAnimation(reduceMotion ? nil : Animation.easeOut(duration: 0.25)) {
                proxy.scrollTo(key, anchor: .center)
            }
            flash = RevealFlash(
                messageId: request.messageId,
                token: request.token,
                startMs: Int(Date().timeIntervalSince1970 * 1000)
            )
            app.chat.consumeReveal(request.token)
        }
    }
}

/// 定位到的消息闪 2 秒（search-dialog.css 的 .search-reveal-flash）：圆角 6 的黄色底 rgba(255,207,0,.42) 保持 1.2 秒，
/// 再连同 3px 的外圈 rgba(255,207,0,.5) 一起淡出。强度按开始时间算：滚出屏幕再回来接着当前进度，不从头再闪。
private struct ChatRevealFlashModifier: ViewModifier {
    let flash: RevealFlash?

    func body(content: Content) -> some View {
        content.background {
            if let flash {
                TimelineView(.animation) { context in
                    let level = flash.level(at: Int(context.date.timeIntervalSince1970 * 1000))
                    let color = Color(argb: RevealFlash.color)
                    let ring = CGFloat(RevealFlash.ringWidth)
                    let radius = CGFloat(RevealFlash.cornerRadius)
                    ZStack {
                        RoundedRectangle(cornerRadius: radius)
                            .fill(color.opacity(RevealFlash.fillAlpha * level))
                        // 外圈画在边界外面：线的中心在外扩半个线宽的地方。
                        RoundedRectangle(cornerRadius: radius + ring / 2)
                            .stroke(color.opacity(RevealFlash.ringAlpha * level), lineWidth: ring)
                            .padding(-ring / 2)
                    }
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
        }
    }
}

/// "滚动到底部"（.notion-scroll-bottom 里的 .notion-icon-button）：40 的玻璃圆（iOS 26 Liquid Glass；iOS 17–18 毛玻璃；
/// “降低透明度”时白底加描边），ArrowDown 20 / 描边 2.1。离开底部时 150ms 淡入 + 从 .95 放大。
/// 按钮在列表可见区的底边上方 8：整颗圆都在浮动输入栏的上面（不被输入栏的底条、分隔线或点按区挡住）。
private struct ChatScrollToBottomButton: View {
    let visible: Bool
    let action: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        NFGlassIconButton(Lucide.arrowDown, label: L("scroll_to_bottom"), size: 40, iconSize: 20, strokeWidth: 2.1, action: action)
            .opacity(visible ? 1 : 0)
            .scaleEffect(visible ? 1 : 0.95)
            .animation(NFMotion.unlessReduced(Animation.timingCurve(0.4, 0, 0.2, 1, duration: 0.15), reduceMotion), value: visible)
            .allowsHitTesting(visible)
            .accessibilityHidden(!visible)
            .padding(.bottom, 8)
    }
}
