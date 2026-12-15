import SwiftUI
import UIKit

/// 整个界面的根（Android `ui/NoteFableRoot.kt`）：
/// - 内层：底部原生 `TabView`（聊天 / 工作区 / 搜索），编辑器或幻灯片放映中隐藏底栏；
/// - 外层：自适应侧栏壳层（宽窗口常驻 280pt 侧栏 + 详情双栏并排、可手动收起；窄窗口交互式行首推入圆角抽屉，单一结构身份保证横竖屏 / 分屏 / 折叠切换不丢选中项和未保存草稿）；
/// - 顶层：登录、设置、回收站 `.nfSheet`、全局 `.nfOverlayHost()` 与独立窗口 `.toastHost(tabBarVisible:tab:leadingInset:)`。
struct RootView: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    /// 整个工作区共用的常驻 /note-embed WKWebView 池：列表读到后预热，按身份变化 / 后台 / 内存警告释放，停着太久换新。
    @State private var noteEditorPool = NoteEditorPool()
    /// 常驻 WebView 停着太久被换掉时加一：再预热一个新的。
    @State private var rewarmTick = 0

    init() {}

    var body: some View {
        @Bindable var router = router
        let fullScreenWizard = app.notes.state.slidesWizard?.editor == nil ? app.notes.state.slidesWizard : nil
        let editorWizardShown = app.notes.state.slidesWizard?.editor != nil && app.notes.state.slidesWizard?.shown == true
        let fullScreenAiGenerate = app.notes.state.aiGenerate?.editor == nil ? app.notes.state.aiGenerate : nil
        let editorAiGenerateShown = app.notes.state.aiGenerate?.editor != nil && app.notes.state.aiGenerate?.shown == true
        let fullScreenPptxImport = app.notes.state.pptxImport?.editor == nil ? app.notes.state.pptxImport : nil
        let editorPptxImportShown = app.notes.state.pptxImport?.editor != nil && app.notes.state.pptxImport?.shown == true
        let hasFullScreenOverlay = fullScreenWizard != nil || fullScreenAiGenerate != nil || fullScreenPptxImport != nil
        let hideTabBar = hasFullScreenOverlay || (router.selectedTab == .workspace && (app.notes.state.open != nil || app.notes.state.presenting))
        let isEditorVisible = router.selectedTab == .workspace && app.notes.state.open != nil
        // 工作区首页显示着时，最近改过的几篇交给网页编辑器先读好（打开时不用再等）。
        let onWorkspaceHome = router.selectedTab == .workspace && app.notes.state.open == nil && !hasFullScreenOverlay
        let recentPages = onWorkspaceHome ? app.notes.recentPages(limit: 4) : []
        let warmKey = WorkspaceWarmKey(
            active: scenePhase == .active,
            loaded: app.notes.state.loaded,
            identity: app.identityGeneration,
            rewarm: rewarmTick,
            recent: recentPages.map(\.id)
        )
        let allowEdgeDrawer = !hasFullScreenOverlay && !editorWizardShown && !editorAiGenerateShown && !editorPptxImportShown && !(router.selectedTab == .workspace && (app.notes.state.editorCapturesEdgeSwipes || app.notes.state.presenting))

        ZStack {
            AdaptiveSidebarShell(
                isOpen: $router.drawerOpen,
                dockedVisible: router.dockedSidebarVisible,
                presenting: app.notes.state.presenting,
                edgeOpens: allowEdgeDrawer,
                isEditorVisible: isEditorVisible,
                onDockedChange: { docked, width in router.setSidebarDocked(docked, width: width) },
                onCollapseDocked: { router.closeSidebar() }
            ) {
                DrawerPanel()
            } content: {
                mainTabs(hideTabBar: hideTabBar)
            }
            if let wizard = fullScreenWizard {
                SlidesWizardScreen(wizard: wizard)
                    .transition(.opacity)
            } else if let aiGenerate = fullScreenAiGenerate {
                AiGenerateScreen(aiGenerate: aiGenerate)
                    .transition(.opacity)
            } else if let pptxImport = fullScreenPptxImport {
                PptxImportScreen(pptxImport: pptxImport)
                    .transition(.opacity)
            }
        }
        .environment(noteEditorPool)
        .onAppear {
            noteEditorPool.bind(app: app)
            noteEditorPool.onIdleDestroyed = { rewarmTick &+= 1 }
        }
        // 启动、回到前台、换身份、列表读到、工作区首页的最近页面变了：提前读列表、预热网页编辑器、先读最近的页面。
        .onChange(of: warmKey, initial: true) { _, _ in
            warmWorkspace(recent: recentPages)
        }
        .onDisappear {
            noteEditorPool.destroy()
        }
        // 每次侧栏变为可见（含宽屏启动常驻、重新展开常驻侧栏、或窄屏打开抽屉）都刷新聊天、项目与笔记列表，拿到其它设备或网页上的新内容。
        .onChange(of: router.isSidebarVisible, initial: true) { _, visible in
            if visible { refreshDrawerLists() }
        }
        // 同步 Core 工作区状态变化（例如空聊天底部最近笔记的“查看全部”切换到工作区，或笔记里切回聊天）。
        .onChange(of: app.notes.state.workspace) { old, new in
            if new == .chat && old != .chat {
                app.chat.refreshActiveQuietly()
                router.consumePendingShares()
                if router.selectedTab != .search { router.selectedTab = .chat }
            } else if new == .notes && old != .notes {
                if router.selectedTab != .search { router.selectedTab = .workspace }
            }
        }
        // 离开未保存的笔记被拒绝时（窄屏抽屉或搜索页）收起遮挡以展示编辑器里的保存失败提示；宽屏常驻侧栏不遮挡编辑器，保持原状。
        .onChange(of: app.notes.leaveBlockedCount) { _, _ in
            if router.drawerOpen { router.dismissDrawer() }
            if router.selectedTab != .workspace {
                router.selectedTab = .workspace
            }
        }
        // 登录 / 退出后：旧身份的窗口关掉，常驻 WebView 与其缓存一并销毁；宽屏常驻侧栏可见时顺带刷新工作区笔记列表。
        .onChange(of: app.identityGeneration) { _, _ in
            noteEditorPool.destroy()
            router.onIdentityChanged()
            if router.isSidebarVisible { app.notes.refresh() }
        }
        // App 退到后台保留约 5 分钟宽限期；回到前台对账（超期释放并重新预热，未超期直接复用并探活）。
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                noteEditorPool.onBackground()
            } else if phase == .active {
                noteEditorPool.onForeground()
            }
        }
        // 系统内存紧张且当前停留在列表 / 聊天时，立刻释放热缓存 WebView。
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            noteEditorPool.releaseForMemoryPressure()
        }
        .accountOverlays()
        // 「画成图」的进度窗口：回答的菜单（聊天）和笔记的菜单（编辑页）都从这里开。
        .drawDiagramDialog()
        .noteTrashSheet()
        // 画布提案（白板 / 幻灯片）改前・改后可视化预览弹层。
        .sheet(item: $router.previewProposal) { proposal in
            ProposalPreviewSheet(proposal: proposal)
                .environment(noteEditorPool)
        }
        // 首次使用第三方 AI 前的明确告知与同意弹窗（App Store 审核指南 5.1.2(i)）。
        .sheet(
            isPresented: Binding(
                get: { app.aiConsent.isPromptPresented },
                set: { presented in
                    if !presented { app.aiConsent.decline() }
                }
            )
        ) {
            AiConsentSheet()
        }
        .modifier(OnboardingPresenter())
        .nfOverlayHost()
        .imageViewerPresenter()
        // 提示条按当前标签页量到的底部遮挡（标签栏 + 悬浮底栏）摆放，宽屏常驻侧栏展开时在详情栏中水平居中；全屏向导盖住整窗时不偏移。
        .toastHost(
            tabBarVisible: !hideTabBar,
            tab: router.selectedTab,
            leadingInset: (!hasFullScreenOverlay && router.isSidebarDockedVisible) ? CGFloat(router.dockedSidebarWidth) : 0
        )
    }

    @ViewBuilder
    private func mainTabs(hideTabBar: Bool) -> some View {
        // 系统标签栏点已选中的标签时也会写这个绑定：聊天标签再点一下开新聊天（`AppRouter.tabBarTapped`）。
        let tabSelection = Binding<AppTab>(
            get: { router.selectedTab },
            set: { router.tabBarTapped($0) }
        )
        if #available(iOS 18.0, *) {
            let searchRole: TabRole = {
                if #available(iOS 27.0, *) { return .prominent }
                return .search
            }()
            TabView(selection: tabSelection) {
                Tab(value: AppTab.chat) {
                    // 聊天内查找打开时，底部只留查找栏（标签栏让位）。
                    ChatWorkspace()
                        .nfTabBarHidden(router.chatFind.isOpen)
                } label: {
                    Label { Text(L("chat_mode")) } icon: { Image(uiImage: NFGlassTabIcons.chat) }
                }
                Tab(value: AppTab.workspace) {
                    NotesWorkspace()
                        .nfTabBarHidden(hideTabBar)
                } label: {
                    Label { Text(L("note_mode")) } icon: { Image(uiImage: NFGlassTabIcons.workspace) }
                }
                // 显式传本地化标题，避免应用内切语言时仍用系统语言；
                // iOS 27 起使用 .prominent，使搜索保持与 iOS 26 一致的独立圆形玻璃按钮样式。
                Tab(value: AppTab.search, role: searchRole) {
                    SearchScreen()
                        .nfTabBarHidden(false)
                } label: {
                    Label { Text(L("search")) } icon: { Image(uiImage: NFGlassTabIcons.search) }
                }
            }
            // 聊天内查找开着时标签栏已经让位，不随滚动收起：定位命中处常常往上滚，iPhone 上不该因此动标签栏、带走查找框的键盘。
            .nfTabBarMinimize(router.selectedTab == .chat && !router.chatFind.isOpen ? ChatChrome.tabBarMinimize : .never)
        } else {
            TabView(selection: tabSelection) {
                ChatWorkspace()
                    .nfTabBarHidden(router.chatFind.isOpen)
                    .tabItem { Label { Text(L("chat_mode")) } icon: { Image(uiImage: NFGlassTabIcons.chat) } }
                    .tag(AppTab.chat)
                NotesWorkspace()
                    .nfTabBarHidden(hideTabBar)
                    .tabItem { Label { Text(L("note_mode")) } icon: { Image(uiImage: NFGlassTabIcons.workspace) } }
                    .tag(AppTab.workspace)
                SearchScreen()
                    .nfTabBarHidden(false)
                    .tabItem { Label { Text(L("search")) } icon: { Image(uiImage: NFGlassTabIcons.search) } }
                    .tag(AppTab.search)
            }
        }
    }

    /// 让“点工作区”“点开页面”不用等：还没读过列表就先读；列表读到后在后台建好网页编辑器（`/note-embed?warm=1`），
    /// 并把 [recent] 交给它先读。只在 App 在前台时做；截图和固定数据的启动不做（没有真的服务端）。
    private func warmWorkspace(recent: [NotePageSummary]) {
        guard scenePhase == .active, !ScreenshotHooks.isActive else { return }
        #if DEBUG
        if FixtureLaunch.current != nil { return }
        #endif
        // 不依赖兄弟 `.onChange(of: scenePhase)` 与 `.onChange(of: warmKey)` 的执行顺序：先做一次幂等的前台对账。
        noteEditorPool.onForeground()
        app.notes.preloadList()
        // 预热的时机（#310）：存着服务端确认过的身份 Cookie（IdentityGate.confirmedIdentity）时启动就和列表并行预热；
        // 新装、登录 / 退出之后还没确定身份时照旧等列表读到（第一个请求先定下身份，WebView 不会被发另一个身份）。
        guard app.notes.state.loaded || app.api.identityGate.confirmedIdentity() != nil else { return }
        noteEditorPool.prewarm(
            app: app, router: router, appIcon: app.appIcon.icon, language: app.language.uiLocale,
            theme: (colorScheme == .dark ? ResolvedTheme.dark : ResolvedTheme.light).rawValue
        )
        if !recent.isEmpty { noteEditorPool.prefetch(recent.map { (id: $0.id, kind: $0.kind) }) }
    }

    private func refreshDrawerLists() {
        app.chat.refreshSessions()
        app.sidebar.refreshProjects()
        app.notes.refresh()
        // 网页的 iconError 是侧栏组件自己的状态，抽屉关掉就没了：重新打开时不再显示上次的失败。
        app.notes.dismissIconError()
    }
}

