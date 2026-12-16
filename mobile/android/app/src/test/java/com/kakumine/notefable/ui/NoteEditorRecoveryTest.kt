package com.kakumine.notefable.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.EmbedMessage
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.WebIdentity
import kotlinx.serialization.json.Json
import okhttp3.CookieJar
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class, qualifiers = "zh-rCN-w393dp-h852dp-xxhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NoteEditorRecoveryTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private val base = "https://notes.example"
    private val vm = NotesViewModel(NotesViewModelTest.FakeNotes(), NotesViewModelTest.MemoryPrefs())
    private lateinit var host: NoteEmbedHost
    private var back = 0

    @Composable
    private fun rememberHost(): NoteEmbedHost {
        val activity = compose.activity
        val scope = rememberCoroutineScope()
        return remember {
            NoteEmbedHost(activity.cacheDir, scope, { null }, takeAiGenerateTarget = vm::takeAiGenerateTarget) {
                WebIdentity(true, null)
            }.apply {
                onAiGenerate = { editor, message ->
                    if (message is EmbedMessage.AiGenerateReady) vm.onAiGenerateReady(editor, message.openId)
                }
            }
        }
    }

    private fun openEditor() {
        compose.setContent {
            host = rememberHost()
            NoteFableTheme(darkTheme = false) {
                NoteEditorScreen(
                    host = host, open = OpenNote("first", "旅行计划", null), saveState = null, notice = null,
                    embedUrl = { _, _, _ -> "$base/note-embed?page=first" },
                    model = null, reasoning = null, baseUrl = base, cookieJar = CookieJar.NO_COOKIES,
                    drawerOpen = false, onMenu = {}, onBack = {
                        // 这些用例中网页从未 ready，离开不能依赖它回应保存请求。
                        assertNull(host.bridge.webView)
                        back++
                    }, onDismissNotice = {},
                    onDownload = {}, onMessage = { _, _ -> }, registerFlush = {}, onExportFile = {},
                    aiGenerate = vm.state.collectAsState().value.aiGenerate,
                    onAiGenerateShown = vm::onAiGenerateShown, onAiGenerateDismiss = vm::dismissAiGenerate,
                )
            }
        }
    }

    private fun answerMountProbe(expected: String) {
        val browser = compose.runOnIdle { shadowOf(requireNotNull(host.webView)) }
        compose.runOnIdle {
            assertEquals("!!window.notefableEmbed", browser.lastEvaluatedJavascript)
            browser.lastEvaluatedJavascriptCallback.onReceiveValue("true")
        }
        compose.runOnIdle {
            assertEquals(Json.parseToJsonElement(expected), aiGenerateCommand(browser.lastEvaluatedJavascript))
        }
    }

    @Test
    fun fullScreenGenerationSurvivesRendererAndHostReplacementWithoutReplayingTheIntent() {
        val target = AiGenerateTarget(kind = PageKind.Slides, groupId = "g1", prompt = "Plan", autoStart = true)
        vm.openAiGenerate(target)
        val id = requireNotNull(vm.state.value.aiGenerate?.target?.openId)
        fun initial(openId: String) = """{"action":"open","openId":"$openId","groupId":"g1","kind":"slides","prompt":"Plan","autoStart":true}"""
        val recovery = """{"action":"open","openId":"$id","groupId":"g1","fallback":{"kind":"slides","prompt":"Plan"}}"""
        val instance = mutableIntStateOf(0)
        compose.setContent {
            key(instance.intValue) {
                host = rememberHost()
                NoteFableTheme(darkTheme = false) {
                    AiGenerateScreen(
                        host, requireNotNull(vm.state.collectAsState().value.aiGenerate),
                        embedUrl = { _, _ -> "$base/note-embed?warm=1" },
                        model = null, reasoning = null, baseUrl = base, cookieJar = CookieJar.NO_COOKIES,
                        onShown = vm::onAiGenerateShown, onDismiss = vm::dismissAiGenerate,
                    )
                }
            }
        }
        answerMountProbe(initial(id))
        // 脚本已发出，旧进程排队中的消息和回调都不能清除新视图要恢复的输入。
        val late = compose.runOnIdle {
            val first = requireNotNull(host.webView)
            host.bridge.postMessage("""{"type":"aiGenerateReady","openId":"$id"}""")
            shadowOf(first).lastEvaluatedJavascriptCallback.also { first.rendererGone(crashed = false) }
        }
        compose.runOnIdle { late.onReceiveValue("\"open\"") }
        answerMountProbe(recovery)
        compose.runOnIdle { shadowOf(requireNotNull(host.webView)).lastEvaluatedJavascriptCallback.onReceiveValue("\"open\"") }
        compose.runOnIdle {
            assertEquals(true, vm.state.value.aiGenerate?.shown)
            host.destroy()
            instance.intValue++
        }
        answerMountProbe(recovery)
        compose.runOnIdle { host.bridge.postMessage("""{"type":"aiGenerateReady","openId":"$id"}""") }
        compose.runOnIdle { requireNotNull(host.webView).rendererGone(crashed = false) }
        answerMountProbe("""{"action":"open","groupId":"g1"}""")
        compose.runOnIdle { vm.openAiGenerate(target) }
        val nextId = requireNotNull(vm.state.value.aiGenerate?.target?.openId)
        assertNotEquals(id, nextId)
        answerMountProbe(initial(nextId))
    }

    @Test
    fun editorCrashAndManualRetryRestoreThePanelWithoutOverwritingTheDraft() {
        openEditor()
        val options = AiGenerateTarget(kind = PageKind.Whiteboard, parentId = "first", prompt = "Plan")
        compose.runOnIdle { vm.openNote("first", "旅行计划") }
        compose.runOnIdle { vm.openAiGenerate(options) }
        val id = requireNotNull(vm.state.value.aiGenerate?.target?.openId)
        answerMountProbe("""{"action":"open","openId":"$id","parentId":"first","kind":"whiteboard","prompt":"Plan"}""")
        compose.runOnIdle { shadowOf(requireNotNull(host.webView)).lastEvaluatedJavascriptCallback.onReceiveValue("\"open\"") }
        compose.runOnIdle { requireNotNull(host.webView).rendererGone() }
        answerMountProbe("""{"action":"open","openId":"$id","parentId":"first","fallback":{"kind":"whiteboard","prompt":"Plan"}}""")
        compose.runOnIdle { host.bridge.postMessage("""{"type":"aiGenerateReady","openId":"$id"}""") }
        compose.runOnIdle { requireNotNull(host.webView).rendererGone() }
        compose.onNodeWithText(compose.activity.getString(R.string.retry)).performClick()
        answerMountProbe("""{"action":"open","parentId":"first"}""")
    }

    @Test
    fun backWhileTheReplacementIsStillBlankDoesNotRequireJavascript() {
        openEditor()
        compose.runOnIdle { requireNotNull(host.webView).rendererGone() }
        compose.runOnIdle {
            assertEquals("$base/note-embed?page=first", host.webView?.url)
            compose.activity.onBackPressedDispatcher.onBackPressed()
            assertEquals(1, back)
        }
    }

    @Test
    fun repeatedCrashesStopReloadingAndLeaveRetryAndBackAvailable() {
        openEditor()
        val activity = compose.activity
        val original = compose.runOnIdle { requireNotNull(host.webView) }
        val lateBack = compose.runOnIdle {
            val browser = shadowOf(original)
            if (original.copyBackForwardList().size == 0) browser.pushEntryToHistory(original.url)
            browser.pushEntryToHistory("${original.url}#history")
            activity.onBackPressedDispatcher.onBackPressed()
            assertEquals(1, browser.goBackInvocations)
            assertEquals(0, back)
            activity.onBackPressedDispatcher.onBackPressed()
            browser.lastEvaluatedJavascriptCallback.also { original.rendererGone() }
        }
        val recovered = compose.runOnIdle { requireNotNull(host.webView) }
        assertNotSame(original, recovered)
        compose.runOnIdle {
            lateBack.onReceiveValue("false")
            assertEquals(0, back)
            assertEquals("$base/note-embed?page=first", recovered.url)
            recovered.rendererGone()
        }
        val retry = activity.getString(R.string.retry)
        compose.onNodeWithText(activity.getString(R.string.err_load_notes)).assertIsDisplayed()
        compose.runOnIdle { assertNull(host.webView) }
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/note-editor-recovery.png")
        compose.onNodeWithText(retry).performClick()
        compose.onNodeWithText(retry).assertDoesNotExist()
        compose.runOnIdle {
            val retried = requireNotNull(host.webView)
            assertNotSame(recovered, retried)
            assertEquals("$base/note-embed?page=first", retried.url)
            retried.rendererGone()
        }
        compose.onNodeWithContentDescription(activity.getString(R.string.all_notes)).performClick()
        compose.runOnIdle {
            assertNull(host.webView)
            assertEquals(1, back)
            activity.onBackPressedDispatcher.onBackPressed()
            assertEquals(2, back)
        }
    }
}
