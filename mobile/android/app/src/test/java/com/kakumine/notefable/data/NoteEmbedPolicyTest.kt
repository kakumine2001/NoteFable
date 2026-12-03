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
    fun `identity fingerprint is stable across order and changes when identity cookie rotates`() {
        assertNull(NoteEmbedIdentityCookies.identityFingerprint(listOf(cookie("authjs.csrf-token", "csrf"))))
        val a = cookie("notefable_device", "dev-1")
        val b = cookie("__Secure-authjs.session-token", "sess-1")
        val c = cookie("authjs.csrf-token", "ignored")
        val fp1 = NoteEmbedIdentityCookies.identityFingerprint(listOf(a, b, c))
        val fp2 = NoteEmbedIdentityCookies.identityFingerprint(listOf(b, a))
        assertEquals(fp1, fp2)

        val rotated = NoteEmbedIdentityCookies.identityFingerprint(listOf(cookie("notefable_device", "dev-2"), b))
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
    fun `warmup policy runs in parallel for returning cookies but waits on first install and post sign-out`() {
        // 首次安装没有身份 Cookie：绝不在列表回来前预热，避免 WebView 另建匿名身份。
        assertFalse(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = false,
                identitySettled = false,
                identityChanges = 0,
            ),
        )
        // 首次安装列表读完并拿到 Cookie 后开始预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = true,
                hasIdentityCookie = true,
                identitySettled = true,
                identityChanges = 0,
            ),
        )
        // 已有持久化有效 Cookie 的冷启动（匿名或已登录）：不等列表，与 GET /api/pages 并行预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = true,
                identitySettled = false,
                identityChanges = 0,
            ),
        )
        // 登录成功后 IdentityGate 已 settled：可并行预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = true,
                identitySettled = true,
                identityChanges = 1,
            ),
        )
        // 退出登录 / 删除账号后：旧的账号关联 notefable_device 仍在 jar 里，IdentityGate 已重置 -> 必须等列表拿到新匿名身份。
        assertFalse(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = false,
                hasIdentityCookie = true,
                identitySettled = false,
                identityChanges = 1,
            ),
        )
        // 退出登录后新匿名身份的列表回来：允许预热。
        assertTrue(
            NoteEmbedWarmupPolicy.canPrewarm(
                notesLoaded = true,
                hasIdentityCookie = true,
                identitySettled = true,
                identityChanges = 1,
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

    @Suppress("DEPRECATION")
    @Test
    fun `pool policy releases parked WebView on memory pressure and ignores TRIM_MEMORY_UI_HIDDEN`() {
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE))
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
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
    fun `cookie sync tracker detects matching snapshots and invalidation`() {
        val tracker = EmbedCookieSyncTracker()
        assertFalse(tracker.isSynced("snap-a"))
        tracker.markSynced("snap-a")
        assertTrue(tracker.isSynced("snap-a"))
        assertFalse(tracker.isSynced("snap-b"))
        tracker.invalidate()
        assertFalse(tracker.isSynced("snap-a"))
    }
}
