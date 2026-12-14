package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.SessionSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** 项目总览：空的时候只留标题旁一个“新建项目”，不再在下面重复放一个；有项目时才出搜索框；没读到 / 读失败和空列表分得开。截图在 recordRoborazziDebug 时写出。 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w393dp-h852dp-xxhdpi")
class ProjectsOverviewBodyTest {
    @get:Rule val compose = createComposeRule()

    private val research = ChatProjectSummary("p1", "Research Hub", description = "Papers and notes", pageCount = 2)
    private var created = mutableListOf<String>()
    private var opened = mutableListOf<String>()

    private var retries = 0

    private fun show(
        projects: List<ChatProjectSummary>,
        sessions: List<SessionSummary> = emptyList(),
        loaded: Boolean = true,
        failed: Boolean = false,
    ) {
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
                    loaded = loaded,
                    failed = failed,
                    onRetry = { retries++ },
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
    fun `list rows label chat and knowledge counts without broken plurals`() {
        show(listOf(research), listOf(SessionSummary("s1", "First chat", projectId = "p1")))
        compose.onAllNodesWithText("Chats 1 · Knowledge 2").assertCountEquals(1)
        compose.onAllNodesWithText("1 chats", substring = true).assertCountEquals(0)
    }

    @Test
    fun `a list that has not loaded yet shows loading, not an empty overview`() {
        show(emptyList(), loaded = false)
        compose.onAllNodesWithText("Loading…").assertCountEquals(1)
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onAllNodesWithText("No matching projects.").assertCountEquals(0)
        compose.onAllNodesWithText("Retry").assertCountEquals(0)
        shot("loading")
    }

    @Test
    fun `a failed first load shows the error with one Retry and no search`() {
        show(emptyList(), loaded = false, failed = true)
        compose.onAllNodesWithText("Could not load projects. Refresh to retry.").assertCountEquals(1)
        compose.onAllNodesWithText("Loading…").assertCountEquals(0)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        shot("failed")
        compose.onNodeWithText("Retry").performClick()
        compose.waitForIdle()
        assertEquals(1, retries)
    }

    @Test
    fun `a failed refresh keeps the cached list and its search`() {
        show(listOf(research), loaded = true, failed = true)
        compose.onAllNodesWithText("Could not load projects. Refresh to retry.").assertCountEquals(1)
        compose.onAllNodesWithText("Research Hub").assertCountEquals(1)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
        compose.onAllNodesWithText("Retry").assertCountEquals(1)
        shot("cached-failed")
    }

    @Test
    fun `retrying hides the error and shows loading until the list arrives`() {
        var loaded by mutableStateOf(false)
        var failed by mutableStateOf(true)
        var projects by mutableStateOf(emptyList<ChatProjectSummary>())
        compose.setContent {
            NoteFableTheme {
                ProjectsOverviewBody(
                    projects = projects,
                    sessions = emptyList(),
                    createProject = { _, _, _, _ -> null to null },
                    onOpenProject = {},
                    onQuickChatInProject = {},
                    loaded = loaded,
                    failed = failed,
                    onRetry = { retries++; failed = false },
                )
            }
        }
        compose.onNodeWithText("Retry").performClick()
        compose.waitForIdle()
        assertEquals(1, retries)
        compose.onAllNodesWithText("Retry").assertCountEquals(0)
        compose.onAllNodesWithText("Loading…").assertCountEquals(1)
        loaded = true
        compose.waitForIdle()
        // 读到的是空列表：只剩标题旁一个新建，不出搜索框、不出"无匹配"。
        compose.onAllNodesWithText("Loading…").assertCountEquals(0)
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onAllNodesWithText("No matching projects.").assertCountEquals(0)
        compose.onAllNodesWithText("New project").assertCountEquals(1)
        projects = listOf(research)
        compose.waitForIdle()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
    }

    @Test
    @Config(qualifiers = "+ar-ldrtl")
    fun `rtl failed load shows the localized error and Retry`() {
        val app = RuntimeEnvironment.getApplication()
        show(emptyList(), loaded = false, failed = true)
        compose.onAllNodesWithText(app.getString(R.string.sb_err_load_projects)).assertCountEquals(1)
        compose.onAllNodesWithText(app.getString(R.string.retry)).assertCountEquals(1)
        shot("failed-rtl")
    }

    @Test
    @Config(qualifiers = "+ar-ldrtl")
    fun `rtl list rows use the localized count label`() {
        val app = RuntimeEnvironment.getApplication()
        show(listOf(research), listOf(SessionSummary("s1", "First chat", projectId = "p1")))
        compose.onAllNodesWithText(app.getString(R.string.sb_chats_and_knowledge, 1, 2)).assertCountEquals(1)
        shot("list-rtl")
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

    @Test
    @Config(qualifiers = "de-w320dp-h568dp-xhdpi")
    fun `large text keeps the heading intact and a cached project reachable after retry`() {
        val app = RuntimeEnvironment.getApplication()
        compose.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                NoteFableTheme {
                    ProjectsOverviewBody(
                        projects = listOf(research),
                        sessions = emptyList(),
                        createProject = { _, _, _, _ -> null to null },
                        onOpenProject = { opened += it },
                        onQuickChatInProject = {},
                        failed = true,
                        onRetry = { retries++ },
                    )
                }
            }
        }
        val heading = compose.onNodeWithText(app.getString(R.string.projects)).fetchSemanticsNode()
        val create = compose.onNodeWithText(app.getString(R.string.new_project)).fetchSemanticsNode()
        assertTrue(heading.boundsInRoot.bottom <= create.boundsInRoot.top)
        val width = compose.onRoot().fetchSemanticsNode().size.width
        for (id in listOf(R.string.sb_projects_subtitle, R.string.sb_err_load_projects)) {
            assertTrue(compose.onNodeWithText(app.getString(id)).fetchSemanticsNode().size.width >= width * 0.75f)
        }
        shot("large-de")
        compose.onNodeWithText(app.getString(R.string.retry)).performScrollTo().assertIsDisplayed().performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(1, retries)
        compose.onNodeWithText("Research Hub").performScrollTo().assertIsDisplayed().performTouchInput { click() }
        compose.waitForIdle()
        assertEquals(listOf("p1"), opened)
        shot("large-de-list")
    }
}
