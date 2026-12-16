package com.kakumine.notefable.ui

import androidx.lifecycle.createSavedStateHandle

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.data.AnswerExportStore
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.AttachError
import com.kakumine.notefable.data.AttachmentDto
import com.kakumine.notefable.data.ChatQuote
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.attachmentError
import com.kakumine.notefable.data.selectionError
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatLink
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.IncomingShareRequest
import com.kakumine.notefable.data.mergeDraftWithShare
import com.kakumine.notefable.data.MAX_MESSAGE_NOTES
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamDone
import com.kakumine.notefable.data.ROOT_PARENT_ID
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.Activity
import com.kakumine.notefable.data.ActivityEvent
import com.kakumine.notefable.data.ActivityStep
import com.kakumine.notefable.data.CharacterOutcome
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.deriveTurnCharacterState
import com.kakumine.notefable.data.deriveRunningCharacterActivity
import com.kakumine.notefable.data.FailureInfo
import com.kakumine.notefable.data.Proposal
import com.kakumine.notefable.data.GeneratedImageDto
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.PersistentCache
import com.kakumine.notefable.data.MessageVersions
import com.kakumine.notefable.data.ModelInfo
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.IDLE_CHAT_PREFETCH_DELAY_MS
import com.kakumine.notefable.data.canCommitChatPrefetch
import com.kakumine.notefable.data.canStartChatPrefetch
import com.kakumine.notefable.data.isPrefetchAllowedOnDevice
import com.kakumine.notefable.data.selectIdleChatPrefetchIds
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withContext

enum class MessageRole { User, Assistant, System }

private val ModelInfo?.webSearchMode: String
    get() = if (this?.supportsWebSearch == false) "off" else "auto"

data class UiMessage(
    val id: String,
    val role: MessageRole,
    val content: String,
    val attachments: List<AttachmentDto> = emptyList(),
    val images: List<GeneratedImageDto> = emptyList(),
    /** 提问时添加的笔记（网页 Message.pages），点一下打开那篇笔记。 */
    val pages: List<ChatProjectNote> = emptyList(),
    val streaming: Boolean = false,
    /** 生成这条回答的模型。自动选择时等服务端确认，不拿选择器的 Auto 冒充回答模型。 */
    val modelId: String? = null,
    /** 服务端保存的推理强度，保留原值（例如 HIGH），与输入栏的手动偏好无关。 */
    val reasoningEffort: String? = null,
    /** 请求失败时的原因（服务端或网络给出的文字），界面再套本地化外壳。 */
    val errorDetail: String? = null,
    val thinkingMs: Long? = null,
    /** 正在生成图片：显示占位卡片而不是转圈。 */
    val generatingImage: Boolean = false,
    /** 图片生成回合（失败后 generatingImage 变回 false、images 为空时仍保留，避免误显示文字聊天模型名或允许按文字改写）。 */
    val imageTurn: Boolean = generatingImage || images.isNotEmpty(),
    /** 服务端在正文末尾追加的"Request failed: …"的位置（activity 里的 failure），界面据此换成译文。 */
    val failure: FailureInfo? = null,
    /**
     * 当日使用次数已用完（429 usage_limit）。和网页一样：正文换成服务端的英文原句，界面只翻译、
     * 当普通回答显示，不套"请求失败："也不标红（chat-message.tsx 的 usageLimit 分支）。
     */
    val usageLimit: Boolean = false,
    /** 推理、搜索、笔记工具、项目上下文与提案（data/Activity.kt）。流里实时合并，历史里从 activity 读出。 */
    val activity: List<ActivityStep> = emptyList(),
    /** 服务端保存的提案（历史的 proposals 字段）；流里新出的提案在 [activity] 里。 */
    val proposals: List<Proposal> = emptyList(),
    /** 开始等待回答的时刻（System.currentTimeMillis），进度条的"已等 N 秒"用。 */
    val startedAt: Long? = null,
    /**
     * 列表项的 key（LazyColumn）。默认等于 [id]；发送后对账把 `local-N` 换成服务端 ID 时沿用原来的 key，
     * 这一回合的界面状态（回答行的保存、下载、保存位置选择）就不会因为换 ID 被丢掉（网页的临时 ID 留到切换对话为止）。
     */
    val key: String = id,
    /** 这条消息还有别的版本（编辑过的提问、重新生成的回答）时的位置和前后版本；只有一个版本时为空。 */
    val versions: MessageVersions? = null,
    val savedPageId: String? = null,
) {
    /** 图片生成回合（生成中、已完成或生成失败）：回答顶部不标文字聊天模型名，提问不开放按文字改写。 */
    val isImageAnswer: Boolean
        get() = imageTurn || generatingImage || images.isNotEmpty()

    val drawingImage: Boolean get() = generatingImage && images.isEmpty()

    fun hideAssistantHeader(body: String) =
        isImageAnswer && errorDetail == null && failure == null && !usageLimit && body.isBlank()
}

/**
 * 发送前的准备阶段（网页输入栏下方的 "Preparing attachments…"）。附件加进来就在后台上传（[EagerUploads]），
 * 只有凭证快过期、要在发送前重传时才会进入这一步。
 */
sealed interface UploadProgress {
    data object Preparing : UploadProgress
}

/** 输入栏上方的提示。 */
sealed interface ComposerNotice {
    /** 新选的文件整批没有加进去。 */
    data class Rejected(val error: AttachError) : ComposerNotice
    data object UploadFailed : ComposerNotice
    /** 打开已有缓存的聊天时读历史失败（网页 "Failed to load conversation."）：缓存照常显示。 */
    data object LoadFailed : ComposerNotice
    /** 聊天图标没保存成功（网页 "Failed to change the chat icon."，显示在输入栏上方）。 */
    data object IconFailed : ComposerNotice
    /** 链接（?chat=）里的 ID 不对：网页在输入栏上方显示 "Failed to load conversation."。 */
    data object LinkFailed : ComposerNotice
    /** 生成图片时不能带笔记（网页 sendMessage 的同名检查）：不悄悄丢掉，让用户自己移除。 */
    data object PagesInImageMode : ComposerNotice
    /** 放回被拒的提问后笔记超过上限（网页同样不悄悄删减）。 */
    data object TooManyPages : ComposerNotice
    /** 编辑、重新生成、切换版本或分支没成功（网页 setSendError(detail)）：[detail] 是服务端或字典里的英文原句，界面翻译。 */
    data class Failed(val detail: String) : ComposerNotice
}

/** 打开聊天后要滚到并闪一下的消息（检索结果、?chat=&message= 链接）。[token] 区分同一条消息的多次请求。 */
data class MessageReveal(val sessionId: String, val messageId: String, val token: Long)

data class ChatUiState(
    val sessions: List<SessionSummary> = emptyList(),
    val sessionsLoading: Boolean = true,
    val sessionsFailed: Boolean = false,
    val sessionsConfirmed: Boolean = false,
    /** 空表示还没读到（或服务端没有 /api/models）；这时请求不带模型，由服务端用默认值。 */
    val models: List<ModelInfo> = emptyList(),
    val defaultModelId: String? = null,
    val chosenModelId: String? = null,
    val chosenReasoning: String? = null,
    val activeSessionId: String? = null,
    /**
     * 当前新聊天（[activeSessionId] 为 null）要建在哪个项目里：从项目页的输入栏发出的第一条（网页 draftProjectId）。
     * 聊天不预先建：第一条发送时带上 `projectId`，服务端连同提问一起建在这个项目里。换到别的聊天、开普通新聊天时清空。
     */
    val draftProjectId: String? = null,
    val messages: List<UiMessage> = emptyList(),
    val messagesLoading: Boolean = false,
    val messagesFailed: Boolean = false,
    /** 当前看着的聊天正在发送（上传附件或等待 / 接收回答）；别的聊天在后台生成时不影响这里。 */
    val sending: Boolean = false,
    /** 会话需要重新核对。可以继续打字，确认前不发送，也不显示停止键。 */
    val checkingSession: Boolean = false,
    /** 已经按了停止，正在等服务端把已生成的部分存好、结束回答：停止键这时不能再点（网页的 stopping）。 */
    val stopping: Boolean = false,
    /** 正在切换消息版本（showVersion）：期间不能同时发送或再次编辑。 */
    val versionSwitching: Boolean = false,
    /** 发出去但被拒绝的改写（上限、断网等）：那条提问的编辑框带着这段文字重新打开，写的字不丢（网页 rejectedEdit）。 */
    val rejectedEdit: RejectedEdit? = null,
    /** 每次改写被拒递增：即使连续两次以相同文字失败也能重新打开编辑框。 */
    val rejectedEditToken: Long = 0L,
    /** 选好、还没发送的附件。 */
    val files: List<LocalFile> = emptyList(),
    /** 下一条消息要添加的笔记（ID、标题、图标）。正文由服务端每次发送时重新读取（网页 attachedPages）。 */
    val attachedPages: List<ChatProjectNote> = emptyList(),
    /** 从回答里选中、点「问 NoteFable」引用的文字。发送时作为引用块放在正文前面（[ChatQuote]，网页 quote）。 */
    val quote: String? = null,
    /** 「生成图片」模式：下一条消息交给图片接口。 */
    val imageMode: Boolean = false,
    val upload: UploadProgress? = null,
    /** 输入栏里每个附件（按 uri）的后台上传状态。没有状态的附件还没开始传（例如当前模型用不了）。 */
    val uploads: Map<String, FileUpload> = emptyMap(),
    val notice: ComposerNotice? = null,
    /** 每成功发出一条消息加一；输入栏据此清空草稿（上传失败时不清，文字还在）。 */
    val sentCount: Int = 0,
    /** 等消息读完后要定位的消息（Batch 4）。 */
    val reveal: MessageReveal? = null,
    /**
     * 未登录用户撞到当日上限（429 usage_limit、tier = guest）时是 "chat" 或 "image"：
     * 输入栏上方显示登录提示（网页 GuestLimitPrompt）。关掉、登录或退出后清空。
     */
    val guestLimit: String? = null,
    /** 免费用户撞到上限（tier = member）时是 "chat" 或 "image"：输入栏上方显示 Pro 的升级提示（网页 UpgradePrompt）。 */
    val upgradeLimit: String? = null,
    /**
     * 文件存储空间不够、附件或图片生成被拒绝（413 storage_limit）：输入栏上方说明原因和用量，
     * 并按档位给登录或升级的入口（网页 StorageLimitPrompt）。关掉、登录或退出后清空。
     */
    val storageLimit: StorageLimitInfo? = null,
    /** 还在拷贝、校验的附件（粘贴的图片、刚选的文件）有几批；没处理完前不能发送，否则它们会漏掉、跑到下一条里。 */
    val importing: Int = 0,
    /**
     * 正在发送（上传附件或生成回答）的聊天的会话 ID，包括后台的（切换聊天不会停掉它们）。[sending] 只说当前聊天。
     * 还没拿到会话 ID 的新聊天不在里面。侧栏据此不让删生成中的聊天。
     */
    val generatingSessionIds: Set<String> = emptySet(),
    /** 当前聊天的角色完成 / 出错短暂状态反馈（网页 characterOutcome）。 */
    val characterOutcome: CharacterOutcome? = null,
) {
    private val hasActiveTurnOutput: Boolean
        get() {
            val last = messages.lastOrNull() ?: return false
            if (last.role != MessageRole.Assistant) return false
            return last.content.isNotEmpty() ||
                last.generatingImage ||
                last.images.isNotEmpty() ||
                last.proposals.isNotEmpty() ||
                last.activity.any { it is ActivityStep.ProposalStep }
        }

    fun heroCharacterState(isTyping: Boolean = false, hidden: Boolean = false): CharacterState =
        deriveTurnCharacterState(
            isBusy = sending || upload != null,
            isStopping = stopping,
            hasOutput = hasActiveTurnOutput,
            activityState = messages.lastOrNull()?.takeIf { it.role == MessageRole.Assistant }?.let { deriveRunningCharacterActivity(it.activity) },
            outcome = characterOutcome,
            isTyping = isTyping,
            hidden = hidden,
        )

    fun activeReplyCharacterState(hidden: Boolean = false): CharacterState =
        deriveTurnCharacterState(
            isBusy = sending && upload == null,
            isStopping = stopping,
            hasOutput = hasActiveTurnOutput,
            activityState = messages.lastOrNull()?.takeIf { it.role == MessageRole.Assistant }?.let { deriveRunningCharacterActivity(it.activity) },
            outcome = characterOutcome,
            hidden = hidden,
        )
    /** 图片交给图片接口时不受聊天模型限制。 */
    val supportsImages: Boolean
        get() = imageMode || selectedModel?.supportsImageInput != false

    /** 当前这组附件不能发送的原因（例如换成了不能读图的模型）。 */
    val filesError: AttachError?
        get() = attachmentError(files, supportsImages)

    /** 还有附件没传好（上传中、失败或还没开始）：发送键不可用。 */
    val uploadsPending: Boolean
        get() = files.any { uploads[it.uri] !is FileUpload.Ready }

    /** 发送按钮和真正发出请求前都检查，避免界面更新前的点击绕过重新核对。 */
    val canStartTurn: Boolean
        get() = !checkingSession && !sending && !versionSwitching && !messagesLoading && !messagesFailed && upload == null

    /** 有附件上传失败了：要先重试或移除它。 */
    val uploadFailed: Boolean
        get() = files.any { uploads[it.uri] is FileUpload.Failed }

    val selectedModel: ModelInfo?
        get() = models.firstOrNull { it.id == chosenModelId }
            ?: models.firstOrNull { it.id == defaultModelId }
            ?: models.firstOrNull()

    val selectedReasoning: String?
        get() {
            val model = selectedModel ?: return null
            if (model.isAuto) return null
            return chosenReasoning?.takeIf { it in model.reasoningEfforts } ?: model.defaultReasoning
        }

    val activeTitle: String?
        get() = sessions.firstOrNull { it.id == activeSessionId }?.title

    /** 当前聊天的图标。 */
    val activeIcon: String?
        get() = sessions.firstOrNull { it.id == activeSessionId }?.icon
}

/** 被拒绝的改写：哪条提问、写了什么。 */
data class RejectedEdit(val messageId: String, val text: String)

/** 模型和推理强度的选择要在重开 App 后保留。 */
interface SettingsStore {
    var modelId: String?
    var reasoning: String?
}

class PrefsSettingsStore(context: Context) : SettingsStore {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)
    override var modelId: String?
        get() = prefs.getString("modelId", null)
        set(value) = prefs.edit().putString("modelId", value).apply()
    override var reasoning: String?
        get() = prefs.getString("reasoning", null)
        set(value) = prefs.edit().putString("reasoning", value).apply()
}

