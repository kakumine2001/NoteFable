package com.kakumine.notefable.data

import kotlinx.serialization.Serializable
import okhttp3.HttpUrl.Companion.toHttpUrl

/** 检索范围（网页 src/types/search.ts 的 SEARCH_SCOPES）。 */
enum class SearchScope(val wire: String) { All("all"), Chats("chats"), Notes("notes") }

/**
 * 检索的阶段（网页 src/types/search.ts 的 SEARCH_MODES，`mode=`）。[All] 是关键词和语义一起返回（旧版 App 不带 `mode`）；
 * [Keyword] 只返回关键词命中的笔记和聊天（不等嵌入接口）；[Semantic] 只返回意思相近的笔记（chats 是空的）。
 */
enum class SearchMode(val wire: String) { All("all"), Keyword("keyword"), Semantic("semantic") }

/** 结果上限（网页 SEARCH_RESULT_LIMIT）。 */
const val SEARCH_RESULT_LIMIT = 15

/** 做语义检索的检索词最短长度（去掉空白后的字数，网页 SEMANTIC_MIN_QUERY_CHARS）。 */
const val SEMANTIC_MIN_QUERY_CHARS = 2

/**
 * 看了关键词的结果，要不要再请求 `mode=semantic`（网页 wantsSemanticNotes）：只搜聊天、笔记已经满了、检索词太短时不要。
 * 条件和服务端 `mode=all` 一样，所以嵌入接口的调用次数不变。
 */
fun wantsSemanticNotes(scope: SearchScope, query: String, keywordNoteCount: Int): Boolean =
    scope != SearchScope.Chats && keywordNoteCount < SEARCH_RESULT_LIMIT &&
        query.count { !it.isWhitespace() } >= SEMANTIC_MIN_QUERY_CHARS

/** 关键词命中的笔记在前（顺序不变），意思相近的笔记里还没有的接在后面，按上限截断（网页 mergeSemanticNotes）。 */
fun mergeSemanticNotes(keyword: List<NoteSearchResult>, semantic: List<NoteSearchResult>): List<NoteSearchResult> {
    val seen = keyword.mapTo(HashSet()) { it.id }
    return (keyword + semantic.filter { seen.add(it.id) }).take(SEARCH_RESULT_LIMIT)
}

@Serializable
data class NoteSearchResult(
    val id: String,
    val title: String = "",
    val icon: String? = null,
    val snippet: String = "",
    /** 命中的块（笔记是块、白板是元素、幻灯片是页）；只命中标题时为 null。打开时作为编辑器地址的 `reveal` 传给网页。 */
    val blockId: String? = null,
    val updatedAt: String = "",
    /** 页面所属的统一项目 ID（用于搜索结果行显示项目名）。 */
    val projectId: String? = null,
    /** 页面类型（笔记 / 白板 / 幻灯片）。JSON 里的 `kind` 是结果的种类（note / chat），所以叫这个名字；旧服务端不返回，按笔记。 */
    val pageKind: PageKind = PageKind.Note,
)

@Serializable
data class ChatSearchResult(
    val id: String,
    val title: String = "",
    val icon: String? = null,
    /** 命中的消息（或其附件）的摘录；只命中标题时为空。 */
    val snippet: String = "",
    val messageId: String? = null,
    /** USER / ASSISTANT。 */
    val role: String? = null,
    /** 摘录来自附件正文时的文件名。 */
    val attachmentName: String? = null,
    val projectId: String? = null,
    val titleMatch: Boolean = false,
    val updatedAt: String = "",
)

@Serializable
data class SearchResponse(
    val query: String = "",
    val notes: List<NoteSearchResult> = emptyList(),
    val chats: List<ChatSearchResult> = emptyList(),
)

/**
 * 聊天和笔记的横断检索：`GET /api/search?q=&scope=&projectId=&kind=&mode=`（和网页 search-dialog.tsx 同一个接口）。
 * [kind] 是 Notes 的类型筛选（"note" / "slides" / "whiteboard"，null 是全部类型）；[mode] 是检索的阶段（[SearchMode.All] 不带 `mode`）。
 */
fun interface SearchBackend {
    suspend fun search(query: String, scope: SearchScope, projectId: String?, kind: String?, mode: SearchMode): SearchResponse
}

class SearchApi internal constructor(private val http: NoteFableHttp) : SearchBackend {
    override suspend fun search(query: String, scope: SearchScope, projectId: String?, kind: String?, mode: SearchMode): SearchResponse {
        val url = http.absoluteUrl("/api/search").toHttpUrl().newBuilder()
            .addQueryParameter("q", query)
            .addQueryParameter("scope", scope.wire)
            .apply { if (!projectId.isNullOrEmpty()) addQueryParameter("projectId", projectId) }
            .apply { if (!kind.isNullOrEmpty()) addQueryParameter("kind", kind) }
            .apply { if (mode != SearchMode.All) addQueryParameter("mode", mode.wire) }
            .build()
        return http.getJson(url.toString())
    }
}
