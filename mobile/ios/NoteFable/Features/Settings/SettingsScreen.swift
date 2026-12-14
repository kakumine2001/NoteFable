import SwiftUI
import UIKit

// 设置（网页 SettingsDialog 的手机宽度，Android ui/SettingsDialog.kt；从侧栏打开，未登录只显示「通用」和「帮助」）。全屏，灰底（--notion-sidebar）。
// 两级（和 ChatGPT、Claude 的手机 App 一样）：先是入口列表，点一行进那一栏自己的画面。
// - 顶栏高 64、左右 16，浮在内容上面（#195 `nfFloatingHeader`）：卡片从它下面滚过（iOS 26 系统的滚动边缘效果；
//   iOS 17–18 是 Material.bar 底；减弱透明度时是不透明的 --notion-sidebar 底，都没有分隔线）。顶栏不跟着换画面的横移走。
//   行首 44 的玻璃圆按钮（`NFGlassIconButton`，1px 细线；列表上是"关闭" X 18，一栏里是"返回" ArrowLeft 20），
//   标题在整条顶栏的正中，17/650 墨色（列表上是"设置"，一栏里是那一栏的名字；普通文字，不放在玻璃上）；行尾空着（留 44，让标题居中）。
// - 下面是左右 16、上 8、下 32 的滚动区。名字、头像、语言保存失败的提示在它的最上面，列表和每一栏里都有。
// - 入口列表（.settings-home）：登录后最上面是账号行（头像、名字、邮箱，点了进"账号"），下面 24 是各栏的卡片（通用、个性化、方案、帮助）；
//   访客只有通用、帮助两行。
// - 一栏的画面只有那一栏的内容，没有栏标题（名字在顶栏上）。卡片都是白底、1px 细线、圆角 20：
//   通用（语言、外观、图标）；个性化（自定义指令）；方案；账号（个人资料，下面 24 是退出登录、删除账号）；帮助（官网、隐私、条款、特商法标示）。
// - 换画面：200ms cubic-bezier(.2,.8,.2,1)，新画面淡入并横移 16（进一栏从行尾一侧来，回列表从行首一侧来，从右到左的界面里反过来），
//   旧画面直接消失。"减弱动态效果"时没有，刚打开时的列表也没有。换了以后从最上面开始看。
// 资料、语言和图标改了就存。只有自定义指令要按"保存"：改了以后下方浮出"未保存的更改"条（放弃 / 保存），
// 保存或放弃之前不关、也不回列表（只让那条晃一下）。保存后留在设置里，标题右边显示"已保存"。
// 什么时候能关、能回列表、被拦下来时切到哪一栏，规则都在 Core 的 `SettingsDialogModel`。
// 右滑返回（RTL 为左滑）：窄屏下二级页整屏跟手滑回入口列表（列表 30% 视差与 8% 压暗），入口列表整屏跟手滑出关闭设置；
// 宽屏双栏（iPad / 展开态 iPhone Duo）沿行首 44pt 滑出关闭设置；有未保存自定义指令 / 头像上传 / 保存删除中时呈阻尼橡皮筋并触发拦截提示。
// 读屏的"返回"手势走 `requestClose`，一次退一步。

/// 设置面板的内容：每次打开建一份新的状态（上一次的错误、没存的指令不带进来）。由 `accountOverlays()` 放进 `.nfPanel(style: .settings)`。
struct SettingsScreenHost: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var model: SettingsDialogModel?
    @State private var plan: PlanSettingsModel?

    init() {}

    var body: some View {
        ZStack {
            if let model {
                SettingsScreen(model: model, plan: plan, user: app.account.state.user)
            } else {
                Sm.sidebar.ignoresSafeArea()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            let signedIn = app.account.state.user != nil
            if model == nil {
                let created = makeModel()
                if let page = router.settingsInitialPage,
                   signedIn || page == .general || page == .help {
                    created.show(page)
                }
                model = created
            }
            if plan == nil, signedIn {
                let account = app.account
                plan = PlanSettingsModel(initialPlan: account.cachedPlan(), load: { await account.loadPlan() })
            }
        }
    }

    private func makeModel() -> SettingsDialogModel {
        let app = self.app
        let router = self.router
        return SettingsDialogModel(
            account: app.account,
            // 退出后按新的匿名身份重新加载（AppEnvironment.signOut 里通知）。
            onSignOut: { Task { @MainActor in await app.signOut() } },
            deleteAccount: { await app.deleteAccount() },
            onClose: { router.settingsOpen = false }
        )
    }
}

