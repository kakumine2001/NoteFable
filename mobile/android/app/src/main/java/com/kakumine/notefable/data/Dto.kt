package com.kakumine.notefable.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

// 服务端 JSON 的形状。字段与 src/app/api 保持一致；未知字段一律忽略，网页端加字段不会让 App 崩溃。
val NoteFableJson = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    explicitNulls = false
}

@Serializable
data class SessionSummary(
    val id: String,
    val title: String,
    val icon: String? = null,
    val pinned: Boolean = false,
    val position: Int = 0,
    val projectId: String? = null,
    val updatedAt: String = "",
)

@Serializable
data class SessionsResponse(val sessions: List<SessionSummary> = emptyList())

@Serializable
data class AttachmentDto(
    val id: String,
    val filename: String = "",
    val mimeType: String = "",
    val size: Long = 0,
    val dataUrl: String? = null,
)

@Serializable
data class GeneratedImageDto(
    val id: String,
    val dataUrl: String,
    val mimeType: String = "image/png",
    val modelLabel: String? = null,
)

/** 同一位置的其它版本（编辑过的提问、重新生成的回答）里，这条是第几个，以及前后版本的消息 ID（网页 MessageVersions）。 */
@Serializable
data class MessageVersions(val index: Int, val total: Int, val prevId: String? = null, val nextId: String? = null)

@Serializable
data class MessageDto(
    val id: String,
    val role: String,
    val content: String = "",
    val model: String? = null,
    val reasoningEffort: String? = null,
    val thinkingMs: Long? = null,
    val createdAt: String = "",
    val attachments: List<AttachmentDto> = emptyList(),
    val generatedImages: List<GeneratedImageDto> = emptyList(),
    // activity / proposals 保留原始 JSON，由 Activity.parseStored / parseStoredProposals 逐项校验后再用（坏的丢掉）。
    val activity: JsonElement? = null,
    val proposals: JsonElement? = null,
    /** 用户给这条提问添加的笔记（网页 Message.pages）。标题和图标每次读历史都从笔记取；回收站里的不返回。 */
    val pages: List<ChatProjectNote> = emptyList(),
    /** 有别的版本时才有；只有一个版本时为空。 */
    val versions: MessageVersions? = null,
    val savedPageId: String? = null,
)

@Serializable
data class MessagesResponse(val messages: List<MessageDto> = emptyList())

/** 仅 /api/models 明确提供时可选。这个 ID 表示交给服务端选择，不是回答模型。 */
const val AUTO_MODEL_ID = "auto"

@Serializable
data class ModelInfo(
    val id: String,
    val label: String,
    val provider: String = "",
    val supportsImageInput: Boolean = false,
    val supportsWebSearch: Boolean = false,
    val reasoningEfforts: List<String> = emptyList(),
    val defaultReasoning: String = "medium",
) {
    val isAuto: Boolean get() = id == AUTO_MODEL_ID && provider == "auto"
}

@Serializable
data class ModelsResponse(
    val defaultModel: String,
    val models: List<ModelInfo> = emptyList(),
    val autoModel: ModelInfo? = null,
)

// 错误响应。429 的使用上限还带 code / tier / kind（src/lib/usage-limits.ts）；
// 413 的容量上限（code = "storage_limit"）带 tier / used / limit（字节，src/lib/stored-files.ts）。
@Serializable
data class ApiError(
    val error: String? = null,
    val code: String? = null,
    val tier: String? = null,
    val kind: String? = null,
    val used: Long? = null,
    val limit: Long? = null,
    val turnStored: Boolean? = null,
)

// POST /api/uploads：每个文件一张上传凭证（ticket）和存放路径；mode 是 "blob"（线上）或 "local"（本机开发）。
@Serializable
data class UploadSlot(val path: String, val ticket: String)

@Serializable
data class UploadPlan(val uploads: List<UploadSlot> = emptyList(), val mode: String = "blob")

@Serializable
data class ClientTokenResponse(val clientToken: String)

// POST /api/images 的结果：只在图片完成后返回一次。
@Serializable
data class GeneratedImagePayload(val dataUrl: String = "", val mimeType: String = "image/png", val id: String? = null, val modelLabel: String? = null)

@Serializable
data class ImageResult(val sessionId: String? = null, val image: GeneratedImagePayload? = null, val error: String? = null)

