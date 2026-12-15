package com.kakumine.notefable.ui

import android.app.Application
import android.os.Looper
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import com.kakumine.notefable.data.AiGenerateFallback
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.EmbedMessage
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.SlidesWizardSource
import com.kakumine.notefable.data.WebIdentity
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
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
    private var session: String? = null
    private val jar = object : CookieJar {
        override fun loadForRequest(url: HttpUrl) = cookies()
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
    }

    private fun cookies() = buildList {
        add(Cookie.Builder().name(IdentityGate.DEVICE_COOKIE).value(device).domain("notes.example").build())
        session?.let { add(Cookie.Builder().name("__Secure-authjs.session-token").value(it).domain("notes.example").build()) }
    }

    private fun TestScope.host(takeTarget: (Int) -> AiGenerateTarget? = { null }) = NoteEmbedHost(
        context.cacheDir, backgroundScope, { null }, takeAiGenerateTarget = takeTarget,
    ) {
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
    fun missingAiGenerateCallbackDoesNotResendThePrompt() = runTest {
        val target = AiGenerateTarget(kind = PageKind.Note, prompt = "Plan", autoStart = true)
        var calls = 0
        val host = host { calls++; target }
        val view = host.open()
        val browser = shadowOf(view)
        val opening = async { host.openAiGenerate(1, null, null) }
        runCurrent()
        assertEquals("!!window.notefableEmbed", browser.lastEvaluatedJavascript)
        browser.lastEvaluatedJavascriptCallback.onReceiveValue("false")
        advanceTimeBy(2_101)
        assertEquals(0, calls)
        browser.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertTrue(browser.lastEvaluatedJavascript.contains(""""autoStart":true"""))
        val lost = browser.lastEvaluatedJavascriptCallback
        advanceTimeBy(2_051)
        assertSame(lost, browser.lastEvaluatedJavascriptCallback)
        host.bridge.postMessage("""{"type":"aiGenerate","state":"open"}""")
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue(opening.await())
        assertEquals(1, calls)
    }

    @Test
    fun anonymousReplacementCannotReceiveTheUnconfirmedInputFromAnExpiredSession() = runTest {
        session = "initial"
        val gate = IdentityGate("notes.example")
        val vm = NotesViewModel(NotesViewModelTest.FakeNotes(), NotesViewModelTest.MemoryPrefs()) {
            gate.aiGenerateIdentity(cookies())
        }
        vm.openAiGenerate(AiGenerateTarget(kind = PageKind.Note, prompt = "Plan", autoStart = true))
        val panel = requireNotNull(vm.state.value.aiGenerate)
        val host = host(vm::takeAiGenerateTarget)
        fun mount(): WebView = host.attachWebView(context, base, 0).also {
            host.showAiGenerate(context, "light", "en", 0, null, "$base/note-embed?warm=1", base, jar)
        }
        val first = mount()
        val opening = async { host.openAiGenerate(panel.request, null, null) }
        runCurrent()
        session = "renewed"
        shadowOf(first).lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertEquals(
            Json.parseToJsonElement("""{"action":"open","openId":"${panel.target.openId}","kind":"note","prompt":"Plan","autoStart":true}"""),
            aiGenerateCommand(shadowOf(first).lastEvaluatedJavascript),
        )
        shadowOf(first).lastEvaluatedJavascriptCallback.onReceiveValue("\"open\"")
        assertTrue(opening.await())
        first.rendererGone(crashed = false)
        session = null // 同一设备，没有显式退出，也没有收到草稿落地回执。
        val replacement = shadowOf(mount())
        val restoring = async { host.openAiGenerate(panel.request, null, null) }
        runCurrent()
        replacement.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertTrue(restoring.isCancelled)
        assertEquals("!!window.notefableEmbed", replacement.lastEvaluatedJavascript)
        assertNull(vm.state.value.aiGenerate)
    }

    @Test
    fun timeoutBeforeAndAfterDispatchNeverRepeatsGeneration() = runTest {
        val vm = NotesViewModel(NotesViewModelTest.FakeNotes(), NotesViewModelTest.MemoryPrefs())
        val target = AiGenerateTarget(kind = PageKind.Whiteboard, prompt = "Plan", autoStart = true)
        vm.openAiGenerate(target)
        val request = vm.state.value.aiGenerate!!.request
        val id = requireNotNull(vm.state.value.aiGenerate!!.target.openId)
        val host = host(vm::takeAiGenerateTarget)
        val view = host.attachWebView(context, base, 0)
        host.showAiGenerate(context, "light", "en", 0, null, "$base/note-embed?warm=1", base, jar)
        val browser = shadowOf(view)

        // 网页还没挂好，不消耗首次启动参数。
        assertFalse(host.openAiGenerate(request, null, null))
        assertEquals(target.copy(openId = id), vm.state.value.aiGenerate!!.target)
        val opening = async { host.openAiGenerate(request, null, null) }
        runCurrent()
        browser.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertEquals(
            Json.parseToJsonElement("""{"action":"open","openId":"$id","kind":"whiteboard","prompt":"Plan","autoStart":true}"""),
            aiGenerateCommand(browser.lastEvaluatedJavascript),
        )
        val lost = browser.lastEvaluatedJavascriptCallback
        assertFalse(opening.await())
        assertSame(lost, browser.lastEvaluatedJavascriptCallback)
        assertEquals(AiGenerateTarget(openId = id, fallback = AiGenerateFallback(PageKind.Whiteboard, "Plan")), vm.takeAiGenerateTarget(request))
    }

    @Test
    fun draftReadyBeforeOpenDoesNotAcknowledgeTheCommandOrChangeVisibility() = runTest {
        val vm = NotesViewModel(NotesViewModelTest.FakeNotes(), NotesViewModelTest.MemoryPrefs())
        vm.openAiGenerate(AiGenerateTarget(kind = PageKind.Note, prompt = "Plan", autoStart = true))
        val current = vm.state.value.aiGenerate!!
        val id = requireNotNull(current.target.openId)
        val host = host(vm::takeAiGenerateTarget)
        host.onAiGenerate = { editor, message ->
            if (message is EmbedMessage.AiGenerateReady) vm.onAiGenerateReady(editor, message.openId)
        }
        val view = host.attachWebView(context, base, 0)
        host.showAiGenerate(context, "light", "en", 0, null, "$base/note-embed?warm=1", base, jar)
        val opening = async { host.openAiGenerate(current.request, null, null) }
        runCurrent()
        shadowOf(view).lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        val callback = shadowOf(view).lastEvaluatedJavascriptCallback
        host.bridge.postMessage("""{"type":"aiGenerateReady","openId":"$id"}""")
        shadowOf(Looper.getMainLooper()).idle()
        runCurrent()
        assertFalse(opening.isCompleted)
        assertFalse(host.aiGenerateVisible)
        assertFalse(host.aiGenerateBusy)
        assertFalse(vm.state.value.aiGenerate!!.shown)
        assertEquals(AiGenerateTarget(), vm.state.value.aiGenerate!!.target)
        callback.onReceiveValue("\"open\"")
        assertTrue(opening.await())
        assertTrue(host.aiGenerateVisible)
    }

    @Test
    fun slowSlidesWizardCallbackStillAcknowledgesTheSingleOpenCommand() = runTest {
        val host = host()
        val browser = shadowOf(host.open())
        val command = requireNotNull(NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.Note("first")))
        val opening = async { host.openSlidesWizard(command) }
        runCurrent()
        browser.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        runCurrent()
        assertEquals(command, browser.lastEvaluatedJavascript)
        val slow = browser.lastEvaluatedJavascriptCallback
        advanceTimeBy(4_500)
        assertSame(slow, browser.lastEvaluatedJavascriptCallback)
        slow.onReceiveValue("\"open\"")
        assertTrue(opening.await())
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
