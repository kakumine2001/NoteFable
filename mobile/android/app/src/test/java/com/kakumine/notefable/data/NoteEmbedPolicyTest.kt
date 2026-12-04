package com.kakumine.notefable.data

import android.content.ComponentCallbacks2
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        assertFalse(policy.shouldDestroyOnTimer(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false))
        assertEquals(1_000L, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 宽限期内回到前台：保留热壳并按剩余前台空闲时间继续计时。
        assertFalse(policy.onForeground(almostExpired, isParked = true, hasWebView = true, anyAiBusy = false))
        assertTrue(policy.canPrewarmAt(almostExpired))
        val expectedIdleRemaining = NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS - (almostExpired - 1_000L)
        assertEquals(expectedIdleRemaining, policy.nextParkedTimeoutMs(almostExpired, anyAiBusy = false))

        // 再次退到后台且挂起超过 5 分钟：回到前台对账时立即释放。
        val bgStart = almostExpired + 5_000L
        policy.onBackground(bgStart)
        val afterGrace = bgStart + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS
        assertTrue(policy.shouldDestroyOnTimer(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false))
        assertTrue(policy.onForeground(afterGrace, isParked = true, hasWebView = true, anyAiBusy = false))
    }

    @Test
    fun `pool policy never destroys active editor on background or memory pressure`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onActivated()
        policy.onBackground(1_000L)
        val muchLater = 1_000L + NoteEmbedPoolPolicy.IDLE_TIMEOUT_MS * 2
        assertFalse(policy.shouldDestroyOnTimer(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertFalse(policy.onMemoryPressure(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertFalse(policy.onForeground(muchLater, isParked = false, hasWebView = true, anyAiBusy = false))
        assertFalse(policy.canPrewarmAt(muchLater + 1_000L))
        assertTrue(policy.canPrewarmAt(muchLater + NoteEmbedPoolPolicy.MEMORY_PRESSURE_COOLDOWN_MS))
    }

    @Test
    fun `pool policy protects background ai generation then releases when idle`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(0L)
        policy.onBackground(1_000L)
        val afterGrace = 1_000L + NoteEmbedPoolPolicy.BACKGROUND_GRACE_MS + 60_000L

        assertFalse(policy.shouldDestroyOnTimer(afterGrace, isParked = true, hasWebView = true, anyAiBusy = true))
        assertEquals(NoteEmbedPoolPolicy.BUSY_IDLE_TIMEOUT_MS, policy.nextParkedTimeoutMs(afterGrace, anyAiBusy = true))
        assertFalse(policy.onMemoryPressure(afterGrace, isParked = true, hasWebView = true, anyAiBusy = true))
        assertTrue(policy.releaseWhenIdle)

        assertEquals(0L, policy.nextParkedTimeoutMs(afterGrace + 1_000L, anyAiBusy = false))
        assertTrue(policy.shouldDestroyOnTimer(afterGrace + 1_000L, isParked = true, hasWebView = true, anyAiBusy = false))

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
        assertTrue(policy.onForeground(31 * 60_000L, isParked = true, hasWebView = true, anyAiBusy = false))
    }

    @Test
    fun `parked process death allows one automatic rewarm then blocks crash loops for five minutes`() {
        val policy = NoteEmbedPoolPolicy()
        val window = NoteEmbedPoolPolicy.PARKED_CRASH_LOOP_WINDOW_MS

        // 首次在前台停靠进程死亡：允许自动再预热一次。
        policy.onParked(1_000L)
        assertTrue(policy.onParkedProcessTerminated(2_000L))
        policy.onDestroyed()
        assertTrue(policy.canPrewarmAt(2_000L))

        // 5 分钟内再次死亡：禁止自动再预热并在之后 5 分钟内阻塞自动预热。
        policy.onParked(2_500L)
        val secondDeath = 2_000L + window - 1_000L
        assertFalse(policy.onParkedProcessTerminated(secondDeath))
        policy.onDestroyed()
        assertFalse(policy.canPrewarmAt(secondDeath))
        assertFalse(policy.canPrewarmAt(secondDeath + window - 1L))

        // 连续 5 分钟无死亡后保护解除，允许正常预热且下一次死亡重新获得一次自动再预热机会。
        val afterWindow = secondDeath + window
        assertTrue(policy.canPrewarmAt(afterWindow))
        policy.onParked(afterWindow)
        assertTrue(policy.onParkedProcessTerminated(afterWindow))
    }

    @Test
    fun `parked process death in background does not rewarm immediately and still tracks crash window`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(1_000L)
        policy.onBackground(2_000L)

        // 后台中死亡不立刻触发前台预热，但记下死亡时刻。
        assertFalse(policy.onParkedProcessTerminated(10_000L))
        policy.onDestroyed()

        // 回到前台后可正常预热一次；若 5 分钟内再次停靠死亡则进入防循环保护。
        policy.onForeground(20_000L, isParked = false, hasWebView = false, anyAiBusy = false)
        assertTrue(policy.canPrewarmAt(20_000L))
        policy.onParked(20_000L)
        assertFalse(policy.onParkedProcessTerminated(30_000L))
        assertFalse(policy.canPrewarmAt(30_000L))
    }

    @Test
    fun `parked process death during memory pressure cooldown does not bypass cooldown`() {
        val policy = NoteEmbedPoolPolicy()
        policy.onParked(1_000L)
        policy.onMemoryPressure(2_000L, isParked = true, hasWebView = true, anyAiBusy = true)
        assertFalse(policy.onParkedProcessTerminated(3_000L))
        assertFalse(policy.canPrewarmAt(3_000L))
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
}