private enum SettingsSwipeKind {
    case pageBack(blocked: Bool)
    case close(blocked: Bool)
}

struct SettingsScreen: View {
    private static let swipeLeaveDuration: Duration = NotePagePush.leaveDuration
    private static let swipeSettleDuration: Duration = .milliseconds(380)

    let model: SettingsDialogModel
    let plan: PlanSettingsModel?
    let user: AccountUser?

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(NFOverlayCenter.self) private var overlayCenter: NFOverlayCenter?
    @Environment(\.nfPanelKeyboardInset) private var panelKeyboardInset
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.openURL) private var openURL

    /// 窄屏二级页跟手滑回入口列表的位移（pt，往行尾为正）。
    @State private var pageBackDrag: CGFloat? = nil
    @State private var pageBackLeaving = false
    /// 取消或阻尼回弹期间保持底层列表与不透明背景挂载，直到弹簧动画收尾，避免卡片缝隙透底闪烁。
    @State private var pageBackSettling = false
    /// 整个设置面板跟手滑出关闭的位移（pt，往行尾为正）。
    @State private var closeDrag: CGFloat? = nil
    @State private var closeLeaving = false
    @State private var closeSettling = false
    /// 由跟手右滑回到入口列表时跳过下一次淡入横移动画，避免已就位的列表闪烁。
    @State private var suppressNextHomeEntrance = false
    @State private var openGuideOnDismiss = false
    @State private var activeSwipe: SettingsSwipeKind? = nil
    @State private var leaveTask: Task<Void, Never>?
    @State private var settleTask: Task<Void, Never>?

    var body: some View {
        let account = app.account.state
        let state = model.state
        let dirty = model.dirty
        let signedIn = user != nil
        let page = state.page.flatMap { (signedIn || $0 == .general || $0 == .help) ? $0 : nil }
        let rtl = layoutDirection == .rightToLeft
        let hasChildOverlay = !(overlayCenter?.ids.isEmpty ?? true)
        GeometryReader { bounds in
            // 宽且足够高的窗口（iPad、展开态 iPhone Duo 竖/横屏）：左边常驻入口列表（260–280pt），右边是选中的一栏；窄屏或横屏手机维持两级切换。
            let windowHeight = Double(bounds.size.height + bounds.safeAreaInsets.top + bounds.safeAreaInsets.bottom)
            let availableWidth = Double(bounds.size.width)
            let split = AdaptiveLayout.supportsDockedSidebar(
                windowWidth: availableWidth,
                windowHeight: windowHeight,
                presenting: false
            )
            let panelWidth = bounds.size.width
            // 含左右安全区的整窗宽度：背景铺满安全区外，横屏刘海屏滑出时必须移出整窗宽度以免行尾残留边条。
            let fullWidth = bounds.size.width + bounds.safeAreaInsets.leading + bounds.safeAreaInsets.trailing
            let swipeMode: SwipeBackMode = hasChildOverlay
                ? .disabled
                : SwipeBackLogic.settingsMode(
                    split: split,
                    photoCropping: state.picked,
                    pickerOpen: state.pickerOpen,
                    leadingSafeAreaInset: Double(bounds.safeAreaInsets.leading)
                )
            let blocked = model.isLocked || model.photoBusy || dirty
            let activePageDrag: CGFloat = reduceMotion ? 0 : min(max(pageBackDrag ?? 0, 0), fullWidth)
            let pageDragging = !reduceMotion && !split && page != nil && (pageBackDrag != nil || pageBackLeaving || pageBackSettling)
            let pageReveal: CGFloat = pageBackLeaving ? 1 : (fullWidth > 0 ? activePageDrag / fullWidth : 0)
            let activeCloseDrag: CGFloat = reduceMotion ? 0 : min(max(closeDrag ?? 0, 0), fullWidth)
            let closeDragging = !reduceMotion && (closeDrag != nil || closeLeaving || closeSettling)
            let closeReveal: CGFloat = closeLeaving ? 1 : (fullWidth > 0 ? activeCloseDrag / fullWidth : 0)

            ZStack {
                if closeDragging {
                    Color.black.opacity((1 - closeReveal) * 0.14)
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }

                ScrollViewReader { proxy in
                    HStack(spacing: 0) {
                        if split {
                            scrollBody(account: account, dirty: dirty) { homeContent }
                                .frame(width: CGFloat(AdaptiveLayout.sidebarWidth(forWindowWidth: availableWidth)))
                            Divider()
                        }
                        // 入口列表和一栏的画面各是一个滚动区：换画面就是换一个新的，所以总是从最上面开始（网页 scrollTop = 0）。
                        // 这里不用 transition：旧画面要马上没有（网页 display: none），新画面出现时自己从起点动到位（SettingsEntrance）。
                        // 只有在列表和一栏之间换才重新出场（网页：animation-name 变了才重新播放）；从一栏直接换到另一栏时不动。
                        let animated = state.navigated && !reduceMotion
                        ZStack(alignment: .top) {
                            if let page {
                                if pageDragging {
                                    scrollBody(account: account, dirty: dirty) {
                                        homeContent
                                    }
                                    .offset(x: -(1 - pageReveal) * panelWidth * NotePagePush.parallax)
                                    .overlay {
                                        Color.black.opacity((1 - pageReveal) * NotePagePush.dim)
                                            .ignoresSafeArea()
                                            .allowsHitTesting(false)
                                    }
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                                }
                                SettingsEntrance(offset: entranceOffset(forward: true), animated: animated) {
                                    scrollBody(account: account, dirty: dirty) {
                                        pageContent(page, state)
                                    }
                                    // 被拦下来、从一栏直接换到另一栏时（保存失败等）也换一个新的滚动区。
                                    .id(page)
                                }
                                .background {
                                    if pageDragging {
                                        Sm.sidebar.ignoresSafeArea()
                                    }
                                }
                                .shadow(
                                    color: activePageDrag > 0 ? Color.black.opacity(0.10 * (1 - pageReveal)) : .clear,
                                    radius: 16,
                                    x: rtl ? 4 : -4,
                                    y: 0
                                )
                                .offset(x: pageBackLeaving ? fullWidth : activePageDrag)
                            } else if split {
                                scrollBody(account: account, dirty: dirty) { pageContent(.general, state) }
                            } else {
                                SettingsEntrance(
                                    offset: entranceOffset(forward: false),
                                    animated: animated && !suppressNextHomeEntrance
                                ) {
                                    scrollBody(account: account, dirty: dirty) {
                                        homeContent
                                    }
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .task(id: ScreenshotHooks.sceneTick) {
                        await showScreenshotPage(proxy)
                    }
                }
                // 顶栏浮在滚动区上面，放在 SettingsEntrance 外面：换画面时只有内容横移，顶栏不动。
                .nfFloatingHeader(edge: .top, solidFill: Sm.sidebar, divider: false) {
                    topBar(pageBackLeaving ? nil : page, split: split)
                        .padding(.horizontal, NFChromeMetrics.sideInset)
                        .frame(height: 64)
                        // 浮动顶栏排在滚动区后面（safeAreaBar）：读屏仍然先念顶栏，换画面后从"返回"/"关闭"接着念。
                        .accessibilityElement(children: .contain)
                        .accessibilitySortPriority(1)
                }
                .overlay(alignment: .bottom) {
                    ZStack {
                        if dirty {
                            SettingsUnsavedBar(
                                attention: state.attention, busy: state.busy,
                                onDiscard: { model.discard() }, onSave: { model.save() }
                            )
                            .transition(reduceMotion ? AnyTransition.opacity : AnyTransition.nfRise(offsetY: 16))
                        }
                    }
                    .padding(16)
                    .animation(reduceMotion ? nil : NFMotion.emphasized(0.2), value: dirty)
                }
                // 软键盘避让只缩内容区，底色继续铺满键盘背后，避免 iOS 26 半透明键盘后透出主界面。
                .padding(.bottom, panelKeyboardInset)
                .background(Sm.sidebar.ignoresSafeArea())
                .shadow(
                    color: activeCloseDrag > 0 ? Color.black.opacity(0.12 * (1 - closeReveal)) : .clear,
                    radius: 18,
                    x: rtl ? 4 : -4,
                    y: 0
                )
                .offset(x: closeLeaving ? fullWidth : activeCloseDrag)
                .onChange(of: split) { _, _ in
                    resetSwipeState()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // 挂在静止外层（不在 .offset(x:) 内），铺满全部安全区以兼容横屏刘海物理边缘与单手下半屏右滑返回。
            .background {
                SwipeBackGestureProbe(
                    mode: swipeMode,
                    rtl: rtl,
                    allowWebViewScrollWait: false,
                    ignoreTextInputs: true,
                    isIdle: !pageBackLeaving && !closeLeaving,
                    onBegan: {
                        settleTask?.cancel()
                        settleTask = nil
                        pageBackSettling = false
                        closeSettling = false
                        if !split && page != nil {
                            activeSwipe = .pageBack(blocked: blocked)
                        } else {
                            activeSwipe = .close(blocked: blocked)
                        }
                    },
                    onChanged: { inward, began, containerWidth in
                        guard let kind = activeSwipe, !reduceMotion else { return }
                        switch kind {
                        case .pageBack(let isBlocked):
                            let d = SwipeBackLogic.dragDistance(
                                inwardTranslation: Double(inward),
                                beganInwardOffset: Double(began),
                                containerWidth: Double(containerWidth),
                                blocked: isBlocked
                            )
                            pageBackDrag = CGFloat(d)
                        case .close(let isBlocked):
                            let d = SwipeBackLogic.dragDistance(
                                inwardTranslation: Double(inward),
                                beganInwardOffset: Double(began),
                                containerWidth: Double(containerWidth),
                                blocked: isBlocked
                            )
                            closeDrag = CGFloat(d)
                        }
                    },
                    onEnded: { inward, velocity, containerWidth in
                        guard let kind = activeSwipe else { return }
                        activeSwipe = nil
                        switch kind {
                        case .pageBack(let isBlocked):
                            if isBlocked {
                                snapPageBack()
                                if SwipeBackLogic.shouldTriggerBlockedFeedback(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity)
                                ) {
                                    model.backHome()
                                }
                            } else if reduceMotion {
                                if SwipeBackLogic.shouldCommitNonInteractive(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity)
                                ) {
                                    dismissKeyboard()
                                    model.backHome()
                                }
                            } else {
                                guard SwipeBackLogic.shouldCommitInteractive(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity),
                                    containerWidth: Double(containerWidth)
                                ) else {
                                    snapPageBack()
                                    return
                                }
                                dismissKeyboard()
                                withAnimation(NotePagePush.animation) {
                                    pageBackLeaving = true
                                    pageBackDrag = nil
                                }
                                leaveTask?.cancel()
                                leaveTask = Task { @MainActor in
                                    try? await Task.sleep(for: Self.swipeLeaveDuration)
                                    guard !Task.isCancelled else { return }
                                    leaveTask = nil
                                    suppressNextHomeEntrance = true
                                    model.backHome()
                                    if model.state.page != nil {
                                        suppressNextHomeEntrance = false
                                        pageBackSettling = true
                                        withAnimation(NotePagePush.animation) {
                                            pageBackLeaving = false
                                        }
                                        scheduleSettleReset()
                                    } else {
                                        pageBackLeaving = false
                                    }
                                }
                            }
                        case .close(let isBlocked):
                            if isBlocked {
                                snapCloseBack()
                                if SwipeBackLogic.shouldTriggerBlockedFeedback(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity)
                                ) {
                                    model.closeAll()
                                }
                            } else if reduceMotion {
                                if SwipeBackLogic.shouldCommitNonInteractive(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity)
                                ) {
                                    dismissKeyboard()
                                    model.closeAll()
                                }
                            } else {
                                guard SwipeBackLogic.shouldCommitInteractive(
                                    inwardTranslation: Double(inward),
                                    inwardVelocity: Double(velocity),
                                    containerWidth: Double(containerWidth)
                                ) else {
                                    snapCloseBack()
                                    return
                                }
                                dismissKeyboard()
                                withAnimation(NotePagePush.animation) {
                                    closeLeaving = true
                                    closeDrag = nil
                                }
                                leaveTask?.cancel()
                                leaveTask = Task { @MainActor in
                                    try? await Task.sleep(for: Self.swipeLeaveDuration)
                                    guard !Task.isCancelled else { return }
                                    leaveTask = nil
                                    model.closeAll()
                                    // closeAll 同步更新 router.settingsOpen：关闭成功时保持滑出态让面板安静淡出，
                                    // 只有被异步出现的未保存改动 / 锁状态拦住时才滑回原位。
                                    if router.settingsOpen {
                                        closeSettling = true
                                        withAnimation(NotePagePush.animation) {
                                            closeLeaving = false
                                        }
                                        scheduleSettleReset()
                                    }
                                }
                            }
                        }
                    },
                    onCancelled: {
                        activeSwipe = nil
                        if pageBackDrag != nil { snapPageBack() }
                        if closeDrag != nil { snapCloseBack() }
                    }
                )
                .ignoresSafeArea()
            }
        }
        // 账号的资料变了（保存成功、失败回滚）：没在编辑时名字输入框跟着走。
        .onChange(of: user) { _, _ in model.userChanged() }
        // 换了画面：读屏从新画面的开头（顶栏的按钮）接着念（网页把焦点移到"返回"上），并清理未完成的拖动状态。
        .onChange(of: page) { _, nextPage in
            resetSwipeState()
            if nextPage != nil {
                suppressNextHomeEntrance = false
            }
            UIAccessibility.post(notification: .screenChanged, argument: nil)
        }
        .onDisappear {
            resetSwipeState()
            if openGuideOnDismiss && !router.settingsOpen && !app.aiConsent.isPromptPresented {
                app.onboarding.openManually()
            }
        }
        // 读屏的"返回"手势（两指搓擦）= 网页的 Esc：一次退一步。
        .accessibilityAction(.escape) { model.requestClose() }
    }

    private func snapPageBack() {
        if !reduceMotion {
            pageBackSettling = true
        }
        withAnimation(NFMotion.unlessReduced(NotePagePush.animation, reduceMotion)) {
            pageBackDrag = nil
        }
        if !reduceMotion {
            scheduleSettleReset()
        }
    }

    private func snapCloseBack() {
        if !reduceMotion {
            closeSettling = true
        }
        withAnimation(NFMotion.unlessReduced(NotePagePush.animation, reduceMotion)) {
            closeDrag = nil
        }
        if !reduceMotion {
            scheduleSettleReset()
        }
    }

    private func scheduleSettleReset() {
        settleTask?.cancel()
        settleTask = Task { @MainActor in
            try? await Task.sleep(for: Self.swipeSettleDuration)
            guard !Task.isCancelled else { return }
            settleTask = nil
            pageBackSettling = false
            closeSettling = false
        }
    }

    private func resetSwipeState() {
        leaveTask?.cancel()
        leaveTask = nil
        settleTask?.cancel()
        settleTask = nil
        activeSwipe = nil
        pageBackDrag = nil
        pageBackLeaving = false
        pageBackSettling = false
        closeDrag = nil
        closeLeaving = false
        closeSettling = false
    }

    private func dismissKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    // MARK: 顶栏

    /// .settings-header（手机）：三列 44 | 1fr | 44、间距 8（左右 16、高 64 由放它的地方加）。标题在中间那一列里居中，
    /// 所以也在整条顶栏的正中。行首是玻璃圆按钮（这条顶栏唯一的玻璃，也放在一个 GlassEffectContainer 里）。
    /// 宽窗口（左边常驻入口列表）时行首总是"关闭"，标题是右边那一栏的名字（还没选时是"通用"）。
    private func topBar(_ page: SettingsPage?, split: Bool) -> some View {
        let home = split || page == nil
        return NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
            HStack(spacing: 8) {
                NFGlassIconButton(
                    home ? Lucide.x : Lucide.arrowLeft,
                    label: L(home ? "close" : "back"),
                    size: NFChromeMetrics.control,
                    iconSize: home ? 18 : 20,
                    stroke: Sm.border
                ) {
                    // 列表上和宽窗口里是关闭（网页 closeAll），窄窗口的一栏里是回列表（网页 backHome）；拦不拦由模型决定。
                    if split || page == nil {
                        model.closeAll()
                    } else {
                        model.backHome()
                    }
                }
                .accessibilityIdentifier("settings.header.leading")
                Text(L(page?.titleKey ?? (split ? "settings_general" : "acct_settings")))
                    .font(.nf(17, weight: 650))
                    .foregroundStyle(Sm.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("settings.header.title")
                // 行尾那一列空着，只为让标题居中。
                Color.clear
                    .frame(width: NFChromeMetrics.control, height: NFChromeMetrics.control)
                    .accessibilityHidden(true)
            }
        }
    }

    // MARK: 截图场景

    /// settings-page：进"通用"，打开图标的角色选择（这一栏最长的样子），滚到这张卡片的底，让卡片从浮动顶栏下面过去。
    /// 内容不够一屏时滚不动（系统把位置夹在范围里），画面停在原处。
    private func showScreenshotPage(_ proxy: ScrollViewProxy) async {
        guard ScreenshotHooks.isActive, ScreenshotHooks.scene == .settingsPage else { return }
        try? await Task.sleep(for: .milliseconds(150))
        guard !Task.isCancelled, ScreenshotHooks.consume(.settingsPage) else { return }
        model.show(.general)
        model.setAppIconPicking(true)
        // 换画面的出场（200ms）走完、角色网格排好。
        try? await Task.sleep(for: .milliseconds(450))
        proxy.scrollTo(SettingsScreenshotAnchor.generalCard, anchor: .bottom)
        try? await Task.sleep(for: .milliseconds(300))
        ScreenshotHooks.markReady(.settingsPage)
    }

    // MARK: 滚动区

    /// .settings-body（手机）：左右 16、上 8、下 32；"未保存的更改"条出来时下面多留出条的高度（.has-unsaved，96），最后一块不被挡住。
    /// 最上面是名字、头像、语言保存失败的提示（.settings-save-error，下距 12）：列表和每一栏里都在。
    private func scrollBody<Content: View>(account: AccountUiState, dirty: Bool, @ViewBuilder content: () -> Content) -> some View {
        let inner = content()
        return ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 0) {
                if user != nil, let error = account.profileError {
                    SettingsErrorLine(profileErrorText(error, app.systemText))
                        .padding(.bottom, 12)
                }
                inner
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, dirty ? 96 : 32)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    /// 新画面的出场（网页 settings-page-forward / settings-page-back 的 16px）：进一栏从行尾一侧来，回列表从行首一侧来。
    /// SwiftUI 在 RTL 下自动镜像 offset(x:)，不要再乘方向系数，与右滑返回保持一致。
    private func entranceOffset(forward: Bool) -> CGFloat {
        forward ? 16 : -16
    }

    // MARK: 入口列表

    /// .settings-home：登录后最上面是账号行，下面 24 是各栏的行（不含"账号"以免重复）；访客是通用与帮助。
    private var homeContent: some View {
        let pages = SettingsPage.homePages(signedIn: user != nil)
        return VStack(alignment: .leading, spacing: 24) {
            if let user {
                SettingsIdentityCard(user: user) { model.show(.account) }
            }
            SettingsCard {
                ForEach(pages, id: \.self) { page in
                    SettingsHomeRow(L(page.titleKey), icon: page.icon, divided: page != pages.first) {
                        model.show(page)
                    }
                    .accessibilityIdentifier("settings.row.\(page.rawValue)")
                }
            }
        }
    }

    // MARK: 各栏

    /// 一栏的内容（网页 .settings-group.is-active；"账号"是个人资料和账号两块，间距 24）。
    @ViewBuilder
    private func pageContent(_ page: SettingsPage, _ state: SettingsDialogState) -> some View {
        switch page {
        case .general:
            SettingsCard {
                LanguageSettingsRowView(user: user)
                SettingsRowDivider()
                ThemeSettingsRowView()
                SettingsRowDivider()
                AppIconSettings(model: model)
            }
            // 截图场景 settings-page 滚到这里（固定的 id，不影响视图的身份）。
            .id(SettingsScreenshotAnchor.generalCard)
            SettingsCard(padded: true) {
                AiConsentSettingsSection { openSite("/privacy") }
            }
            .padding(.top, 24)
        case .personalization:
            if user != nil {
                SettingsCard(padded: true) {
                    CustomInstructionsSection(model: model)
                    if let error = state.error {
                        SettingsErrorLine(error.text("acct_err_save_custom_instructions", app.systemText))
                            .padding(.top, 12)
                    }
                }
            }
        case .plan:
            if let plan {
                SettingsCard(padded: true) {
                    PlanSettingsCard(model: plan)
                }
            }
        case .account:
            if let user {
                SettingsCard(padded: true) {
                    ProfileSettings(model: model, user: user)
                }
                SettingsCard {
                    SettingsRowButton(L("sign_out"), icon: Lucide.logOut) { model.signOut() }
                        .disabled(!model.signOutEnabled)
                    SettingsRowDivider()
                    DeleteAccountSection(model: model)
                }
                .padding(.top, 24)
            }
        case .help:
            SettingsCard {
                SettingsRowButton(L("onboarding_entry"), icon: Lucide.bookOpen) {
                    model.closeAll()
                    // 未保存的修改或上传中的头像会拦住关闭；只在面板真的退出后接上指南。
                    openGuideOnDismiss = !router.settingsOpen
                }
                .accessibilityIdentifier("settings.quickGuide")
                SettingsRowDivider()
                SettingsRowButton(L("visit_website"), icon: Lucide.info, trailingIcon: Lucide.externalLink) {
                    openSite("/?intro")
                }
                SettingsRowDivider()
                SettingsRowButton(L("privacy"), icon: Lucide.shield, trailingIcon: Lucide.externalLink) {
                    openSite("/privacy")
                }
                SettingsRowDivider()
                SettingsRowButton(L("terms"), icon: Lucide.fileText, trailingIcon: Lucide.externalLink) {
                    openSite("/terms")
                }
                SettingsRowDivider()
                SettingsRowButton(L("commercial_disclosure"), icon: Lucide.scale, trailingIcon: Lucide.externalLink) {
                    openSite("/legal-notice")
                }
            }
        }
    }

    private func openSite(_ path: String) {
        guard let url = URL(string: app.siteUrl + path) else { return }
        openURL(url)
    }
}