/// 只在启动时两份列表都就绪后判断一次，不在用户清空草稿或关掉别的面板时突然弹出。
private struct OnboardingPresenter: ViewModifier {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(NFOverlayCenter.self) private var overlays: NFOverlayCenter?
    @Environment(\.scenePhase) private var scenePhase
    @State private var checked = false
    @State private var requestedPages = false

    private enum Check: Equatable {
        case wait, markExisting, loadPages, evaluate
    }

    private var check: Check {
        guard !checked, !app.onboarding.hasSeen, !app.onboarding.isPresented, scenePhase == .active else { return .wait }
        let chat = app.chat.state
        let notes = app.notes.state
        if (chat.sessionsConfirmed && !chat.sessions.isEmpty) || (notes.pagesConfirmed && !notes.pages.isEmpty) {
            return .markExisting
        }
        guard !chat.sessionsLoading, !chat.sessionsFailed, chat.sessionsConfirmed, !notes.loading else { return .wait }
        if !notes.pagesConfirmed && chat.sessions.isEmpty && !requestedPages { return .loadPages }
        return notes.loaded && notes.pagesConfirmed && notes.error == nil ? .evaluate : .wait
    }

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: Binding(
                get: { app.onboarding.isPresented },
                set: { if !$0 { app.onboarding.dismiss() } }
            )) {
                OnboardingSheet()
            }
            .task(id: check) {
                guard check != .wait else { return }
                if check == .markExisting {
                    app.onboarding.markSeen()
                    checked = true
                    return
                }
                // 磁盘缓存也会提前结束 sessionsLoading，等当前这次列表请求落定。
                await app.chat.awaitSessionsRequest()
                guard !Task.isCancelled else { return }
                if app.chat.state.sessionsConfirmed && !app.chat.state.sessions.isEmpty {
                    app.onboarding.markSeen()
                    checked = true
                    return
                }
                if check == .loadPages {
                    requestedPages = true
                    app.notes.refresh()
                    return
                }
                guard check == .evaluate else { return }
                let pendingShare = await app.hasPendingShare(nil)
                guard !Task.isCancelled, check == .evaluate else { return }
                evaluate(pendingShare: pendingShare)
            }
    }

    private func evaluate(pendingShare: Bool) {
        let chat = app.chat.state
        let notes = app.notes.state
        let hasDraft = !app.chat.draft.isEmpty || !chat.files.isEmpty || !chat.attachedPages.isEmpty
            || chat.quote != nil || chat.draftProjectId != nil || chat.importing > 0 || chat.imageMode || chat.upload != nil
        // 等待分享目录期间用户可能已进入向导，读取当前状态。
        let hasFullScreenOverlay = notes.slidesWizard != nil || notes.aiGenerate != nil || notes.pptxImport != nil
        let hasOverlay = router.settingsOpen || router.signInOpen || app.aiConsent.isPromptPresented
            || hasFullScreenOverlay || router.previewProposal != nil || router.viewingImage != nil
            || router.drawerOpen || router.selectedTab != .chat || app.sidebar.state.surface != nil
            || router.createPageSessionId != nil || router.diagramSource != nil || notes.trash != nil
            || !(overlays?.ids.isEmpty ?? true)
        checked = app.onboarding.evaluateAutoShow(
            sessionsLoaded: !chat.sessionsLoading && chat.sessionsConfirmed, sessionsError: chat.sessionsFailed, sessionCount: chat.sessions.count,
            notesLoaded: notes.loaded && notes.pagesConfirmed, notesError: notes.error != nil, pageCount: notes.pages.count,
            hasActiveSession: chat.activeSessionId != nil || chat.sending || !chat.messages.isEmpty,
            hasOpenNote: notes.open != nil || notes.busy, hasDraft: hasDraft,
            hasOpenOverlay: hasOverlay, hasPendingShare: pendingShare
        ) != .wait
    }
}

