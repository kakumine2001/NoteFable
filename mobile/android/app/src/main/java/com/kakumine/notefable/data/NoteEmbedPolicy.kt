package com.kakumine.notefable.data

import android.content.ComponentCallbacks2

/**
 * 常驻 `/note-embed` WebView 的后台宽限期、空闲过期、内存压力与停靠进程崩溃防循环策略。
 *
 * 所有时间戳使用单调时钟（Android 上为 `SystemClock.elapsedRealtime()`），避免 Android 14+ Cached Apps Freezer /
 * Doze 挂起期间协程定时器停走导致宽限期或 30 分钟空闲上限被绕过。
 *
 * 关于 Android 14（API 34）及以上版本的系统内存回调与后台回收（对照官方 `ComponentCallbacks` / `ComponentCallbacks2` 文档）：
 * - 自 API 34 起系统不再派发 `TRIM_MEMORY_RUNNING_MODERATE` / `RUNNING_LOW` / `RUNNING_CRITICAL` / `MODERATE` /
 *   `COMPLETE`（并在 API 35 正式 `@Deprecated`），也不再调用 `onLowMemory()`（文档：“Since API level 34 this is never called”）；
 *   系统只继续发送 `TRIM_MEMORY_UI_HIDDEN`（20）与 `TRIM_MEMORY_BACKGROUND`（40），两者属于普通退后台 / 进缓存队列通知，
 *   不视为内存压力以免破坏 5 分钟后台宽限期。
 * - 此外，处于后台 cached 态且被系统冻结的进程无法触发 5 分钟协程定时器。因此 API 34+ 上实际释放停靠 WebView 的路径是：
 *   ① 回到前台（`ON_START`）按单调时钟对账超期后立即销毁并重预热，或 ② 系统内存不足时直接回收整个缓存进程或 WebView 渲染进程
 *   （`onRenderProcessGone`）。`onTrimMemory` 压力分支与 `onLowMemory` 主要在 API 26–33 上生效。
 */
