import SwiftUI
import UIKit

// 整个聊天界面（Android ui/ChatScreen.kt 的 `ChatScreen` + NoteFableRoot.kt 里接到 ChatViewModel 的那部分）。
// 顶栏（56）和输入栏用 `nfFloatingHeader` 浮在内容上面。iOS 26 的 safeAreaBar 把滚动边缘效果延伸到两条栏，
// iOS 17–18 用系统毛玻璃底，“降低透明度”时用实色底。
// 输入栏随底部安全区移动：键盘弹出时留 16，收起后在标签栏上方留 8。
// 模型抽屉、「＋」抽屉、选笔记的窗口、「整理成笔记」窗口、系统的文件 / 照片 / 相机选择器都挂在这里。

/// 聊天画面浮动输入栏和标签栏的开关（#195），供真机验证时切回旧行为。
enum ChatChrome {
    /// 浮动输入栏用 safeAreaBar（iOS 26，有滚动边缘效果）。如果它不像 safeAreaInset 那样跟着键盘（含拖动收起），改成 false。
    static let composerUsesSystemBar = true
    /// 聊天标签里标签栏的收起方式（iOS 26）：往上翻旧消息时收起，回到最新的消息时展开。有问题时改成 `.never`。
    static let tabBarMinimize: NFTabBarMinimize = .onScrollUp
}