class ChatViewModel(
    private val backend: ChatBackend,
    private val settings: SettingsStore,
    /** 流式文字攒一小段再刷新界面，避免每个 token 都触发一次重组。 */
    private val flushIntervalMs: Long = 40,
    /** 线上 /api/models 读不到（例如网站还没发布这个接口）时用的后备列表，来自安装包自带的 models.json。 */
    private val bundledModels: () -> com.kakumine.notefable.data.ModelsResponse? = { null },
    /** 草稿也存进这里，App 在后台被系统杀掉后回来仍在（和原来的 rememberSaveable 一样）。 */
    private val savedState: androidx.lifecycle.SavedStateHandle = androidx.lifecycle.SavedStateHandle(),
    /** 保存聊天图标（PATCH /api/sessions/:id {icon}），返回是否成功。 */
    saveIcon: suspend (sessionId: String, icon: String?) -> Boolean = { _, _ -> false },
    private val answerExports: AnswerExportStore? = null,
    /**
     * 对账把一条消息的本地 ID（`local-N`）换成服务端 ID 时调用（会话 ID、旧 ID、新 ID）。后台聊天的对账也会调用。
     * "存到笔记"的状态据此搬到新 ID 下，不依赖那条回答此刻是否在屏幕上（AnswerExportStore.rename）。主线程调用。
     */
    private val onMessageIdChanged: (sessionId: String, from: String, to: String) -> Unit = { sessionId, from, to ->
        answerExports?.rename(sessionId, from, to)
    },
    /** 网络策略（联网且非流量节省模式时才允许空闲预读）。 */
    private val allowPrefetch: () -> Boolean = { true },
    /** 会话列表返回后等待界面空闲的延迟；测试中可调整。 */
    private val prefetchDelayMs: Long = IDLE_CHAT_PREFETCH_DELAY_MS,
    /** 会话列表和最近聊天历史的磁盘缓存（data/PersistentCache.kt）；null 时不用（测试）。 */
    private val dataCache: PersistentCache? = null,
    /** 判断附件凭证是否快过期用的时钟；测试中可调整。 */
    private val uploadClock: () -> Long = System::currentTimeMillis,
) : ViewModel() {
    private val _state = MutableStateFlow(
        // 引用和草稿一起存进 SavedStateHandle：进程被系统回收后（比如登录时离开了 App），提问和它引用的文字一起回来。
        ChatUiState(chosenModelId = settings.modelId, chosenReasoning = settings.reasoning, quote = savedState.get<String>(QUOTE_KEY)),
    )
    val state: StateFlow<ChatUiState> = _state.asStateFlow()
    internal val voice = VoiceInput(viewModelScope, backend)

    /** 输入栏附件的后台上传（加进来就传，发送时只交凭证）。 */
    private val uploads = EagerUploads(
        scope = viewModelScope,
        backend = backend,
        now = uploadClock,
        beforeUpload = {
            awaitSessionsRequest()
            state.first { !it.checkingSession }
        },
        // 存储空间不够：说明原因并给登录 / 升级的入口（网页 StorageLimitPrompt）；那个附件标成失败。
        onStorageLimit = { info -> _state.update { it.copy(storageLimit = info) } },
        onChange = { snapshot -> _state.update { it.copy(uploads = snapshot) } },
    )

    /**
     * 输入栏里还没发出的文字。放在 ViewModel 里，切到笔记再切回来、换屏幕方向都还在。
     * 用 Compose 的状态而不是 StateFlow：输入框每次按键同步更新，光标不会跳。
     */
    var draft by mutableStateOf(savedState.get<String>(DRAFT_KEY) ?: "")
        private set

    fun updateDraft(text: String) {
        val changed = text != draft
        if (changed) voice.notice = null
        draft = text
        savedState[DRAFT_KEY] = text
        val activeKey = keyOf(_state.value)
        if (changed && outcomes[activeKey] == CharacterOutcome.Error) {
            flashOutcome(activeKey, null)
        }
    }

    // ---- 每个聊天各自的消息与回答（网页 page.tsx 的 sessionMessagesRef / streamingSessionsRef） ----
    //
    // 切换聊天、开新聊天都不停掉正在生成的回答：每个聊天有自己的消息缓存和自己的流，界面只显示当前聊天那一份。
    // 键是会话 ID；还没有 ID 的新聊天用本机键（每开一次新聊天换一个），拿到 X-Session-Id 后迁到真正的 ID 下。
    // 这些表只在主线程上读写（viewModelScope）。

    /** 当前新聊天的本机键。和网页不同（网页发送前先建好会话），所以每次开新聊天换一个，免得两个新聊天共用一份缓存。 */
    private var newChatKey = "$NEW_CHAT_PREFIX${0}"
    private var newChats = 0L

    /** 每个聊天显示的消息（含进行中的回答）。 */
    private val cache = mutableMapOf<String, List<UiMessage>>()

    /**
     * 正在发送（上传附件或等待 / 接收回答）的聊天 → 它的任务。通常一个聊天只有一个；新聊天拿到会话 ID 之前，
     * 用户可能已经从侧栏打开了这个会话并又发了一条，迁过来后这个聊天下就有两个，停止键两个都停。
     */
    private val streams = mutableMapOf<String, MutableList<Job>>()
    private var preparingSend: Job? = null
    private var sessionCheckSequence = 0L

    private fun addStream(key: String, job: Job) {
        streams.getOrPut(key) { mutableListOf() } += job
    }

    private fun removeStream(key: String, job: Job): Boolean {
        val jobs = streams[key] ?: return false
        val removed = jobs.remove(job)
        if (jobs.isEmpty()) streams.remove(key)
        return removed
    }

    /** 回答正常结束后用服务器版本对账的请求，按会话 ID 各一个。 */
    private val reconcileJobs = mutableMapOf<String, Job>()

    private val iconSync = SessionIconSync(saveIcon)

    /** 每个聊天最近一次的服务端版本（原样的 DTO）：回答完成、本机对上后把这一回合接在后面存进磁盘缓存。 */
    private val serverMessages = mutableMapOf<String, List<MessageDto>>()

    /** 正在显示磁盘缓存里的版本、服务端还没确认的聊天。 */
    private val diskShown = mutableSetOf<String>()

    /** 会话列表是否已从服务端读到过（磁盘缓存来的不算）。 */
    private var sessionsFromServer = false

    /** 最近一次从服务端读到会话列表时的缓存凭证：之后本机的改动带着它存；还没读到时为 null（磁盘来的列表不回写）。 */
    private var sessionsCacheToken: PersistentCache.Token? = null

    private val removeWipeListener: (() -> Unit)? = dataCache?.addWipeListener { onCacheWiped() }

    /** 登录 / 退出后加一：旧身份下还在收尾的回答不再写进缓存。 */
    private var epoch = 0L

    /** 磁盘缓存被清掉（账号不匹配）或换身份时加一：此前读到的磁盘内容不再写回界面。 */
    private var cacheEpoch = 0L

    private var loadJob: Job? = null
    private var sessionsJob: Job? = null
    private var localIds = 0L

    private class History(val startedAt: Long, val messages: List<MessageDto>)

    private suspend fun readHistory(sessionId: String): History {
        val startedAt = answerExports?.beginHistory() ?: 0L
        return History(startedAt, backend.messages(sessionId))
    }

    private fun resolvedMessages(sessionId: String, history: History): List<MessageDto> =
        answerExports?.reconcileHistory(sessionId, history.messages, history.startedAt) ?: history.messages

    private class InflightPrefetch(
        val epoch: Long,
        val deferred: CompletableDeferred<Result<History>>,
        val job: Job,
    )

    private var idlePrefetchJob: Job? = null
    private var scheduledPrefetchTargets: List<String> = emptyList()
    private val prefetchJobs = mutableMapOf<String, InflightPrefetch>()

    /** 已加载的项目 ID 集合（项目列表尚未加载时为 null）；用于让空闲预读与侧栏聊天列表一致。 */
    internal var knownProjectIds: () -> Set<String>? = { null }

    /** 项目列表加载或更新后补一次空闲预读调度（无新增候选时为空操作）。 */
    internal fun onKnownProjectsUpdated() {
        // 磁盘缓存来的列表还没被服务端确认：等服务端的列表回来再预读。
        if (sessionsFromServer && !_state.value.sessionsLoading && _state.value.sessions.isNotEmpty()) {
            scheduleIdlePrefetch()
        }
    }

    private fun keyOf(state: ChatUiState) = state.activeSessionId ?: newChatKey

    /** 写入某个聊天的消息；是当前聊天就同时更新界面。 */
    private fun setCached(key: String, messages: List<UiMessage>) {
        cache[key] = messages
        _state.update { if (keyOf(it) == key) it.copy(messages = messages) else it }
    }

    private fun updateCached(key: String, transform: (List<UiMessage>) -> List<UiMessage>) {
        setCached(key, transform(cache[key] ?: emptyList()))
    }

    /**
     * 服务器版本换掉某个聊天的缓存（打开时的读取、重试、检索前补读、回答结束后的对账，前台后台都一样）：
     * 沿用本地 key 并报告换掉的 ID，行不会重建，"已存到笔记"也不会挂在旧 ID 上。
     */
    private fun applyLoaded(sessionId: String, history: History, cacheToken: PersistentCache.Token? = null) {
        val list = resolvedMessages(sessionId, history)
        val old = cache[sessionId].orEmpty()
        val messages = carryLocalKeys(old, list.map(::toUiMessage))
        replacedLocalIds(old, messages).forEach { (from, to) -> onMessageIdChanged(sessionId, from, to) }
        cache[sessionId] = messages
        _state.update { state ->
            if (keyOf(state) != sessionId) state
            else state.copy(messages = withDeliveredImage(old, messages))
        }
        rememberServer(sessionId, list, cacheToken)
    }

    /** 记下服务端版本，并存进磁盘缓存（[cacheToken] 是发请求前拿的；期间换过身份就不存）。 */
    private fun rememberServer(sessionId: String, list: List<MessageDto>, cacheToken: PersistentCache.Token?) {
        serverMessages[sessionId] = list
        diskShown -= sessionId
        if (cacheToken != null) dataCache?.store(PersistentCache.Kind.Messages, sessionId, list, MESSAGE_LIST, cacheToken)
    }

    /**
     * /api/account 说的账号和缓存存的时候不同，磁盘缓存清掉了：还没被服务端确认的（磁盘来的会话列表、聊天历史）不再显示，重新读。
     */
    private fun onCacheWiped() {
        cacheEpoch++
        if (diskShown.isNotEmpty()) {
            val active = _state.value.activeSessionId
            for (id in diskShown) {
                cache.remove(id)
                serverMessages.remove(id)
            }
            val reload = active != null && active in diskShown
            diskShown.clear()
            if (reload && active != null) {
                _state.update { it.copy(messages = emptyList()) }
                loadMessages(active)
            }
        }
        if (!sessionsFromServer && _state.value.sessions.isNotEmpty()) {
            _state.update { it.copy(sessions = emptyList(), sessionsLoading = true) }
            refreshSessions()
        }
    }

    override fun onCleared() {
        voice.cancel()
        removeWipeListener?.invoke()
        uploads.dispose()
        super.onCleared()
    }


    /** [ChatUiState.sending] 只看当前聊天；[ChatUiState.generatingSessionIds] 是所有在发送的聊天。 */
    private fun syncBusy() {
        val generating = streams.keys.filterNot { it.startsWith(NEW_CHAT_PREFIX) }.toSet()
        stopping.retainAll(streams.keys)
        val switchingId = versionSessionId.takeIf { versionJob?.isActive == true }
        _state.update {
            it.copy(
                sending = keyOf(it) in streams,
                stopping = keyOf(it) in stopping,
                versionSwitching = it.activeSessionId != null && it.activeSessionId == switchingId,
                generatingSessionIds = generating,
            )
        }
    }

    /** 正在接收回答（不是上传附件、不是生成图片）的任务：只有它们能请服务端停止。 */
    private val chatJobs = mutableSetOf<Job>()

    /** 已经请服务端停止、在等回答结束的聊天。 */
    private val stopping = mutableSetOf<String>()

    /** 每个聊天各自的角色短暂完成 / 出错反馈与计时任务（切换聊天或在别的聊天里发送不会取消其它聊天的计时）。 */
    private val outcomes = mutableMapOf<String, CharacterOutcome>()
    private val outcomeJobs = mutableMapOf<String, Job>()

    private fun syncOutcome() {
        _state.update { it.copy(characterOutcome = outcomes[keyOf(it)]) }
    }

    private fun flashOutcome(key: String, kind: CharacterOutcome?) {
        outcomeJobs.remove(key)?.cancel()
        if (kind == null) {
            if (outcomes.remove(key) != null) syncOutcome()
            return
        }
        outcomes[key] = kind
        syncOutcome()
        val job = viewModelScope.launch {
            delay(kind.durationMs)
            if (outcomes[key] == kind) {
                outcomes.remove(key)
                outcomeJobs.remove(key)
                syncOutcome()
            }
        }
        outcomeJobs[key] = job
    }

    // 冷启动时用户可能先发出消息。记录列表就绪时的选择，避免等待会话列表期间更改模型影响已发出的回合。
    private val initialSelection = viewModelScope.async {
        loadModels()
        val state = _state.value
        state.selectedModel to state.selectedReasoning
    }

    init {
        if (dataCache != null) {
            hydrateSessions(dataCache)
            persistSessions(dataCache)
        }
        refreshSessions()
    }

    /** 冷启动：服务端的列表回来之前先显示磁盘缓存里的（属于现在这个身份时）。 */
    private fun hydrateSessions(dataCache: PersistentCache) {
        val started = epoch
        val startedCache = cacheEpoch
        val cacheToken = dataCache.token()
        viewModelScope.launch {
            val stored = dataCache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, SESSION_LIST) ?: return@launch
            if (
                started != epoch ||
                startedCache != cacheEpoch ||
                !dataCache.isCurrent(cacheToken) ||
                sessionsFromServer ||
                _state.value.sessions.isNotEmpty()
            ) return@launch
            _state.update { it.copy(sessions = stored, sessionsLoading = false, sessionsFailed = false) }
        }
    }

    /** 服务端读到过列表之后，本机的改动（改名、置顶、移动、删除、完成事件）也存进磁盘缓存。 */
    @OptIn(FlowPreview::class)
    private fun persistSessions(dataCache: PersistentCache) {
        viewModelScope.launch {
            _state.map { it.sessions }.distinctUntilChanged().debounce(PERSIST_DEBOUNCE_MS).collect { list ->
                val token = sessionsCacheToken ?: return@collect
                if (sessionsFromServer) dataCache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list, SESSION_LIST, token)
            }
        }
    }

    // ---- 聊天列表 ----

    // 同时只保留最新的一次刷新：旧请求被取消，在途结果丢弃，避免旧列表盖掉新列表。
    fun refreshSessions() = refreshSessions(null)

    private fun refreshSessions(verifyMissing: String?) {
        sessionsJob?.cancel()
        sessionsJob = viewModelScope.launch {
            _state.update { it.copy(sessionsLoading = it.sessions.isEmpty(), sessionsFailed = false) }
            val iconMark = iconSync.mark()
            val cacheToken = dataCache?.token()
            val result = runCatching { backend.sessions() }
            ensureActive()
            result
                .onSuccess { fetched ->
                    // 读列表期间改过（或还在保存）的图标盖回去，旧列表不能把刚选的图标冲掉。
                    val list = iconSync.reconcile(fetched, iconMark)
                    sessionsFromServer = true
                    sessionsCacheToken = cacheToken
                    _state.update { it.copy(sessions = list, sessionsLoading = false, sessionsFailed = false, sessionsConfirmed = true) }
                    // 已经不在列表里的聊天（别处删了）的历史不再留在磁盘上。
                    // 首发没拿到 ID 就失败时，用户也许已经从列表打开了那一行。只有消息接口也确认 404 才退出。
                    if (verifyMissing != null && _state.value.activeSessionId == verifyMissing &&
                        verifyMissing !in streams && list.none { it.id == verifyMissing }
                    ) loadMessages(verifyMissing, quiet = true)
                    if (cacheToken != null) dataCache?.retain(PersistentCache.Kind.Messages, list.mapTo(HashSet()) { it.id }, cacheToken)
                    scheduleIdlePrefetch()
                }
                .onFailure { _state.update { s -> s.copy(sessionsLoading = false, sessionsFailed = s.sessions.isEmpty()) } }
        }
    }

    // ---- 侧栏整理（置顶、改名、移动、删除、排序、在项目里新建）：接口调用在 SidebarViewModel，这里只改本地状态 ----

    /** 服务端已保存的改动写进本地列表。进行中的刷新可能读到改动前的列表，所以让它重读一次。 */
    fun patchSessions(transform: (List<SessionSummary>) -> List<SessionSummary>) {
        _state.update { current ->
            val next = transform(current.sessions)
            markRenamed(current.sessions, next)
            current.copy(sessions = next)
        }
        if (sessionsJob?.isActive == true) refreshSessions()
    }

    /** 每个聊天最后一次在本机改标题（改名、完成事件）的序号。发送开始后改过名的聊天，完成事件不再写标题（网页 organizationSync）。 */
    private val titleEdits = mutableMapOf<String, Long>()
    private var titleEditSeq = 0L

    private fun markRenamed(before: List<SessionSummary>, after: List<SessionSummary>) {
        val titles = before.associate { it.id to it.title }
        for (row in after) {
            val old = titles[row.id] ?: continue
            if (old != row.title) titleEdits[row.id] = ++titleEditSeq
        }
    }

    /** 聊天已删除：从列表去掉；删的是正在看的聊天时回到新聊天（网页 deleteSession）。 */
    fun onSessionDeleted(id: String) {
        reconcileJobs.remove(id)?.cancel()
        if (versionSessionId == id) {
            versionJob?.cancel()
            versionJob = null
            versionSessionId = null
        }
        prefetchJobs.remove(id)?.job?.cancel()
        cache.remove(id)
        serverMessages.remove(id)
        diskShown.remove(id)
        dataCache?.evict(PersistentCache.Kind.Messages, id)
        outcomeJobs.remove(id)?.cancel()
        outcomes.remove(id)
        if (_state.value.activeSessionId == id) newChat()
        else syncBusy()
        patchSessions { list -> list.filterNot { it.id == id } }
    }

    /** 新建的聊天（分支）建好了，但用户在等待期间已经去了别的聊天：只加进列表，不打开。 */
    fun addCreatedSession(session: SessionSummary) {
        patchSessions { list -> listOf(session) + list.filterNot { it.id == session.id } }
    }

    // 首次启动时，设备 Cookie 由第一个到达服务端的请求签发。发送前先等会话列表请求结束，
    // 否则它和 /api/chat 各签发一个身份，后到的 Cookie 会覆盖先到的，第一个聊天就读不回来了。
    private suspend fun awaitSessionsRequest() {
        while (true) {
            val job = sessionsJob?.takeIf { it.isActive } ?: return
            job.join()
        }
    }

    internal fun setCheckingSession(checking: Boolean) {
        if (checking) sessionCheckSequence++
        _state.update { it.copy(checkingSession = checking) }
        // A cancelled send can restore queued files. Close the upload gate first.
        if (checking) preparingSend?.cancel()
    }

    /** 登录或退出后身份变了：停掉所有聊天的回答，清掉缓存和列表，按新身份重新加载。 */
    fun onIdentityChanged() {
        voice.cancel()
        epoch++
        cacheEpoch++
        // 等着放回的提问：文字留着，附件和待发送附件一样不跨登录保留。
        pendingRestores.replaceAll { Restore(it.text, emptyList(), emptyList()) }
        pendingShares.replaceAll { IncomingShareRequest(it.text) }
        // 被拒的改写：输入栏空着时把那段文字放进输入栏，登录后还在（网页登录前把它预存为草稿）。
        _state.value.rejectedEdit?.let { if (draft.isBlank()) updateDraft(it.text) }
        streams.values.flatten().forEach { it.cancel() }
        streams.clear()
        uploads.dispose()
        iconSync.clear()
        importJobs.toList().forEach { it.cancel() }
        importJobs.clear()
        versionJob?.cancel()
        versionJob = null
        versionSessionId = null
        branchJob?.cancel()
        branchJob = null
        // 取消可能同步触发完成回调、从 map 里删掉自己：先拷一份再取消。
        reconcileJobs.values.toList().forEach { it.cancel() }
        reconcileJobs.clear()
        idlePrefetchJob?.cancel()
        idlePrefetchJob = null
        scheduledPrefetchTargets = emptyList()
        prefetchJobs.values.toList().forEach { it.job.cancel() }
        prefetchJobs.clear()
        cache.clear()
        serverMessages.clear()
        diskShown.clear()
        sessionsFromServer = false
        sessionsCacheToken = null
        loadJob?.cancel()
        outcomeJobs.values.toList().forEach { it.cancel() }
        outcomeJobs.clear()
        outcomes.clear()
        newChatKey = "$NEW_CHAT_PREFIX${++newChats}"
        // 草稿文字留着（网页登录前把它预存起来、回来后放回输入栏）；附件和网页一样不跨登录保留（网页登录会重载页面，
        // 登录提示里也写着"登录时不会保留附件"）。
        _state.update {
            it.copy(
                sessions = emptyList(), sessionsLoading = true, sessionsFailed = false, sessionsConfirmed = false,
                activeSessionId = null, draftProjectId = null, messages = emptyList(), messagesLoading = false, messagesFailed = false,
                files = emptyList(), attachedPages = emptyList(), quote = null, upload = null, importing = 0,
                notice = null, guestLimit = null, upgradeLimit = null, storageLimit = null, reveal = null, rejectedEdit = null,
                characterOutcome = null,
            )
        }
        saveQuote()
        flushRestores()
        syncBusy()
        refreshSessions()
    }

    // ---- 聊天图标（网页 changeSessionIcon） ----

    /** 顶栏标题旁的图标：仅对已保存的聊天保存。 */
    fun changeIcon(icon: String?) {
        val id = _state.value.activeSessionId ?: return
        changeSessionIcon(id, icon)
    }

    /** 先显示，保存按聊天排队；失败时退回最后保存成功的图标并在输入栏上方提示。 */
    fun changeSessionIcon(sessionId: String, icon: String?) {
        val current = _state.value.sessions.firstOrNull { it.id == sessionId }?.icon
        val startedEpoch = epoch
        viewModelScope.launch {
            iconSync.change(
                sessionId,
                icon,
                current,
                show = { value -> if (startedEpoch == epoch) showIcon(sessionId, value) },
                fail = { if (startedEpoch == epoch) _state.update { it.copy(notice = ComposerNotice.IconFailed) } },
            )
        }
    }

    private fun showIcon(sessionId: String, icon: String?) =
        _state.update { it.copy(sessions = it.sessions.map { s -> if (s.id == sessionId) s.copy(icon = icon) else s }) }

    /** 每次换到别的聊天（新聊天、打开历史聊天、打开刚建的聊天）加一，用来判断慢请求回来时用户是否已经去了别处。 */
    var navigationCount = 0L
        private set

    /** 换到另一个聊天：先显示它缓存里的消息（生成中的回答也在里面）。 */
    private fun show(sessionId: String?, loading: Boolean = false) {
        voice.cancel()
        navigationCount++
        loadJob?.cancel()
        val previous = keyOf(_state.value)
        // 离开的是不在发送中的新聊天：没有会话 ID，之后再也回不来，缓存不再有用。
        if (previous.startsWith(NEW_CHAT_PREFIX) && previous !in streams) {
            cache.remove(previous)
            outcomeJobs.remove(previous)?.cancel()
            outcomes.remove(previous)
        }
        if (sessionId == null) newChatKey = "$NEW_CHAT_PREFIX${++newChats}"
        val key = sessionId ?: newChatKey
        // 换聊天时清掉输入栏上方的提示（网页 loadSession / createSession 的 setSendError("")）和之前的定位请求。
        _state.update {
            it.copy(
                activeSessionId = sessionId, draftProjectId = null,
                messages = cache[key] ?: emptyList(), messagesLoading = loading, messagesFailed = false,
                notice = null, reveal = null, rejectedEdit = null,
                characterOutcome = outcomes[key],
            )
        }
        syncBusy()
    }

    fun newChat() {
        voice.cancel()
        // 已经在一个还没发过东西的新聊天里：不换（网页 createSession 同样直接返回），上传中的附件照常发出。
        // 它原本属于某个项目的话，改成不属于项目的普通新聊天，并递增导航序号以免在途 prepareSend 发进旧项目。
        val current = _state.value
        if (current.activeSessionId == null && current.messages.isEmpty()) {
            if (current.draftProjectId != null) {
                navigationCount++
                _state.update { it.copy(draftProjectId = null) }
            }
            return
        }
        show(null)
    }

    /**
     * 项目里的新聊天（从项目页的输入栏发出第一条前调用）：只打开一个属于这个项目的新聊天，不建会话（网页项目页的草稿）。
     * 聊天在第一条发送被服务端收下时才建（带 `projectId`），这时才出现在列表里；没发、或第一条被拒，列表里什么都不留。
     * 已经在一个还没发过东西的新聊天里就直接用它（属于别的项目时改成这个项目）。
     */
    fun newChatInProject(projectId: String) {
        voice.cancel()
        val current = _state.value
        if (current.activeSessionId != null || current.messages.isNotEmpty()) show(null)
        else if (current.draftProjectId != projectId) navigationCount++
        _state.update { it.copy(draftProjectId = projectId) }
    }

    fun onProjectDeleted(id: String) {
        if (_state.value.draftProjectId == id) voice.cancel()
        _state.update { if (it.draftProjectId == id) it.copy(draftProjectId = null) else it }
    }

    fun openSession(id: String) {
        if (_state.value.activeSessionId == id) {
            navigationCount++
            // 之前的定位请求和链接错误都作废（网页 loadMessages 的 cancelReveal / setSendError("")）。
            _state.update { it.copy(reveal = null, notice = it.notice.takeUnless { n -> n == ComposerNotice.LinkFailed }) }
            return
        }
        // 生成中的聊天以本机显示为准（服务器还没存下进行中的回答），不读历史（网页 loadMessages）。
        if (id in streams) {
            show(id)
            return
        }
        val hasCache = id in cache
        show(id, loading = !hasCache)
        // 缓存里有（含空会话，或刚在后台答完 / 空闲预读命中）就先显示，再静默换成服务器版本。
        loadMessages(id, quiet = hasCache, adoptPrefetch = !hasCache)
    }

    /**
     * 从检索结果或链接打开聊天，有 [messageId] 时读完后滚到那条消息并闪一下（网页 openChatFromLink）。
     * 在那个聊天自己的缓存里找：没有这条（别的设备后来加的）就先读服务器版本再定位，读完前保持"读取中"，
     * 免得把存在的消息当成已删除。正在生成的聊天不重读（会盖掉进行中的回答），找不到就按不存在处理。
     */
    fun openSessionAt(id: String, messageId: String?) {
        val wasActive = _state.value.activeSessionId == id
        openSession(id)
        if (messageId == null) return
        val reveal = MessageReveal(id, messageId, ++revealTokens)
        val hasCache = id in cache
        val cached = cache[id].orEmpty()
        if (id in streams || cached.any { it.id == messageId }) {
            _state.update { it.copy(reveal = reveal) }
            return
        }
        // 刚打开的聊天已经在读（有缓存时是静默读）；本来就开着的要补读一次。
        val reload = wasActive && !_state.value.messagesLoading
        _state.update { it.copy(reveal = reveal, messagesLoading = true) }
        if (reload) loadMessages(id, quiet = hasCache)
    }

    /** 链接里的 ID 形式不对：和网页一样回到新聊天，在输入栏上方提示读不到。 */
    fun showLinkFailed() {
        newChat()
        _state.update { it.copy(notice = ComposerNotice.LinkFailed) }
    }

    // 外部链接（VIEW intent）：交给 NoteFableRoot，先关掉检索面板和抽屉再打开（它们是界面状态，不在 ViewModel 里）。
    // 有缓冲：冷启动时 onCreate 先于界面开始收集。
    private val externalLinks = Channel<ChatLink>(Channel.UNLIMITED)
    val linkRequests: Flow<ChatLink> = externalLinks.receiveAsFlow()

    fun requestLink(link: ChatLink) {
        externalLinks.trySend(link)
    }

    // 系统「分享」交来的内容（MainActivity 的 SEND intent）：同样交给 NoteFableRoot，先关掉检索面板和抽屉再放进新聊天。
    private val externalShares = Channel<IncomingShareRequest>(Channel.UNLIMITED)
    val shareRequests: Flow<IncomingShareRequest> = externalShares.receiveAsFlow()

    fun requestShare(share: IncomingShareRequest) {
        // 分享可能还在 Channel 里，也可能为了等笔记保存而暂存在界面里。延迟导入时再核对一次归属。
        val started = epoch
        val files = share.loadFiles
        externalShares.trySend(if (files == null) share else IncomingShareRequest(share.text) {
            if (started == epoch) files() else emptyList()
        })
    }

    private val pendingShares = mutableListOf<IncomingShareRequest>()

    /**
     * 把分享来的内容放进一个新聊天的输入栏（不自动发送，用户补一句再发）。
     * 已经在空的新聊天里时不换，输入栏里写了一半的话保留、分享的文字接在后面；换聊天时旧聊天的引用不带过来。
     * 如果当前正在上传附件，先排队等上传结束再放进输入栏，免得上传完成后清空输入栏把刚分享的内容冲掉。
     */
    fun applyIncomingShare(share: IncomingShareRequest) {
        val current = _state.value
        if (current.upload != null) {
            pendingShares += share
            return
        }
        val switched = current.activeSessionId != null || current.messages.isNotEmpty()
        newChat()
        if (switched) clearQuote()
        if (share.text.isNotEmpty()) updateDraft(mergeDraftWithShare(draft, share.text))
        share.loadFiles?.let { importFiles(it) }
    }

    /** 界面处理完（滚到了、或消息已不存在）后清掉这次定位请求。 */
    fun consumeReveal(token: Long) {
        _state.update { if (it.reveal?.token == token) it.copy(reveal = null) else it }
    }

    private var revealTokens = 0L

    fun reloadActive() {
        _state.value.activeSessionId?.let { loadMessages(it) }
    }

    /** 从笔记回到聊天时安静地重读当前会话：笔记里的 AI 面板聊的也是 Chats 里的会话，可能刚给它加了内容。 */
    fun refreshActiveQuietly() {
        val id = _state.value.activeSessionId ?: return
        if (_state.value.messagesLoading || id in streams) return
        loadMessages(id, quiet = true)
    }

    private fun loadMessages(sessionId: String, quiet: Boolean = false, adoptPrefetch: Boolean = false) {
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            if (!quiet) _state.update { it.copy(messagesLoading = true, messagesFailed = false) }
            val startedEpoch = epoch
            val startedCacheEpoch = cacheEpoch
            val cacheToken = dataCache?.token()
            val adopted = if (adoptPrefetch) prefetchJobs[sessionId]?.takeIf { it.epoch == epoch } else null
            val network = async {
                if (adopted != null) {
                    try {
                        adopted.deferred.await()
                    } catch (_: CancellationException) {
                        ensureActive()
                        runCatching { readHistory(sessionId) }
                    }
                } else {
                    runCatching { readHistory(sessionId) }
                }
            }
            val disk = if (!quiet && dataCache != null && sessionId !in cache) {
                async { dataCache.read(PersistentCache.Kind.Messages, sessionId, MESSAGE_LIST) }
            } else {
                null
            }

            fun canApplyDisk(): Boolean =
                startedEpoch == epoch &&
                    startedCacheEpoch == cacheEpoch &&
                    cacheToken != null &&
                    dataCache.isCurrent(cacheToken) &&
                    _state.value.activeSessionId == sessionId &&
                    sessionId !in streams &&
                    sessionId !in cache

            fun showDisk(stored: List<MessageDto>) {
                setCached(sessionId, stored.map(::toUiMessage))
                serverMessages[sessionId] = stored
                diskShown += sessionId
            }

            // 内存里没有：服务端的回来之前先显示磁盘缓存里的；网络更快成功时直接用服务端结果，
            // 网络先因断网等可恢复错误失败时仍等磁盘缓存读完再决定是否恢复显示。
            var fromDisk = false
            var diskStored: List<MessageDto>? = null
            var diskDone = disk == null
            val result: Result<History> = if (disk == null) {
                network.await()
            } else {
                val networkFirst = select<Result<History>?> {
                    network.onAwait { it }
                    disk.onAwait { stored ->
                        diskStored = stored
                        diskDone = true
                        null
                    }
                }
                if (networkFirst != null) {
                    networkFirst
                } else {
                    ensureActive()
                    val stored = diskStored
                    if (stored != null && !network.isCompleted && canApplyDisk()) {
                        showDisk(stored)
                        fromDisk = true
                        _state.update { if (it.activeSessionId == sessionId) it.copy(messagesLoading = false) else it }
                    }
                    network.await()
                }
            }
            // 在途请求被取消（切换会话、开始发送）后不能再写回界面。
            ensureActive()
            val current = _state.value.activeSessionId == sessionId && sessionId !in streams
            result
                .onSuccess { list ->
                    disk?.cancel()
                    if (current) {
                        applyLoaded(sessionId, list, cacheToken)
                    } else if (cacheToken != null && sessionId !in streams) {
                        dataCache?.store(PersistentCache.Kind.Messages, sessionId, resolvedMessages(sessionId, list), MESSAGE_LIST, cacheToken)
                    }
                    _state.update { if (it.activeSessionId == sessionId) it.copy(messagesLoading = false, messagesFailed = false) else it }
                }
                .onFailure { error ->
                    val status = (error as? ApiException)?.status
                    val missing = status == 404
                    val unauthorized = status == 401 || status == 403
                    if (missing || unauthorized) {
                        disk?.cancel()
                        serverMessages.remove(sessionId)
                        diskShown.remove(sessionId)
                        dataCache?.evict(PersistentCache.Kind.Messages, sessionId)
                    }
                    when {
                        !current -> {
                            disk?.cancel()
                            _state.update { it.copy(messagesLoading = false) }
                        }
                        // 会话已不存在（别处删了）：和网页一样解除绑定，当作新聊天用，并提示读取失败。
                        missing -> {
                            cache.remove(sessionId)
                            show(null)
                            _state.update { it.copy(notice = ComposerNotice.LoadFailed) }
                        }
                        // 登录失效或无权访问：清掉本地缓存，不保留或还原磁盘内容。
                        unauthorized -> {
                            cache.remove(sessionId)
                            _state.update {
                                if (it.activeSessionId == sessionId) {
                                    it.copy(messages = emptyList(), messagesLoading = false, messagesFailed = true, notice = null)
                                } else {
                                    it
                                }
                            }
                        }
                        // 已显示缓存（内存或磁盘里的）：保留它，只在输入栏上方提示（网页 setSendError）。
                        quiet || fromDisk -> {
                            disk?.cancel()
                            _state.update { it.copy(messagesLoading = false, notice = ComposerNotice.LoadFailed) }
                        }
                        else -> {
                            // 网络比磁盘先失败：等磁盘缓存读完，属于当前身份且未失效时恢复显示。
                            val stored = if (diskDone) diskStored else disk?.await()
                            ensureActive()
                            if (stored != null && canApplyDisk()) {
                                showDisk(stored)
                                _state.update {
                                    if (it.activeSessionId == sessionId) {
                                        it.copy(messagesLoading = false, messagesFailed = false, notice = ComposerNotice.LoadFailed)
                                    } else {
                                        it
                                    }
                                }
                            } else {
                                _state.update {
                                    if (it.activeSessionId == sessionId) {
                                        it.copy(messagesLoading = false, messagesFailed = true)
                                    } else {
                                        it
                                    }
                                }
                            }
                        }
                    }
                }
        }
    }

    // ---- 空闲期对话历史预读（仅内存，不触碰界面，不与 loadJob 互相取消） ----

    private fun scheduleIdlePrefetch() {
        if (!allowPrefetch()) return
        val targets = selectIdleChatPrefetchIds(
            sessions = _state.value.sessions,
            activeSessionId = _state.value.activeSessionId,
            cachedSessionIds = cache.keys,
            busySessionIds = streams.keys,
            inflightSessionIds = prefetchJobs.keys,
            knownProjectIds = knownProjectIds(),
        )
        if (targets.isEmpty()) return
        if (idlePrefetchJob?.isActive == true && scheduledPrefetchTargets == targets) return
        idlePrefetchJob?.cancel()
        scheduledPrefetchTargets = targets
        val startedEpoch = epoch
        lateinit var scheduler: Job
        scheduler = viewModelScope.launch(start = CoroutineStart.LAZY) {
            try {
                if (prefetchDelayMs > 0L) delay(prefetchDelayMs)
                for (sessionId in targets) {
                    ensureActive()
                    if (startedEpoch != epoch || !allowPrefetch()) return@launch
                    val sessionIds = _state.value.sessions.mapTo(HashSet()) { it.id }
                    if (
                        !canStartChatPrefetch(
                            sessionId = sessionId,
                            sessionIdsInList = sessionIds,
                            activeSessionId = _state.value.activeSessionId,
                            cachedSessionIds = cache.keys,
                            busySessionIds = streams.keys,
                            inflightSessionIds = prefetchJobs.keys,
                        )
                    ) {
                        continue
                    }
                    val entry = startPrefetch(sessionId, startedEpoch)
                    runCatching { entry.deferred.await() }
                    ensureActive()
                }
            } finally {
                if (idlePrefetchJob === scheduler) scheduledPrefetchTargets = emptyList()
            }
        }
        idlePrefetchJob = scheduler
        scheduler.start()
    }

    private fun startPrefetch(sessionId: String, startedEpoch: Long): InflightPrefetch {
        val deferred = CompletableDeferred<Result<History>>()
        lateinit var entry: InflightPrefetch
        val cacheToken = dataCache?.token()
        val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            try {
                val result = runCatching { readHistory(sessionId) }
                ensureActive()
                deferred.complete(result)
                result.onSuccess { history ->
                    val sessionIds = _state.value.sessions.mapTo(HashSet()) { it.id }
                    if (
                        canCommitChatPrefetch(
                            sessionId = sessionId,
                            startedEpoch = startedEpoch,
                            currentEpoch = epoch,
                            sessionIdsInList = sessionIds,
                            activeSessionId = _state.value.activeSessionId,
                            hasCacheEntry = sessionId in cache,
                            isBusy = sessionId in streams,
                        )
                    ) {
                        val list = resolvedMessages(sessionId, history)
                        cache[sessionId] = list.map(::toUiMessage)
                        rememberServer(sessionId, list, cacheToken)
                    }
                }
            } finally {
                if (!deferred.isCompleted) deferred.cancel()
                if (prefetchJobs[sessionId] === entry) prefetchJobs.remove(sessionId)
            }
        }
        entry = InflightPrefetch(startedEpoch, deferred, job)
        prefetchJobs[sessionId] = entry
        job.start()
        return entry
    }

    // ---- 模型 ----

    private suspend fun loadModels() {
        val response = runCatching { backend.models() }.getOrNull() ?: runCatching { bundledModels() }.getOrNull() ?: return
        // 旧服务端仍只返回真实模型。不要把本机保存的 Auto 或一次回答的实际模型当作可选项。
        val auto = response.autoModel?.takeIf { it.isAuto }
        val options = listOfNotNull(auto) + response.models.filterNot { it.isAuto }
        _state.update { state ->
            // 旧版只调整默认模型的滑块时仅保存档位。这也是手动偏好，升级后继续按原来的默认模型解析。
            val legacyDefault = response.defaultModel.takeIf { auto != null && !state.chosenReasoning.isNullOrBlank() }
            state.copy(
                models = options,
                defaultModelId = auto?.id ?: response.defaultModel,
                chosenModelId = state.chosenModelId ?: legacyDefault,
            )
        }
        syncUploads()
    }

    fun selectModel(id: String) {
        val current = _state.value
        if (current.models.none { it.id == id }) return
        // Auto 不写入占位档位。切回手动模型时，沿用上一次的手动档位或该模型的默认值。
        val reasoning = current.copy(chosenModelId = id).selectedReasoning
        settings.modelId = id
        if (reasoning != null) settings.reasoning = reasoning
        _state.update { it.copy(chosenModelId = id, chosenReasoning = reasoning ?: it.chosenReasoning) }
        // 换成能读图的模型后，之前不能传的图片现在开始上传。
        syncUploads()
    }

    fun selectReasoning(effort: String) {
        val model = _state.value.selectedModel ?: return
        if (model.isAuto || effort !in model.reasoningEfforts) return
        settings.modelId = model.id
        settings.reasoning = effort
        _state.update { it.copy(chosenModelId = model.id, chosenReasoning = effort) }
    }

    // ---- 附件与图片模式 ----

    fun addFiles(incoming: List<LocalFile>) {
        _state.update { withFiles(it, incoming) }
        syncUploads()
    }

    private val importJobs = mutableListOf<Job>()

    /**
     * 附件要先在后台读出来（拷贝粘贴的图片、读文件名和大小）：读的期间 [ChatUiState.importing] 加一，发送键不可用；
     * 读完后在同一次状态更新里减一并加进附件，中间不会有可以发送的空档。
     */
    fun importFiles(load: suspend () -> List<LocalFile>) {
        val startedEpoch = epoch
        _state.update { it.copy(importing = it.importing + 1) }
        lateinit var job: Job
        job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            var files = emptyList<LocalFile>()
            try {
                files = load()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // 读不出来的附件当作没选（和读取函数里返回 null 的情况一样）。
            } finally {
                importJobs.remove(job)
                if (startedEpoch == epoch) {
                    _state.update { withFiles(it.copy(importing = (it.importing - 1).coerceAtLeast(0)), files) }
                    syncUploads()
                }
            }
        }
        importJobs += job
        job.start()
    }

    private fun withFiles(state: ChatUiState, incoming: List<LocalFile>): ChatUiState {
        if (incoming.isEmpty() || state.upload != null) return state
        // 附件按 uri 上传：同一个文件再选一次不重复添加。
        val added = incoming.distinctBy { it.uri }.filter { file -> state.files.none { it.uri == file.uri } }
        if (added.isEmpty()) return state.copy(notice = null)
        val error = selectionError(state.files, added, state.supportsImages)
        return if (error != null) state.copy(notice = ComposerNotice.Rejected(error))
        else state.copy(files = state.files + added, notice = null)
    }

    /** 点掉一个附件（随时可点）：上传中的停掉，传好的删掉临时文件。 */
    fun removeFile(uri: String) {
        _state.update { state -> state.copy(files = state.files.filterNot { it.uri == uri }, notice = null) }
        uploads.remove(uri)
    }

    /** 上传失败的附件点了重试。 */
    fun retryUpload(uri: String) {
        if (_state.value.files.none { it.uri == uri }) return
        uploads.retry(uri)
        _state.update { if (it.notice == ComposerNotice.UploadFailed) it.copy(notice = null) else it }
    }

    /**
     * 加进输入栏的附件立刻在后台上传，不等发送（网页 EagerUploads）。附件或模型变了之后调用：
     * 不在输入栏的停掉，新加的开始传；当前模型读不了的图片先不传。
     */
    private fun syncUploads() {
        val state = _state.value
        uploads.sync(state.files) { state.supportsImages || !it.isImage }
    }


    /** 添加笔记窗口点了「添加」：换成选好的这组（网页 setAttachedPages），清掉输入栏上方的提示。上传中不改。 */
    fun setAttachedPages(pages: List<ChatProjectNote>) {
        _state.update { if (it.upload != null) it else it.copy(attachedPages = pages, notice = null) }
    }

    fun toggleRecentNote(note: ChatProjectNote) {
        _state.update { state ->
            if (state.upload != null) state
            else state.copy(attachedPages = toggleProjectNote(state.attachedPages, note, MAX_MESSAGE_NOTES), notice = null)
        }
    }

    /** 回答里选中文字点了「问 NoteFable」：放到输入栏上方作为引用（再引用会换掉之前的）。 */
    fun setQuote(text: String) {
        val quote = ChatQuote.normalize(text)
        // 上传附件时发出的内容已定，引用和附件一样不能改（网页同样）。
        if (quote.isNotEmpty()) _state.update { if (it.upload != null) it else it.copy(quote = quote, notice = null) }
        saveQuote()
    }

    private fun saveQuote() {
        savedState[QUOTE_KEY] = _state.value.quote
    }

    /** 点掉输入栏上方的引用。 */
    fun clearQuote() {
        _state.update { if (it.upload != null) it else it.copy(quote = null) }
        saveQuote()
    }

    /** 点掉输入栏上方的一篇笔记。 */
    fun removeAttachedPage(id: String) {
        _state.update { state ->
            if (state.upload != null) state
            else state.copy(attachedPages = state.attachedPages.filterNot { it.id == id }, notice = null)
        }
    }

    fun dismissGuestLimit() {
        _state.update { it.copy(guestLimit = null) }
    }

    fun dismissUpgradeLimit() {
        _state.update { it.copy(upgradeLimit = null) }
    }

    fun dismissStorageLimit() {
        _state.update { it.copy(storageLimit = null) }
    }

    fun setImageMode(on: Boolean) {
        // 关掉「生成图片」正是"带着笔记不能生成图片"提示要用户做的事：提示随之消失。
        _state.update { it.copy(imageMode = on, notice = if (!on && it.notice == ComposerNotice.PagesInImageMode) null else it.notice) }
        syncUploads()
    }

    // ---- 发送 ----

    /**
     * 停止键：只停当前看着的这个聊天（上传附件中或回答中），别的聊天照常生成。
     *
     * 正在接收的回答：请服务端停止（`POST /api/sessions/:id/stop`），它把已生成的部分存好再结束流，这边像正常结束一样对账
     * （断开连接不一定能传到服务端，回答可能照样生成完）。请求没成功、或等了一阵流还没结束，就自己取消。
     * 上传和生成图片直接取消。首条提问等到会话 ID 后再请服务器停止，超时则取消本地任务。
     */
    fun stop() {
        val key = keyOf(_state.value)
        val jobs = streams[key]?.toList().orEmpty()
        if (jobs.isEmpty() || key in stopping) return
        val (answering, others) = jobs.partition { it in chatJobs }
        others.forEach { it.cancel() }
        if (answering.isEmpty()) return
        stopping += key
        syncBusy()
        if (key.startsWith(NEW_CHAT_PREFIX)) {
            // 新聊天还没拿到会话 ID：服务端可能正在收下这条提问。ID 到了再请服务端停（[migrate]），它把已生成的部分存好；
            // 等一阵还没到（服务端还没收下），就自己取消（网页同样）。
            viewModelScope.launch {
                delay(STOP_WAIT_MS)
                answering.filter { it.isActive && streams[key]?.contains(it) == true }.forEach { it.cancel() }
            }
            return
        }
        viewModelScope.launch { requestStop(key, answering) }
    }

    /** 请服务端停止这个聊天的回答，等流结束；请求没成功、或等了一阵还没结束，就自己取消。 */
    private suspend fun requestStop(sessionId: String, answering: List<Job>) {
        val acknowledged = runCatching { backend.stopSession(sessionId) }.isSuccess
        if (acknowledged) {
            // 服务端每秒看一次停止的请求。等一阵还没结束就不等了。
            val deadline = STOP_WAIT_MS / STOP_WAIT_STEP_MS
            var waited = 0L
            while (waited < deadline && answering.any { it.isActive }) {
                delay(STOP_WAIT_STEP_MS)
                waited++
            }
        }
        answering.filter { it.isActive }.forEach { it.cancel() }
    }

    /** 关掉重新打开的编辑框（取消）：被拒的改写不再留着。 */
    fun dismissRejectedEdit() {
        _state.update { it.copy(rejectedEdit = null) }
    }

    fun send(text: String) {
        sendInternal(text, beforeStart = null)
    }

    /** 仅当所有前置校验通过并真正发起发送时才执行 [beforeStart]（例如项目主页在发出前建项目草稿并离开项目页）。 */
    internal fun sendWhenReady(text: String, beforeStart: () -> Unit): Boolean = sendInternal(text, beforeStart)

    private fun sendInternal(text: String, beforeStart: (() -> Unit)?): Boolean {
        voice.cancel()
        val prompt = text.trim()
        val initial = _state.value
        // 历史还在加载、或加载失败时发送，新消息会插进空列表（失败页还会盖住它们）；而回答结束后的对账又会换掉整个列表。读到历史再发。
        if (prompt.isEmpty() || !initial.canStartTurn || initial.filesError != null || initial.importing > 0) return false
        val initialKey = keyOf(initial)
        // 附件在后台上传：有失败的先提示（重试或移除），还在传的等传完（发送键这时本来就不可用）。
        if (initial.uploadFailed) {
            // 存储空间不够而失败的：再显示一次存储提示（重试没用，要先腾出空间或升级），而不是"上传失败"。
            val storage = initial.files.firstNotNullOfOrNull { (initial.uploads[it.uri] as? FileUpload.Failed)?.storageLimit }
            _state.update { if (storage != null) it.copy(storageLimit = storage) else it.copy(notice = ComposerNotice.UploadFailed) }
            flashOutcome(initialKey, CharacterOutcome.Error)
            return false
        }
        if (initial.uploadsPending) return false
        // 图片接口只收文字和参考图，不读笔记：不悄悄丢掉，提示用户（网页同样）。
        if (initial.imageMode && initial.attachedPages.isNotEmpty()) {
            _state.update { it.copy(notice = ComposerNotice.PagesInImageMode) }
            flashOutcome(initialKey, CharacterOutcome.Error)
            return false
        }
        // 放回被拒的提问时可能超过上限：不悄悄删减，让用户自己移除。
        if (initial.attachedPages.size > MAX_MESSAGE_NOTES) {
            _state.update { it.copy(notice = ComposerNotice.TooManyPages) }
            flashOutcome(initialKey, CharacterOutcome.Error)
            return false
        }
        beforeStart?.invoke()
        val current = _state.value
        val key = keyOf(current)
        flashOutcome(key, null)
        // 正在进行的静默对账返回的是发送前的快照，会抹掉刚加进去的消息，所以先取消。
        loadJob?.cancel()
        reconcileJobs.remove(key)?.cancel()

        val files = current.files
        val pages = current.attachedPages
        val imageMode = current.imageMode
        val modelId = current.selectedModel?.id
        // 有引用时，引用块放在提问前面一起发（网页 composeQuotedMessage）。被拒时整段放回，引用回到输入栏上方。
        val quote = current.quote
        val message = ChatQuote.compose(quote, prompt)
        val restore = Restore(text, files, pages, quote)
        val request = ChatRequest(
            message = message,
            sessionId = current.activeSessionId,
            model = modelId,
            reasoning = current.selectedReasoning,
            webSearch = current.selectedModel.webSearchMode,
            pages = pages.map { it.id },
            // 新聊天的第一条：属于项目时让服务端建在那个项目里。
            projectId = current.draftProjectId.takeIf { current.activeSessionId == null },
        )

        if (files.isEmpty()) {
            // 提问立即出现在对话里（不等任务被调度）。
            val run = firstSendRun(key, message, request)
            val turn = beginTurn(run, message, restore, imageMode, modelId)
            launchTurn(run) { runTurn(run, turn, request, imageMode) }
            return true
        }

        val uris = files.map { it.uri }
        // 附件都已经在后台传好：立即发出，凭证交给这次发送（服务端用完删掉）。
        if (uploads.freshTickets(uris) != null) {
            val tickets = uploads.detach(uris)
            val run = firstSendRun(key, message, request)
            val turn = beginTurn(run, message, restore, imageMode, modelId)
            launchTurn(run) { runTurn(run, turn, request.copy(uploads = tickets), imageMode) }
            return true
        }

        // 有凭证快过期（附件放了 45 分钟以上）：先重传它们再发（网页 prepareSend）。
        // 这期间输入栏不能改；失败或被移除时文字和附件都留在输入栏。
        _state.update { it.copy(upload = UploadProgress.Preparing, notice = null) }
        val navigation = navigationCount
        val check = sessionCheckSequence
        val run = firstSendRun(key, message, request)
        launchTurn(run) {
            preparingSend = run.job
            val tickets = try {
                if (check == sessionCheckSequence && run.epoch == epoch) uploads.prepareSend(uris) else null
            } catch (cancelled: CancellationException) {
                if (run.epoch == epoch) {
                    _state.update { it.copy(upload = null) }
                    flushRestores()
                }
                throw cancelled
            } finally {
                if (preparingSend === run.job) preparingSend = null
            }
            if (run.epoch != epoch) return@launchTurn null
            // 期间去了别的聊天：和网页一样不发了；附件还在输入栏，传好的留着下次用。
            if (tickets == null || navigation != navigationCount || _state.value.checkingSession) {
                val report = tickets == null && navigation == navigationCount &&
                    uris.none { uri -> (uploads.state(uri) as? FileUpload.Failed)?.storageLimit != null } &&
                    uris.any { uploads.state(it) is FileUpload.Failed }
                _state.update { it.copy(upload = null, notice = if (report) ComposerNotice.UploadFailed else it.notice) }
                if (report) flashOutcome(keyOf(_state.value), CharacterOutcome.Error)
                flushRestores()
                dropLeftNewChat(run.key)
                return@launchTurn null
            }
            uploads.detach(uris)
            // 准备期间笔记不能改（按钮不可用），所以发的还是按下发送时的这组。
            val turn = beginTurn(run, message, restore, imageMode, modelId)
            runTurn(run, turn, request.copy(uploads = tickets), imageMode)
        }
        return true
    }

    /** 没发出去的新聊天，而用户已经离开它：再也回不来，它的缓存不留。 */
    private fun dropLeftNewChat(key: String) {
        if (!key.startsWith(NEW_CHAT_PREFIX) || key == keyOf(_state.value)) return
        cache.remove(key)
    }

    /**
     * 一次发送所属的聊天。新聊天拿到会话 ID 后 [key] 换成它（[migrate]）。
     * [newChat]：新聊天的第一条发送时，服务端收下后列表里先放的那一行（ID 到了再填，标题和服务端的初始标题同一规则）。
     */
    private class TurnRun(var key: String, val epoch: Long, val newChat: SessionSummary? = null) {
        lateinit var job: Job
    }

    /** 新聊天第一条发送的 [TurnRun]：带上收下后列表里先放的那一行。 */
    private fun firstSendRun(key: String, message: String, request: ChatRequest) = TurnRun(
        key, epoch,
        newChat = if (request.sessionId == null && key.startsWith(NEW_CHAT_PREFIX)) {
            SessionSummary(id = "", title = newChatTitle(message), projectId = request.projectId)
        } else null,
    )

    /**
     * 一次发送的结果：会话 ID 和是否正常结束（决定要不要对账）。
     * [stopped]：用户点了停止，服务端会把已经生成的部分存下来；[hasAnswer] 是停止时本机已经收到正文或提案。
     * [resync]：编辑 / 重新生成没开始就失败了，画面已经退回原样，再按服务端的状态核对一次。
     */
    private class TurnOutcome(
        val sessionId: String?,
        val completed: Boolean,
        val streamFailed: Boolean = false,
        val stopped: Boolean = false,
        val hasAnswer: Boolean = false,
        val resync: Boolean = false,
        /** 编辑 / 重新生成开始前就已经保存在服务端的消息 ID：对账时不能把它们当成"新存下的回答"。 */
        val knownBefore: Set<String> = emptySet(),
        /** 服务端保存回答后发来的完成事件（旧服务端、失败、停止时为 null）和这一回合本机的两条消息。 */
        val done: ChatStreamDone? = null,
        val turn: Turn? = null,
    )

    /** 登记这个聊天的发送任务再启动，结束（完成、失败、停止）后注销并对账。 */
    private fun launchTurn(run: TurnRun, body: suspend () -> TurnOutcome?) {
        // 先登记再启动：主线程立即调度时，任务可能在 launch 返回前就跑完。
        run.job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            var outcome: TurnOutcome? = null
            var stopRequested = false
            try {
                outcome = body()
            } finally {
                stopRequested = run.key in stopping
                removeStream(run.key, run.job)
                syncBusy()
            }
            if (run.epoch == epoch) outcome?.let {
                when {
                    it.streamFailed -> flashOutcome(run.key, CharacterOutcome.Error)
                    it.completed && !it.stopped && !stopRequested -> flashOutcome(run.key, CharacterOutcome.Completed)
                }
                when {
                    it.stopped -> reconcileStopped(it.sessionId, it.hasAnswer, it.knownBefore)
                    // 普通发送用完成事件对上本机显示，不再重读；做不到（附件、别的版本、提案、失败、停止）时在后台重读。
                    it.completed && !it.streamFailed && !stopRequested && applyDone(run.key, it) -> Unit
                    else -> reconcile(it.sessionId, it.completed || it.resync)
                }
            }
        }
        addStream(run.key, run.job)
        syncBusy()
        run.job.start()
    }

    /**
     * 新聊天拿到了服务端的会话 ID：缓存和进行中的任务迁过去；用户还在看它的话，当前聊天也换成这个 ID。
     *
     * 服务端先建会话、稍后才回 `X-Session-Id`，这期间用户可能已从侧栏打开了这个会话（读到的历史只有这次的提问），
     * 甚至又发了一条。所以不覆盖已有的东西：读来的历史只会是这次发送自己的半份，换成本机这份；
     * 之后在那边新发的消息（本机 ID）接在后面，它的任务也留着。
     */
    private fun migrate(run: TurnRun, sessionId: String) {
        val from = run.key
        if (from == sessionId || run.epoch != epoch) return
        prefetchJobs.remove(sessionId)?.job?.cancel()
        val moved = cache.remove(from) ?: emptyList()
        // 读来的历史开头是这次发送自己的提问（服务端先存提问、回答结束才存回答）：去掉它，其余都留着——
        // 包括用户在那边又发、已经对过账（ID 已换成服务端 ID）的后续回合。
        // 这是新建的会话，读来的历史第一条一定是这次的提问（服务端 ID）。
        val dest = cache[sessionId].orEmpty()
        // 去掉开头这次回合的服务端副本（提问，以及图片模式下已存好的回答），从下一条提问起都留着。
        val later = if (dest.firstOrNull()?.let { it.role == MessageRole.User && !it.id.startsWith(LOCAL_ID_PREFIX) } == true) {
            val next = dest.drop(1).indexOfFirst { it.role == MessageRole.User }
            if (next < 0) emptyList() else dest.drop(1 + next)
        } else dest
        if (removeStream(from, run.job)) addStream(sessionId, run.job)
        outcomes.remove(from)?.let { kind ->
            outcomeJobs.remove(from)?.cancel()
            flashOutcome(sessionId, kind)
        }
        run.key = sessionId
        // 服务端收下了第一条：这时聊天才出现在列表里（之后的列表刷新会换成服务端的那一行）。
        run.newChat?.let { row ->
            _state.update { state ->
                if (state.sessions.any { it.id == sessionId }) state
                else state.copy(sessions = listOf(row.copy(id = sessionId)) + state.sessions)
            }
        }
        if (_state.value.activeSessionId == null && newChatKey == from) {
            _state.update { it.copy(activeSessionId = sessionId, draftProjectId = null) }
        }
        // 拿到 ID 之前按了停止：现在请服务端停（[stop]）。
        if (stopping.remove(from)) {
            stopping += sessionId
            val answering = listOf(run.job).filter { it in chatJobs }
            viewModelScope.launch { requestStop(sessionId, answering) }
        }
        if (keyOf(_state.value) == sessionId) {
            // 正在看它：本机这份更新，不再用读到的历史盖掉。
            loadJob?.cancel()
            _state.update { it.copy(messagesLoading = false, messagesFailed = false) }
        }
        setCached(sessionId, moved + later)
        syncBusy()
    }

    /** 一次发送：两个气泡的本地 ID，以及被上限拒绝时要放回输入栏的原文、附件和笔记。 */
    private class Turn(
        val assistantId: String,
        val userId: String,
        val restore: Restore,
        /** 编辑 / 重新生成：开始前这个聊天显示的消息。没开始就失败时退回它（提问不放回输入栏）。 */
        val before: List<UiMessage>? = null,
        /** 编辑：改写的是哪条提问、改成了什么。被拒绝时把这段文字放回那条提问的编辑框。 */
        val edit: RejectedEdit? = null,
        /** 发送开始时的改名序号：之后改过名的聊天，完成事件不写标题。 */
        val titleMark: Long = 0,
        /** 发送开始时拿的磁盘缓存凭证：完成后把这一回合存进缓存时用（期间换过身份就不存）。 */
        val cacheToken: PersistentCache.Token? = null,
    )

    /** 把提问和等待中的回答放进对话，并清空输入栏里的附件和笔记。 */
    private fun beginTurn(
        run: TurnRun,
        prompt: String,
        restore: Restore,
        imageMode: Boolean,
        modelId: String?,
    ): Turn {
        val assistantId = "$LOCAL_ID_PREFIX${++localIds}"
        val userId = "$LOCAL_ID_PREFIX${++localIds}"
        val userMessage = UiMessage(
            userId, MessageRole.User, prompt,
            // 发送后先用本机文件显示缩略图，回答结束后换成服务器保存的版本。
            attachments = restore.files.map { AttachmentDto(it.uri, it.name, it.mimeType, it.size, it.uri.takeIf { _ -> it.isImage }) },
            pages = restore.pages,
        )
        val assistantMessage = UiMessage(
            assistantId, MessageRole.Assistant, "", streaming = true,
            // 图片不是聊天模型画的，回答上方不显示模型名（和网页一致）。
            modelId = modelId.takeUnless { id -> imageMode || _state.value.models.any { it.id == id && it.isAuto } }, generatingImage = imageMode,
        )
        updateCached(run.key) { it + userMessage + assistantMessage }
        _state.update { it.copy(files = emptyList(), attachedPages = emptyList(), quote = null, upload = null, notice = null, sentCount = it.sentCount + 1) }
        saveQuote()
        // 消息真正发出去之后才清空草稿：附件上传失败时文字还留在输入栏里。
        updateDraft("")
        // 准备附件期间别的聊天退回来的提问，等这里清空输入栏后再放回去。
        flushRestores()
        return Turn(assistantId, userId, restore, titleMark = titleEditSeq, cacheToken = dataCache?.token())
    }

    private suspend fun runTurn(run: TurnRun, turn: Turn, request: ChatRequest, imageMode: Boolean): TurnOutcome =
        if (imageMode) runImage(run, turn, request) else runStream(run, turn, request)

    private suspend fun runImage(run: TurnRun, turn: Turn, request: ChatRequest): TurnOutcome {
        val assistantId = turn.assistantId
        var sessionId = request.sessionId
        var failure: Throwable? = null
        var completed = false
        // 网页在分到 /api/images 之前就记下开始时间：等待秒数不因界面重组而归零。
        updateAssistant(run, assistantId) { it.copy(startedAt = System.currentTimeMillis()) }
        try {
            awaitSessionsRequest()
            val result = backend.generateImage(request)
            result.error?.let { throw java.io.IOException(it) }
            val image = result.image?.takeIf { it.dataUrl.isNotEmpty() } ?: throw java.io.IOException("Failed to generate image.")
            if (sessionId == null && result.sessionId != null) {
                sessionId = result.sessionId
                migrate(run, result.sessionId)
            }
            updateAssistant(run, assistantId) {
                it.copy(generatingImage = false, images = listOf(GeneratedImageDto(image.id ?: "local-${++localIds}", image.dataUrl, image.mimeType, image.modelLabel)))
            }
            completed = true
        } catch (cancelled: CancellationException) {
            // 用户点了停止。
        } catch (error: Throwable) {
            failure = error
        } finally {
            withContext(NonCancellable) { finishAssistant(run, turn, failure) }
        }
        return TurnOutcome(sessionId, completed)
    }

    /** 回答结束（完成、失败或被停止）时收尾：去掉"进行中"状态，失败则记下原因。 */
    private fun finishAssistant(run: TurnRun, turn: Turn, failed: Throwable?, saved: ChatStreamDone? = null) {
        if (run.epoch != epoch) return
        if (failed != null) flashOutcome(run.key, CharacterOutcome.Error)
        val assistantId = turn.assistantId
        val api = failed as? ApiException
        val limited = api != null && (api.turnStored == false || !api.turnStatusProvided) && (api.isUsageLimit || api.isStorageLimit)
        val newChat = run.key.startsWith(NEW_CHAT_PREFIX)
        if (failed != null && newChat) refreshSessions(_state.value.activeSessionId)
        // 只移除这次乐观追加的两条，不碰别的会话、等待时输入的内容或编辑前的版本。
        if (turn.before == null && api?.turnStored == false) {
            updateCached(run.key) { list -> list.filterNot { it.id == turn.userId || it.id == assistantId } }
            if (!newChat && api.status == 404 && api.code == "session_not_found") onSessionDeleted(run.key)
            if (limited) restoreRejected(turn, api) else restoreDraft(turn)
            _state.update { it.copy(notice = ComposerNotice.Failed(chatFailureDetail(api))) }
            dropLeftNewChat(run.key)
            return
        }
        // 旧服务端或网络错误，离开了没有 ID 的新聊天时沿用原来的草稿兜底。已确认保存的可从列表找回。
        if (failed != null && newChat && run.key != keyOf(_state.value)) {
            if (limited) restoreRejected(turn, failed as ApiException) else if (api?.turnStatusProvided != true) restoreDraft(turn)
            dropLeftNewChat(run.key)
            return
        }
        // 编辑 / 重新生成在收到任何内容之前失败（上限、断网、消息已不存在）：服务端没有留下新版本，
        // 退回开始前的画面，在输入栏上方说明原因（网页 rerunTurn 的同一分支）。
        val before = turn.before
        if (before != null && failed != null &&
            cache[run.key]?.firstOrNull { it.id == assistantId }?.let { it.content.isEmpty() && it.images.isEmpty() && it.activity.isEmpty() } != false
        ) {
            setCached(run.key, before)
            val usageLimited = failed is ApiException && failed.isUsageLimit
            val guest = usageLimited && (failed as ApiException).tier == "guest"
            val member = usageLimited && (failed as ApiException).tier == "member"
            _state.update {
                val shown = keyOf(it) == run.key
                it.copy(
                    notice = if (shown) ComposerNotice.Failed(chatFailureDetail(failed)) else it.notice,
                    guestLimit = if (guest) (if ((failed as ApiException).kind == "image") "image" else "chat") else it.guestLimit,
                    upgradeLimit = if (member) (if ((failed as ApiException).kind == "image") "image" else "chat") else it.upgradeLimit,
                    storageLimit = failed.storageLimitInfo() ?: it.storageLimit,
                    // 改写的文字不丢：那条提问的编辑框带着它重新打开。
                    rejectedEdit = if (shown && turn.edit != null) turn.edit else it.rejectedEdit,
                    rejectedEditToken = if (shown && turn.edit != null) ++rejectedEditTokens else it.rejectedEditToken,
                )
            }
            return
        }
        if (limited) restoreRejected(turn, failed as ApiException)
        updateCached(run.key) { list ->
            list.mapNotNull { message ->
                // 被拒的提问不再显示本机图片：附件已经放回输入栏（网页 stripAttachmentPreviewUrls）。
                if (limited && message.id == turn.userId) {
                    return@mapNotNull message.copy(attachments = message.attachments.map { it.copy(dataUrl = null) })
                }
                if (message.id != assistantId) return@mapNotNull message
                // 编辑、重新生成、带文件等回合仍会重读历史，先保留已确认的模型和档位，重读失败也能显示。
                val done = message.copy(
                    streaming = false, generatingImage = false,
                    modelId = saved?.model ?: message.modelId,
                    reasoningEffort = saved?.reasoningEffort,
                    thinkingMs = saved?.thinkingMs ?: message.thinkingMs,
                )
                when {
                    limited -> done.copy(content = failed?.message.orEmpty(), usageLimit = true, failure = null)
                    failed != null -> done.copy(errorDetail = chatFailureDetail(failed))
                    // 没收到任何内容就被停止：不留空气泡。已有过程或提案卡片（服务器已存了提案）时保留，和网页一样。
                    message.content.isEmpty() && message.images.isEmpty() &&
                        message.activity.isEmpty() && message.proposals.isEmpty() -> null
                    else -> done
                }
            }
        }
        // 重新生成什么都没收到就停了：服务端的原回答还显示着（新回答存下时才换），画面也退回原样。
        if (failed == null && before != null && turn.edit == null && cache[run.key]?.none { it.id == assistantId } == true) {
            setCached(run.key, before)
        }
    }

    /**
     * 上限拒绝的发送没有保存在任何地方：和网页一样把原文和附件放回输入栏。
     * 等待期间又写了字或加了附件的话不覆盖，被拒的原文放在前面（空一行），附件也排在前面。
     * 未登录用户（tier = guest）另外显示登录提示，免费用户（tier = member）显示升级提示。
     */
    private fun restoreRejected(turn: Turn, error: ApiException) {
        restoreDraft(turn)
        error.storageLimitInfo()?.let { storage ->
            _state.update { it.copy(storageLimit = storage) }
            return
        }
        val kind = if (error.kind == "image") "image" else "chat"
        if (error.tier == "guest") _state.update { it.copy(guestLimit = kind) }
        if (error.tier == "member") _state.update { it.copy(upgradeLimit = kind) }
    }

    /** 引用和手写原文分开保留，切换身份时只恢复手写部分。 */
    private class Restore(val text: String, val files: List<LocalFile>, val pages: List<ChatProjectNote>, val quote: String? = null)

    /**
     * 当前聊天正在发送前重传附件（[UploadProgress.Preparing]）时退回来的提问：之后 [beginTurn] 会清空输入栏，现在放回去会被一起清掉，
     * 所以等上传结束（发出、失败或离开后不发）再放。
     */
    private val pendingRestores = mutableListOf<Restore>()

    private fun restoreDraft(turn: Turn) = restoreDraft(turn.restore)

    /** 没发出去的原文和附件放回输入栏，排在等待期间新写的字和新加的附件前面。 */
    private fun restoreDraft(restore: Restore) {
        if (_state.value.upload != null) {
            pendingRestores += restore
            return
        }
        // 带引用的提问：引用回到输入栏上方，输入栏只放提问。等待期间已经选了别的引用时留着它，
        // 被拒的提问连同引用块整段放回输入栏（网页 restoreComposerText 同样）。
        val text = if (_state.value.quote != null && restore.quote != null) ChatQuote.compose(restore.quote, restore.text) else restore.text
        updateDraft(mergeRejectedDraft(text, draft))
        _state.update { state ->
            state.copy(
                quote = state.quote ?: restore.quote,
                files = if (restore.files.isEmpty()) state.files
                else restore.files + state.files.filterNot { current -> restore.files.any { it.uri == current.uri } },
                // 笔记也排在前面；合起来超过上限也不删减（发送前提示用户移除，网页同样）。
                attachedPages = mergeRestoredPages(restore.pages, state.attachedPages),
            )
        }
        saveQuote()
        // 放回来的附件的凭证已经被这次发送用掉（服务端处理完就删）：重新上传。
        syncUploads()
    }

    /** 准备阶段结束了：放回等着的提问和排队中的系统分享。 */
    private fun flushRestores() {
        if (_state.value.upload != null) return
        if (pendingRestores.isNotEmpty()) {
            val restores = pendingRestores.toList()
            pendingRestores.clear()
            restores.forEach(::restoreDraft)
        }
        if (pendingShares.isNotEmpty()) {
            val shares = pendingShares.toList()
            pendingShares.clear()
            shares.forEach(::applyIncomingShare)
        }
    }

    /**
     * 这边自己取消了回答（没能请服务端停止时的后备路径；请到了的话流正常结束，走 [reconcile]）。
     * 服务端可能已经把生成的部分存下：本机收到过内容时，等那条新回答出现再换成服务器版本（网页 finishStoppedStream），
     * 免得屏幕上的半截文字消失；一直没等到就保留本机这份。什么都没收到时不知道服务端的状态，不动画面。
     * 期间又在这个聊天里发送就作废。
     */
    private fun reconcileStopped(sessionId: String?, hasAnswer: Boolean, knownBefore: Set<String>) {
        val finished = sessionId ?: return
        refreshSessions()
        if (!hasAnswer) return
        reconcileJobs.remove(finished)?.cancel()
        val startedEpoch = epoch
        // 重新生成时原来的回答已经从画面上拿掉，但服务端还显示着它：它不是新存下的回答。
        val known = cache[finished].orEmpty().mapTo(knownBefore.toMutableSet()) { it.id }
        val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            for (wait in STOP_SYNC_WAITS) {
                delay(wait)
                val cacheToken = dataCache?.token()
                val list = runCatching { readHistory(finished) }.getOrNull()
                ensureActive()
                if (startedEpoch != epoch || finished in streams) return@launch
                if (list == null) continue
                val last = list.messages.lastOrNull()
                if (!(last != null && last.role.equals("ASSISTANT", ignoreCase = true) && last.id !in known)) continue
                applyLoaded(finished, list, cacheToken)
                break
            }
        }
        reconcileJobs[finished] = job
        job.invokeOnCompletion { if (reconcileJobs[finished] === job) reconcileJobs.remove(finished) }
        job.start()
    }

    // ---- 重新生成、编辑、版本切换、分支（网页 page.tsx 的 rerunTurn / showVersion / branchChat） ----

    /** 用现在选的模型和推理强度重做这条回答。原来的回答留在服务端，用「‹ 2/3 ›」切回去。 */
    fun regenerate(messageId: String) = rerun(messageId, null)

    /** 改写自己的提问并重新回答。原来的提问和它后面的对话留在服务端，用「‹ 2/3 ›」切回去。 */
    fun editMessage(messageId: String, text: String) {
        val content = text.trim()
        if (content.isNotEmpty()) rerun(messageId, content)
    }

    private fun rerun(messageId: String, text: String?) {
        val current = _state.value
        val sessionId = current.activeSessionId ?: return
        if (!current.canStartTurn) return
        if (versionJob?.isActive == true) return
        val before = cache[sessionId].orEmpty()
        val index = before.indexOfFirst { it.id == messageId }
        val target = before.getOrNull(index) ?: return
        if (target.role != (if (text != null) MessageRole.User else MessageRole.Assistant)) return
        loadJob?.cancel()
        reconcileJobs.remove(sessionId)?.cancel()
        flashOutcome(sessionId, null)

        // 从这条消息起先从画面上拿掉，放上新版本的位置；服务端只是把它们隐藏，不删除。
        val modelId = current.selectedModel?.id
        val assistantId = "$LOCAL_ID_PREFIX${++localIds}"
        val userId = "$LOCAL_ID_PREFIX${++localIds}"
        val edited = text?.let { target.copy(id = userId, key = userId, content = it, versions = null) }
        setCached(
            sessionId,
            before.take(index) + listOfNotNull(edited) +
                UiMessage(assistantId, MessageRole.Assistant, "", streaming = true, modelId = modelId.takeUnless { current.selectedModel?.isAuto == true }),
        )
        _state.update { it.copy(notice = null, reveal = null, rejectedEdit = null) }
        val request = ChatRequest(
            message = text.orEmpty(),
            sessionId = sessionId,
            model = modelId,
            reasoning = current.selectedReasoning,
            webSearch = current.selectedModel.webSearchMode,
            edit = messageId.takeIf { text != null },
            regenerate = messageId.takeIf { text == null },
        )
        val run = TurnRun(sessionId, epoch)
        val turn = Turn(
            assistantId, userId, Restore("", emptyList(), emptyList()), before = before,
            edit = text?.let { RejectedEdit(messageId, it) },
        )
        launchTurn(run) { runStream(run, turn, request) }
    }

    private var versionJob: Job? = null
    private var versionSessionId: String? = null
    private var rejectedEditTokens = 0L

    /** 显示另一个版本（编辑前的提问、之前的回答），它后面的对话一起换。 */
    fun showVersion(messageId: String) {
        val current = _state.value
        val sessionId = current.activeSessionId ?: return
        if (current.sending || current.messagesLoading || sessionId in streams || versionJob?.isActive == true) return
        loadJob?.cancel()
        reconcileJobs.remove(sessionId)?.cancel()
        flashOutcome(sessionId, null)
        _state.update { it.copy(notice = null, reveal = null) }
        val identity = epoch
        versionSessionId = sessionId
        lateinit var job: Job
        job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            try {
                val cacheToken = dataCache?.token()
                val result = runCatching {
                    backend.showVersion(sessionId, messageId)
                    readHistory(sessionId)
                }
                ensureActive()
                if (identity != epoch) return@launch
                result
                    .onSuccess { list -> if (sessionId !in streams) applyLoaded(sessionId, list, cacheToken) }
                    .onFailure { error ->
                        val detail = (error as? ApiException)?.message ?: VERSION_SWITCH_FAILED
                        _state.update { if (it.activeSessionId == sessionId) it.copy(notice = ComposerNotice.Failed(detail)) else it }
                    }
            } finally {
                if (versionJob === job) {
                    versionJob = null
                    versionSessionId = null
                    syncBusy()
                }
            }
        }
        versionJob = job
        job.start()
        syncBusy()
    }

    private var branchJob: Job? = null

    /** 把到这条回答为止的对话复制成一个新聊天并打开它（[title] 是界面按语言拼好的「分支 · 原标题」）。原聊天不变。 */
    fun branch(messageId: String, title: String) {
        val sessionId = _state.value.activeSessionId ?: return
        if (branchJob?.isActive == true) return
        _state.update { it.copy(notice = null) }
        val navigation = navigationCount
        val identity = epoch
        branchJob = viewModelScope.launch {
            val result = runCatching { backend.branchSession(sessionId, messageId, title) }
            ensureActive()
            // 等待期间登录 / 退出了：那是之前身份的聊天，不放进现在的列表。
            if (identity != epoch) return@launch
            result
                .onSuccess { session ->
                    // 等待期间去了别的聊天：只加进列表，不把用户拉走。
                    if (navigation != navigationCount) return@onSuccess addCreatedSession(session)
                    _state.update { it.copy(sessions = listOf(session) + it.sessions.filterNot { s -> s.id == session.id }) }
                    openSession(session.id)
                    if (sessionsJob?.isActive == true) refreshSessions()
                }
                .onFailure { error ->
                    val detail = (error as? ApiException)?.message ?: BRANCH_FAILED
                    _state.update { if (it.activeSessionId == sessionId) it.copy(notice = ComposerNotice.Failed(detail)) else it }
                }
        }
    }

    /**
     * 回答正常结束、服务端发来完成事件时：普通发送（没有附件、没有别的版本、没有提案、存在显示中的分支上）直接把本机的
     * 两条消息换成服务端 ID（key 不变，行不重建；"存到笔记"跟着换 ID），并更新列表里这一行（标题、图标、更新时间），
     * 不再重读消息和会话列表（网页 applyTurnDone）。做不到时返回 false，由 [reconcile] 在后台重读。
     */
    private fun applyDone(key: String, outcome: TurnOutcome): Boolean {
        val done = outcome.done ?: return false
        val turn = outcome.turn ?: return false
        if (done.sessionId != key) return false
        val list = cache[key] ?: return false
        if (done.generatedImage != null && list.any { it.id == turn.assistantId && it.images.isNotEmpty() }) {
            // 先让举报等操作用上已保存的 ID，仍在后台读取附件、版本和提案。
            setCached(key, list.map {
                when (it.id) {
                    turn.assistantId -> it.copy(id = done.assistantMessageId)
                    turn.userId -> it.copy(id = done.userMessageId)
                    else -> it
                }
            })
            if (list.any { it.id == turn.userId }) onMessageIdChanged(key, turn.userId, done.userMessageId)
            onMessageIdChanged(key, turn.assistantId, done.assistantMessageId)
            return false
        }
        if (!done.reconcilesLocally || turn.restore.files.isNotEmpty() || turn.before != null) return false
        val userIndex = list.indexOfFirst { it.id == turn.userId }
        if (userIndex < 0 || list.none { it.id == turn.assistantId }) return false
        // 提问前面那条要和服务端的父节点一致：前一回合的对账被取消（还是本机 ID）、别的设备加了消息时就重读。
        // A quick follow-up cancels the first history refresh. Fetch again
        // until we have authoritative versions and attachments for the image.
        if (userIndex > 0 && list[userIndex - 1].images.isNotEmpty() &&
            serverMessages[key]?.lastOrNull()?.id != list[userIndex - 1].id) return false
        val before = if (userIndex > 0) list[userIndex - 1].id else ROOT_PARENT_ID
        if (done.parentId == null || before != done.parentId) return false
        reconcileJobs.remove(key)?.cancel()
        val reconciled = list.map { message ->
            when (message.id) {
                turn.userId -> message.copy(id = done.userMessageId)
                turn.assistantId -> message.copy(id = done.assistantMessageId)
                else -> message
            }
        }
        setCached(key, reconciled)
        onMessageIdChanged(key, turn.userId, done.userMessageId)
        onMessageIdChanged(key, turn.assistantId, done.assistantMessageId)
        persistDoneTurn(key, done, turn, userIndex, reconciled)
        applyDoneToSessions(done, turn.titleMark)
        return true
    }

    /**
     * 本机对上了的这一回合接在服务端版本后面，记下并存进磁盘缓存（网页 applyTurnDone 之后的写入），下次打开时不用等网络。
     * 前面接不上（不是服务端的版本）、或这一回合有本机还原不了的东西（失败、图片、提案）时不存，下次打开照常重读。
     */
    private fun persistDoneTurn(key: String, done: ChatStreamDone, turn: Turn, userIndex: Int, messages: List<UiMessage>) {
        val user = messages.getOrNull(userIndex)?.takeIf { it.id == done.userMessageId }
        val assistant = messages.firstOrNull { it.id == done.assistantMessageId }
        val prior = if (userIndex == 0) emptyList() else serverMessages[key]?.takeIf { it.size == userIndex && it.last().id == done.parentId }
        val activity = assistant?.activity?.takeIf { it.isNotEmpty() }?.let { Activity.encodeStored(it) }
        if (
            user == null || assistant == null || prior == null || user.attachments.isNotEmpty() ||
            (assistant.activity.isNotEmpty() && activity == null) ||
            assistant.errorDetail != null || assistant.failure != null || assistant.usageLimit || assistant.isImageAnswer || assistant.proposals.isNotEmpty()
        ) {
            serverMessages.remove(key)
            return
        }
        val list = prior +
            MessageDto(id = done.userMessageId, role = "USER", content = user.content, pages = user.pages) +
            MessageDto(
                id = done.assistantMessageId, role = "ASSISTANT", content = assistant.content,
                model = assistant.modelId, reasoningEffort = assistant.reasoningEffort, thinkingMs = assistant.thinkingMs, activity = activity,
            )
        serverMessages[key] = list
        diskShown -= key
        val token = turn.cacheToken ?: return
        dataCache?.store(PersistentCache.Kind.Messages, key, list, MESSAGE_LIST, token)
    }

    /** 列表里这一行换成完成事件的标题、更新时间（还没有图标时才用 AI 选的图标）。列表里还没有这个聊天时重读列表。 */
    private fun applyDoneToSessions(done: ChatStreamDone, titleMark: Long) {
        if (_state.value.sessions.none { it.id == done.sessionId }) {
            refreshSessions()
            return
        }
        patchSessions { list ->
            list.map { row ->
                if (row.id != done.sessionId) row else row.copy(
                    // 发送开始后用户改过名就不覆盖（服务端读标题之后才保存的改名）。
                    title = done.title?.takeIf { (titleEdits[row.id] ?: -1L) <= titleMark } ?: row.title,
                    icon = if (row.icon == null && done.icon != null) done.icon else row.icon,
                    updatedAt = done.updatedAt ?: row.updatedAt,
                )
            }
        }
    }

    /**
     * 正常结束时用服务器上保存的版本对账（拿到真实 ID、生成的图片、思考时长），只换这个聊天自己的缓存，
     * 不管用户现在看的是哪个聊天（网页 refreshSessionMessages）。
     * 被停止时走 [reconcileStopped]：要等服务端把半截回答存好，换早了屏幕上的文字会凭空消失。
     */
    private fun reconcile(sessionId: String?, completed: Boolean) {
        val finished = sessionId ?: return
        refreshSessions()
        if (!completed) return
        reconcileJobs.remove(finished)?.cancel()
        val startedEpoch = epoch
        val job = viewModelScope.launch(start = CoroutineStart.LAZY) {
            val cacheToken = dataCache?.token()
            val list = runCatching { readHistory(finished) }.getOrNull()
            ensureActive()
            // 这期间换了身份或又在这个聊天里发了新消息：快照是旧的，不用；空列表也不冲掉本机已收到的回答。
            if (startedEpoch == epoch && list != null && list.messages.isNotEmpty() && finished !in streams) applyLoaded(finished, list, cacheToken)
        }
        reconcileJobs[finished] = job
        job.invokeOnCompletion { if (reconcileJobs[finished] === job) reconcileJobs.remove(finished) }
        job.start()
    }

    private suspend fun runStream(run: TurnRun, turn: Turn, request: ChatRequest): TurnOutcome {
        val assistantId = turn.assistantId
        val pending = StringBuilder()
        // 过程事件（推理摘要是很碎的增量）和正文一起攒着，每次刷新只重组一次（网页每次 read 合并一次）。
        val activityEvents = mutableListOf<ActivityEvent>()
        var sessionId = request.sessionId
        var failure: Throwable? = null
        var streamFailed = false
        var completed = false
        var stopped = false
        var done: ChatStreamDone? = null
        val startedAt = System.currentTimeMillis()
        updateAssistant(run, assistantId) { it.copy(startedAt = startedAt) }

        fun flush(startImage: Boolean = false) {
            if (!startImage && pending.isEmpty() && activityEvents.isEmpty()) return
            val chunk = pending.toString()
            pending.setLength(0)
            val events = activityEvents.toList()
            activityEvents.clear()
            val receivedAt = System.currentTimeMillis()
            updateAssistant(run, assistantId) {
                it.copy(
                    content = it.content + chunk,
                    activity = Activity.apply(it.activity, events),
                    generatingImage = it.generatingImage || startImage,
                    imageTurn = it.imageTurn || startImage,
                    thinkingMs = it.thinkingMs ?: if (startImage || chunk.isNotEmpty()) receivedAt - startedAt else null,
                )
            }
        }

        try {
            awaitSessionsRequest()
            val resolved = if (request.model == null) {
                val (model, reasoning) = initialSelection.await()
                request.copy(model = model?.id, reasoning = reasoning, webSearch = model.webSearchMode)
            } else request
            // 之前只是在等会话或模型列表，点停止应立即取消，不能在列表返回后再发送。
            chatJobs += run.job
            coroutineScope {
                val ticker = launch {
                    while (true) {
                        delay(flushIntervalMs)
                        flush()
                    }
                }
                try {
                    backend.streamChat(resolved).firstOrNull { event ->
                        when (event) {
                            is ChatStreamEvent.Started -> if (sessionId == null && event.sessionId != null) {
                                sessionId = event.sessionId
                                migrate(run, event.sessionId)
                                refreshSessions()
                            }
                            is ChatStreamEvent.Delta -> pending.append(event.text)
                            ChatStreamEvent.ImageGenerating -> flush(startImage = true)
                            // 进度条与提案卡片的事件；服务端追加的失败文的位置另外记下，并把本回合标为出错（不播完成反馈）。
                            is ChatStreamEvent.Activity -> {
                                val parsed = Activity.parseEvent(event.payload)
                                if (parsed != null) {
                                    if (parsed is ActivityEvent.Failure) streamFailed = true
                                    activityEvents += parsed
                                }
                                FailureInfo.from(event.payload)?.let { failureInfo ->
                                    streamFailed = true
                                    updateAssistant(run, assistantId) { it.copy(failure = failureInfo) }
                                }
                            }
                            // 回答已保存：服务端 ID、标题和更新时间，结束后用来对上本机显示。
                            is ChatStreamEvent.Done -> {
                                val info = event.info
                                done = info
                                // 在清理无正文的临时消息之前交付成图。只接受同一会话、当前分支的私有附件地址。
                                val image = info.generatedImage
                                if (info.active && info.sessionId == run.key && image != null && image.mimeType == "image/png" &&
                                    image.id.matches(Regex("[a-zA-Z0-9_-]+")) &&
                                    image.dataUrl == "/api/attachments/${image.id}/image"
                                ) {
                                    flush()
                                    val saved = image.copy(dataUrl = backend.absoluteUrl(image.dataUrl))
                                    updateAssistant(run, assistantId) {
                                        it.copy(generatingImage = false, images = listOf(saved), imageTurn = true)
                                    }
                                }
                            }
                        }
                        // The committed answer is final even if the connection resets before EOF.
                        event is ChatStreamEvent.Done
                    }
                } finally {
                    ticker.cancel()
                }
            }
            completed = true
        } catch (cancelled: CancellationException) {
            // 用户点了停止：保留已经收到的文字。
            stopped = true
        } catch (error: Throwable) {
            failure = error
        } finally {
            val dispatched = chatJobs.remove(run.job)
            withContext(NonCancellable) {
                if (stopped && !dispatched) {
                    if (run.epoch == epoch) restoreUnsentTurn(run, turn, request)
                } else {
                    flush()
                    finishAssistant(run, turn, failure, done?.takeIf { it.active && it.sessionId == run.key })
                }
            }
        }
        // 停止时本机还留着这条回答（有正文或提案）：服务端也会把它存下来。
        val hasAnswer = stopped && cache[run.key]?.any { it.id == assistantId && (it.content.isNotBlank() || it.images.isNotEmpty() || it.proposals.isNotEmpty() || it.activity.any { step -> step is ActivityStep.ProposalStep }) } == true
        // 编辑 / 重新生成没开始就失败：finishAssistant 已经退回原样，再核对一次服务端的状态。
        val resync = failure != null && turn.before != null && cache[run.key]?.none { it.id == assistantId } == true
        return TurnOutcome(
            sessionId, completed, streamFailed = streamFailed, stopped = stopped, hasAnswer = hasAnswer, resync = resync,
            knownBefore = turn.before.orEmpty().mapTo(mutableSetOf()) { it.id },
            done = done, turn = turn,
        )
    }

    private fun restoreUnsentTurn(run: TurnRun, turn: Turn, request: ChatRequest) {
        if (turn.before != null) {
            setCached(run.key, turn.before)
            if (turn.edit != null) {
                if (keyOf(_state.value) == run.key) {
                    _state.update { it.copy(rejectedEdit = turn.edit, rejectedEditToken = ++rejectedEditTokens) }
                } else {
                    restoreDraft(Restore(turn.edit.text, emptyList(), emptyList()))
                }
            }
            return
        }
        updateCached(run.key) { list -> list.filterNot { it.id == turn.userId || it.id == turn.assistantId } }
        if (request.uploads.isNotEmpty()) viewModelScope.launch { runCatching { backend.discardUploads(request.uploads) } }
        restoreDraft(turn)
        dropLeftNewChat(run.key)
    }

    private fun updateAssistant(run: TurnRun, id: String, transform: (UiMessage) -> UiMessage) {
        if (run.epoch != epoch) return
        updateCached(run.key) { list -> list.map { if (it.id == id) transform(it) else it } }
    }

    private fun toUiMessage(dto: MessageDto) = UiMessage(
        id = dto.id,
        role = when (dto.role.uppercase()) {
            "USER" -> MessageRole.User
            "ASSISTANT" -> MessageRole.Assistant
            else -> MessageRole.System
        },
        content = dto.content,
        attachments = dto.attachments.map { it.copy(dataUrl = it.dataUrl?.let(backend::absoluteUrl)) },
        images = dto.generatedImages.map { it.copy(dataUrl = backend.absoluteUrl(it.dataUrl)) },
        pages = dto.pages,
        thinkingMs = dto.thinkingMs,
        modelId = dto.model,
        reasoningEffort = dto.reasoningEffort,
        failure = FailureInfo.fromActivity(dto.activity),
        activity = Activity.parseStored(dto.activity),
        proposals = Activity.parseStoredProposals(dto.proposals),
        versions = dto.versions,
        savedPageId = dto.savedPageId,
    )

    companion object {
        private const val DRAFT_KEY = "draft"

        private val SESSION_LIST = ListSerializer(SessionSummary.serializer())
        private val MESSAGE_LIST = ListSerializer(MessageDto.serializer())

        /** 本机改了会话列表后，等这么久没再改才写磁盘缓存。 */
        private const val PERSIST_DEBOUNCE_MS = 300L
        private const val QUOTE_KEY = "quote"

        /** 还没有会话 ID 的新聊天的本机键前缀（服务端的 ID 不会这样开头）。 */
        private const val NEW_CHAT_PREFIX = "new-chat:"

        /** 本机先放进对话的消息的 ID 前缀（服务端的 ID 不会这样开头）。 */
        private const val LOCAL_ID_PREFIX = "local-"

        /** 自己取消回答后，等服务端存好半截回答再对账：每次读取前等的毫秒数（网页 finishStoppedStream 的 500 / 1000 / 2000）。 */
        private val STOP_SYNC_WAITS = listOf(500L, 1000L, 2000L)

        /** 请服务端停止后，最多等这么久让回答自己结束（网页 8 秒），每隔一小段看一次。 */
        private const val STOP_WAIT_MS = 8000L
        private const val STOP_WAIT_STEP_MS = 200L

        /** 网页字典里的原句（译文在 system-text.json），服务端没给出原因时用。 */
        internal const val VERSION_SWITCH_FAILED = "Could not switch versions. Try again."
        internal const val BRANCH_FAILED = "Could not branch this chat. Try again."

        /** 被拒的提问的笔记排在前面，等待期间新选的笔记接在后面（同一篇只留一份；网页 setAttachedPages 的合并）。 */
        internal fun mergeRestoredPages(restored: List<ChatProjectNote>, current: List<ChatProjectNote>): List<ChatProjectNote> =
            if (restored.isEmpty()) current else restored + current.filterNot { page -> restored.any { it.id == page.id } }

        /** 被拒的原文 + 等待期间写的字（网页 page.tsx 的 restored）。 */
        internal fun mergeRejectedDraft(rejected: String, typedMeanwhile: String): String =
            if (typedMeanwhile.isNotBlank()) rejected.trimEnd() + "\n\n" + typedMeanwhile else rejected

        val Factory = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>, extras: CreationExtras): T {
                val app = extras[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as NoteFableApp
                return ChatViewModel(
                    app.api,
                    PrefsSettingsStore(app),
                    bundledModels = {
                        app.assets.open("models.json").use {
                            com.kakumine.notefable.data.NoteFableJson.decodeFromString<com.kakumine.notefable.data.ModelsResponse>(it.readBytes().decodeToString())
                        }
                    },
                    savedState = extras.createSavedStateHandle(),
                    saveIcon = com.kakumine.notefable.data.SessionsApi(app.api.http)::updateSessionIcon,
                    answerExports = app.answerExports(),
                    allowPrefetch = { isPrefetchAllowedOnDevice(app) },
                    dataCache = app.dataCache,
                ) as T
            }
        }
    }
}

