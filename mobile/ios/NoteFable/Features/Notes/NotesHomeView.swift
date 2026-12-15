import SwiftUI
import UIKit

// 工作区首页（网页 NotesHome；Android ui/NotesUi.kt 的 NotesHome）：内容优先 + Liquid Glass 悬浮顶栏
// （窄宽两行：☰ / + / … 与整宽类型筛选胶囊；宽窗放得下时合成一行）→ 紧凑“Workspace”标题（移出项目投放区）→
// 精简 AI 输入卡（非玻璃实体卡）→ 最近编辑 → 圆角卡片分组列表（带语义色图标块、Favorites 类型标签）。
// 笔记行长按后可以拖动排序；标题"Workspace"和分区小标题是"移出项目"的投放区，项目小标题是"移进项目"的。

@MainActor
struct NotesHomeView: View {
    @Binding private var dialog: NotesDialogState?
    /// 编辑页正盖在上面：横滑切页、分段胶囊的滑选这些 UIKit 手势都停掉（`allowsHitTesting` 挡不住它们）。
    private let covered: Bool
    @State private var importing = false
    @State private var kindFilter: PageKind?
    @State private var pagerPosition: CGFloat = 0
    @State private var isDraggingPager = false
    @State private var settlingFromIndex: Int? = nil
    @State private var settleToken = 0
    @State private var aiPrompt = ""
    @State private var aiRememberedKind: PageKind? = nil
    @State private var scrollMemory = WorkspaceScrollMemory()
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // 网页 .notes-home 的含边距宽度上限。
    fileprivate static let columnMaxWidth: CGFloat = 960

    init(dialog: Binding<NotesDialogState?>, covered: Bool = false) {
        self._dialog = dialog
        self.covered = covered
    }

    var body: some View {
        let state = app.notes.state
        let selection = kindFilter

        GeometryReader { geometry in
            home(
                state,
                selection: selection,
                pageWidth: max(1, geometry.size.width),
                gutter: geometry.size.width < 640 ? 20 : 48
            )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .noteMarkdownImporter(isPresented: $importing)
        .onChange(of: app.identityGeneration) { _, _ in
            settleToken &+= 1
            aiPrompt = ""
            aiRememberedKind = nil
            kindFilter = nil
            pagerPosition = 0
            isDraggingPager = false
            settlingFromIndex = nil
            scrollMemory.clear()
        }
    }

    private func home(_ state: NotesUiState, selection: PageKind?, pageWidth: CGFloat, gutter: CGFloat) -> some View {
        let notes = app.notes
        let side = app.sidebar.state
        let projects = side.projects
        let phase = state.workspaceLoadPhase(
            projects: projects,
            projectsLoaded: side.projectsLoaded,
            projectsFailed: side.projectsFailed
        )
        let busy = state.busy || state.loading || phase == .loading
        let showingList = phase == .ready
        let bannerError = state.error.map { notesErrorText($0, app.systemText) }
            ?? (side.projectsFailed ? L("sb_err_load_projects") : nil)
        let retryWorkspace = {
            notes.refresh()
            app.sidebar.refreshProjectsIfNeeded()
        }
        let kinds = state.kinds
        let filterKinds = showingList && kinds.count > 1 ? kinds : []
        let activeFilter = selection.flatMap { filterKinds.contains($0) ? $0 : nil }
        let pageOptions: [PageKind?] = filterKinds.isEmpty ? [nil] : ([nil] + filterKinds.map { Optional($0) })
        let activeIndex = pageOptions.firstIndex(of: activeFilter) ?? 0
        let renderedIndices = WorkspacePagerLogic.renderedIndices(
            currentIndex: activeIndex,
            position: Double(pagerPosition),
            settlingFromIndex: settlingFromIndex,
            pageCount: pageOptions.count
        )
        let renderedPages = renderedIndices.map { WorkspacePageSlot(index: $0, filter: pageOptions[$0]) }

        return Group {
            if filterKinds.isEmpty {
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 0) {
                        if let bannerError {
                            NotesErrorBar(bannerError, onRetry: retryWorkspace)
                                .padding(.top, 12)
                        }
                        switch phase {
                        case .loading:
                            Text(L("loading_notes"))
                                .font(.nf(14))
                                .foregroundStyle(Sm.muted)
                                .padding(.top, 96)
                                .padding(.bottom, 16)
                        case .error:
                            EmptyView()
                        case .empty:
                            if state.error == nil && !side.projectsFailed {
                                NotesEmptyView(
                                    kinds: kinds,
                                    busy: busy,
                                    aiPrompt: $aiPrompt,
                                    aiRememberedKind: $aiRememberedKind,
                                    onCreate: { notes.createNote(kind: $0) },
                                    onGenerate: { router.openAiGenerate($0) },
                                    onImport: { importing = true }
                                )
                            }
                        case .ready:
                            WorkspaceSingleKindContent(
                                busy: busy,
                                onGenerate: { router.openAiGenerate($0) },
                                aiPrompt: $aiPrompt,
                                aiRememberedKind: $aiRememberedKind,
                                dialog: $dialog
                            )
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, gutter)
                    .padding(.bottom, 96)
                    .frame(maxWidth: Self.columnMaxWidth)
                    .frame(maxWidth: .infinity)
                }
            } else {
                ZStack {
                    ForEach(renderedPages) { slot in
                        let isCurrent = slot.index == activeIndex
                        // SwiftUI 在 RTL 下自动镜像 offset(x:)，不要再乘方向系数。
                        let offsetX = (CGFloat(slot.index) - pagerPosition) * pageWidth
                        WorkspaceHomePage(
                            busy: busy,
                            gutter: gutter,
                            activeFilter: slot.filter,
                            isCurrentPage: isCurrent,
                            aiPrompt: $aiPrompt,
                            aiRememberedKind: $aiRememberedKind,
                            scrollMemory: scrollMemory,
                            dialog: $dialog
                        )
                        .frame(width: pageWidth)
                        .frame(maxHeight: .infinity)
                        .offset(x: offsetX)
                        .allowsHitTesting(isCurrent && !isDraggingPager)
                    }
                }
                .frame(width: pageWidth)
                .frame(maxHeight: .infinity)
                .mask {
                    // 上下外扩 200pt 保留顶部浮动栏（iOS 26 safeAreaBar 滚动边缘效果）与底栏，左右齐边裁切避免相邻页溢出常驻侧栏。
                    Rectangle()
                        .padding(EdgeInsets(top: -200, leading: 0, bottom: -200, trailing: 0))
                }
                .background {
                    WorkspacePagerGestureProbe(
                        isEnabled: router.selectedTab == .workspace && !covered && pageOptions.count > 1 && showingList,
                        currentIndex: activeIndex,
                        pageCount: pageOptions.count,
                        pageWidth: pageWidth,
                        rtl: layoutDirection == .rightToLeft,
                        handsOffLeadingToDrawer: !router.sidebarDocked,
                        onBegan: {
                            settleToken &+= 1
                            isDraggingPager = true
                            settlingFromIndex = nil
                            hideKeyboard()
                        },
                        onChanged: { position in
                            guard isDraggingPager else { return }
                            pagerPosition = position
                        },
                        onEnded: { targetIndex in
                            guard isDraggingPager else { return }
                            isDraggingPager = false
                            let clamped = max(0, min(pageOptions.count - 1, targetIndex))
                            let nextFilter = pageOptions[clamped]
                            let changed = clamped != activeIndex
                            if changed {
                                Haptics.selection()
                                kindFilter = nextFilter
                            }
                            withAnimation(NFMotion.unlessReduced(NFMotion.iosSpring, reduceMotion)) {
                                pagerPosition = CGFloat(clamped)
                            }
                        },
                        onCancelled: {
                            guard isDraggingPager else { return }
                            isDraggingPager = false
                            withAnimation(NFMotion.unlessReduced(NFMotion.iosSpring, reduceMotion)) {
                                pagerPosition = CGFloat(activeIndex)
                            }
                        }
                    )
                }
            }
        }
        .onChange(of: activeIndex) { _, nextIndex in
            if !isDraggingPager && settlingFromIndex == nil && abs(pagerPosition - CGFloat(nextIndex)) > 0.001 {
                pagerPosition = CGFloat(nextIndex)
            }
        }
        .nfReportsBottomChrome(.workspace)
        .nfFloatingHeader(edge: .top) {
            // 按钮行跟内容一样收窄，底条（降低透明度 / iOS 17–18）仍铺满窗口宽度。
            WorkspaceHomeBar(
                kinds: kinds,
                filterKinds: filterKinds,
                activeFilter: activeFilter,
                externalProgress: isDraggingPager ? pagerPosition : nil,
                covered: covered,
                showActions: showingList,
                busy: busy,
                quickCreateKind: state.quickCreateKind(for: activeFilter),
                showImportMarkdown: state.showsImportMarkdown(for: activeFilter),
                showImportPptx: state.showsImportPowerPoint(for: activeFilter),
                onSelect: { selectFilter($0, in: pageOptions, currentIndex: activeIndex) },
                onCreate: { notes.createNote(kind: $0) },
                onNewProject: { dialog = .createProject },
                onImport: { importing = true },
                onImportPptx: { router.openPptxImport() }
            )
            .frame(maxWidth: Self.columnMaxWidth)
            .frame(maxWidth: .infinity)
            // 浮动顶栏排在滚动区后面（safeAreaBar）：读屏仍先念菜单、操作和类型筛选，再进列表。
            .accessibilityElement(children: .contain)
            .accessibilitySortPriority(1)
        }
    }