/// 聊天界面（顶栏、消息、输入栏）。
@MainActor
struct ChatWorkspace: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    @State private var modelSheetOpen = false
    @State private var sourcesSheetOpen = false
    @State private var sourcesSheetItems: [WebCitation] = []
    @State private var pagesOpen = false
    @State private var pickerSource: ChatAttachmentPickerSource? = nil
    @State private var recentPhotosOpen = false
    @State private var recentPhotosLoader = RecentPhotosLoader()
    @State private var composerFocused = false
    @State private var voice = VoiceRecorder()
    /// 每加一就聚焦输入框一次（引用了回答、点了最近的笔记、项目快捷开聊）。
    @State private var focusRequest = 0
    @State private var lastConsumedHubFocusTick = 0
    /// 空白页输入栏上方的「最近编辑」（GET /api/pages?recent=1）。
    @State private var recentNotes: [NotePageSummary] = []

    init() {}

    var body: some View {
        let state = app.chat.state
        let side = app.sidebar.state
        let surface = side.surface
        let hubProject: ChatProjectSummary? = {
            guard case .hub(let projectId, _) = surface else { return nil }
            return side.projects.first { $0.id == projectId }
        }()
        let hubFocusTick: Int = {
            guard case .hub(_, let tick) = surface else { return 0 }
            return tick
        }()
        let showOverview = surface == .overview || (surface != nil && hubProject == nil)
        let hasDraft = !ApiText.isBlank(app.chat.draft)
        // 空白页（网页 emptyState：没有消息）：标题在页面中间，顶栏不放标题和"新建聊天"。读历史中 / 失败时不算。
        let isEmptyChat = state.messages.isEmpty && !state.messagesLoading && !state.messagesFailed
        let heroState = state.heroCharacterState(isTyping: composerFocused || hasDraft)
        let keyboardUp = KeyboardObserver.shared.top.isFinite
        // 输入卡片 / 查找栏离底栏底边的留白。
        let barBottomPadding: CGFloat = keyboardUp ? 16 : 8
        // 「最近编辑」：会话列表读到之后才显示（Android showRecentNotes）。
        let showRecent = surface == nil && isEmptyChat && !state.sessionsLoading
        // 顶栏“…”菜单的对象：空白首页或项目页没有。
        let activeSession: SessionSummary? = (isEmptyChat || surface != nil) ? nil : state.sessions.first(where: { $0.id == state.activeSessionId })
        let sessionProject: ChatProjectSummary? = {
            guard surface == nil, let projectId = activeSession?.projectId ?? state.draftProjectId else { return nil }
            return side.projects.first { $0.id == projectId }
        }()
        // 聊天内查找（标签栏的搜索打开）：输入栏让位给查找栏，草稿留在输入栏里不动。
        let findOpen = router.chatFind.isOpen && surface == nil && !state.messages.isEmpty
        GeometryReader { proxy in
            // 键盘算在底部安全区里：用当前窗口的可用高度加上下安全区，键盘升降时编辑框的高度上限不变。
            let windowHeight = proxy.size.height + proxy.safeAreaInsets.top + proxy.safeAreaInsets.bottom
            content(
                state,
                hubProject: hubProject,
                showOverview: showOverview,
                heroState: heroState,
                hasDraft: hasDraft,
                showRecent: showRecent,
                maxEditorHeight: windowHeight * 0.4
            )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay {
                    // 最近相册条打开时，轻点上方消息区立即收起。
                    if recentPhotosOpen {
                        Color.black.opacity(0.06)
                            .ignoresSafeArea()
                            .contentShape(Rectangle())
                            .onTapGesture { recentPhotosOpen = false }
                    }
                }
                // 在两条浮动栏里面量，让 toast 按输入栏和标签栏合计的遮挡高度摆放。
                .nfReportsBottomChrome(.chat)
                .nfFloatingHeader(edge: .top) {
                    ChatTopBar(
                        title: (surface != nil || isEmptyChat) ? nil : state.activeTitle,
                        icon: state.activeIcon,
                        session: activeSession,
                        // 网页的空白首页和项目页顶栏没有"新建聊天"。
                        showTrailing: surface == nil && !isEmptyChat,
                        sessionProject: sessionProject
                    )
                }
                // 输入卡片自己带一个 GlassEffectContainer（ChatComposer），这里不再套第二层。
                // 从输入卡片 / 查找栏下沿到窗口底边都铺页面底色，标签栏收起时两个按钮之间也不露出正文。
                .nfFloatingHeader(
                    edge: .bottom,
                    divider: !showOverview,
                    bottomFade: showOverview ? nil : barBottomPadding,
                    systemBar: ChatChrome.composerUsesSystemBar
                ) {
                    if findOpen {
                        ChatFindBar(find: router.chatFind, bottomPadding: barBottomPadding)
                    } else if !showOverview {
                        ChatComposer(
                            voice: voice,
                            bottomPadding: barBottomPadding,
                            focusRequest: focusRequest,
                            placeholderOverride: hubProject.map { L("sb_ask_in_project", $0.name) },
                            onSendOverride: hubProject.map { project in
                                { sendInProject(project.id) }
                            },
                            onFocusChange: { value in composerFocused = value },
                            onModelClick: {
                                // 键盘开着时抽屉会浮在键盘上面：先收起（网页 openSheet 的 blur）。
                                hideKeyboard()
                                recentPhotosOpen = false
                                modelSheetOpen = true
                            },
                            // 键盘开着时选择器和窗口会浮在键盘上面：先收起。
                            onWillPresent: { hideKeyboard() },
                            onPickSource: { source in
                                recentPhotosOpen = false
                                pickerSource = source
                            },
                            onAttachPages: {
                                recentPhotosOpen = false
                                pagesOpen = true
                            },
                            recentPhotosOpen: $recentPhotosOpen,
                            recentPhotosLoader: recentPhotosLoader
                        )
                    }
                }
        }
        .background(Sm.background)
        .environment(\.openAnswerSources, OpenAnswerSourcesAction { citations in
            guard !citations.isEmpty else { return }
            hideKeyboard()
            recentPhotosOpen = false
            voice.cancel()
            sourcesSheetItems = citations
            sourcesSheetOpen = true
        })
        .onChange(of: hubFocusTick, initial: true) { _, newTick in
            if newTick > 0, newTick != lastConsumedHubFocusTick {
                lastConsumedHubFocusTick = newTick
                focusRequest += 1
            }
        }
        .onChange(of: VoiceScope(app, router)) { _, _ in voice.cancel() }
        .onChange(of: app.aiConsent.granted) { _, granted in
            if !granted { voice.cancel() }
        }
        .onChange(of: app.identityGeneration) { _, _ in
            recentPhotosOpen = false
            sourcesSheetOpen = false
            router.chatFind.close()
        }
        .onChange(of: state.activeSessionId) { _, _ in
            recentPhotosOpen = false
            sourcesSheetOpen = false
            router.chatFind.close()
        }
        // 离开聊天标签、进了项目页、聊天在读取或变空：查找没有对象了，关掉（换回来不会自己再打开）。
        .onChange(of: router.canFindInChat) { _, can in
            if !can { router.chatFind.close() }
        }
        .onChange(of: router.chatFind.isOpen) { _, open in
            if open { recentPhotosOpen = false }
        }
        // 回答在流式输出、换了分支、重新生成：命中重新数（停一下再数，不跟着每个字跑），现在那处尽量留在原处。
        .task(id: findOpen ? state.messages : nil) {
            guard findOpen else { return }
            try? await Task.sleep(nanoseconds: 250_000_000)
            if Task.isCancelled { return }
            router.chatFind.refresh(messages: app.chat.state.messages, systemText: app.systemText)
        }
        // 回答里选中文字点了「问 NoteFable」：引用放到输入栏上方后聚焦输入框，接着打提问（Android composerFocus.requestFocus()）。
        .onChange(of: state.quote) { old, new in
            if let new, new != old, state.upload == nil { focusRequest += 1 }
        }
        // 定位请求平常由消息列表处理；读取失败、或读完是空会话时列表不在界面上，在这里作废请求
        // （Android 的 revealMessage 在分支外面，四种情况都会处理到），免得它一直挂着、之后挡住贴底。
        .task(id: ChatRevealTrigger(state)) {
            consumeRevealWithoutList()
        }
        .task(id: ChatRecentNotesTrigger(
            show: showRecent,
            pages: app.notes.state.pages,
            email: app.account.state.user?.email,
            identity: app.identityGeneration
        )) {
            await loadRecentNotes(show: showRecent)
        }
        .nfSheet(
            isPresented: $modelSheetOpen,
            detents: .fitted,
            showsDragIndicator: true,
            contentInsets: EdgeInsets(top: 12, leading: 16, bottom: 16, trailing: 16)
        ) {
            ChatModelSheet()
        }
        .nfSheet(
            isPresented: $sourcesSheetOpen,
            detents: .mediumAndLarge,
            showsDragIndicator: true,
            contentInsets: EdgeInsets()
        ) {
            AnswerSourcesSheet(citations: $sourcesSheetItems)
        }
        .attachPagesDialog(isPresented: $pagesOpen)
        .createPageDialog()
        .chatAttachmentPicker(source: $pickerSource)
        .onChange(of: ScreenshotHooks.dismissTick) { _, _ in
            modelSheetOpen = false
            sourcesSheetOpen = false
            recentPhotosOpen = false
        }
        .task(id: "\(ScreenshotHooks.sceneTick)-\(state.activeSessionId ?? "")-\(state.messages.count)-\(state.messagesLoading)-\(!state.models.isEmpty)") {
            guard ScreenshotHooks.isActive, !state.messages.isEmpty, !state.models.isEmpty else { return }
            if ScreenshotHooks.consume(.modelSheet) {
                modelSheetOpen = true
                ScreenshotHooks.markReady(.modelSheet)
            } else if ScreenshotHooks.consume(.chatQuickPhotos) {
                await recentPhotosLoader.load()
                recentPhotosOpen = true
                ScreenshotHooks.markReady(.chatQuickPhotos)
            } else if ScreenshotHooks.scene == .chatSourcesSheet, !state.messagesLoading {
                let citations = latestCitations(in: state.messages)
                if !citations.isEmpty, ScreenshotHooks.consume(.chatSourcesSheet) {
                    sourcesSheetItems = citations
                    sourcesSheetOpen = true
                }
            }
        }
    }

    @ViewBuilder
    private func content(
        _ state: ChatUiState,
        hubProject: ChatProjectSummary?,
        showOverview: Bool,
        heroState: CharacterState,
        hasDraft: Bool,
        showRecent: Bool,
        maxEditorHeight: CGFloat
    ) -> some View {
        if let hubProject {
            ProjectHubView(project: hubProject)
                .id(hubProject.id)
        } else if showOverview {
            ProjectsOverviewView()
        } else if state.messagesLoading {
            // Android：24 的转圈、灰色、线宽 2。
            Spinner(size: 24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if state.messagesFailed {
            loadFailed
        } else if state.messages.isEmpty {
            ChatEmptyState(
                hasDraft: hasDraft,
                heroState: heroState,
                recentNotes: showRecent ? recentNotes : [],
                onFocusComposer: { focusRequest += 1 }
            )
        } else {
            ChatMessageList(
                // 这个聊天在发送、上传或读取：提问下面的编辑、版本切换不能点（Android turnBusy）。
                busy: state.sending || state.upload != nil || state.messagesLoading,
                maxEditorHeight: maxEditorHeight
            )
            // iOS 27 起每段对话一个新的消息列表（ChatListRepair）。
            .chatListIdentity(state.conversationId)
        }
    }

    /// 项目里的第一条发送和普通聊天共用同一个请求。
    private func sendInProject(_ projectId: String) {
        let draft = app.chat.draft
        guard !ApiText.isBlank(draft) else { return }
        app.sidebar.newChatInProject(projectId)
        app.sidebar.closeProjectSurface()
        app.chat.send(draft)
    }

    /// 读历史失败：居中的一句 15 灰字 + 蓝色的"重试"（Android 的 TextButton：14 / 500、最小高 40、左右 12）。四周留 24。
    private var loadFailed: some View {
        VStack(spacing: 0) {
            Text(L("messages_load_failed"))
                .font(.nf(15))
                .foregroundStyle(Sm.muted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                app.chat.reloadActive()
            } label: {
                Text(L("retry"))
                    .font(.nf(14, weight: 500))
                    .foregroundStyle(Sm.blue)
                    .lineLimit(1)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 40)
            }
            .buttonStyle(.pressable(cornerRadius: 4.8, scale: 0.97))
        }
        .padding(ChatMetrics.pageGutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// 列表不显示（读取失败 / 没有消息）时，这段聊天的定位请求找不到目标：作废。
    private func consumeRevealWithoutList() {
        let state = app.chat.state
        guard let request = state.reveal, state.messagesFailed || state.messages.isEmpty else { return }
        let step = revealStep(
            requestSessionId: request.sessionId,
            activeSessionId: state.activeSessionId,
            messagesLoading: state.messagesLoading,
            messagesFailed: state.messagesFailed,
            messageIds: state.messages.map(\.id),
            messageId: request.messageId
        )
        if step == .notFound { app.chat.consumeReveal(request.token) }
    }

    /// 笔记列表变了（导出、应用了提案）或换了身份就重读；读不到当作没有。不显示时清空，回来时从空的开始。
    private func loadRecentNotes(show: Bool) async {
        guard show else {
            if !recentNotes.isEmpty { recentNotes = [] }
            return
        }
        let loaded = (try? await app.api.recentNotes()) ?? []
        if Task.isCancelled { return }
        if recentNotes != loaded { recentNotes = loaded }
    }

    private func latestCitations(in messages: [UiMessage]) -> [WebCitation] {
        for message in messages.reversed() {
            let citations = message.displayedAnswerParts(app.systemText).citations
            if !citations.isEmpty { return citations }
        }
        return []
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

/// 「最近编辑」要重读的时机（Android：key(account.user?.email) + produceState(notes.pages)）。
private struct ChatRecentNotesTrigger: Equatable {
    let show: Bool
    let pages: [NotePageSummary]
    let email: String?
    let identity: Int
}