/// 截图场景里 `ScrollViewReader` 滚动的目标。
private enum SettingsScreenshotAnchor {
    static let generalCard = "settings-general-card"
}

// MARK: - 第三方 AI 数据共享（App Store 审核指南 5.1.2(i)）

private struct AiConsentSettingsSection: View {
    let onOpenPrivacy: () -> Void

    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let binding = Binding<Bool>(
            get: { app.aiConsent.granted },
            set: { app.aiConsent.setGranted($0) }
        )
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: binding) {
                Text(L("ios_ai_consent_setting_title"))
                    .font(.nf(15, weight: 500))
                    .foregroundStyle(Sm.ink)
            }
            .tint(Sm.blue)
            .accessibilityIdentifier("settings.aiConsentToggle")

            SettingsHelpLine(L("ios_ai_consent_setting_help"))

            Button(action: onOpenPrivacy) {
                HStack(spacing: 4) {
                    Text(L("privacy"))
                        .font(.nf(13, weight: 500))
                    LucideIcon(Lucide.externalLink, size: 13, color: Sm.blue)
                        .accessibilityHidden(true)
                }
                .foregroundStyle(Sm.blue)
            }
            .buttonStyle(.plain)
            .padding(.top, 4)
        }
    }
}

// MARK: - 自定义指令

