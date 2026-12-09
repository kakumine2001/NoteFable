import Foundation
import Observation

/// 一条检索结果（网页 search-dialog.tsx 的 Result）。
enum SearchHit: Equatable, Sendable, Identifiable {
    case note(NoteSearchResult)
    case chat(ChatSearchResult)

    /// 笔记或聊天的 ID。
    var id: String {
        switch self {
        case .note(let result): return result.id
        case .chat(let result): return result.id
        }
    }

    var title: String {
        switch self {
        case .note(let result): return result.title
        case .chat(let result): return result.title
        }
    }

    var icon: String? {
        switch self {
        case .note(let result): return result.icon
        case .chat(let result): return result.icon
        }
    }

    var snippet: String {
        switch self {
        case .note(let result): return result.snippet
        case .chat(let result): return result.snippet
        }
    }

    var updatedAt: String {
        switch self {
        case .note(let result): return result.updatedAt
        case .chat(let result): return result.updatedAt
        }
    }

    var isChat: Bool {
        if case .chat = self { return true }
        return false
    }

    /// 笔记结果的页面类型（没有图标时按它画默认图标）；聊天是 nil。
    var pageKind: PageKind? {
        guard case .note(let result) = self else { return nil }
        return result.pageKind
    }

    /// 列表里的键：笔记和聊天的 ID 可能相同，所以带上种类。
    var key: String { (isChat ? "chat:" : "note:") + id }
}

/// 哪个检索条件的结果；data 为 nil 表示这次检索失败。
struct SearchLoaded: Equatable, Sendable {
    var key: String
    var data: SearchResponse?
    /// 关键词的结果已经显示，还在等意思相近的笔记（`mode=semantic`）接在后面。
    var semanticPending = false
}

struct SearchUiState: Equatable, Sendable {
    var input = ""
    var scope: SearchScope = .all
    /// 统一项目筛选（All / Chats / Pages 共用）；"" 表示全部项目。
    var projectChoice = ""
    /// Notes 标签页的类型筛选（类型的 wire 值，网页 search-dialog 的 kindChoice）；"" 表示全部类型。
    var kindChoice = ""
    var loaded: SearchLoaded? = nil
    var retry = 0
    /// 高亮的行（网页的 aria-activedescendant；手机上是第一行或点过的行）。
    var active = 0
}

struct SearchGroup: Equatable, Sendable {
    var isChats: Bool
    var results: [SearchHit]
}

/// 由 [SearchUiState] 和项目列表推出的界面内容，规则与 search-dialog.tsx 的 SearchPanel 相同。
struct SearchView: Equatable, Sendable {
    var query: String
    var projectId: String
    /// 生效的类型筛选（wire 值，"" 是全部类型）：只在 Notes 标签页、能新建的类型有两种以上时。
    var kind: String = ""
    /// 类型筛选的选项（网页 creatablePageKinds）。少于两种时是空的（不显示筛选）。
    var kindOptions: [PageKind] = []
    var key: String
    var idle: Bool
    var failed: Bool
    var loading: Bool
    /// 关键词的结果已经出来，还在等意思相近的笔记（检索框里继续转圈；没有结果时显示"检索中"而不是"没有结果"）。
    var semanticPending = false
    var data: SearchResponse?
    var terms: [String]
    var groups: [SearchGroup]
    /// 筛选的选项：当前聊天所在的项目在最前，其余按原顺序。
    var projectOptions: [ChatProjectSummary]

    var rows: [SearchHit] { groups.flatMap(\.results) }

    var projectNames: [String: String] {
        var names: [String: String] = [:]
        for project in projectOptions { names[project.id] = project.name }
        return names
    }
}

func orderProjects(_ projects: [ChatProjectSummary], _ currentProjectId: String?) -> [ChatProjectSummary] {
    guard let currentProjectId, let index = projects.firstIndex(where: { $0.id == currentProjectId }) else { return projects }
    var rest = projects
    let current = rest.remove(at: index)
    return [current] + rest
}

