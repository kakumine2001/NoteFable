import Foundation

/// 工作区列表的渲染阶段（页面与共享项目列表共同决定）。
enum WorkspaceLoadPhase: Equatable, Sendable {
    case loading
    case error
    case empty
    case ready
}

/// 抽屉和首页在看聊天还是笔记（网页的 Chat / Note 切换）。
enum Workspace: Equatable, Sendable {
    case chat
    case notes
}

/// 给用户看的错误。服务端返回的原句（[detail]，英文，和聊天一样原样显示）优先；
/// 网络错误这类没有原句的，用 [kind] 对应的网页文案（[notesErrorText]）。
struct NotesError: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case load, loadProjects, create, trash, trashUnsaved, group, trashLoad, trashAction, unsavedDraft
        /// 导出失败；打开着的这一篇有存不上的草稿，所以不导出（网页 exportPage）。
        case export, exportUnsaved
        /// 导入失败（请求）；选的文件太多 / 不是 Markdown / 单个太大 / 总共太大（网页 importMarkdown 发请求前的检查）。
        case importFailed, importTooMany, importBadType, importFileTooLarge, importTooLarge
    }

    var kind: Kind
    var detail: String?

    init(_ kind: Kind, _ detail: String? = nil) {
        self.kind = kind
        self.detail = detail
    }
}

/// 正在编辑的笔记。标题和图标随网页编辑器的 meta 消息更新。
/// [editor] 是这个编辑器（WebView）最初打开的页面 id，编辑器没换就不变；冲突后"另存为新笔记"时网页换到新页面，
/// [id] 跟着变成新页面，[editor] 不变，所以 WebView 不重新加载。
/// [kind] 是页面类型（顶栏没有图标时按它画默认图标）：从列表打开时取列表的，编辑器的 ready 带来时以它为准。
/// [reveal] 是从检索结果打开时命中的块（笔记）或元素（白板）的 id：编辑器第一次加载时经 `/note-embed` 的 `reveal=` 交给网页定位过去，
/// 之后重新加载（网页进程崩溃）不再用。
struct OpenNote: Equatable, Sendable {
    var id: String
    var title: String
    var icon: String?
    var editor: String
    var kind: PageKind
    var reveal: String?

    init(_ id: String, _ title: String, _ icon: String?, editor: String? = nil, kind: PageKind = .note, reveal: String? = nil) {
        self.id = id
        self.title = title
        self.icon = icon
        self.editor = editor ?? id
        self.kind = kind
        self.reveal = reveal
    }

    /// 列表里的一篇。
    init(page: NotePageSummary) {
        self.init(page.id, page.title, page.icon, kind: page.kind)
    }
}

/// 让网页保存的结果。[draftKept]：没保存成功，但草稿已留在 WebView 里、之后会重试（不是冲突），可以先离开。
struct FlushResult: Equatable, Sendable {
    var ok: Bool
    var draftKept: Bool

    init(_ ok: Bool, draftKept: Bool = false) {
        self.ok = ok
        self.draftKept = draftKept
    }
}

struct TrashUiState: Equatable, Sendable {
    /// nil 表示还在读。
    var items: [NoteTrashItem]? = nil
    var verified: Bool = false
    var loadError: NotesError? = nil
    var error: NotesError? = nil
    var busy: Bool = false
    var confirmAll: Bool = false
    var confirmId: String? = nil
}

/// 拖动失败：[id] 是被拖的笔记。[detail] 是服务端原句（经词典翻译后显示）；没有时 [wait] 为真显示
/// "Wait for the previous move to finish."，否则 "Could not move the item. Try again."（[reorderFailureText]）。
struct ReorderFailure: Equatable, Sendable {
    var id: String
    var detail: String?
    var wait: Bool

    init(_ id: String, _ detail: String? = nil, wait: Bool = false) {
        self.id = id
        self.detail = detail
        self.wait = wait
    }
}

/// 笔记编辑器里的 AI 面板或幻灯片生图撞到使用次数上限（429 usage_limit）时的档位和类别（chat / image）。
struct UsageLimitInfo: Equatable, Sendable {
    var tier: String
    var kind: String
}