// GET /api/account（src/app/api/account/route.ts）。configured=false 表示服务端没开 Google 登录，不显示登录入口。
@Serializable
data class AccountUser(
    val name: String? = null,
    val googleName: String? = null,
    val email: String? = null,
    val image: String? = null,
    val displayName: String? = null,
    val icon: String? = null,
    val avatarUrl: String? = null,
    /**
     * 设置里选的界面语言（en / zh / zh-Hant / ja）。JSON 里是 null＝自动检测（按环境语言显示）；
     * 没有这个字段＝服务端没读到用户行、不知道（[LOCALE_UNKNOWN]），这时不用本机的选择覆盖账号（网页 AccountUser.locale）。
     */
    val locale: String? = LOCALE_UNKNOWN,
)

/** [AccountUser.locale] 不知道（服务端没返回这个字段）。 */
const val LOCALE_UNKNOWN = "?"

@Serializable
data class AccountResponse(
    val configured: Boolean = false,
    val user: AccountUser? = null,
    val googleClientId: String? = null,
    /** 服务端开了哪些登录方式（登录窗口只列这些）。旧服务端不返回：按网页的规则，Google 缺省算开、邮箱缺省算关。 */
    val google: Boolean? = null,
    val email: Boolean? = null,
    /** 和 AppIconResponse.account 相同的不透明键。 */
    val userId: String? = null,
)

@Serializable
data class ProfileResponse(val user: AccountUser? = null)

@Serializable
data class NonceResponse(val nonce: String)

@Serializable
data class CsrfResponse(val csrfToken: String)

// ---- 聊天项目（侧栏的 Projects，src/app/api/chat-projects；类型见 src/types/chat.ts） ----

/** 侧栏列表、新建和保存的返回值。noteCount 只数没进回收站的参考笔记；pageCount 是项目内页面数；knowledgeCount 是去重后的总知识数（文件+项目内页面+外部引用页面）。 */
@Serializable
data class ChatProjectSummary(
    val id: String,
    val name: String,
    val description: String? = null,
    val icon: String? = null,
    val color: String? = null,
    val pinned: Boolean = false,
    val position: Int = 0,
    val noteCount: Int = 0,
    val pageCount: Int = 0,
    val fileCount: Int = 0,
    val knowledgeCount: Int? = null,
    val hasInstructions: Boolean = false,
    val updatedAt: String = "",
) {
    /** 去重后的项目知识数量（兼容旧服务端未返回 knowledgeCount 时的保守回退，避免项目内且显式链接的页面被重复计数）。 */
    val resolvedKnowledgeCount: Int
        get() = knowledgeCount ?: (fileCount + maxOf(pageCount, noteCount))
}

@Serializable
data class ProjectOrderUpdate(
    val id: String,
    val position: Int,
    val pinned: Boolean? = null,
)

@Serializable
data class ProjectReorderResponse(val items: List<ProjectOrderUpdate> = emptyList())

@Serializable
data class ChatProjectsResponse(val projects: List<ChatProjectSummary> = emptyList())

@Serializable
data class ChatProjectResponse(val project: ChatProjectSummary)

@Serializable
data class ChatProjectFileSummary(
    val id: String,
    val filename: String = "",
    val mimeType: String = "",
    val size: Long = 0,
    val hasText: Boolean = false,
    val isImage: Boolean = false,
    val createdAt: String = "",
)

@Serializable
data class ChatProjectFileUploadResponse(
    val file: ChatProjectFileSummary,
    val project: ChatProjectSummary? = null,
)

@Serializable
data class ChatProjectDeleteFileResponse(
    val ok: Boolean = true,
    val project: ChatProjectSummary? = null,
)

/**
 * 设置窗口用的详情：notes 按选的顺序，不含回收站里的笔记。发言添加的笔记（[MessageDto.pages]）和输入栏上方待发送的也用它。
 * [kind] 是页面类型（旧服务端不返回，按笔记）。
 */
@Serializable
data class ChatProjectNote(
    val id: String,
    val title: String = "",
    val icon: String? = null,
    val kind: PageKind = PageKind.Note,
    val updatedAt: String? = null,
    /** 是否属于当前项目（GET /api/chat-projects/:id 返回，或选择器按页面所属项目推导）。 */
    val inProject: Boolean = false,
    /** 仅本地选择器缓存用：该页面所属的项目 ID，用于跨项目复用页面列表缓存时判断 inProject。 */
    val projectId: String? = null,
)