extension SearchUiState {
    /// - Parameter chatFirst: 当前在聊天界面：Chats 组在前；在笔记界面时 Notes 在前（网页的 view）。
    func view(_ projects: [ChatProjectSummary], _ currentProjectId: String?, _ chatFirst: Bool,
              kinds: [PageKind] = PageKindTable.creatable(in: PageKindTable.shared.snapshot)) -> SearchView {
        let options = orderProjects(projects, currentProjectId)
        // 统一项目筛选：All / Chats / Pages 全部生效；选中的项目已经不在了就退回"全部"。
        let projectId = options.contains { $0.id == projectChoice } ? projectChoice : ""
        // 类型筛选只在 Notes 标签页，能新建的类型有两种以上时（开关关着的类型不出现）。
        let kind = scope == .notes && kinds.count > 1 && kinds.contains { $0.wire == kindChoice } ? kindChoice : ""
        let query = clipUtf16(ApiText.trim(input), SearchFold.MAX_SEARCH_QUERY_CHARS)
        let key = "\(scope.wire)\n\(projectId)\n\(kind)\n\(query)\n\(retry)"
        let idle = query.isEmpty
        let current = loaded.flatMap { !idle && $0.key == key ? $0 : nil }
        let failed = current != nil && current?.data == nil
        let loading = !idle && current == nil
        let semanticPending = current?.semanticPending == true
        // 检索中保留上一次的结果（淡显），输入时画面不会一下子变空。
        let data = idle || failed ? nil : (current ?? loaded)?.data
        let terms = data.map { SearchFold.parseSearchTerms($0.query) } ?? []
        let chats: [SearchHit] = scope == .notes ? [] : (data?.chats ?? []).map { .chat($0) }
        let notes: [SearchHit] = scope == .chats ? [] : (data?.notes ?? []).map { .note($0) }
        let chatGroup = SearchGroup(isChats: true, results: chats)
        let noteGroup = SearchGroup(isChats: false, results: notes)
        let ordered = chatFirst ? [chatGroup, noteGroup] : [noteGroup, chatGroup]
        return SearchView(
            query: query, projectId: projectId, kind: kind, kindOptions: kinds.count > 1 ? kinds : [],
            key: key, idle: idle, failed: failed, loading: loading, semanticPending: semanticPending, data: data,
            terms: terms, groups: ordered.filter { !$0.results.isEmpty }, projectOptions: options
        )
    }
}

/// 全屏检索的状态（网页 SearchPanel）。每次打开检索时新建一个，和网页一样打开时输入、标签和结果都是空的。
/// 输入停 250ms 后检索；条件变了就取消上一次请求，晚到的旧结果丢掉。关掉检索时调 [close]（Android 是界面的协程作用域结束）。
/// 先用 `mode=keyword` 马上显示关键词命中的笔记和聊天；笔记没满、检索词够长、不是只搜聊天时，再用 `mode=semantic`
/// 把意思相近的笔记接在后面（网页 src/lib/progressive-search.ts）。语义检索失败时保留关键词的结果，高亮的行不变。
@MainActor
@Observable
final class SearchViewModel {
    nonisolated static let DEBOUNCE_MS = 250

    private(set) var state = SearchUiState()

    @ObservationIgnored private let backend: SearchBackend
    @ObservationIgnored private let debounceMs: Int
    @ObservationIgnored private let sleep: (Int) async throws -> Void
    /// 要被观察：[view] 用它出项目筛选和项目名，列表读完时条件没变（不重新检索）界面也得重画
    /// （Android 是 Compose 的参数，变了就重组）。
    private var projects: [ChatProjectSummary] = []
    /// 能新建的类型（类型筛选的选项，`PageKindTable.creatable`）。表换了要重新检索（选着的类型可能没了）。
    private var kinds: [PageKind] = PageKindTable.creatable(in: PageKindTable.shared.snapshot)
    /// 正在等待 / 进行的那次检索（测试里等它结束）。
    @ObservationIgnored private(set) var job: Task<Void, Never>?
    @ObservationIgnored private var scheduledKey: String?

