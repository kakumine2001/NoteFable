import SwiftUI

// 侧栏的聊天部分（网页 chat-sidebar.tsx，#287 现代极简重设计）：
// - 分区（Pinned / Projects / Chats）全部支持轻点标题折叠/展开；无彩色徽章、无计数胶囊、无水平分割线，靠留白和静谧 12.5pt 小标题层级区分。
// - 聊天行：纯文字 15pt、高 44pt、圆角 10pt；无左侧自动 Emoji，无行尾常驻 "..."，长按弹出原生菜单和预览，按住拖动排序 / 移入项目。
// 行本身在 ChatSidebarRows.swift，菜单里的对话框在 ChatActionsUI.swift，项目设置在 ProjectSettingsDialog.swift。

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
    /// 开着的对话框（改名、移到项目、删除、新建项目）。
    @State private var dialog: ChatDialogItem? = nil
    /// 开着的项目设置。
    @State private var settings: ProjectSettingsModel? = nil

    nonisolated static func == (lhs: ChatDrawerList, rhs: ChatDrawerList) -> Bool {
        lhs.sessions == rhs.sessions && lhs.activeId == rhs.activeId && lhs.loading == rhs.loading && lhs.failed == rhs.failed
    }

    var body: some View {
        let side = app.sidebar.state
        let groups = SidebarGroups.of(sessions, side.projects)
        let pinnedOpen = !side.collapsedSections.contains("pinned")
        let projectsOpen = !side.collapsedSections.contains("projects")
        let chatsOpen = !side.collapsedSections.contains("chats")

        VStack(alignment: .leading, spacing: 0) {
            if !groups.pinned.isEmpty {
                SidebarSectionHeading(
                    title: L("sb_pinned"),
                    isOpen: pinnedOpen,
                    isFirst: true,
                    onToggle: { app.sidebar.toggleSection("pinned") }
                )
                if pinnedOpen {
                    ForEach(groups.pinned) { session in
                        row(session, side)
                    }
                }
            }

            SidebarSectionHeading(
                title: L("projects"),
                isOpen: projectsOpen,
                isFirst: groups.pinned.isEmpty,
                onToggle: { app.sidebar.toggleSection("projects") }
            ) {
                NFIconButton(Lucide.plus, label: L("new_project"), size: 36, iconSize: 15, color: Sm.muted, cornerRadius: 8) {
                    app.sidebar.expandSection("projects")
                    present(.createProject)
                }
            }
            if projectsOpen {
                if side.projectsFailed {
                    SidebarSmallNote(L("sb_err_load_projects"), color: Sm.danger)
                }
                if let error = side.createError {
                    SidebarSmallNote(sidebarErrorText(error, app.systemText), color: Sm.danger)
                }
                ForEach(side.projects) { project in
                    projectSection(project, side, groups)
                }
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
                        row(session, side)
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
        .reorderContainer(reorder, systemDrag: true, onStart: { _ in app.sidebar.dismissReorderError() }) { id, target in
            app.sidebar.drop(id, on: target)
        }
        .nfDialog(item: $dialog, dismissDisabled: dialog?.runner.busy ?? false) { item in
            ChatActionDialog(item: item)
        }
        .nfPanel(isPresented: settingsPresented, style: ProjectSettingsDialog.panelStyle) {
            if let settings {
                ProjectSettingsDialog(model: settings)
            }
        }
        .onChange(of: app.identityGeneration) { _, _ in
            dialog = nil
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

    private func row(_ session: SessionSummary, _ side: SidebarUiState) -> some View {
        let error = side.reorderError.flatMap { failure in
            failure.id == session.id ? sidebarErrorText(failure.error, app.systemText) : nil
        }
        return ChatSessionRow(
            session: session,
            active: session.id == activeId,
            moveBusy: side.moveBusy.contains(session.id),
            errorText: error,
            reorder: reorder,
            onOpen: {
                router.openChat(session.id)
            },
            onAction: { action in present(action) }
        )
    }

    @ViewBuilder
    private func projectSection(_ project: ChatProjectSummary, _ side: SidebarUiState, _ groups: SidebarGroups) -> some View {
        let collapsed = side.collapsed.contains(project.id)
        ChatProjectRow(
            project: project,
            collapsed: collapsed,
            reorder: reorder,
            onToggle: { app.sidebar.toggleProject(project.id) },
            onNewChat: { newChat(in: project.id) },
            onAction: { action in present(action) }
        )
        if !collapsed {
            let rows = groups.byProject[project.id] ?? []
            VStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { session in
                    row(session, side)
                }
                if rows.isEmpty {
                    SidebarSmallNote(L(emptyProjectNoteKey(project.id, groups)), color: Sm.faint, vertical: 4)
                }
            }
            .notesIndentedMembers()
        }
    }

    /// 项目里的新建聊天：在笔记工作区时先保存打开的笔记，成功后再建聊天、切换标签并关抽屉。
    private func newChat(in projectId: String) {
        router.openNewChat(inProject: projectId)
    }

    private func present(_ action: ChatAction) {
        switch action {
        case .menu, .projectMenu:
            break
        case .projectSettings(let project):
            settings = ProjectSettingsModel(project: project, sidebar: app.sidebar, onClose: { settings = nil })
        case .rename, .move, .delete, .createProject, .renameProject, .deleteProject:
            dialog = ChatDialogItem(action: action, runner: SidebarActionRunner(onClose: { dialog = nil }))
        }
    }
}
