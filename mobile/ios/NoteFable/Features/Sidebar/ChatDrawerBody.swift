import SwiftUI

// 侧栏的聊天部分（网页 chat-sidebar.tsx，侧栏 & Project Hub 升级）：
// - 分区标题更清晰（14pt/680）：Pinned 展示置顶项目 + 置顶聊天；Projects › 点击进项目总览，行带彩色自定义图标与右侧快捷 ✎ 开聊按钮，最多显示 4 个并附「查看全部」；
// - Chats 保留会话 Emoji，标题字号与对比度提升至 15.5pt。
// 行本身在 ChatSidebarRows.swift，菜单对话框在 ChatActionsUI.swift，项目创建/编辑在 ProjectEditorDialog.swift，项目设置在 ProjectSettingsDialog.swift。

private let MAX_SIDEBAR_PROJECTS = 4

private enum ProjectEditorSheetItem: Identifiable {
    case create
    case edit(ChatProjectSummary)

    var id: String {
        switch self {
        case .create: return "create"
        case .edit(let project): return "edit-\(project.id)"
        }
    }

    var project: ChatProjectSummary? {
        switch self {
        case .create: return nil
        case .edit(let project): return project
        }
    }
}

/// 抽屉里的聊天部分：置顶 / 项目 / 聊天三段列表。
struct ChatDrawerBody: View {
    @Environment(AppEnvironment.self) private var app

    init() {}

    var body: some View {
        let chat = app.chat.state
        // 聊天状态在生成回答时每个字都变；列表只看这四项，没变就不重算。
        ChatDrawerList(
            sessions: chat.sessions,
            activeId: chat.activeSessionId,
            loading: chat.sessionsLoading,
            failed: chat.sessionsFailed
        )
        .equatable()
    }
}

private struct ChatDrawerList: View, Equatable {
    let sessions: [SessionSummary]
    let activeId: String?
    let loading: Bool
    let failed: Bool

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var reorder = ReorderDragController()
    /// 开着的对话框（改名、移到项目、删除）。
    @State private var dialog: ChatDialogItem? = nil
    /// 开着的项目创建/编辑弹窗。
    @State private var projectEditor: ProjectEditorSheetItem? = nil
    /// 开着的项目设置。
    @State private var settings: ProjectSettingsModel? = nil

    nonisolated static func == (lhs: ChatDrawerList, rhs: ChatDrawerList) -> Bool {
        lhs.sessions == rhs.sessions && lhs.activeId == rhs.activeId && lhs.loading == rhs.loading && lhs.failed == rhs.failed
    }