    /// - Parameter sleep: 等这么多毫秒（被取消时抛错）；测试里换成假的时钟。
    init(
        backend: SearchBackend,
        debounceMs: Int = SearchViewModel.DEBOUNCE_MS,
        sleep: @escaping (Int) async throws -> Void = { try await Task.sleep(nanoseconds: UInt64(max($0, 0)) * 1_000_000) }
    ) {
        self.backend = backend
        self.debounceMs = debounceMs
        self.sleep = sleep
    }

    deinit {
        job?.cancel()
    }

    func setProjects(_ list: [ChatProjectSummary]) {
        projects = list
        schedule()
    }

    func setKinds(_ list: [PageKind]) {
        kinds = list
        schedule()
    }

    func setInput(_ text: String) {
        state.input = clipUtf16(text, SearchFold.MAX_SEARCH_QUERY_CHARS)
        state.active = 0
        schedule()
    }

    func setScope(_ scope: SearchScope) {
        state.scope = scope
        state.active = 0
        schedule()
    }

    func setProject(_ id: String) {
        state.projectChoice = id
        state.active = 0
        schedule()
    }

    /// Notes 的类型筛选（wire 值，"" 是全部类型）。
    func setKind(_ wire: String) {
        state.kindChoice = wire
        state.active = 0
        schedule()
    }

    func retry() {
        state.retry += 1
        schedule()
    }

    func setActive(_ index: Int) {
        state.active = index
    }

    /// 界面内容；项目列表是 [setProjects] 给的那份。
    func view(currentProjectId: String?, chatFirst: Bool) -> SearchView {
        state.view(projects, currentProjectId, chatFirst, kinds: kinds)
    }

    /// 检索关掉了：停掉还在等的请求。
    func close() {
        job?.cancel()
        job = nil
        scheduledKey = nil
    }

    private func schedule() {
        let view = state.view(projects, nil, true, kinds: kinds)
        if view.key == scheduledKey { return }
        scheduledKey = view.key
        job?.cancel()
        job = nil
        if view.idle { return }
        let key = view.key
        let searchScope = state.scope
        let query = view.query
        let projectId = view.projectId.isEmpty ? nil : view.projectId
        let kind = view.kind.isEmpty ? nil : view.kind
        let backend = self.backend
        let sleep = self.sleep
        let debounceMs = self.debounceMs
        job = Task { @MainActor [weak self] in
            var result: SearchResponse?
            do {
                try await sleep(debounceMs)
                try Task.checkCancellation()
                result = try await backend.search(query: query, scope: searchScope, projectId: projectId, kind: kind, mode: .keyword)
            } catch is CancellationError {
                return
            } catch {
                result = nil
            }
            let keyword: SearchResponse
            do {
                // 被取消的请求即使晚到也不写回。self 只在这个块里留住（等语义检索时不拖住已经关掉的检索）。
                guard let self, !Task.isCancelled, self.scheduledKey == key else { return }
                let pending = result.map { SearchStages.wantsSemanticNotes(searchScope, query, $0.notes.count) } ?? false
                self.state.loaded = SearchLoaded(key: key, data: result, semanticPending: pending)
                if result != nil { self.state.active = 0 }
                guard let result, pending else { return }
                keyword = result
            }
            let semantic: SearchResponse?
            do {
                semantic = try await backend.search(query: query, scope: searchScope, projectId: projectId, kind: kind, mode: .semantic)
            } catch is CancellationError {
                return
            } catch {
                semantic = nil
            }
            guard let self, !Task.isCancelled, self.scheduledKey == key else { return }
            var merged = keyword
            if let semantic { merged.notes = SearchStages.mergeSemanticNotes(keyword.notes, semantic.notes) }
            // 接在关键词的笔记后面；画面不清空，高亮的行也不重置。
            self.state.loaded = SearchLoaded(key: key, data: merged, semanticPending: false)
        }
    }
}