    private func selectFilter(_ next: PageKind?, in options: [PageKind?], currentIndex: Int) {
        let targetIndex = options.firstIndex(of: next) ?? 0
        if targetIndex != currentIndex {
            hideKeyboard()
        }
        kindFilter = next
        if reduceMotion || targetIndex == currentIndex {
            settlingFromIndex = nil
            pagerPosition = CGFloat(targetIndex)
            return
        }
        settleToken &+= 1
        let token = settleToken
        settlingFromIndex = currentIndex
        let runSlide = {
            withAnimation(NFMotion.iosSpring) {
                pagerPosition = CGFloat(targetIndex)
            } completion: {
                if settleToken == token {
                    settlingFromIndex = nil
                }
            }
        }
        if abs(targetIndex - currentIndex) > 1 {
            // 跨多页跳转时先让目标页按当前 pagerPosition 挂载在屏幕外，下一帧再滑入，避免新页原地淡入。
            DispatchQueue.main.async {
                guard settleToken == token else { return }
                runSlide()
            }
        } else {
            runSlide()
        }
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

private struct WorkspacePageSlot: Identifiable {
    let index: Int
    let filter: PageKind?
    var id: PageKind? { filter }
}

/// 单个类型的垂直列表页：拥有独立的 `ReorderDragController` 和纵向滚动记忆，互不干扰。
@MainActor
private struct WorkspaceHomePage: View {
    let busy: Bool
    let gutter: CGFloat
    let activeFilter: PageKind?
    let isCurrentPage: Bool
    @Binding var aiPrompt: String
    @Binding var aiRememberedKind: PageKind?
    let scrollMemory: WorkspaceScrollMemory
    @Binding var dialog: NotesDialogState?

    @State private var reorder = ReorderDragController()
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let side = app.sidebar.state
        let bannerError = state.error.map { notesErrorText($0, app.systemText) }
            ?? (side.projectsFailed ? L("sb_err_load_projects") : nil)
        #if DEBUG
        let workspaceSelected = router.selectedTab == .workspace
        let sceneKey = "\(ScreenshotHooks.sceneTick)-\(state.pages.count)-\(workspaceSelected)-\(isCurrentPage)"
        #endif

        ScrollViewReader { scrollProxy in
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    if let bannerError {
                        NotesErrorBar(bannerError, onRetry: {
                            notes.refresh()
                            app.sidebar.refreshProjectsIfNeeded()
                        })
                            .padding(.top, 12)
                    }
                    NotesHomeList(
                        busy: busy,
                        reorder: reorder,
                        onGenerate: { router.openAiGenerate($0) },
                        activeFilter: activeFilter,
                        aiPrompt: $aiPrompt,
                        aiRememberedKind: $aiRememberedKind,
                        dialog: $dialog
                    )
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, gutter)
                .padding(.bottom, 96)
                .frame(maxWidth: NotesHomeView.columnMaxWidth)
                // 相邻页只为跟手翻页而挂载：对 VoiceOver 与 XCUITest 隐藏。必须加在 ScrollView 的内容上，
                // 加在 ScrollView 外层时 UIKit 滚动容器里的元素仍会暴露（同一标识符出现两次）。
                .accessibilityHidden(!isCurrentPage)
                .environment(\.workspacePageHiddenFromAccessibility, !isCurrentPage)
                .reorderContainer(reorder, onStart: { [reorder] _ in
                    NoteReorderOrigin.shared.surface = .home
                    reorder.rules = {
                        noteDropRules(
                            notes.state,
                            projects: app.sidebar.state.projects,
                            projectsLoaded: app.sidebar.state.projectsLoaded
                        )
                    }
                    notes.dismissReorderError()
                }) { id, target in
                    notes.drop(id, on: target)
                }
                .background {
                    WorkspaceVerticalScrollBridge(pageKey: activeFilter, memory: scrollMemory)
                }
                .frame(maxWidth: .infinity)
            }
            #if DEBUG
            .task(id: sceneKey) {
                guard isCurrentPage, ScreenshotHooks.isActive, ScreenshotHooks.scene == .workspaceScrolled,
                      workspaceSelected, !state.pages.isEmpty else { return }
                // 等列表排版后再滚动；FixtureLaunch 会等待画面稳定。
                try? await Task.sleep(for: .milliseconds(150))
                guard !Task.isCancelled, ScreenshotHooks.consume(.workspaceScrolled) else { return }
                scrollProxy.scrollTo(notesHomeFirstSectionID, anchor: .top)
                ScreenshotHooks.markReady(.workspaceScrolled)
            }
            #endif
        }
    }
}

private struct WorkspacePageHiddenFromAccessibilityKey: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    /// 分页器里不是当前页的工作区页面：页内嵌套的 ScrollView 要在自己的内容上再隐藏一次。
    var workspacePageHiddenFromAccessibility: Bool {
        get { self[WorkspacePageHiddenFromAccessibilityKey.self] }
        set { self[WorkspacePageHiddenFromAccessibilityKey.self] = newValue }
    }
}

/// 仅开放单一页面类型（无筛选胶囊与分页器）时的列表包装，保留独立的拖动排序控制器。
@MainActor
private struct WorkspaceSingleKindContent: View {
    let busy: Bool
    let onGenerate: (AiGenerateTarget) -> Void
    @Binding var aiPrompt: String
    @Binding var aiRememberedKind: PageKind?
    @Binding var dialog: NotesDialogState?

    @State private var reorder = ReorderDragController()
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let notes = app.notes
        VStack(alignment: .leading, spacing: 0) {
            NotesHomeList(
                busy: busy,
                reorder: reorder,
                onGenerate: onGenerate,
                activeFilter: nil,
                aiPrompt: $aiPrompt,
                aiRememberedKind: $aiRememberedKind,
                dialog: $dialog
            )
        }
        .reorderContainer(reorder, onStart: { [reorder] _ in
            NoteReorderOrigin.shared.surface = .home
            reorder.rules = {
                noteDropRules(
                    notes.state,
                    projects: app.sidebar.state.projects,
                    projectsLoaded: app.sidebar.state.projectsLoaded
                )
            }
            notes.dismissReorderError()
        }) { id, target in
            notes.drop(id, on: target)
        }
    }
}

@MainActor
private struct WorkspaceHomeBar: View {
    let kinds: [PageKind]
    let filterKinds: [PageKind]
    let activeFilter: PageKind?
    var externalProgress: CGFloat? = nil
    var covered: Bool = false
    let showActions: Bool
    let busy: Bool
    let quickCreateKind: PageKind
    let showImportMarkdown: Bool
    let showImportPptx: Bool
    let onSelect: (PageKind?) -> Void
    let onCreate: (PageKind) -> Void
    let onNewProject: () -> Void
    let onImport: () -> Void
    let onImportPptx: () -> Void

