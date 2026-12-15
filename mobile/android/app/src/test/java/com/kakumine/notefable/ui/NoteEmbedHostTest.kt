package com.kakumine.notefable.ui

import android.app.Application
import android.os.Looper
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.WebIdentity
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@OptIn(ExperimentalCoroutinesApi::class)
class NoteEmbedHostTest {
    private val context get() = RuntimeEnvironment.getApplication()
    private val base = "https://notes.example"
    private val page = OpenNote("first", "Test", null, reveal = "hit")
    private var device = "one"
    private val jar = object : CookieJar {
        override fun loadForRequest(url: HttpUrl) = cookies()
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
    }

    private fun cookies() = listOf(Cookie.Builder().name(IdentityGate.DEVICE_COOKIE).value(device).domain("notes.example").build())

    private fun TestScope.host() = NoteEmbedHost(context.cacheDir, backgroundScope, { null }) {
        WebIdentity(true, IdentityGate.identityFingerprint(cookies()))
    }

    private fun NoteEmbedHost.prewarm() = prewarm(context, "light", 0, "$base/note-embed?warm=1", base, jar)

    private fun NoteEmbedHost.open(note: OpenNote = page): WebView {
        val view = attachWebView(context, base, 0)
        show(context, note, "en", "light", 0, null, null, null, { _, _, reveal ->
            "$base/note-embed?page=${note.id}" + (reveal?.let { "&reveal=$it" } ?: "")
        }, base, jar)
        return view
    }