/// 什么时候该（再）预热工作区：这些里任何一个变了就再看一次。
private struct WorkspaceWarmKey: Equatable {
    var active: Bool
    var loaded: Bool
    var identity: Int
    var rewarm: Int
    var recent: [String]
}

// MARK: - 侧边栏面板（全高贴边干净表面 + 浮动控件克制使用 Liquid Glass）

private enum DrawerSection: Hashable {
    case chat
    case workspace
}

/// 现代极简侧边栏：全高贴边实色表面（不透出背后 Tab Bar），顶/底浮动交互控件克制使用 Liquid Glass；
/// 目录内容自动跟随原生 Liquid Glass 标签栏切换（iPhone 底部 / iPad 顶部），侧栏内不再重复放置 Chat / Workspace 切换。
private struct DrawerPanel: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var section: DrawerSection = .chat

    var body: some View {
        ScrollView(.vertical) {
            Group {
                if section == .chat {
                    ChatDrawerBody()
                } else {
                    NotesDrawerBody()
                }
            }
            .padding(.bottom, 12)
        }
        .id(section)
        .nfFloatingHeader(edge: .top, solidFill: Sm.sidebar, divider: false, topFade: false) {
            header
        }
        .nfFloatingHeader(edge: .bottom, solidFill: Sm.sidebar, divider: false) {
            DrawerFooter()
        }
        .onChange(of: router.selectedTab, initial: true) { _, tab in
            syncSection(with: tab)
        }
        .onChange(of: router.isSidebarVisible) { _, visible in
            if visible { syncSection(with: router.selectedTab) }
        }
        .onChange(of: app.notes.leaveBlockedCount) { _, _ in
            syncSection(with: router.selectedTab)
        }
    }

    private func syncSection(with tab: AppTab) {
        switch tab {
        case .chat: section = .chat
        case .workspace: section = .workspace
        case .search: break
        }
    }

    private var header: some View {
        HStack(spacing: 0) {
            AppIconView(icon: app.appIcon.icon, size: 22)
            Text(L("app_title"))
                .font(.nf(18, weight: 680))
                .tracking(-0.4)
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
                .padding(.leading, 9)
            Spacer(minLength: 0)
            NFGlassContainer(spacing: 8) {
                HStack(spacing: 8) {
                    NFGlassIconButton(
                        Lucide.search,
                        label: L("search"),
                        size: 36,
                        iconSize: 16,
                        strokeWidth: 1.9,
                        solidFill: Sm.surface,
                        stroke: Sm.border
                    ) {
                        router.dismissDrawer()
                        router.selectTab(.search)
                    }
                    .accessibilityIdentifier("sidebar.searchButton")
                    NFGlassIconButton(
                        Lucide.panelLeftClose,
                        label: L("sb_close_sidebar"),
                        size: 36,
                        iconSize: 16,
                        strokeWidth: 1.9,
                        solidFill: Sm.surface,
                        stroke: Sm.border
                    ) {
                        router.closeSidebar()
                    }
                    .accessibilityIdentifier("sidebar.closeButton")
                }
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .frame(height: 54)
    }
}

/// 抽屉底部悬浮操作栏（Claude 风格）：列表经平滑渐隐没入底部；
/// - 已登录 / 服务端未开启登录时单行排布：左侧圆形玻璃头像（或设置齿轮），右侧高对比「✎ 新聊天」胶囊；
/// - 访客未登录且服务端已开启登录时改为两行（与网页端一致）：上行全宽「✎ 新聊天」胶囊，下行登录胶囊 + 设置齿轮，避免多语言下登录文案被挤成单字省略。
private struct DrawerFooter: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let account = app.account.state
        let signedIn = account.configured && account.user != nil
        let showSignInPill = account.configured && account.user == nil
        Group {
            if showSignInPill {
                VStack(spacing: NFChromeMetrics.gap) {
                    newActionButton(fullWidth: true)
                    NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                        HStack(spacing: NFChromeMetrics.gap) {
                            AccountRow(glassStyle: true, compactAvatar: true)
                            settingsButton
                        }
                    }
                }
            } else {
                HStack(spacing: 12) {
                    NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                        if signedIn {
                            AccountRow(glassStyle: true, compactAvatar: true)
                        } else {
                            settingsButton
                        }
                    }
                    newActionButton(fullWidth: false)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 18)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            VStack(spacing: 0) {
                LinearGradient(
                    colors: [Sm.sidebar.opacity(0), Sm.sidebar],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 18)
                Sm.sidebar
            }
            .ignoresSafeArea(edges: .bottom)
            .allowsHitTesting(false)
        }
    }

    private var settingsButton: some View {
        NFGlassIconButton(
            Lucide.settings,
            label: L("acct_settings"),
            size: NFChromeMetrics.control,
            iconSize: 17,
            solidFill: Sm.surface,
            stroke: Sm.border
        ) {
            router.openSettings()
        }
    }

    private func newActionButton(fullWidth: Bool) -> some View {
        let kinds = app.notes.state.kinds
        let notesBusy = app.notes.state.busy || app.notes.state.loading
        return Menu {
            Button {
                router.openNewChat()
            } label: {
                NFMenuLabel(title: L("new_chat"), icon: Lucide.penLine)
            }
            Divider()
            ForEach(kinds, id: \.self) { kind in
                Button {
                    router.createNote(kind: kind)
                } label: {
                    NFMenuLabel(title: L(pageKindNewLabel(kind)), icon: pageKindIcon(kind))
                }
                .disabled(notesBusy)
            }
            Divider()
            Button {
                router.openAiGenerate()
            } label: {
                NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
            }
            .disabled(notesBusy)
            if kinds.contains(.slides) {
                Button {
                    router.openPptxImport()
                } label: {
                    NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                }
                .disabled(notesBusy)
            }
        } label: {
            HStack(spacing: 6) {
                LucideIcon(Lucide.penLine, size: 15.5, strokeWidth: 2.1, color: Sm.onInk)
                Text(L("new_chat"))
                    .font(.nf(15, weight: 620))
                    .foregroundStyle(Sm.onInk)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .padding(.horizontal, 18)
            .frame(maxWidth: fullWidth ? .infinity : nil)
            .frame(height: NFChromeMetrics.control)
            .background(Sm.ink, in: Capsule())
            .contentShape(Capsule())
            .contentShape(.contextMenuPreview, Capsule())
        } primaryAction: {
            router.openNewChat()
        }
        .accessibilityLabel(L("new_chat"))
        .accessibilityActions {
            if !notesBusy {
                ForEach(kinds, id: \.self) { kind in
                    Button {
                        router.createNote(kind: kind)
                    } label: {
                        Text(L(pageKindNewLabel(kind)))
                    }
                }
                Button {
                    router.openAiGenerate()
                } label: {
                    Text(L("slides_generate_with_ai"))
                }
                if kinds.contains(.slides) {
                    Button {
                        router.openPptxImport()
                    } label: {
                        Text(L("slides_import_pptx"))
                    }
                }
            }
        }
    }
}