    @Environment(AppRouter.self) private var router
    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let showsSidebarToggle = !router.isSidebarDockedVisible
        Group {
            if filterKinds.isEmpty {
                if showsSidebarToggle || showActions {
                    HStack(spacing: NFChromeMetrics.gap) {
                        if showsSidebarToggle { leadingControl }
                        Spacer(minLength: 0)
                        if showActions { trailingControls }
                    }
                    .frame(height: NFChromeMetrics.barHeight)
                }
            } else {
                // 按详情栏可用宽度决定单行或两行：宽屏（iPad 等）整行放得下全部筛选胶囊时不折行，
                // 紧凑宽（iPhone、窄分屏、带常驻侧栏的展开态 iPhone Duo）走两行，筛选胶囊整宽展开。
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: NFChromeMetrics.gap) {
                        if showsSidebarToggle { leadingControl }
                        NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                            KindFilterInlineCapsule(kinds: filterKinds, active: activeFilter, externalProgress: externalProgress, slideEnabled: !covered, onSelect: onSelect)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                        Spacer(minLength: 0)
                        if showActions { trailingControls }
                    }
                    .frame(height: NFChromeMetrics.barHeight)

                    VStack(spacing: NFChromeMetrics.gap) {
                        HStack(spacing: NFChromeMetrics.gap) {
                            if showsSidebarToggle { leadingControl }
                            Spacer(minLength: 0)
                            if showActions { trailingControls }
                        }
                        .frame(height: NFChromeMetrics.control)
                        NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                            KindFilterBar(kinds: filterKinds, active: activeFilter, externalProgress: externalProgress, slideEnabled: !covered, onSelect: onSelect)
                        }
                    }
                    .padding(.top, 6)
                    .padding(.bottom, 6)
                }
            }
        }
        .padding(.horizontal, NFChromeMetrics.sideInset)
    }

    private var leadingControl: some View {
        NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
            NFGlassIconButton(Lucide.menu, label: L("open_menu"), size: NFChromeMetrics.control, iconSize: 20) {
                router.openSidebar()
            }
        }
    }

    /// 行尾「+」与「…」：原生系统 Menu 留在 NFGlassContainer 之外，避免 iOS 26 收起闪烁（FORUM 826863）。
    private var trailingControls: some View {
        HStack(spacing: NFChromeMetrics.gap) {
            plusControl
            moreControl
        }
    }

    @ViewBuilder
    private var plusControl: some View {
        let plusOpensMenu = activeFilter == nil && kinds.count > 1
        let label = plusOpensMenu ? L("ws_new_page") : L(pageKindNewLabel(quickCreateKind))
        if plusOpensMenu {
            NFMenu(label) {
                NFMenuSection {
                    for kind in kinds {
                        NFMenuItem(L(pageKindNewLabel(kind)), icon: pageKindIcon(kind)) {
                            onCreate(kind)
                        }
                    }
                }
            } label: {
                glassCircleMenuLabel(icon: Lucide.plus)
            }
            .disabled(busy)
        } else if kinds.count > 1 {
            Menu {
                ForEach(kinds, id: \.self) { kind in
                    Button {
                        onCreate(kind)
                    } label: {
                        NFMenuLabel(title: L(pageKindNewLabel(kind)), icon: pageKindIcon(kind))
                    }
                }
            } label: {
                glassCircleMenuLabel(icon: Lucide.plus)
            } primaryAction: {
                Haptics.light()
                onCreate(quickCreateKind)
            }
            .disabled(busy)
            .accessibilityLabel(label)
            .accessibilityActions {
                if !busy {
                    ForEach(kinds, id: \.self) { kind in
                        Button(L(pageKindNewLabel(kind))) {
                            onCreate(kind)
                        }
                    }
                }
            }
        } else {
            NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                NFGlassIconButton(Lucide.plus, label: label, size: NFChromeMetrics.control, iconSize: 20) {
                    Haptics.light()
                    onCreate(quickCreateKind)
                }
                .disabled(busy)
            }
        }
    }

    private var moreControl: some View {
        Menu {
            Section {
                Button(action: onNewProject) {
                    NFMenuLabel(title: L("new_project"), icon: Lucide.folderPlus)
                }
            }
            if showImportMarkdown || showImportPptx {
                Section {
                    if showImportMarkdown {
                        Button(action: onImport) {
                            NFMenuLabel(title: L("import_markdown"), icon: Lucide.upload)
                        }
                    }
                    if showImportPptx {
                        Button(action: onImportPptx) {
                            NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                        }
                    }
                }
            }
        } label: {
            glassCircleMenuLabel(icon: Lucide.moreHorizontal)
        }
        .disabled(busy)
        .accessibilityLabel(L("more_options"))
    }

    private func glassCircleMenuLabel(icon: [String]) -> some View {
        LucideIcon(icon, size: 20, strokeWidth: 2, color: busy ? Sm.faint : chromePath.primaryInk)
            .frame(width: NFChromeMetrics.control, height: NFChromeMetrics.control)
            .nfGlassBackground(.interactive, in: Circle(), solidFill: Sm.surface, stroke: Sm.borderStrong)
            .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
            .contentShape(Circle())
            .contentShape(.contextMenuPreview, Circle())
            .opacity(busy ? 0.6 : 1)
    }
}

// MARK: - 列表

private struct HomeGroupEntry: Identifiable {
    let project: ChatProjectSummary
    let members: [NotePageSummary]
    let total: Int
    var id: String { project.id }
}

private struct HomeSectionEntry: Identifiable {
    let kind: PageKind
    let roots: [NotePageSummary]
    let count: Int
    var id: PageKind { kind }
}

@MainActor
private struct NotesHomeList: View {
    let busy: Bool
    let reorder: ReorderDragController
    let onGenerate: (AiGenerateTarget) -> Void
    let activeFilter: PageKind?
    @Binding var aiPrompt: String
    @Binding var aiRememberedKind: PageKind?
    @Binding var dialog: NotesDialogState?
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let side = app.sidebar.state
        let projects = side.projects
        let kinds = state.kinds
        let multiKind = kinds.count > 1
        let knownProjectIds: Set<String>? = side.projectsLoaded ? Set(projects.map(\.id)) : nil
        let matches: (NotePageSummary) -> Bool = { page in
            activeFilter == nil || state.sectionKind(of: page) == activeFilter
        }
        let visibleFavorites = state.favorites.filter(matches)
        let visibleGroups: [HomeGroupEntry] = {
            if activeFilter != nil {
                return projects.compactMap { project in
                    let members = state.pages.filter { $0.resolvedProjectId == project.id && matches($0) }
                    return members.isEmpty ? nil : HomeGroupEntry(project: project, members: members, total: members.count)
                }
            }
            return projects.map { project in
                HomeGroupEntry(project: project, members: state.members(project.id), total: state.memberCount(project.id))
            }
        }()
        let visibleSections: [HomeSectionEntry] = {
            if let filter = activeFilter {
                let items = state.pages.filter { page in
                    let loose: Bool
                    if let pid = page.resolvedProjectId {
                        loose = knownProjectIds.map { !$0.contains(pid) } ?? false
                    } else {
                        loose = true
                    }
                    return loose && matches(page)
                }
                return items.isEmpty ? [] : [HomeSectionEntry(kind: filter, roots: items, count: items.count)]
            }
            return state.sections(knownProjectIds: knownProjectIds).filter { !$0.roots.isEmpty }.map {
                HomeSectionEntry(kind: $0.kind, roots: $0.roots, count: $0.count)
            }
        }()
        let filterEmpty = activeFilter != nil && visibleFavorites.isEmpty && visibleGroups.isEmpty && visibleSections.isEmpty

