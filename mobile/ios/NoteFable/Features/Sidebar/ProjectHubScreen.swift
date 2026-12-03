import SwiftUI

private enum HubTab: Equatable {
    case chats
    case pages
}

private enum HubSheet: Identifiable {
    case instructions
    case knowledge(showPicker: Bool)
    case edit

    var id: String {
        switch self {
        case .instructions: return "instructions"
        case .knowledge(let picker): return picker ? "knowledge-picker" : "knowledge"
        case .edit: return "edit"
        }
    }
}

/// 独立项目主页（英雄头 + 长期指令 / 项目知识库双卡片 + Chats / Pages 标签页）。
@MainActor
struct ProjectHubView: View {
    let project: ChatProjectSummary

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var detail: ChatProjectDetail? = nil
    @State private var loading = true
    @State private var loadError: SidebarError? = nil
    @State private var tab: HubTab = .chats
    @State private var sheet: HubSheet? = nil
    @State private var confirmDelete = false
    @State private var pinBusy = false

    var body: some View {
        let untitled = L("sb_untitled")
        let projectSessions = orderedSessions(app.chat.state.sessions.filter { $0.projectId == project.id })
        let files = detail?.files ?? []
        let notes = detail?.notes ?? []
        let knowledgeCount = detail != nil ? (files.count + notes.count) : (project.fileCount + project.noteCount)
        let effectiveDetail = detail ?? ChatProjectDetail(
            id: project.id,
            name: project.name,
            description: project.description,
            icon: project.icon,
            color: project.color,
            pinned: project.pinned
        )

        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 16) {
                // Hero header
                HStack(alignment: .top, spacing: 12) {
                    ProjectBadge(icon: project.icon, color: project.color, size: .lg)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(project.name)
                            .font(.nf(22, weight: 740))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(2)
                            .accessibilityAddTraits(.isHeader)
                        if let desc = project.description, !desc.isEmpty {
                            Button {
                                sheet = .edit
                            } label: {
                                Text(desc)
                                    .font(.nf(13.5))
                                    .foregroundStyle(Sm.muted)
                                    .multilineTextAlignment(.leading)
                            }
                            .buttonStyle(.plain)
                        } else {
                            Button {
                                sheet = .edit
                            } label: {
                                Text(L("sb_add_description"))
                                    .font(.nf(13))
                                    .foregroundStyle(Sm.faint)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    Spacer(minLength: 8)
                    HStack(spacing: 6) {
                        let pinTint = project.pinned ? Color(light: 0xFFD97706, dark: 0xFFFBBF24) : Sm.muted
                        Button {
                            guard !pinBusy else { return }
                            pinBusy = true
                            Task {
                                _ = await app.sidebar.toggleProjectPin(project)
                                pinBusy = false
                            }
                        } label: {
                            LucideIcon(project.pinned ? Lucide.pinOff : Lucide.pin, size: 16, color: pinTint)
                                .frame(width: 36, height: 36)
                                .background(Sm.surface, in: Circle())
                                .overlay(Circle().strokeBorder(project.pinned ? pinTint.opacity(0.4) : Sm.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(pinBusy)
                        .accessibilityLabel(L(project.pinned ? "sb_unpin" : "sb_pin"))

                        Menu {
                            Button { sheet = .edit } label: {
                                NFMenuLabel(title: L("sb_edit_project"), icon: Lucide.pencil)
                            }
                            Button { sheet = .instructions } label: {
                                NFMenuLabel(title: L("sb_instructions"), icon: Lucide.slidersHorizontal)
                            }
                            Button { sheet = .knowledge(showPicker: false) } label: {
                                NFMenuLabel(title: L("sb_project_knowledge"), icon: Lucide.bookOpen)
                            }
                            Divider()
                            Button(role: .destructive) { confirmDelete = true } label: {
                                NFMenuLabel(title: L("delete_project"), icon: Lucide.trash2)
                            }
                        } label: {
                            LucideIcon(Lucide.moreHorizontal, size: 16, color: Sm.muted)
                                .frame(width: 36, height: 36)
                                .background(Sm.surface, in: Circle())
                                .overlay(Circle().strokeBorder(Sm.border, lineWidth: 1))
                        }
                        .accessibilityLabel(L("sb_actions_for_project", project.name))
                    }
                }

                // Responsive Context Cards (single column < 440pt, equal-height 2 columns >= 440pt)
                let chips: [String] = detail == nil ? [] : (
                    files.prefix(2).map(\.filename)
                    + notes.prefix(max(0, 2 - files.count)).map { $0.title.isEmpty ? untitled : $0.title }
                )
                ProjectContextCardLayout(
                    spacing: 10,
                    twoColumnMinWidth: 440
                ) {
                    contextCard(
                        icon: Lucide.slidersHorizontal,
                        title: L("sb_instructions"),
                        preview: (loading && detail == nil)
                            ? L("sb_loading")
                            : ((detail?.instructions).flatMap { $0.isEmpty ? nil : $0 } ?? L("sb_instructions_empty")),
                        chips: []
                    ) {
                        LucideIcon(Lucide.chevronRight, size: 14, color: Sm.faint)
                    } action: {
                        sheet = .instructions
                    }

                    contextCard(
                        icon: Lucide.bookOpen,
                        title: L("sb_project_knowledge"),
                        preview: knowledgeCount > 0
                            ? L("sb_files_and_pages", detail != nil ? files.count : project.fileCount, detail != nil ? notes.count : project.noteCount)
                            : L("sb_knowledge_empty"),
                        chips: chips
                    ) {
                        NotesCountPill(count: knowledgeCount)
                    } action: {
                        sheet = .knowledge(showPicker: false)
                    }
                }

                if let loadError {
                    Text(sidebarErrorText(loadError, app.systemText))
                        .font(.nf(13))
                        .foregroundStyle(Sm.danger)
                }

                // Segmented Tabs
                VStack(spacing: 8) {
                    HStack(spacing: 6) {
                        tabPill(title: L("chats"), count: projectSessions.count, active: tab == .chats) {
                            tab = .chats
                        }
                        tabPill(title: L("pg_pages"), count: detail != nil ? notes.count : project.noteCount, active: tab == .pages) {
                            tab = .pages
                        }
                        Spacer(minLength: 0)
                        if tab == .pages {
                            Button {
                                sheet = .knowledge(showPicker: true)
                            } label: {
                                HStack(spacing: 4) {
                                    LucideIcon(Lucide.plus, size: 14, color: Sm.muted)
                                    Text(L("sb_add_from_workspace"))
                                        .font(.nf(12.5, weight: 550))
                                        .foregroundStyle(Sm.muted)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                            }
                            .buttonStyle(.pressable(cornerRadius: 8))
                        }
                    }
                    Divider()
                }

                if tab == .chats {
                    if projectSessions.isEmpty {
                        Text(L("sb_no_project_chats"))
                            .font(.nf(14))
                            .foregroundStyle(Sm.muted)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .multilineTextAlignment(.center)
                            .padding(.vertical, 24)
                    } else {
                        VStack(spacing: 2) {
                            ForEach(projectSessions) { session in
                                Button {
                                    router.openChat(session.id)
                                } label: {
                                    HStack(spacing: 10) {
                                        ZStack {
                                            if let emoji = session.icon, !emoji.isEmpty {
                                                Text(emoji).font(.system(size: 17))
                                            } else {
                                                LucideIcon(Lucide.messageSquareText, size: 16, color: Sm.muted)
                                            }
                                        }
                                        .frame(width: 26, height: 26)

                                        Text(session.title)
                                            .font(.nf(15, weight: 500))
                                            .foregroundStyle(Sm.ink)
                                            .lineLimit(1)
                                            .frame(maxWidth: .infinity, alignment: .leading)

                                        if session.pinned {
                                            LucideIcon(Lucide.pin, size: 12, color: Sm.faint)
                                        }
                                        let ago = formatShortRelativeTime(session.updatedAt)
                                        if !ago.isEmpty {
                                            Text(ago)
                                                .font(.nf(12))
                                                .foregroundStyle(Sm.faint)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 11)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.pressable(cornerRadius: 11))
                            }
                        }
                    }
                } else {
                    if loading && detail == nil {
                        Spinner(size: 18)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else if notes.isEmpty {
                        VStack(spacing: 10) {
                            Text(L("sb_no_linked_pages"))
                                .font(.nf(14))
                                .foregroundStyle(Sm.muted)
                            NotionButton(L("sb_add_from_workspace")) {
                                sheet = .knowledge(showPicker: true)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 24)
                    } else {
                        VStack(spacing: 2) {
                            ForEach(notes) { note in
                                let kindLabel = L(pageKindLabel(note.kind))
                                let ago = formatShortRelativeTime(note.updatedAt)
                                Button {
                                    router.openNote(note.id)
                                } label: {
                                    HStack(spacing: 10) {
                                        projectPageKindBadge(note.kind, icon: note.icon)
                                        VStack(alignment: .leading, spacing: 1) {
                                            Text(note.title.isEmpty ? untitled : note.title)
                                                .font(.nf(15, weight: 500))
                                                .foregroundStyle(Sm.ink)
                                                .lineLimit(1)
                                            Text(ago.isEmpty ? kindLabel : "\(kindLabel) · \(ago)")
                                                .font(.nf(12))
                                                .foregroundStyle(Sm.muted)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 10)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.pressable(cornerRadius: 11))
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: 760, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .task(id: project.id) {
            loading = true
            loadError = nil
            switch await app.sidebar.loadProjectDetail(project.id) {
            case .success(let loaded): detail = loaded
            case .failure(let error): loadError = SidebarError.of(error, "sb_err_load_project_settings")
            }
            loading = false
        }
        .task(id: "\(ScreenshotHooks.sceneTick)-\(project.id)-\(loading)") {
            guard ScreenshotHooks.isActive, !loading else { return }
            if ScreenshotHooks.consume(.projectHub) {
                ScreenshotHooks.markReady(.projectHub)
            }
        }
        .sheet(item: $sheet) { active in
            switch active {
            case .instructions:
                ProjectInstructionsSheet(
                    project: project,
                    initial: effectiveDetail.instructions ?? "",
                    onClose: { sheet = nil },
                    onSave: { nextText in
                        let err = await app.sidebar.saveProjectSettings(
                            project.id,
                            ProjectSettingsChanges(instructions: nextText, noteIds: nil)
                        )
                        if err == nil {
                            var updated = effectiveDetail
                            let trimmed = ApiText.trim(nextText)
                            updated.instructions = trimmed.isEmpty ? nil : trimmed
                            detail = updated
                        }
                        return err
                    }
                )
            case .knowledge(let showPicker):
                ProjectKnowledgeSheet(
                    project: project,
                    detail: effectiveDetail,
                    initialShowPicker: showPicker,
                    onClose: { sheet = nil },
                    onDetailUpdated: { detail = $0 },
                    onOpenNote: { id in router.openNote(id) }
                )
            case .edit:
                ProjectEditorDialog(
                    project: project,
                    onClose: { sheet = nil },
                    onSave: { name, desc, iconKey, colorKey in
                        let res = await app.sidebar.updateProject(
                            project.id,
                            name: name,
                            description: desc,
                            clearDescription: desc == nil,
                            icon: iconKey,
                            color: colorKey
                        )
                        if let saved = res.project, var current = detail {
                            current.name = saved.name
                            current.description = saved.description
                            current.icon = saved.icon
                            current.color = saved.color
                            detail = current
                        }
                        return res.error
                    }
                )
            }
        }
        .confirmationDialog(
            L("sb_delete_name_q", project.name),
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button(L("sb_delete_"), role: .destructive) {
                Task {
                    if let err = await app.sidebar.deleteProject(project.id) {
                        Toast.show(sidebarErrorText(err, app.systemText), long: true)
                    }
                }
            }
            Button(L("cancel"), role: .cancel) {}
        } message: {
            Text(L("sb_project_delete_body"))
        }
    }

    private func contextCard<Trailing: View>(
        icon: [String],
        title: String,
        preview: String,
        chips: [String],
        @ViewBuilder trailing: () -> Trailing,
        action: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    LucideIcon(icon, size: 14, strokeWidth: 2, color: Sm.ink)
                    Text(title)
                        .font(.nf(13.5, weight: 650))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    trailing()
                }
                Text(preview)
                    .font(.nf(12.5))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                if !chips.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(Array(chips.enumerated()), id: \.offset) { _, label in
                            Text(label)
                                .font(.nf(11))
                                .foregroundStyle(Sm.text)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Sm.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
                        }
                    }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Sm.sidebar, in: shape)
            .overlay(shape.strokeBorder(Sm.border, lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
    }

    private func tabPill(title: String, count: Int, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(title)
                    .font(.nf(14, weight: 600))
                    .foregroundStyle(active ? Sm.ink : Sm.muted)
                Text(String(count))
                    .font(.nf(12, weight: 500))
                    .foregroundStyle(active ? Sm.ink.opacity(0.72) : Sm.faint)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(active ? Sm.activeRow : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// 全部项目总览页（搜索、新建项目、置顶在前、卡片点击进 Hub、右侧 ✎ 直达在该项目开聊）。
@MainActor
struct ProjectsOverviewView: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var query = ""
    @State private var creating = false

    var body: some View {
        let projects = app.sidebar.state.projects
        let sessions = app.chat.state.sessions
        let counts = Dictionary(grouping: sessions.compactMap(\.projectId), by: { $0 }).mapValues(\.count)
        let sorted = projects.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned }
            return false
        }
        let trimmedQuery = ApiText.trim(query).lowercased()
        let filtered = trimmedQuery.isEmpty ? sorted : sorted.filter {
            $0.name.lowercased().contains(trimmedQuery) || ($0.description ?? "").lowercased().contains(trimmedQuery)
        }

        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(L("projects"))
                            .font(.nf(24, weight: 750))
                            .foregroundStyle(Sm.ink)
                            .accessibilityAddTraits(.isHeader)
                        Text(L("sb_projects_subtitle"))
                            .font(.nf(13.5))
                            .foregroundStyle(Sm.muted)
                    }
                    Spacer(minLength: 8)
                    NotionButton(L("new_project"), kind: .primary) {
                        creating = true
                    }
                }

                HStack(spacing: 8) {
                    LucideIcon(Lucide.search, size: 15, color: Sm.muted)
                    TextField(L("sb_search_projects"), text: $query)
                        .font(.nf(14.5))
                        .textInputAutocapitalization(.never)
                }
                .padding(.horizontal, 12)
                .frame(height: 44)
                .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))

                if filtered.isEmpty {
                    VStack(spacing: 10) {
                        Text(L(projects.isEmpty ? "sb_projects_empty" : "sb_no_matching_projects"))
                            .font(.nf(14))
                            .foregroundStyle(Sm.muted)
                            .multilineTextAlignment(.center)
                        if projects.isEmpty {
                            NotionButton(L("new_project"), kind: .primary) { creating = true }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 32)
                } else {
                    VStack(spacing: 10) {
                        ForEach(filtered) { project in
                            let chatsCount = counts[project.id] ?? 0
                            let knowledgeCount = project.fileCount + project.noteCount
                            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
                            HStack(spacing: 12) {
                                Button {
                                    router.openProjectHub(project.id)
                                } label: {
                                    HStack(spacing: 12) {
                                        ProjectBadge(icon: project.icon, color: project.color, size: .md)
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 5) {
                                                Text(project.name)
                                                    .font(.nf(15.5, weight: 620))
                                                    .foregroundStyle(Sm.ink)
                                                    .lineLimit(1)
                                                if project.pinned {
                                                    LucideIcon(Lucide.pin, size: 12, color: Sm.faint)
                                                }
                                            }
                                            if let desc = project.description, !desc.isEmpty {
                                                Text(desc)
                                                    .font(.nf(12.5))
                                                    .foregroundStyle(Sm.muted)
                                                    .lineLimit(1)
                                            }
                                            Text(L("sb_chats_and_knowledge", chatsCount, knowledgeCount))
                                                .font(.nf(12))
                                                .foregroundStyle(Sm.faint)
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button {
                                    router.openProjectHub(project.id, focusComposer: true)
                                } label: {
                                    LucideIcon(Lucide.penLine, size: 16, strokeWidth: 1.9, color: Sm.muted)
                                        .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.pressable(cornerRadius: 9))
                                .accessibilityLabel(L("sb_new_chat_in_name", project.name))
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .background(Sm.sidebar, in: shape)
                            .overlay(shape.strokeBorder(Sm.border, lineWidth: 1))
                        }
                    }
                }
            }
            .frame(maxWidth: 760, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity)
        }
        .sheet(isPresented: $creating) {
            ProjectEditorDialog(
                onClose: { creating = false },
                onSave: { name, desc, iconKey, colorKey in
                    let res = await app.sidebar.createProject(name, description: desc, icon: iconKey, color: colorKey)
                    if let created = res.project {
                        router.openProjectHub(created.id)
                    }
                    return res.error
                }
            )
        }
    }
}

@MainActor
private struct ProjectInstructionsSheet: View {
    let project: ChatProjectSummary
    let initial: String
    let onClose: () -> Void
    let onSave: @MainActor (String) async -> SidebarError?

    @Environment(AppEnvironment.self) private var app
    @State private var text: String
    @State private var busy = false
    @State private var error: SidebarError? = nil

    init(
        project: ChatProjectSummary,
        initial: String,
        onClose: @escaping () -> Void,
        onSave: @escaping @MainActor (String) async -> SidebarError?
    ) {
        self.project = project
        self.initial = initial
        self.onClose = onClose
        self.onSave = onSave
        self._text = State(initialValue: initial)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(project.name)
                        .font(.nf(13.5))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                    Spacer()
                    Text("\(text.count)/\(MAX_PROJECT_INSTRUCTIONS)")
                        .font(.nf(12))
                        .foregroundStyle(Sm.faint)
                }
                TextEditor(text: $text)
                    .font(.nf(14.5))
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
                    .frame(minHeight: 180)
                    .disabled(busy)
                    .onChange(of: text) { _, value in
                        if value.count > MAX_PROJECT_INSTRUCTIONS {
                            text = String(value.prefix(MAX_PROJECT_INSTRUCTIONS))
                        }
                    }
                if let error {
                    Text(sidebarErrorText(error, app.systemText))
                        .font(.nf(13))
                        .foregroundStyle(Sm.danger)
                }
                Spacer(minLength: 0)
            }
            .padding(18)
            .background(Sm.surface)
            .navigationTitle(L("sb_instructions"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("cancel")) { if !busy { onClose() } }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L(busy ? "sb_saving" : "save")) {
                        guard !busy else { return }
                        busy = true
                        error = nil
                        let payload = text
                        Task { @MainActor in
                            let err = await onSave(payload)
                            busy = false
                            if let err { error = err } else { onClose() }
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(busy)
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }
}

/// 窄宽（< 440pt）下纵向单列排布上下文卡片避免截断；宽屏并排双列并强制两张卡片等高（SwiftUI Layout 在 RTL 下自动镜像）。
private struct ProjectContextCardLayout: Layout {
    var spacing: CGFloat = 10
    var twoColumnMinWidth: CGFloat = 440

    private func usesTwoColumns(for width: CGFloat?, count: Int) -> Bool {
        guard count == 2, let width, width.isFinite else { return false }
        return width >= twoColumnMinWidth
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        if usesTwoColumns(for: proposal.width, count: subviews.count), let width = proposal.width {
            let colWidth = max(0, (width - spacing) / 2)
            let colProposal = ProposedViewSize(width: colWidth, height: nil)
            let h0 = subviews[0].sizeThatFits(colProposal).height
            let h1 = subviews[1].sizeThatFits(colProposal).height
            return CGSize(width: width, height: max(h0, h1))
        }
        let itemProposal = ProposedViewSize(width: proposal.width, height: nil)
        var totalHeight: CGFloat = 0
        var maxWidth: CGFloat = proposal.width ?? 0
        for (idx, subview) in subviews.enumerated() {
            let size = subview.sizeThatFits(itemProposal)
            totalHeight += size.height
            if idx > 0 { totalHeight += spacing }
            if proposal.width == nil { maxWidth = max(maxWidth, size.width) }
        }
        return CGSize(width: maxWidth, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        if usesTwoColumns(for: proposal.width, count: subviews.count) {
            let colWidth = max(0, (bounds.width - spacing) / 2)
            let cellProposal = ProposedViewSize(width: colWidth, height: bounds.height)
            subviews[0].place(at: CGPoint(x: bounds.minX, y: bounds.minY), anchor: .topLeading, proposal: cellProposal)
            subviews[1].place(at: CGPoint(x: bounds.minX + colWidth + spacing, y: bounds.minY), anchor: .topLeading, proposal: cellProposal)
            return
        }
        let itemProposal = ProposedViewSize(width: bounds.width, height: nil)
        var y = bounds.minY
        for subview in subviews {
            let measuredHeight = subview.sizeThatFits(itemProposal).height
            subview.place(
                at: CGPoint(x: bounds.minX, y: y),
                anchor: .topLeading,
                proposal: ProposedViewSize(width: bounds.width, height: measuredHeight)
            )
            y += measuredHeight + spacing
        }
    }
}
