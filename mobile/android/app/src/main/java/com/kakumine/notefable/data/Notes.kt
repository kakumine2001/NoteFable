package com.kakumine.notefable.data

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

// 笔记列表、项目（分组）、回收站的服务端 JSON，字段与 src/types/notes.ts 和 src/app/api/pages 一致。
// 笔记正文不在这里：编辑器是网页的 /note-embed，App 只管列表和导航。

/**
 * 页面类型能用的功能（网页 src/lib/page-kinds.ts 的 PageKindFeatures）。表本身只在网页的 PAGE_KIND_FEATURES 里定义，
 * App 从服务端读（[PageKindTable]）。服务端也按同一张表拒绝笔记专用的操作（400，`code: "wrong_page_kind"`）。
 */
@Serializable
data class PageKindFeatures(
    /** 有能编辑它的编辑器；没有的类型 /note-embed 显示只读的占位画面。也是"能不能新建"的开关：分区、新建菜单、检索的类型筛选只出 true 的类型（#168）。 */
    val editor: Boolean = false,
    /** Markdown 导出（GET /api/pages/:id/export）。 */
    val markdownExport: Boolean = false,
    /** 字体、小字号、全宽（页面设置里只影响正文外观的几项）。锁定所有类型都能用。 */
    val typography: Boolean = false,
    /** 公开分享（/s/:token）：只有有公开视图的类型。 */
    val publicShare: Boolean = false,
    /** AI 的编辑提案（propose_note_edit 和应用）。 */
    val aiEdit: Boolean = false,
)

/**
 * 各页面类型能用的功能表（网页 PAGE_KIND_FEATURES）。服务端 `GET /api/pages` 的 `kinds` 一到就换成它（[update]），
 * 之前用安装包的 assets/page-kinds.json（scripts/gen-native-page-kinds.ts 从网页生成，[loadBundled]），两者都没有时只有笔记能用。
 * 所以白板 / 幻灯片的开关在网页部署后三端一起切换，不用重新发 App。表是 Compose 状态，换了以后读它的界面会重组。
 */
object PageKindTable {
    private val NoteFeatures = PageKindFeatures(editor = true, markdownExport = true, typography = true, publicShare = true, aiEdit = true)
    private val Fallback: Map<PageKind, PageKindFeatures> = mapOf(PageKind.Note to NoteFeatures)

    /** 画面上的顺序（网页 PAGE_KIND_ORDER）：笔记、白板、幻灯片。分区、筛选栏、新建卡片和菜单、检索的类型筛选都按它排。 */
    val DisplayOrder: List<PageKind> = listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides)

    private var table by mutableStateOf(Fallback)

    fun features(kind: PageKind): PageKindFeatures = table[kind] ?: if (kind == PageKind.Note) NoteFeatures else PageKindFeatures()

    /** 能新建的类型（网页 creatablePageKinds）：[DisplayOrder] 里 editor 为 true 的；笔记总能新建。 */
    val creatable: List<PageKind> get() = DisplayOrder.filter { it == PageKind.Note || features(it).editor }

    /** 服务端的 `kinds`（`{ "note": { editor, … }, … }`）。不是对象、读不出来就不动；不认识的类型忽略，没列出的类型什么都不能用。 */
    fun update(kinds: JsonElement?) {
        val parsed = parse(kinds) ?: return
        if (parsed != table) table = parsed
    }

    /** 安装包里的 assets/page-kinds.json（读不出来时保持只有笔记）。 */
    fun loadBundled(json: String) = update(runCatching { NoteFableJson.parseToJsonElement(json) }.getOrNull())

    internal fun parse(kinds: JsonElement?): Map<PageKind, PageKindFeatures>? {
        val obj = kinds as? JsonObject ?: return null
        val result = HashMap<PageKind, PageKindFeatures>()
        for ((wire, value) in obj) {
            val kind = PageKind.entries.firstOrNull { it.wire == wire } ?: continue
            val features = runCatching { NoteFableJson.decodeFromJsonElement(PageKindFeatures.serializer(), value) }.getOrNull() ?: continue
            result[kind] = features
        }
        // 笔记一直能用（服务端的表也是这样）：读到的表里缺了也不让笔记消失。
        if (PageKind.Note !in result) result[PageKind.Note] = NoteFeatures
        return result
    }

    /** 单元测试用：回到只有笔记的表。 */
    internal fun reset() { table = Fallback }
}