/// 开着的 AI 生成幻灯片向导（#150）。向导本身是网页（常驻 `/note-embed` WKWebView 里的 `notefableEmbed.slidesWizard`），App 只记开在哪。
/// [request] 每次打开换一个（同一个入口再点一次也要重新调网页）。[editor] 是向导盖着的编辑器（[OpenNote.editor]）；
/// nil 是没有开着页面时的全屏向导画面。[shown]：网页里已经出来了（打开的结果或 open 消息），之后的 closed 才算这一次的。
struct SlidesWizardUi: Equatable, Sendable {
    var source: SlidesWizardSource
    var request: Int
    var editor: String? = nil
    var shown: Bool = false
}

/// 开着的工作区统一「用 AI 生成」面板（#254；Android `AiGenerateUi`）。运行在常驻 `/note-embed` WKWebView 里的 `notefableEmbed.aiGenerate`。
struct AiGenerateUi: Equatable, Sendable {
    private(set) var target: AiGenerateTarget
    let request: Int
    var owner: AiGenerateIdentity
    let editor: String?
    let openId: String?
    var fallback: AiGenerateTarget.Prefill?
    var shown: Bool = false

    init(target: AiGenerateTarget, request: Int, owner: AiGenerateIdentity, editor: String? = nil) {
        self.target = target
        self.request = request
        self.owner = owner
        self.editor = editor
        openId = target.prefill == nil ? nil : UUID().uuidString
    }

    /// 正文加载失败（例如 503）不发 ready，面板仍可独立打开。切页期间 URL 还指向上一篇时继续等。
    func canOpenOverPage(currentPageId: String?, awaitingPageId: String?, documentURL: URL?) -> Bool {
        guard let awaitingPageId else { return true }
        guard editor != nil, currentPageId == awaitingPageId, let documentURL else { return false }
        let items = URLComponents(url: documentURL, resolvingAgainstBaseURL: false)?.queryItems
        return items?.first(where: { $0.name == "page" })?.value == awaitingPageId
    }

    /// 在脚本送出前消费一次。之后的 open 消息、脚本返回和重建都不能重置草稿交接进度。
    mutating func consumeInitialInput() {
        guard target.kind != nil || target.prompt != nil || target.autoStart else { return }
        fallback = target.prefill
        target = AiGenerateTarget(groupId: target.groupId, parentId: target.parentId)
    }
}

/// 开着的 PowerPoint（.pptx）导入窗口（#154）。窗口本身是网页（常驻 `/note-embed` WKWebView 里的 `notefableEmbed.pptxImport`）。
struct PptxImportUi: Equatable, Sendable {
    var target: PptxImportTarget
    var request: Int
    var editor: String? = nil
    var shown: Bool = false
}