        // 紧凑标题（保留拖出项目的投放区）；工具按钮收进顶栏「+」/「…」，移除重复新建卡片让内容进首屏。
        Text(L("workspace"))
            .font(.nf(30, weight: 750))
            .tracking(layoutDirection == .rightToLeft ? 0 : -1.2)
            .nfLineHeight(36, fontSize: 30)
            .foregroundStyle(Sm.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .reorderDropZone("", in: reorder)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("workspace.title")
            .padding(.top, 8)
            .padding(.bottom, 12)

        // 精简 AI 输入卡（网页 WorkspaceAiEntry）：实体卡片（非玻璃），无渐变无分隔线无外发光。
        WorkspaceAiEntryView(
            kinds: kinds,
            activeFilter: activeFilter,
            busy: busy,
            prompt: $aiPrompt,
            rememberedKind: $aiRememberedKind,
            onOpen: onGenerate
        )
        .padding(.bottom, 18)

        // 最近编辑（网页 notes-recent-list）：仅显示当前筛选类型的页面，没有则隐藏。
        let recent = state.recentPages(for: activeFilter)
        if !recent.isEmpty {
            RecentNotesCarousel(recent: recent, busy: busy, multiKind: multiKind) { notes.openNote($0) }
                .padding(.bottom, 18)
        }

        // Favorites（圆角卡片 + 类型胶囊标签）
        if !visibleFavorites.isEmpty {
            let firstFavId = visibleFavorites.first?.id
            NotesHomeHeading(name: L("pg_favorites"), count: visibleFavorites.count, icon: Lucide.star, iconColor: Sm.kindFav)
                .notesHomeHeadingMargins()
                .notesHomeFirstSection(true)
            NotesHomeCard {
                ForEach(visibleFavorites) { page in
                    NotesHomeFavoriteItem(page: page, busy: busy, multiKind: multiKind, showTopDivider: page.id != firstFavId)
                }
            }
        }

        // Projects
        ForEach(visibleGroups) { entry in
            NotesHomeProjectHeading(project: entry.project, count: entry.total) {
                router.openProjectHub(entry.project.id)
            }
            .reorderDropZone(entry.project.id, in: reorder)
            .notesHomeHeadingMargins()
            .notesHomeFirstSection(visibleFavorites.isEmpty && entry.id == visibleGroups.first?.id)
            if entry.members.isEmpty {
                NotesHomeEmptyCard(L("no_notes_in_project"))
            } else {
                let firstMemberId = entry.members.first?.id
                NotesHomeCard {
                    ForEach(entry.members) { page in
                        NotesHomeTree(page: page, busy: busy, flat: activeFilter != nil, showTopDivider: page.id != firstMemberId, reorder: reorder, dialog: $dialog)
                    }
                }
            }
        }

        // 不在项目里的页面分区（Notes / Whiteboards / Slides）
        ForEach(visibleSections) { section in
            let hasHeading = multiKind || !projects.isEmpty
            let firstSection = visibleFavorites.isEmpty && visibleGroups.isEmpty && section.id == visibleSections.first?.id
            if hasHeading {
                NotesHomeHeading(
                    name: multiKind ? L(pageKindSectionLabel(section.kind)) : L("no_project"),
                    count: section.count,
                    icon: multiKind ? pageKindIcon(section.kind) : nil,
                    iconColor: multiKind ? pageKindColor(section.kind) : Sm.muted
                )
                .reorderDropZone(noteSectionZone(section.kind), in: reorder)
                .notesHomeHeadingMargins()
                .notesHomeFirstSection(firstSection)
            }
            let firstRootId = section.roots.first?.id
            NotesHomeCard {
                ForEach(section.roots) { page in
                    NotesHomeTree(page: page, busy: busy, flat: activeFilter != nil, showTopDivider: page.id != firstRootId, reorder: reorder, dialog: $dialog)
                }
            }
            .notesHomeFirstSection(firstSection && !hasHeading)
        }

        if filterEmpty {
            NotesHomeEmptyCard(L("sb_no_notes_match"))
                .notesHomeFirstSection(true)
        }
    }
}

// MARK: - Studio 组件（工具胶囊、快速创建卡、筛选栏、卡片容器）

struct NoteCoverBanner: View {
    let cover: String?
    let coverPosition: Int?
    let kind: PageKind
    @Environment(AppEnvironment.self) private var app
    @State private var loaded: LoadedImage? = nil

    var body: some View {
        let preset = NoteCovers.preset(cover)
        let imagePath = NoteCovers.imagePath(cover)
        ZStack {
            if let preset {
                if preset.startArgb == preset.endArgb {
                    Color(argb: preset.startArgb)
                } else {
                    LinearGradient(
                        colors: [Color(argb: preset.startArgb), Color(argb: preset.endArgb)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                }
            } else {
                LinearGradient(
                    colors: [pageKindSoft(kind), Sm.sidebar],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
            }
            if let imagePath, let image = currentImage(imagePath) {
                GeometryReader { proxy in
                    let pos = Double(min(100, max(0, coverPosition ?? 50))) / 100.0
                    let targetW = proxy.size.width
                    let targetH = proxy.size.height
                    let imgAspect = image.size.height > 0 ? image.size.width / image.size.height : 1
                    let boxAspect = targetH > 0 ? targetW / targetH : 1
                    let renderedH = imgAspect > boxAspect ? targetH : targetW / max(imgAspect, 0.01)
                    let overflowY = max(0, renderedH - targetH)
                    Image(uiImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: targetW, height: renderedH)
                        .offset(y: -(overflowY * pos))
                        .frame(width: targetW, height: targetH, alignment: .top)
                        .clipped()
                }
            }
        }
        .clipped()
        .accessibilityHidden(true)
        .task(id: RemoteImageRequest(path: imagePath ?? "", generation: app.identityGeneration)) {
            guard let imagePath else { loaded = nil; return }
            let image = await RemoteImageLoader.image(imagePath, app: app)
            if Task.isCancelled { return }
            loaded = image.map { LoadedImage(path: imagePath, generation: app.identityGeneration, image: $0) }
        }
    }

    private func currentImage(_ path: String) -> UIImage? {
        if let image = loaded?.current(path, app: app) { return image }
        return RemoteImageLoader.cachedImage(path, app: app)
    }
}

@MainActor
private struct RecentNotesCarousel: View {
    let recent: [NotePageSummary]
    let busy: Bool
    let multiKind: Bool
    let onOpen: (String) -> Void
    @Environment(\.nfChromePath) private var chromePath
    @Environment(\.workspacePageHiddenFromAccessibility) private var pageHiddenFromAccessibility

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                LucideIcon(Lucide.clock3, size: 14, color: Sm.muted)
                Text(L("recently_edited"))
                    .font(.nf(13, weight: 600))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 4)

            ScrollView(.horizontal) {
                HStack(spacing: 10) {
                    ForEach(recent) { page in
                        let shape = RoundedRectangle(cornerRadius: 14)
                        let iconShape = RoundedRectangle(cornerRadius: 9)
                        let title = displayPageTitle(page.title, kind: page.kind)
                        Button {
                            onOpen(page.id)
                        } label: {
                            VStack(alignment: .leading, spacing: 0) {
                                ZStack(alignment: .topTrailing) {
                                    NoteCoverBanner(cover: page.cover, coverPosition: page.coverPosition, kind: page.kind)
                                        .frame(height: 44)
                                        .overlay(alignment: .bottom) { NFDivider() }
                                    if multiKind {
                                        Text(L(pageKindLabel(page.kind)))
                                            .font(.nf(10.5, weight: 600))
                                            .foregroundStyle(pageKindTextColor(page.kind))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1.5)
                                            .background(chromePath == .solid ? AnyShapeStyle(Sm.surface.opacity(0.88)) : AnyShapeStyle(.ultraThinMaterial), in: Capsule())
                                            .overlay { Capsule().strokeBorder(Sm.border, lineWidth: 1) }
                                            .padding(6)
                                    }
                                }
                                VStack(alignment: .leading, spacing: 0) {
                                    NFIconTile(emoji: page.icon, fallback: pageKindIcon(page.kind), box: 30, glyph: 15, color: pageKindColor(page.kind))
                                        .background(Sm.surface, in: iconShape)
                                        .overlay { iconShape.strokeBorder(Sm.border, lineWidth: 1) }
                                        .shadow(color: Color(argb: 0x120F172A), radius: 2, x: 0, y: 1)
                                        .offset(y: -14)
                                    Text(title)
                                        .font(.nf(13.5, weight: 600))
                                        .nfLineHeight(18, fontSize: 13.5)
                                        .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : Sm.ink)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                        .offset(y: -8)
                                    Spacer(minLength: 0)
                                    Text(noteShortDate(page.updatedAt))
                                        .font(.nf(11.5))
                                        .foregroundStyle(Sm.faint)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 12)
                                .padding(.bottom, 10)
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                            }
                            .frame(width: 168, height: 132, alignment: .topLeading)
                        }
                        .buttonStyle(.pressable(background: Sm.surface, cornerRadius: 14, scale: 0.99, disabledOpacity: 0.55))
                        .overlay { shape.strokeBorder(Sm.border, lineWidth: 1).allowsHitTesting(false) }
                        .clipShape(shape)
                        .shadow(color: Color(argb: 0x0A0F172A), radius: 1, x: 0, y: 1)
                        .disabled(busy)
                        .accessibilityIdentifier("workspace.recentCard.\(page.id)")
                    }
                }
                .padding(.vertical, 2)
                .accessibilityHidden(pageHiddenFromAccessibility)
            }
            .scrollIndicators(.hidden)
            .accessibilityIdentifier("workspace.recentCarousel")
        }
    }
}

