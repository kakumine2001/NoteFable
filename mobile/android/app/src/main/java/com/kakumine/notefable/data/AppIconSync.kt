package com.kakumine.notefable.data

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.job
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.UUID

/** 账号上的图标（`GET / PUT /api/app-icon`）：读写的接口拆出来便于单元测试。 */
interface AppIconBackend {
    /**
     * `GET /api/app-icon`：icon 和本机同形（null / "character:<id>" / 图片 data URL），updatedAt 为 null 表示账号上还没保存过，
     * account 是这个账号的不透明的键。
     */
    suspend fun accountAppIcon(): AppIconResponse

    /** `PUT /api/app-icon`：整体替换，null 是默认角色 Quill。 */
    suspend fun saveAccountAppIcon(icon: String?, expectedUserId: String?): AppIconResponse
}

/**
 * 和图标一起记在本机的两项（网页 localStorage 的 `notefable:app-icon-owner` / `notefable:app-icon-pending`；
 * App 里是 SharedPreferences `app_icon` 的 owner / pending）。
 * - [owner]：本机的图标属于哪个账号（服务端给的 account 键）；未登录时选的为 null。
 * - [pending]：登录时选的、还没送到账号。
 */
interface AppIconSyncMemory {
    var owner: String?
    var pending: Boolean
}

/** 只在内存里的 [AppIconSyncMemory]（测试用）。 */
class InMemoryAppIconSyncMemory : AppIconSyncMemory {
    override var owner: String? = null
    override var pending: Boolean = false
}