class NoteEmbedPoolPolicy(
    val backgroundGraceMs: Long = BACKGROUND_GRACE_MS,
    val idleTimeoutMs: Long = IDLE_TIMEOUT_MS,
    val busyIdleTimeoutMs: Long = BUSY_IDLE_TIMEOUT_MS,
    val memoryPressureCooldownMs: Long = MEMORY_PRESSURE_COOLDOWN_MS,
    val parkedCrashLoopWindowMs: Long = PARKED_CRASH_LOOP_WINDOW_MS,
) {
    enum class ParkedReleaseAction {
        /** 保留当前停靠的 WebView。 */
        Keep,
        /** 销毁并立即触发前台再预热（后台宽限期到期或 30 分钟空闲换新）。 */
        DestroyAndRewarm,
        /** 销毁但不立即再预热（后台定时到期、冷却期内，或延迟的内存压力释放重设冷却期后）。 */
        DestroyWithoutRewarm,
    }
    var inBackground: Boolean = false
        private set
    var backgroundedAtMs: Long? = null
        private set
    var parkedAtMs: Long? = null
        private set
    var prewarmBlockedUntilMs: Long? = null
        private set
    var lastParkedProcessDeathMs: Long? = null
        private set
    var crashLoopBlockedUntilMs: Long? = null
        private set

    /** 收到系统内存压力时如果正有后台 AI 生成任务，等任务一结束立即释放（打开编辑页时清除）。 */
    var releaseWhenIdle: Boolean = false
        private set

    fun canPrewarmAt(nowMs: Long): Boolean {
        if (inBackground) return false
        if (prewarmBlockedUntilMs?.let { nowMs < it } == true) return false
        if (crashLoopBlockedUntilMs?.let { nowMs < it } == true) return false
        return true
    }

    fun onParked(nowMs: Long) {
        parkedAtMs = nowMs
        if (inBackground && backgroundedAtMs == null) {
            backgroundedAtMs = nowMs
        }
    }

    fun onActivated() {
        parkedAtMs = null
        releaseWhenIdle = false
    }

    fun onDestroyed() {
        parkedAtMs = null
        releaseWhenIdle = false
    }

    fun onBackground(nowMs: Long) {
        if (!inBackground) {
            inBackground = true
            backgroundedAtMs = nowMs
        }
    }

    /**
     * 回到前台时对账：
     * - 若因内存压力延迟释放（[releaseWhenIdle]），从此刻重新开始 5 分钟冷却期并返回 [ParkedReleaseAction.DestroyWithoutRewarm]（不立即再预热）；
     * - 若在后台已超过宽限期（约 5 分钟）或累计停靠超过 30 分钟空闲上限，未处冷却期时返回 [ParkedReleaseAction.DestroyAndRewarm]；
     * - 仍在宽限期内、开着编辑页或后台 AI 生成进行中则返回 [ParkedReleaseAction.Keep]。
     */
    fun onForeground(
        nowMs: Long,
        isParked: Boolean,
        hasWebView: Boolean,
        anyAiBusy: Boolean,
    ): ParkedReleaseAction {
        val bgExpired = inBackground && backgroundedAtMs != null && (nowMs - backgroundedAtMs!!) >= backgroundGraceMs
        val idleExpired = parkedAtMs != null && (nowMs - parkedAtMs!!) >= idleTimeoutMs
        inBackground = false
        backgroundedAtMs = null
        if (!hasWebView || !isParked || anyAiBusy) return ParkedReleaseAction.Keep
        if (releaseWhenIdle) {
            prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
            return ParkedReleaseAction.DestroyWithoutRewarm
        }
        if (bgExpired || idleExpired) {
            return if (canPrewarmAt(nowMs)) {
                ParkedReleaseAction.DestroyAndRewarm
            } else {
                ParkedReleaseAction.DestroyWithoutRewarm
            }
        }
        return ParkedReleaseAction.Keep
    }

    /**
     * 系统内存压力：立即进入预热冷却期；停靠且没有后台 AI 生成时立即释放，有后台 AI 生成时记下待释放标记等结束后立即释放
     * （实际延迟释放发生时会从释放时刻重新起算冷却期）。打开着编辑页（`!isParked`）绝不销毁，保护未保存编辑。
     */
    fun onMemoryPressure(
        nowMs: Long,
        isParked: Boolean,
        hasWebView: Boolean,
        anyAiBusy: Boolean,
    ): Boolean {
        prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
        if (!hasWebView || !isParked) return false
        if (anyAiBusy) {
            releaseWhenIdle = true
            return false
        }
        return true
    }

    /**
     * 停靠中的 WebView 渲染进程终止时在 `destroy()` 之前调用：
     * - `didCrash == false`（系统回收渲染进程）：不计入崩溃循环保护，若在前台且未处冷却期则正常允许再预热；
     * - `didCrash == true`（渲染进程崩溃）：首次或距上一次停靠崩溃已满 5 分钟（[parkedCrashLoopWindowMs]）允许自动再预热一次；
     *   5 分钟内再次崩溃则进入崩溃循环保护，阻塞自动预热直到距最近一次崩溃满 5 分钟，返回 false（下次打开页面按需冷加载）。
     */
    fun onParkedProcessTerminated(nowMs: Long, didCrash: Boolean): Boolean {
        if (!didCrash) {
            return !inBackground && canPrewarmAt(nowMs)
        }
        val previous = lastParkedProcessDeathMs
        lastParkedProcessDeathMs = nowMs
        if (previous != null && (nowMs - previous) < parkedCrashLoopWindowMs) {
            crashLoopBlockedUntilMs = nowMs + parkedCrashLoopWindowMs
            return false
        }
        return !inBackground && canPrewarmAt(nowMs)
    }

    /** 停靠定时器（空闲超时 / 后台宽限期）下一次该等多久；返回 0 表示已到期应立即释放。 */
    fun nextParkedTimeoutMs(nowMs: Long, anyAiBusy: Boolean): Long {
        if (anyAiBusy) return busyIdleTimeoutMs
        if (releaseWhenIdle) return 0L
        val idleRemaining = parkedAtMs?.let { (idleTimeoutMs - (nowMs - it)).coerceAtLeast(0L) } ?: idleTimeoutMs
        if (inBackground) {
            val bgRemaining = backgroundedAtMs?.let { (backgroundGraceMs - (nowMs - it)).coerceAtLeast(0L) } ?: backgroundGraceMs
            return minOf(idleRemaining, bgRemaining)
        }
        return idleRemaining
    }

    /**
     * 定时器触发或后台 AI 任务结束时评估停靠中的 WebView：
     * - 若因 [releaseWhenIdle] 触发延迟释放，从此刻重新起算冷却期并返回 [ParkedReleaseAction.DestroyWithoutRewarm]；
     * - 若后台宽限期或 30 分钟空闲到期，前台且未处冷却期返回 [ParkedReleaseAction.DestroyAndRewarm]，否则 [ParkedReleaseAction.DestroyWithoutRewarm]。
     */
    fun evaluateParkedTimer(
        nowMs: Long,
        isParked: Boolean,
        hasWebView: Boolean,
        anyAiBusy: Boolean,
    ): ParkedReleaseAction {
        if (!hasWebView || !isParked || anyAiBusy) return ParkedReleaseAction.Keep
        if (releaseWhenIdle) {
            prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
            return ParkedReleaseAction.DestroyWithoutRewarm
        }
        val bgExpired = inBackground && backgroundedAtMs != null && (nowMs - backgroundedAtMs!!) >= backgroundGraceMs
        val idleExpired = parkedAtMs != null && (nowMs - parkedAtMs!!) >= idleTimeoutMs
        if (!bgExpired && !idleExpired) return ParkedReleaseAction.Keep
        return if (!inBackground && canPrewarmAt(nowMs)) {
            ParkedReleaseAction.DestroyAndRewarm
        } else {
            ParkedReleaseAction.DestroyWithoutRewarm
        }
    }

    companion object {
        const val BACKGROUND_GRACE_MS = 300_000L
        const val IDLE_TIMEOUT_MS = 1_800_000L
        const val BUSY_IDLE_TIMEOUT_MS = 360_000L
        const val MEMORY_PRESSURE_COOLDOWN_MS = 300_000L
        const val PARKED_CRASH_LOOP_WINDOW_MS = 300_000L

        /**
         * 区分真正的系统内存压力与普通退后台 / 进缓存队列通知：
         * - `TRIM_MEMORY_UI_HIDDEN`（20）和 `TRIM_MEMORY_BACKGROUND`（40）不是内存压力，不得触发释放或预热冷却；
         * - `RUNNING_LOW`（10）、`RUNNING_CRITICAL`（15）、`MODERATE`（60）、`COMPLETE`（80）按内存压力处理
         *   （这些级别自 API 34 起不再由系统派发、API 35 废弃，仅在 API 26–33 上由系统触发，见类注释）。
         */
        @Suppress("DEPRECATION")
        fun isMemoryPressureTrimLevel(level: Int): Boolean = when (level) {
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW,
            ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL,
            ComponentCallbacks2.TRIM_MEMORY_MODERATE,
            ComponentCallbacks2.TRIM_MEMORY_COMPLETE,
            -> true
            else -> false
        }
    }
}

