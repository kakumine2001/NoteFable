package com.kakumine.notefable.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities

/** 启动空闲期预读的会话上限（与 Web / iOS 一致）。 */
const val IDLE_CHAT_PREFETCH_LIMIT = 3

/** 会话列表返回后等待界面空闲的延迟（毫秒），不与首屏启动请求争抢。 */
const val IDLE_CHAT_PREFETCH_DELAY_MS = 400L

/** 侧栏展示顺序：置顶在前，其次 position 升序，再按 updatedAt 降序（同值保持原顺序）。 */
fun orderSessionsForPrefetch(sessions: List<SessionSummary>): List<SessionSummary> =
    sessions.sortedWith(
        compareByDescending<SessionSummary> { it.pinned }
            .thenBy { it.position }
            .thenByDescending { it.updatedAt },
    )

/**
 * 侧栏聊天区是否直接展示该会话（与 ChatSidebar / SidebarGroups.of 一致）：
 * 置顶会话始终展示在 Pinned，其余仅展示无项目或所属项目已不在已知项目列表中的会话；
 * 项目列表尚未加载完成（[knownProjectIds] == null）时先跳过带 projectId 的未置顶会话。
 */
fun isSidebarVisibleSession(
    session: SessionSummary,
    knownProjectIds: Set<String>? = null,
): Boolean =
    session.pinned ||
        session.projectId == null ||
        (knownProjectIds != null && session.projectId !in knownProjectIds)

/**
 * 选出空闲期要预读的会话 ID：只看侧栏聊天区展示顺序（置顶行在前、其次项目外普通行）的前 [limit] 条（去重），
 * 跳过已有缓存（含空列表）、当前打开、正在发送/生成或已在预读中的会话。
 */
fun selectIdleChatPrefetchIds(
    sessions: List<SessionSummary>,
    activeSessionId: String?,
    cachedSessionIds: Set<String>,
    busySessionIds: Set<String>,
    inflightSessionIds: Set<String>,
    limit: Int = IDLE_CHAT_PREFETCH_LIMIT,
    knownProjectIds: Set<String>? = null,
): List<String> {
    if (limit <= 0 || sessions.isEmpty()) return emptyList()
    val top = buildList(limit) {
        val seen = HashSet<String>(limit)
        for (session in orderSessionsForPrefetch(sessions)) {
            if (session.id.isEmpty() || !seen.add(session.id)) continue
            if (!isSidebarVisibleSession(session, knownProjectIds)) continue
            add(session.id)
            if (size >= limit) break
        }
    }
    return top.filter { id ->
        id != activeSessionId &&
            id !in cachedSessionIds &&
            id !in busySessionIds &&
            id !in inflightSessionIds
    }
}

/** 启动单条预读前的守卫检查。 */
fun canStartChatPrefetch(
    sessionId: String,
    sessionIdsInList: Set<String>,
    activeSessionId: String?,
    cachedSessionIds: Set<String>,
    busySessionIds: Set<String>,
    inflightSessionIds: Set<String>,
): Boolean =
    sessionId.isNotEmpty() &&
        sessionId in sessionIdsInList &&
        sessionId != activeSessionId &&
        sessionId !in cachedSessionIds &&
        sessionId !in busySessionIds &&
        sessionId !in inflightSessionIds

/**
 * 预读结果到达时是否允许静默写入内存缓存。
 * 必须同身份、会话仍在列表中、尚无缓存条目、不在生成/发送中且不是当前活跃会话。
 */
fun canCommitChatPrefetch(
    sessionId: String,
    startedEpoch: Long,
    currentEpoch: Long,
    sessionIdsInList: Set<String>,
    activeSessionId: String?,
    hasCacheEntry: Boolean,
    isBusy: Boolean,
): Boolean =
    sessionId.isNotEmpty() &&
        startedEpoch == currentEpoch &&
        sessionId in sessionIdsInList &&
        !hasCacheEntry &&
        !isBusy &&
        activeSessionId != sessionId

/** 离线或开启流量节省程序 / 后台流量受限时一律跳过预读。 */
fun allowsChatPrefetchOnNetwork(online: Boolean, dataSaverEnabled: Boolean): Boolean =
    online && !dataSaverEnabled

/** 读取本机当前网络状态：需联网且未处于系统流量节省限制（RESTRICT_BACKGROUND_STATUS_ENABLED）。 */
fun isPrefetchAllowedOnDevice(context: Context): Boolean = runCatching {
    val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        ?: return@runCatching true
    val network = cm.activeNetwork ?: return@runCatching false
    val caps = cm.getNetworkCapabilities(network) ?: return@runCatching false
    val online = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    val dataSaver = cm.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_ENABLED
    allowsChatPrefetchOnNetwork(online = online, dataSaverEnabled = dataSaver)
}.getOrDefault(false)