    var body: some View {
        let side = app.sidebar.state
        let groups = SidebarGroups.of(sessions, side.projects)
        let pinnedProjects = side.projects.filter(\.pinned)
        let regularProjects = side.projects.filter { !$0.pinned }
        let visibleRegularProjects = Array(regularProjects.prefix(MAX_SIDEBAR_PROJECTS))
        let hasMoreProjects = regularProjects.count > MAX_SIDEBAR_PROJECTS
        let hasPinned = !pinnedProjects.isEmpty || !groups.pinned.isEmpty
        let pinnedOpen = !side.collapsedSections.contains("pinned")
        let chatsOpen = !side.collapsedSections.contains("chats")
        let activeHubId: String? = {
            if case .hub(let projectId, _) = side.surface { return projectId }
            return nil
        }()
        let overviewActive = side.surface == .overview

        VStack(alignment: .leading, spacing: 0) {
            if hasPinned {
                SidebarSectionHeading(
                    title: L("sb_pinned"),
                    isOpen: pinnedOpen,
                    isFirst: true,
                    onToggle: { app.sidebar.toggleSection("pinned") }
                )
                if pinnedOpen {
                    ForEach(pinnedProjects) { project in
                        projectRow(project, activeHubId: activeHubId)
                    }
                    ForEach(groups.pinned) { session in
                        row(session, side, surfaceActive: side.surface != nil)
                    }
                }
            }

            SidebarSectionHeading(
                title: L("projects"),
                isOpen: true,
                isFirst: !hasPinned,
                asNavigationLink: true,
                active: overviewActive,
                onToggle: { router.openProjectsOverview() }
            ) {
                NFIconButton(Lucide.plus, label: L("new_project"), size: 36, iconSize: 15.5, color: Sm.muted, cornerRadius: 8) {
                    app.sidebar.expandSection("projects")
                    projectEditor = .create
                }
            }
            if side.projectsFailed {
                SidebarSmallNote(L("sb_err_load_projects"), color: Sm.danger)
            }
            if let error = side.createError {
                SidebarSmallNote(sidebarErrorText(error, app.systemText), color: Sm.danger)
            }
            ForEach(visibleRegularProjects) { project in
                projectRow(project, activeHubId: activeHubId)
            }
            if hasMoreProjects {
                Button {
                    router.openProjectsOverview()
                } label: {
                    Text(L("sb_show_all_count", side.projects.count))
                        .font(.nf(13.5, weight: 520))
                        .foregroundStyle(Sm.muted)
                        .padding(.horizontal, 10)
                        .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.pressable(cornerRadius: 8))
            }

            // Chats 标签同时是“移出项目”的投放区（网页 data-chat-project-drop=""）。
            SidebarSectionHeading(
                title: L("chats"),
                isOpen: chatsOpen,
                isFirst: false,
                onToggle: { app.sidebar.toggleSection("chats") }
            )
            .reorderDropZone("", in: reorder)

            if chatsOpen {
                if loading && sessions.isEmpty {
                    Spinner(size: 24)
                        .frame(maxWidth: .infinity)
                        .padding(24)
                } else if failed && sessions.isEmpty {
                    Button {
                        app.chat.refreshSessions()
                    } label: {
                        Text(L("retry"))
                            .font(.nf(14, weight: 500))
                            .foregroundStyle(Sm.blue)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 40)
                    }
                    .buttonStyle(.pressable(cornerRadius: 8))
                } else {
                    ForEach(groups.loose) { session in
                        row(session, side, surfaceActive: side.surface != nil)
                    }
                }
                if sessions.isEmpty && !loading && !failed {
                    Text(L("chats_empty"))
                        .font(.nf(13))
                        .nfLineHeight(20, fontSize: 13)
                        .foregroundStyle(Sm.faint)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.bottom, 12)
        .reorderContainer(reorder, systemDrag: true, onStart: { [reorder] _ in
            reorder.rules = { chatSidebarDropRules(app.sidebar.state.projects) }
            app.sidebar.dismissReorderError()
        }) { id, target in
            app.sidebar.drop(id, on: target)
        }
        .onAppear {
            reorder.rules = { chatSidebarDropRules(app.sidebar.state.projects) }
        }
        .nfDialog(item: $dialog, dismissDisabled: dialog?.runner.busy ?? false) { item in
            ChatActionDialog(item: item)
        }
        .sheet(item: $projectEditor) { item in
            ProjectEditorDialog(
                project: item.project,
                onClose: { projectEditor = nil },
                onSave: { name, desc, iconKey, colorKey in
                    switch item {
                    case .create:
                        let res = await app.sidebar.createProject(name, description: desc, icon: iconKey, color: colorKey)
                        if let created = res.project {
                            router.openProjectHub(created.id)
                        }
                        return res.error
                    case .edit(let existing):
                        return await app.sidebar.updateProject(
                            existing.id,
                            name: name,
                            description: desc,
                            clearDescription: desc == nil,
                            icon: iconKey,
                            color: colorKey
                        ).error
                    }
                }
            )
        }
        .nfPanel(isPresented: settingsPresented, style: ProjectSettingsDialog.panelStyle) {
            if let settings {
                ProjectSettingsDialog(model: settings)
            }
        }
        .onChange(of: app.identityGeneration) { _, _ in
            dialog = nil
            projectEditor = nil
            settings = nil
        }
    }

    private var settingsPresented: Binding<Bool> {
        Binding(
            get: { settings != nil },
            set: { shown in
                if !shown { settings = nil }
            }
        )
    }

    private func row(_ session: SessionSummary, _ side: SidebarUiState, surfaceActive: Bool) -> some View {
        let error = side.reorderError.flatMap { failure in
            failure.id == session.id ? sidebarErrorText(failure.error, app.systemText) : nil
        }
        return ChatSessionRow(
            session: session,
            active: !surfaceActive && session.id == activeId,
            moveBusy: side.moveBusy.contains(session.id),
            errorText: error,
            reorder: reorder,
            onOpen: {
                router.openChat(session.id)
            },
            onAction: { action in present(action) }
        )
    }

    private func projectRow(_ project: ChatProjectSummary, activeHubId: String?) -> some View {
        let side = app.sidebar.state
        let error = side.reorderError.flatMap { failure in
            failure.id == project.id ? sidebarErrorText(failure.error, app.systemText) : nil
        }
        return ChatProjectRow(
            project: project,
            active: activeHubId == project.id,
            moveBusy: side.moveBusy.contains(project.id),
            errorText: error,
            reorder: reorder,
            onOpen: { router.openProjectHub(project.id) },
            onQuickChat: { router.openProjectHub(project.id, focusComposer: true) },
            onTogglePin: {
                let sidebar = app.sidebar
                let systemText = app.systemText
                Task { @MainActor in
                    if let error = await sidebar.toggleProjectPin(project) {
                        Toast.show(sidebarErrorText(error, systemText), long: true)
                    }
                }
            },
            onDismissError: { app.sidebar.dismissReorderError() },
            onAction: { action in present(action) }
        )
    }

    private func present(_ action: ChatAction) {
        switch action {
        case .menu, .projectMenu:
            break
        case .createProject:
            projectEditor = .create
        case .editProject(let project):
            projectEditor = .edit(project)
        case .projectSettings(let project):
            settings = ProjectSettingsModel(project: project, sidebar: app.sidebar, onClose: { settings = nil })
        case .rename, .move, .delete, .renameProject, .deleteProject:
            dialog = ChatDialogItem(action: action, runner: SidebarActionRunner(onClose: { dialog = nil }))
        }
    }
}