/**
 * 工作区页面的类型（网页 PAGE_KINDS）：笔记、白板、幻灯片，建好后不会变。JSON 里是小写的 "note" / "whiteboard" / "slides"；
 * 旧服务端没有这个字段，null 和不认识的值也都按笔记（网页 pageKindOf）。
 */
@Serializable(with = PageKindSerializer::class)
enum class PageKind(val wire: String) {
    Note("note"),
    Whiteboard("whiteboard"),
    Slides("slides");

    /** 这个类型能用的功能（[PageKindTable]，服务端的表）。 */
    val features: PageKindFeatures get() = PageKindTable.features(this)

    /** 白板和幻灯片：正文不是 BlockNote，另存在 NoteCanvas（网页 isCanvasKind）。 */
    val isCanvas: Boolean get() = this != Note

    companion object {
        fun of(value: String?): PageKind = entries.firstOrNull { it.wire == value } ?: Note
    }
}

/** 读到不是字符串（数字、对象）或不认识的类型时按笔记，不让整个列表因为一个字段读不出来。 */
internal object PageKindSerializer : KSerializer<PageKind> {
    override val descriptor: SerialDescriptor = PrimitiveSerialDescriptor("com.kakumine.notefable.data.PageKind", PrimitiveKind.STRING)

    override fun serialize(encoder: Encoder, value: PageKind) = encoder.encodeString(value.wire)

    override fun deserialize(decoder: Decoder): PageKind =
        if (decoder is JsonDecoder) PageKind.of((decoder.decodeJsonElement() as? JsonPrimitive)?.takeIf { it.isString }?.content)
        else PageKind.of(decoder.decodeString())
}

@Serializable
data class NotePageSummary(
    val id: String,
    val title: String = "",
    val icon: String? = null,
    val cover: String? = null,
    val coverPosition: Int? = null,
    val version: Int = 0,
    /** 所属项目；null 是无项目。子页面和最上层的祖先在同一个项目。 */
    val groupId: String? = null,
    /** 统一项目 ID（服务端 Phase 1 与 groupId 同值，优先读它）。 */
    val projectId: String? = null,
    val position: Int = 0,
    val createdAt: String = "",
    val updatedAt: String = "",
    /** 父页面（Notion 的子页面）；null 是最上层。父页面不在列表里（回收站等）时当最上层显示。 */
    val parentId: String? = null,
    /** 加入收藏的时刻（ISO）；null 是没收藏。 */
    val favoritedAt: String? = null,
    /** 页面的显示设置（网页上部栏的"…"）。和正文的 version 分开保存。 */
    val fullWidth: Boolean = false,
    val smallText: Boolean = false,
    /** "default" / "serif" / "mono" */
    val font: String = "default",
    /** 锁定：编辑器只读（界面上的防误改，不是权限）。 */
    val locked: Boolean = false,
    /** 公开分享状态（用于顶栏分享按钮高亮）。 */
    val shareEnabled: Boolean = false,
    val shareExpiresAt: String? = null,
    /** 页面类型（笔记 / 白板 / 幻灯片）。旧服务端不返回，按笔记。 */
    val kind: PageKind = PageKind.Note,
    /** AI 最后一次写这一页内容的时刻（ISO）；null 是 AI 没写过。有值时页面的"…"菜单多一项"报告 AI 内容"。 */
    val aiUpdatedAt: String? = null,
) {
    /** 规范化的所属项目 ID（兼容新旧字段）。 */
    val resolvedProjectId: String? get() = projectId ?: groupId

    /** 同时更新 projectId 与 groupId，确保本地状态一致。 */
    fun withProject(id: String?): NotePageSummary = copy(groupId = id, projectId = id)
}

fun NotePageSummary.isShared(nowMillis: Long = System.currentTimeMillis()): Boolean {
    if (!shareEnabled) return false
    val expires = shareExpiresAt ?: return true
    val parsed = runCatching { java.time.Instant.parse(expires).toEpochMilli() }.getOrNull() ?: return false
    return parsed > nowMillis
}

@Serializable
data class NoteShareAncestor(
    val id: String,
    val title: String = "",
    val icon: String? = null,
    val token: String,
    val url: String,
    val expiresAt: String? = null,
)

