package com.kakumine.notefable.ui

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
class OnboardingDialogRoborazziTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun lightModeStepsAndDismissal() {
        val ctx = RuntimeEnvironment.getApplication()
        var dismissed = 0
        compose.setContent {
            NoteFableTheme(darkTheme = false) {
                OnboardingDialog(onDismiss = { dismissed++ })
            }
        }
        compose.onNodeWithText(ctx.getString(R.string.onboarding_step1_title)).assertIsDisplayed()
        compose.onNodeWithText(ctx.getString(R.string.onboarding_skip)).assertIsDisplayed()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/onboarding-light-step1.png")

        compose.onNodeWithText(ctx.getString(R.string.onboarding_continue)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.onboarding_step2_title)).assertIsDisplayed()
        compose.onNodeWithText(ctx.getString(R.string.back)).assertIsDisplayed()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/onboarding-light-step2.png")

        compose.onNodeWithText(ctx.getString(R.string.onboarding_continue)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.onboarding_step3_title)).assertIsDisplayed()
        compose.onAllNodesWithText(ctx.getString(R.string.onboarding_skip)).assertCountEquals(0)
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/onboarding-light-step3.png")

        compose.onNodeWithText(ctx.getString(R.string.onboarding_done)).performClick()
        compose.waitForIdle()
        assertEquals(1, dismissed)
    }

    @Test
    @Config(sdk = [35], qualifiers = "ar-ldrtl-w393dp-h852dp-xxhdpi")
    fun darkModeArabicRtl() {
        val ctx = RuntimeEnvironment.getApplication()
        compose.setContent {
            NoteFableTheme(darkTheme = true) {
                OnboardingDialog(onDismiss = {})
            }
        }
        compose.onNodeWithText(ctx.getString(R.string.onboarding_continue)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.onboarding_step2_title)).assertIsDisplayed()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/onboarding-dark-ar-step2.png")
    }

    @Test
    @Config(sdk = [35], qualifiers = "de-w320dp-h640dp-xxhdpi", fontScale = 2.0f)
    fun largeFontGermanRemainsUsable() {
        val ctx = RuntimeEnvironment.getApplication()
        var dismissed = 0
        compose.setContent {
            NoteFableTheme(darkTheme = false) {
                OnboardingDialog(onDismiss = { dismissed++ })
            }
        }
        compose.onNodeWithText(ctx.getString(R.string.onboarding_continue)).assertIsDisplayed().performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.back)).assertIsDisplayed()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/onboarding-de-large-step2.png")
        compose.onNodeWithText(ctx.getString(R.string.onboarding_skip)).assertIsDisplayed().performClick()
        compose.waitForIdle()
        assertEquals(1, dismissed)
    }
}