/**
 * 回答失败时显示在"Request failed: …"后面的原因。连不上服务器或流中途断开（断网、域名解析失败、连接被拒/重置/超时、
 * TLS 握手失败、意外断流 EOF / ProtocolException / HTTP2 断连等）时，OkHttp 的原句是英文技术信息（常带着主机地址或 URL），
 * 统一换成网页字典里的 [CONNECTION_FAILED]，界面按语言显示译文；
 * 服务端返回的业务错误（[ApiException]）和其它有意义的异常保持原句，和网页一样。
 */
internal fun chatFailureDetail(error: Throwable): String = when {
    error is ApiException -> error.message ?: error.javaClass.simpleName
    isConnectionFailure(error) -> CONNECTION_FAILED
    else -> error.message ?: error.javaClass.simpleName
}

private fun isConnectionFailure(error: Throwable): Boolean {
    var current: Throwable? = error
    var depth = 0
    while (current != null && depth < 8) {
        if (current is ApiException) return false
        when (current) {
            is java.net.UnknownHostException,
            is java.net.SocketException,
            is java.io.InterruptedIOException,
            is javax.net.ssl.SSLException,
            is java.io.EOFException,
            is java.net.ProtocolException -> return true
        }
        if (current is java.io.IOException) {
            if (current.javaClass.name.startsWith("okhttp3.")) return true
            val message = current.message?.trim()
            if (message.isNullOrEmpty() || isTransportDisconnectMessage(message)) return true
        }
        current = current.cause
        depth++
    }
    return false
}

