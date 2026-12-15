package com.kakumine.notefable.ui

import androidx.compose.foundation.clickable
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isPopup
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.PageKind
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
class PptxImportEntriesRoborazziTest {
    @get:Rule val compose = createComposeRule()

    private val samplePages = listOf(
        NotePageSummary(id = "n1", kind = PageKind.Note, title = "Weekly Plan", updatedAt = "2026-12-15T00:00:00Z"),
        NotePageSummary(id = "s1", kind = PageKind.Slides, title = "Q4 Deck", updatedAt = "2026-12-15T00:00:00Z"),
    )

    @Test
    fun `home more menu shows Import PowerPoint only under Slides filter`() {
        val ctx = RuntimeEnvironment.getApplication()
        val state = NotesUiState(pages = samplePages, loaded = true)
        compose.setContent {
            NoteFableTheme {
                NotesHome(
                    state = state,
                    projects = emptyList(),
                    onSwitch = {},
                    onOpen = {},
                    onCreate = {},
                    onMove = {},
                    onOpenProject = {},
                    onNewProject = {},
                    onRetry = {},
                    onImport = {},
                    onGenerate = {},
                    onImportPptx = {},
                )
            }
        }
        compose.waitForIdle()

        // Under All: More menu has Import Markdown, NOT Import PowerPoint
        compose.onNodeWithContentDescription(ctx.getString(R.string.more_options)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.import_markdown)).assertIsDisplayed()
        compose.onAllNodesWithText(ctx.getString(R.string.slides_import_pptx)).assertCountEquals(0)
        compose.onNode(isPopup()).captureRoboImage("build/outputs/roborazzi/pptx-home-all-more.png")

        // Close menu, switch to Slides filter, open More menu: Import PowerPoint IS shown, NOT Import Markdown
        compose.onNodeWithText(ctx.getString(R.string.new_project)).performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText(ctx.getString(R.string.page_kind_slides))[0].performClick()
        compose.waitForIdle()
        compose.onNodeWithContentDescription(ctx.getString(R.string.more_options)).performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.slides_import_pptx)).assertIsDisplayed()
        compose.onAllNodesWithText(ctx.getString(R.string.import_markdown)).assertCountEquals(0)
        compose.onNode(isPopup()).captureRoboImage("build/outputs/roborazzi/pptx-home-slides-more.png")
    }

    @Test
    fun `empty workspace hides Import PowerPoint and keeps Import Markdown`() {
        val ctx = RuntimeEnvironment.getApplication()
        val state = NotesUiState(pages = emptyList(), loaded = true)
        compose.setContent {
            NoteFableTheme {
                NotesHome(
                    state = state,
                    projects = emptyList(),
                    onSwitch = {},
                    onOpen = {},
                    onCreate = {},
                    onMove = {},
                    onOpenProject = {},
                    onNewProject = {},
                    onRetry = {},
                    onImport = {},
                    onGenerate = {},
                    onImportPptx = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.import_markdown)).assertIsDisplayed()
        compose.onAllNodesWithText(ctx.getString(R.string.slides_import_pptx)).assertCountEquals(0)
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/pptx-empty-workspace.png")
    }

    @Test
    fun `NewPageMenuAnchor hides Import PowerPoint for multi-kind menu and shows it for Slides-only`() {
        val ctx = RuntimeEnvironment.getApplication()
        compose.setContent {
            NoteFableTheme {
                NewPageMenuAnchor(
                    kinds = listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides),
                    label = "New page",
                    onCreate = {},
                    onGenerate = {},
                    onImportPptx = {},
                ) { open ->
                    Text("GenericNew", Modifier.clickable { open() })
                }
            }
        }
        compose.onNodeWithText("GenericNew").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.slides_generate_with_ai)).assertIsDisplayed()
        compose.onAllNodesWithText(ctx.getString(R.string.slides_import_pptx)).assertCountEquals(0)
        compose.onNode(isPopup()).captureRoboImage("build/outputs/roborazzi/pptx-generic-newpage-menu.png")
    }

    @Test
    fun `NewPageMenuAnchor shows Import PowerPoint for Slides section only`() {
        val ctx = RuntimeEnvironment.getApplication()
        compose.setContent {
            NoteFableTheme {
                NewPageMenuAnchor(
                    kinds = listOf(PageKind.Slides),
                    label = "New slide deck",
                    onCreate = {},
                    onGenerate = {},
                    onImportPptx = {},
                ) { open ->
                    Text("SlidesSectionNew", Modifier.clickable { open() })
                }
            }
        }
        compose.onNodeWithText("SlidesSectionNew").performClick()
        compose.waitForIdle()
        compose.onNodeWithText(ctx.getString(R.string.slides_import_pptx)).assertIsDisplayed()
        compose.onNode(isPopup()).captureRoboImage("build/outputs/roborazzi/pptx-slides-section-menu.png")
    }
}