/// 头部的胶囊按钮（New project / Import Markdown）：它们是随列表滚动的内容，不是浮动外壳，所以保持网页的白底细线样式，
/// 不用玻璃（滚到玻璃顶栏下面时不会出现玻璃叠玻璃）。
private struct NotesHomeUtilPill<Leading: View>: View {
    let title: String
    let busy: Bool
    let leading: Leading
    let action: () -> Void

    init(title: String, busy: Bool, action: @escaping () -> Void, @ViewBuilder leading: () -> Leading) {
        self.title = title
        self.busy = busy
        self.leading = leading()
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                leading
                Text(title)
                    .font(.nf(13, weight: 520))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(1)
            }
            .padding(.horizontal, 11.2)
            .frame(height: 34.4)
        }
        .buttonStyle(.pressable(background: Sm.surface, cornerRadius: 17.2, scale: 0.98, disabledOpacity: 0.5))
        .overlay { Capsule().strokeBorder(Sm.border, lineWidth: 1).allowsHitTesting(false) }
        .disabled(busy)
    }
}

extension NotesHomeUtilPill where Leading == LucideIcon {
    init(icon: [String], title: String, busy: Bool, action: @escaping () -> Void) {
        self.init(title: title, busy: busy, action: action) {
            LucideIcon(icon, size: 14, color: Sm.faint)
        }
    }
}

private let aiEntryKindOrder: [PageKind] = [.note, .whiteboard, .slides]

/// 工作区统一「用 AI 生成」输入卡（网页 .ws-ai-studio，#263，内容层实体卡非玻璃，适配 iPhone / iPad / iPhone Duo、深色与 RTL）：
/// 行 1：24pt 无框吉祥物 + 16pt 1–4 行输入（按类型切换单行占位符）；
/// 行 2（无分隔线）：All 下中性胶囊类型选择菜单（记上次选择）/ 单类型下纯说明 + 弱强调选项键（窄时退图标）+ 40pt 圆形发送键（空时禁用）。
@MainActor
private struct WorkspaceAiEntryView: View {
    let kinds: [PageKind]
    let activeFilter: PageKind?
    let busy: Bool
    @Binding var prompt: String
    @Binding var rememberedKind: PageKind?
    let onOpen: (AiGenerateTarget) -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var promptFocused: Bool
    @State private var openingText: String?

    private var available: [PageKind] {
        let filtered = aiEntryKindOrder.filter { kinds.contains($0) }
        return filtered.isEmpty ? [.note] : filtered
    }

    private var effectiveKind: PageKind {
        resolveAiEntryKind(available: available, activeFilter: activeFilter, remembered: rememberedKind)
    }

    private var kindLocked: Bool {
        aiEntryKindLocked(available: available, activeFilter: activeFilter)
    }