private fun isTransportDisconnectMessage(message: String): Boolean {
    val lower = message.lowercase()
    return lower.contains("unexpected end of stream") ||
        lower.contains("http://") ||
        lower.contains("https://") ||
        lower.contains("failed to connect") ||
        lower.contains("connection reset") ||
        lower.contains("broken pipe") ||
        lower.contains("stream was reset") ||
        lower.contains("software caused connection abort") ||
        lower.contains("network is unreachable") ||
        lower.contains("host unreachable")
}

/** 网页字典里的 "Check your connection and try again."（界面用 R.string.check_connection 显示译文）。 */
internal const val CONNECTION_FAILED = "Check your connection and try again."

/**
 * 服务端给新聊天起的初始标题（网页 src/app/api/chat/wire.ts 的 makeTitle）：去掉开头的引用块，空白合成一个空格，最多 42 个字符。
 * 第一条被收下、列表刷新之前，列表里先放的那一行用它。
 */
internal fun newChatTitle(message: String): String {
    val compact = ChatQuote.split(message).second.replace(Regex("\\s+"), " ").trim()
    return if (compact.length > 42) compact.substring(0, 42) + "..." else compact.ifEmpty { "New chat" }
}

/**
 * 对账：先按服务端 ID 沿用旧列表里已有的 key（之前的回合对账过、key 还是 `local-N` 的消息，不能退回服务端 ID 而重建，
 * 否则它进行中的下载等界面状态会被丢掉）。再处理刚发送的这一回合：服务端列表末尾就是它，从两边末尾往前，
 * 旧列表里还是本地 ID 且角色相同的消息，把它的 key 交给服务端的那条（见 [UiMessage.key]）。
 */
