package com.kakumine.notefable.ui

import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import com.kakumine.notefable.R
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectFileSummary
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.PersistentCache
import com.kakumine.notefable.data.ProjectChange
import com.kakumine.notefable.data.ProjectsApi
import com.kakumine.notefable.data.ProjectsBackend
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.SessionsApi
import com.kakumine.notefable.data.SessionsBackend
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.builtins.ListSerializer

/**
 * 侧栏里显示的错误。[detail] 是服务端的英文原句（显示前用系统文词典翻译）；没有时显示 [fallback]，
 * 也就是网页在同一处用的 msg() 句子。
 */
data class SidebarError(val detail: String?, @StringRes val fallback: Int) {
    companion object {
        fun of(error: Throwable, @StringRes fallback: Int) =
            SidebarError((error as? ApiException)?.message?.takeIf { it.isNotBlank() }, fallback)
    }
}

/** 拖动排序：把 [id] 放到 [targetId] 的前 / 后（网页 ReorderRequest）。 */
data class ReorderMove(val id: String, val targetId: String, val after: Boolean)

/** 聊天主画面当前显示的项目页面（独立项目主页或全部项目总览）。null 表示显示普通聊天。 */
sealed interface ProjectSurface {
    data class Hub(val projectId: String, val focusTick: Long = 0L) : ProjectSurface
    data object Overview : ProjectSurface
}

data class SidebarUiState(
    val projects: List<ChatProjectSummary> = emptyList(),
    /** 项目列表读不到（网页 "Could not load projects. Refresh to retry."）。 */
    val projectsFailed: Boolean = false,
    /** 折叠着的项目。和网页一样只记在内存里。 */
    val collapsed: Set<String> = emptySet(),
    /** 折叠着的聊天分区（"pinned" / "projects" / "chats"）。 */
    val collapsedSections: Set<String> = emptySet(),
    /** 当前打开的项目主页或全部项目总览。 */
    val surface: ProjectSurface? = null,
    /** 项目列表是否已至少成功读过一次（用于区分未加载与空列表）。 */
    val projectsLoaded: Boolean = false,
    /** 项目列表是否正在请求中（用于区分首次加载中与失败）。 */
    val projectsLoading: Boolean = false,
    /** 工作区页面变动序号（增删改移动页面时自增，通知开着的 Project Hub 刷新详情）。 */
    val detailRevision: Int = 0,
    /** 有一次 POST /api/sessions/reorder 或 /api/chat-projects/reorder 还没完：这时再排序会提示等上一次完成。 */
    val reorderBusy: Boolean = false,
    /** 正在移动的聊天：这些行不能拖（网页每个 ReorderRowButton 自己的 busy）。 */
    val moveBusy: Set<String> = emptySet(),
    /** 拖动失败的行和原因（网页 ReorderRowButton 的 list-reorder-error）。 */
    val reorderError: Pair<String, SidebarError>? = null,
    /** 在项目里新建聊天失败（网页把它显示在输入栏上方；原生显示在侧栏 Projects 下面）。 */
    val createError: SidebarError? = null,
)

/** 项目列表排序（与网页 sortProjects / 服务端 PROJECT_ORDER_BY 一致）：置顶在前，再按 position 升序，同值保持服务端返回/创建顺序。 */
fun orderedProjects(projects: List<ChatProjectSummary>): List<ChatProjectSummary> =
    projects.sortedWith(
        compareByDescending<ChatProjectSummary> { it.pinned }
            .thenBy { it.position },
    )

/** 侧栏里每个分组按网页的顺序：置顶在前，然后 position 升序，再按更新时间新的在前。 */
fun orderedSessions(sessions: List<SessionSummary>): List<SessionSummary> =
    sessions.sortedWith(
        compareByDescending<SessionSummary> { it.pinned }
            .thenBy { it.position }
            .thenByDescending { it.updatedAt },
    )

