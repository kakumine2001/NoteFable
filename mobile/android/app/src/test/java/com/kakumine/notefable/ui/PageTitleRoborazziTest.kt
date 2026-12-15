package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.editablePageTitle
import com.kakumine.notefable.data.untitledPageTitleRes
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PageTitleRoborazziTest {
    @get:Rule val compose = createComposeRule()

    private fun samplePages(): List<NotePageSummary> = listOf(
        NotePageSummary(id = "n1", title = "Untitled", kind = PageKind.Note, updatedAt = "2026-12-15T01:00:00.000Z"),
        NotePageSummary(id = "n2", title = "notefable のバグ", icon = "🌋", kind = PageKind.Note, favoritedAt = "2026-12-15T01:00:00.000Z", updatedAt = "2026-12-15T01:00:00.000Z"),
        NotePageSummary(id = "w1", title = "Untitled", kind = PageKind.Whiteboard, updatedAt = "2026-12-15T01:00:00.000Z"),
        NotePageSummary(id = "s1", title = "Untitled", kind = PageKind.Slides, updatedAt = "2026-12-15T01:00:00.000Z"),
    )

    @Test
    @Config(sdk = [35], qualifiers = "ja-w393dp-h852dp-xxhdpi")
    fun japaneseLightDrawerShowsLocalizedMutedUntitledTitles() {
        val ctx = RuntimeEnvironment.getApplication()
        val state = NotesUiState(
            pages = samplePages(),
            loaded = true,
        )
        compose.setContent {
            NoteFableTheme(darkTheme = false) {
                Box(Modifier.fillMaxSize().background(Sm.Sidebar)) {
                    NotesDrawerBody(
                        state = state,
                        projects = emptyList(),
                        onCreate = { _, _ -> },
                        onOpen = {},
                        onToggleGroup = {},
                        onMove = {},
                        onTrash = {},
                        onOpenProject = {},
                        onNewProject = {},
                        onEditProject = {},
                        onTogglePinProject = { null },
                        onDeleteProject = {},
                        onOpenTrash = {},
                        onChangeIcon = { _, _ -> },
                    )
                }
            }
        }
        compose.onAllNodesWithText("Untitled").assertCountEquals(0)
        compose.onNodeWithText(ctx.getString(R.string.sb_untitled)).assertIsDisplayed()
        compose.onNodeWithText(ctx.getString(R.string.ws_new_whiteboard)).assertIsDisplayed()
        compose.onNodeWithText(ctx.getString(R.string.ws_new_slides)).assertIsDisplayed()
        compose.onAllNodesWithText("notefable のバグ")[0].assertIsDisplayed()
        compose.onRoot().captureRoboImage("build/outputs/roborazzi/page-title-drawer-ja-light.png")
    }

    @Test
    @Config(sdk = [35], qualifiers = "zh-rCN-w393dp-h852dp-xxhdpi")
    fun chineseDarkRenameUntitledStartsEmptyWithPlaceholder() {
        val ctx = RuntimeEnvironment.getApplication()
        compose.setContent {
            NoteFableTheme(darkTheme = true) {
                GroupNameDialog(
                    title = ctx.getString(R.string.pg_rename_page),
                    initial = editablePageTitle("Untitled"),
                    submitLabel = ctx.getString(R.string.save),
                    error = null,
                    placeholder = ctx.getString(untitledPageTitleRes(PageKind.Note)),
                    maxLength = 200,
                    onSubmit = { true },
                    onClose = {},
                )
            }
        }
        compose.onAllNodesWithText("Untitled").assertCountEquals(0)
        compose.onNodeWithText(ctx.getString(R.string.sb_untitled)).assertIsDisplayed()
        compose.onNode(isDialog()).captureRoboImage("build/outputs/roborazzi/page-title-rename-zh-dark.png")
    }
}
