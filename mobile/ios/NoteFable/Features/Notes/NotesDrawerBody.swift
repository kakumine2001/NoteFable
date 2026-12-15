import SwiftUI

// 侧栏的工作区部分（网页 NotesSidebar，#287 现代极简重设计）：
// - Favorites / Projects / Notes / Whiteboards / Slides 全部支持轻点标题折叠/展开；无彩色徽章、无计数胶囊、无水平分割线。
// - 页面行与收藏行：静谧单色类型图标（自定义表情/图片照常显示）+ 15pt 标题，无行尾常驻 "+" / "..." / 铅笔 / 星星，
//   全部收进原生 .contextMenu（长按菜单），页面行同时支持系统拖放排序（.reorderSystemDrag）与无障碍操作。
// - 项目行：右侧仅保留单个安静系统菜单 "..."（含新建页面 / 用 AI 生成 / 导入 PPTX / 重命名 / 删除），并支持长按菜单。

/// 抽屉里的工作区部分。
@MainActor
struct NotesDrawerBody: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var dialog: NotesDialogState?
    @State private var reorder = ReorderDragController()

    init() {}

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let side = app.sidebar.state
        let phase = state.workspaceLoadPhase(
            projects: side.projects,
            projectsLoaded: side.projectsLoaded,
            projectsFailed: side.projectsFailed
        )
        let busy = state.busy || state.loading || phase == .loading
        VStack(alignment: .leading, spacing: 0) {
            NotesDrawerList(busy: busy, reorder: reorder, dialog: $dialog)
                .padding(.horizontal, 10)
                .reorderContainer(reorder, systemDrag: true, onStart: { [reorder] _ in
                    NoteReorderOrigin.shared.surface = .drawer
                    reorder.rules = {
                        noteDropRules(
                            notes.state,
                            projects: app.sidebar.state.projects,
                            projectsLoaded: app.sidebar.state.projectsLoaded
                        )
                    }
                    notes.dismissReorderError()
                    app.sidebar.dismissReorderError()
                }) { id, target in
                    if let projectId = projectIdFromDrag(id) {
                        if case .row(let rawTarget, let after) = target, let targetProjectId = projectIdFromDrag(rawTarget) {
                            app.sidebar.reorderProject(ReorderMove(id: projectId, targetId: targetProjectId, after: after))
                        }
                    } else {
                        notes.drop(id, on: target)
                    }
                }
                .onAppear {
                    reorder.rules = {
                        noteDropRules(
                            notes.state,
                            projects: app.sidebar.state.projects,
                            projectsLoaded: app.sidebar.state.projectsLoaded
                        )
                    }
                }

            // 工具区（回收站），靠留白自然区隔。
            VStack(spacing: 1) {
                NotesSidebarActionRow(icon: Lucide.trash2, title: L("trash")) {
                    router.dismissDrawer()
                    notes.openTrash()
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 14)
            .padding(.bottom, 12)
        }
        .notesDialogs($dialog)
        .onChange(of: app.identityGeneration) { _, _ in dialog = nil }
    }
}

// MARK: - 列表

