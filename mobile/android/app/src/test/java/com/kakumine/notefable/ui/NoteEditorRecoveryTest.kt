package com.kakumine.notefable.ui

import android.app.Application
import androidx.activity.ComponentActivity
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
import com.kakumine.notefable.data.WebIdentity
import okhttp3.CookieJar
import org.junit.Assert.assertEquals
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
    private lateinit var host: NoteEmbedHost
    private var back = 0

    private fun openEditor() {
        val activity = compose.activity
        compose.setContent {
            val scope = rememberCoroutineScope()
            host = remember { NoteEmbedHost(activity.cacheDir, scope, { null }) { WebIdentity(true, null) } }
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
                )
            }
        }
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
