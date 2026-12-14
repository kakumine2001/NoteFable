package com.kakumine.notefable.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import com.kakumine.notefable.R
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

    @Test
    fun `a remounted completed turn does not replay the generation placeholder`() {
        val status = RuntimeEnvironment.getApplication().getString(R.string.generating_image)
        val pending = UiMessage("local-1", MessageRole.Assistant, "", generatingImage = true, streaming = true)
        val image = GeneratedImageDto("pic", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC")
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
}