@MainActor
private struct NotesDrawerList: View {
    let busy: Bool
    let reorder: ReorderDragController
    @Binding var dialog: NotesDialogState?
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let side = app.sidebar.state
        let projects = side.projects
        let phase = state.workspaceLoadPhase(
            projects: projects,
            projectsLoaded: side.projectsLoaded,
            projectsFailed: side.projectsFailed
        )
        let knownProjectIds: Set<String>? = side.projectsLoaded ? Set(projects.map(\.id)) : nil
        let favorites = state.favorites
        VStack(alignment: .leading, spacing: 0) {
            switch phase {
            case .loading:
                Text(L("loading_notes"))
                    .font(.nf(14))
                    .foregroundStyle(Sm.muted)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 16)
            case .error:
                NotesErrorBar(
                    state.error.map { notesErrorText($0, app.systemText) } ?? L("sb_err_load_projects"),
                    onRetry: {
                        notes.refresh()
                        app.sidebar.refreshProjectsIfNeeded()
                    }
                )
                .padding(.horizontal, 2)
                .padding(.vertical, 12)
            case .empty, .ready:
            if !favorites.isEmpty {
                SidebarSectionHeading(
                    title: L("pg_favorites"),
                    isOpen: !state.favoritesCollapsed,
                    isFirst: true,
                    onToggle: { notes.toggleFavoritesSection() }
                )
                if !state.favoritesCollapsed {
                    ForEach(favorites) { page in
                        NotesDrawerFavoriteRow(page: page, busy: busy, dialog: $dialog)
                    }
                }
            }

            SidebarSectionHeading(
                title: L("projects"),
                isOpen: !state.projectsCollapsed,
                isFirst: favorites.isEmpty,
                onToggle: { notes.toggleProjectsSection() }
            ) {
                NFIconButton(Lucide.plus, label: L("new_project"), size: 36, iconSize: 15, color: Sm.muted, cornerRadius: 8) {
                    notes.expandProjectsSection()
                    dialog = .createProject
                }
            }
            if side.projectsFailed {
                Text(L("sb_err_load_projects"))
                    .font(.nf(12))
                    .nfLineHeight(16, fontSize: 12)
                    .foregroundStyle(Sm.danger)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 4)
            }
            if !state.projectsCollapsed {
                ForEach(projects) { project in
                    projectSection(project, state, side)
                }
            }

            if state.iconError {
                Text(L("em_note_icon_failed"))
                    .font(.nf(12))
                    .nfLineHeight(16, fontSize: 12)
                    .foregroundStyle(Sm.danger)
                    .padding(.horizontal, 12)
            }

            ForEach(state.sections(knownProjectIds: knownProjectIds), id: \.kind) { section in
                sectionView(section, state)
            }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func sectionView(_ section: WorkspaceSection, _ state: NotesUiState) -> some View {
        let notes = app.notes
        let isOpen = !state.collapsedSections.contains(section.kind)
        NotesSectionHeading(
            kind: section.kind,
            isOpen: isOpen,
            busy: busy,
            onToggle: { notes.toggleSection(section.kind) },
            onCreate: { router.createNote(kind: section.kind) },
            onGenerate: { router.openAiGenerate(AiGenerateTarget(kind: section.kind)) },
            onImportPptx: section.kind == .slides ? { router.openPptxImport() } : nil
        )
        .reorderDropZone(noteSectionZone(section.kind), in: reorder)
        if isOpen {
            ForEach(section.roots) { page in
                NotesDrawerTree(page: page, busy: busy, reorder: reorder, dialog: $dialog)
            }
            if section.kind == .note && state.pages.isEmpty && state.loaded {
                Text(L("notes_list_empty"))
                    .font(.nf(13))
                    .nfLineHeight(20, fontSize: 13)
                    .foregroundStyle(Sm.faint)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
            }
        }
    }

    @ViewBuilder
    private func projectSection(_ project: ChatProjectSummary, _ state: NotesUiState, _ side: SidebarUiState) -> some View {
        let members = state.members(project.id)
        let isOpen = !state.collapsed.contains(project.id)
        projectRow(project, state: state, side: side, isOpen: isOpen)
        if isOpen {
            VStack(alignment: .leading, spacing: 0) {
                if members.isEmpty {
                    Text(L("no_notes_in_project"))
                        .font(.nf(12))
                        .nfLineHeight(16, fontSize: 12)
                        .foregroundStyle(Sm.faint)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                }
                ForEach(members) { page in
                    NotesDrawerTree(page: page, busy: busy, reorder: reorder, dialog: $dialog)
                }
            }
            .notesIndentedMembers()
        }
    }