    @Test
    fun rendererExitReleasesTheWarmEditorAndColdLoadsTheCurrentPage() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        runCurrent()
        assertTrue(shadowOf(warm).lastEvaluatedJavascript.contains("openPage"))
        warm.rendererGone()
        assertTrue(shadowOf(warm).wasDestroyCalled())
        assertNull(host.webView)
        assertNull(host.bridge.webView)
        assertEquals(1, host.generation)
        host.prewarm()
        runCurrent()
        assertNull(host.webView)
        val fresh = host.open(page.copy(id = "copy"))
        runCurrent()
        assertNotSame(warm, fresh)
        assertEquals("$base/note-embed?page=copy", fresh.url)
        assertFalse(fresh.canGoBack())
        advanceTimeBy(3_001)
        assertSame(fresh, host.webView)
    }

    @Test
    fun missingOpenPageCallbackDoesNotStallTheWarmFallback() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        runCurrent()
        assertTrue(shadowOf(warm).lastEvaluatedJavascript.contains("openPage"))
        advanceTimeBy(3_001)
        assertEquals(1, host.generation)
        assertNull(host.webView)
        val fresh = host.open()
        runCurrent()
        assertNotSame(warm, fresh)
        assertEquals("$base/note-embed?page=first&reveal=hit", fresh.url)
    }

    @Test
    fun missingMountProbeCallbackSharesTheWarmOpenDeadline() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        advanceTimeBy(2_000)
        shadowOf(warm).lastEvaluatedJavascriptCallback.onReceiveValue("false")
        runCurrent()
        assertEquals("!!window.notefableEmbed", shadowOf(warm).lastEvaluatedJavascript)
        advanceTimeBy(1_001)
        assertNull(host.webView)
        assertEquals(1, host.generation)
    }

    @Test
    fun successfulWarmOpenKeepsTheSameViewAndItsHistory() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        runCurrent()
        shadowOf(warm).lastEvaluatedJavascriptCallback.onReceiveValue("false")
        runCurrent()
        assertEquals("!!window.notefableEmbed", shadowOf(warm).lastEvaluatedJavascript)
        shadowOf(warm).lastEvaluatedJavascriptCallback.onReceiveValue("false")
        advanceTimeBy(151)
        assertTrue(shadowOf(warm).lastEvaluatedJavascript.contains("openPage"))
        shadowOf(warm).lastEvaluatedJavascriptCallback.onReceiveValue("true")
        advanceTimeBy(3_001)
        assertSame(warm, host.webView)
        assertEquals("$base/note-embed?warm=1", warm.url)
        assertEquals(0, host.generation)
    }

    @Test
    fun readyBeforeTheJavascriptResultProtectsAnAlreadyEditablePage() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        runCurrent()
        host.bridge.postMessage("""{"type":"ready","page":{"id":"first"}}""")
        shadowOf(Looper.getMainLooper()).idle()
        advanceTimeBy(3_001)
        assertEquals(1, host.readyCount)
        assertSame(warm, host.webView)
        assertTrue(host.bridge.acceptingFiles)
    }

    @Test
    fun changingIdentityDropsQueuedPageMessagesAndTheOldOpenCallback() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val warm = host.open()
        runCurrent()
        val callback = shadowOf(warm).lastEvaluatedJavascriptCallback
        host.bridge.postMessage("""{"type":"ready","page":{"id":"first"}}""")
        device = "two"
        host.open()
        assertNull(host.webView)
        val fresh = host.open()
        runCurrent()
        shadowOf(Looper.getMainLooper()).idle()
        callback.onReceiveValue("false")
        advanceTimeBy(3_001)
        assertEquals(0, host.readyCount)
        assertFalse(host.bridge.acceptingFiles)
        assertSame(fresh, host.webView)
        assertEquals("$base/note-embed?page=first&reveal=hit", fresh.url)
    }

    @Test
    fun aCrashFailsInFlightSavesAndSystemReclaimsDoNotBlockRecovery() = runTest {
        val host = host()
        host.open().rendererGone(crashed = false)
        val view = host.open()
        runCurrent()
        host.bridge.postMessage("""{"type":"ready","page":{"id":"first"}}""")
        shadowOf(Looper.getMainLooper()).idle()
        assertFalse(host.cancelPendingRecovery(page.editor))
        assertSame(view, host.webView)
        val saving = async { host.bridge.flush() }
        val changingIcon = async { host.bridge.pageIcon("😃", page.id) }
        runCurrent()
        assertFalse(saving.isCompleted)
        assertFalse(changingIcon.isCompleted)
        view.rendererGone()
        runCurrent()
        assertTrue(saving.isCompleted)
        assertFalse(saving.await().ok)
        assertTrue(changingIcon.isCompleted)
        assertFalse(changingIcon.await())
        host.open().rendererGone(crashed = false)
        assertNull(host.failedEditor)
        val fresh = host.open()
        runCurrent()
        assertEquals("$base/note-embed?page=first", fresh.url)
        host.park()
        assertSame(fresh, host.open())
        runCurrent()
        assertTrue(shadowOf(fresh).lastEvaluatedJavascript.contains("hit"))
        fresh.rendererGone()
        assertNull(host.failedEditor)
    }

    @Test
    fun saveStillRequiresThePageAnswerAndHonorsUnsavedChanges() = runTest {
        val host = host()
        val view = host.open()
        runCurrent()
        val saving = async { host.bridge.flush() }
        runCurrent()
        val browser = shadowOf(view)
        val request = browser.lastEvaluatedJavascript.substringAfter("e.flush(\"").substringBefore("\"")
        browser.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertFalse(saving.isCompleted)
        host.bridge.postMessage("""{"type":"flushed","requestId":"$request","ok":false,"kept":true}""")
        assertEquals(FlushResult(false, draftKept = true), saving.await())
    }

    @Test
    fun aSecondFullScreenWizardCrashFallsBackToItsOwnFailureHandler() = runTest {
        val host = host()
        fun showWizard(): WebView {
            val view = host.attachWebView(context, base, 0)
            host.showWizard(context, "light", "en", 0, null, "$base/note-embed?warm=1", base, jar)
            return view
        }
        repeat(2) {
            val view = showWizard()
            runCurrent()
            assertEquals("$base/note-embed?warm=1", view.url)
            view.rendererGone()
        }
        val placeholder = showWizard()
        runCurrent()
        assertNull(placeholder.url)
        assertFalse(host.openSlidesWizard("open"))
        host.parkWizard(host.mountCount)
        assertNull(host.webView)
        assertNull(host.failedEditor)
    }

    @Test
    fun aCrashBetweenAttachAndShowRemountsAndIgnoresStaleRendererEvents() = runTest {
        val host = host()
        host.prewarm()
        runCurrent()
        val old = host.attachWebView(context, base, 0)
        val oldClient = old.webViewClient
        old.rendererGone()
        assertEquals(1, host.generation)
        assertNull(host.webView)
        host.prewarm()
        assertNull(host.webView)
        val fresh = host.open()
        runCurrent()
        oldClient.onRenderProcessGone(old, crashDetail(true))
        assertSame(fresh, host.webView)
        assertEquals(1, host.generation)
        assertEquals("$base/note-embed?page=first&reveal=hit", fresh.url)
    }

    @Test
    fun parkedCrashesReleaseTheViewBeforeRewarmingAndStopOnTheSecondCrash() = runTest {
        val host = host()
        var rewarms = 0
        host.onIdleDestroyed = {
            assertNull(host.webView)
            rewarms++
            host.prewarm()
        }
        host.prewarm()
        runCurrent()
        val original = requireNotNull(host.webView)
        original.rendererGone()
        runCurrent()
        val next = requireNotNull(host.webView)
        assertNotSame(original, next)
        next.rendererGone()
        host.prewarm()
        runCurrent()
        assertNull(host.webView)
        assertEquals(1, rewarms)
        assertEquals(0, host.generation)
    }
}

internal fun WebView.rendererGone(crashed: Boolean = true) {
    assertTrue(webViewClient.onRenderProcessGone(this, crashDetail(crashed)))
}

@Suppress("DEPRECATION")
private fun crashDetail(crashed: Boolean) = object : RenderProcessGoneDetail() {
    override fun didCrash() = crashed
    override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_IMPORTANT
}