struct NotesUiState: Equatable, Sendable {
    var workspace: Workspace = .chat
    var pages: [NotePageSummary] = [] {
        didSet { treeCache = TreeCache() }
    }
    /// 还没读到过列表（首次加载中）。
    var loading: Bool = false
    var loaded: Bool = false
    var pagesConfirmed: Bool = false
    var error: NotesError? = nil
    /// 新建、移到回收站进行中：和网页一样期间禁用列表操作。
    var busy: Bool = false
    var groupError: NotesError? = nil
    var collapsed: Set<String> = []
    /// 展开了哪些页面（子页面的树）。侧栏和首页共用，重开 App 后保留（网页 notefable:note-pages-expanded:v1）。
    var expanded: Set<String> = []
    /// 折叠了哪些分区（笔记 / 白板 / 幻灯片），重开 App 后保留（网页 notefable:workspace-sections-collapsed:v1）。
    var collapsedSections: Set<PageKind> = []
    /// 侧栏 Favorites / Projects 分区折叠状态（切换模式时保留，移入或新建项目时自动展开 Projects）。
    var favoritesCollapsed: Bool = false
    var projectsCollapsed: Bool = false
    /// 各类型能用的功能表（服务端的 kinds，[PageKindTable]）。分区和新建菜单按它画。
    var kindFeatures: [PageKind: PageKindFeatures] = PageKindTable.shared.snapshot
    var open: OpenNote? = nil
    /// 网页编辑器报来的保存状态：saved / saving / unsaved / error / conflict。
    var saveState: String? = nil
    /// 离开笔记时没能保存：提示后留在笔记里。
    var notice: NotesError? = nil
    /// 编辑器里的上传因为文件存储空间不够被拒绝（网页经桥发来的 storageLimit）：编辑器上方显示提示，关掉为止。
    var storageLimit: StorageLimitInfo? = nil
    /// 编辑器里的 AI 面板或幻灯片生图撞到使用次数上限（网页经桥发来的 usageLimit）：编辑器上方显示提示，关掉为止。
    var usageLimit: UsageLimitInfo? = nil
    /// 编辑器导出、已经收齐的文件（白板的 PNG / SVG / PDF；网页分块送来，[ExportFileAssembler] 拼成临时文件）：
    /// 界面交给系统的“存储到文件”，结束后调 [NotesViewModel.finishExportFile]。换了编辑器就作废。
    var exportFile: ExportedFile? = nil
    /// 导出的文件没能收下（类型不对、太大、缺了块、写不进去）：界面提示一次“Could not save the file.”，
    /// 再调 [NotesViewModel.dismissExportFileFailure]。
    var exportFileFailed: Bool = false
    /// 页面内查找（"…"菜单的 Find in page）开着时的状态；nil 是没开。换了编辑器就关掉。
    var find: NotePageFind? = nil
    /// 笔记编辑器报来的编辑状态（`editState`）：原生编辑栏按它显示；`context` 是 none 时不显示。换了编辑器、网页重新读好就回到 none。
    var editBar: EditBarState = .none
    /// 原生编辑栏各菜单的内容（`editMenus`，网页当前显示语言）；还没到是 nil。换了编辑器就清掉。
    var editMenus: EditBarMenus? = nil
    /// 幻灯片放映中（网页的 presentation start / end）：编辑页收起顶栏，横屏、全屏、屏幕常亮。
    var presenting: Bool = false
    /// 笔记编辑器正在长按拖动块重排（网页的 blockDrag start / move / end）：期间暂停右滑返回以免误退。
    var blockDragging: Bool = false
    /// 回收站窗口；nil 表示没打开。
    var trash: TrashUiState? = nil
    /// 侧栏里改图标没成功（网页 notes-sidebar 的 iconError："Could not change the icon. Try again."）。
    var iconError: Bool = false
    /// 有一次 POST /api/pages/reorder 还没完（网页 use-note-pages 的 reorderBusy）：这时再排序会提示等上一次完成。
    var reorderBusy: Bool = false
    /// 正在移动（排序或拖进项目）的笔记：这些行不能拖（网页每个 ReorderRowButton 自己的 busy）。
    var moveBusy: Set<String> = []
    /// 拖动失败的行和原因（网页 ReorderRowButton 的 list-reorder-error）。
    var reorderError: ReorderFailure? = nil
    /// AI 生成幻灯片的向导；nil 是没开。
    var slidesWizard: SlidesWizardUi? = nil
    /// 工作区统一「用 AI 生成」面板；nil 是没开。
    var aiGenerate: AiGenerateUi? = nil
    /// 网页正在做幻灯片的笔记（slidesJobs 消息）：笔记"…"的「生成幻灯片」显示生成中。WebView 换掉后清空。
    var generatingSlides: Set<String> = []
    /// 全屏向导里撞到使用次数上限（没有打开的编辑器时显示在向导上方）。
    var wizardUsageLimit: UsageLimitInfo? = nil
    /// 全屏向导里逐页配图撞到文件存储空间上限（没有打开的编辑器时显示在向导上方）。
    var wizardStorageLimit: StorageLimitInfo? = nil
    /// 全屏统一 AI 生成面板里撞到使用次数上限。
    var aiGenerateUsageLimit: UsageLimitInfo? = nil
    /// 全屏统一 AI 生成面板里撞到文件存储空间上限。
    var aiGenerateStorageLimit: StorageLimitInfo? = nil
    /// PowerPoint（.pptx）导入窗口；nil 是没开。
    var pptxImport: PptxImportUi? = nil
    /// 全屏 PPTX 导入里撞到文件存储空间上限（没有打开的编辑器时显示在导入窗口上方）。
    var pptxImportStorageLimit: StorageLimitInfo? = nil

    init(workspace: Workspace = .chat, collapsed: Set<String> = [], expanded: Set<String> = [], collapsedSections: Set<PageKind> = []) {
        self.workspace = workspace
        self.collapsed = collapsed
        self.expanded = expanded
        self.collapsedSections = collapsedSections
    }

    /// 画面上的编辑器（[OpenNote.editor]）；停在聊天或笔记列表时是 nil。
    var visibleEditor: String? {
        workspace == .notes ? open?.editor : nil
    }

