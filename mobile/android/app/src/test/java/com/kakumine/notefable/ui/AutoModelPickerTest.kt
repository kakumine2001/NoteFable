package com.kakumine.notefable.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ModelInfo
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w393dp-h852dp-xhdpi")
class AutoModelPickerTest {
    @get:Rule val compose = createComposeRule()

    private fun showChat(dark: Boolean) {
        val models = listOf(
            ModelInfo("auto", "Server label", provider = "auto", reasoningEfforts = listOf("medium")),
            ModelInfo("a", "Model A", reasoningEfforts = listOf("none", "high"), defaultReasoning = "none"),
            ModelInfo("b", "Model B"),
        )
        val reply = UiMessage("r", MessageRole.Assistant, "Answer", modelId = "a", reasoningEffort = "HIGH")
        compose.setContent {
            val scope = rememberCoroutineScope()
            var state by remember { mutableStateOf(ChatUiState(models = models, messages = listOf(reply))) }
            NoteFableTheme(darkTheme = dark) {
                ChatScreen(
                    state = state,
                    voice = remember { VoiceInput(scope, ChatViewModelTest.FakeBackend()) },
                    input = "", onInputChange = {}, onMenu = {}, onNewChat = {}, onSend = {}, onStop = {},
                    onSelectModel = { state = state.copy(chosenModelId = it) },
                    onSelectReasoning = { state = state.copy(chosenReasoning = it) },
                    onRetryMessages = {}, onImportFiles = {}, onRemoveFile = {}, onImageMode = {},
                    onSwitchWorkspace = {}, onChangeIcon = {},
                )
            }
        }
    }

    @Test
    fun `auto shows only its localized name in the composer and hides reasoning controls in the sheet`() {
        val app = RuntimeEnvironment.getApplication()
        showChat(dark = false)
        compose.onNodeWithText("Model A · ${app.getString(R.string.reasoning_high)}").assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.reasoning_medium)).assertDoesNotExist()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/auto-chat.png")
        compose.onNodeWithText(app.getString(R.string.model_auto)).assertIsDisplayed().performClick()
        val auto = compose.onNode(hasText(app.getString(R.string.model_auto)) and hasAnyAncestor(isDialog()))
        val slider = compose.onNodeWithContentDescription(app.getString(R.string.reasoning_effort))
        auto.assertIsDisplayed().assertIsSelected()
        slider.assertDoesNotExist()
        compose.onNodeWithText(app.getString(R.string.reasoning)).assertDoesNotExist()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/auto-picker.png")

        compose.onNodeWithText("Model A").performClick()
        slider.assertIsDisplayed()
        auto.performClick()
        auto.assertIsSelected()
        slider.assertDoesNotExist()
    }

    @Test
    @Config(qualifiers = "ar-ldrtl-w320dp-h640dp-xhdpi", fontScale = 2f)
    fun `the auto row stays selectable with large RTL text`() {
        val app = RuntimeEnvironment.getApplication()
        showChat(dark = true)
        compose.onNodeWithText(app.getString(R.string.model_auto)).performClick()
        compose.onNode(hasText(app.getString(R.string.model_auto)) and hasAnyAncestor(isDialog())).assertIsDisplayed().assertIsSelected()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/auto-picker-rtl-large.png")
        compose.onNodeWithText(app.getString(R.string.done)).performScrollTo().assertIsDisplayed().performClick()
        compose.onNode(hasText(app.getString(R.string.model_auto)) and hasAnyAncestor(isDialog())).assertDoesNotExist()
    }
}