    private var hasPrompt: Bool {
        !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var canSend: Bool {
        hasPrompt && !busy
    }

    private func launch(autoStart: Bool) {
        guard !busy else { return }
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if autoStart && trimmed.isEmpty { return }
        let target = autoStart
            ? AiGenerateTarget(kind: effectiveKind, prompt: trimmed, autoStart: true)
            : AiGenerateTarget(kind: effectiveKind, prompt: trimmed.isEmpty ? nil : trimmed, autoStart: false)
        // The router captures the current owner, page and cache token before
        // presenting consent. Do not put a second consent gate in front of it.
        guard app.notes.state.visibleEditor == nil else { return }
        openingText = trimmed.isEmpty ? nil : prompt
        onOpen(target)
    }

    var body: some View {
        let cardShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        let currentKind = effectiveKind
        let locked = kindLocked
        let placeholder = L(pageKindAiPlaceholder(currentKind))
        let borderColor = promptFocused ? Sm.borderStrong : Sm.border
        let focusAnimation = NFMotion.unlessReduced(NFMotion.cssEase(0.12), reduceMotion)

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                AppIconView(icon: app.appIcon.icon, state: hasPrompt ? .typing : .idle, size: 24, animated: true)
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)

                ZStack(alignment: .topLeading) {
                    if prompt.isEmpty {
                        Text(placeholder)
                            .font(.nf(16))
                            .foregroundStyle(Sm.faint)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .padding(.top, 2)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                    TextField("", text: $prompt, axis: .vertical)
                        .font(.nf(16))
                        .foregroundStyle(Sm.text)
                        .tint(Sm.ink)
                        .lineLimit(1...4)
                        .focused($promptFocused)
                        .disabled(busy)
                        .onChange(of: prompt) { _, value in
                            if value.count > 2000 { prompt = String(value.prefix(2000)) }
                        }
                        .padding(.top, 2)
                        .frame(maxWidth: .infinity, minHeight: 26, alignment: .topLeading)
                        .accessibilityLabel(L("slides_generate_with_ai"))
                        .accessibilityHint(placeholder)
                        .accessibilityIdentifier("workspace.aiPrompt")
                }
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .padding(.horizontal, 2)

            ViewThatFits(in: .horizontal) {
                composerFooter(currentKind: currentKind, locked: locked, compactOptions: false, allowKindShrink: false)
                composerFooter(currentKind: currentKind, locked: locked, compactOptions: true, allowKindShrink: true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Sm.surface, in: cardShape)
        .overlay {
            cardShape
                .strokeBorder(borderColor, lineWidth: 1)
                .animation(focusAnimation, value: promptFocused)
                .allowsHitTesting(false)
        }
        .shadow(color: Color(light: 0x0F0F172A, dark: 0x3D000000), radius: 5, x: 0, y: 2)
        .onChange(of: app.notes.state.aiGenerate) { _, panel in
            // A timeout before the web panel appears must leave the input here.
            guard let original = openingText else { return }
            if let panel {
                guard panel.openId != nil else { openingText = nil; return }
                if let initial = panel.target.prompt ?? panel.fallback?.prompt {
                    if initial != original.trimmingCharacters(in: .whitespacesAndNewlines) { openingText = nil }
                    return
                }
                if panel.fallback != nil || panel.target.prefill != nil { return }
                if prompt == original { prompt = "" }
            }
            openingText = nil
        }
    }

    private func composerFooter(
        currentKind: PageKind,
        locked: Bool,
        compactOptions: Bool,
        allowKindShrink: Bool
    ) -> some View {
        HStack(spacing: 6) {
            if allowKindShrink {
                kindControl(currentKind: currentKind, locked: locked, fixedText: false)
            } else {
                kindControl(currentKind: currentKind, locked: locked, fixedText: true)
                    .fixedSize(horizontal: true, vertical: false)
            }
            optionsButton(compact: compactOptions)
                .fixedSize(horizontal: true, vertical: false)
            Spacer(minLength: 4)
            sendButton
        }
    }

    @ViewBuilder
    private func kindControl(currentKind: PageKind, locked: Bool, fixedText: Bool) -> some View {
        if locked {
            HStack(spacing: 5.5) {
                LucideIcon(pageKindIcon(currentKind), size: 14, color: pageKindColor(currentKind))
                Text(L(pageKindLabel(currentKind)))
                    .font(.nf(13.5, weight: 520))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: fixedText, vertical: false)
            }
            .padding(.horizontal, 4)
            .frame(height: 36)
            .accessibilityElement(children: .combine)
        } else {
            let selection = Binding<PageKind>(
                get: { currentKind },
                set: { next in
                    Haptics.selection()
                    rememberedKind = next
                }
            )
            Menu {
                Picker(L("ws_page_type"), selection: selection) {
                    ForEach(available, id: \.self) { kind in
                        NFMenuLabel(title: L(pageKindLabel(kind)), icon: pageKindIcon(kind))
                            .tag(kind)
                    }
                }
                .pickerStyle(.inline)
            } label: {
                HStack(spacing: 5) {
                    LucideIcon(pageKindIcon(currentKind), size: 14, color: pageKindColor(currentKind))
                    Text(L(pageKindLabel(currentKind)))
                        .font(.nf(13.5, weight: 550))
                        .foregroundStyle(Sm.text)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .fixedSize(horizontal: fixedText, vertical: false)
                    LucideIcon(Lucide.chevronDown, size: 13, color: Sm.muted)
                }
                .padding(.horizontal, 11)
                .frame(height: 36)
                .background(Sm.hover, in: Capsule())
                .contentShape(Capsule())
            }
            .disabled(busy)
            .opacity(busy ? 0.5 : 1)
            .accessibilityLabel(L("ws_page_type"))
            .accessibilityValue(L(pageKindLabel(currentKind)))
        }
    }

    private func optionsButton(compact: Bool) -> some View {
        Button {
            launch(autoStart: false)
        } label: {
            HStack(spacing: 5) {
                LucideIcon(Lucide.slidersHorizontal, size: 14, color: Sm.muted)
                if !compact {
                    Text(L("ai_gen_options"))
                        .font(.nf(13.5, weight: 520))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, compact ? 0 : 9)
            .frame(width: compact ? 36 : nil, height: 36)
        }
        .buttonStyle(.pressable(background: Color.clear, pressedBackground: Sm.hover, cornerRadius: 18, scale: 0.97, disabledOpacity: 0.5))
        .disabled(busy)
        .accessibilityLabel(L("ai_gen_options"))
    }

    private var sendButton: some View {
        Button {
            guard canSend else { return }
            Haptics.light()
            launch(autoStart: true)
        } label: {
            LucideIcon(Lucide.arrowUp, size: 22, strokeWidth: 2.1, color: canSend ? Sm.onInk : Sm.faint)
                .frame(width: 40, height: 40)
        }
        .buttonStyle(.pressable(
            background: canSend ? Sm.ink : Sm.hover,
            pressedBackground: Sm.inkHover,
            cornerRadius: 20,
            scale: 0.97
        ))
        .disabled(!canSend)
        .accessibilityLabel(L("slides_generate_with_ai"))
    }
}

private struct CreateDeckCards: View {
    let kinds: [PageKind]
    let busy: Bool
    let onCreate: (PageKind) -> Void

    var body: some View {
        VStack(spacing: 8) {
            ForEach(kinds, id: \.self) { kind in
                let cardShape = RoundedRectangle(cornerRadius: 14)
                let iconShape = RoundedRectangle(cornerRadius: 9)
                Button {
                    onCreate(kind)
                } label: {
                    HStack(spacing: 10) {
                        LucideIcon(pageKindIcon(kind), size: 17, color: pageKindColor(kind))
                            .frame(width: 32, height: 32)
                            .background(pageKindSoft(kind), in: iconShape)
                            .overlay { iconShape.strokeBorder(pageKindBorder(kind), lineWidth: 1) }
                        Text(L(pageKindNewLabel(kind)))
                            .font(.nf(14, weight: 580))
                            .nfLineHeight(19, fontSize: 14)
                            .foregroundStyle(Sm.ink)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        LucideIcon(Lucide.plus, size: 14, color: Sm.muted)
                            .frame(width: 26, height: 26)
                            .background(Sm.hover, in: Circle())
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                }
                .buttonStyle(.pressable(background: Sm.surface, cornerRadius: 14, scale: 0.99, disabledOpacity: 0.55))
                .overlay { cardShape.strokeBorder(Sm.border, lineWidth: 1).allowsHitTesting(false) }
                .shadow(color: Color(argb: 0x0A0F172A), radius: 1, x: 0, y: 1)
                .disabled(busy)
            }
        }
    }
}

/// 宽屏单行顶栏里的自然宽筛选胶囊（只在整行放得下不滚动时由 ViewThatFits 选用）。
private struct KindFilterInlineCapsule: View {
    let kinds: [PageKind]
    let active: PageKind?
    var externalProgress: CGFloat? = nil
    var slideEnabled: Bool = true
    let onSelect: (PageKind?) -> Void

    var body: some View {
        KindFilterSegments(kinds: kinds, active: active, extraHorizontalPadding: 0, externalProgress: externalProgress, slideEnabled: slideEnabled, onSelect: onSelect)
            .frame(height: NFChromeMetrics.control)
            .clipShape(Capsule())
            .nfGlassCapsule(solidFill: Sm.hover, stroke: Sm.border)
            .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L("ws_page_type"))
    }
}

private struct KindFilterNaturalWidthKey: PreferenceKey {
    static var defaultValue: CGFloat { 0 }
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        let next = nextValue()
        if next > 0 { value = next }
    }
}

private struct KindFilterContainerWidthKey: PreferenceKey {
    static var defaultValue: CGFloat { 0 }
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        let next = nextValue()
        if next > 0 { value = next }
    }
}

/// 紧凑宽度第二行的整宽筛选胶囊：放得下时把富余宽度均分给每一项左右内边距并铺满胶囊（393pt iPhone 下日语四项全部完整显示，
/// 全胶囊可按住滑选，且不把多余空间全堆给第一项）；更长语种溢出时退回横向滚动并在行尾加渐隐遮罩提示可滚。
private struct KindFilterBar: View {
    let kinds: [PageKind]
    let active: PageKind?
    var externalProgress: CGFloat? = nil
    var slideEnabled: Bool = true
    let onSelect: (PageKind?) -> Void

    @State private var dragging = false
    @State private var containerWidth: CGFloat = 0
    @State private var naturalWidth: CGFloat = 0

    private var options: [PageKind?] {
        [nil] + kinds.map { Optional($0) }
    }

    private var extraHorizontalPadding: CGFloat {
        guard containerWidth > 0, naturalWidth > 0, naturalWidth <= containerWidth else { return 0 }
        let count = CGFloat(options.count)
        guard count > 0 else { return 0 }
        let slack = max(0, containerWidth - naturalWidth - 1)
        return floor((slack / count / 2) * 4) / 4
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            KindFilterSegments(
                kinds: kinds,
                active: active,
                extraHorizontalPadding: extraHorizontalPadding,
                externalProgress: externalProgress,
                slideEnabled: slideEnabled,
                onSelect: onSelect
            )
            .frame(maxWidth: .infinity)
            ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    KindFilterSegments(
                        kinds: kinds,
                        active: active,
                        extraHorizontalPadding: 0,
                        externalProgress: externalProgress,
                        slideEnabled: slideEnabled,
                        onDragStateChange: { dragging = $0 },
                        onSelect: onSelect
                    )
                    .padding(.trailing, 12)
                }
                .scrollIndicators(.hidden)
                .mask {
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0),
                            .init(color: .black, location: 0.91),
                            .init(color: .clear, location: 1),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                }
                .onChange(of: active, initial: true) { _, selected in
                    // 拖动滑选期间由 NFSegmentedControl 边缘自动滚动控制，避免 ScrollViewReader 跳动打断跟手。
                    if !dragging { proxy.scrollTo(selected) }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: NFChromeMetrics.control)
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: KindFilterContainerWidthKey.self, value: proxy.size.width)
            }
        }
        .background {
            // 仅测 4 项加粗态的自然总宽（不挂 NFSegmentedControl，避免重复注册抽屉排斥区），切换标签时宽度恒定不抖动。
            HStack(spacing: 2) {
                ForEach(Array(options.enumerated()), id: \.offset) { _, kind in
                    FilterPillLabel(
                        title: kind.map { L(pageKindSectionLabel($0)) } ?? L("search_tab_all"),
                        kind: kind,
                        selected: true,
                        extraHorizontalPadding: 0
                    )
                }
            }
            .padding(4)
            .fixedSize(horizontal: true, vertical: false)
            .background {
                GeometryReader { proxy in
                    Color.clear.preference(key: KindFilterNaturalWidthKey.self, value: proxy.size.width)
                }
            }
            .hidden()
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .onPreferenceChange(KindFilterContainerWidthKey.self) { width in
            if abs(containerWidth - width) > 0.5 { containerWidth = width }
        }
        .onPreferenceChange(KindFilterNaturalWidthKey.self) { width in
            if abs(naturalWidth - width) > 0.5 { naturalWidth = width }
        }
        .clipShape(Capsule())
        .nfGlassCapsule(solidFill: Sm.hover, stroke: Sm.border)
        .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("ws_page_type"))
    }
}