/// 自定义指令：标题 15/500 + 右边的计数 12 灰（读到后才有；刚保存完换成绿色的"✓ 已保存"12/500）、说明 13 灰、
/// 读取中 / 失败 + 重试、输入框。
private struct CustomInstructionsSection: View {
    let model: SettingsDialogModel

    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let state = model.state
        HStack(alignment: .lastTextBaseline, spacing: 8) {
            Text(L("acct_custom_instructions"))
                .font(.nf(15, weight: 500))
                .nfLineHeight(22.5, fontSize: 15)
                .foregroundStyle(Sm.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            if model.saved {
                HStack(spacing: 4) {
                    LucideIcon(Lucide.check, size: 13, color: settingsSavedGreen)
                    Text(L("save_saved"))
                        .font(.nf(12, weight: 500))
                        .foregroundStyle(settingsSavedGreen)
                }
                .accessibilityElement(children: .combine)
            } else if let count = model.instructionsCount {
                Text(count)
                    .font(.nf(12))
                    .foregroundStyle(Sm.muted)
                    .monospacedDigit()
            }
        }
        SettingsHelpLine(L("acct_custom_instructions_help"))
        if let loadError = state.loadError {
            SettingsErrorLine(loadError.text("acct_err_load_custom_instructions", app.systemText))
                .padding(.top, 12)
            NotionButton(L("try_again")) { model.retryLoad() }
                .padding(.top, 8)
        } else if state.initial == nil {
            SettingsLoadingLine()
        } else {
            SettingsInstructionsField(
                text: Binding(get: { model.state.instructions }, set: { model.setInstructions($0) }),
                label: L("acct_custom_instructions"),
                placeholder: L("acct_custom_instructions_placeholder")
            )
            .disabled(state.busy || !state.verified)
        }
    }
}