    /// 工作区首页与侧栏的加载阶段：页面与共享项目列表都就绪后才展示完整列表或空态，
    /// 避免项目未加载或失败时项目内页面静默消失。
    func workspaceLoadPhase(
        projects: [ChatProjectSummary],
        projectsLoaded: Bool,
        projectsFailed: Bool
    ) -> WorkspaceLoadPhase {
        if !projectsLoaded {
            return (projectsFailed || (!loaded && error != nil)) ? .error : .loading
        }
        if !loaded {
            return error != nil ? .error : .loading
        }
        return (pages.isEmpty && projects.isEmpty) ? .empty : .ready
    }

    /// 能新建的类型（网页 creatablePageKinds）：分区、新建菜单、首页的新建按钮只出这些。
    var kinds: [PageKind] { PageKindTable.creatable(in: kindFeatures) }

    /// 页面所在的分区（网页 sectionKindOf）：还不能新建的类型（没有编辑器）的页面放在笔记的分区，不会看不到。
    func sectionKind(of page: NotePageSummary) -> PageKind {
        kinds.contains(page.kind) ? page.kind : .note
    }

    /// 工作区的分区（网页 workspaceSections，Android `NotesUiState.sections`，#168）：不在项目里的最上层页面按类型分成
    /// 笔记、白板、幻灯片（[kinds] 的顺序），子页面跟着父页面。[WorkspaceSection.count] 含子页面（首页小标题后的数字）。
    var sections: [WorkspaceSection] {
        sections(knownProjectIds: nil)
    }

    func sections(knownProjectIds: Set<String>?) -> [WorkspaceSection] {
        let loose = loosePages(knownProjectIds: knownProjectIds)
        let types = kinds
        func size(_ page: NotePageSummary) -> Int { 1 + children(page.id).reduce(0) { $0 + size($1) } }
        return types.map { kind in
            let members = loose.filter { (types.contains($0.kind) ? $0.kind : .note) == kind }
            return WorkspaceSection(kind: kind, roots: members, count: members.reduce(0) { $0 + size($1) })
        }
    }

    /// 首页按筛选标签显示的新建卡片类型（网页 workspaceCreateKinds，Android `createKindsFor`）：All 显示全部可建类型，选中单类型时仅显示该类型。
    func createKinds(for activeFilter: PageKind?) -> [PageKind] {
        activeFilter.map { [$0] } ?? kinds
    }

    /// 首页顶栏「+」轻点直接新建的类型（网页 workspaceQuickCreateKind，Android `quickCreateKindFor`）：
    /// All 时建笔记（首个可建类型），单类型标签下建该类型。
    func quickCreateKind(for activeFilter: PageKind?) -> PageKind {
        if let activeFilter, kinds.contains(activeFilter) { return activeFilter }
        return kinds.first ?? .note
    }

    /// 首页「导入 Markdown」仅对 All 和 Notes 显示（Markdown 仅建笔记，网页 showsImportMarkdownForFilter）。
    func showsImportMarkdown(for activeFilter: PageKind?) -> Bool {
        activeFilter == nil || activeFilter == .note
    }

    /// 首页「导入 PowerPoint」仅对 Slides 且开放幻灯片时显示（网页 showsImportPowerPointForFilter，Android `showsImportPowerPointFor`）。
    func showsImportPowerPoint(for activeFilter: PageKind?) -> Bool {
        kinds.contains(.slides) && activeFilter == .slides
    }

    /// 首页「最近编辑」按筛选标签过滤后的列表，按更新时间倒序取前 [limit] 篇。
    func recentPages(for activeFilter: PageKind? = nil, limit: Int = 8) -> [NotePageSummary] {
        let filtered = activeFilter == nil ? pages : pages.filter { sectionKind(of: $0) == activeFilter }
        return recentHomePages(filtered, limit: limit)
    }

    private func isLoose(_ page: NotePageSummary, knownProjectIds: Set<String>?) -> Bool {
        guard let projectId = page.resolvedProjectId else { return true }
        guard let knownProjectIds else { return false }
        return !knownProjectIds.contains(projectId)
    }

    /// 项目被删后残留的 projectId 也算无项目（网页 notes-sidebar.tsx 的 loose）。只列最上层的页面，子页面缩进在父页面下。
    var loosePages: [NotePageSummary] {
        loosePages(knownProjectIds: nil)
    }

    func loosePages(knownProjectIds: Set<String>?) -> [NotePageSummary] {
        roots.filter { isLoose($0, knownProjectIds: knownProjectIds) }
    }