private struct KindFilterSegments: View {
    let kinds: [PageKind]
    let active: PageKind?
    var extraHorizontalPadding: CGFloat = 0
    var externalProgress: CGFloat? = nil
    var slideEnabled: Bool = true
    var onDragStateChange: ((Bool) -> Void)? = nil
    let onSelect: (PageKind?) -> Void

    @Environment(\.nfChromePath) private var chromePath
    @Environment(AppEnvironment.self) private var app

    private var options: [PageKind?] {
        [nil] + kinds.map { Optional($0) }
    }

    private static func segmentIdentifier(_ kind: PageKind?) -> String {
        switch kind {
        case nil: return "workspace.filter.all"
        case .note: return "workspace.filter.note"
        case .whiteboard: return "workspace.filter.whiteboard"
        case .slides: return "workspace.filter.slides"
        }
    }

    var body: some View {
        let shape = Capsule()
        let nativeThumb = Color(light: 0x1A0F172A, dark: 0x29FFFFFF)
        NFSegmentedControl(
            items: options,
            selection: active,
            spacing: 2,
            padding: 4,
            thumbShape: shape,
            pressCornerRadius: 18,
            pressScale: 0.98,
            externalProgress: externalProgress,
            slideEnabled: slideEnabled,
            itemIdentifier: Self.segmentIdentifier,
            onDragStateChange: onDragStateChange,
            onSelect: onSelect
        ) { _, _ in
            if chromePath == .native {
                shape.fill(nativeThumb)
            } else {
                shape.fill(Sm.surface)
                    .overlay { shape.strokeBorder(Sm.border, lineWidth: 1).allowsHitTesting(false) }
            }
        } label: { kind, selected in
            FilterPillLabel(
                title: kind.map { L(pageKindSectionLabel($0)) } ?? L("search_tab_all"),
                kind: kind,
                selected: selected,
                extraHorizontalPadding: extraHorizontalPadding
            )
        }
        // 编辑页盖在上面时不接滑选（它的 UIKit 手势不看 `allowsHitTesting`）。
        .disabled(app.notes.state.open != nil)
    }
}

private struct FilterPillLabel: View {
    let title: String
    let kind: PageKind?
    let selected: Bool
    var extraHorizontalPadding: CGFloat = 0
    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        HStack(spacing: 3.5) {
            if let kind {
                LucideIcon(pageKindIcon(kind), size: 12.5, color: pageKindColor(kind))
            }
            Text(title)
                .font(.nf(12.5, weight: selected ? 600 : 520))
                .foregroundStyle(selected ? (chromePath == .native ? chromePath.primaryInk : Sm.ink) : chromePath.secondaryInk)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
        }
        .padding(.horizontal, 8 + extraHorizontalPadding)
        .frame(height: 36)
        .contentShape(Capsule())
    }
}

private struct NotesHomeCard<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14)
        VStack(alignment: .leading, spacing: 0) {
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Sm.surface, in: shape)
        .overlay { shape.strokeBorder(Sm.border, lineWidth: 1).allowsHitTesting(false) }
        .clipShape(shape)
        .shadow(color: Color(argb: 0x0A0F172A), radius: 1, x: 0, y: 1)
        .padding(.bottom, 18)
    }
}

private struct NotesHomeEmptyCard: View {
    private let text: String

    init(_ text: String) {
        self.text = text
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14)
        Text(text)
            .font(.nf(13.5))
            .foregroundStyle(Sm.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .background(Sm.sidebar.opacity(0.55), in: shape)
            .overlay { shape.strokeBorder(Sm.borderStrong, lineWidth: 1) }
            .padding(.bottom, 18)
    }
}

private struct NotesHomeKindBadge: View {
    let kind: PageKind

    var body: some View {
        Text(L(pageKindLabel(kind)))
            .font(.nf(11, weight: 550))
            .nfLineHeight(14, fontSize: 11)
            .foregroundStyle(pageKindTextColor(kind))
            .lineLimit(1)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(pageKindSoft(kind), in: Capsule())
            .layoutPriority(1)
    }
}

private struct NotesHomeIconTile: View {
    let icon: String?
    let kind: PageKind

    var body: some View {
        let bg = (icon != nil && !(icon?.isEmpty ?? true)) ? Sm.hover : pageKindSoft(kind)
        NFIconTile(emoji: icon, fallback: pageKindIcon(kind), box: 30, glyph: 16, color: pageKindColor(kind))
            .background(bg, in: RoundedRectangle(cornerRadius: 8))
    }
}