internal fun carryLocalKeys(old: List<UiMessage>, loaded: List<UiMessage>): List<UiMessage> {
    // Failed or stopped image turns have no attachment in history.
    fun UiMessage.carryFrom(previous: UiMessage) = copy(
        key = previous.key,
        imageTurn = imageTurn || (previous.imageTurn && previous.images.isEmpty() && previous.content == content),
    )
    val byId = old.asSequence().filter { !it.id.startsWith("local-") && it.key != it.id }.associateBy { it.id }
    val result = loaded.mapTo(mutableListOf()) { m -> byId[m.id]?.let { m.carryFrom(it) } ?: m }
    var i = old.lastIndex
    var j = result.lastIndex
    while (i >= 0 && j >= 0 && old[i].id.startsWith("local-") && old[i].role == result[j].role) {
        result[j] = result[j].carryFrom(old[i])
        i--
        j--
    }
    return result
}

// History may arrive before the first frame with the result. Keep the matching original
// only in the visible turn, never in the list of cached conversations.
internal fun withDeliveredImage(old: List<UiMessage>, saved: List<UiMessage>): List<UiMessage> {
    val local = old.lastOrNull()?.takeIf { it.id.startsWith("local-") } ?: return saved
    val image = local.images.singleOrNull()?.takeIf { it.dataUrl.startsWith("data:") } ?: return saved
    val current = saved.lastOrNull() ?: return saved
    if (current.key != local.key || image.id != current.images.singleOrNull()?.id) return saved
    return saved.toMutableList().apply { this[lastIndex] = current.copy(images = local.images) }
}

/** 这次对账里从本地 ID 换成服务端 ID 的消息：(旧 ID, 新 ID)。 */
internal fun replacedLocalIds(old: List<UiMessage>, merged: List<UiMessage>): List<Pair<String, String>> {
    val oldByKey = old.filter { it.id.startsWith("local-") }.associateBy { it.key }
    return merged.mapNotNull { m -> oldByKey[m.key]?.takeIf { it.id != m.id }?.let { it.id to m.id } }
}