// MARK: - 自适应侧栏壳层（全高贴边常驻双栏 / 窄屏全高贴边覆盖抽屉）

/// 单一结构身份的自适应侧栏容器（RTL 自动镜像）：
/// - 宽且足够高的窗口（`AdaptiveLayout.supportsDockedSidebar`：可用宽 >= 640pt、窗口总高 >= 560pt 且未在幻灯片放映）：
///   260–280pt 全高贴边侧栏常驻在详情栏行首、带 1px 细分隔边，支持顶部按钮收起/展开，收起时详情区平滑占满窗口；
/// - 窄或低矮窗口（手机竖/横屏、折叠态 iPhone Duo、较窄分屏）：全高贴边交互式推入抽屉，完整覆盖主视图与底部 Tab Bar，
///   消除浮卡缝隙与底栏透出；白板与放映中禁用边缘拉出；
/// - 两种布局共享同一组 `panel` 与 `content` 视图节点，横竖屏旋转、分屏缩放、iPhone Duo 折展时保持选中项、WebView 与未保存草稿。
private struct AdaptiveSidebarShell<Panel: View, Content: View>: View {
    @Binding var isOpen: Bool
    let dockedVisible: Bool
    let presenting: Bool
    let edgeOpens: Bool
    let isEditorVisible: Bool
    let onDockedChange: (Bool, Double) -> Void
    let onCollapseDocked: () -> Void
    let panel: Panel
    let content: Content

    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.displayScale) private var displayScale
    @Environment(NFOverlayCenter.self) private var overlayCenter: NFOverlayCenter?
    /// 窄屏抽屉露出来的比例：0 = 收起，1 = 全开。
    @State private var shown: CGFloat = 0
    /// 宽屏常驻侧栏展开比例：0 = 收起，1 = 展开。
    @State private var dockedShown: CGFloat
    /// 上一次测到的宽/窄模式，供 `onChange(of: dockedVisible / isOpen)` 判断是否需要播放对应动画。
    @State private var lastDocked = false
    /// 这次手势在做什么（开启由 UIKit `DrawerOpenGestureProbe` 驱动，关闭由 SwiftUI `closeGesture` 驱动，互相独立）。
    @State private var openDrag: DragState?
    @State private var closeDrag: DragState?
    @GestureState private var touching = false

    private enum DragState {
        case active
        case ignored
    }

    private struct DockLayoutState: Equatable {
        let docked: Bool
        let width: Double
    }

    private static var maxWidth: CGFloat { 308 }
    private static var scrim: Color { Color(light: 0x0A0F172A, dark: 0x40000000) }
    private static var drawerShadow: Color { Color(light: 0x160F172A, dark: 0x70000000) }

    init(
        isOpen: Binding<Bool>,
        dockedVisible: Bool,
        presenting: Bool,
        edgeOpens: Bool = true,
        isEditorVisible: Bool = false,
        onDockedChange: @escaping (Bool, Double) -> Void,
        onCollapseDocked: @escaping () -> Void,
        @ViewBuilder panel: () -> Panel,
        @ViewBuilder content: () -> Content
    ) {
        self._isOpen = isOpen
        self.dockedVisible = dockedVisible
        self.presenting = presenting
        self.edgeOpens = edgeOpens
        self.isEditorVisible = isEditorVisible
        self.onDockedChange = onDockedChange
        self.onCollapseDocked = onCollapseDocked
        self.panel = panel()
        self.content = content()
        self._dockedShown = State(initialValue: dockedVisible ? 1 : 0)
    }

    var body: some View {
        GeometryReader { proxy in
            // 键盘算在底部安全区里：加上下安全区得到稳定窗口高度，避免 iPad / iPhone Duo 弹出键盘时误退回单栏。
            let windowHeight = Double(proxy.size.height + proxy.safeAreaInsets.top + proxy.safeAreaInsets.bottom)
            let availableWidth = Double(proxy.size.width)
            let layoutDocked = AdaptiveLayout.supportsDockedSidebar(
                windowWidth: availableWidth,
                windowHeight: windowHeight,
                presenting: presenting
            )
            let resolvedDockedWidth = AdaptiveLayout.sidebarWidth(forWindowWidth: availableWidth)
            let dockedWidth = CGFloat(resolvedDockedWidth)
            let dockState = DockLayoutState(docked: layoutDocked, width: resolvedDockedWidth)
            let drawerWidth = min(Self.maxWidth, proxy.size.width * 0.85)
            let dockFactor: CGFloat = layoutDocked ? dockedShown : 0
            let drawerFactor: CGFloat = layoutDocked ? 0 : shown
            let rtl = layoutDirection == .rightToLeft
            let panelVisible = layoutDocked ? dockFactor > 0.01 : drawerFactor > 0.01
            let panelInteractive = layoutDocked ? dockFactor > 0.5 : drawerFactor > 0.5
            let panelWidth = layoutDocked ? dockedWidth : drawerWidth
            let hairline = 1 / max(1, displayScale)
            // SwiftUI 在 RTL 下自动镜像 offset(x:)，不要再乘方向系数。
            let panelOffsetX = layoutDocked
                ? -(1 - dockFactor) * (dockedWidth + 24)
                : -(1 - drawerFactor) * (drawerWidth * 0.25)
            let contentWidth = layoutDocked ? max(0, proxy.size.width - dockFactor * dockedWidth) : proxy.size.width
            // 窄屏推开式抽屉（Claude / ChatGPT 风格）：主界面上下顶满全屏高度并平滑向右推开、带 38pt 大圆角，底栏随主界面移出，绝不透出。
            let contentOffsetX = layoutDocked ? dockFactor * dockedWidth : drawerFactor * drawerWidth
            let pushCornerRadius: CGFloat = layoutDocked ? 0 : drawerFactor * 38
            let pushed = !layoutDocked && drawerFactor > 0.01
            let openMode = DrawerSwipeLogic.openMode(
                docked: layoutDocked,
                isOpen: isOpen,
                allowEdgeDrawer: edgeOpens,
                isEditorVisible: isEditorVisible,
                hasModalOverlay: !(overlayCenter?.ids.isEmpty ?? true)
            )

            ZStack(alignment: .leading) {
                panel
                    .frame(width: panelWidth)
                    .frame(maxHeight: .infinity)
                    .background {
                        Sm.sidebar.ignoresSafeArea()
                    }
                    .overlay(alignment: .trailing) {
                        if layoutDocked {
                            Rectangle()
                                .fill(Sm.border)
                                .frame(width: hairline)
                                .ignoresSafeArea()
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                    .offset(x: panelOffsetX)
                    .opacity(panelVisible ? 1 : 0)
                    .simultaneousGesture(
                        closeGesture(width: drawerWidth, rtl: rtl),
                        including: layoutDocked ? .subviews : .all
                    )
                    .allowsHitTesting(panelInteractive)
                    .accessibilityAddTraits(!layoutDocked && panelInteractive ? .isModal : [])
                    .accessibilityRemoveTraits(!layoutDocked && panelInteractive ? [] : .isModal)
                    .accessibilityAction(.escape) {
                        if layoutDocked {
                            onCollapseDocked()
                        } else {
                            isOpen = false
                        }
                    }
                    // 放在 traits / action 之后：推开式抽屉收起时仍停在屏内视差位（x = -77），必须把整个子树从无障碍树与命中测试里彻底隐藏。
                    .accessibilityHidden(!panelInteractive)

                content
                    .frame(width: contentWidth, height: proxy.size.height)
                    .overlay {
                        if pushed {
                            RoundedRectangle(cornerRadius: pushCornerRadius, style: .continuous)
                                .strokeBorder(Sm.border, lineWidth: hairline)
                                .padding(EdgeInsets(top: -proxy.safeAreaInsets.top, leading: 0, bottom: -proxy.safeAreaInsets.bottom, trailing: 0))
                                .allowsHitTesting(false)
                        }
                    }
                    .mask {
                        // 关闭或宽屏常驻时四边外扩 120pt 保留状态栏、底部 TabView 与悬浮栏玻璃边缘；窄屏推开抽屉时上下顶满安全区外全屏高度并裁出 38pt 圆角。
                        RoundedRectangle(cornerRadius: pushCornerRadius, style: .continuous)
                            .padding(EdgeInsets(
                                top: pushed ? -proxy.safeAreaInsets.top : -120,
                                leading: ((layoutDocked && dockFactor > 0.01) || pushed) ? 0 : -120,
                                bottom: pushed ? -proxy.safeAreaInsets.bottom : -120,
                                trailing: -120
                            ))
                    }
                    .overlay {
                        // 推开后在主界面边缘提供清爽轻蒙层与点击/滑动关闭；收起时不挂载，避免空蒙层留在主界面上方拦住 XCUITest 命中测试。
                        if !layoutDocked && (isOpen || shown > 0 || closeDrag == .active) {
                            Self.scrim
                                .opacity(drawerFactor)
                                .clipShape(RoundedRectangle(cornerRadius: pushCornerRadius, style: .continuous))
                                .contentShape(Rectangle())
                                .onTapGesture { isOpen = false }
                                .gesture(closeGesture(width: drawerWidth, rtl: rtl))
                                .padding(EdgeInsets(top: -proxy.safeAreaInsets.top, leading: 0, bottom: -proxy.safeAreaInsets.bottom, trailing: 0))
                                .accessibilityHidden(true)
                                .transition(.opacity)
                        }
                    }
                    .shadow(color: pushed ? Self.drawerShadow : .clear, radius: 24, x: -4, y: 0)
                    .offset(x: contentOffsetX)
                    .background {
                        DrawerOpenGestureProbe(
                            mode: openMode,
                            rtl: rtl,
                            drawerWidth: drawerWidth,
                            isIdle: openDrag == nil && !isOpen && shown <= 0.01,
                            onBegan: {
                                openDrag = .active
                                hideKeyboard()
                            },
                            onChanged: { progress in
                                guard openDrag == .active else { return }
                                shown = progress
                            },
                            onEnded: { shouldOpen in
                                guard openDrag == .active else { return }
                                openDrag = nil
                                finish(open: shouldOpen)
                            },
                            onCancelled: {
                                guard openDrag == .active else { return }
                                openDrag = nil
                                settle(open: isOpen, animation: NFMotion.iosSpring)
                            }
                        )
                    }
                    .accessibilityHidden(!layoutDocked && shown > 0)
            }
            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .leading)
            .background { (layoutDocked || drawerFactor > 0.01 ? Sm.sidebar : Sm.background).ignoresSafeArea() }
            .onChange(of: dockState, initial: true) { old, next in
                let modeChanged = old.docked != next.docked || lastDocked != next.docked
                lastDocked = next.docked
                onDockedChange(next.docked, next.width)
                if modeChanged && next.docked {
                    openDrag = nil
                    closeDrag = nil
                    shown = 0
                    dockedShown = (dockedVisible || isOpen) ? 1 : 0
                }
            }
        }
        .onChange(of: dockedVisible) { _, visible in
            let target: CGFloat = visible ? 1 : 0
            guard dockedShown != target else { return }
            guard lastDocked else {
                dockedShown = target
                return
            }
            withAnimation(NFMotion.unlessReduced(NFMotion.iosSmooth, reduceMotion)) {
                dockedShown = target
            }
        }
        .onChange(of: isOpen, initial: true) { _, open in
            if lastDocked {
                openDrag = nil
                closeDrag = nil
                shown = 0
                return
            }
            if open {
                openDrag = nil
                hideKeyboard()
            } else {
                closeDrag = nil
            }
            settle(open: open, animation: open ? NFMotion.iosSpring : NFMotion.easeOut(0.2))
        }
        .onChange(of: touching) { _, active in
            guard !active else { return }
            Task { @MainActor in
                guard !touching, closeDrag != nil else { return }
                closeDrag = nil
                settle(open: isOpen, animation: NFMotion.iosSpring)
            }
        }
    }

    private func settle(open: Bool, animation: Animation) {
        let target: CGFloat = open ? 1 : 0
        guard shown != target else { return }
        withAnimation(NFMotion.unlessReduced(animation, reduceMotion)) { shown = target }
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    // ---- 关闭手势（开启手势由 DrawerOpenGestureProbe 的 UIKit 桥接负责）----

    private func inward(_ value: DragGesture.Value, rtl: Bool) -> CGFloat {
        rtl ? -value.translation.width : value.translation.width
    }

    private func inwardVelocity(_ value: DragGesture.Value, rtl: Bool) -> CGFloat {
        rtl ? -value.velocity.width : value.velocity.width
    }

    private func isHorizontal(_ value: DragGesture.Value) -> Bool {
        abs(value.translation.width) > abs(value.translation.height)
    }

    private func closeGesture(width: CGFloat, rtl: Bool) -> some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .updating($touching) { _, state, _ in state = true }
            .onChanged { value in
                if closeDrag == nil {
                    let begins = isOpen
                        && isHorizontal(value)
                        && inward(value, rtl: rtl) < 0
                        && !ReorderDragSession.isActive
                        && DrawerSwipeExclusionRegistry.shared.activeSlideCount == 0
                    closeDrag = begins ? .active : .ignored
                }
                guard closeDrag == .active else { return }
                if ReorderDragSession.isActive || DrawerSwipeExclusionRegistry.shared.activeSlideCount > 0 {
                    closeDrag = .ignored
                    shown = 1
                    return
                }
                shown = min(1, max(0, 1 + inward(value, rtl: rtl) / width))
            }
            .onEnded { value in
                let state = closeDrag
                closeDrag = nil
                guard state == .active else { return }
                let offset = max(0, -inward(value, rtl: rtl))
                let flicked = -inwardVelocity(value, rtl: rtl) > 500 && offset > 24
                finish(open: !(offset > width * 0.33 || flicked))
            }
    }

    private func finish(open: Bool) {
        if open == isOpen {
            settle(open: open, animation: NFMotion.iosSpring)
        } else {
            isOpen = open
        }
    }
}