    /// 无项目的页面数（含子页面），"No project" 标题后的数字。
    var looseCount: Int {
        looseCount(knownProjectIds: nil)
    }

    func looseCount(knownProjectIds: Set<String>?) -> Int {
        pages.filter { isLoose($0, knownProjectIds: knownProjectIds) }.count
    }

    /// 项目里最上层的页面（列表用）。
    func members(_ projectId: String) -> [NotePageSummary] {
        roots.filter { $0.resolvedProjectId == projectId }
    }

    /// 项目里的页面数（含子页面），项目标题后的数字。
    func memberCount(_ projectId: String) -> Int {
        pages.filter { $0.resolvedProjectId == projectId }.count
    }

    // 父页面 → 子页面（列表顺序）。父页面不在列表里（回收站等）的子页面当最上层，键是 nil（网页 note-tree.ts 的 childrenByParent）。
    // 每个状态只算一次（pages 一变就作废）：侧栏和首页按项目、按节点反复读。只在主线程读。
    private final class TreeBox: @unchecked Sendable {
        var tree: [String?: [NotePageSummary]]?
    }

    private struct TreeCache: Equatable, Sendable {
        let box = TreeBox()
        // 缓存不算状态的一部分。
        static func == (lhs: TreeCache, rhs: TreeCache) -> Bool { true }
    }

    private var treeCache = TreeCache()

    private var tree: [String?: [NotePageSummary]] {
        if let tree = treeCache.box.tree { return tree }
        let ids = Set(pages.map(\.id))
        let tree = Dictionary(grouping: pages) { page -> String? in
            guard let parent = page.parentId, ids.contains(parent), parent != page.id else { return nil }
            return parent
        }
        treeCache.box.tree = tree
        return tree
    }

    var roots: [NotePageSummary] {
        tree[nil] ?? []
    }

    func children(_ parentId: String) -> [NotePageSummary] {
        tree[parentId] ?? []
    }

    /// 祖先（从上往下，不含自己）。数据坏了成环时也会停。
    func ancestors(_ id: String) -> [NotePageSummary] {
        var byId: [String: NotePageSummary] = [:]
        for page in pages { byId[page.id] = page }
        var chain: [NotePageSummary] = []
        var seen: Set<String> = [id]
        var parent = byId[id]?.parentId
        while let current = parent, !seen.contains(current) {
            guard let page = byId[current] else { break }
            seen.insert(current)
            chain.insert(page, at: 0)
            parent = page.parentId
        }
        return chain
    }

    /// 子孙的 id（不含自己）。
    func descendants(_ id: String) -> Set<String> {
        var result: Set<String> = []
        var stack = children(id)
        while let page = stack.popLast() {
            if page.id == id || !result.insert(page.id).inserted { continue }
            stack.append(contentsOf: children(page.id))
        }
        return result
    }

    /// 收藏（按收藏的先后；同一时刻的保持列表顺序）。
    var favorites: [NotePageSummary] {
        notesStableSorted(pages.filter { $0.favoritedAt != nil }) { ($0.favoritedAt ?? "") < ($1.favoritedAt ?? "") }
    }

    /// 打开着的页面的类型：列表里有这一篇就用列表的，否则用打开时知道的（检索结果、编辑器的 ready）。编辑页的顶栏也这样取。
    var openKind: PageKind? {
        guard let open else { return nil }
        return pages.first { $0.id == open.id }?.kind ?? open.kind
    }

    /// 打开着的编辑器自己要用从屏幕边缘开始的单指拖动（白板，[PageKind.capturesEdgeSwipes]）：编辑页不做边缘返回，
    /// 抽屉也不从屏幕边缘拉出（回到列表再开）。
    var editorCapturesEdgeSwipes: Bool {
        workspace == .notes && openKind?.capturesEdgeSwipes == true
    }

    /// 展开着：自己展开了，或者是打开着的笔记的祖先（网页侧栏同样会展开）。
    func isExpanded(_ id: String) -> Bool {
        if expanded.contains(id) { return true }
        guard let open, !children(id).isEmpty else { return false }
        return ancestors(open.id).contains { $0.id == id }
    }
}

/// 稳定排序（Kotlin 的 sortedWith）：比不出先后的保持原来的顺序。
func notesStableSorted<T>(_ items: [T], by areInIncreasingOrder: (T, T) -> Bool) -> [T] {
    items.enumerated().sorted { a, b in
        if areInIncreasingOrder(a.element, b.element) { return true }
        if areInIncreasingOrder(b.element, a.element) { return false }
        return a.offset < b.offset
    }.map(\.element)
}