/// 工作区首页的项目分区标题：项目图标徽章 + 名称 13.5 / 620 + 置顶标记 + 数量胶囊；轻点进入项目主页。
private struct NotesHomeProjectHeading: View {
    let project: ChatProjectSummary
    let count: Int
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 7) {
                ProjectBadge(icon: project.icon, color: project.color, size: .xs)
                Text(project.name)
                    .font(.nf(13.5, weight: 620))
                    .nfLineHeight(19, fontSize: 13.5)
                    .foregroundStyle(Sm.ink)
                    .lineLimit(1)
                if project.pinned {
                    LucideIcon(Lucide.pin, size: 11.5, color: Sm.faint)
                }
                NotesCountPill(count: count)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// 分组小标题：图标 + 名称 13 / 600 灰 + 数量胶囊。只有文字那么宽（拖到上面时高亮框只包住这一行）。
private struct NotesHomeHeading: View {
    let name: String
    let count: Int
    var icon: [String]? = nil
    var iconColor: Color = Sm.muted

    var body: some View {
        HStack(spacing: 6) {
            if let icon {
                LucideIcon(icon, size: 13.5, color: iconColor)
            }
            Text(name)
                .font(.nf(13, weight: 600))
                .nfLineHeight(19, fontSize: 13)
                .foregroundStyle(Sm.muted)
                .lineLimit(1)
            NotesCountPill(count: count)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

private extension View {
    /// 小标题的外边距放在投放区外面：高亮框不包住它。
    func notesHomeHeadingMargins() -> some View {
        self
            .padding(.horizontal, 4)
            .padding(.top, 4)
            .padding(.bottom, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// 截图场景滚到第一个可见分组；正式版不引入额外的视图身份。
    @ViewBuilder
    func notesHomeFirstSection(_ isFirst: Bool) -> some View {
        #if DEBUG
        if isFirst {
            id(notesHomeFirstSectionID)
        } else {
            self
        }
        #else
        self
        #endif
    }
}

#if DEBUG
private let notesHomeFirstSectionID = "nf-home-first-section"
#endif

// MARK: - 子页面的树

/// 一篇笔记和它展开的子页面（网页 notes-home）：子页面在展开的父页面下缩进并带竖线；筛选时平铺显示。
@MainActor
private struct NotesHomeTree: View {
    let page: NotePageSummary
    let busy: Bool
    let flat: Bool
    let showTopDivider: Bool
    let reorder: ReorderDragController
    @Binding var dialog: NotesDialogState?
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let state = app.notes.state
        let kids = state.children(page.id)
        let isOpen = !flat && state.expanded.contains(page.id)
        NotesHomeItem(page: page, busy: busy, expanded: isOpen, flat: flat, showTopDivider: showTopDivider, reorder: reorder, dialog: $dialog)
        if isOpen {
            VStack(alignment: .leading, spacing: 0) {
                if kids.isEmpty {
                    Text(L("pg_no_pages_inside"))
                        .font(.nf(13.5))
                        .foregroundStyle(Sm.faint)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .overlay(alignment: .top) { NFDivider() }
                } else {
                    ForEach(kids) { child in
                        NotesHomeTree(page: child, busy: busy, flat: false, showTopDivider: true, reorder: reorder, dialog: $dialog)
                    }
                }
            }
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Sm.border)
                    .frame(width: 1)
                    .accessibilityHidden(true)
            }
            .padding(.leading, 22)
        }
    }
}

// MARK: - 行

/// 首页卡片内的一行：展开箭头 26×40（筛选时隐藏）；主体最小高 52（30 语义色图标块、15.5/530 标题、12.5 浅灰日期）；右侧 36×40 移到项目。
@MainActor
private struct NotesHomeItem: View {
    let page: NotePageSummary
    let busy: Bool
    let expanded: Bool
    let flat: Bool
    let showTopDivider: Bool
    let reorder: ReorderDragController
    @Binding var dialog: NotesDialogState?
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let notes = app.notes
        let state = notes.state
        let pageId = page.id
        HStack(spacing: 0) {
            if !flat {
                Button {
                    notes.toggleExpanded(pageId)
                } label: {
                    LucideIcon(expanded ? Lucide.chevronDown : Lucide.chevronRight, size: 15, color: Sm.faint)
                        .frame(width: 26, height: 40)
                }
                .buttonStyle(.pressable(cornerRadius: 6))
                .padding(.leading, 4)
                .accessibilityLabel(L(expanded ? "pg_collapse_title" : "pg_expand_title", displayPageTitle(page.title, kind: page.kind)))
            }
            Button {
                if !reorder.swallowsTap() { notes.openNote(pageId) }
            } label: {
                HStack(spacing: 10) {
                    NotesHomeIconTile(icon: page.icon, kind: page.kind)
                    Text(displayPageTitle(page.title, kind: page.kind))
                        .font(.nf(15.5, weight: 530))
                        .nfLineHeight(22, fontSize: 15.5)
                        .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : Sm.text)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(noteShortDate(page.updatedAt))
                        .font(.nf(12.5))
                        .nfLineHeight(18, fontSize: 12.5)
                        .foregroundStyle(Sm.faint)
                        .lineLimit(1)
                        .layoutPriority(1)
                }
                .padding(.leading, flat ? 12 : 4)
                .padding(.trailing, 6)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .disabled(busy)
            .accessibilityIdentifier("workspace.noteRow.\(pageId)")
            .reorderHandle(pageId, in: reorder, locked: busy || flat || state.moveBusy.contains(pageId))
            Button {
                dialog = .move(pageId: pageId)
            } label: {
                LucideIcon(Lucide.folderInput, size: 16, color: Sm.faint)
                    .frame(width: 36, height: 40)
            }
            .buttonStyle(.pressable(cornerRadius: 7))
            .padding(.trailing, 4)
            .disabled(busy)
            .accessibilityLabel(L("move_title_to_project", displayPageTitle(page.title, kind: page.kind)))
        }
        .overlay(alignment: .top) {
            if showTopDivider { NFDivider() }
        }
        .reorderRow(pageId, in: reorder)
        .reorderError(errorText(state), rowHeight: 52) { notes.dismissReorderError() }
    }

    /// 这一篇的拖动失败提示（只在发起拖动的列表里显示）。
    private func errorText(_ state: NotesUiState) -> String? {
        guard let failure = state.reorderError, failure.id == page.id,
              NoteReorderOrigin.shared.surface == .home else { return nil }
        return reorderFailureText(failure, app.systemText)
    }
}

/// 收藏的行（圆角卡片内）：最小高 52、图标块 30、间距 10、标题 15.5 / 530、多类型时右侧类型胶囊。
@MainActor
private struct NotesHomeFavoriteItem: View {
    let page: NotePageSummary
    let busy: Bool
    let multiKind: Bool
    let showTopDivider: Bool
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let notes = app.notes
        let pageId = page.id
        Button {
            notes.openNote(pageId)
        } label: {
            HStack(spacing: 10) {
                NotesHomeIconTile(icon: page.icon, kind: page.kind)
                Text(displayPageTitle(page.title, kind: page.kind))
                    .font(.nf(15.5, weight: 530))
                    .nfLineHeight(22, fontSize: 15.5)
                    .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.muted : Sm.text)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if multiKind {
                    NotesHomeKindBadge(kind: page.kind)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        }
        .buttonStyle(.pressable(cornerRadius: 0))
        .disabled(busy)
        .accessibilityIdentifier("workspace.favoriteRow.\(pageId)")
        .overlay(alignment: .top) {
            if showTopDivider { NFDivider() }
        }
    }
}

// MARK: - 空状态

/// 一篇笔记都没有（网页 NotesWorkspace 的空状态，手机）：居中 Studio 徽章（LayoutGrid）、标题、说明、Quick-Create Deck 卡片、Import 胶囊。
@MainActor
private struct NotesEmptyView: View {
    @Environment(AppEnvironment.self) private var app
    let kinds: [PageKind]
    let busy: Bool
    @Binding var aiPrompt: String
    @Binding var aiRememberedKind: PageKind?
    let onCreate: (PageKind) -> Void
    let onGenerate: (AiGenerateTarget) -> Void
    let onImport: () -> Void
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        let emblemShape = RoundedRectangle(cornerRadius: 16)
        VStack(alignment: .center, spacing: 0) {
            LucideIcon(Lucide.layoutGrid, size: 26, strokeWidth: 1.6, color: Sm.ink)
                .frame(width: 56, height: 56)
                .background(Sm.accentSoft, in: emblemShape)
                .overlay { emblemShape.strokeBorder(Sm.border, lineWidth: 1) }
            Text(L("workspace"))
                .font(.nf(32, weight: 750))
                .tracking(layoutDirection == .rightToLeft ? 0 : -1.2)
                .nfLineHeight(38, fontSize: 32)
                .foregroundStyle(Sm.ink)
                .padding(.top, 18)
                .accessibilityAddTraits(.isHeader)
            Text(intro)
                .font(.nf(14.5))
                .nfLineHeight(22, fontSize: 14.5)
                .foregroundStyle(Sm.muted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 8)
            WorkspaceAiEntryView(
                kinds: kinds,
                activeFilter: nil,
                busy: busy,
                prompt: $aiPrompt,
                rememberedKind: $aiRememberedKind,
                onOpen: onGenerate
            )
            .frame(maxWidth: 576)
            .padding(.top, 24)
            CreateDeckCards(kinds: kinds, busy: busy, onCreate: onCreate)
                .padding(.top, 14)
            NotesHomeUtilPill(icon: Lucide.upload, title: L("import_markdown"), busy: busy, action: onImport)
                .padding(.top, 14)
            if app.account.state.loaded && app.account.state.configured && app.account.state.user == nil {
                Text(L("notes_storage_hint"))
                    .font(.nf(12))
                    .nfLineHeight(19, fontSize: 12)
                    .foregroundStyle(Sm.faint)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 384)
                    .padding(.top, 36)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 56)
    }

    /// 说明文里的占位符换成“/”键帽：等宽 13、浅灰底（--notes-code-bg）。
    private var intro: AttributedString {
        var key = AttributedString(" / ")
        // 显式写出类型：UIKit 也有同名的 font / backgroundColor 属性（UIFont / UIColor）。
        let keyFont: Font = .nfMono(13)
        let keyBackground: Color = Sm.codeBackground
        key.font = keyFont
        key.backgroundColor = keyBackground
        var text = AttributedString()
        let parts = L("notes_intro").components(separatedBy: "%1$s")
        for (index, part) in parts.enumerated() {
            if index > 0 { text.append(key) }
            text.append(AttributedString(part))
        }
        return text
    }
}
