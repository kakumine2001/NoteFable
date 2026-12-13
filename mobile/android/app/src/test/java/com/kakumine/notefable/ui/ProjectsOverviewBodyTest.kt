package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** 项目总览：空的时候只留标题旁一个“新建项目”，不再在下面重复放一个；有项目时才出搜索框。截图在 recordRoborazziDebug 时写出。 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
class ProjectsOverviewBodyTest {
    @get:Rule val compose = createComposeRule()

    private val research = ChatProjectSummary("p1", "Research Hub", description = "Papers and notes", pageCount = 2)
    private var created = mutableListOf<String>()
    private var opened = mutableListOf<String>()

    private fun show(projects: List<ChatProjectSummary>, sessions: List<SessionSummary> = emptyList()) {
        compose.setContent {
            NoteFableTheme {
                ProjectsOverviewBody(
                    projects = projects,
                    sessions = sessions,
                    createProject = { name, _, _, _ ->
                        created += name
                        ChatProjectSummary("new", name) to null
                    },
                    onOpenProject = { opened += it },
                    onQuickChatInProject = {},
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        compose.waitForIdle()
    }

    private fun shot(name: String) = compose.onRoot().captureRoboImage("build/outputs/roborazzi/projects-overview-$name.png")

    @Test
    fun `empty overview has one New project entry and no search or second prompt`() {
        show(emptyList())
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onAllNodesWithText("Create a project", substring = true).assertCountEquals(0)
        shot("empty")
    }

    @Test
    fun `New project opens the editor, cancel closes it, create opens the new project`() {
        show(emptyList())
        compose.onNodeWithText("New project").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Cancel").assertCountEquals(1)
        compose.onNodeWithText("Cancel").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Cancel").assertCountEquals(0)
        assertEquals(emptyList<String>(), created)

        compose.onNodeWithText("New project").performClick()
        compose.waitForIdle()
        compose.onAllNodes(hasSetTextAction())[0].performTextInput("Alpha")
        compose.onNodeWithText("Create").performClick()
        compose.waitForIdle()
        assertEquals(listOf("Alpha"), created)
        assertEquals(listOf("new"), opened)
    }

    @Test
    fun `with projects shows search, and a search with no match shows only the message`() {
        show(listOf(research), listOf(SessionSummary("s1", "First chat", projectId = "p1")))
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        compose.onAllNodesWithText("Research Hub").assertCountEquals(1)
        shot("list")
        compose.onAllNodes(hasSetTextAction())[0].performTextInput("zzz")
        compose.waitForIdle()
        compose.onAllNodesWithText("No matching projects.").assertCountEquals(1)
        compose.onAllNodesWithText("Research Hub").assertCountEquals(0)
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        shot("no-match")
    }

    @Test
    fun `a typed search stays visible when the last project disappears`() {
        var projects by mutableStateOf(listOf(research))
        compose.setContent {
            NoteFableTheme {
                ProjectsOverviewBody(
                    projects = projects,
                    sessions = emptyList(),
                    createProject = { _, _, _, _ -> null to null },
                    onOpenProject = {},
                    onQuickChatInProject = {},
                )
            }
        }
        compose.onAllNodes(hasSetTextAction())[0].performTextInput("zzz")
        projects = emptyList()
        compose.waitForIdle()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
        compose.onAllNodesWithText("No matching projects.").assertCountEquals(1)
        compose.onAllNodesWithText("New project").assertCountEquals(1)
    }

    @Test
    @Config(qualifiers = "+ar-ldrtl")
    fun `rtl empty overview keeps the single entry`() {
        show(emptyList())
        val newProject = RuntimeEnvironment.getApplication().getString(R.string.new_project)
        compose.onAllNodesWithText(newProject).assertCountEquals(1)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        shot("empty-rtl")
    }
}