/**
 * 常驻 `/note-embed` WebView 和 App 身份的对应（#310）。
 *
 * WebView 的 Cookie 只在整页加载前从 App 的 Cookie jar 同步一次（[NoteEmbedHost] 的 syncCookies），之后各存各的。
 * 加载时同步进去的身份指纹记下来，每次接着用（就地切页、开向导 / 导入 / AI 生成、先读页面、就地显示提案预览）之前和现在的比：
 * 不一样就不接着用，换一个新的 WebView 带上现在的 Cookie 重新加载，网页不会带着旧身份的 Cookie 发请求。
 */
object NoteEmbedIdentity {
    /**
     * 加载时同步进去的身份 [loaded] 和现在 [now] 一致才能接着用。闸门还没确定时（网络不稳、第一个请求没成功）指纹没变也接着用：
     * 重新加载同步进去的也是这同一组 Cookie，只会每次切页都多等 10 秒；登录 / 退出 / 删号另外会销毁 WebView。
     * 两边都没有设备 Cookie 时只在闸门确定后接着用（还没确定就重新加载、先等身份）。
     */
    fun canReuse(loaded: String?, now: WebIdentity): Boolean =
        loaded == now.fingerprint && (now.settled || loaded != null)

    /** 只有已加载、身份已确认且一致时，独立预览才直接沿用常驻 WebView 所在的全局 Cookie 存储。 */
    fun canShareWithPreview(loadedForIdentity: Boolean, loaded: String?, now: WebIdentity): Boolean =
        loadedForIdentity && canPrewarm(now) && loaded == now.fingerprint

    /** 冷加载前要不要先等身份确定（最多 [IDENTITY_WAIT_MS]）：闸门未确定时同步过去的是没有身份或旧身份的 Cookie。 */
    fun mustWaitBeforeLoad(now: WebIdentity): Boolean = !now.settled

    /** 预热只在闸门已确定、而且有设备 Cookie 时做（否则 WebView 会被发一个别的匿名身份）。 */
    fun canPrewarm(now: WebIdentity): Boolean = now.settled && now.fingerprint != null

    const val IDENTITY_WAIT_MS = 10_000L
    const val IDENTITY_POLL_MS = 50L
}
