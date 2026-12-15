package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.data.MessageVersions
import org.junit.Assert.assertEquals
import org.robolectric.annotation.GraphicsMode
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.unit.dp
import com.kakumine.notefable.BuildConfig
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ActivityStep
import com.kakumine.notefable.data.GeneratedImageDto
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class GeneratedImageCardTest {
    @get:Rule val compose = createComposeRule()
    private val inlinePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    @Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
    fun `image only answer can switch versions and report`() {
        val app = RuntimeEnvironment.getApplication()
        var selected: String? = null
        val actions = TurnActions({}, { _, _ -> }, { selected = it }, {}, {}, busy = false)
        val message = UiMessage(
            "saved", MessageRole.Assistant, "", images = listOf(GeneratedImageDto("pic", inlinePng)),
            versions = MessageVersions(2, 2, prevId = "first"),
        )
        compose.setContent {
            NoteFableTheme {
                CompositionLocalProvider(LocalTurnActions provides actions) {
                    Box(Modifier.padding(16.dp)) { AssistantTurn(message, modelLabel = null) }
                }
            }
        }
        compose.onNodeWithText("2/2").assertIsDisplayed()
        compose.onNodeWithContentDescription(app.getString(R.string.report_answer)).assertIsDisplayed()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/auto-image-versions.png")
        compose.onNodeWithContentDescription(app.getString(R.string.previous_version)).performClick()
        assertEquals("first", selected)
    }

    @Test
    fun `attachment retries refresh the grant then switch to direct reads`() {
        val path = "/api/attachments/pic-1/image"
        for (url in listOf(path, BuildConfig.BASE_URL + path)) {
            assertEquals(url, effectiveUrl(url, 0))
            assertEquals("$url?retry=1", effectiveUrl(url, 1))
            assertEquals("$url?retry=2&direct=1", effectiveUrl(url, 2))
            assertEquals("$url?retry=3&direct=1", effectiveUrl(url, 3))
        }
        for (url in listOf(inlinePng, "/api/pages/files?key=x", "https://external.invalid$path")) {
            assertEquals(url, effectiveUrl(url, 2))
        }
    }

    @Test
    fun `an automatic image collapses its label once and leaves thought steps accessible`() {
        val app = RuntimeEnvironment.getApplication()
        var message by mutableStateOf(UiMessage("a", MessageRole.Assistant, "", streaming = true,
            activity = listOf(ActivityStep.Thought("t", "A thought"))))
        compose.mainClock.autoAdvance = false
        compose.setContent {
            NoteFableTheme {
                AssistantTurn(message, if (message.isImageAnswer) null else "Model",
                    com.kakumine.notefable.data.CharacterState.Responding)
            }
        }
        compose.onNodeWithText("Model", useUnmergedTree = true).assertExists()
        message = message.copy(generatingImage = true, imageTurn = true)
        compose.mainClock.advanceTimeBy(360)
        compose.onNodeWithText("Model", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithContentDescription(app.getString(R.string.ai_reply)).assertExists()
        compose.onNodeWithText(app.getString(R.string.activity_thought_process)).assertIsDisplayed().performClick()
        compose.mainClock.advanceTimeBy(300)
        compose.onNodeWithText("A thought", substring = true).assertExists()
        message = message.copy(generatingImage = false, streaming = false, errorDetail = "Failed")
        compose.mainClock.advanceTimeBy(320)
        compose.onNodeWithContentDescription(app.getString(R.string.ai_reply)).assertIsDisplayed()
    }

    @Test
    fun `mid-chat generation keeps the drawing during attachment loading`() {
        val status = RuntimeEnvironment.getApplication().getString(R.string.generating_image)
        var message by mutableStateOf(UiMessage("local-1", MessageRole.Assistant, "", streaming = true))
        compose.mainClock.autoAdvance = false
        compose.setContent { NoteFableTheme { AssistantTurn(message, modelLabel = null) } }
        compose.onAllNodesWithText(status).assertCountEquals(0)
        message = message.copy(generatingImage = true, imageTurn = true)
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(1)
        message = message.copy(
            id = "saved", generatingImage = false, streaming = false,
            images = listOf(GeneratedImageDto("pic", BuildConfig.BASE_URL + "/api/attachments/pic/image")),
        )
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(1)
    }

    @Test
    fun `a remounted completed turn does not replay the generation placeholder`() {
        val status = RuntimeEnvironment.getApplication().getString(R.string.generating_image)
        val pending = UiMessage("local-1", MessageRole.Assistant, "", generatingImage = true, streaming = true)
        val image = GeneratedImageDto("pic", inlinePng)
        val complete = pending.copy(id = "saved", images = listOf(image), generatingImage = false, streaming = false)
        var message by mutableStateOf<UiMessage?>(pending)
        compose.mainClock.autoAdvance = false
        compose.setContent {
            NoteFableTheme {
                message?.let { AssistantTurn(it, modelLabel = null) }
            }
        }
        compose.onAllNodesWithText(status).assertCountEquals(1)
        message = complete
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(1)
        message = null
        compose.mainClock.advanceTimeByFrame()
        message = complete
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(0)
    }

    @Test
    fun `history replacing a temporary image uses the framed loading card without a second reveal`() {
        val app = RuntimeEnvironment.getApplication()
        val status = app.getString(R.string.generating_image)
        val pending = UiMessage("local-1", MessageRole.Assistant, "", generatingImage = true, streaming = true)
        var message by mutableStateOf(pending)
        compose.mainClock.autoAdvance = false
        compose.setContent { NoteFableTheme { AssistantTurn(message, modelLabel = null) } }
        compose.onAllNodesWithText(status).assertCountEquals(1)
        message = pending.copy(
            generatingImage = false, streaming = false,
            images = listOf(GeneratedImageDto("local-2", inlinePng)),
        )
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(1)
        message = message.copy(id = "saved", images = listOf(GeneratedImageDto("pic", "/api/attachments/pic/image")))
        compose.mainClock.advanceTimeByFrame()
        compose.onAllNodesWithText(status).assertCountEquals(0)
        compose.onNodeWithContentDescription(app.getString(R.string.image_open)).assertHeightIsAtLeast(144.dp)
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    @Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
    fun `mid-chat image generation renders drawing card above caption with collapsed thinking`() {
        val app = RuntimeEnvironment.getApplication()
        val message = UiMessage(
            id = "local-1",
            role = MessageRole.Assistant,
            content = "NoteFable の構成を1枚にまとめた図を作ったよ。\n\n- 中央のチャットからノート・ホワイトボード・スライドが生まれる流れ",
            activity = listOf(ActivityStep.Thought("t1", "Plan architecture diagram.")),
            thinkingMs = 4_000,
            generatingImage = true,
            imageTurn = true,
            streaming = true,
        )
        compose.mainClock.autoAdvance = false
        compose.setContent {
            NoteFableTheme {
                Box(Modifier.padding(16.dp)) { AssistantTurn(message, modelLabel = null) }
            }
        }
        compose.mainClock.advanceTimeBy(420)
        compose.onNodeWithText(app.getString(R.string.generating_image)).assertIsDisplayed()
        compose.onNodeWithText("NoteFable の構成を1枚にまとめた図を作ったよ。", substring = true).assertIsDisplayed()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/auto-image-generating-caption.png")
    }
}
