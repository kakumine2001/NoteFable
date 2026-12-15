package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AccountBackend
import com.kakumine.notefable.data.AccountProfileBackend
import com.kakumine.notefable.data.AccountResponse
import com.kakumine.notefable.data.AccountUser
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectFileSummary
import com.kakumine.notefable.data.ChatProjectFileUploadResponse
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.ExportedNote
import com.kakumine.notefable.data.ImportMarkdownFile
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.NoteGroupSummary
import com.kakumine.notefable.data.NoteIconWrite
import com.kakumine.notefable.data.NoteOrderUpdate
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.NoteSharePatch
import com.kakumine.notefable.data.NoteShareState
import com.kakumine.notefable.data.NoteTrashItem
import com.kakumine.notefable.data.NotesBackend
import com.kakumine.notefable.data.NotesList
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.PlanInfo
import com.kakumine.notefable.data.PlanUsage
import com.kakumine.notefable.data.ProfileEdit
import com.kakumine.notefable.data.ProjectChange
import com.kakumine.notefable.data.ProjectsBackend
import com.kakumine.notefable.data.SessionOrderUpdate
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.SessionsBackend
import com.kakumine.notefable.data.ShareUpdateResult
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class DialogCacheSwrTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private class FakeChat : ChatBackend {
        override suspend fun sessions() = emptyList<SessionSummary>()
        override suspend fun messages(sessionId: String) = emptyList<MessageDto>()
        override suspend fun models(): ModelsResponse = throw IOException("404")
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> = emptyFlow()
        override suspend fun generateImage(request: ChatRequest): ImageResult = throw IOException()
        override suspend fun prepareUploads(files: List<LocalFile>): UploadPlan = throw IOException()
        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) = Unit
        override suspend fun discardUploads(tickets: List<String>) = Unit
        override fun absoluteUrl(path: String) = "https://example.test$path"
    }

    private class FakeSessions : SessionsBackend {
        override suspend fun updateSession(id: String, title: String?, pinned: Boolean?, project: ProjectChange?) = Unit
        override suspend fun deleteSession(id: String) = Unit
        override suspend fun createSession(projectId: String?) = SessionSummary("s1", "New chat", projectId = projectId)
        override suspend fun reorderSession(id: String, targetId: String, after: Boolean) = emptyList<SessionOrderUpdate>()
    }

    private class FakeProjects : ProjectsBackend {
        var detail = ChatProjectDetail(
            id = "p1",
            name = "Launch",
            instructions = "Stay brief.",
            notes = listOf(ChatProjectNote("n1", "Spec", "📄", PageKind.Note)),
        )
        var pages = listOf(
            NotePageSummary("n1", "Spec", "📄"),
            NotePageSummary("n2", "Notes", null),
        )
        var detailGate: CompletableDeferred<Unit>? = null

        override suspend fun projects() = listOf(ChatProjectSummary("p1", "Launch", hasInstructions = true, noteCount = 1))
        override suspend fun createProject(name: String) = ChatProjectSummary("p2", name)
        override suspend fun createProject(name: String, description: String?, icon: String?, color: String?) = ChatProjectSummary("p2", name)
        override suspend fun renameProject(id: String, name: String) = ChatProjectSummary(id, name)
        override suspend fun updateProject(
            id: String,
            name: String?,
            description: String?,
            clearDescription: Boolean,
            icon: String?,
            color: String?,
            pinned: Boolean?,
        ) = ChatProjectSummary(id, name ?: detail.name, description = if (clearDescription) null else description, icon = icon, color = color)
        override suspend fun deleteProject(id: String) = Unit
        override suspend fun projectDetail(id: String): ChatProjectDetail {
            detailGate?.await()
            return detail
        }
        override suspend fun notesForPicker() = pages
        override suspend fun updateProjectSettings(id: String, instructions: String?, noteIds: List<String>?): ChatProjectSummary =
            ChatProjectSummary(id, detail.name, hasInstructions = !instructions.isNullOrBlank(), noteCount = noteIds?.size ?: detail.notes.size)
        override suspend fun uploadProjectFile(projectId: String, filename: String, mimeType: String, bytes: ByteArray) =
            ChatProjectFileUploadResponse(
                file = ChatProjectFileSummary("f1", filename, mimeType, bytes.size.toLong(), hasText = true, isImage = false),
                project = ChatProjectSummary(projectId, detail.name, fileCount = 1),
            )
        override suspend fun deleteProjectFile(projectId: String, fileId: String) = ChatProjectSummary(projectId, detail.name, fileCount = 0)
    }

    private class FakeAccount : AccountBackend {
        var user: AccountUser? = AccountUser(name = "Alice", googleName = "Alice", email = "alice@example.test")
        override suspend fun account() = AccountResponse(configured = true, user = user, googleClientId = "cid")
        override suspend fun nativeSignInNonce() = "n"
        override suspend fun nativeSignIn(idToken: String) = Unit
        override suspend fun emailSignInStart(email: String, locale: String) = Unit
        override suspend fun emailSignInVerify(email: String, code: String) = Unit
        override suspend fun signOut() { user = null }
        override suspend fun deleteAccount() { user = null }
    }

    private class FakeProfile : AccountProfileBackend {
        var plan = PlanInfo(
            plan = "pro",
            usage = mapOf("chat" to PlanUsage(5, 2000, "month")),
        )
        var instructions: String? = "Be concise."
        var gate: CompletableDeferred<Unit>? = null

        var planCalls = 0
        var instructionsCalls = 0

        override suspend fun updateProfile(edit: ProfileEdit) = AccountUser(name = "Alice")
        override suspend fun uploadAvatar(bytes: ByteArray, mimeType: String) = AccountUser(name = "Alice")
        override suspend fun plan(): PlanInfo {
            planCalls += 1
            val currentGate = gate
            gate = null
            currentGate?.await()
            return plan
        }
        override suspend fun customInstructions(): String? {
            instructionsCalls += 1
            val currentGate = gate
            gate = null
            currentGate?.await()
            return instructions
        }
        override suspend fun saveCustomInstructions(instructions: String): String {
            this.instructions = instructions
            return instructions
        }
    }

    private class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    private class MemoryPrefs : NotesPrefs {
        override var collapsedGroups: Set<String> = emptySet()
        override var expandedPages: Set<String> = emptySet()
        override var collapsedSections: Set<String> = emptySet()
    }

    private class FakeNotes : NotesBackend {
        var pages = mutableListOf(NotePageSummary("n1", "Spec", "📄"))
        var trashed = mutableListOf(NoteTrashItem("t1", "Old Draft", null, "2026-12-01T00:00:00Z", "2026-12-31T00:00:00Z"))
        var share = NoteShareState(active = true, url = "https://app.notefable.com/s/abc", includeSubpages = true)
        var shareGate: CompletableDeferred<Unit>? = null
        var reorderResult: List<NoteOrderUpdate> = emptyList()
        var trashGate: CompletableDeferred<Unit>? = null
        var failTrash = false

        var shareCalls = 0
        var trashCalls = 0

        override suspend fun notes() = NotesList(pages.toList(), emptyList<NoteGroupSummary>())
        override suspend fun createNote(parentId: String?, kind: PageKind, groupId: String?) = NotePageSummary("new", "Untitled")
        override suspend fun renameNote(id: String, title: String, version: Int) = NoteIconWrite(NotePageSummary(id, title, version = version + 1), null)
        override suspend fun trashNote(id: String): List<String> {
            pages.removeAll { it.id == id }
            trashed.add(0, NoteTrashItem(id, "Trashed $id", null, "2026-12-02T00:00:00Z", "2027-01-01T00:00:00Z"))
            return listOf(id)
        }
        override suspend fun moveNote(id: String, groupId: String?) = listOf(id)
        override suspend fun moveToPage(id: String, parentId: String?) = listOf(NotePageSummary(id, "Spec", parentId = parentId))
        override suspend fun setFavorite(id: String, favorite: Boolean) = NotePageSummary(id, "Spec")
        override suspend fun duplicate(id: String) = error("unused")
        override suspend fun updateSettings(id: String, settings: com.kakumine.notefable.data.NotePageSettings) = NotePageSummary(id, "Spec")
        override suspend fun reorderNote(id: String, targetId: String, after: Boolean) = reorderResult
        override suspend fun createGroup(name: String) = NoteGroupSummary("g", name)
        override suspend fun renameGroup(id: String, name: String) = NoteGroupSummary(id, name)
        override suspend fun deleteGroup(id: String) = Unit
        override suspend fun trash(): List<NoteTrashItem> {
            trashCalls += 1
            val snapshot = trashed.toList()
            val currentGate = trashGate
            trashGate = null
            currentGate?.await()
            if (failTrash) throw IOException("offline")
            return snapshot
        }
        override suspend fun restoreNote(id: String): List<NotePageSummary> {
            trashed.removeAll { it.id == id }
            return listOf(NotePageSummary(id, "Old Draft"))
        }
        override suspend fun deleteForever(id: String): List<String> {
            trashed.removeAll { it.id == id }
            return listOf(id)
        }
        override suspend fun emptyTrash(before: String) { trashed.clear() }
        override suspend fun exportNote(id: String) = ExportedNote("n.md", "")
        override suspend fun importMarkdown(files: List<ImportMarkdownFile>, groupId: String?) = emptyList<NotePageSummary>()
        override fun noteEmbedUrl(pageId: String, lang: String?, model: String?, reasoning: String?, theme: String?, reveal: String?) = "https://example.test/note-embed?page=$pageId"
        override suspend fun getShare(id: String): NoteShareState {
            shareCalls += 1
            val snapshot = share
            val currentGate = shareGate
            shareGate = null
            currentGate?.await()
            return snapshot
        }
        override suspend fun updateShare(id: String, patch: NoteSharePatch): ShareUpdateResult {
            val updated = share.copy(
                active = patch.enabled ?: share.active,
                includeSubpages = patch.includeSubpages ?: share.includeSubpages,
                excludeFromParent = patch.excludeFromParent ?: share.excludeFromParent,
            )
            share = updated
            return ShareUpdateResult(updated, NotePageSummary(id, "Spec", shareEnabled = updated.active))
        }
    }

    @Test
    fun `settings plan and custom instructions cache hit, mutation update, and identity clear`() = runTest {
        val accountApi = FakeAccount()
        val profileApi = FakeProfile()
        val vm = AccountViewModel(accountApi, profileApi)
        advanceUntilIdle()

        assertNull(vm.cachedPlan())
        assertNull(vm.cachedCustomInstructions())

        assertTrue(vm.loadPlan().isSuccess)
        assertTrue(vm.loadCustomInstructions().isSuccess)
        assertEquals("pro", vm.cachedPlan()?.plan)
        assertEquals("Be concise.", vm.cachedCustomInstructions())

        // Saving instructions updates cache immediately.
        assertNull(vm.saveCustomInstructions("  Use bullet points. "))
        assertEquals("Use bullet points.", vm.cachedCustomInstructions())

        // Rule A: invalidating cached plan while loadPlan() is in flight does not drop the response or refetch, and skips writing stale plan to cache.
        val planGate = CompletableDeferred<Unit>()
        profileApi.gate = planGate
        profileApi.plan = PlanInfo(plan = "free")
        val callsBeforePlan = profileApi.planCalls
        val planLoad = async { vm.loadPlan() }
        runCurrent()
        vm.invalidateCachedPlan()
        assertNull(vm.cachedPlan())
        planGate.complete(Unit)
        val loadedPlan = planLoad.await()
        assertTrue(loadedPlan.isSuccess)
        assertEquals("free", loadedPlan.getOrNull()?.plan)
        assertNull(vm.cachedPlan())
        assertEquals(callsBeforePlan + 1, profileApi.planCalls)

        // Rule A: saving custom instructions while loadCustomInstructions() is in flight skips stale cache write without refetching.
        val instrGate = CompletableDeferred<Unit>()
        profileApi.gate = instrGate
        profileApi.instructions = "Stale server text."
        val callsBeforeInstr = profileApi.instructionsCalls
        val instrLoad = async { vm.loadCustomInstructions() }
        runCurrent()
        assertNull(vm.saveCustomInstructions("Saved mid-flight."))
        instrGate.complete(Unit)
        val loadedInstr = instrLoad.await()
        assertTrue(loadedInstr.isSuccess)
        assertEquals("Saved mid-flight.", vm.cachedCustomInstructions())
        assertEquals(callsBeforeInstr + 1, profileApi.instructionsCalls)

        // In-flight load from old identity must not write into cache after sign-out.
        val gate = CompletableDeferred<Unit>()
        profileApi.gate = gate
        val inFlight = async { vm.loadCustomInstructions() }
        runCurrent()

        vm.signOut(clearDeviceChoice = {}, onSignedOut = {})
        advanceUntilIdle()
        assertNull(vm.cachedPlan())
        assertNull(vm.cachedCustomInstructions())

        gate.complete(Unit)
        inFlight.await()
        assertNull(vm.cachedCustomInstructions())
    }

    @Test
    fun `project settings cache reuses workspace pages, mutates and clears on identity change`() = runTest {
        val workspacePages = mutableListOf(ChatProjectNote("n1", "Spec", "📄", PageKind.Note))
        val chat = ChatViewModel(FakeChat(), MemorySettings(), flushIntervalMs = 10)
        val projects = FakeProjects()
        val sidebar = SidebarViewModel(FakeSessions(), projects, chat, workspacePages = { workspacePages.toList() })
        advanceUntilIdle()

        // Workspace pages are immediately available via accessor without fetching.
        assertEquals(1, sidebar.cachedPickerPages()?.size)

        // Load project detail -> populates cache for both detail and combined settings.
        assertTrue(sidebar.loadProjectDetail("p1").isSuccess)
        val cached = sidebar.cachedProjectSettings("p1")
        assertNotNull(cached)
        assertEquals("Stay brief.", cached?.first?.instructions)
        assertEquals(1, cached?.second?.size)

        // Save updates cached project detail immediately.
        assertNull(sidebar.saveProjectSettings("p1", ProjectSettingsChanges(instructions = "Saved instructions", noteIds = null)))
        assertEquals("Saved instructions", sidebar.cachedProjectDetail("p1")?.instructions)

        // Uploading / deleting a file updates cached project detail.
        val (uploaded, err) = sidebar.uploadProjectFile("p1", "doc.pdf", "application/pdf", byteArrayOf(1, 2))
        assertNull(err)
        assertNotNull(uploaded)
        assertEquals(1, sidebar.cachedProjectDetail("p1")?.files?.size)
        assertNull(sidebar.deleteProjectFile("p1", "f1"))
        assertEquals(0, sidebar.cachedProjectDetail("p1")?.files?.size)

        // Trashing a page strips it from cached project details.
        sidebar.onPagesTrashed(listOf("n1"))
        assertEquals(emptyList<ChatProjectNote>(), sidebar.cachedProjectDetail("p1")?.notes)

        // Identity change clears caches and rejects late in-flight results.
        val gate = CompletableDeferred<Unit>()
        projects.detailGate = gate
        val inFlight = async { sidebar.loadProjectDetail("p1") }
        runCurrent()
        sidebar.onIdentityChanged()
        assertNull(sidebar.cachedProjectDetail("p1"))
        gate.complete(Unit)
        inFlight.await()
        assertNull(sidebar.cachedProjectDetail("p1"))
    }

    @Test
    fun `invalidating unloaded workspace picker cache also clears sidebar picker cache`() = runTest {
        val notes = NotesViewModel(FakeNotes(), MemoryPrefs())
        val chat = ChatViewModel(FakeChat(), MemorySettings(), flushIntervalMs = 10)
        val sidebar = SidebarViewModel(FakeSessions(), FakeProjects(), chat, workspacePages = notes::cachedPickerPages)
        advanceUntilIdle()

        notes.cachePickerPages(listOf(ChatProjectNote("n1", "Stale", null, PageKind.Note)))
        assertEquals(listOf("n1"), notes.cachedPickerPages()?.map { it.id })
        assertEquals(listOf("n1"), sidebar.cachedPickerPages()?.map { it.id })

        notes.invalidatePickerPagesCache()
        sidebar.onWorkspacePagesChanged(refreshSummary = true)
        advanceUntilIdle()
        assertNull(notes.cachedPickerPages())
        assertNull(sidebar.cachedPickerPages())
    }

    @Test
    fun `trash and share caches handle refresh failure retry, mid-flight mutation refetch, invalidation and identity clear`() = runTest {
        val backend = FakeNotes()
        val vm = NotesViewModel(backend, MemoryPrefs())
        vm.refresh()
        advanceUntilIdle()

        // First open of trash loads from server, verifies, and populates cache.
        vm.openTrash()
        advanceUntilIdle()
        assertEquals(1, vm.state.value.trash?.items?.size)
        assertEquals(true, vm.state.value.trash?.verified)
        assertEquals(1, vm.cachedTrash()?.size)
        vm.closeTrash()

        // Case (c): second open shows cached items immediately (unverified), surfaces error on refresh failure, and retry recovers.
        backend.failTrash = true
        vm.openTrash()
        assertEquals(1, vm.state.value.trash?.items?.size)
        assertEquals(false, vm.state.value.trash?.verified)
        advanceUntilIdle()
        assertNull(vm.state.value.trash?.items)
        assertEquals(false, vm.state.value.trash?.verified)
        assertNotNull(vm.state.value.trash?.loadError)

        backend.failTrash = false
        vm.loadTrash()
        advanceUntilIdle()
        assertEquals(1, vm.state.value.trash?.items?.size)
        assertEquals(true, vm.state.value.trash?.verified)
        assertNull(vm.state.value.trash?.loadError)

        // Rule A: page trashed elsewhere while trash GET is in flight -> applies response to screen without hanging/refetching, skips stale cache write.
        val trashGate = CompletableDeferred<Unit>()
        backend.trashGate = trashGate
        val callsBeforeTrash = backend.trashCalls
        vm.loadTrash(preserveExisting = true)
        runCurrent()
        vm.trashNote("n1")
        runCurrent()
        trashGate.complete(Unit)
        advanceUntilIdle()
        assertEquals(callsBeforeTrash + 1, backend.trashCalls)
        assertEquals(true, vm.state.value.trash?.verified)
        assertNull(vm.cachedTrash())

        // Rule 2: restore is blocked while refresh is unverified, then succeeds once verified.
        val restoreGate = CompletableDeferred<Unit>()
        backend.trashGate = restoreGate
        vm.loadTrash(preserveExisting = true)
        runCurrent()
        assertEquals(false, vm.state.value.trash?.verified)
        vm.restore("t1")
        runCurrent()
        assertTrue(backend.trashed.any { it.id == "t1" })
        restoreGate.complete(Unit)
        advanceUntilIdle()
        assertEquals(true, vm.state.value.trash?.verified)
        vm.restore("t1")
        advanceUntilIdle()
        assertFalse(vm.state.value.trash?.items?.any { it.id == "t1" } == true)
        assertFalse(vm.cachedTrash()?.any { it.id == "t1" } == true)

        // Nit #8: restore when trashCache was invalidated (null) does not repopulate an incomplete cache.
        vm.trashNote("n1")
        advanceUntilIdle()
        assertNull(vm.cachedTrash())
        vm.restore("n1")
        advanceUntilIdle()
        assertNull(vm.cachedTrash())

        // Share cache hit, update invalidating siblings, excludeFromParent mid-flight cache guard, move/reorder/restore, and trash invalidation.
        vm.loadShare("n1")
        vm.loadShare("child")
        assertNotNull(vm.cachedShare("n1"))
        assertNotNull(vm.cachedShare("child"))
        vm.updateShare("n1", NoteSharePatch(enabled = false))
        assertEquals(false, vm.cachedShare("n1")?.active)
        assertNull(vm.cachedShare("child"))

        // Rule A: excludeFromParent lands while getShare("grandchild") is in flight -> returns response (single call) without caching stale share.
        vm.loadShare("child")
        vm.loadShare("grandchild")
        val excludeGate = CompletableDeferred<Unit>()
        backend.shareGate = excludeGate
        val callsBeforeShare = backend.shareCalls
        val shareLoad = async { vm.loadShare("grandchild") }
        runCurrent()
        vm.updateShare("child", NoteSharePatch(excludeFromParent = true))
        assertNull(vm.cachedShare("grandchild"))
        excludeGate.complete(Unit)
        shareLoad.await()
        assertEquals(callsBeforeShare + 1, backend.shareCalls)
        assertNull(vm.cachedShare("grandchild"))

        // Parent/group moves and reorder with movedParent clear all cached shares.
        vm.loadShare("n1")
        vm.moveToPage("n1", "p2")
        assertNull(vm.cachedShare("n1"))

        vm.loadShare("n1")
        backend.reorderResult = listOf(NoteOrderUpdate("n1", 0, movedParent = true, parentId = "p2"))
        vm.reorder(ReorderMove("n1", "n2", after = false))
        advanceUntilIdle()
        assertNull(vm.cachedShare("n1"))

        vm.loadShare("n1")
        vm.dropIntoGroup("n1", "g1")
        advanceUntilIdle()
        assertNull(vm.cachedShare("n1"))

        vm.loadShare("n1")
        vm.trashNote("n1")
        advanceUntilIdle()
        assertNull(vm.cachedTrash())
        assertNull(vm.cachedShare("n1"))

        // Identity change clears caches.
        vm.loadShare("n2")
        vm.openTrash()
        advanceUntilIdle()
        vm.onIdentityChanged()
        assertNull(vm.cachedShare("n2"))
        assertNull(vm.cachedTrash())
    }

    @Test
    fun `project settings cancels pending pages request immediately when detail fails`() = runTest {
        val pagesNeverCompletes = CompletableDeferred<List<ChatProjectNote>>()
        var pagesCancelled = false
        val outcome = loadProjectSettingsData(
            loadDetail = { Result.failure(IOException("404")) },
            loadPages = {
                try {
                    Result.success(pagesNeverCompletes.await())
                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                    pagesCancelled = true
                    throw cancelled
                }
            },
        )
        assertNull(outcome.loaded)
        assertNotNull(outcome.error)
        assertTrue(pagesCancelled)
    }
}