    /// 统一项目行：折叠箭头 + 项目图标徽章 + 名称 15/500 + 置顶标记，支持长按拖动排序与拖入页面，
    /// 右侧收进安静系统菜单 "..."（新建页面 / 打开项目 / 编辑项目 / 置顶 / 删除），并支持长按菜单。
    private func projectRow(_ project: ChatProjectSummary, state: NotesUiState, side: SidebarUiState, isOpen: Bool) -> some View {
        let notes = app.notes
        let dragId = projectDragId(project.id)
        let line = reorder.dropLine(dragId)
        let moveBusy = side.moveBusy.contains(project.id)
        let errorText = side.reorderError.flatMap { failure in
            failure.id == project.id ? sidebarErrorText(failure.error, app.systemText) : nil
        }
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        return HStack(spacing: 0) {
            Button {
                if !reorder.swallowsTap() { notes.toggleGroup(project.id) }
            } label: {
                HStack(spacing: 7) {
                    LucideIcon(isOpen ? Lucide.chevronDown : Lucide.chevronRight, size: 13, color: Sm.faint)
                    ProjectBadge(icon: project.icon, color: project.color, size: .sm)
                    Text(project.name)
                        .font(.nf(15, weight: 520))
                        .nfLineHeight(21, fontSize: 15)
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                    if project.pinned {
                        LucideIcon(Lucide.pin, size: 12, color: Sm.faint)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, 8)
                .padding(.trailing, 4)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .accessibilityIdentifier("workspace.projectRow.\(project.id)")

            Menu {
                projectMenuItems(project, kinds: state.kinds)
            } label: {
                LucideIcon(Lucide.moreHorizontal, size: 16, strokeWidth: 2, color: Sm.faint)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L("sb_actions_for_project", project.name))
            .padding(.trailing, 2)
        }
        .frame(minHeight: 44)
        .overlay(alignment: .top) {
            if line.before { ReorderDropLine() }
        }
        .overlay(alignment: .bottom) {
            if line.after { ReorderDropLine() }
        }
        .clipShape(shape)
        .contentShape(.contextMenuPreview, shape)
        .contentShape(.dragPreview, shape)
        .contextMenu {
            projectMenuItems(project, kinds: state.kinds)
                .environment(app)
                .environment(router)
        }
        .reorderSystemDrag(dragId, in: reorder, locked: moveBusy) {
            HStack(spacing: 8) {
                ProjectBadge(icon: project.icon, color: project.color, size: .sm)
                Text(project.name)
                    .font(.nf(15, weight: 560))
                    .foregroundStyle(Sm.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .frame(height: 44)
            .frame(maxWidth: 280, alignment: .leading)
            .background(Sm.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .reorderRow(dragId, in: reorder, showsDropLine: false)
        .reorderDropZone(project.id, in: reorder)
        .reorderError(errorText) { app.sidebar.dismissReorderError() }
    }

    @ViewBuilder
    private func projectMenuItems(_ project: ChatProjectSummary, kinds: [PageKind]) -> some View {
        ForEach(kinds, id: \.self) { kind in
            Button {
                router.createNote(kind: kind, groupId: project.id)
            } label: {
                NFMenuLabel(title: L(kinds.count > 1 ? pageKindLabel(kind) : pageKindNewLabel(kind)), icon: pageKindIcon(kind))
            }
            .disabled(busy)
        }
        Button {
            router.openAiGenerate(AiGenerateTarget(groupId: project.id))
        } label: {
            NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
        }
        .disabled(busy)
        if kinds.contains(.slides) {
            Button {
                router.openPptxImport(PptxImportTarget(groupId: project.id))
            } label: {
                NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
            }
            .disabled(busy)
        }
        Divider()
        Button {
            router.openProjectHub(project.id)
        } label: {
            NFMenuLabel(title: L("sb_open_project"), icon: Lucide.folderOpen)
        }
        Button {
            dialog = .editProject(project)
        } label: {
            NFMenuLabel(title: L("sb_edit_project"), icon: Lucide.pencil)
        }
        Button {
            let sidebar = app.sidebar
            let systemText = app.systemText
            Task { @MainActor in
                if let error = await sidebar.toggleProjectPin(project) {
                    Toast.show(sidebarErrorText(error, systemText), long: true)
                }
            }
        } label: {
            NFMenuLabel(title: L(project.pinned ? "sb_unpin" : "sb_pin"), icon: project.pinned ? Lucide.pinOff : Lucide.pin)
        }
        Divider()
        Button(role: .destructive) {
            dialog = .deleteProject(project)
        } label: {
            NFMenuLabel(title: L("delete_project"), icon: Lucide.trash2)
        }
    }
}

// MARK: - 子页面的树

@MainActor
private struct NotesDrawerTree: View {
    let page: NotePageSummary
    let busy: Bool
    let reorder: ReorderDragController
    @Binding var dialog: NotesDialogState?
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let state = app.notes.state
        let kids = state.children(page.id)
        let isOpen = state.isExpanded(page.id)
        NotesDrawerRow(page: page, busy: busy, expanded: isOpen, reorder: reorder, dialog: $dialog)
        if isOpen {
            VStack(alignment: .leading, spacing: 0) {
                if kids.isEmpty {
                    Text(L("pg_no_pages_inside"))
                        .font(.nf(13))
                        .nfLineHeight(19.5, fontSize: 13)
                        .foregroundStyle(Sm.faint)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                }
                ForEach(kids) { child in
                    NotesDrawerTree(page: child, busy: busy, reorder: reorder, dialog: $dialog)
                }
            }
            .notesIndentedMembers()
        }
    }
}

// MARK: - 笔记行

/// 页面行（高 44、圆角 10）：展开箭头 + 静谧单色图标（自定义表情/图片照常显示）+ 15pt 标题，无行尾常驻按钮。
/// 长按弹出原生 Liquid Glass 菜单（含新建子页面 / 重命名 / 收藏 / 移动 / 回收站），按住拖动排序 / 移入项目。
@MainActor
private struct NotesDrawerRow: View {
    let page: NotePageSummary
    let busy: Bool
    let expanded: Bool
    let reorder: ReorderDragController
    @Binding var dialog: NotesDialogState?
    @State private var picking = false
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let active = state.open?.id == page.id
        let line = reorder.dropLine(page.id)
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let iconTint = active ? Sm.ink : Sm.muted
        let dragLocked = busy || state.moveBusy.contains(page.id)
        // 点图标和点标题一样打开这一页（不误开表情选择器）；换图标在长按菜单和读屏的操作里。
        HStack(spacing: 0) {
            toggle
            title(active: active, kinds: state.kinds, tint: iconTint)
                .overlay(alignment: .leading) { pickerAnchor }
        }
        .padding(.leading, 4)
        .padding(.trailing, 10)
        .frame(minHeight: 44)
        .overlay(alignment: .top) {
            if line.before { ReorderDropLine() }
        }
        .overlay(alignment: .bottom) {
            if line.after { ReorderDropLine() }
        }
        .clipShape(shape)
        .sidebarActiveRow(active: active, cornerRadius: 10)
        .contentShape(.contextMenuPreview, shape)
        .contentShape(.dragPreview, shape)
        .contextMenu {
            menuItems(kinds: state.kinds)
        }
        .reorderSystemDrag(page.id, in: reorder, locked: dragLocked) {
            dragPreview(tint: iconTint)
        }
        .reorderRow(page.id, in: reorder, showsDropLine: false)
        .reorderError(errorText(state)) { notes.dismissReorderError() }
    }

    private func openNote() {
        router.openNote(page.id, title: page.title, icon: page.icon, kind: page.kind)
    }

    private func dragPreview(tint: Color) -> some View {
        HStack(spacing: 6) {
            NFIconTile(emoji: page.icon, fallback: pageKindIcon(page.kind), box: 24, glyph: 15, color: tint, strokeWidth: 1.8)
            Text(displayPageTitle(page.title, kind: page.kind))
                .font(.nf(15, weight: 560))
                .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : Sm.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .frame(height: 44)
        .frame(maxWidth: 280, alignment: .leading)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var toggle: some View {
        let notes = app.notes
        return Button {
            notes.toggleExpanded(page.id)
        } label: {
            LucideIcon(expanded ? Lucide.chevronDown : Lucide.chevronRight, size: 13, color: Sm.faint)
                .frame(width: 20, height: 30)
        }
        .buttonStyle(.pressable(cornerRadius: 5))
        .accessibilityLabel(L(expanded ? "pg_collapse_title" : "pg_expand_title", displayPageTitle(page.title, kind: page.kind)))
    }

    /// 表情选择器挂在图标的位置（iPad 的弹出框箭头指着图标；iPhone 是底部的面板）。
    private var pickerAnchor: some View {
        let notes = app.notes
        let pageId = page.id
        return Color.clear
            .frame(width: 28, height: 30)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .emojiPicker(
                isPresented: $picking,
                current: page.icon,
                allowUpload: true,
                onUploadImage: { bytes, fileName, mimeType in
                    try await notes.uploadNoteIcon(bytes: bytes, fileName: fileName, mimeType: mimeType)
                },
                onStorageLimit: { limit in
                    notes.showStorageLimit(limit)
                }
            ) { icon in
                Task { @MainActor in _ = await notes.changeIcon(pageId, icon) }
            }
    }

    private func menuItems(kinds: [PageKind]) -> some View {
        NoteRowMenuItems(page: page, kinds: kinds, busy: busy, dialog: $dialog, onChangeIcon: changeIconAction)
            .environment(app)
            .environment(router)
    }

    /// 长按菜单的「更换图标」：等菜单收起后再打开选择器（菜单还在退场时弹不出来）。锁定的页面不提供。
    private var changeIconAction: (() -> Void)? {
        if page.locked { return nil }
        let picking = $picking
        let action: () -> Void = {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(350))
                picking.wrappedValue = true
            }
        }
        return action
    }

    private func title(active: Bool, kinds: [PageKind], tint: Color) -> some View {
        let fav = page.favoritedAt != nil
        return Button {
            if !reorder.swallowsTap() { openNote() }
        } label: {
            HStack(spacing: 0) {
                NFIconTile(emoji: page.icon, fallback: pageKindIcon(page.kind), box: 28, glyph: 15, color: tint, strokeWidth: 1.8)
                    .accessibilityHidden(true)
                Text(displayPageTitle(page.title, kind: page.kind))
                    .font(.nf(15, weight: active ? 560 : 420))
                    .nfLineHeight(21, fontSize: 15)
                    .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : (active ? Sm.ink : Sm.text))
                    .lineLimit(1)
                    .padding(.leading, 5)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 0))
        .disabled(busy)
        .accessibilityIdentifier("workspace.pageRow.\(page.id)")
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityActions {
            if !busy {
                ForEach(kinds, id: \.self) { kind in
                    Button(L(kinds.count > 1 ? pageKindLabel(kind) : pageKindNewLabel(kind))) {
                        router.createNote(parentId: page.id, kind: kind)
                    }
                }
                if !page.locked {
                    Button(L("sb_rename")) { dialog = .renamePage(page) }
                    Button(L("em_change_icon")) { picking = true }
                }
                Button(L(fav ? "pg_remove_from_favorites" : "pg_add_to_favorites")) {
                    let notes = app.notes
                    let id = page.id
                    Task { @MainActor in _ = await notes.setFavorite(id, !fav) }
                }
                Button(L("pg_move_to")) { dialog = .move(pageId: page.id) }
                Button(L("move_to_trash")) { dialog = .trashNote(page) }
            }
        }
    }

    private func errorText(_ state: NotesUiState) -> String? {
        guard let failure = state.reorderError, failure.id == page.id,
              NoteReorderOrigin.shared.surface == .drawer else { return nil }
        return reorderFailureText(failure, app.systemText)
    }
}

// MARK: - 收藏的行

/// 页面行的原生 Liquid Glass 长按菜单：在里面新建、改名、收藏/取消收藏、移到项目、移到回收站。
@MainActor
private struct NoteRowMenuItems: View {
    let page: NotePageSummary
    let kinds: [PageKind]
    let busy: Bool
    @Binding var dialog: NotesDialogState?
    /// 「更换图标」（锁定的页面没有）。
    var onChangeIcon: (() -> Void)? = nil
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let fav = page.favoritedAt != nil
        Menu {
            ForEach(kinds, id: \.self) { kind in
                Button {
                    router.createNote(parentId: page.id, kind: kind)
                } label: {
                    NFMenuLabel(title: L(kinds.count > 1 ? pageKindLabel(kind) : pageKindNewLabel(kind)), icon: pageKindIcon(kind))
                }
                .disabled(busy)
            }
            Divider()
            Button {
                router.openAiGenerate(AiGenerateTarget(parentId: page.id))
            } label: {
                NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
            }
            .disabled(busy)
            if kinds.contains(.slides) {
                Button {
                    router.openPptxImport(PptxImportTarget(parentId: page.id))
                } label: {
                    NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                }
                .disabled(busy)
            }
        } label: {
            NFMenuLabel(title: L("pg_add_page_inside"), icon: Lucide.plus)
        }
        Divider()
        if !page.locked {
            Button {
                dialog = .renamePage(page)
            } label: {
                NFMenuLabel(title: L("sb_rename"), icon: Lucide.pencil)
            }
            .disabled(busy)
        }
        if let onChangeIcon {
            Button(action: onChangeIcon) {
                NFMenuLabel(title: L("em_change_icon"), icon: Lucide.smile)
            }
            .disabled(busy)
        }
        Button {
            let notes = app.notes
            let id = page.id
            Task { @MainActor in _ = await notes.setFavorite(id, !fav) }
        } label: {
            NFMenuLabel(title: L(fav ? "pg_remove_from_favorites" : "pg_add_to_favorites"), icon: fav ? Lucide.starOff : Lucide.star)
        }
        .disabled(busy)
        Button {
            dialog = .move(pageId: page.id)
        } label: {
            NFMenuLabel(title: L("pg_move_to"), icon: Lucide.folderInput)
        }
        .disabled(busy)
        Divider()
        Button(role: .destructive) {
            dialog = .trashNote(page)
        } label: {
            NFMenuLabel(title: L("move_to_trash"), icon: Lucide.trash2)
        }
        .disabled(busy)
    }
}

/// 收藏行（高 44、圆角 10）：静谧单色图标 + 15pt 标题，无行尾常驻小图标，长按弹出原生菜单。
@MainActor
private struct NotesDrawerFavoriteRow: View {
    let page: NotePageSummary
    let busy: Bool
    @Binding var dialog: NotesDialogState?
    @State private var picking = false
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let notes = app.notes
        let active = notes.state.open?.id == page.id
        let pageId = page.id
        let iconTint = active ? Sm.ink : Sm.muted
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        // 点图标和点标题一样打开这一页（不误开表情选择器）；换图标在长按菜单和读屏的操作里。
        Button {
            router.openNote(pageId, title: page.title, icon: page.icon, kind: page.kind)
        } label: {
            HStack(spacing: 4) {
                NFIconTile(emoji: page.icon, fallback: pageKindIcon(page.kind), box: 26, glyph: 15, color: iconTint, strokeWidth: 1.8)
                    .accessibilityHidden(true)
                Text(displayPageTitle(page.title, kind: page.kind))
                    .font(.nf(15, weight: active ? 560 : 420))
                    .nfLineHeight(21, fontSize: 15)
                    .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : (active ? Sm.ink : Sm.text))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 0))
        .disabled(busy)
        .overlay(alignment: .leading) {
            Color.clear
                .frame(width: 26, height: 30)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .emojiPicker(
                    isPresented: $picking,
                    current: page.icon,
                    allowUpload: true,
                    onUploadImage: { bytes, fileName, mimeType in
                        try await notes.uploadNoteIcon(bytes: bytes, fileName: fileName, mimeType: mimeType)
                    },
                    onStorageLimit: { limit in
                        notes.showStorageLimit(limit)
                    }
                ) { icon in
                    Task { @MainActor in _ = await notes.changeIcon(pageId, icon) }
                }
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .clipShape(shape)
        .sidebarActiveRow(active: active, cornerRadius: 10)
        .contentShape(.contextMenuPreview, shape)
        .contextMenu {
            if !page.locked {
                Button {
                    dialog = .renamePage(page)
                } label: {
                    NFMenuLabel(title: L("sb_rename"), icon: Lucide.pencil)
                }
                .disabled(busy)
                Button {
                    // 等菜单收起后再打开选择器（菜单还在退场时弹不出来）。
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(350))
                        picking = true
                    }
                } label: {
                    NFMenuLabel(title: L("em_change_icon"), icon: Lucide.smile)
                }
                .disabled(busy)
            }
            Button {
                Task { @MainActor in _ = await notes.setFavorite(pageId, false) }
            } label: {
                NFMenuLabel(title: L("pg_remove_from_favorites"), icon: Lucide.starOff)
            }
            .disabled(busy)
        }
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityActions {
            if !busy {
                if !page.locked {
                    Button(L("sb_rename")) { dialog = .renamePage(page) }
                    Button(L("em_change_icon")) { picking = true }
                }
                Button(L("pg_remove_from_favorites")) {
                    Task { @MainActor in _ = await notes.setFavorite(pageId, false) }
                }
            }
        }
    }
}
