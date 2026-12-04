package com.kakumine.notefable.data

import android.content.ComponentCallbacks2
import okhttp3.Cookie
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NoteEmbedPolicyTest {
    private fun cookie(
        name: String,
        value: String,
        domain: String = "app.notefable.com",
        path: String = "/",
        expiresAt: Long = 253_402_300_799_999L,
    ): Cookie = Cookie.Builder()
        .name(name)
        .value(value)
        .domain(domain)
        .path(path)
        .expiresAt(expiresAt)
        .secure()
        .httpOnly()
        .build()

    @Test
    fun `identity cookies recognize device and Auth js session tokens including chunks`() {
        assertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("notefable_device"))
        assertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.session-token"))
        assertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("__Secure-authjs.session-token"))
        assertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.session-token.0"))
        assertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("__Secure-authjs.session-token.1"))

        assertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.csrf-token"))
        assertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("__Host-authjs.csrf-token"))
        assertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.callback-url"))
        assertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("notefable_native_nonce"))

        assertFalse(NoteEmbedIdentityCookies.hasIdentityCookie(emptyList()))
        assertFalse(NoteEmbedIdentityCookies.hasIdentityCookie(listOf(cookie("authjs.csrf-token", "abc"))))
        assertFalse(NoteEmbedIdentityCookies.hasIdentityCookie(listOf(cookie("notefable_device", ""))))
        assertTrue(NoteEmbedIdentityCookies.hasIdentityCookie(listOf(cookie("notefable_device", "dev-1"))))
        assertTrue(NoteEmbedIdentityCookies.hasIdentityCookie(listOf(cookie("__Secure-authjs.session-token.0", "chunk"))))
    }

    @Test
    fun `identity fingerprint matches CookieManager header format and detects rotation`() {
        assertNull(NoteEmbedIdentityCookies.identityFingerprint(listOf(cookie("authjs.csrf-token", "csrf"))))
        assertNull(NoteEmbedIdentityCookies.identityFingerprintFromHeader(null))
        assertNull(NoteEmbedIdentityCookies.identityFingerprintFromHeader("authjs.csrf-token=abc; foo=bar"))

        val a = cookie("notefable_device", "dev-1")
        val b = cookie("__Secure-authjs.session-token", "sess-1")
        val c = cookie("authjs.csrf-token", "ignored")
        val fp1 = NoteEmbedIdentityCookies.identityFingerprint(listOf(a, b, c))
        val fp2 = NoteEmbedIdentityCookies.identityFingerprint(listOf(b, a))
        val fromHeader = NoteEmbedIdentityCookies.identityFingerprintFromHeader(
            "authjs.csrf-token=ignored; notefable_device=dev-1; __Secure-authjs.session-token=sess-1",
        )
        assertEquals(fp1, fp2)
        assertEquals(fp1, fromHeader)

        val rotated = NoteEmbedIdentityCookies.identityFingerprintFromHeader(
            "notefable_device=dev-minted; __Secure-authjs.session-token=sess-1",
        )
        assertNotEquals(fp1, rotated)
    }

    @Test
    fun `allCookiesSnapshot is order-independent and tracks cookie mutations`() {
        val c1 = cookie("notefable_device", "dev-1")
        val c2 = cookie("authjs.csrf-token", "csrf-1")
        val snap1 = NoteEmbedIdentityCookies.allCookiesSnapshot("https://app.notefable.com", listOf(c1, c2))
        val snap2 = NoteEmbedIdentityCookies.allCookiesSnapshot("https://app.notefable.com", listOf(c2, c1))
        assertEquals(snap1, snap2)

        val snapChanged = NoteEmbedIdentityCookies.allCookiesSnapshot(
            "https://app.notefable.com",
            listOf(cookie("notefable_device", "dev-2"), c2),
        )
        assertNotEquals(snap1, snapChanged)
    }

    @Test
    fun `warmup policy runs in parallel for returning cookies and waits on first install or persisted sign-out flag`() {
        // 首次安装没有身份 Cookie：绝不在列表回来前预热，避免 WebView 另建匿名身份。
        assertFalse(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = false,
                identitySettled = false,
                awaitingNewIdentity = false,
            ),
        )
        // 首次安装列表读完并拿到 Cookie 后开始预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = true,
                hasIdentityCookie = true,
                identitySettled = true,
                awaitingNewIdentity = false,
            ),
        )
        // 已有持久化有效 Cookie 的冷启动（匿名或已登录）：不等列表，与 GET /api/pages 并行预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = true,
                identitySettled = false,
                awaitingNewIdentity = false,
            ),
        )
        // 退出登录 / 删除账号后（含离线退出后杀进程重启）：awaitingNewIdentity 为 true，必须等闸门 settled 且列表回来。
        assertFalse(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = true,
                identitySettled = false,
                awaitingNewIdentity = true,
            ),
        )
        assertFalse(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = true,
                hasIdentityCookie = true,
                identitySettled = false,
                awaitingNewIdentity = true,
            ),
        )
        // 闸门 settled 且拿到新身份的列表后，允许预热（即使标记尚未被读取前刷新也放行，通常此时标记已清零）。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = true,
                hasIdentityCookie = true,
                identitySettled = true,
                awaitingNewIdentity = true,
            ),
        )
    }

    @Test
    fun `pool policy keeps parked WebView during background grace period and releases after expiry`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(nowMs = 1_000L)
        policy.onBackground(nowMs = 10_000L)
        assertFalse(policy.canPrewarmAt(10_000L))

        // 退到后台 4 分 59 秒：未超宽限期，不销毁，定时还剩 1 秒。
        val almostExpired = 10_000L + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS - 1_000L
        assertFalse(policy.shouldDestroyOnTimer(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false))
        assertEquals(1_000L, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 4 分 59 秒回到前台：保留热壳，恢复前台预热许可，前台空闲按剩余时间接着算。
        assertFalse(policy.onForeground(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false))
        assertTrue(policy.canPrewarmAt(almostExpired))
        val expectedIdleRemaining = NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS - (almostExpired - 1_000L)
        assertEquals(expectedIdleRemaining, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 再次退到后台并在挂起/冻结中超过 5 分钟：回到前台时立刻判定过期释放。
        val bgStart = almostExpired + 5_000L
        policy.onBackground(nowMs = bgStart)
        val afterGrace = bgStart + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS
        assertTrue(policy.shouldDestroyOnTimer(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false))
        assertTrue(policy.onForeground(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false))
    }

    @Test
    fun `pool policy never destroys active editor on background or memory pressure`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onActivated()
        policy.onBackground(nowMs = 1_000L)
        val muchLater = 1_000L + NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS * 2
        assertFalse(policy.shouldDestroyOnTimer(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertFalse(policy.onMemoryPressure(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertFalse(policy.onForeground(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        // 内存压力后冷却期照常生效。
        assertFalse(policy.canPrewarmAt(muchLater + 1_000L))
        assertTrue(policy.canPrewarmAt(muchLater + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `pool policy protects background AI generation until finished and then releases immediately`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(nowMs = 0L)
        policy.onBackground(nowMs = 1_000L)
        val afterGrace = 1_000L + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS + 60_000L

        // AI 生成进行中：后台超时与内存压力都不中途销毁，按 busyIdleTimeoutMs 续检。
        assertFalse(policy.shouldDestroyOnTimer(afterGrace, isParked = true, hasWebView = true, anyAiBusy = true))
        assertEquals(NoteEmbedPoolPolicy.BUSY_IDLE_TIMEOUT_MS, policy.nextParkedTimeoutMs(afterGrace, anyAiBusy = true))
        assertFalse(policy.onMemoryPressure(afterGrace, isParked = true, hasWebView = true, anyAiBusy = true))
        assertTrue(policy.releaseWhenIdle)

        // 生成一结束：立即要求释放。
        assertEquals(0L, policy.nextParkedTimeoutMs(afterGrace + 1_000L, anyAiBusy = false))
        assertTrue(policy.shouldDestroyOnTimer(afterGrace + 1_000L, isParked = true, hasWebView = true, anyAiBusy = false))

        // 如果用户在生成完成前重新打开编辑器，待释放标记清除。
        policy.onActivated()
        assertFalse(policy.releaseWhenIdle)
    }

    @Test
    fun `pool policy defers identity mismatch rebuild while busy and survives activation until park`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(nowMs = 0L)
        policy.onIdentityMismatchWhileBusy()
        assertTrue(policy.pendingIdentityRebuild)

        // 后台 AI 还在跑时，即使打开编辑器（onActivated）也不丢掉待重建标记，离开时仍为 busy 不销毁。
        policy.onActivated()
        assertTrue(policy.pendingIdentityRebuild)
        assertFalse(policy.shouldDestroyOnPark(anyAiBusy = true))

        // 回到停靠状态且 AI 任务结束：立即销毁重建。
        assertTrue(policy.shouldDestroyOnPark(anyAiBusy = false))
        assertEquals(0L, policy.nextParkedTimeoutMs(1_000L, anyAiBusy = false))
        assertTrue(policy.shouldDestroyOnTimer(1_000L, isParked = true, hasWebView = true, anyAiBusy = false))

        policy.onDestroyed()
        assertFalse(policy.pendingIdentityRebuild)
    }

    @Suppress("DEPRECATION")
    @Test
    fun `pool policy ignores UI_HIDDEN and BACKGROUND trim levels and releases on real memory pressure`() {
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE))
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_MODERATE))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_COMPLETE))

        val policy = NoteEmbedPoolPolicy()
        policy.onParked(nowMs = 1_000L)
        assertTrue(policy.onMemoryPressure(nowMs = 2_000L, isParked = true, hasWebView = true, anyAiBusy = false))
        policy.onDestroyed()
        assertFalse(policy.canPrewarmAt(2_000L + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS - 1L))
        assertTrue(policy.canPrewarmAt(2_000L + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `pool policy expires foreground 30m idle across brief background round-trip`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(nowMs = 0L)
        // 停靠 28 分钟后切到后台 3 分钟（未满 5 分钟后台宽限，但总停靠已达 31 分钟）。
        policy.onBackground(nowMs = 28 * 60_000L)
        assertEquals(2 * 60_000L, policy.nextParkedTimeoutMs(28 * 60_000L, anyAiBusy = false))
        assertTrue(policy.onForeground(31 * 60_000L, isParked = true, hasWebView = true, anyAiBusy = false))
    }

    @Test
    fun `cookie sync tracker requires both snapshot and live WebView identity cookies to match`() {
        val tracker = EmbedCookieSyncTracker()
        assertFalse(tracker.isSynced("snap-a", "notefable_device=dev-1", "notefable_device=dev-1"))
        tracker.markSynced("snap-a")
        assertTrue(tracker.isSynced("snap-a", "notefable_device=dev-1", "notefable_device=dev-1"))
        // WebView 内部请求收到了服务端新签发的匿名 Cookie，即使 jar 快照未变也不得跳过同步。
        assertFalse(tracker.isSynced("snap-a", "notefable_device=dev-minted", "notefable_device=dev-1"))
        assertFalse(tracker.isSynced("snap-a", null, "notefable_device=dev-1"))
        assertFalse(tracker.isSynced("snap-b", "notefable_device=dev-1", "notefable_device=dev-1"))
        tracker.invalidate()
        assertFalse(tracker.isSynced("snap-a", "notefable_device=dev-1", "notefable_device=dev-1"))
    }
}
