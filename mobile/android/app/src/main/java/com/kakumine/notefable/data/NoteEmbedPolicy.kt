package com.kakumine.notefable.data

import android.content.ComponentCallbacks2
import android.webkit.CookieManager
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import kotlin.coroutines.resume

/**
 * 识别服务端用于区分用户身份的 Cookie（`src/lib/cookie-names.ts`）：
 * 匿名设备 Cookie `notefable_device` 以及 Auth.js 会话 Cookie（含分片 `.0` / `.1`）。
 * CSRF / 回调等辅助 Cookie 不算有效身份，空值也不算。
 */
object NoteEmbedIdentityCookies {
    private const val DEVICE_COOKIE = "notefable_device"
    private const val SESSION_COOKIE = "authjs.session-token"
    private const val SECURE_SESSION_COOKIE = "__Secure-authjs.session-token"

    fun isIdentityCookieName(name: String): Boolean =
        name == DEVICE_COOKIE ||
            name == SESSION_COOKIE ||
            name == SECURE_SESSION_COOKIE ||
            name.startsWith("$SESSION_COOKIE.") ||
            name.startsWith("$SECURE_SESSION_COOKIE.")

    fun hasIdentityCookie(cookies: List<Cookie>): Boolean =
        cookies.any { isIdentityCookieName(it.name) && it.value.isNotBlank() }

    /**
     * 当前身份 Cookie 的稳定指纹（用于检测并行预热期间服务端是否轮换了 `notefable_device` 或登录态）。
     * 没有身份 Cookie 时返回 null。
     */
    fun identityFingerprint(cookies: List<Cookie>): String? {
        val pairs = cookies
            .filter { isIdentityCookieName(it.name) && it.value.isNotBlank() }
            .sortedWith(compareBy<Cookie>({ it.name }, { it.domain }, { it.path }))
            .map { "${it.name}=${it.value}" }
        return if (pairs.isEmpty()) null else pairs.joinToString("\n")
    }

    /** 全部 Cookie 的快照：用于判断全局 `CookieManager` 是否已与 `CookieJar` 同步一致。 */
    fun allCookiesSnapshot(baseUrl: String, cookies: List<Cookie>): String = buildString {
        append(baseUrl)
        cookies
            .sortedWith(compareBy<Cookie>({ it.domain }, { it.path }, { it.name }))
            .forEach { cookie ->
                append('\n')
                append(cookie.domain).append('|')
                append(cookie.path).append('|')
                append(cookie.name).append('=').append(cookie.value).append('|')
                append(cookie.expiresAt).append('|')
                append(cookie.secure).append('|')
                append(cookie.httpOnly).append('|')
                append(cookie.hostOnly).append('|')
                append(cookie.sameSite.orEmpty())
            }
    }
}

/**
 * 启动预热 `/note-embed?warm=1` 的准入规则：
 * - 首次安装或无有效身份 Cookie（含已过期被清理）：必须等 `GET /api/pages` 拿到身份后才预热，避免 WebView 另签第二个匿名身份；
 * - 已有持久化有效身份 Cookie 的冷启动（`identityChanges == 0`）：与页面列表并行预热；
 * - 登录成功后 `IdentityGate` 已 settled：可并行预热；
 * - 退出登录 / 删除账号后会保留旧的账号关联 `notefable_device` 并重置 `IdentityGate`，必须等新身份的页面列表完成后再预热。
 */
object NoteEmbedWarmupPolicy {
    fun canPrewarm(
        notesLoaded: Boolean,
        hasIdentityCookie: Boolean,
        identitySettled: Boolean,
        identityChanges: Int,
    ): Boolean {
        if (!hasIdentityCookie) return false
        if (notesLoaded) return true
        if (identityChanges == 0) return true
        return identitySettled
    }
}

/**
 * 常驻 `/note-embed` WebView 的后台宽限期、空闲过期与内存压力策略（与 iOS `NoteEditorPoolPolicy` 同规则）。
 * 使用单调时钟毫秒值，进程被系统冻结（Android 14+ Cached Apps Freezer / Doze）期间也能在回到前台时准确判断已过时长。
 */
