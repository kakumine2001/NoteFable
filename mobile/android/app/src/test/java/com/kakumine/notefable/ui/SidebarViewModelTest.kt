package com.kakumine.notefable.ui

import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectFileSummary
import com.kakumine.notefable.data.ChatProjectFileUploadResponse
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.ProjectChange
import com.kakumine.notefable.data.ProjectOrderUpdate
import com.kakumine.notefable.data.ProjectsBackend
import com.kakumine.notefable.data.SessionOrderUpdate
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.SessionsBackend
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class SidebarViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private class Chat(var list: List<SessionSummary>) : ChatBackend {
        override suspend fun sessions() = list
        override suspend fun messages(sessionId: String) = emptyList<MessageDto>()
        override suspend fun models(): ModelsResponse = throw IOException("404")
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> = emptyFlow()
        override suspend fun generateImage(request: ChatRequest): ImageResult = throw IOException()
        override suspend fun prepareUploads(files: List<LocalFile>): UploadPlan = throw IOException()
        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) = Unit
        override suspend fun discardUploads(tickets: List<String>) = Unit
        override fun absoluteUrl(path: String) = "https://example.test$path"
    }

    private class Sessions : SessionsBackend {
        val updates = mutableListOf<Triple<String, Boolean?, ProjectChange?>>()
        val deleted = mutableListOf<String>()
        val created = mutableListOf<String?>()
        var fail = false
        var gate: CompletableDeferred<Unit>? = null
        var reorderResult = listOf<SessionOrderUpdate>()
        /** 设了以后新建聊天要等它：模拟慢请求。 */

        override suspend fun updateSession(id: String, title: String?, pinned: Boolean?, project: ProjectChange?) {
            gate?.await()
            if (fail) throw IOException("offline")
            updates += Triple(id, pinned, project)
        }
        override suspend fun deleteSession(id: String) {
            gate?.await()
            deleted += id
        }
        override suspend fun createSession(projectId: String?): SessionSummary {
            created += projectId
            return SessionSummary("created", "New chat", projectId = projectId)
        }
        override suspend fun reorderSession(id: String, targetId: String, after: Boolean) = reorderResult
    }

    private class Projects(var list: List<ChatProjectSummary>) : ProjectsBackend {
        /** 设了以后 GET 先读好列表再等它：模拟改动之前就读到的旧结果。 */
        var gate: CompletableDeferred<Unit>? = null
        var projectsFail = false
        var projectsCalls = 0
        var notesFail = false
        var reorderResult = listOf<ProjectOrderUpdate>()
        override suspend fun reorderProjects(id: String, targetId: String, after: Boolean): List<ProjectOrderUpdate> = reorderResult
        override suspend fun projects(): List<ChatProjectSummary> {
            projectsCalls++
            val snapshot = list
            gate?.await()
            if (projectsFail) throw IOException("offline")
            return snapshot
        }
        override suspend fun createProject(name: String) = ChatProjectSummary("new", name).also { list = list + it }
        override suspend fun createProject(name: String, description: String?, icon: String?, color: String?) =
            ChatProjectSummary("new", name, description = description, icon = icon, color = color).also { list = list + it }
        override suspend fun renameProject(id: String, name: String) = ChatProjectSummary(id, name)
        override suspend fun updateProject(
            id: String,
            name: String?,
            description: String?,
            clearDescription: Boolean,
            icon: String?,
            color: String?,
            pinned: Boolean?,
        ): ChatProjectSummary {
            val prev = list.firstOrNull { it.id == id } ?: ChatProjectSummary(id, name ?: "P")
            val next = prev.copy(
                name = name ?: prev.name,
                description = if (clearDescription) null else (description ?: prev.description),
                icon = icon ?: prev.icon,
                color = color ?: prev.color,
                pinned = pinned ?: prev.pinned,
            )
            list = list.map { if (it.id == id) next else it }
            return next
        }
        override suspend fun deleteProject(id: String) = Unit
        override suspend fun projectDetail(id: String) = ChatProjectDetail(id, "P")
        override suspend fun updateProjectSettings(id: String, instructions: String?, noteIds: List<String>?) =
            ChatProjectSummary(id, "P", noteCount = noteIds?.size ?: 0, hasInstructions = !instructions.isNullOrEmpty())
        override suspend fun notesForPicker(): List<NotePageSummary> = if (notesFail) throw IOException("offline") else emptyList()
        override suspend fun uploadProjectFile(projectId: String, filename: String, mimeType: String, bytes: ByteArray): ChatProjectFileUploadResponse {
            val file = ChatProjectFileSummary("f1", filename, mimeType, bytes.size.toLong(), hasText = true, isImage = false)
            val prev = list.firstOrNull { it.id == projectId } ?: ChatProjectSummary(projectId, "P")
            val updated = prev.copy(fileCount = prev.fileCount + 1)
            list = list.map { if (it.id == projectId) updated else it }
            return ChatProjectFileUploadResponse(file, updated)
        }
        override suspend fun deleteProjectFile(projectId: String, fileId: String): ChatProjectSummary? {
            val prev = list.firstOrNull { it.id == projectId } ?: return null
            val updated = prev.copy(fileCount = (prev.fileCount - 1).coerceAtLeast(0))
            list = list.map { if (it.id == projectId) updated else it }
            return updated
        }
    }

    private class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    private val p1 = ChatProjectSummary("p1", "One")
    private val p2 = ChatProjectSummary("p2", "Two")

    private var projectsApi = Projects(emptyList())

    private fun TestScope.setup(sessions: List<SessionSummary>, projects: List<ChatProjectSummary> = listOf(p1, p2)):
        Triple<ChatViewModel, SidebarViewModel, Sessions> {
        val chat = ChatViewModel(Chat(sessions), MemorySettings(), flushIntervalMs = 10)
        val api = Sessions()
        projectsApi = Projects(projects)
        val sidebar = SidebarViewModel(api, projectsApi, chat)
        advanceUntilIdle()
        return Triple(chat, sidebar, api)
    }

    @Test
    fun `page changes invalidate detail and picker and refresh counts on create and undo`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(emptyList())
        sidebar.loadProjectDetail("p1").getOrThrow()
        sidebar.loadNotesForPicker().getOrThrow()
        assertTrue(sidebar.cachedProjectDetail("p1") != null && sidebar.cachedPickerPages() != null)
        val calls = projectsApi.projectsCalls
        sidebar.onWorkspacePagesChanged(refreshSummary = false)
        advanceUntilIdle()
        assertNull(sidebar.cachedProjectDetail("p1"))
        assertNull(sidebar.cachedPickerPages())
        assertEquals(calls, projectsApi.projectsCalls)
        projectsApi.list = listOf(p1.copy(pageCount = 1))
        sidebar.onWorkspacePagesChanged(refreshSummary = true)
        advanceUntilIdle()
        assertEquals(1, sidebar.state.value.projects.single().pageCount)
        projectsApi.list = listOf(p1.copy(pageCount = 0))
        sidebar.onPagesTrashed(listOf("new"))
        advanceUntilIdle()
        assertEquals(0, sidebar.state.value.projects.single().pageCount)
    }

    @Test
    fun `groups pinned, per-project and loose chats like the web sidebar`() {
        val sessions = listOf(
            SessionSummary("a", "A", pinned = true, projectId = "p1", position = 1),
            SessionSummary("b", "B", projectId = "p1"),
            SessionSummary("c", "C", projectId = "gone"),
            SessionSummary("d", "D", pinned = true, position = 0),
            SessionSummary("e", "E", projectId = "p2", pinned = true),
        )
        val groups = SidebarGroups.of(sessions, listOf(p1, p2))
        assertEquals(listOf("d", "e", "a"), groups.pinned.map { it.id })
        assertEquals(listOf("b"), groups.byProject["p1"]!!.map { it.id })
        assertTrue(groups.byProject["p2"]!!.isEmpty())
        assertEquals(setOf("p2"), groups.allPinned)
        assertEquals(listOf("c"), groups.loose.map { it.id })
    }

    @Test
    fun `orders by pinned, then position, then newest`() {
        val ordered = orderedSessions(
            listOf(
                SessionSummary("old", "o", position = 0, updatedAt = "2026-01-01"),
                SessionSummary("new", "n", position = 0, updatedAt = "2026-02-01"),
                SessionSummary("pin", "p", pinned = true, position = 5),
                SessionSummary("later", "l", position = 1),
            ),
        )
        assertEquals(listOf("pin", "new", "old", "later"), ordered.map { it.id })
    }

    @Test
    fun `project settings send only what changed`() {
        val initial = ChatProjectDetail("p", "P", instructions = "Be brief", notes = listOf(ChatProjectNote("n1")))
        assertNull(projectSettingsChanges(initial, "  Be brief ", listOf(ChatProjectNote("n1"))))
        assertEquals(ProjectSettingsChanges("Be kind", null), projectSettingsChanges(initial, "Be kind", listOf(ChatProjectNote("n1"))))
        assertEquals(ProjectSettingsChanges(null, emptyList()), projectSettingsChanges(initial, "Be brief", emptyList()))
    }

    @Test
    fun `project settings never close while saving and confirm unsaved changes`() {
        assertEquals(ProjectSettingsDismiss.Stay, projectSettingsDismissStep(busy = true, dirty = true))
        assertEquals(ProjectSettingsDismiss.Stay, projectSettingsDismissStep(busy = true, dirty = false))
        assertEquals(ProjectSettingsDismiss.Confirm, projectSettingsDismissStep(busy = false, dirty = true))
        assertEquals(ProjectSettingsDismiss.Close, projectSettingsDismissStep(busy = false, dirty = false))
        // 撤回改动后归零，再改也不会没想关就出确认。
        assertEquals(2, projectSettingsAttention(2, dirty = true))
        assertEquals(0, projectSettingsAttention(1, dirty = false))
    }

    @Test
    fun `note picker filters by title and stops at the limit`() {
        val pages = listOf(ChatProjectNote("a", "Kanji"), ChatProjectNote("b", ""), ChatProjectNote("c", "Grammar"))
        assertEquals(listOf("a"), filterProjectNotes(pages, " kan ", "Untitled").map { it.id })
        assertEquals(listOf("b"), filterProjectNotes(pages, "untit", "Untitled").map { it.id })
        var selected = emptyList<ChatProjectNote>()
        (1..7).forEach { selected = toggleProjectNote(selected, ChatProjectNote("n$it")) }
        assertEquals(5, selected.size)
        assertEquals(4, toggleProjectNote(selected, ChatProjectNote("n1")).size)
    }

    @Test
    fun `pin changes locally after the server saves, and a failure is reported`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "A")))
        assertEquals(null, sidebar.setPinned("a", true))
        assertTrue(chat.state.value.sessions.single().pinned)
        api.fail = true
        assertTrue(sidebar.setPinned("a", false) != null)
        assertTrue(chat.state.value.sessions.single().pinned)
    }

    @Test
    fun `deleting the open chat goes back to a new chat`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "A"), SessionSummary("b", "B")))
        chat.openSession("a")
        advanceUntilIdle()
        assertNull(sidebar.delete("a"))
        advanceUntilIdle()
        assertEquals(listOf("a"), api.deleted)
        assertNull(chat.state.value.activeSessionId)
        assertEquals(listOf("b"), chat.state.value.sessions.map { it.id })
    }

    @Test
    fun `new chat in a project opens a project draft instead of moving the empty open chat`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "New chat")))
        chat.openSession("a")
        advanceUntilIdle()
        sidebar.newChatInProject("p1")
        advanceUntilIdle()
        assertTrue(api.updates.isEmpty())
        assertTrue(api.created.isEmpty())
        assertNull(chat.state.value.activeSessionId)
        assertEquals("p1", chat.state.value.draftProjectId)
        assertNull(chat.state.value.sessions.single().projectId)
    }

    @Test
    fun `new chat in a project makes no create call and adds no list row`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "Real title")))
        chat.openSession("a")
        advanceUntilIdle()
        sidebar.newChatInProject("p2")
        advanceUntilIdle()
        assertTrue(api.created.isEmpty())
        assertNull(chat.state.value.activeSessionId)
        assertEquals("p2", chat.state.value.draftProjectId)
        assertEquals(listOf("a"), chat.state.value.sessions.map { it.id })
        assertFalse("p2" in sidebar.state.value.collapsed)
    }

    @Test
    fun `opening another chat drops the project draft without leaving anything behind`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "Real title"), SessionSummary("b", "Other")))
        chat.openSession("a")
        advanceUntilIdle()
        sidebar.newChatInProject("p2")
        chat.openSession("b")
        advanceUntilIdle()
        assertEquals("b", chat.state.value.activeSessionId)
        assertNull(chat.state.value.draftProjectId)
        assertTrue(api.created.isEmpty())
        assertEquals(listOf("a", "b"), chat.state.value.sessions.map { it.id })
    }

    @Test
    fun `reorder applies the server positions and a drop on a project unpins it`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("a", "A", pinned = true), SessionSummary("b", "B")))
        api.reorderResult = listOf(SessionOrderUpdate("a", 1, pinned = false, projectId = null, movedGroup = true), SessionOrderUpdate("b", 0))
        sidebar.reorder(ReorderMove("a", "b", after = true))
        advanceUntilIdle()
        val byId = chat.state.value.sessions.associateBy { it.id }
        assertFalse(byId["a"]!!.pinned)
        assertEquals(1, byId["a"]!!.position)
        sidebar.toggleProject("p1")
        sidebar.dropIntoProject("b", "p1")
        advanceUntilIdle()
        assertEquals(Triple("b", false, ProjectChange("p1")), api.updates.last())
        assertEquals("p1", chat.state.value.sessions.first { it.id == "b" }.projectId)
        assertFalse("p1" in sidebar.state.value.collapsed)
    }

    @Test
    fun `deleting a project keeps its chats under Chats`() = runTest(dispatcher) {
        val (chat, sidebar, _) = setup(listOf(SessionSummary("a", "A", projectId = "p1")))
        assertNull(sidebar.deleteProject("p1"))
        assertEquals(listOf("p2"), sidebar.state.value.projects.map { it.id })
        assertNull(chat.state.value.sessions.single().projectId)
    }

    @Test
    fun `a busy reorder reports the wait message`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(listOf(SessionSummary("a", "A"), SessionSummary("b", "B")))
        sidebar.reorder(ReorderMove("a", "b", after = true))
        sidebar.reorder(ReorderMove("b", "a", after = true))
        assertEquals(R.string.sb_err_wait_move, sidebar.state.value.reorderError?.second?.fallback)
        advanceUntilIdle()
    }

    @Test
    fun `a refresh that started before a project change does not undo it`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(emptyList())
        val gate = CompletableDeferred<Unit>()
        projectsApi.gate = gate
        sidebar.refreshProjects()
        advanceUntilIdle()
        assertNull(sidebar.createProject("Three").second)
        gate.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("p1", "p2", "new"), sidebar.state.value.projects.map { it.id })
    }

    @Test
    fun `the project draft moves to another project, and New chat makes it a plain chat`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(emptyList())
        sidebar.newChatInProject("p1")
        sidebar.newChatInProject("p2")
        advanceUntilIdle()
        assertNull(chat.state.value.activeSessionId)
        assertEquals("p2", chat.state.value.draftProjectId)
        chat.newChat()
        assertNull(chat.state.value.draftProjectId)
        assertTrue(api.created.isEmpty())
        assertTrue(api.updates.isEmpty())
    }

    @Test
    fun `project settings report a notes failure with the notes message`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(emptyList())
        projectsApi.notesFail = true
        val detailErr = sidebar.loadProjectDetail("p1").exceptionOrNull()
        val pagesErr = sidebar.loadNotesForPicker().exceptionOrNull()
        assertNull(detailErr)
        assertEquals(R.string.sb_err_load_your_notes, resolveProjectSettingsLoadError(detailErr, pagesErr)?.fallback)
        assertEquals(R.string.sb_err_load_project_settings, resolveProjectSettingsLoadError(IOException(), pagesErr)?.fallback)
        assertNull(resolveProjectSettingsLoadError(null, null))
    }

    @Test
    fun `only the moving chat is locked and a drop into a project ignores the reorder lock`() = runTest(dispatcher) {
        val (chat, sidebar, _) = setup(listOf(SessionSummary("a", "A"), SessionSummary("b", "B")))
        sidebar.reorder(ReorderMove("a", "b", after = true))
        assertEquals(setOf("a"), sidebar.state.value.moveBusy)
        sidebar.dropIntoProject("b", "p1")
        assertEquals(setOf("a", "b"), sidebar.state.value.moveBusy)
        advanceUntilIdle()
        assertTrue(sidebar.state.value.moveBusy.isEmpty())
        assertFalse(sidebar.state.value.reorderBusy)
        assertEquals("p1", chat.state.value.sessions.first { it.id == "b" }.projectId)
    }

    @Test
    fun `sections collapse, toggle, and auto-expand on project creation or drop`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(listOf(SessionSummary("a", "A", projectId = "p1"), SessionSummary("b", "B")))
        sidebar.toggleSection("chats")
        assertTrue("chats" in sidebar.state.value.collapsedSections)
        sidebar.toggleSection("chats")
        assertFalse("chats" in sidebar.state.value.collapsedSections)

        sidebar.toggleSection("projects")
        assertTrue("projects" in sidebar.state.value.collapsedSections)
        assertNull(sidebar.createProject("Three").second)
        assertFalse("projects" in sidebar.state.value.collapsedSections)

        sidebar.toggleSection("chats")
        sidebar.dropIntoProject("a", null)
        advanceUntilIdle()
        assertFalse("chats" in sidebar.state.value.collapsedSections)

        sidebar.toggleSection("projects")
        sidebar.toggleProject("p1")
        sidebar.dropIntoProject("b", "p1")
        advanceUntilIdle()
        assertFalse("projects" in sidebar.state.value.collapsedSections)
        assertFalse("p1" in sidebar.state.value.collapsed)
    }

    @Test
    fun `project hub surface, pin metadata updates, file uploads, and delete fallback work`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(listOf(SessionSummary("a", "A", projectId = "p1")))
        sidebar.openProjectHub("p1", focusComposer = true)
        val hub = sidebar.state.value.surface as ProjectSurface.Hub
        assertEquals("p1", hub.projectId)
        assertTrue(hub.focusTick > 0L)

        assertNull(sidebar.toggleProjectPin(p1))
        assertTrue(sidebar.state.value.projects.first { it.id == "p1" }.pinned)

        val (uploaded, uploadErr) = sidebar.uploadProjectFile("p1", "spec.md", "text/markdown", "hello".toByteArray())
        assertNull(uploadErr)
        assertEquals("spec.md", uploaded?.filename)
        assertEquals(1, sidebar.state.value.projects.first { it.id == "p1" }.fileCount)

        assertNull(sidebar.deleteProjectFile("p1", "f1"))
        assertEquals(0, sidebar.state.value.projects.first { it.id == "p1" }.fileCount)

        assertNull(sidebar.deleteProject("p1"))
        assertEquals(ProjectSurface.Overview, sidebar.state.value.surface)
    }

    @Test
    fun `reordering projects updates position and pin state and deleting notifies workspace notes`() = runTest(dispatcher) {
        val (_, sidebar, _) = setup(emptyList())
        val deletedNotes = mutableListOf<String>()
        sidebar.onProjectDeletedNotes = { deletedNotes += it }
        projectsApi.reorderResult = listOf(
            ProjectOrderUpdate("p2", 1, pinned = true),
            ProjectOrderUpdate("p1", 2),
        )
        sidebar.reorderProject(ReorderMove("p2", "p1", after = false))
        advanceUntilIdle()
        assertEquals(listOf("p2", "p1"), sidebar.state.value.projects.map { it.id })
        assertTrue(sidebar.state.value.projects.first().pinned)

        val detail = ChatProjectDetail(
            id = "p2",
            name = "Two",
            pages = listOf(ChatProjectNote("n1", "Spec"), ChatProjectNote("n2", "Plan")),
            notes = listOf(
                ChatProjectNote("n1", "Spec", inProject = true),
                ChatProjectNote("n3", "External", inProject = false),
            ),
            files = listOf(ChatProjectFileSummary("f1", "brief.pdf")),
        )
        assertEquals(listOf("n3"), detail.externalNotes.map { it.id })
        assertEquals(4, detail.knowledgeCount)

        assertNull(sidebar.deleteProject("p2"))
        assertEquals(listOf("p2"), deletedNotes)
    }

    @Test
    fun `workspace retry, import project ensuring, identity reset, and fallback knowledge count behave safely`() = runTest(dispatcher) {
        val (chat, sidebar, _) = setup(emptyList())
        assertTrue(sidebar.state.value.projectsLoaded)
        assertFalse(sidebar.state.value.projectsLoading)

        // Fallback knowledgeCount never double-counts pages that are both in-project and linked.
        assertEquals(3, ChatProjectSummary("p", "P", fileCount = 1, pageCount = 2, noteCount = 2).resolvedKnowledgeCount)
        assertEquals(5, ChatProjectSummary("p", "P", fileCount = 2, pageCount = 1, noteCount = 3).resolvedKnowledgeCount)
        assertEquals(4, ChatProjectSummary("p", "P", fileCount = 1, pageCount = 2, noteCount = 2, knowledgeCount = 4).resolvedKnowledgeCount)

        // Identity change resets projectsLoaded and enters loading state until the new list arrives.
        val gate = CompletableDeferred<Unit>()
        projectsApi.gate = gate
        sidebar.onIdentityChanged()
        assertFalse(sidebar.state.value.projectsLoaded)
        assertTrue(sidebar.state.value.projectsLoading)
        assertFalse(sidebar.state.value.projectsFailed)

        // Failure leaves projectsLoaded = false and projectsFailed = true; ensureProjectsLoaded returns null.
        projectsApi.projectsFail = true
        gate.complete(Unit)
        advanceUntilIdle()
        assertFalse(sidebar.state.value.projectsLoaded)
        assertTrue(sidebar.state.value.projectsFailed)
        projectsApi.gate = null
        val failedEnsure = async { sidebar.ensureProjectsLoaded() }
        advanceUntilIdle()
        assertNull(failedEnsure.await())

        // refreshProjectsIfNeeded retries when failed, and ensureProjectsLoaded resolves the loaded list.
        projectsApi.projectsFail = false
        sidebar.refreshProjectsIfNeeded()
        advanceUntilIdle()
        assertTrue(sidebar.state.value.projectsLoaded)
        assertFalse(sidebar.state.value.projectsFailed)
        val ensured = async { sidebar.ensureProjectsLoaded() }
        advanceUntilIdle()
        assertEquals(listOf("p1", "p2"), ensured.await()?.map { it.id })
        assertTrue(chat.state.value.sessions.isEmpty())
    }

    @Test
    fun `cached projects show before the server answers and the server list is stored`() = runTest(dispatcher) {
        val root = java.nio.file.Files.createTempDirectory("sidebar-cache").toFile()
        try {
            val projectList = kotlinx.serialization.builtins.ListSerializer(ChatProjectSummary.serializer())
            val seed = testDataCache(root)
            seed.store(com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PROJECTS_KEY, listOf(p1), projectList, seed.token())
            seed.awaitWrites()
            val cache = testDataCache(root)
            val chat = ChatViewModel(Chat(emptyList()), MemorySettings(), flushIntervalMs = 10)
            projectsApi = Projects(listOf(p1, p2)).apply { gate = CompletableDeferred() }
            val sidebar = SidebarViewModel(Sessions(), projectsApi, chat, dataCache = cache)
            advanceUntilIdle()
            assertEquals(listOf("p1"), sidebar.state.value.projects.map { it.id })
            assertTrue(sidebar.state.value.projectsLoaded)

            projectsApi.gate!!.complete(Unit)
            advanceUntilIdle()
            testScheduler.advanceTimeBy(1_000)
            advanceUntilIdle()
            assertEquals(listOf("p1", "p2"), sidebar.state.value.projects.map { it.id })
            assertEquals(
                listOf("p1", "p2"),
                cache.read(com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PROJECTS_KEY, projectList)?.map { it.id },
            )
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `cache wipe reloads projects even when stale disk cache held an empty project list`() = runTest(dispatcher) {
        val root = java.nio.file.Files.createTempDirectory("sidebar-empty-wipe").toFile()
        try {
            val projectList = kotlinx.serialization.builtins.ListSerializer(ChatProjectSummary.serializer())
            val seed = testDataCache(root)
            seed.verifyAccount("acct-a", seed.token())
            seed.store(com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PROJECTS_KEY, emptyList(), projectList, seed.token())
            seed.awaitWrites()
            val cache = testDataCache(root)
            val chat = ChatViewModel(Chat(emptyList()), MemorySettings(), flushIntervalMs = 10)
            projectsApi = Projects(listOf(p1)).apply { projectsFail = true }
            val sidebar = SidebarViewModel(Sessions(), projectsApi, chat, dataCache = cache)
            advanceUntilIdle()
            assertTrue(sidebar.state.value.projectsLoaded)
            assertTrue(sidebar.state.value.projects.isEmpty())

            projectsApi.projectsFail = false
            cache.verifyAccount("acct-b", cache.token())
            advanceUntilIdle()
            assertEquals(listOf("p1"), sidebar.state.value.projects.map { it.id })
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `identity change prevents in-flight sidebar mutations from touching the new identity`() = runTest(dispatcher) {
        val (chat, sidebar, api) = setup(listOf(SessionSummary("s1", "Old")))
        val gate = CompletableDeferred<Unit>()
        api.gate = gate

        val pinJob = async { sidebar.setPinned("s1", true) }
        testScheduler.runCurrent()

        sidebar.onIdentityChanged()
        chat.onIdentityChanged()
        chat.patchSessions { listOf(SessionSummary("s1", "New identity same id", pinned = false)) }
        gate.complete(Unit)
        assertNull(pinJob.await())
        advanceUntilIdle()

        assertFalse(chat.state.value.sessions.single { it.id == "s1" }.pinned)
    }
}