@Serializable
data class ChatProjectDetail(
    val id: String,
    val name: String,
    val description: String? = null,
    val icon: String? = null,
    val color: String? = null,
    val pinned: Boolean = false,
    val position: Int = 0,
    val instructions: String? = null,
    /** 住在该项目里的工作区页面（自动作为知识）。 */
    val pages: List<ChatProjectNote> = emptyList(),
    /** 显式始终包含的参考页面（可能包含项目内页面或外部页面）。 */
    val notes: List<ChatProjectNote> = emptyList(),
    val files: List<ChatProjectFileSummary> = emptyList(),
) {
    /** 去重后的外部引用页面（不在项目内的显式引用）。 */
    val externalNotes: List<ChatProjectNote>
        get() {
            val pageIds = pages.mapTo(HashSet()) { it.id }
            return notes.filterNot { it.inProject || it.id in pageIds }
        }

    /** 显式始终包含的页面 ID 集合。 */
    val linkedNoteIds: Set<String>
        get() = notes.mapTo(HashSet()) { it.id }

    /** 去重后的总知识条数：上传文件 + 项目内页面 + 外部引用页面。 */
    val knowledgeCount: Int
        get() = files.size + pages.size + externalNotes.size
}

@Serializable
data class ChatProjectDetailResponse(val project: ChatProjectDetail)

/** 与 src/types/chat.ts / src/lib/chat-project-meta.ts 相同的上限。 */
const val MAX_PROJECT_INSTRUCTIONS = 4000
const val MAX_PROJECT_NOTES = 5
const val MAX_PROJECT_DESCRIPTION = 200
const val MAX_PROJECT_FILES = 10
const val MAX_PROJECT_FILE_BYTES = 4L * 1024L * 1024L

/** 一条消息最多能添加的笔记数（网页 MAX_MESSAGE_NOTES，服务端同一个值）。 */
const val MAX_MESSAGE_NOTES = 5

/** 用户的自定义指令（适用于所有聊天）的上限，与网页 MAX_CUSTOM_INSTRUCTIONS 相同。 */
const val MAX_CUSTOM_INSTRUCTIONS = MAX_PROJECT_INSTRUCTIONS

/**
 * `GET /api/billing` 里一种用量（chat / image）：本期用了多少、上限、按天还是按月（day / month）、何时重新计算。
 * daily：除了月上限还有每日上限的种类（图片）今天的用量。
 */
@Serializable
data class PlanUsage(val used: Int = 0, val limit: Int = 0, val period: String = "day", val resetsAt: String? = null, val daily: PlanDailyUsage? = null)

@Serializable
data class PlanDailyUsage(val used: Int = 0, val limit: Int = 0, val resetsAt: String? = null)

/** `GET /api/billing` 的文件存储用量和上限（字节，网页 PlanInfo.storage）。可能超过 2 GiB，所以用 Long。 */
@Serializable
data class PlanStorage(val used: Long = 0, val limit: Long = 0)

/** `GET /api/billing` 的订阅状态（网页 src/lib/billing-client.ts 的 PlanInfo.subscription）。 */
@Serializable
data class PlanSubscription(val status: String = "", val periodEnd: String? = null, val cancelAt: String? = null)

/**
 * `GET /api/billing`：当前方案（free / pro）、订阅和本期用量。
 * googlePlay：服务端能核对 Play 的购买（可以在 App 里买）；productId：Play 的订阅商品；accountId：购买时附上的用户 ID；
 * provider：现在的订阅在哪里买的（stripe = 网页、google = Play）；manageUrl：Play 订阅的管理页（Play 买的才有）。
 * priceJpy：Pro 的月额（日元，显示用）；trialDays：这个用户还能用的免费试用天数（第一次订阅才有，否则 0）。
 */
@Serializable
data class PlanInfo(
    val plan: String = "free",
    val subscription: PlanSubscription? = null,
    val usage: Map<String, PlanUsage> = emptyMap(),
    val googlePlay: Boolean = false,
    val productId: String? = null,
    val accountId: String? = null,
    val provider: String? = null,
    val manageUrl: String? = null,
    val appStoreManageUrl: String? = null,
    val priceJpy: Int = 0,
    val trialDays: Int = 0,
    /** 文件存储的用量；旧的服务端不返回（null 时方案页不显示这一栏）。 */
    val storage: PlanStorage? = null,
)

/** `POST /api/billing/google` 的回复：开通了是 plan = pro；付款还在处理是 pending = true（202）。 */
@Serializable
data class PlayClaimResponse(val plan: String = "free", val pending: Boolean = false)

/** `GET / PUT /api/custom-instructions` 的回复；null 表示没有设置。 */
@Serializable
data class CustomInstructionsResponse(val instructions: String? = null)

/**
 * `GET / PUT /api/app-icon` 的回复（设置里的"图标"，见 AppIconSync.kt）。updatedAt 为 null 表示账号上还没保存过；
 * account 是这个账号的不透明的键（本机记住图标属于哪个账号）。
 */
@Serializable
data class AppIconResponse(val icon: String? = null, val updatedAt: String? = null, val account: String? = null)
