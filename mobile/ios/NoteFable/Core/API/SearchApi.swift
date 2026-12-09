import Foundation

/// 检索范围（网页 src/types/search.ts 的 SEARCH_SCOPES）。
enum SearchScope: String, CaseIterable, Sendable {
    case all
    case chats
    case notes

    /// 请求里 `scope=` 的值。
    var wire: String { rawValue }
}

/// 检索的阶段（网页 src/types/search.ts 的 SEARCH_MODES，`mode=`）。`all` 是关键词和语义一起返回（旧版 App 不带 `mode`）；
/// `keyword` 只返回关键词命中的笔记和聊天（不等嵌入接口）；`semantic` 只返回意思相近的笔记（chats 是空的）。
enum SearchMode: String, Sendable {
    case all
    case keyword
    case semantic

    /// 请求里 `mode=` 的值。
    var wire: String { rawValue }
}

/// 先关键词、后语义的两段检索的规则（网页 src/types/search.ts 的 wantsSemanticNotes / mergeSemanticNotes，Android SearchApi.kt 同名函数）。
enum SearchStages {
    /// 结果上限（网页 SEARCH_RESULT_LIMIT）。
    static let RESULT_LIMIT = 15
    /// 做语义检索的检索词最短长度（去掉空白后的 UTF-16 字数，网页 SEMANTIC_MIN_QUERY_CHARS）。
    static let SEMANTIC_MIN_QUERY_CHARS = 2

    /// 看了关键词的结果，要不要再请求 `mode=semantic`：只搜聊天、笔记已经满了、检索词太短时不要。
    /// 条件和服务端 `mode=all` 一样，所以嵌入接口的调用次数不变。
    static func wantsSemanticNotes(_ scope: SearchScope, _ query: String, _ keywordNoteCount: Int) -> Bool {
        scope != .chats && keywordNoteCount < RESULT_LIMIT
            && String(query.filter { !$0.isWhitespace }).utf16.count >= SEMANTIC_MIN_QUERY_CHARS
    }

    /// 关键词命中的笔记在前（顺序不变），意思相近的笔记里还没有的接在后面，按上限截断。
    static func mergeSemanticNotes(_ keyword: [NoteSearchResult], _ semantic: [NoteSearchResult]) -> [NoteSearchResult] {
        var seen = Set(keyword.map(\.id))
        let extra = semantic.filter { seen.insert($0.id).inserted }
        return Array((keyword + extra).prefix(RESULT_LIMIT))
    }
}

struct NoteSearchResult: Encodable, Equatable, Sendable, Identifiable {
    var id: String
    var title: String = ""
    var icon: String? = nil
    var snippet: String = ""
    /// 命中的块（白板是元素、幻灯片是页）；只命中标题时为 nil。打开时经 `/note-embed` 的 `reveal=`（`OpenNote.reveal`）定位到那里，
    /// 已经开着的那一篇经 `notefableEmbed.reveal`（`NotesViewModel.revealInEditor`）。
    var blockId: String? = nil
    var updatedAt: String = ""
    /// 页面类型（笔记 / 白板 / 幻灯片）。JSON 里的 `kind` 是结果的种类（note / chat），所以叫这个名字；旧服务端不返回，按笔记。
    var pageKind: PageKind = .note
    /// 所属项目 id（与聊天共用同一个项目体系）。
    var projectId: String? = nil
}

extension NoteSearchResult: Decodable {
    init(from decoder: Decoder) throws {
        let f = try DtoFields(decoder)
        self.init(
            id: try f.req("id"), title: try f.or("title", ""), icon: try f.opt("icon"), snippet: try f.or("snippet", ""),
            blockId: try f.opt("blockId"), updatedAt: try f.or("updatedAt", ""), pageKind: try f.or("pageKind", .note),
            projectId: try f.opt("projectId")
        )
    }
}

struct ChatSearchResult: Encodable, Equatable, Sendable, Identifiable {
    var id: String
    var title: String = ""
    var icon: String? = nil
    /// 命中的消息（或其附件）的摘录；只命中标题时为空。
    var snippet: String = ""
    var messageId: String? = nil
    /// USER / ASSISTANT。
    var role: String? = nil
    /// 摘录来自附件正文时的文件名。
    var attachmentName: String? = nil
    var projectId: String? = nil
    var titleMatch: Bool = false
    var updatedAt: String = ""
}

extension ChatSearchResult: Decodable {
    init(from decoder: Decoder) throws {
        let f = try DtoFields(decoder)
        self.init(
            id: try f.req("id"), title: try f.or("title", ""), icon: try f.opt("icon"), snippet: try f.or("snippet", ""),
            messageId: try f.opt("messageId"), role: try f.opt("role"), attachmentName: try f.opt("attachmentName"),
            projectId: try f.opt("projectId"), titleMatch: try f.or("titleMatch", false), updatedAt: try f.or("updatedAt", "")
        )
    }
}

struct SearchResponse: Encodable, Equatable, Sendable {
    var query: String = ""
    var notes: [NoteSearchResult] = []
    var chats: [ChatSearchResult] = []
}

extension SearchResponse: Decodable {
    init(from decoder: Decoder) throws {
        let f = try DtoFields(decoder)
        self.init(query: try f.or("query", ""), notes: try f.or("notes", []), chats: try f.or("chats", []))
    }
}

/// 聊天和笔记的横断检索：`GET /api/search?q=&scope=&projectId=&kind=&mode=`（和网页 search-dialog.tsx 同一个接口）。
/// [kind] 是 Notes 的类型筛选（"note" / "slides" / "whiteboard"，nil 是全部类型）；[mode] 是检索的阶段（`.all` 不带 `mode`）。
protocol SearchBackend {
    func search(query: String, scope: SearchScope, projectId: String?, kind: String?, mode: SearchMode) async throws -> SearchResponse
}

extension SearchBackend {
    /// 一次拿到关键词和语义的全部结果（`mode` 不带，和旧版一样）。
    func search(query: String, scope: SearchScope, projectId: String?, kind: String?) async throws -> SearchResponse {
        try await search(query: query, scope: scope, projectId: projectId, kind: kind, mode: .all)
    }
}

final class SearchApi: SearchBackend, @unchecked Sendable {
    private let http: NoteFableHttp

    init(http: NoteFableHttp) {
        self.http = http
    }

    func search(query: String, scope: SearchScope, projectId: String?, kind: String?, mode: SearchMode) async throws -> SearchResponse {
        var path = "/api/search?q=" + ApiUrl.encode(query) + "&scope=" + scope.wire
        if let projectId, !projectId.isEmpty { path += "&projectId=" + ApiUrl.encode(projectId) }
        if let kind, !kind.isEmpty { path += "&kind=" + ApiUrl.encode(kind) }
        if mode != .all { path += "&mode=" + mode.wire }
        return try await http.getJson(path)
    }
}