/** 所有状态切换和本机编辑都在主线程同步完成。每次换身份都换一条发送队列。 */
@androidx.annotation.MainThread
class AppIconSync(
    private val store: AppIconStore,
    private val backend: AppIconBackend,
    private val memory: AppIconSyncMemory = InMemoryAppIconSyncMemory(),
    private val sessionEpoch: () -> Int? = { 0 },
) {
    private var epoch: Int? = null
    private var account: String? = null
    private enum class Phase { Initial, Active, Paused, Verifying }
    private var phase = Phase.Initial
    private val canChoose get() = phase == Phase.Active || phase == Phase.Initial
    private var generation = 0
    private var edits = 0
    private var pulls = 0
    private var sends = Mutex()
    private var sending: Job? = null
    private var picker: String? = null

    val signedIn get() = epoch != null
    private val hasAccountIcon get() = memory.owner != null || memory.pending

    init {
        store.setHidden(hasAccountIcon)
    }

    private fun remember(owner: String?, pending: Boolean) {
        if (memory.owner != owner) memory.owner = owner
        if (memory.pending != pending) memory.pending = pending
    }

    // 图标和归属分别落盘。先标为待发送，避免中途退出后新图片变成访客选择。
    private fun saveLocal(icon: String?, owner: String?, pending: Boolean): Boolean {
        val previousOwner = memory.owner
        val previousPending = memory.pending
        if (previousOwner != owner || pending) {
            if (!previousPending) memory.pending = true
            if (previousOwner != null && previousOwner != owner) memory.owner = null
        }
        if (!store.save(icon)) {
            remember(previousOwner, previousPending)
            return false
        }
        remember(owner, pending)
        return true
    }

    private fun clearAccountIcon() {
        if (!hasAccountIcon) return
        if (store.save(null)) remember(null, false)
        else store.setHidden(true) // 写盘失败不能把旧图当成未登录的本机选择。
    }

    private fun verifyOwner(key: String) {
        // 旧版未标归属的待发送图片也不是访客的选择。
        if (hasAccountIcon && memory.owner != key) clearAccountIcon()
        else store.setHidden(false)
    }

    /** 在退出、删除或换登录会话时立即作废旧请求。删除失败可以恢复同一账号。 */
    fun pause() {
        generation++
        phase = Phase.Paused
        picker = null
        sends = Mutex()
        sending?.cancel()
        sending = null
        store.setHidden(hasAccountIcon)
    }

    fun resume(): Boolean {
        if (epoch == null) {
            expireSession()
            return false
        }
        phase = Phase.Active
        if (!current(generation)) return false
        account?.let(::verifyOwner)
        return true
    }

    /** /api/account 的 userId 和图标接口的 account 是同一个不透明键。 */
    fun setAccount(signedIn: Boolean, key: String? = null): Boolean {
        val nextEpoch = if (signedIn) sessionEpoch() else null
        if (signedIn && nextEpoch == null) {
            expireSession()
            return false
        }
        val nextKey = key?.takeIf { nextEpoch != null && it.isNotBlank() }
        if (canChoose && epoch == nextEpoch && account == nextKey && (!signedIn || nextKey != null) &&
            (phase != Phase.Initial || !hasAccountIcon)
        ) {
            phase = Phase.Active
            return false
        }
        pause()
        epoch = nextEpoch
        account = nextKey
        if (!signedIn) {
            phase = Phase.Active
            return false
        }
        return resume()
    }

    fun verificationNeededAfterLogin() {
        if (phase == Phase.Paused) expireSession()
    }

    // 会话过期不代表设置页已切换到访客，等账号刷新确认后才能接受无归属的新选择。
    private fun expireSession() {
        pause()
        epoch = null
        account = null
        phase = Phase.Verifying
    }

    private fun current(started: Int): Boolean {
        if (generation != started || phase == Phase.Paused || !signedIn) return false
        if (epoch == sessionEpoch()) return true
        expireSession()
        return false
    }

    fun onForeground(): Boolean {
        current(generation) // 会话可能在后台自然过期。
        return phase == Phase.Verifying
    }

    /** 回执表明登录账号不符时立即停止后续发送，等重新读到原账号再重试。 */
    private fun confirmedKey(key: String?): String? {
        if (key.isNullOrBlank()) return null
        if (account != null && key != account) {
            pause()
            phase = Phase.Verifying
            return null
        }
        phase = Phase.Active
        account = key
        return key
    }

    fun beginPicking(): String = UUID.randomUUID().toString().also { picker = it }

    fun isPicking(token: String): Boolean = canChoose && picker == token && (!signedIn || current(generation))

    /** 在第一次挂起之前同时记下选择和归属。null 是本机写入失败，false 是同步失败。 */
    suspend fun choose(icon: String?): Boolean? {
        if (!canChoose || (signedIn && !current(generation))) return null
        // 冷启动已有会话但还没读到账号时，只能留在本机，不能作为访客的选择送给下一次登录。
        val privateChoice = signedIn || (phase == Phase.Initial && sessionEpoch() != null)
        if (!saveLocal(icon, account, privateChoice)) return null
        picker = null
        edits++
        return !signedIn || send(store.icon.value)
    }

    private suspend fun send(icon: String?): Boolean {
        val started = generation
        val edit = edits
        return sends.withLock {
            if (!current(started)) return@withLock true
            try {
                val response = coroutineScope {
                    sending = coroutineContext.job
                    backend.saveAccountAppIcon(icon, account)
                }
                if (!current(started)) return@withLock true
                val key = confirmedKey(response.account) ?: return@withLock edit != edits
                if (edit == edits) remember(key, false)
                true
            } catch (error: Throwable) {
                if (!current(started)) return@withLock true
                if (error is CancellationException) throw error
                if (error is ApiException && error.status == 401) {
                    expireSession()
                    return@withLock true
                }
                edit != edits
            } finally {
                if (generation == started) sending = null
            }
        }
    }

    /** 登录后和打开设置时读取。只允许归属已核实的离线选择重试。 */
    suspend fun pull() {
        val started = generation
        if (!current(started)) return
        val before = edits
        val mine = ++pulls
        sends.withLock { }
        if (!current(started) || edits != before || pulls != mine) return
        val remote = try {
            backend.accountAppIcon()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            if (current(started) && edits == before && pulls == mine && error is ApiException && error.status == 401) expireSession()
            return
        }
        if (!current(started) || edits != before || pulls != mine) return
        val key = confirmedKey(remote.account) ?: return
        verifyOwner(key)
        if (hasAccountIcon && memory.owner != key) return
        if (memory.pending) {
            send(store.icon.value)
        } else if (!remote.updatedAt.isNullOrEmpty()) {
            val icon = normalizeAppIcon(remote.icon)
            if (icon == store.icon.value) remember(key, false) else saveLocal(icon, key, false)
        } else {
            // 只在账号上还没选过时，才用本机访客的值初始化。
            store.icon.value?.let { send(it) }
        }
    }

    fun forgetAccount() {
        pause()
        epoch = null
        account = null
        phase = Phase.Active
        clearAccountIcon()
    }
}