@Serializable
data class NoteShareState(
    val enabled: Boolean = false,
    val active: Boolean = false,
    val expired: Boolean = false,
    val token: String? = null,
    val url: String? = null,
    val includeSubpages: Boolean = true,
    val expiresAt: String? = null,
    val excludeFromParent: Boolean = false,
    val hasParent: Boolean = false,
    val inheritedFrom: NoteShareAncestor? = null,
    val inheritedUrl: String? = null,
)

data class NoteSharePatch(
    val enabled: Boolean? = null,
    val includeSubpages: Boolean? = null,
    val setExpiresAt: Boolean = false,
    val expiresAt: String? = null,
    val excludeFromParent: Boolean? = null,
)

@Serializable
internal data class ShareStateResponse(val share: NoteShareState, val page: NotePageSummary? = null)

data class ShareUpdateResult(val share: NoteShareState, val page: NotePageSummary?)

/** 页面设置的改动（PUT /api/pages/:id/settings 只改送去的项）。 */
data class NotePageSettings(val fullWidth: Boolean? = null, val smallText: Boolean? = null, val font: String? = null, val locked: Boolean? = null)

/** POST /api/pages/:id/duplicate：复制后的最上层页面、所有复制件、全部笔记的新 position。 */
data class DuplicateResult(val page: NotePageSummary, val pages: List<NotePageSummary>, val order: List<NoteOrderUpdate>)

/** GET /api/pages/:id/export：一篇笔记的 Markdown 文件（"# 标题 + 正文"），和 /api/sessions/:id/export 同一形状。 */
@Serializable
data class ExportedNote(val fileName: String = "", val markdown: String = "")

/** POST /api/pages/import 的一个文件：文件名（没有一级标题时去掉扩展名当标题）和全文。 */
@Serializable
data class ImportMarkdownFile(val name: String, val markdown: String)

@Serializable
data class NoteGroupSummary(val id: String, val name: String, val position: Int = 0)

/** [kinds] 是各类型能用的功能表（网页 PAGE_KIND_FEATURES，交给 [PageKindTable.update]）；旧服务端没有。 */
@Serializable
data class NotesList(val pages: List<NotePageSummary> = emptyList(), val groups: List<NoteGroupSummary> = emptyList(), val kinds: JsonElement? = null)

/** deletedAt 是移进回收站的时刻，purgeAt 是不能再恢复、会被永久删除的时刻（ISO 字符串）。 */
@Serializable
data class NoteTrashItem(
    val id: String, val title: String = "", val icon: String? = null, val deletedAt: String, val purgeAt: String,
    val kind: PageKind = PageKind.Note,
)

/**
 * `POST /api/pages/reorder` 返回的新顺序（`{items:[{id, position, groupId?}]}`）。只有被移动的那一篇带 groupId
 * （跨项目拖动时服务端顺便改它的项目），null 也是有效值（移出项目），所以用 [movedGroup] 记字段在不在。
 */