/// 工作区首页 AI 输入卡目标类型（网页 resolveAiEntryKind，Android `resolveAiEntryKind`）：
/// 单类型标签页下锁定为该类型；All 下沿用用户上次在 All 中选过的类型，否则默认第一个可建类型（笔记）。
func resolveAiEntryKind(available: [PageKind], activeFilter: PageKind?, remembered: PageKind?) -> PageKind {
    let fallback = available.first ?? .note
    if let activeFilter, available.contains(activeFilter) { return activeFilter }
    if let remembered, available.contains(remembered) { return remembered }
    return fallback
}

/// AI 输入卡类型选择是否被当前标签页锁定（网页 aiEntryKindLocked，Android `aiEntryKindLocked`）：
/// 仅剩单一可建类型，或处于某个具体类型标签页时锁定为纯说明（不可点）。
func aiEntryKindLocked(available: [PageKind], activeFilter: PageKind?) -> Bool {
    if available.count <= 1 { return true }
    if let activeFilter { return available.contains(activeFilter) }
    return false
}

/// 一个分区（网页 WorkspaceSection）：类型、最上层的页面（列表顺序）、含子页面的数量。
struct WorkspaceSection: Equatable, Sendable {
    var kind: PageKind
    var roots: [NotePageSummary]
    var count: Int
}

/// 折叠了哪些项目、分区，展开了哪些页面，重开 App 后保留（网页存在 localStorage）。
protocol NotesPrefs: AnyObject {
    var collapsedGroups: Set<String> { get set }
    var expandedPages: Set<String> { get set }
    /// 折叠了的分区（类型的 wire 值："note" 等）。
    var collapsedSections: Set<String> { get set }
}

/// 只留在内存里（测试、预览）。
final class MemoryNotesPrefs: NotesPrefs {
    var collapsedGroups: Set<String>
    var expandedPages: Set<String>
    var collapsedSections: Set<String>

    init(collapsedGroups: Set<String> = [], expandedPages: Set<String> = [], collapsedSections: Set<String> = []) {
        self.collapsedGroups = collapsedGroups
        self.expandedPages = expandedPages
        self.collapsedSections = collapsedSections
    }
}

/// 存在 UserDefaults 里（Android 的 SharedPreferences "notes" 的 collapsed / expanded）。
final class UserDefaultsNotesPrefs: NotesPrefs {
    private let defaults: UserDefaults
    private let collapsedKey = "notes.collapsed"
    private let expandedKey = "notes.expanded"
    private let sectionsKey = "notes.collapsedSections"

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
    }

    var collapsedGroups: Set<String> {
        get { Set(defaults.stringArray(forKey: collapsedKey) ?? []) }
        set { defaults.set(newValue.sorted(), forKey: collapsedKey) }
    }

    var expandedPages: Set<String> {
        get { Set(defaults.stringArray(forKey: expandedKey) ?? []) }
        set { defaults.set(newValue.sorted(), forKey: expandedKey) }
    }

    var collapsedSections: Set<String> {
        get { Set(defaults.stringArray(forKey: sectionsKey) ?? []) }
        set { defaults.set(newValue.sorted(), forKey: sectionsKey) }
    }
}

/// 页面内查找的状态：[query] 是输入框里的词；[count] / [index] 是网页对这个词报来的匹配数和当前这一处（从 0 起，没有是 -1）。
struct NotePageFind: Equatable, Sendable {
    /// 输入框最多收这么多 UTF-16 单位（网页 FIND_QUERY_MAX，网页按 UTF-16 截，回报的词要和这边一字不差）。
    static let queryMax = 200

    /// 截到 [queryMax] 以内，不把一个字（表情、带声调的组合）截成两半。
    static func clamp(_ text: String) -> String {
        if text.utf16.count <= queryMax { return text }
        var out = ""
        var units = 0
        for character in text {
            let size = character.utf16.count
            if units + size > queryMax { break }
            out.append(character)
            units += size
        }
        return out
    }

    var query: String = ""
    var count: Int = 0
    var index: Int = -1

    /// 输入框旁边的 "3/12"；还没输入时是空的，没找到时是 nil（界面显示 "No results"）。
    var position: String? {
        if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return "" }
        return count > 0 ? "\(index + 1)/\(count)" : nil
    }
}