/// textarea.settings-textarea（手机）：上距 12、最小高 240、1px 深描边、圆角 10、内边距 10×12、16 / 行高 1.55；
/// 聚焦时蓝边 + 外侧 3px 的 rgba(35,131,226,.16) 光圈。
private struct SettingsInstructionsField: View {
    @Binding var text: String
    let label: String
    let placeholder: String

    @FocusState private var focused: Bool

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        // 行高 24.8：比字体自然行高多出来的部分当行距。
        let spacing: CGFloat = 24.8 - 16 * 1.193
        TextEditor(text: $text)
            .font(.nf(16))
            .lineSpacing(spacing)
            .foregroundStyle(Sm.text)
            .tint(Sm.text)
            .scrollContentBackground(.hidden)
            .focused($focused)
            // TextEditor 自带上下 8、左右 5 的留白，补到 10×12。
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .frame(minHeight: 240, maxHeight: 480)
            .background(alignment: .topLeading) {
                if text.isEmpty {
                    Text(placeholder)
                        .font(.nf(16))
                        .lineSpacing(spacing)
                        .foregroundStyle(Sm.faint)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .background(Sm.surface, in: shape)
            .overlay { shape.strokeBorder(focused ? Sm.blue : Sm.borderStrong, lineWidth: 1) }
            .background {
                // 光圈画在描边外侧 3px。
                RoundedRectangle(cornerRadius: 17, style: .continuous)
                    .fill(focused ? Sm.focusRing : Color.clear)
                    .padding(-3)
            }
            .padding(.top, 12)
            .accessibilityLabel(label)
    }
}

/// 新画面的出场（网页 settings-page-forward / settings-page-back）：从横向 `offset` 外淡入，200ms cubic-bezier(.2,.8,.2,1)。
/// 每个画面一个：这个视图出现时自己从起点动到位，所以旧画面不用留着陪它。`animated` 为 false 时（"减弱动态效果"、
/// 刚打开的列表）一出现就在位。
private struct SettingsEntrance<Content: View>: View {
    private let offset: CGFloat
    private let content: Content
    @State private var shown: Bool

    init(offset: CGFloat, animated: Bool, @ViewBuilder content: () -> Content) {
        self.offset = offset
        self.content = content()
        _shown = State(initialValue: !animated)
    }

    var body: some View {
        content
            .offset(x: shown ? 0 : offset)
            .opacity(shown ? 1 : 0)
            .onAppear {
                if shown { return }
                withAnimation(NFMotion.emphasized(0.2)) { shown = true }
            }
    }
}