class NoteEmbedPoolPolicy(
    val backgroundGraceMs: Long = BACKGROUND_GRACE_MS,
    val idleTimeoutMs: Long = IDLE_TIMEOUT_MS,
    val busyIdleTimeoutMs: Long = BUSY_IDLE_TIMEOUT_MS,
    val memoryPressureCooldownMs: Long = MEMORY_PRESSURE_COOLDOWN_MS,
) {
    var inBackground: Boolean = false
        private set
    var backgroundedAtMs: Long? = null
        private set
    var parkedAtMs: Long? = null
        private set
    var prewarmBlockedUntilMs: Long? = null
        private set
    /** 收到系统内存压力时如果正有后台 AI 生成任务，等任务一结束立即释放。 */
    var releaseWhenIdle: Boolean = false
        private set

    fun canPrewarmAt(nowMs: Long): Boolean {
        if (inBackground) return false
        val blockedUntil = prewarmBlockedUntilMs ?: return true
        return nowMs >= blockedUntil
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
     * 回到前台时对账：如果停靠的 WebView 在后台已超过宽限期（约 5 分钟）或累计停靠超过 30 分钟空闲上限，
     * 返回 true 通知宿主立即释放（随后由预热逻辑按需重建）；仍在宽限期内则返回 false 直接复用热壳。
     */
    fun onForeground(
        nowMs: Long,
        isParked: Boolean,
        hasWebView: Boolean,
        anyAiBusy: Boolean,
    ): Boolean {
        val bgExpired = inBackground && backgroundedAtMs != null && (nowMs - backgroundedAtMs!!) >= backgroundGraceMs
        val idleExpired = parkedAtMs != null && (nowMs - parkedAtMs!!) >= idleTimeoutMs
        inBackground = false
        backgroundedAtMs = null
        return hasWebView && isParked && !anyAiBusy && (releaseWhenIdle || bgExpired || idleExpired)
    }

    /**
     * 系统内存压力：立即进入预热冷却期；停靠且没有后台 AI 生成时立即释放，有后台 AI 生成时记下待释放标记等结束后立即释放。
     * 打开着编辑页（`!isParked`）绝不销毁，保护未保存编辑。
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

    /** 定时器触发或后台 AI 任务结束时检查是否应当立即销毁停靠中的 WebView。 */
    fun shouldDestroyOnTimer(
        nowMs: Long,
        isParked: Boolean,
        hasWebView: Boolean,
        anyAiBusy: Boolean,
    ): Boolean {
        if (!hasWebView || !isParked || anyAiBusy) return false
        if (releaseWhenIdle) return true
        val bgExpired = inBackground && backgroundedAtMs != null && (nowMs - backgroundedAtMs!!) >= backgroundGraceMs
        val idleExpired = parkedAtMs != null && (nowMs - parkedAtMs!!) >= idleTimeoutMs
        return bgExpired || idleExpired
    }

    companion object {
        const val BACKGROUND_GRACE_MS = 300_000L
        const val IDLE_TIMEOUT_MS = 1_800_000L
        const val BUSY_IDLE_TIMEOUT_MS = 360_000L
        const val MEMORY_PRESSURE_COOLDOWN_MS = 300_000L

        /**
         * 区分真正的内存压力与普通退到后台通知：
         * `TRIM_MEMORY_UI_HIDDEN`（20）在每次切出 App 时都会触发，并不是内存压力，不能触发销毁或预热冷却。
         * `TRIM_MEMORY_RUNNING_LOW`（10）、`RUNNING_CRITICAL`（15）以及后台回收级别（`BACKGROUND`=40、`MODERATE`=60、`COMPLETE`=80）才算内存压力。
         */
        @Suppress("DEPRECATION")
        fun isMemoryPressureTrimLevel(level: Int): Boolean =
            level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW &&
                level != ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN
    }
}

/** 可单测的 Cookie 同步快照跟踪器（用于避免 `ProposalPreviewScreen` 重复清空全局 `CookieManager`）。 */
internal class EmbedCookieSyncTracker {
    @Volatile
    private var syncedSnapshot: String? = null

    fun isSynced(snapshot: String): Boolean = syncedSnapshot == snapshot

    fun markSynced(snapshot: String) {
        syncedSnapshot = snapshot
    }

    fun invalidate() {
        syncedSnapshot = null
    }
}

/**
 * `NoteEmbedHost` 与 `ProposalPreviewScreen` 共用的 `CookieManager` 串行同步器：
 * - 所有对全局 `CookieManager` 的清空与写入经同一把 `Mutex` 串行执行，避免预览页清空常驻编辑器的会话 Cookie；
 * - 当 `CookieJar` 的 Cookie 快照已经同步过且未失效时直接跳过，提案预览首帧即可同步创建并加载 WebView。
 */
object EmbedCookieSync {
    private val mutex = Mutex()
    private val tracker = EmbedCookieSyncTracker()

    fun invalidate() {
        tracker.invalidate()
    }

    fun isSynced(baseUrl: String, cookieJar: CookieJar): Boolean {
        val url = runCatching { baseUrl.toHttpUrl() }.getOrNull() ?: return false
        val snapshot = NoteEmbedIdentityCookies.allCookiesSnapshot(baseUrl, cookieJar.loadForRequest(url))
        return tracker.isSynced(snapshot)
    }

    /** 将 `cookieJar` 同步到 `CookieManager`（已一致时跳过），返回同步时对应的身份 Cookie 指纹。 */
    suspend fun syncIfNeeded(baseUrl: String, cookieJar: CookieJar, force: Boolean = false): String? = mutex.withLock {
        val url = baseUrl.toHttpUrl()
        val cookies = cookieJar.loadForRequest(url)
        val snapshot = NoteEmbedIdentityCookies.allCookiesSnapshot(baseUrl, cookies)
        val fingerprint = NoteEmbedIdentityCookies.identityFingerprint(cookies)
        if (!force && tracker.isSynced(snapshot)) return@withLock fingerprint

        tracker.invalidate()
        val manager = CookieManager.getInstance()
        manager.setAcceptCookie(true)
        suspendCancellableCoroutine { cont -> manager.removeAllCookies { if (cont.isActive) cont.resume(Unit) } }
        cookies.forEach { manager.setCookie(baseUrl, it.toString()) }
        manager.flush()
        tracker.markSynced(snapshot)
        fingerprint
    }
}