/** 侧栏分组（网页 ChatSidebar）：Pinned、各项目里没置顶的、Chats（没项目或项目已不存在）。 */
data class SidebarGroups(
    val pinned: List<SessionSummary>,
    val byProject: Map<String, List<SessionSummary>>,
    /** 项目里有聊天但全都置顶了：显示 "All chats pinned" 而不是 "No chats"。 */
    val allPinned: Set<String>,
    val loose: List<SessionSummary>,
) {
    companion object {
        fun of(sessions: List<SessionSummary>, projects: List<ChatProjectSummary>): SidebarGroups {
            val ordered = orderedSessions(sessions)
            val known = projects.mapTo(HashSet()) { it.id }
            return SidebarGroups(
                pinned = ordered.filter { it.pinned },
                byProject = projects.associate { project -> project.id to ordered.filter { it.projectId == project.id && !it.pinned } },
                allPinned = projects.filter { p -> ordered.any { it.projectId == p.id } && ordered.none { it.projectId == p.id && !it.pinned } }
                    .mapTo(HashSet()) { it.id },
                loose = ordered.filter { !it.pinned && (it.projectId == null || it.projectId !in known) },
            )
        }
    }
}

/**
 * 项目设置要保存的改动（网页 ChatProjectSettings.save）：只发改了的字段；参考笔记是整体替换，没动就不发。
 * 返回 null 表示什么都没改，直接关闭。
 */
data class ProjectSettingsChanges(val instructions: String?, val noteIds: List<String>?)

fun projectSettingsChanges(initial: ChatProjectDetail, instructions: String, selected: List<ChatProjectNote>): ProjectSettingsChanges? {
    val text = instructions.trim()
    val newInstructions = text.takeIf { it != (initial.instructions ?: "") }
    val ids = selected.map { it.id }
    val newIds = ids.takeIf { it != initial.notes.map { note -> note.id } }
    return if (newInstructions == null && newIds == null) null else ProjectSettingsChanges(newInstructions, newIds)
}

/** 想关项目设置时（返回键、点遮罩、取消）要做的事（网页 projectSettingsDismissStep）。 */
enum class ProjectSettingsDismiss { Stay, Confirm, Close }

/** 保存中不关（结果没处显示）；有没保存的改动时不悄悄丢掉，先把底栏换成“未保存的更改”确认；否则关闭。 */
fun projectSettingsDismissStep(busy: Boolean, dirty: Boolean): ProjectSettingsDismiss = when {
    busy -> ProjectSettingsDismiss.Stay
    dirty -> ProjectSettingsDismiss.Confirm
    else -> ProjectSettingsDismiss.Close
}

/** 想关的次数（底栏确认的晃动）。改动全撤回后归零，免得再改一个字时没想关也出确认（网页 projectSettingsAttention）。 */
fun projectSettingsAttention(attention: Int, dirty: Boolean): Int = if (dirty) attention else 0

private const val MAX_CACHED_PROJECT_DETAILS = 40

private val PROJECT_LIST = ListSerializer(ChatProjectSummary.serializer())

/** 本机改了项目列表后，等这么久没再改才写磁盘缓存。 */
private const val PERSIST_DEBOUNCE_MS = 300L

/**
 * 侧栏的聊天整理：置顶、改名、移到项目、删除、拖动排序，以及聊天项目（新建、改名、删除、设置）。
 * 接口在 [SessionsBackend] / [ProjectsBackend]；会话列表本身仍在 [ChatViewModel]，成功后通过它的几个小入口更新。
 */