data class NoteOrderUpdate(
    val id: String, val position: Int, val groupId: String? = null, val movedGroup: Boolean = false,
    /** 被拖的那一篇变成目标的兄弟，也带回新的 parentId（null 也是有效值：最上层）。 */
    val parentId: String? = null, val movedParent: Boolean = false,
) {
    companion object {
        fun parse(response: JsonObject): List<NoteOrderUpdate> {
            val items = response["items"] as? kotlinx.serialization.json.JsonArray ?: return emptyList()
            return items.mapNotNull { element ->
                val item = element as? JsonObject ?: return@mapNotNull null
                val id = (item["id"] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content ?: return@mapNotNull null
                val position = (item["position"] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { !it.isString }
                    ?.content?.toIntOrNull() ?: return@mapNotNull null
                val moved = "groupId" in item
                val groupId = if (moved) (item["groupId"] as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull else null
                val reparented = "parentId" in item
                val parentId = if (reparented) (item["parentId"] as? kotlinx.serialization.json.JsonPrimitive)?.contentOrNull else null
                NoteOrderUpdate(id, position, groupId, moved, parentId, reparented)
            }
        }
    }
}

@Serializable
internal data class PageResponse(val page: NotePageSummary)

/** 复原（一起移进回收站的子页面也回来）、移到别的页面之下：page 是这一篇，pages 是全部受影响的页面。 */
@Serializable
internal data class PagesResponse(val page: NotePageSummary? = null, val pages: List<NotePageSummary> = emptyList())

/** 移进回收站、移进项目：ids 是一起被移动的页面（含子页面）。 */
@Serializable
internal data class IdsResponse(val ids: List<String> = emptyList())

@Serializable
internal data class GroupResponse(val group: NoteGroupSummary)

@Serializable
internal data class TrashResponse(val pages: List<NoteTrashItem> = emptyList())

/** 笔记相关的服务端能力。拆成接口是为了单元测试时换成假实现。 */
interface NotesBackend {
    suspend fun notes(): NotesList

    /**
     * 和网页的新建一样，建一篇空白的 Untitled 页面（[kind]：笔记，或空的白板 / 幻灯片）。[parentId] 指定时建在那一篇里面（子页面，项目随父页面），
     * 否则建在 [groupId] 项目的最上层（null 是不进项目）。
     */
    suspend fun createNote(parentId: String? = null, kind: PageKind = PageKind.Note, groupId: String? = null): NotePageSummary

    /** 移到回收站（服务端只记 deletedAt，30 天内可恢复），子页面一起移进去。返回所有被移进去的 id（含这一篇）。 */
    suspend fun trashNote(id: String): List<String>

    /** 移进项目（null 是移出），同时脱离父页面；返回一起移动的 id（含子页面）。 */
    suspend fun moveNote(id: String, groupId: String?): List<String>

    /** 移到另一页面之下（null 回到最上层）；返回被移动的页面（含子页面）的新状态。 */
    suspend fun moveToPage(id: String, parentId: String?): List<NotePageSummary>

    suspend fun setFavorite(id: String, favorite: Boolean): NotePageSummary
    suspend fun updateSettings(id: String, settings: NotePageSettings): NotePageSummary
    suspend fun getShare(id: String): NoteShareState = error("unused")
    suspend fun updateShare(id: String, patch: NoteSharePatch): ShareUpdateResult = error("unused")

    /** 复制这一篇和子页面（网页"Duplicate"）。 */
    suspend fun duplicate(id: String): DuplicateResult

    /** 拖动排序：把 [id] 放到 [targetId] 的前 / 后（网页 ReorderRequest）。目标在别的项目里时也一起移过去。 */
    suspend fun reorderNote(id: String, targetId: String, after: Boolean): List<NoteOrderUpdate>
    suspend fun createGroup(name: String): NoteGroupSummary
    suspend fun renameGroup(id: String, name: String): NoteGroupSummary
    suspend fun deleteGroup(id: String)
    suspend fun renameNote(id: String, title: String, version: Int): NoteIconWrite = error("unused")

    suspend fun trash(): List<NoteTrashItem>
    /** 复原；一起移进回收站的子页面也回来。返回所有复原的页面（第一篇是这一篇）。 */
    suspend fun restoreNote(id: String): List<NotePageSummary>
    /** 永久删除；回收站里它的子页面也一起删。返回删掉的 id（另一时刻移进去、单独列着的子页面也在里面）。 */
    suspend fun deleteForever(id: String): List<String>

    /** 清空回收站；[before] 是确认时看到的最新一条的 deletedAt，确认后别处新扔的不会被删。 */
    suspend fun emptyTrash(before: String)

    /** 导出一篇笔记的 Markdown（`GET /api/pages/:id/export`，读的是已保存的内容）。 */
    suspend fun exportNote(id: String): ExportedNote

    /**
     * 把 Markdown 文件导入成笔记（`POST /api/pages/import`，每个文件一篇，放在最上层），返回新建的笔记。
     * [groupId] 是放进哪个项目，null 表示不进项目；不是自己的项目时服务端回 404。
     */
    suspend fun importMarkdown(files: List<ImportMarkdownFile>, groupId: String? = null): List<NotePageSummary>

    /**
     * 网页"仅编辑器"页面的地址（`/note-embed?page=…&lang=…&model=…&reasoning=…&theme=…&reveal=…`）。
     * [model] / [reasoning] 是 App 里选的模型和推理强度，编辑器里的 AI 助手用它们（网页按服务端的模型列表核对）。
     * [theme] 是 App 现在实际的外观（`light` / `dark`），网页第一帧就按它画（src/lib/theme.ts 的 THEME_INIT_SCRIPT）。
     * [reveal] 是检索命中的块（笔记的块、白板的元素）：网页读好页面后滚动 / 缩放到它（src/components/note-embed.tsx）。
     */
    fun noteEmbedUrl(
        pageId: String, lang: String?, model: String? = null, reasoning: String? = null, theme: String? = null, reveal: String? = null,
    ): String
}

/**
 * 笔记图标：表情一个，或者和封面同样形式的上传图片（`upload:page-covers/<所有者>/<UUID>.<扩展名>`，网页 src/lib/note-icon.ts）。
 * 图片返回要读的相对路径（带登录 Cookie、服务端核对归属的 `/api/pages/covers?key=`），表情返回 null。
 */
object NoteIcons {
    private val upload = Regex("^upload:(page-covers/[a-z0-9]{1,64}/[0-9a-f-]{36}\\.(?:jpg|png|webp|gif))$")

    fun imagePath(icon: String?): String? {
        val path = icon?.let { upload.matchEntire(it)?.groupValues?.get(1) } ?: return null
        return "/api/pages/covers?key=" + java.net.URLEncoder.encode(path, "UTF-8")
    }

    /** 只能用文字的地方（标题前缀等）：图片图标不显示。 */
    fun text(icon: String?): String? = icon?.takeIf { imagePath(it) == null }
}

/**
 * 笔记封面（网页 src/lib/note-document.ts 的 NOTE_COVERS 和 uploadedCoverPath）：
 * 12 种预设渐变 / 纯色，或上传到 `/api/pages/covers?key=` 的图片。
 */
object NoteCovers {
    data class Preset(val startArgb: Long, val endArgb: Long)

    val presets: Map<String, Preset> = mapOf(
        "gradient-sunset" to Preset(0xFFF6D365, 0xFFFDA085),
        "gradient-peach" to Preset(0xFFFFECD2, 0xFFFCB69F),
        "gradient-mint" to Preset(0xFFD4FC79, 0xFF96E6A1),
        "gradient-ocean" to Preset(0xFF89F7FE, 0xFF66A6FF),
        "gradient-lavender" to Preset(0xFFE0C3FC, 0xFF8EC5FC),
        "gradient-night" to Preset(0xFF30CFD0, 0xFF330867),
        "solid-red" to Preset(0xFFE16259, 0xFFE16259),
        "solid-yellow" to Preset(0xFFDFAB01, 0xFFDFAB01),
        "solid-green" to Preset(0xFF4DAB9A, 0xFF4DAB9A),
        "solid-blue" to Preset(0xFF529CCA, 0xFF529CCA),
        "solid-purple" to Preset(0xFF9A6DD7, 0xFF9A6DD7),
        "solid-beige" to Preset(0xFFE9E5E3, 0xFFE9E5E3),
    )

    fun preset(cover: String?): Preset? = cover?.let(presets::get)

    fun imagePath(cover: String?): String? = NoteIcons.imagePath(cover)
}

/** 回收站里保留的天数，与 src/types/notes.ts 的 TRASH_RETENTION_DAYS 相同。 */
const val TRASH_RETENTION_DAYS = 30

/**
 * 网页编辑器（/note-embed）经 `window.NoteFableNative.postMessage(json)` 发来的消息。
 * 约定见 src/lib/native-bridge.ts 和 docs/architecture/android-native.md；两边要一起改。
 */
sealed interface EmbedMessage {
    /** [kind]：网页读到的页面类型；旧网页不发时是 null（这时不改 App 这边已知的类型）。[version]：打开时的页面版本号。 */
    data class Ready(val id: String, val title: String, val icon: String?, val kind: PageKind? = null, val version: Int? = null) : EmbedMessage
    data class Meta(val title: String, val icon: String?, val version: Int? = null) : EmbedMessage
    data class SaveState(val state: String) : EmbedMessage
    data class Missing(val id: String? = null) : EmbedMessage
    data object Trashed : EmbedMessage
    /** 笔记里的页面提及被点了：打开那一页（和回答里的笔记链接一样走 openNoteFromLink）。 */
    data class OpenPage(val id: String) : EmbedMessage
    /**
     * 笔记下方反向链接里的聊天被点了：打开那段聊天（和搜索结果一样走 openChatLink），[messageId] 是附上这篇笔记的发言（有就滚到那里）。
     * 只有声明了 `canOpenChat()` 的 App 才会收到。
     */
    data class OpenChat(val id: String, val messageId: String? = null) : EmbedMessage
    /** 网页那边新建了页面（笔记 AI 面板的「画成图」画好的白板）：刷新笔记列表。 */
    data object PagesChanged : EmbedMessage
    /** [kept]：没保存成功，但草稿已存在 WebView 里、之后会重试（不是冲突）。这时可以先离开。 */
    data class Flushed(val requestId: String, val ok: Boolean, val kept: Boolean = false) : EmbedMessage
    /**
     * 笔记里的图片、文件、封面或图标因为文件存储空间不够上传失败（[used] / [limit] 是字节）。App 在编辑器上方显示
     * 和聊天一样的提示（登录 / 升级）。只有声明了 `canShowStorageLimit()` 的 App 才会收到。
     */
    data class StorageLimit(val tier: String, val used: Long, val limit: Long) : EmbedMessage
    /**
     * 笔记编辑器里的 AI 面板或幻灯片生图撞到使用次数上限（429 usage_limit）。App 在编辑器上方显示和聊天一样的提示（登录 / 升级）。
     * 只有声明了 `canShowUsageLimit()` 的 App 才会收到。[pageId] 是发生上限的源页面 ID（用于过滤切页后晚到的旧页面响应）。
     */
    data class UsageLimit(val tier: String, val kind: String, val pageId: String? = null) : EmbedMessage
    /**
     * 幻灯片的放映：[state] 是 start（App 横屏、全屏、屏幕常亮）、slide（换了页，[index] 从 0 开始，[count] 是总页数）、end（恢复）。
     * 只有声明了 `canPresent()` 的 App 才会收到。
     */
    data class Presentation(val state: String, val index: Int, val count: Int) : EmbedMessage
    /** 白板正在用画图的工具（手掌 / 平移以外的都算）：这期间 App 让开屏幕两侧的系统返回手势。 */
    data class Drawing(val active: Boolean) : EmbedMessage
    /** 笔记移动端长按块拖动排序（start: 抓起触感 + 让开边缘返回，move: 跨落点轻触感，end: 结束）。 */
    data class BlockDrag(val state: String) : EmbedMessage
    /** 页面内查找（`window.notefableEmbed.find`）的结果：[query] 是网页正在找的词，[count] 是匹配数，[index] 是当前这一处（从 0 起，没有是 -1）。 */
    data class Find(val query: String, val count: Int, val index: Int) : EmbedMessage
    /**
     * AI 生成幻灯片的向导（#150，网页 SlidesWizardHost）出现（[open]）或消失。[busy]：消失时还有生成没完成（WebView 多留一会儿）。
     * 只有声明了 `canShowSlidesWizard()` 的 App 才会收到。
     */
    data class SlidesWizard(val open: Boolean, val busy: Boolean = false) : EmbedMessage
    /**
     * PowerPoint（.pptx）导入窗口（#154，网页 PptxImportHost）出现（[open]）或消失。
     * 只有声明了 `canShowPptxImport()` 的 App 才会收到。
     */
    data class PptxImport(val open: Boolean) : EmbedMessage
    /** 网页现在正在做幻灯片的笔记（页面加载时和每次变化时发）：这些笔记的"…"里「生成幻灯片」显示生成中（网页菜单同）。 */
    data class SlidesJobs(val pageIds: Set<String>) : EmbedMessage
    /** 统一「用 AI 生成」面板（笔记 / 白板 / 幻灯片，网页 AiGenerateHost）出现（[open]）或消失。[busy]：关闭时后台仍在生成。 */
    data class AiGenerate(val open: Boolean, val busy: Boolean = false) : EmbedMessage
    /** 网页已接手这次打开时的草稿；与面板是否可见、是否生成成功无关。 */
    data class AiGenerateReady(val openId: String) : EmbedMessage
    /**
     * 笔记编辑器现在的编辑状态（原生编辑栏据此显示，见 [EditBarState]）。变了就发。只有声明了 `canShowEditBar()` 的 App 才会收到。
     */
    data class EditState(val state: EditBarState) : EmbedMessage
    /** `edit({action:"menus"})` 的回复：编辑栏各菜单的内容（当前显示语言）。 */
    data class EditMenus(val menus: EditBarMenus) : EmbedMessage

    // 网页导出的文件（白板的 PNG / SVG / PDF，幻灯片的 PDF / PNG / PPTX）分块交给 App 保存（src/lib/export-file.ts）：
    // fileStart → fileChunk（[FileChunk.data] 是 base64，原始字节最多 512 KiB，[FileChunk.index] 从 0 起按顺序）×n → fileEnd；
    // 中途放弃是 fileAbort。只有声明了 `canSaveFile()` 的 App 才会收到；由 [ExportFileAssembler] 拼成临时文件。
    /** [size] 是整个文件的字节数。 */
    data class FileStart(val id: String, val name: String, val mime: String, val size: Long) : EmbedMessage
    data class FileChunk(val id: String, val index: Int, val data: String) : EmbedMessage
    data class FileEnd(val id: String) : EmbedMessage
    data class FileAbort(val id: String) : EmbedMessage

    companion object {
        /** 不认识或格式不对的消息返回 null（网页先加了新消息类型也不会让 App 出错）。 */
        fun parse(json: String): EmbedMessage? = runCatching {
            val obj = NoteFableJson.parseToJsonElement(json).jsonObject
            fun JsonObject.str(key: String) = this[key]?.takeIf { it !is kotlinx.serialization.json.JsonNull }?.jsonPrimitive?.contentOrNull
            // 下面几个只认对应的 JSON 类型（字符串的 "true"、"3" 不算布尔值和数字）。
            fun JsonObject.text(key: String) = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
            fun JsonObject.number(key: String) = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
            fun JsonObject.flag(key: String) = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
            fun JsonObject.fileId() = text("id")?.takeIf { it.isNotBlank() }
            when (obj.str("type")) {
                "ready" -> {
                    val page = obj["page"]?.jsonObject ?: return@runCatching null
                    val kind = (page["kind"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.let(PageKind::of)
                    val version = page.number("version")?.takeIf { it in 0..Int.MAX_VALUE }?.toInt()
                    Ready(page.str("id") ?: return@runCatching null, page.str("title").orEmpty(), page.str("icon"), kind, version)
                }
                "meta" -> Meta(obj.str("title").orEmpty(), obj.str("icon"), obj.number("version")?.takeIf { it in 0..Int.MAX_VALUE }?.toInt())
                "saveState" -> SaveState(obj.str("state") ?: return@runCatching null)
                "missing" -> Missing(obj.str("id")?.takeIf { it.isNotBlank() })
                "trashed" -> Trashed
                "openPage" -> OpenPage(obj.str("id")?.takeIf { it.isNotBlank() } ?: return@runCatching null)
                "openChat" -> OpenChat(
                    obj.text("id")?.takeIf { it.isNotBlank() } ?: return@runCatching null,
                    obj.text("messageId")?.takeIf { it.isNotBlank() },
                )
                "pagesChanged" -> PagesChanged
                "storageLimit" -> StorageLimit(
                    obj.str("tier") ?: return@runCatching null,
                    obj["used"]?.jsonPrimitive?.longOrNull ?: return@runCatching null,
                    obj["limit"]?.jsonPrimitive?.longOrNull ?: return@runCatching null,
                )
                "usageLimit" -> UsageLimit(
                    obj.text("tier")?.takeIf { it == "guest" || it == "member" || it == "pro" } ?: return@runCatching null,
                    obj.text("kind")?.takeIf { it == "chat" || it == "image" } ?: return@runCatching null,
                    obj.text("pageId")?.takeIf { it.isNotBlank() },
                )
                "presentation" -> Presentation(
                    obj.str("state")?.takeIf { it == "start" || it == "slide" || it == "end" } ?: return@runCatching null,
                    obj["index"]?.jsonPrimitive?.intOrNull ?: 0,
                    obj["count"]?.jsonPrimitive?.intOrNull ?: 0,
                )
                "flushed" -> Flushed(
                    obj.str("requestId").orEmpty(),
                    obj["ok"]?.jsonPrimitive?.booleanOrNull == true,
                    obj["kept"]?.jsonPrimitive?.booleanOrNull == true,
                )
                "drawing" -> Drawing(obj.flag("active") ?: return@runCatching null)
                "blockDrag" -> {
                    val state = obj.text("state")
                    if (state == "start" || state == "move" || state == "end") BlockDrag(state) else return@runCatching null
                }
                "find" -> {
                    val query = obj.text("query") ?: return@runCatching null
                    val count = obj["count"]?.jsonPrimitive?.intOrNull?.takeIf { it >= 0 } ?: return@runCatching null
                    val index = obj["index"]?.jsonPrimitive?.intOrNull?.takeIf { it >= -1 && it < maxOf(count, 1) } ?: return@runCatching null
                    Find(query, count, if (count == 0) -1 else index)
                }
                "slidesWizard" -> when (obj.text("state")) {
                    "open" -> SlidesWizard(open = true)
                    "closed" -> SlidesWizard(open = false, busy = obj.flag("busy") == true)
                    else -> null
                }
                "pptxImport" -> when (obj.text("state")) {
                    "open" -> PptxImport(open = true)
                    "closed" -> PptxImport(open = false)
                    else -> null
                }
                "slidesJobs" -> SlidesJobs(
                    (obj["pageIds"] as? JsonArray ?: return@runCatching null)
                        .mapNotNull { item -> (item as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() } }
                        .toSet(),
                )
                "aiGenerate" -> when (obj.text("state")) {
                    "open" -> AiGenerate(open = true)
                    "closed" -> AiGenerate(open = false, busy = obj.flag("busy") == true)
                    else -> null
                }
                "aiGenerateReady" -> obj.text("openId")?.takeIf(AI_GENERATE_OPEN_ID::matches)?.let(::AiGenerateReady)
                "editState" -> EditState(EditBarState.parse(obj))
                "editMenus" -> EditMenus(EditBarMenus.parse(obj))
                "fileStart" -> FileStart(
                    obj.fileId() ?: return@runCatching null,
                    obj.text("name") ?: return@runCatching null,
                    obj.text("mime") ?: return@runCatching null,
                    obj.number("size")?.takeIf { it >= 0 } ?: return@runCatching null,
                )
                "fileChunk" -> FileChunk(
                    obj.fileId() ?: return@runCatching null,
                    obj.number("index")?.takeIf { it >= 0 && it <= Int.MAX_VALUE }?.toInt() ?: return@runCatching null,
                    obj.text("data") ?: return@runCatching null,
                )
                "fileEnd" -> FileEnd(obj.fileId() ?: return@runCatching null)
                "fileAbort" -> FileAbort(obj.fileId() ?: return@runCatching null)
                else -> null
            }
        }.getOrNull()
    }
}

/**
 * AI 生成幻灯片向导的入口，即 `window.notefableEmbed.slidesWizard({ action: "open", source })` 的 source
 * （src/lib/native-bridge.ts 的 parseSlidesWizardRequest）。聊天固定用这段对话；笔记固定带这一篇（向导里可以再加）；
 * 「新建」的一句话主题或自己选笔记。
 */
sealed interface SlidesWizardSource {
    /** 「新建幻灯片」处的「用 AI 生成」。[groupId] / [parentId] 是项目 / 页面行的"+"：整套建在那里。 */
    data class New(val groupId: String? = null, val parentId: String? = null) : SlidesWizardSource
    data class Note(val pageId: String) : SlidesWizardSource
    data class Chat(val sessionId: String) : SlidesWizardSource
}

/**
 * PowerPoint（.pptx）导入的目标位置，即 `window.notefableEmbed.pptxImport({ action: "open", groupId?, parentId? })`
 * （src/lib/native-bridge.ts 的 parsePptxImportRequest）。[groupId] 是项目，[parentId] 是父页面（均为 null 时建在幻灯片分区）。
 */
data class PptxImportTarget(val groupId: String? = null, val parentId: String? = null)

internal val AI_GENERATE_OPEN_ID = Regex("[A-Za-z0-9_-]{8,64}")

/** 网页还没接手草稿时用来恢复输入，永远不带自动生成指令。 */
data class AiGenerateFallback(val kind: PageKind?, val prompt: String?)

/** 统一「用 AI 生成」面板的 open 参数。[openId] 标识一次原生打开，恢复时只带位置和待确认的 [fallback]。 */
data class AiGenerateTarget(
    val kind: PageKind? = null,
    val groupId: String? = null,
    val parentId: String? = null,
    val prompt: String? = null,
    val autoStart: Boolean = false,
    val openId: String? = null,
    val fallback: AiGenerateFallback? = null,
)

/** 只需要知道成功与否的接口（`{ ok: true }` 之类），内容不用。 */
@Serializable
internal class JsonObjectResponse
