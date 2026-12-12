package com.kakumine.notefable.data

import android.content.ComponentCallbacks2
import com.kakumine.notefable.data.NoteEmbedPoolPolicy.ParkedReleaseAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NoteEmbedPolicyTest {
    @Test
    fun `pool policy keeps parked webview during background grace and releases after expiry`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(1_000L)
        policy.onBackground(10_000L)
        assertFalse(policy.canPrewarmAt(10_000L))

        val almostExpired = 10_000L + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS - 1_000L
        assertEquals(
            ParkedReleaseAction.Keep,
            policy.evaluateParkedTimer(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false),
        )
        assertEquals(1_000L, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 宽限期内回到前台：保留热壳并按剩余前台空闲时间继续计时。
        assertEquals(
            ParkedReleaseAction.Keep,
            policy.onForeground(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false),
        )
        assertTrue(policy.canPrewarmAt(almostExpired))
        val expectedIdleRemaining = NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS - (almostExpired - 1_000L)
        assertEquals(expectedIdleRemaining, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 再次退到后台且挂起超过 5 分钟：后台定时器释放不预热；若被冻结未跑定时器则回到前台对账时释放并再预热。
        val bgStart = almostExpired + 5_000L
        policy.onBackground(bgStart)
        val afterGrace = bgStart + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS
        assertEquals(
            ParkedReleaseAction.DestroyWithoutRewarm,
            policy.evaluateParkedTimer(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false),
        )
        assertEquals(
            ParkedReleaseAction.DestroyAndRewarm,
            policy.onForeground(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false),
        )
    }

    @Test
    fun `pool policy never destroys active editor on background or memory pressure`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onActivated()
        policy.onBackground(1_000L)
        val muchLater = 1_000L + NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS * 2
        assertEquals(
            ParkedReleaseAction.Keep,
            policy.evaluateParkedTimer(muchLater, isParked = false, hasWebView = true, anyAiBusy = false),
        )
        assertFalse(policy.onMemoryPressure(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertEquals(
            ParkedReleaseAction.Keep,
            policy.onForeground(muchLater, isParked = false, hasWebView = true, anyAiBusy = false),
        )
        assertFalse(policy.canPrewarmAt(muchLater + 1_000L))
        assertTrue(policy.canPrewarmAt(muchLater + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `deferred memory pressure release via timer restarts cooldown and suppresses immediate rewarm`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(0L)
        val pressureAt = 1_000L
        assertFalse(policy.onMemoryPressure(pressureAt, isParked = true, hasWebView = true, anyAiBusy = true))
        assertTrue(policy.releaseWhenIdle)

        // 后台 AI 任务持续超过原本的 5 分钟冷却期。
        val jobEndedAt = pressureAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS + 120_000L
        assertEquals(
            ParkedReleaseAction.Keep,
            policy.evaluateParkedTimer(jobEndedAt - 1_000L, isParked = true, hasWebView = true, anyAiBusy = true),
        )
        assertEquals(NoteEmbedPoolPolicy.BUSY_IDLE_TIMEOUT_MS, policy.nextParkedTimeoutMs(jobEndedAt - 1_000L, anyAiBusy = true))

        // 任务结束触发延迟释放：不立即再预热，并从释放时刻重新开始 5 分钟冷却期。
        assertEquals(0L, policy.nextParkedTimeoutMs(jobEndedAt, anyAiBusy = false))
        assertEquals(
            ParkedReleaseAction.DestroyWithoutRewarm,
            policy.evaluateParkedTimer(jobEndedAt, isParked = true, hasWebView = true, anyAiBusy = false),
        )
        policy.onDestroyed()
        assertFalse(policy.releaseWhenIdle)
        assertFalse(policy.canPrewarmAt(jobEndedAt))
        assertFalse(policy.canPrewarmAt(jobEndedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS - 1L))
        assertTrue(policy.canPrewarmAt(jobEndedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `deferred memory pressure release on foreground restarts cooldown and suppresses immediate rewarm`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(0L)
        policy.onBackground(1_000L)
        val pressureAt = 2_000L
        assertFalse(policy.onMemoryPressure(pressureAt, isParked = true, hasWebView = true, anyAiBusy = true))
        assertTrue(policy.releaseWhenIdle)

        // 原冷却期早已过去，回到前台时 AI 已结束：销毁但不立即再预热，并从此刻重新起算 5 分钟冷却期。
        val returnedAt = pressureAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS + 180_000L
        assertEquals(
            ParkedReleaseAction.DestroyWithoutRewarm,
            policy.onForeground(returnedAt, isParked = true, hasWebView = true, anyAiBusy = false),
        )
        policy.onDestroyed()
        assertFalse(policy.canPrewarmAt(returnedAt))
        assertFalse(policy.canPrewarmAt(returnedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS - 1L))
        assertTrue(policy.canPrewarmAt(returnedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))

        // 打开编辑页会清除未兑现的待释放标记。
        policy.onParked(returnedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS)
        policy.onMemoryPressure(returnedAt + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS + 1_000L, isParked = true, hasWebView = true, anyAiBusy = true)
        assertTrue(policy.releaseWhenIdle)
        policy.onActivated()
        assertFalse(policy.releaseWhenIdle)
    }

    @Test
    fun `pool policy releases parked webview on memory pressure and respects cooldown`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(1_000L)
        assertTrue(policy.onMemoryPressure(2_000L, isParked = true, hasWebView = true, anyAiBusy = false))
        policy.onDestroyed()
        assertFalse(policy.canPrewarmAt(2_000L + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS - 1L))
        assertTrue(policy.canPrewarmAt(2_000L + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `pool policy expires foreground idle across brief background round trip`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(0L)
        policy.onBackground(28 * 60_000L)
        assertEquals(2 * 60_000L, policy.nextParkedTimeoutMs(28 * 60_000L, anyAiBusy = false))
        assertEquals(
            ParkedReleaseAction.DestroyAndRewarm,
            policy.onForeground(31 * 60_000L, isParked = true, hasWebView = true, anyAiBusy = false),
        )
    }

    @Test
    fun `parked renderer crash allows one automatic rewarm then blocks crash loops for five minutes`() {
        val policy = NoteEmbedPoolPolicy()
        val window = NoteEmbedPoolPolicy.PARKED_CRASH_LOOP_WINDOW_MS

        // 首次在前台停靠进程崩溃：允许自动再预热一次。
        policy.onParked(1_000L)
        assertTrue(policy.onParkedProcessTerminated(2_000L, didCrash = true))
        policy.onDestroyed()
        assertTrue(policy.canPrewarmAt(2_000L))

        // 5 分钟内再次崩溃：禁止自动再预热并在之后 5 分钟内阻塞自动预热。
        policy.onParked(2_500L)
        val secondDeath = 2_000L + window - 1_000L
        assertFalse(policy.onParkedProcessTerminated(secondDeath, didCrash = true))
        policy.onDestroyed()
        assertFalse(policy.canPrewarmAt(secondDeath))
        assertFalse(policy.canPrewarmAt(secondDeath + window - 1L))

        // 连续 5 分钟无崩溃后保护解除，允许正常预热且下一次崩溃重新获得一次自动再预热机会。
        val afterWindow = secondDeath + window
        assertTrue(policy.canPrewarmAt(afterWindow))
        policy.onParked(afterWindow)
        assertTrue(policy.onParkedProcessTerminated(afterWindow, didCrash = true))
    }

    @Test
    fun `system renderer reclaim does not count toward crash loop guard`() {
        val policy = NoteEmbedPoolPolicy()

        // 系统反复回收（didCrash = false）：不计入崩溃循环保护，每次都正常销毁并允许再预热。
        policy.onParked(1_000L)
        assertTrue(policy.onParkedProcessTerminated(2_000L, didCrash = false))
        policy.onDestroyed()
        assertNull(policy.lastParkedProcessDeathMs)

        policy.onParked(3_000L)
        assertTrue(policy.onParkedProcessTerminated(4_000L, didCrash = false))
        policy.onDestroyed()
        assertNull(policy.lastParkedProcessDeathMs)
        assertTrue(policy.canPrewarmAt(4_000L))

        // 一次真正崩溃后遇到系统回收：不触发防循环保护。
        policy.onParked(5_000L)
        assertTrue(policy.onParkedProcessTerminated(6_000L, didCrash = true))
        policy.onDestroyed()
        policy.onParked(7_000L)
        assertTrue(policy.onParkedProcessTerminated(8_000L, didCrash = false))
        policy.onDestroyed()
        assertTrue(policy.canPrewarmAt(8_000L))

        // 再发生第二次真正崩溃（距 6_000 未满 5 分钟）才触发防循环保护。
        policy.onParked(9_000L)
        assertFalse(policy.onParkedProcessTerminated(10_000L, didCrash = true))
        assertFalse(policy.canPrewarmAt(10_000L))
    }

    @Test
    fun `parked process termination during memory pressure cooldown does not bypass cooldown`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(1_000L)
        policy.onMemoryPressure(2_000L, isParked = true, hasWebView = true, anyAiBusy = true)
        assertFalse(policy.onParkedProcessTerminated(3_000L, didCrash = false))
        assertFalse(policy.onParkedProcessTerminated(4_000L, didCrash = true))
        assertFalse(policy.canPrewarmAt(4_000L))
    }

    @Test
    @Suppress("DEPRECATION")
    fun `trim memory level excludes ui hidden and background and treats real pressure levels as pressure`() {
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE))
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
        assertFalse(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_MODERATE))
        assertTrue(NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(ComponentCallbacks2.TRIM_MEMORY_COMPLETE))
    }

    @Test
    fun `the resident web view is reused only with the identity it was loaded with`() {
        val now = WebIdentity(settled = true, fingerprint = "a")
        assertTrue(NoteEmbedIdentity.canReuse("a", now))
        // 服务端换了设备 Cookie、登录状态变了：换一个新的 WebView 带上现在的 Cookie。
        assertFalse(NoteEmbedIdentity.canReuse("b", now))
        // 加载时还没有设备 Cookie（新装、超时后照旧加载）而现在有了：不接着用（网页可能已经被发了别的身份）。
        assertFalse(NoteEmbedIdentity.canReuse(null, now))
        // 身份还没确定（网络不稳、第一个请求没成功）而指纹没变：接着用（重新加载同步进去的也是同一组 Cookie），变了不用。
        assertTrue(NoteEmbedIdentity.canReuse("a", WebIdentity(settled = false, fingerprint = "a")))
        assertFalse(NoteEmbedIdentity.canReuse("a", WebIdentity(settled = false, fingerprint = "b")))
        // 还没确定、两边都没有设备 Cookie：不接着用（重新加载、先等身份）。
        assertFalse(NoteEmbedIdentity.canReuse(null, WebIdentity(settled = false, fingerprint = null)))
        // 服务端出错没签发设备 Cookie、两边都没有：和以前一样接着用（重新加载也同步不进身份）。
        assertTrue(NoteEmbedIdentity.canReuse(null, WebIdentity(settled = true, fingerprint = null)))
    }

    @Test
    fun `separate preview leaves the shared cookie store alone only for an already loaded confirmed identity`() {
        val current = WebIdentity(settled = true, fingerprint = "a")
        assertTrue(NoteEmbedIdentity.canShareWithPreview(true, "a", current))
        assertFalse(NoteEmbedIdentity.canShareWithPreview(false, "a", current))
        assertFalse(NoteEmbedIdentity.canShareWithPreview(true, "b", current))
        assertFalse(NoteEmbedIdentity.canShareWithPreview(true, "a", current.copy(settled = false)))
        assertFalse(NoteEmbedIdentity.canShareWithPreview(true, null, current.copy(fingerprint = null)))
    }

    @Test
    fun `cold loads wait for the identity and the warm-up needs a settled device cookie`() {
        assertTrue(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled = false, fingerprint = null)))
        assertTrue(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled = false, fingerprint = "old")))
        assertFalse(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled = true, fingerprint = "a")))
        assertTrue(NoteEmbedIdentity.canPrewarm(WebIdentity(settled = true, fingerprint = "a")))
        assertFalse(NoteEmbedIdentity.canPrewarm(WebIdentity(settled = true, fingerprint = null)))
        assertFalse(NoteEmbedIdentity.canPrewarm(WebIdentity(settled = false, fingerprint = "old")))
    }
}