class SidebarViewModel(
    private val sessions: SessionsBackend,
    private val projectsApi: ProjectsBackend,
    private val chat: ChatViewModel,
    private val workspacePages: () -> List<ChatProjectNote>? = { null },
    /** 项目列表的磁盘缓存（data/PersistentCache.kt）；null 时不用（测试）。 */
    private val dataCache: PersistentCache? = null,
) : ViewModel() {
    private val _state = MutableStateFlow(SidebarUiState())

    /** 项目列表是否已从服务端读到过（磁盘缓存来的不算）。 */
    private var projectsFromServer = false

    /** 最近一次从服务端读到项目列表时的缓存凭证：之后本机的改动带着它存；还没读到时为 null。 */
    private var projectsCacheToken: PersistentCache.Token? = null

    private val removeWipeListener: (() -> Unit)? = dataCache?.addWipeListener { onCacheWiped() }
    val state: StateFlow<SidebarUiState> = _state.asStateFlow()

    private var projectsJob: Job? = null

    /** 身份代数：登录 / 退出后，旧身份下发出的请求结果直接丢弃。 */
    private var generation = 0

    /** 项目被删除时通知工作区把该项目的页面移出项目（不需手动刷新）。 */
    var onProjectDeletedNotes: ((String) -> Unit)? = null

    // 仅内存 SWR 缓存：按项目 ID 缓存项目详情，以及未加载工作区时的页面列表兜底缓存。换身份立即清空。
    private val projectDetailCache = LinkedHashMap<String, ChatProjectDetail>()
    private var pickerPagesCache: List<ChatProjectNote>? = null

    init {
        if (dataCache != null) {
            hydrateProjects(dataCache)
            persistProjects(dataCache)
        }
        refreshProjects()
    }

    /** 冷启动：服务端的项目列表回来之前先显示磁盘缓存里的（属于现在这个身份时）。 */
    private fun hydrateProjects(dataCache: PersistentCache) {
        val gen = generation
        viewModelScope.launch {
            val stored = dataCache.read(PersistentCache.Kind.Lists, PersistentCache.PROJECTS_KEY, PROJECT_LIST) ?: return@launch
            if (gen != generation || projectsFromServer || _state.value.projects.isNotEmpty()) return@launch
            _state.update { it.copy(projects = orderedProjects(stored), projectsLoaded = true) }
        }
    }

    /** 服务端读到过项目列表之后，本机的改动（新建、改名、删除、排序）也存进磁盘缓存。 */
    @OptIn(FlowPreview::class)
    private fun persistProjects(dataCache: PersistentCache) {
        viewModelScope.launch {
            _state.map { it.projects }.distinctUntilChanged().debounce(PERSIST_DEBOUNCE_MS).collect { list ->
                val token = projectsCacheToken ?: return@collect
                if (projectsFromServer) dataCache.store(PersistentCache.Kind.Lists, PersistentCache.PROJECTS_KEY, list, PROJECT_LIST, token)
            }
        }
    }

    /** 账号和缓存存的时候不同、缓存清掉了：磁盘来的项目列表不再显示，重新读。 */
    private fun onCacheWiped() {
        if (projectsFromServer || _state.value.projects.isEmpty()) return
        _state.update { it.copy(projects = emptyList(), projectsLoaded = false) }
        refreshProjects()
    }

    override fun onCleared() {
        removeWipeListener?.invoke()
        super.onCleared()
    }

    fun cachedProjectDetail(id: String): ChatProjectDetail? = projectDetailCache[id]

    fun cachedPickerPages(): List<ChatProjectNote>? = workspacePages() ?: pickerPagesCache

    fun cachedProjectSettings(id: String): Pair<ChatProjectDetail, List<ChatProjectNote>>? {
        val detail = cachedProjectDetail(id) ?: return null
        val pages = cachedPickerPages() ?: return null
        return detail to pages
    }

    fun cacheProjectDetail(detail: ChatProjectDetail) = putProjectDetail(detail, generation)

    private fun putProjectDetail(detail: ChatProjectDetail, gen: Int) {
        if (gen != generation) return
        projectDetailCache.remove(detail.id)
        projectDetailCache[detail.id] = detail
        while (projectDetailCache.size > MAX_CACHED_PROJECT_DETAILS) {
            val oldest = projectDetailCache.keys.firstOrNull() ?: break
            projectDetailCache.remove(oldest)
        }
    }

    private fun patchProjectDetail(id: String, gen: Int, update: (ChatProjectDetail) -> ChatProjectDetail) {
        if (gen != generation) return
        val current = projectDetailCache[id] ?: return
        putProjectDetail(update(current), gen)
    }

    fun onPagesTrashed(ids: Collection<String>) {
        if (ids.isEmpty()) return
        val removed = ids.toSet()
        pickerPagesCache = pickerPagesCache?.filterNot { it.id in removed }
        val keys = projectDetailCache.keys.toList()
        for (key in keys) {
            val detail = projectDetailCache[key] ?: continue
            val notesChanged = detail.notes.any { it.id in removed }
            val pagesChanged = detail.pages.any { it.id in removed }
            if (notesChanged || pagesChanged) {
                projectDetailCache[key] = detail.copy(
                    notes = detail.notes.filterNot { it.id in removed },
                    pages = detail.pages.filterNot { it.id in removed },
                )
            }
        }
        _state.update { it.copy(detailRevision = it.detailRevision + 1) }
        refreshProjects()
    }

    /** 工作区页面增删改或移动项目时调用：清详情缓存、递增修订号，并在数量可能变化时静默刷新项目计数。 */
    fun onWorkspacePagesChanged(refreshSummary: Boolean = true) {
        projectDetailCache.clear()
        pickerPagesCache = null
        _state.update { it.copy(detailRevision = it.detailRevision + 1) }
        if (refreshSummary) refreshProjects()
    }

    /** 本地改过项目列表后，正在进行的刷新可能是改之前读的：重新刷一次（和 ChatViewModel.patchSessions 一样）。 */
    private fun patchProjects(change: (SidebarUiState) -> SidebarUiState) {
        _state.update(change)
        if (projectsJob?.isActive == true) refreshProjects()
    }

    // 同时只认最新一次刷新；失败时保留已有列表。
    fun refreshProjects() {
        projectsJob?.cancel()
        val gen = generation
        _state.update { it.copy(projectsLoading = true, projectsFailed = false) }
        val cacheToken = dataCache?.token()
        projectsJob = viewModelScope.launch {
            val result = runCatching { projectsApi.projects() }
            ensureActive()
            if (gen != generation) return@launch
            result
                .onSuccess { list ->
                    projectsFromServer = true
                    projectsCacheToken = cacheToken
                    _state.update { it.copy(projects = orderedProjects(list), projectsFailed = false, projectsLoaded = true, projectsLoading = false) }
                }
                .onFailure { error -> if (error !is CancellationException) _state.update { it.copy(projectsFailed = true, projectsLoading = false) } }
        }
    }

    /** 工作区刷新 / 重试时调用：项目列表尚未加载或上次失败时一并重载，避免项目内页面缺失。 */
    fun refreshProjectsIfNeeded() {
        val current = _state.value
        if (current.projectsFailed || (!current.projectsLoaded && !current.projectsLoading)) {
            refreshProjects()
        }
    }

    /** 等待或触发项目列表加载完成，供 Markdown 导入在确定有无项目前调用；失败或换身份返回 null。 */
    suspend fun ensureProjectsLoaded(): List<ChatProjectSummary>? {
        val current = _state.value
        if (current.projectsLoaded) return current.projects
        val gen = generation
        if (projectsJob?.isActive != true) {
            refreshProjects()
        }
        while (true) {
            val job = projectsJob ?: break
            if (!job.isActive) break
            job.join()
            if (gen != generation) return null
            if (_state.value.projectsLoaded) return _state.value.projects
        }
        if (gen != generation) return null
        val latest = _state.value
        return if (latest.projectsLoaded) latest.projects else null
    }

    fun onIdentityChanged() {
        generation++
        projectsFromServer = false
        projectsCacheToken = null
        projectDetailCache.clear()
        pickerPagesCache = null
        _state.value = SidebarUiState()
        refreshProjects()
    }

    fun toggleProject(id: String) = _state.update {
        it.copy(collapsed = if (id in it.collapsed) it.collapsed - id else it.collapsed + id)
    }

    fun toggleSection(key: String) = _state.update {
        it.copy(collapsedSections = if (key in it.collapsedSections) it.collapsedSections - key else it.collapsedSections + key)
    }

    fun expandSection(key: String) = _state.update {
        it.copy(collapsedSections = it.collapsedSections - key)
    }

    private fun expand(id: String) = _state.update {
        it.copy(collapsed = it.collapsed - id, collapsedSections = it.collapsedSections - "projects")
    }

    private var focusCounter = 0L

    fun openProjectHub(projectId: String, focusComposer: Boolean = false) {
        val tick = if (focusComposer) ++focusCounter else 0L
        _state.update { it.copy(surface = ProjectSurface.Hub(projectId, tick)) }
    }

    fun openProjectsOverview() {
        _state.update { it.copy(surface = ProjectSurface.Overview) }
    }

    fun closeProjectSurface() {
        if (_state.value.surface != null) {
            _state.update { it.copy(surface = null) }
        }
    }

    fun dismissCreateError() = _state.update { it.copy(createError = null) }

    // ---- 聊天 ----

    /** 置顶 / 取消置顶（"…"菜单里的那一项，网页 onUpdate({pinned})）：服务端存好了才改本地列表。 */
    suspend fun setPinned(id: String, pinned: Boolean): SidebarError? = guarded(R.string.sb_err_save_change) {
        sessions.updateSession(id, pinned = pinned)
        chat.patchSessions { list -> list.map { if (it.id == id) it.copy(pinned = pinned) else it } }
    }

    suspend fun rename(id: String, title: String): SidebarError? = guarded(R.string.sb_err_save_chat) {
        val trimmed = title.trim()
        sessions.updateSession(id, title = trimmed)
        chat.patchSessions { list -> list.map { if (it.id == id) it.copy(title = trimmed) else it } }
    }

    /** 移到项目；[projectId] 为 null 是"无项目"。拖到项目标题上时同时取消置顶（网页 onMoveProject）。 */
    suspend fun moveToProject(id: String, projectId: String?, unpin: Boolean = false): SidebarError? = guarded(R.string.sb_err_save_chat) {
        sessions.updateSession(id, pinned = if (unpin) false else null, project = ProjectChange(projectId))
        chat.patchSessions { list ->
            list.map { if (it.id == id) it.copy(projectId = projectId, pinned = if (unpin) false else it.pinned) else it }
        }
        if (projectId != null && unpin) expand(projectId)
        else if (projectId == null && unpin) expandSection("chats")
    }

    suspend fun delete(id: String): SidebarError? {
        val current = chat.state.value
        // 网页：回答还在生成的聊天不能删。
        if (id in current.generatingSessionIds) return SidebarError(null, R.string.sb_err_wait_reply_delete)
        return guarded(R.string.sb_err_delete_chat) {
            sessions.deleteSession(id)
            chat.onSessionDeleted(id)
        }
    }

    /**
     * 项目行的"＋"（网页 createSession(projectId)）。正在看的是空的新聊天时不多建一个：
     * 同一项目就直接用；在别的项目（且没置顶）就把它移过来；否则新建并打开。成功返回 true（关抽屉）。
     */
    suspend fun newChatInProject(projectId: String): Boolean {
        expand(projectId)
        _state.update { it.copy(createError = null) }
        val current = chat.state.value
        val active = current.sessions.firstOrNull { it.id == current.activeSessionId }
        val empty = (current.activeSessionId == null || active?.title == "New chat") &&
            current.messages.isEmpty() && !current.sending && !current.messagesLoading
        if (empty && active != null) {
            if (active.projectId == projectId) return true
            if (!active.pinned) {
                val error = moveToProject(active.id, projectId) ?: return true
                // 失败时不关抽屉，原因显示在 PROJECTS 下面。
                _state.update { it.copy(createError = error) }
                return false
            }
        }
        val gen = generation
        val nav = chat.navigationCount
        return try {
            val session = sessions.createSession(projectId)
            if (gen != generation) return false
            if (chat.navigationCount != nav) {
                chat.addCreatedSession(session)
                return false
            }
            chat.openCreatedSession(session)
            true
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            _state.update { it.copy(createError = SidebarError.of(error, R.string.sb_err_create_chat)) }
            false
        }
    }

    /** 拖动排序（POST /api/sessions/reorder）。同一时间只做一次，和网页一样上一次没完就报错。 */
    fun reorder(move: ReorderMove) {
        if (_state.value.reorderBusy) {
            _state.update { it.copy(reorderError = move.id to SidebarError(null, R.string.sb_err_wait_move)) }
            return
        }
        if (move.id == move.targetId || move.id in _state.value.moveBusy) return
        val gen = generation
        _state.update { it.copy(reorderBusy = true, moveBusy = it.moveBusy + move.id, reorderError = null) }
        viewModelScope.launch {
            val result = runCatching { sessions.reorderSession(move.id, move.targetId, move.after) }
            if (gen != generation) return@launch
            result.onSuccess { updates ->
                val byId = updates.associateBy { it.id }
                chat.patchSessions { list ->
                    list.map { s ->
                        val u = byId[s.id] ?: return@map s
                        if (u.movedGroup) s.copy(position = u.position, projectId = u.projectId, pinned = u.pinned ?: s.pinned)
                        else s.copy(position = u.position, pinned = u.pinned ?: s.pinned)
                    }
                }
            }
            _state.update {
                it.copy(
                    reorderBusy = false,
                    moveBusy = it.moveBusy - move.id,
                    reorderError = result.exceptionOrNull()?.let { e -> move.id to SidebarError.of(e, R.string.sb_err_move_chat) },
                )
            }
        }
    }

    /** 拖到项目标题或 Chats 标签上（网页 onMoveProject）：移进去并取消置顶，然后展开该项目。 */
    // 网页这里走的是普通的更新接口，不受排序锁限制；只锁被拖的这一行。
    fun dropIntoProject(id: String, projectId: String?) {
        if (id in _state.value.moveBusy) return
        val gen = generation
        _state.update { it.copy(moveBusy = it.moveBusy + id, reorderError = null) }
        viewModelScope.launch {
            val error = moveToProject(id, projectId, unpin = true)
            if (gen != generation) return@launch
            _state.update { it.copy(moveBusy = it.moveBusy - id, reorderError = error?.let { e -> id to e.copy(fallback = R.string.sb_err_move_item) }) }
        }
    }

    fun dismissReorderError() = _state.update { it.copy(reorderError = null) }

    /** 拖动排序项目（POST /api/chat-projects/reorder），Chat 与 Workspace 侧栏共用同一顺序。 */
    fun reorderProject(move: ReorderMove) {
        if (_state.value.reorderBusy) {
            _state.update { it.copy(reorderError = move.id to SidebarError(null, R.string.sb_err_wait_move)) }
            return
        }
        if (move.id == move.targetId || move.id in _state.value.moveBusy) return
        val gen = generation
        _state.update { it.copy(reorderBusy = true, moveBusy = it.moveBusy + move.id, reorderError = null) }
        viewModelScope.launch {
            val result = runCatching { projectsApi.reorderProjects(move.id, move.targetId, move.after) }
            if (gen != generation) return@launch
            result.onSuccess { updates ->
                val byId = updates.associateBy { it.id }
                patchProjects { current ->
                    val updated = current.projects.map { p ->
                        val u = byId[p.id] ?: return@map p
                        p.copy(position = u.position, pinned = u.pinned ?: p.pinned)
                    }
                    current.copy(projects = orderedProjects(updated))
                }
            }
            _state.update {
                it.copy(
                    reorderBusy = false,
                    moveBusy = it.moveBusy - move.id,
                    reorderError = result.exceptionOrNull()?.let { e -> move.id to SidebarError.of(e, R.string.sb_err_move_item) },
                )
            }
        }
    }

    // ---- 项目 ----

    suspend fun createProject(
        name: String,
        description: String? = null,
        icon: String? = null,
        color: String? = null,
    ): Pair<ChatProjectSummary?, SidebarError?> {
        val gen = generation
        return try {
            val project = projectsApi.createProject(name.trim(), description?.trim()?.ifEmpty { null }, icon, color)
            if (gen == generation) {
                // 完整列表还没读到过（首次读取失败或仍在读）：新建成功不代表列表已读全，不标记为已读，重读一次。
                val needsFullList = !_state.value.projectsLoaded
                patchProjects {
                    it.copy(
                        projects = orderedProjects(it.projects.filterNot { p -> p.id == project.id } + project),
                        collapsedSections = it.collapsedSections - "projects",
                    )
                }
                if (needsFullList) refreshProjects()
            }
            project to null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            null to SidebarError.of(error, R.string.sb_err_save_project)
        }
    }

    suspend fun renameProject(id: String, name: String): SidebarError? = guarded(R.string.sb_err_save_project) {
        val gen = generation
        val project = projectsApi.renameProject(id, name.trim())
        patchProjectDetail(id, gen) { it.copy(name = project.name) }
        projectSaved(project)
    }

    suspend fun updateProject(
        id: String,
        name: String? = null,
        description: String? = null,
        clearDescription: Boolean = false,
        icon: String? = null,
        color: String? = null,
        pinned: Boolean? = null,
    ): Pair<ChatProjectSummary?, SidebarError?> {
        val gen = generation
        return try {
            val saved = projectsApi.updateProject(
                id = id,
                name = name?.trim(),
                description = description?.trim(),
                clearDescription = clearDescription,
                icon = icon,
                color = color,
                pinned = pinned,
            )
            if (gen == generation) {
                patchProjectDetail(id, gen) {
                    it.copy(name = saved.name, description = saved.description, icon = saved.icon, color = saved.color)
                }
                projectSaved(saved)
            }
            saved to null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            null to SidebarError.of(error, R.string.sb_err_save_project)
        }
    }

    suspend fun toggleProjectPin(project: ChatProjectSummary): SidebarError? =
        updateProject(project.id, pinned = !project.pinned).second

    /** 统一删除项目：聊天和工作区页面都留着并移出项目，指令和上传文件一起删掉。 */
    suspend fun deleteProject(id: String): SidebarError? = guarded(R.string.sb_err_save_project) {
        projectsApi.deleteProject(id)
        projectDetailCache.remove(id)
        patchProjects { current ->
            val nextSurface = if ((current.surface as? ProjectSurface.Hub)?.projectId == id) ProjectSurface.Overview else current.surface
            current.copy(
                projects = current.projects.filterNot { p -> p.id == id },
                collapsed = current.collapsed - id,
                surface = nextSurface,
            )
        }
        chat.patchSessions { list -> list.map { if (it.projectId == id) it.copy(projectId = null) else it } }
        onProjectDeletedNotes?.invoke(id)
    }

    fun projectSaved(project: ChatProjectSummary) = patchProjects {
        it.copy(projects = orderedProjects(it.projects.map { p -> if (p.id == project.id) project else p }))
    }

    suspend fun loadProjectDetail(id: String): Result<ChatProjectDetail> {
        val gen = generation
        return runCatching { projectsApi.projectDetail(id) }
            .onSuccess { putProjectDetail(it, gen) }
            .onFailure { if (it is CancellationException) throw it }
    }

    suspend fun loadNotesForPicker(): Result<List<ChatProjectNote>> {
        val gen = generation
        return runCatching {
            projectsApi.notesForPicker().map {
                ChatProjectNote(it.id, it.title, it.icon, it.kind, it.updatedAt, projectId = it.resolvedProjectId)
            }
        }.onSuccess { notes ->
            if (gen == generation) pickerPagesCache = notes
        }.onFailure { if (it is CancellationException) throw it }
    }

    suspend fun uploadProjectFile(
        projectId: String,
        filename: String,
        mimeType: String,
        bytes: ByteArray,
    ): Pair<ChatProjectFileSummary?, SidebarError?> {
        val gen = generation
        return try {
            val res = projectsApi.uploadProjectFile(projectId, filename, mimeType, bytes)
            if (gen == generation) {
                patchProjectDetail(projectId, gen) { current ->
                    current.copy(files = current.files.filterNot { it.id == res.file.id } + res.file)
                }
                if (res.project != null) projectSaved(res.project)
            }
            res.file to null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            null to SidebarError.of(error, R.string.sb_err_upload_project_file)
        }
    }

    suspend fun deleteProjectFile(projectId: String, fileId: String): SidebarError? = guarded(R.string.sb_err_delete_project_file) {
        val gen = generation
        val summary = projectsApi.deleteProjectFile(projectId, fileId)
        patchProjectDetail(projectId, gen) { current ->
            current.copy(files = current.files.filterNot { it.id == fileId })
        }
        if (summary != null) projectSaved(summary)
    }

    /** 只发改了的字段；没改返回 null（直接关）。失败返回错误。 */
    suspend fun saveProjectSettings(id: String, changes: ProjectSettingsChanges): SidebarError? =
        guarded(R.string.sb_err_save_project_settings) {
            val gen = generation
            val saved = projectsApi.updateProjectSettings(id, changes.instructions, changes.noteIds)
            if (gen == generation) {
                val cached = projectDetailCache[id]
                if (cached != null) {
                    val nextInstructions = if (changes.instructions != null) changes.instructions.trim().ifEmpty { null } else cached.instructions
                    val nextNotes = if (changes.noteIds != null) {
                        val pageIds = cached.pages.mapTo(HashSet()) { it.id }
                        val known = (cachedPickerPages().orEmpty() + cached.pages + cached.notes).associateBy { it.id }
                        val resolved = changes.noteIds.mapNotNull { noteId ->
                            known[noteId]?.let { n -> n.copy(inProject = n.inProject || n.projectId == id || n.id in pageIds) }
                        }
                        if (resolved.size == changes.noteIds.size) resolved else null
                    } else cached.notes
                    if (nextNotes != null) {
                        putProjectDetail(cached.copy(name = saved.name, instructions = nextInstructions, notes = nextNotes), gen)
                    } else {
                        projectDetailCache.remove(id)
                    }
                }
            }
            projectSaved(saved)
        }

    private suspend fun guarded(@StringRes fallback: Int, work: suspend () -> Unit): SidebarError? {
        val gen = generation
        return try {
            work()
            null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            if (gen != generation) null else SidebarError.of(error, fallback)
        }
    }

    companion object {
        fun factory(chat: ChatViewModel, workspacePages: () -> List<ChatProjectNote>? = { null }) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>, extras: CreationExtras): T {
                val app = extras[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as NoteFableApp
                return SidebarViewModel(SessionsApi(app.api.http), ProjectsApi(app.api.http), chat, workspacePages, app.dataCache) as T
            }
        }
    }
}
