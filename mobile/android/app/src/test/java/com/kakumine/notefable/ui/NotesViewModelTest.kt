package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AiGenerateFallback
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.ExportedNote
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.IdentitySnapshot
import com.kakumine.notefable.data.ImportCandidate
import com.kakumine.notefable.data.ImportMarkdownFile
import com.kakumine.notefable.data.NoteImport
import com.kakumine.notefable.data.NoteIconWrite
import com.kakumine.notefable.data.NoteGroupSummary
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.NoteTrashItem
import com.kakumine.notefable.data.NotesBackend
import com.kakumine.notefable.data.NotesList
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.PageKindTable
import com.kakumine.notefable.data.SlidesWizardSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.Cookie
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class NotesViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        PageKindTable.reset()
    }

    internal class MemoryPrefs : NotesPrefs {
        override var collapsedGroups: Set<String> = emptySet()
        override var expandedPages: Set<String> = emptySet()
        override var collapsedSections: Set<String> = emptySet()
    }

    /** 服务端的功能表里打开白板和幻灯片的开关（网页 PAGE_KIND_FEATURES 的 editor）。 */
    private fun enableCanvasKinds() = PageKindTable.update(
        Json.parseToJsonElement("""{"note":{"editor":true,"markdownExport":true,"typography":true,"publicShare":true,"aiEdit":true},"whiteboard":{"editor":true},"slides":{"editor":true}}"""),
    )

    internal class FakeNotes : NotesBackend {
        var pages = mutableListOf(
            NotePageSummary("a", "Cell structure", "🧬", groupId = "g1", createdAt = "2026-11-14T00:00:01Z"),
            NotePageSummary("b", "Japanese verbs", null, createdAt = "2026-11-14T00:00:00Z"),
        )
        var groups = mutableListOf(NoteGroupSummary("g1", "Biology"))
        var trashed = mutableListOf(NoteTrashItem("t", "Old draft", null, "2026-11-14T00:00:00Z", "2026-12-14T00:00:00Z"))
        val calls = mutableListOf<String>()
        var failNext: Throwable? = null

        /** 按调用名挂起：测试里先放一个 deferred，请求就停在服务端"处理中"，直到 complete。 */
        val holds = mutableMapOf<String, CompletableDeferred<Unit>>()
        private suspend fun hold(name: String) { holds.remove(name)?.await() }

        private fun maybeFail() {
            failNext?.let { failNext = null; throw it }
        }

        override suspend fun notes(): NotesList {
            calls += "notes"; maybeFail()
            // 先取快照再等：模拟服务端在改动之前就读好了列表。
            val snapshot = NotesList(pages.toList(), groups.toList())
            hold("notes")
            return snapshot
        }
        override suspend fun createNote(parentId: String?, kind: PageKind, groupId: String?): NotePageSummary {
            calls += buildString {
                append(if (parentId == null) "create" else "create:$parentId")
                if (kind != PageKind.Note) append(":${kind.wire}")
                if (groupId != null) append("@$groupId")
            }
            maybeFail()
            val group = parentId?.let { id -> pages.firstOrNull { it.id == id }?.groupId } ?: groupId
            return NotePageSummary("new", "Untitled", null, createdAt = "2026-11-15T00:00:00Z", parentId = parentId, groupId = group, kind = kind).also { pages.add(0, it) }
        }
        /** 子页面一起移进回收站（服务端的 ids）。 */
        override suspend fun trashNote(id: String): List<String> {
            calls += "trash:$id"; maybeFail()
            val ids = mutableListOf(id)
            var index = 0
            while (index < ids.size) { val parent = ids[index++]; ids += pages.filter { it.parentId == parent }.map { it.id } }
            pages.removeAll { it.id in ids }
            return ids
        }
        override suspend fun moveNote(id: String, groupId: String?): List<String> {
            calls += "move:$id:$groupId"; maybeFail(); hold("move")
            return listOf(id) + pages.filter { it.parentId == id }.map { it.id }
        }
        override suspend fun moveToPage(id: String, parentId: String?): List<NotePageSummary> {
            calls += "parent:$id:$parentId"; maybeFail()
            val group = pages.firstOrNull { it.id == parentId }?.groupId
            return pages.filter { it.id == id || it.parentId == id }.map { if (it.id == id) it.copy(parentId = parentId, groupId = group) else it.copy(groupId = group) }
        }
        override suspend fun setFavorite(id: String, favorite: Boolean): NotePageSummary {
            calls += "favorite:$id:$favorite"; maybeFail()
            return pages.first { it.id == id }.copy(favoritedAt = if (favorite) "2026-11-16T00:00:00Z" else null)
        }
        override suspend fun updateSettings(id: String, settings: com.kakumine.notefable.data.NotePageSettings): NotePageSummary {
            calls += "settings:$id"; maybeFail(); hold("settings:${settings.font ?: ""}")
            val page = pages.first { it.id == id }
            return page.copy(fullWidth = settings.fullWidth ?: page.fullWidth, smallText = settings.smallText ?: page.smallText,
                font = settings.font ?: page.font, locked = settings.locked ?: page.locked)
        }
        override suspend fun duplicate(id: String): com.kakumine.notefable.data.DuplicateResult {
            calls += "duplicate:$id"; maybeFail()
            val copy = pages.first { it.id == id }.copy(id = "copy", title = "Copy (1)")
            return com.kakumine.notefable.data.DuplicateResult(copy, listOf(copy), listOf(
                com.kakumine.notefable.data.NoteOrderUpdate("a", 1), com.kakumine.notefable.data.NoteOrderUpdate("copy", 2), com.kakumine.notefable.data.NoteOrderUpdate("b", 3),
            ))
        }
        /** 模拟服务端：b 放到 a 前面，b 跟着 a 进 g1。 */
        override suspend fun reorderNote(id: String, targetId: String, after: Boolean): List<com.kakumine.notefable.data.NoteOrderUpdate> {
            calls += "reorder:$id:$targetId:$after"; maybeFail(); hold("reorder")
            return listOf(
                com.kakumine.notefable.data.NoteOrderUpdate("b", 1, "g1", movedGroup = true),
                com.kakumine.notefable.data.NoteOrderUpdate("a", 2),
            )
        }
        override suspend fun createGroup(name: String): NoteGroupSummary { calls += "group:$name"; maybeFail(); hold("group"); return NoteGroupSummary("g2", name, 1) }
        override suspend fun renameGroup(id: String, name: String): NoteGroupSummary { calls += "rename:$id:$name"; maybeFail(); return NoteGroupSummary(id, name) }
        override suspend fun renameNote(id: String, title: String, version: Int): NoteIconWrite {
            calls += "renamePage:$id:$title:$version"; maybeFail()
            val index = pages.indexOfFirst { it.id == id }
            val current = if (index >= 0) pages[index] else NotePageSummary(id, title, null)
            val updated = current.copy(title = title, version = version + 1)
            if (index >= 0) pages[index] = updated
            val json = """{"id":"$id","title":${Json.encodeToString(kotlinx.serialization.serializer<String>(), title)},"version":${updated.version}}"""
            return NoteIconWrite(updated, json)
        }
        override suspend fun deleteGroup(id: String) { calls += "deleteGroup:$id"; maybeFail() }
        override suspend fun trash(): List<NoteTrashItem> { calls += "trashList"; maybeFail(); return trashed.toList() }
        override suspend fun restoreNote(id: String): List<NotePageSummary> {
            calls += "restore:$id"; maybeFail(); hold("restore")
            return listOf(NotePageSummary(id, "Old draft", null, position = 5, createdAt = "2026-11-13T00:00:00Z"))
        }
        override suspend fun deleteForever(id: String): List<String> { calls += "forever:$id"; maybeFail(); return listOf(id) }
        override suspend fun emptyTrash(before: String) { calls += "empty:$before"; maybeFail() }
        var exported = ExportedNote("Cell structure.md", "# Cell structure\n\nBody\n")
        override suspend fun exportNote(id: String): ExportedNote { calls += "export:$id"; maybeFail(); return exported }
        var imported: List<ImportMarkdownFile> = emptyList()
        /** 最近一次导入请求带的 groupId；"unset" 表示还没导入过。 */
        var importedGroup: String? = "unset"
        /** 模拟服务端：每个文件一篇，新建的排在最前面（position 更小），放进请求指定的项目。 */
        override suspend fun importMarkdown(files: List<ImportMarkdownFile>, groupId: String?): List<NotePageSummary> {
            calls += "import:" + files.joinToString(",") { it.name }; maybeFail(); hold("import")
            imported = files
            importedGroup = groupId
            return files.mapIndexed { index, file ->
                NotePageSummary("imp$index", file.name.substringBeforeLast('.'), null, position = index - files.size, createdAt = "2026-11-20T00:00:0${index}Z", groupId = groupId)
            }.also { pages.addAll(0, it) }
        }
        override fun noteEmbedUrl(pageId: String, lang: String?, model: String?, reasoning: String?, theme: String?, reveal: String?) =
            "https://example.test/note-embed?page=$pageId&lang=$lang"
    }

    private fun markdownFile(name: String, text: String = "# $name", size: Long? = text.toByteArray().size.toLong()) = ImportCandidate(name, size) { text }

    private fun TestScope.notesVm(backend: FakeNotes = FakeNotes(), prefs: NotesPrefs = MemoryPrefs()): NotesViewModel {
        val vm = NotesViewModel(backend, prefs)
        vm.setWorkspace(Workspace.Notes)
        advanceUntilIdle()
        return vm
    }

    @Test
    fun `switching to notes loads pages and groups and splits loose notes`() = runTest(dispatcher) {
        val vm = notesVm()
        val state = vm.state.value
        assertEquals(Workspace.Notes, state.workspace)
        assertTrue(state.loaded)
        assertEquals(listOf("a"), state.members("g1").map { it.id })
        assertEquals(listOf("b"), state.loosePages.map { it.id })
    }

    @Test
    fun `preloading reads the list once before the workspace is opened`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = NotesViewModel(backend, MemoryPrefs())
        vm.preloadList()
        vm.preloadList()
        advanceUntilIdle()
        assertEquals(listOf("notes"), backend.calls)
        assertTrue(vm.state.value.loaded)
        assertEquals(Workspace.Chat, vm.state.value.workspace)

        // 已经读到了就不再读。
        vm.preloadList()
        advanceUntilIdle()
        assertEquals(listOf("notes"), backend.calls)
    }

    @Test
    fun `notes in a project that no longer exists count as loose`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        assertEquals(listOf("a", "b"), vm.state.value.loosePages(emptySet()).map { it.id })
    }

    @Test
    fun `workspace load phase waits for projects and refresh notifies projects`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        assertEquals(
            WorkspaceLoadPhase.Loading,
            vm.state.value.workspaceLoadPhase(emptyList(), projectsLoaded = false, projectsFailed = false),
        )
        assertEquals(
            WorkspaceLoadPhase.Error,
            vm.state.value.workspaceLoadPhase(emptyList(), projectsLoaded = false, projectsFailed = true),
        )
        assertEquals(
            WorkspaceLoadPhase.Ready,
            vm.state.value.workspaceLoadPhase(emptyList(), projectsLoaded = true, projectsFailed = false),
        )
        assertEquals(
            WorkspaceLoadPhase.Empty,
            NotesUiState(workspace = Workspace.Notes, loaded = true)
                .workspaceLoadPhase(emptyList(), projectsLoaded = true, projectsFailed = false),
        )

        var ensureCalls = 0
        vm.onEnsureWorkspaceProjects = { ensureCalls++ }
        vm.refresh()
        advanceUntilIdle()
        assertEquals(1, ensureCalls)
    }

    @Test
    fun `load failure keeps the server message`() = runTest(dispatcher) {
        val backend = FakeNotes().apply { failNext = ApiException(503, "Database is unavailable.") }
        val vm = notesVm(backend)
        assertEquals(NotesError(NotesError.Kind.Load, "Database is unavailable."), vm.state.value.error)
        assertFalse(vm.state.value.loaded)
    }

    @Test
    fun `network failure falls back to the web copy`() = runTest(dispatcher) {
        val backend = FakeNotes().apply { failNext = IOException("timeout") }
        val vm = notesVm(backend)
        assertEquals(NotesError(NotesError.Kind.Load, null), vm.state.value.error)
    }

    @Test
    fun `creating a note opens it`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.createNote()
        advanceUntilIdle()
        assertEquals("new", vm.state.value.open?.id)
        assertEquals("new", vm.state.value.pages.first().id)
        assertFalse(vm.state.value.busy)
    }

    // 工作区的分区（#168，网页 workspaceSections）。
    @Test
    fun `pages outside projects are split into sections by kind once those kinds can be created`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            pages.add(NotePageSummary("w", "Board", null, createdAt = "2026-11-13T00:00:00Z", kind = PageKind.Whiteboard))
            pages.add(NotePageSummary("s", "Deck", null, createdAt = "2026-11-12T00:00:00Z", kind = PageKind.Slides))
            pages.add(NotePageSummary("child", "Sub board", null, createdAt = "2026-11-11T00:00:00Z", parentId = "b", kind = PageKind.Whiteboard))
        }
        val vm = notesVm(backend)
        // 开关关着：只有笔记的分区，白板和幻灯片的页面也放在里面（不会看不到）。
        assertEquals(listOf(PageKind.Note), vm.state.value.kinds)
        assertEquals(listOf(listOf("b", "w", "s")), vm.state.value.sections.map { section -> section.roots.map { it.id } })
        enableCanvasKinds()
        val sections = vm.state.value.sections
        assertEquals(listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides), sections.map { it.kind })
        // 子页面跟着父页面（不在自己类型的分区里），数量含子页面；项目里的页面不在分区里。
        assertEquals(listOf(listOf("b"), listOf("w"), listOf("s")), sections.map { section -> section.roots.map { it.id } })
        assertEquals(listOf(2, 1, 1), sections.map { it.count })
        assertEquals(PageKind.Whiteboard, vm.state.value.sectionKindOf(backend.pages.first { it.id == "child" }))
    }

    @Test
    fun `home type filter narrows create cards, Import Markdown and recent pages to the selected kind`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            pages.clear()
            pages.add(NotePageSummary("n1", "Note 1", null, updatedAt = "2026-11-28T01:00:00Z", kind = PageKind.Note))
            pages.add(NotePageSummary("w1", "Board 1", null, updatedAt = "2026-11-28T03:00:00Z", kind = PageKind.Whiteboard))
            pages.add(NotePageSummary("n2", "Note 2", null, updatedAt = "2026-11-28T02:00:00Z", kind = PageKind.Note))
        }
        enableCanvasKinds()
        val vm = notesVm(backend)
        val state = vm.state.value
        assertEquals(listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides), state.createKindsFor(null))
        assertEquals(listOf(PageKind.Note), state.createKindsFor(PageKind.Note))
        assertEquals(listOf(PageKind.Whiteboard), state.createKindsFor(PageKind.Whiteboard))
        assertEquals(listOf(PageKind.Slides), state.createKindsFor(PageKind.Slides))

        assertEquals(PageKind.Note, state.quickCreateKindFor(null))
        assertEquals(PageKind.Note, state.quickCreateKindFor(PageKind.Note))
        assertEquals(PageKind.Whiteboard, state.quickCreateKindFor(PageKind.Whiteboard))
        assertEquals(PageKind.Slides, state.quickCreateKindFor(PageKind.Slides))

        assertTrue(state.showsImportMarkdownFor(null))
        assertTrue(state.showsImportMarkdownFor(PageKind.Note))
        assertFalse(state.showsImportMarkdownFor(PageKind.Whiteboard))
        assertFalse(state.showsImportMarkdownFor(PageKind.Slides))

        assertFalse(state.showsImportPowerPointFor(null))
        assertFalse(state.showsImportPowerPointFor(PageKind.Note))
        assertFalse(state.showsImportPowerPointFor(PageKind.Whiteboard))
        assertTrue(state.showsImportPowerPointFor(PageKind.Slides))

        val allKinds = listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides)
        assertEquals(PageKind.Slides, resolveAiEntryKind(allKinds, null, PageKind.Slides))
        assertEquals(PageKind.Whiteboard, resolveAiEntryKind(allKinds, PageKind.Whiteboard, PageKind.Slides))
        assertEquals(PageKind.Slides, resolveAiEntryKind(allKinds, null, PageKind.Slides))
        assertFalse(aiEntryKindLocked(allKinds, null))
        assertTrue(aiEntryKindLocked(allKinds, PageKind.Whiteboard))
        assertTrue(aiEntryKindLocked(listOf(PageKind.Note), null))

        assertEquals(listOf("w1", "n2", "n1"), state.recentPages(null).map { it.id })
        assertEquals(listOf("n2", "n1"), state.recentPages(PageKind.Note).map { it.id })
        assertEquals(listOf("w1"), state.recentPages(PageKind.Whiteboard).map { it.id })
        assertEquals(emptyList<String>(), state.recentPages(PageKind.Slides).map { it.id })
    }

    @Test
    fun `new pages of any kind go into the chosen project or section, which opens if it was folded`() = runTest(dispatcher) {
        enableCanvasKinds()
        val prefs = MemoryPrefs().apply { collapsedGroups = setOf("g1"); collapsedSections = setOf("slides") }
        val backend = FakeNotes()
        val vm = notesVm(backend, prefs)
        assertEquals(setOf(PageKind.Slides), vm.state.value.collapsedSections)
        vm.createNote(kind = PageKind.Whiteboard, groupId = "g1")
        advanceUntilIdle()
        assertEquals("create:whiteboard@g1", backend.calls.last())
        assertEquals("g1", vm.state.value.pages.first { it.id == "new" }.groupId)
        assertFalse("g1" in vm.state.value.collapsed)
        vm.createNote(kind = PageKind.Slides)
        advanceUntilIdle()
        assertEquals("create:slides", backend.calls.last())
        assertTrue(vm.state.value.collapsedSections.isEmpty())
        assertTrue(prefs.collapsedSections.isEmpty())
        // 子页面的项目随父页面，不发 groupId。
        vm.createNote("b", PageKind.Slides, groupId = "g1")
        advanceUntilIdle()
        assertEquals("create:b:slides", backend.calls.last())
    }

    @Test
    fun `sections fold and the choice is kept on the device`() = runTest(dispatcher) {
        val prefs = MemoryPrefs()
        val vm = notesVm(prefs = prefs)
        vm.toggleSection(PageKind.Note)
        assertEquals(setOf(PageKind.Note), vm.state.value.collapsedSections)
        assertEquals(setOf("note"), prefs.collapsedSections)
        vm.toggleSection(PageKind.Note)
        assertTrue(vm.state.value.collapsedSections.isEmpty())
        // 换身份（登录 / 退出）时折叠状态是这台设备的，保留（和项目的折叠一样）。
        vm.toggleSection(PageKind.Slides)
        vm.onIdentityChanged()
        assertEquals(setOf(PageKind.Slides), vm.state.value.collapsedSections)
    }

    @Test
    fun `leaving a note waits for the editor to save`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        var flushes = 0
        vm.flushEditor = { flushes++; FlushResult(true) }
        vm.closeNote()
        advanceUntilIdle()
        assertEquals(1, flushes)
        assertNull(vm.state.value.open)
    }

    @Test
    fun `an unsaved draft keeps the note open and shows the notice`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        vm.openNote("b")
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)
        assertEquals(NotesError.Kind.UnsavedDraft, vm.state.value.notice?.kind)

        vm.setWorkspace(Workspace.Chat)
        advanceUntilIdle()
        assertEquals(Workspace.Notes, vm.state.value.workspace)

        vm.flushEditor = { throw IOException("webview gone") }
        vm.closeNote()
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)
    }

    @Test
    fun `switching to chat after saving closes the note`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("b")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(true) }
        vm.setWorkspace(Workspace.Chat)
        advanceUntilIdle()
        assertEquals(Workspace.Chat, vm.state.value.workspace)
        assertNull(vm.state.value.open)
    }

    @Test
    fun `setWorkspace runs its continuation only after actually switching`() = runTest(dispatcher) {
        val vm = notesVm()
        var ran = 0
        // 已在目标工作区：立即执行。
        vm.setWorkspace(vm.state.value.workspace) { ran++ }
        assertEquals(1, ran)

        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        vm.setWorkspace(Workspace.Chat) { ran++ }
        advanceUntilIdle()
        assertEquals(Workspace.Notes, vm.state.value.workspace)
        assertEquals(1, ran)

        vm.flushEditor = { FlushResult(true) }
        vm.setWorkspace(Workspace.Chat) { ran++ }
        advanceUntilIdle()
        assertEquals(Workspace.Chat, vm.state.value.workspace)
        assertEquals(2, ran)
    }

    @Test
    fun `openWorkspaceFromSidebar switches from chat and returns to home from an open note`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.setWorkspace(Workspace.Chat)
        advanceUntilIdle()
        assertEquals(Workspace.Chat, vm.state.value.workspace)

        vm.openWorkspaceFromSidebar()
        advanceUntilIdle()
        assertEquals(Workspace.Notes, vm.state.value.workspace)
        assertNull(vm.state.value.open)

        vm.openNote("a")
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)

        vm.flushEditor = { FlushResult(false) }
        vm.openWorkspaceFromSidebar()
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)
        assertEquals(NotesError.Kind.UnsavedDraft, vm.state.value.notice?.kind)

        vm.flushEditor = { FlushResult(true) }
        vm.openWorkspaceFromSidebar()
        advanceUntilIdle()
        assertEquals(Workspace.Notes, vm.state.value.workspace)
        assertNull(vm.state.value.open)
    }

    @Test
    fun `editor meta updates the open note and the list live`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("b")
        advanceUntilIdle()
        vm.onEditorMeta("b", "動詞", "📘")
        vm.onEditorSaveState("b", "saving")
        assertEquals(OpenNote("b", "動詞", "📘"), vm.state.value.open)
        assertEquals("動詞", vm.state.value.pages.first { it.id == "b" }.title)
        assertEquals("saving", vm.state.value.saveState)

        // 别的笔记发来的状态不算。
        vm.onEditorSaveState("a", "error")
        assertEquals("saving", vm.state.value.saveState)
    }

    @Test
    fun `the open page takes its kind from the list, a search result or the editor`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            pages.add(NotePageSummary("w", "Board", null, createdAt = "2026-11-13T00:00:00Z", kind = PageKind.Whiteboard))
        }
        val vm = notesVm(backend)
        vm.flushEditor = { FlushResult(true) }
        vm.openNote("w")
        advanceUntilIdle()
        assertEquals(OpenNote("w", "Board", null, kind = PageKind.Whiteboard), vm.state.value.open)

        // 列表里没有（检索结果，列表可能还没读过）：用结果带的类型。
        vm.openNote("s", "Deck", null, PageKind.Slides)
        advanceUntilIdle()
        assertEquals(OpenNote("s", "Deck", null, kind = PageKind.Slides), vm.state.value.open)
        // 网页的 ready 不带类型（旧网页）时保留已知的；带着时以它为准。
        vm.onEditorReady("s", "s", "Deck", null)
        assertEquals(PageKind.Slides, vm.state.value.open?.kind)
        vm.onEditorReady("s", "s", "Deck", null, PageKind.Whiteboard)
        assertEquals(PageKind.Whiteboard, vm.state.value.open?.kind)

        // 复制白板：打开的复制件也是白板。
        vm.openNote("w")
        advanceUntilIdle()
        vm.duplicate("w")
        advanceUntilIdle()
        assertEquals(OpenNote("copy", "Copy (1)", null, kind = PageKind.Whiteboard), vm.state.value.open)
    }

    @Test
    fun `a page opened from a search hit carries the hit's block for the editor's first load`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            pages.add(NotePageSummary("w", "Board", null, createdAt = "2026-11-13T00:00:00Z", kind = PageKind.Whiteboard))
        }
        val vm = notesVm(backend)
        vm.flushEditor = { FlushResult(true) }
        // 列表里有的：类型等取列表的，命中的元素跟着。
        vm.openNote("w", "Board", null, PageKind.Whiteboard, reveal = "el-1")
        advanceUntilIdle()
        assertEquals(OpenNote("w", "Board", null, kind = PageKind.Whiteboard, reveal = "el-1"), vm.state.value.open)
        // 列表里没有的（列表还没读过）也一样；冲突后换成副本时保留（只在第一次加载时用）。
        vm.openNote("s", "Deck", null, PageKind.Slides, reveal = "slide-2")
        advanceUntilIdle()
        assertEquals("slide-2", vm.state.value.open?.reveal)
        vm.onEditorReady("s", "s-copy", "Deck (1)", null)
        assertEquals("slide-2", vm.state.value.open?.reveal)
        // 列表、链接打开时没有。
        vm.openNote("a")
        advanceUntilIdle()
        assertNull(vm.state.value.open?.reveal)
        // 已经开着的那一篇不重新加载，OpenNote.reveal 也不换（改由开着的编辑器就地跳，见下一条）。
        vm.openNote("a", "Cell structure", "🧬", reveal = "b9")
        advanceUntilIdle()
        assertNull(vm.state.value.open?.reveal)
    }

    @Test
    fun `a search hit on the page already open jumps there in the editor, another page opens with the hit in its url`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.flushEditor = { FlushResult(true) }
        val revealed = mutableListOf<String>()
        vm.revealInEditor = { revealed += it }
        vm.openNote("a")
        advanceUntilIdle()
        val open = vm.state.value.open!!

        // 同一篇：不重新打开（OpenNote 不变，WebView 不重新加载），交给开着的编辑器跳过去。
        var flushes = 0
        vm.flushEditor = { flushes++; FlushResult(true) }
        vm.openNote("a", "Cell structure", "🧬", reveal = "b9")
        advanceUntilIdle()
        assertEquals(listOf("b9"), revealed)
        assertTrue(open === vm.state.value.open)
        assertEquals(0, flushes)
        // 只命中标题（没有块）时不跳。
        vm.openNote("a", "Cell structure", "🧬")
        vm.openNote("a", "Cell structure", "🧬", reveal = " ")
        assertEquals(listOf("b9"), revealed)

        // 别的一篇：照常（先保存再）打开，命中的块放进 OpenNote.reveal，第一次加载的地址带上它；不经过就地跳。
        vm.openNote("b", "Japanese verbs", null, reveal = "c3")
        advanceUntilIdle()
        assertEquals(1, flushes)
        val opened = vm.state.value.open!!
        assertEquals(OpenNote("b", "Japanese verbs", null, reveal = "c3"), opened)
        assertEquals(listOf("b9"), revealed)
        val api = com.kakumine.notefable.data.NoteFableApi("https://example.test", okhttp3.CookieJar.NO_COOKIES)
        assertEquals("https://example.test/note-embed?page=b&lang=ja&reveal=c3", api.noteEmbedUrl(opened.id, "ja", reveal = loadReveal(opened, generation = 0)))
        // 渲染进程崩溃后重新加载时不带。
        assertEquals("https://example.test/note-embed?page=b&lang=ja", api.noteEmbedUrl(opened.id, "ja", reveal = loadReveal(opened, generation = 1)))

        // 编辑器关掉后（界面把 hook 清掉）再开同一篇的命中块：没有编辑器可跳，什么也不做。
        vm.revealInEditor = null
        vm.openNote("b", "Japanese verbs", null, reveal = "c4")
        assertEquals(listOf("b9"), revealed)
    }

    @Test
    fun `the ready message corrects the kind of the list entry too, and a stale editor changes nothing`() = runTest(dispatcher) {
        // 旧服务端没返回类型的列表（仍是 Note）也按网页 ready 带来的类型改正；别的编辑器的 ready 不改。
        val backend = FakeNotes().apply { pages.add(NotePageSummary("w", "Board", null, createdAt = "2026-11-13T00:00:00Z")) }
        val vm = notesVm(backend)
        vm.flushEditor = { FlushResult(true) }
        vm.openNote("w")
        advanceUntilIdle()
        vm.onEditorReady("other", "w", "Board", null, PageKind.Whiteboard)
        assertEquals(PageKind.Note, vm.state.value.open?.kind)
        assertEquals(PageKind.Note, vm.state.value.pages.single { it.id == "w" }.kind)
        vm.onEditorReady("w", "w", "Board", null, PageKind.Whiteboard)
        assertEquals(PageKind.Whiteboard, vm.state.value.open?.kind)
        assertEquals(PageKind.Whiteboard, vm.state.value.pages.single { it.id == "w" }.kind)
    }

    @Test
    fun `a page opened from a link keeps its kind, and a conflict copy keeps it or takes the editor's`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            pages.add(NotePageSummary("s", "Deck", null, createdAt = "2026-11-13T00:00:00Z", kind = PageKind.Slides))
            pages.add(NotePageSummary("old", "Board", null, createdAt = "2026-11-13T00:00:00Z"))
        }
        val vm = notesVm(backend)
        vm.flushEditor = { FlushResult(true) }
        // 点回答里的页面链接打开幻灯片：类型取列表的。
        vm.openNoteFromLink("s")
        advanceUntilIdle()
        assertEquals(OpenNote("s", "Deck", null, kind = PageKind.Slides), vm.state.value.open)
        // 冲突后网页把内容另存成新页面（ready 的 id 变了）：旧网页不带类型时保留打开时的类型。
        vm.onEditorReady("s", "s-copy", "Deck (1)", null)
        assertEquals(OpenNote("s-copy", "Deck (1)", null, editor = "s", kind = PageKind.Slides), vm.state.value.open)
        advanceUntilIdle()
        // 带类型时以网页的为准（列表是旧服务端读的、仍是笔记时也一样）。
        vm.openNote("old")
        advanceUntilIdle()
        vm.onEditorReady("old", "old-copy", "Board (1)", null, PageKind.Whiteboard)
        assertEquals(OpenNote("old-copy", "Board (1)", null, editor = "old", kind = PageKind.Whiteboard), vm.state.value.open)
    }

    @Test
    fun `a missing saved answer link is cleared only after a successful lookup`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val missing = mutableSetOf<String>()
        vm.onAnswerPageAvailability = { ids, available -> if (!available) missing.addAll(ids) }
        backend.failNext = IOException("offline")
        vm.openNoteFromLink("offline")
        advanceUntilIdle()
        assertTrue(missing.isEmpty())
        vm.openNoteFromLink("gone")
        advanceUntilIdle()
        assertEquals(setOf("gone"), missing)
        vm.onPagesTrashed(listOf("a"))
        assertTrue("a" in missing)
    }

    @Test
    fun `missing page closes the editor without flushing and refreshes`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { error("must not flush a missing page") }
        backend.calls.clear()
        vm.onEditorMissing("a")
        advanceUntilIdle()
        assertNull(vm.state.value.open)
        assertEquals(listOf("notes"), backend.calls)
    }

    @Test
    fun `pages trashed elsewhere leave the list and close the open one without saving`() = runTest(dispatcher) {
        val backend = FakeNotes()
        backend.pages.add(NotePageSummary("c", "Mitosis", null, groupId = "g1", parentId = "a", createdAt = "2026-11-14T00:00:02Z"))
        val vm = notesVm(backend)
        vm.openNote("c")
        advanceUntilIdle()
        vm.flushEditor = { error("must not save a page that is already in the trash") }
        // 撤销 AI 新建的页面：服务端把它和子页面移进了回收站（网页 notefable:pages-trashed）。
        vm.onPagesTrashed(listOf("a", "c"))
        assertNull(vm.state.value.open)
        assertEquals(listOf("b"), vm.state.value.pages.map { it.id })
        // 没开着的页面只从列表里去掉；空的不做任何事。
        vm.openNote("b")
        advanceUntilIdle()
        vm.onPagesTrashed(emptyList())
        vm.onPagesTrashed(listOf("zzz"))
        assertEquals("b", vm.state.value.open?.id)
        assertEquals(listOf("b"), vm.state.value.pages.map { it.id })
    }

    @Test
    fun `trashing the open note saves it first and refuses when it cannot`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        assertFalse(vm.trashNote("a"))
        assertEquals(NotesError.Kind.TrashUnsaved, vm.state.value.error?.kind)
        assertFalse("trash:a" in backend.calls)

        vm.flushEditor = { FlushResult(true) }
        assertTrue(vm.trashNote("a"))
        assertNull(vm.state.value.open)
        assertEquals(listOf("b"), vm.state.value.pages.map { it.id })
    }

    @Test
    fun `moving notes and detaching a deleted project update the list and report failures`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)

        assertTrue(vm.moveNote("b", "g2"))
        assertEquals(listOf("b"), vm.state.value.members("g2").map { it.id })

        backend.failNext = ApiException(400, "Could not move page.")
        assertFalse(vm.moveNote("b", "g1"))
        assertEquals("Could not move page.", vm.state.value.groupError?.detail)
        assertEquals(listOf("b"), vm.state.value.members("g2").map { it.id })

        vm.onProjectDeleted("g1")
        assertNull(vm.state.value.pages.first { it.id == "a" }.resolvedProjectId)
        assertNull(vm.state.value.pages.first { it.id == "a" }.groupId)
    }

    @Test
    fun `collapsed groups are remembered`() = runTest(dispatcher) {
        val prefs = MemoryPrefs()
        val vm = notesVm(prefs = prefs)
        vm.toggleGroup("g1")
        assertEquals(setOf("g1"), prefs.collapsedGroups)
        assertEquals(setOf("g1"), NotesViewModel(FakeNotes(), prefs).state.value.collapsed)
        vm.toggleGroup("g1")
        assertTrue(prefs.collapsedGroups.isEmpty())
    }

    @Test
    fun `trash restore, delete forever and empty use the server contract`() = runTest(dispatcher) {
        val backend = FakeNotes().apply {
            trashed.add(0, NoteTrashItem("t2", "Newer", null, "2026-11-14T05:00:00Z", "2026-12-14T05:00:00Z"))
        }
        val vm = notesVm(backend)
        vm.openTrash()
        advanceUntilIdle()
        assertEquals(listOf("t2", "t"), vm.state.value.trash?.items?.map { it.id })

        vm.restore("t")
        advanceUntilIdle()
        assertEquals(listOf("t2"), vm.state.value.trash?.items?.map { it.id })
        assertTrue(vm.state.value.pages.any { it.id == "t" })

        vm.confirmDeleteForever("t2")
        vm.deleteForever("t2")
        advanceUntilIdle()
        assertNull(vm.state.value.trash?.confirmId)
        assertEquals(emptyList<NoteTrashItem>(), vm.state.value.trash?.items)

        vm.closeTrash()
        vm.openTrash()
        advanceUntilIdle()
        vm.emptyTrash()
        advanceUntilIdle()
        assertTrue("empty:2026-11-14T05:00:00Z" in backend.calls)
        assertEquals(emptyList<NoteTrashItem>(), vm.state.value.trash?.items)
    }

    @Test
    fun `trash load failure can be retried`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        backend.failNext = IOException("offline")
        vm.openTrash()
        advanceUntilIdle()
        assertEquals(NotesError.Kind.TrashLoad, vm.state.value.trash?.loadError?.kind)
        vm.loadTrash()
        advanceUntilIdle()
        assertNull(vm.state.value.trash?.loadError)
        assertEquals(1, vm.state.value.trash?.items?.size)
    }

    @Test
    fun `a kept draft lets the user leave on the second try but a conflict does not`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false, draftKept = true) }
        vm.setWorkspace(Workspace.Chat)
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)
        assertEquals(NotesError.Kind.UnsavedDraft, vm.state.value.notice?.kind)
        vm.setWorkspace(Workspace.Chat)
        advanceUntilIdle()
        assertEquals(Workspace.Chat, vm.state.value.workspace)
        assertNull(vm.state.value.open)

        vm.setWorkspace(Workspace.Notes)
        advanceUntilIdle()
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        vm.closeNote()
        advanceUntilIdle()
        vm.closeNote()
        advanceUntilIdle()
        assertEquals("a", vm.state.value.open?.id)
    }

    @Test
    fun `leaving goes ahead when the editor closed itself while saving`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { vm.onEditorMissing("a"); FlushResult(false) }
        vm.openNote("b")
        advanceUntilIdle()
        assertEquals("b", vm.state.value.open?.id)
    }

    @Test
    fun `ready with another page id follows the saved copy without touching the original`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        val originalTitle = vm.state.value.pages.first { it.id == "a" }.title
        backend.pages.add(NotePageSummary("copy", "A (copy)", null, createdAt = "2026-11-16T00:00:00Z"))
        vm.onEditorReady("a", "copy", "A (copy)", null)
        assertEquals(OpenNote("copy", "A (copy)", null, editor = "a"), vm.state.value.open)
        assertEquals(originalTitle, vm.state.value.pages.first { it.id == "a" }.title)

        // 之后同一个编辑器发来的消息都算到副本上。
        vm.onEditorMeta("a", "Renamed copy", null)
        vm.onEditorSaveState("a", "saved")
        advanceUntilIdle()
        assertEquals("Renamed copy", vm.state.value.open?.title)
        assertEquals(originalTitle, vm.state.value.pages.first { it.id == "a" }.title)
        assertTrue(vm.state.value.pages.any { it.id == "copy" })
        assertEquals("saved", vm.state.value.saveState)

        // 打开原来那篇不再被当成"已经开着"，而且换一个 editor：编辑器（按 editor 区分）会重新加载原来那篇，不再显示副本。
        vm.flushEditor = { FlushResult(true) }
        vm.openNote("a", reveal = "b-1")
        advanceUntilIdle()
        val reopened = vm.state.value.open!!
        assertEquals(OpenNote("a", originalTitle, vm.state.value.pages.first { it.id == "a" }.icon, editor = reopened.editor, reveal = "b-1"), reopened)
        assertNotEquals("a", reopened.editor)
    }

    @Test
    fun `identity change saves the open note first and drops a pending navigation`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        var flushes = 0
        vm.flushEditor = { flushes++; FlushResult(true) }
        vm.flushBeforeIdentityChange()
        assertEquals(1, flushes)

        val gate = kotlinx.coroutines.CompletableDeferred<FlushResult>()
        vm.flushEditor = { gate.await() }
        vm.openNote("b")
        runCurrent()
        vm.onIdentityChanged()
        gate.complete(FlushResult(true))
        advanceUntilIdle()
        assertNull(vm.state.value.open)
    }

    @Test
    fun `identity change clears the open note and reloads`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        backend.pages.clear()
        vm.onIdentityChanged()
        advanceUntilIdle()
        assertNull(vm.state.value.open)
        assertTrue(vm.state.value.pages.isEmpty())
        assertEquals(Workspace.Notes, vm.state.value.workspace)
    }

    @Test
    fun `a trash restore that finishes after an identity change is dropped`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openTrash()
        advanceUntilIdle()
        backend.holds["restore"] = CompletableDeferred()
        vm.restore("t")
        runCurrent()
        assertTrue(vm.state.value.trash!!.busy)

        vm.onIdentityChanged()
        advanceUntilIdle()
        assertNull(vm.state.value.trash)
        assertFalse(vm.state.value.pages.any { it.id == "t" })
    }

    @Test
    fun `a page move under the old identity is not applied to the new one`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val gate = CompletableDeferred<Unit>()
        backend.holds["move"] = gate
        val moved = async { vm.moveNote("b", "g1") }
        runCurrent()

        vm.onIdentityChanged()
        advanceUntilIdle()
        gate.complete(Unit)
        advanceUntilIdle()

        assertFalse(moved.await())
        assertNull(vm.state.value.groupError)
    }

    @Test
    fun `a refresh that started before a new note was created reads the list again`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val gate = CompletableDeferred<Unit>()
        backend.holds["notes"] = gate
        vm.refresh()
        runCurrent()

        vm.createNote()
        advanceUntilIdle()
        assertEquals("new", vm.state.value.open?.id)

        gate.complete(Unit)
        advanceUntilIdle()
        assertTrue(vm.state.value.pages.any { it.id == "new" })
        assertEquals(3, backend.calls.count { it == "notes" })
    }

    @Test
    fun `a refresh without mutations in between is used as is`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.refresh()
        advanceUntilIdle()
        assertEquals(2, backend.calls.count { it == "notes" })
    }

    @Test
    fun `reorder applies the server order and moves the dragged note into the target project`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.reorder(ReorderMove("b", "a", after = false))
        assertTrue(vm.state.value.reorderBusy)
        assertTrue("b" in vm.state.value.moveBusy)
        advanceUntilIdle()
        val state = vm.state.value
        assertEquals(listOf("b", "a"), state.pages.map { it.id })
        assertEquals("g1", state.pages.first { it.id == "b" }.groupId)
        assertEquals(listOf("b", "a"), state.members("g1").map { it.id })
        assertFalse(state.reorderBusy)
        assertTrue(state.moveBusy.isEmpty())
        assertNull(state.reorderError)
        assertTrue("reorder:b:a:false" in backend.calls)
    }

    @Test
    fun `a second reorder while one is running asks to wait`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val gate = CompletableDeferred<Unit>()
        backend.holds["reorder"] = gate
        vm.reorder(ReorderMove("b", "a", after = false))
        runCurrent()
        vm.reorder(ReorderMove("a", "b", after = true))
        assertEquals(ReorderFailure("a", wait = true), vm.state.value.reorderError)
        assertEquals(1, backend.calls.count { it.startsWith("reorder:") })
        gate.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.state.value.reorderBusy)
    }

    @Test
    fun `failed reorder keeps the list and shows the server message on that row`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val before = vm.state.value.pages
        backend.failNext = ApiException(404, "Item not found.")
        vm.reorder(ReorderMove("b", "a", after = false))
        advanceUntilIdle()
        assertEquals(before, vm.state.value.pages)
        assertEquals(ReorderFailure("b", "Item not found."), vm.state.value.reorderError)
        vm.dismissReorderError()
        assertNull(vm.state.value.reorderError)
    }

    @Test
    fun `network failure while reordering uses the generic message`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        backend.failNext = IOException("offline")
        vm.reorder(ReorderMove("b", "a", after = true))
        advanceUntilIdle()
        assertEquals(ReorderFailure("b"), vm.state.value.reorderError)
    }

    @Test
    fun `dropping on a project moves the note and expands a collapsed project`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val prefs = MemoryPrefs().apply { collapsedGroups = setOf("g1") }
        val vm = notesVm(backend, prefs)
        vm.dropIntoGroup("b", "g1")
        advanceUntilIdle()
        assertEquals("g1", vm.state.value.pages.first { it.id == "b" }.groupId)
        assertFalse("g1" in vm.state.value.collapsed)
        assertTrue("move:b:g1" in backend.calls)
        // 已经在那个项目里：不发请求。
        vm.dropIntoGroup("b", "g1")
        advanceUntilIdle()
        assertEquals(1, backend.calls.count { it == "move:b:g1" })
        // 拖到 Notes 标签上：移出项目。
        vm.dropIntoGroup("a", null)
        advanceUntilIdle()
        assertNull(vm.state.value.pages.first { it.id == "a" }.groupId)
    }

    @Test
    fun `failed drop into a project leaves the note where it was`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        backend.failNext = IOException("offline")
        vm.dropIntoGroup("b", "g1")
        advanceUntilIdle()
        assertNull(vm.state.value.pages.first { it.id == "b" }.groupId)
        assertEquals(ReorderFailure("b"), vm.state.value.reorderError)
        assertTrue(vm.state.value.moveBusy.isEmpty())
    }

    @Test
    fun `apply order sorts like the web and only moves the dragged note between projects`() {
        val pages = listOf(
            NotePageSummary("x", position = 1, groupId = "g", createdAt = "2026-01-01"),
            NotePageSummary("y", position = 2, createdAt = "2026-01-02"),
            NotePageSummary("z", position = 3, groupId = "g", createdAt = "2026-01-03"),
        )
        val sorted = NotesViewModel.applyOrder(
            pages,
            listOf(
                com.kakumine.notefable.data.NoteOrderUpdate("z", 1, null, movedGroup = true),
                com.kakumine.notefable.data.NoteOrderUpdate("x", 2),
                com.kakumine.notefable.data.NoteOrderUpdate("y", 3),
            ),
        )
        assertEquals(listOf("z", "x", "y"), sorted.map { it.id })
        assertNull(sorted[0].groupId)
        assertEquals("g", sorted[1].groupId)
    }

    @Test
    fun `sub-pages show under their parent, count in the project and go to the trash with it`() = runTest(dispatcher) {
        val backend = FakeNotes()
        backend.pages.add(NotePageSummary("c", "Mitosis", null, groupId = "g1", parentId = "a", createdAt = "2026-11-14T00:00:02Z"))
        val vm = notesVm(backend)
        val state = vm.state.value
        assertEquals(listOf("a"), state.members("g1").map { it.id })
        assertEquals(2, state.memberCount("g1"))
        assertEquals(listOf("c"), state.children("a").map { it.id })
        assertEquals(listOf("a"), state.ancestors("c").map { it.id })
        assertEquals(setOf("c"), state.descendants("a"))
        vm.flushEditor = { FlushResult(true) }
        assertTrue(vm.trashNote("a"))
        assertEquals(listOf("b"), vm.state.value.pages.map { it.id })
    }

    @Test
    fun `a page inside another is created under it and the parent is expanded and remembered`() = runTest(dispatcher) {
        val prefs = MemoryPrefs()
        val vm = notesVm(prefs = prefs)
        vm.createNote("a")
        advanceUntilIdle()
        val page = vm.state.value.pages.first { it.id == "new" }
        assertEquals("a", page.parentId)
        assertEquals("g1", page.groupId)
        assertEquals("new", vm.state.value.open?.id)
        assertTrue("a" in vm.state.value.expanded)
        assertEquals(setOf("a"), prefs.expandedPages)
    }

    @Test
    fun `moving into a project detaches the page and moves its sub-pages`() = runTest(dispatcher) {
        val backend = FakeNotes()
        backend.pages.add(NotePageSummary("c", "Mitosis", null, groupId = "g1", parentId = "a"))
        backend.pages.add(NotePageSummary("d", "Meiosis", null, groupId = "g1", parentId = "c"))
        val vm = notesVm(backend)
        assertTrue(vm.moveNote("c", null))
        val pages = vm.state.value.pages.associateBy { it.id }
        assertNull(pages.getValue("c").parentId)
        assertNull(pages.getValue("c").groupId)
        assertNull(pages.getValue("d").groupId)
        assertEquals("c", pages.getValue("d").parentId)
    }

    @Test
    fun `moving into a page follows the parent's project`() = runTest(dispatcher) {
        val vm = notesVm()
        assertTrue(vm.moveToPage("b", "a"))
        val b = vm.state.value.pages.first { it.id == "b" }
        assertEquals("a", b.parentId)
        assertEquals("g1", b.groupId)
        assertTrue("a" in vm.state.value.expanded)
    }

    @Test
    fun `settings and favorites update the list and reach the open editor`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        val pushed = mutableListOf<NotePageSummary>()
        vm.pushPageSettings = { pushed += it }
        vm.flushEditor = { FlushResult(false) }
        assertFalse(vm.updateSettings("a", com.kakumine.notefable.data.NotePageSettings(locked = true)))
        assertEquals(NotesError.Kind.UnsavedDraft, vm.state.value.notice?.kind)
        vm.flushEditor = { FlushResult(true) }
        assertTrue(vm.updateSettings("a", com.kakumine.notefable.data.NotePageSettings(fullWidth = true, font = "mono", locked = true)))
        assertNull(vm.state.value.notice)
        assertTrue(vm.setFavorite("b", true))
        val pages = vm.state.value.pages.associateBy { it.id }
        assertTrue(pages.getValue("a").fullWidth)
        assertEquals("mono", pages.getValue("a").font)
        assertTrue(pages.getValue("a").locked)
        assertEquals(listOf("b"), vm.state.value.favorites.map { it.id })
        // 只把打开着的那篇交给编辑器。
        assertEquals(listOf("a"), pushed.map { it.id })
    }

    @Test
    fun `duplicating saves the open page first, adds the copy in the server's order and opens it`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        vm.duplicate("a")
        advanceUntilIdle()
        assertFalse("duplicate:a" in backend.calls)
        vm.flushEditor = { FlushResult(true) }
        vm.duplicate("a")
        advanceUntilIdle()
        assertEquals(listOf("a", "copy", "b"), vm.state.value.pages.map { it.id })
        assertEquals("copy", vm.state.value.open?.id)
    }

    @Test
    fun `reorder results can move a page under another parent`() {
        val pages = listOf(NotePageSummary("x", "X", null, position = 1), NotePageSummary("y", "Y", null, position = 2, parentId = "p"))
        val next = NotesViewModel.applyOrder(pages, listOf(
            com.kakumine.notefable.data.NoteOrderUpdate("x", 2, groupId = null, movedGroup = true, parentId = "p", movedParent = true),
            com.kakumine.notefable.data.NoteOrderUpdate("y", 1),
        ))
        assertEquals(listOf("y", "x"), next.map { it.id })
        assertEquals("p", next[1].parentId)
    }

    @Test
    fun `settings for one page are sent one at a time so a late answer cannot undo a newer choice`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val first = CompletableDeferred<Unit>()
        backend.holds["settings:serif"] = first
        val a = async { vm.updateSettings("a", com.kakumine.notefable.data.NotePageSettings(font = "serif")) }
        val b = async { vm.updateSettings("a", com.kakumine.notefable.data.NotePageSettings(font = "mono")) }
        runCurrent()
        // 第二个请求要等第一个回来才发。
        assertEquals(listOf("settings:a"), backend.calls.filter { it.startsWith("settings") })
        first.complete(Unit)
        a.await(); b.await()
        assertEquals("mono", vm.state.value.pages.first { it.id == "a" }.font)
        assertEquals(2, backend.calls.count { it == "settings:a" })
    }

    // ---- Markdown 导出 / 导入（网页 use-note-pages.ts 的 exportPage / importMarkdown） ----

    @Test
    fun `exporting saves the open page first and refuses while its draft cannot be saved`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(false) }
        assertNull(vm.exportNote("a"))
        assertFalse("export:a" in backend.calls)
        assertEquals(NotesError(NotesError.Kind.ExportUnsaved), vm.state.value.notice)

        var flushed = 0
        vm.flushEditor = { flushed++; FlushResult(true) }
        val exported = vm.exportNote("a")
        assertEquals(1, flushed)
        assertEquals(ExportedNote("Cell structure.md", "# Cell structure\n\nBody\n"), exported)
        assertNull(vm.state.value.notice)
        // 内容留给保存位置选择器：取走一次就没了，别的页面取不到。
        assertNull(vm.takeExport("b"))
        vm.exportNote("a")
        assertEquals("# Cell structure\n\nBody\n", vm.takeExport("a"))
        assertNull(vm.takeExport("a"))
    }

    @Test
    fun `exporting a page that is not open does not touch the editor and falls back to note md`() = runTest(dispatcher) {
        val backend = FakeNotes().apply { exported = ExportedNote("", "# Untitled\n") }
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { error("must not flush another page") }
        assertEquals("note.md", vm.exportNote("b")?.fileName)
        assertEquals(listOf("export:b"), backend.calls.filter { it.startsWith("export") })
    }

    @Test
    fun `a failed export shows the server's reason or the web sentence`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        backend.failNext = ApiException(404, "Note not found.")
        assertNull(vm.exportNote("a"))
        assertEquals(NotesError(NotesError.Kind.Export, "Note not found."), vm.state.value.notice)
        backend.failNext = IOException("offline")
        assertNull(vm.exportNote("a"))
        assertEquals(NotesError(NotesError.Kind.Export), vm.state.value.notice)
        // 写文件失败是同一句。读不到内容时重新读一次。
        vm.dismissNotice()
        vm.exportFailed()
        assertEquals(NotesError(NotesError.Kind.Export), vm.state.value.notice)
        assertEquals("kept", vm.exportedMarkdown("a", "kept"))
        assertEquals("# Cell structure\n\nBody\n", vm.exportedMarkdown("a", null))
    }

    @Test
    fun `importing adds the new notes to the list and opens the first one`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val wait = CompletableDeferred<Unit>()
        backend.holds["import"] = wait
        vm.importMarkdown(listOf(markdownFile("Plan.md", "# Plan\n\n- a"), markdownFile("ideas.TXT", "idea")))
        runCurrent()
        // 请求期间和新建一样禁用列表操作。
        assertTrue(vm.state.value.busy)
        wait.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf(ImportMarkdownFile("Plan.md", "# Plan\n\n- a"), ImportMarkdownFile("ideas.TXT", "idea")), backend.imported)
        assertFalse(vm.state.value.busy)
        assertNull(vm.state.value.error)
        assertEquals(listOf("imp0", "imp1", "a", "b"), vm.state.value.pages.map { it.id })
        assertEquals("imp0", vm.state.value.open?.id)
        assertEquals(Workspace.Notes, vm.state.value.workspace)
    }

    @Test
    fun `import limits are checked before anything is read or sent`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        fun unread(name: String, size: Long?) = ImportCandidate(name, size) { error("must not read") }

        vm.importMarkdown(List(NoteImport.MAX_FILES + 1) { unread("n$it.md", 1) })
        assertEquals(NotesError(NotesError.Kind.ImportTooMany), vm.state.value.error)
        vm.importMarkdown(listOf(unread("a.md", 1), unread("photo.png", 1)))
        assertEquals(NotesError(NotesError.Kind.ImportBadType), vm.state.value.error)
        vm.importMarkdown(listOf(unread("big.md", NoteImport.MAX_FILE_BYTES + 1)))
        assertEquals(NotesError(NotesError.Kind.ImportFileTooLarge), vm.state.value.error)
        vm.importMarkdown(List(5) { unread("n$it.markdown", NoteImport.MAX_FILE_BYTES) })
        assertEquals(NotesError(NotesError.Kind.ImportTooLarge), vm.state.value.error)
        advanceUntilIdle()
        assertFalse(vm.state.value.busy)
        assertTrue(backend.calls.none { it.startsWith("import") })
        // 什么都没选：不动。
        vm.importMarkdown(emptyList())
        assertEquals(NotesError(NotesError.Kind.ImportTooLarge), vm.state.value.error)
    }

    @Test
    fun `a file whose size the picker cannot tell is checked after reading`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.importMarkdown(listOf(markdownFile("huge.md", "x".repeat(NoteImport.MAX_FILE_BYTES.toInt() + 1), size = null)))
        advanceUntilIdle()
        assertEquals(NotesError(NotesError.Kind.ImportFileTooLarge), vm.state.value.error)
        assertFalse(vm.state.value.busy)
        assertTrue(backend.calls.none { it.startsWith("import") })
    }

    @Test
    fun `an import whose JSON request is over the limit is not sent`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        // 每个文件、文件合计都没超，但换行在 JSON 里是 2 个字节（网页也在发送前按请求体量）。
        vm.importMarkdown(List(3) { markdownFile("n$it.md", "\n".repeat(NoteImport.MAX_FILE_BYTES.toInt())) })
        advanceUntilIdle()
        assertEquals(NotesError(NotesError.Kind.ImportTooLarge), vm.state.value.error)
        assertFalse(vm.state.value.busy)
        assertTrue(backend.calls.none { it.startsWith("import") })
    }

    @Test
    fun `an import error shown above an open note can be dismissed`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        vm.importMarkdown(listOf(markdownFile("photo.png")))
        assertEquals(NotesError(NotesError.Kind.ImportBadType), vm.state.value.error)
        // 提示条先显示 notice：点一次只去掉正在显示的那一条。
        vm.exportFailed()
        vm.dismissNotice()
        assertNull(vm.state.value.notice)
        assertEquals(NotesError(NotesError.Kind.ImportBadType), vm.state.value.error)
        vm.dismissNotice()
        assertNull(vm.state.value.error)
        assertEquals("a", vm.state.value.open?.id)
    }

    @Test
    fun `a failed import keeps the list and shows the reason`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        backend.failNext = ApiException(413, "Import exceeds 4 MB.")
        vm.importMarkdown(listOf(markdownFile("a.md")))
        advanceUntilIdle()
        assertEquals(NotesError(NotesError.Kind.Import, "Import exceeds 4 MB."), vm.state.value.error)
        assertEquals(listOf("a", "b"), vm.state.value.pages.map { it.id })
        assertNull(vm.state.value.open)
        assertFalse(vm.state.value.busy)
        // 文件读不出来也是这句通用的提示，不发请求。
        vm.importMarkdown(listOf(ImportCandidate("gone.md", 3) { throw IOException("revoked") }))
        advanceUntilIdle()
        assertEquals(NotesError(NotesError.Kind.Import), vm.state.value.error)
        assertEquals(1, backend.calls.count { it.startsWith("import") })
    }

    // ---- 导入到哪个项目（网页 page.tsx 的 importMarkdownFiles + ImportTargetDialog） ----

    @Test
    fun `without any project the picked files are imported directly with no groupId`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.pickedForImport(listOf(markdownFile("Plan.md")), hasProjects = false)
        assertFalse(vm.state.value.importTarget)
        advanceUntilIdle()
        assertEquals(listOf("import:Plan.md"), backend.calls.filter { it.startsWith("import") })
        assertNull(backend.importedGroup)
        assertEquals("imp0", vm.state.value.open?.id)
    }

    @Test
    fun `with a project the picked files wait for a destination and the chosen project is sent`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.pickedForImport(listOf(markdownFile("Plan.md"), markdownFile("ideas.txt")), hasProjects = true)
        advanceUntilIdle()
        // 窗口开着，还没读、没发。
        assertTrue(vm.state.value.importTarget)
        assertNull(vm.state.value.error)
        assertTrue(backend.calls.none { it.startsWith("import") })

        vm.chooseImportTarget("g1")
        assertFalse(vm.state.value.importTarget)
        advanceUntilIdle()
        assertEquals(listOf("import:Plan.md,ideas.txt"), backend.calls.filter { it.startsWith("import") })
        assertEquals("g1", backend.importedGroup)
        assertEquals(listOf("imp0", "imp1", "a"), vm.state.value.members("g1").map { it.id })
        assertEquals("imp0", vm.state.value.open?.id)
    }

    @Test
    fun `choosing No project imports without a groupId and Cancel imports nothing`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.pickedForImport(listOf(markdownFile("a.md")), hasProjects = true)
        vm.cancelImportTarget()
        assertFalse(vm.state.value.importTarget)
        // 取消后文件不留着：再"选"也不会导入上一次的。
        vm.chooseImportTarget("g1")
        advanceUntilIdle()
        assertTrue(backend.calls.none { it.startsWith("import") })

        vm.pickedForImport(listOf(markdownFile("b.md")), hasProjects = true)
        vm.chooseImportTarget(null)
        advanceUntilIdle()
        assertEquals(listOf("import:b.md"), backend.calls.filter { it.startsWith("import") })
        assertNull(backend.importedGroup)
        assertEquals(listOf("imp0", "b"), vm.state.value.loosePages.map { it.id })
    }

    @Test
    fun `invalid files show the error and never open the destination dialog`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        fun unread(name: String, size: Long?) = ImportCandidate(name, size) { error("must not read") }

        vm.pickedForImport(List(NoteImport.MAX_FILES + 1) { unread("n$it.md", 1) }, hasProjects = true)
        assertEquals(NotesError(NotesError.Kind.ImportTooMany), vm.state.value.error)
        assertFalse(vm.state.value.importTarget)
        vm.pickedForImport(listOf(unread("photo.png", 1)), hasProjects = true)
        assertEquals(NotesError(NotesError.Kind.ImportBadType), vm.state.value.error)
        assertFalse(vm.state.value.importTarget)
        vm.pickedForImport(listOf(unread("big.md", NoteImport.MAX_FILE_BYTES + 1)), hasProjects = true)
        assertEquals(NotesError(NotesError.Kind.ImportFileTooLarge), vm.state.value.error)
        assertFalse(vm.state.value.importTarget)
        // 什么都没选：不出窗口。
        vm.pickedForImport(emptyList(), hasProjects = true)
        assertFalse(vm.state.value.importTarget)
        advanceUntilIdle()
        assertTrue(backend.calls.none { it.startsWith("import") })
        // 合规定的一选，之前的提示清掉、窗口打开（网页 checkImportFiles）。
        vm.pickedForImport(listOf(unread("ok.md", 1)), hasProjects = true)
        assertNull(vm.state.value.error)
        assertTrue(vm.state.value.importTarget)
    }

    @Test
    fun `import waits for unloaded projects and shows error instead of importing into No project on failure`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)

        // 项目未加载：先加载项目，非空时打开目标选择框而不直接导入。
        vm.pickedForImport(
            files = listOf(markdownFile("Plan.md")),
            hasProjects = false,
            projectsLoaded = false,
            loadProjects = { listOf(ChatProjectSummary("p1", "Work")) },
        )
        advanceUntilIdle()
        assertTrue(vm.state.value.importTarget)
        assertNull(vm.state.value.error)
        assertTrue(backend.calls.none { it.startsWith("import") })
        vm.cancelImportTarget()

        // 项目加载失败：报错，绝不静默导入到无项目。
        vm.pickedForImport(
            files = listOf(markdownFile("Plan.md")),
            hasProjects = false,
            projectsLoaded = false,
            loadProjects = { null },
        )
        advanceUntilIdle()
        assertFalse(vm.state.value.importTarget)
        assertEquals(NotesError(NotesError.Kind.LoadProjects), vm.state.value.error)
        assertTrue(backend.calls.none { it.startsWith("import") })

        // 项目加载成功且为空：直接导入到无项目。
        vm.pickedForImport(
            files = listOf(markdownFile("Solo.md")),
            hasProjects = false,
            projectsLoaded = false,
            loadProjects = { emptyList() },
        )
        advanceUntilIdle()
        assertFalse(vm.state.value.importTarget)
        assertNull(vm.state.value.error)
        assertEquals(listOf("import:Solo.md"), backend.calls.filter { it.startsWith("import") })
        assertNull(backend.importedGroup)
    }

    @Test
    fun `files waiting for a destination are dropped when the identity changes`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.pickedForImport(listOf(markdownFile("a.md")), hasProjects = true)
        assertTrue(vm.state.value.importTarget)
        vm.onIdentityChanged()
        assertFalse(vm.state.value.importTarget)
        advanceUntilIdle()
        vm.chooseImportTarget("g1")
        advanceUntilIdle()
        assertTrue(backend.calls.none { it.startsWith("import") })
    }

    @Test
    fun `an import that finishes after the identity changed is dropped`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val wait = CompletableDeferred<Unit>()
        backend.holds["import"] = wait
        vm.importMarkdown(listOf(markdownFile("a.md")))
        runCurrent()
        backend.pages.clear()
        vm.onIdentityChanged()
        wait.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.open)
        assertFalse(vm.state.value.busy)
    }

    @Test
    fun `trashing notes notifies the warm webview cache even when closed`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val notified = mutableListOf<Set<String>>()
        vm.notifyPagesTrashed = { notified += it.toSet() }

        assertTrue(vm.trashNote("a"))
        vm.onPagesTrashed(listOf("b"))

        assertEquals(listOf(setOf("a"), setOf("b")), notified)
    }

    // ---- 画成图（#153） ----

    /** 只记下请求的「画成图」后端（真的 DiagramStore 用它）。 */
    private class RecordingDiagrams : com.kakumine.notefable.data.DiagramBackend {
        val calls = mutableListOf<String>()
        override suspend fun drawDiagram(source: com.kakumine.notefable.data.DiagramSource, model: String?, clientRequestId: String) =
            com.kakumine.notefable.data.DrawnDiagram(NotePageSummary("w1", "Steps", kind = PageKind.Whiteboard), partial = false)
                .also { calls += source.key }
    }

    @Test
    fun `drawing a note saves it first and does not start while its draft cannot be saved`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        vm.openNote("a")
        advanceUntilIdle()
        val diagrams = RecordingDiagrams()
        val store = com.kakumine.notefable.data.DiagramStore(diagrams, this)
        val source = com.kakumine.notefable.data.DiagramSource.Note("a")

        vm.flushEditor = { FlushResult(false, draftKept = true) }
        assertNull(store.startWhenReady(source, null) { vm.saveBeforeDiagram("a") })
        advanceUntilIdle()
        assertTrue(diagrams.calls.isEmpty())
        assertTrue(store.jobs.value.isEmpty())
        assertEquals(NotesError(NotesError.Kind.UnsavedDraft), vm.state.value.notice)
        // 不占用列表的忙碌状态。
        assertFalse(vm.state.value.busy)

        var flushes = 0
        vm.flushEditor = { assertTrue(diagrams.calls.isEmpty()); flushes++; FlushResult(true) }
        assertEquals("note:a", store.startWhenReady(source, null) { vm.saveBeforeDiagram("a") })
        advanceUntilIdle()
        assertEquals(1, flushes)
        assertEquals(listOf("note:a"), diagrams.calls)
        assertNull(vm.state.value.notice)
        assertEquals("a", vm.state.value.open?.id)
    }

    @Test
    fun `drawing a note that is not open needs no save`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.flushEditor = { error("must not save another page") }
        assertTrue(vm.saveBeforeDiagram("a"))
    }

    @Test
    fun `opening a drawn whiteboard adds it to the list, expands its note and opens it`() = runTest(dispatcher) {
        val prefs = MemoryPrefs()
        val vm = notesVm(prefs = prefs)
        vm.openNote("a")
        advanceUntilIdle()
        vm.flushEditor = { FlushResult(true) }
        val board = NotePageSummary("w1", "Steps", null, parentId = "a", groupId = "g1", kind = PageKind.Whiteboard, createdAt = "2026-11-25T00:00:00Z")
        vm.openCreatedPage(board)
        advanceUntilIdle()
        val state = vm.state.value
        assertEquals("w1", state.open?.id)
        assertEquals(PageKind.Whiteboard, state.open?.kind)
        assertEquals(listOf("w1"), state.children("a").map { it.id })
        assertTrue("a" in state.expanded)
        assertTrue("a" in prefs.expandedPages)
    }

    @Test
    fun `renaming a page saves the open draft first and updates the list, open title and warm webview cache`() = runTest(dispatcher) {
        val backend = FakeNotes()
        val vm = notesVm(backend)
        val warmUpdated = mutableListOf<Pair<String, String>>()
        vm.notifyPageUpdated = { id, json -> warmUpdated += id to json }
        var backlinkRefreshes = 0
        vm.refreshBacklinks = { backlinkRefreshes++ }
        vm.openNote("a")
        advanceUntilIdle()

        vm.flushEditor = { FlushResult(false) }
        assertFalse(vm.renamePage("a", "Renamed page"))
        assertEquals(NotesError(NotesError.Kind.UnsavedDraft), vm.state.value.groupError)
        assertTrue(backend.calls.none { it.startsWith("renamePage:a:") })

        vm.onEditorMeta("a", "A", null, version = 3)
        vm.flushEditor = { FlushResult(true) }
        assertTrue(vm.renamePage("a", "  Renamed\npage  "))
        assertNull(vm.state.value.groupError)
        val updated = vm.state.value.pages.first { it.id == "a" }
        assertEquals("Renamed page", updated.title)
        assertEquals(4, updated.version)
        assertEquals("Renamed page", vm.state.value.open?.title)
        assertTrue("renamePage:a:Renamed page:3" in backend.calls)
        assertEquals(listOf("a"), warmUpdated.map { it.first })
        // 写入成功后让开着的笔记重读反向链接；没写成（草稿没存下）时不读。
        assertEquals(1, backlinkRefreshes)
    }

    // ---- AI 生成幻灯片的向导（#150） ----

    @Test
    fun `the slides wizard covers the open editor, otherwise it gets its own screen`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openSlidesWizard(SlidesWizardSource.New(groupId = "g1"))
        assertNull(vm.state.value.slidesWizard?.editor)
        assertEquals(SlidesWizardSource.New(groupId = "g1"), vm.state.value.slidesWizard?.source)

        vm.openNote("a")
        advanceUntilIdle()
        // 有了编辑器，全屏的那一次不再算数。
        vm.dropStaleSlidesWizard()
        assertNull(vm.state.value.slidesWizard)
        vm.openSlidesWizard(SlidesWizardSource.Note("a"))
        assertEquals("a", vm.state.value.slidesWizard?.editor)
        vm.dropStaleSlidesWizard()
        assertEquals("a", vm.state.value.slidesWizard?.editor)

        vm.closeNote()
        advanceUntilIdle()
        vm.dropStaleSlidesWizard()
        assertNull(vm.state.value.slidesWizard)
    }

    @Test
    fun `a late closed message does not dismiss a wizard that has not appeared yet`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openSlidesWizard(SlidesWizardSource.Chat("s1"))
        val first = vm.state.value.slidesWizard!!.request
        vm.onSlidesWizardClosed()
        assertEquals(first, vm.state.value.slidesWizard?.request)

        // 同一个入口再开一次是新的一次：上一次的结果不算。
        vm.openSlidesWizard(SlidesWizardSource.Chat("s1"))
        val second = vm.state.value.slidesWizard!!.request
        assertNotEquals(first, second)
        vm.onSlidesWizardShown(first)
        assertEquals(false, vm.state.value.slidesWizard?.shown)
        vm.dismissSlidesWizard(first)
        assertEquals(second, vm.state.value.slidesWizard?.request)

        vm.onSlidesWizardOpened(null)
        assertEquals(true, vm.state.value.slidesWizard?.shown)
        vm.onSlidesWizardClosed()
        assertNull(vm.state.value.slidesWizard)
    }

    @Test
    fun `a wizard opened inside the editor takes that note as its source`() = runTest(dispatcher) {
        val vm = notesVm()
        // 没有开着的编辑器时网页的 open 不开任何画面。
        vm.onSlidesWizardOpened(null)
        assertNull(vm.state.value.slidesWizard)
        vm.openNote("a")
        advanceUntilIdle()
        vm.onSlidesWizardOpened("other")
        assertNull(vm.state.value.slidesWizard)
        // 笔记 AI 面板里的「生成幻灯片」。
        vm.onSlidesWizardOpened("a")
        val wizard = vm.state.value.slidesWizard!!
        assertEquals(SlidesWizardSource.Note("a"), wizard.source)
        assertEquals("a", wizard.editor)
        assertTrue(wizard.shown)
        vm.onSlidesWizardClosed()
        assertNull(vm.state.value.slidesWizard)
    }

    @Test
    fun `changing identity closes the slides wizard`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openSlidesWizard(SlidesWizardSource.New())
        vm.onIdentityChanged()
        advanceUntilIdle()
        assertNull(vm.state.value.slidesWizard)
    }

    @Test
    fun `visibility keeps a fallback until the matching draft is ready`() = runTest(dispatcher) {
        val vm = notesVm()
        val target = AiGenerateTarget(kind = PageKind.Slides, groupId = "g1", prompt = "Topic", autoStart = true)
        vm.openAiGenerate(target)
        val first = vm.state.value.aiGenerate!!
        val firstId = requireNotNull(first.target.openId)
        assertEquals(first.target, vm.takeAiGenerateTarget(first.request))
        vm.onAiGenerateOpened(null)
        val recovery = AiGenerateTarget(groupId = "g1", openId = firstId, fallback = AiGenerateFallback(PageKind.Slides, "Topic"))
        assertEquals(recovery, vm.state.value.aiGenerate!!.target)

        vm.openAiGenerate(target)
        val next = vm.state.value.aiGenerate!!
        val nextId = requireNotNull(next.target.openId)
        assertNotEquals(firstId, nextId)
        vm.onAiGenerateShown(first.request)
        vm.onAiGenerateOpened(null) // 上一次打开晚到的 open 也不能消耗这一次的自动生成。
        vm.onAiGenerateReady(null, firstId)
        assertEquals(next, vm.state.value.aiGenerate)
        assertEquals(target.copy(openId = nextId), vm.takeAiGenerateTarget(next.request))
        vm.onAiGenerateShown(next.request)
        vm.onAiGenerateReady(null, firstId)
        vm.onAiGenerateReady("other", nextId)
        assertEquals(recovery.copy(openId = nextId), vm.takeAiGenerateTarget(next.request))
        vm.onAiGenerateReady(null, nextId)
        vm.onAiGenerateReady(null, nextId)
        vm.onAiGenerateShown(next.request)
        assertTrue(vm.state.value.aiGenerate!!.shown)
        assertEquals(AiGenerateTarget(groupId = "g1"), vm.takeAiGenerateTarget(next.request))
    }

    @Test
    fun `dispatch consumes the prompt before acknowledgement and only for the current opening`() = runTest(dispatcher) {
        val vm = notesVm()
        for (kind in listOf(PageKind.Note, PageKind.Whiteboard, PageKind.Slides)) {
            val target = AiGenerateTarget(kind = kind, prompt = "Same prompt", autoStart = true)
            vm.openAiGenerate(target)
            val first = vm.state.value.aiGenerate!!.request
            val firstId = requireNotNull(vm.state.value.aiGenerate!!.target.openId)
            assertTrue(firstId.matches(Regex("[A-Za-z0-9_-]{8,64}")))
            assertEquals(target.copy(openId = firstId), vm.takeAiGenerateTarget(first))
            assertFalse(vm.state.value.aiGenerate!!.shown)
            vm.onAiGenerateClosed()
            val recovery = AiGenerateTarget(openId = firstId, fallback = AiGenerateFallback(kind, "Same prompt"))
            assertEquals(recovery, vm.takeAiGenerateTarget(first))
            assertEquals(recovery, vm.takeAiGenerateTarget(first))

            vm.openAiGenerate(target)
            val next = vm.state.value.aiGenerate!!.request
            assertNull(vm.takeAiGenerateTarget(first))
            val nextId = requireNotNull(vm.state.value.aiGenerate!!.target.openId)
            assertNotEquals(firstId, nextId)
            assertEquals(target.copy(openId = nextId), vm.takeAiGenerateTarget(next))
            vm.dismissAiGenerate(next)
            vm.onAiGenerateReady(null, nextId)
            assertNull(vm.takeAiGenerateTarget(next))
        }
    }

    @Test
    fun `only initial text or a page kind needs a handoff and ready never marks the panel shown`() = runTest(dispatcher) {
        val vm = notesVm()
        val placement = AiGenerateTarget(groupId = "g1", parentId = "p1")
        vm.openAiGenerate(placement)
        val plain = vm.state.value.aiGenerate!!.request
        repeat(2) { assertEquals(placement, vm.takeAiGenerateTarget(plain)) }
        for (target in listOf(placement.copy(kind = PageKind.Note), placement.copy(prompt = "Plan"))) {
            vm.openAiGenerate(target)
            val request = vm.state.value.aiGenerate!!.request
            val first = requireNotNull(vm.takeAiGenerateTarget(request))
            val id = requireNotNull(first.openId)
            assertEquals(target.copy(openId = id), first)
            assertEquals(
                placement.copy(openId = id, fallback = AiGenerateFallback(target.kind, target.prompt)),
                vm.takeAiGenerateTarget(request),
            )
            vm.onAiGenerateReady(null, id)
            vm.onAiGenerateClosed()
            assertFalse(vm.state.value.aiGenerate!!.shown)
            assertEquals(placement, vm.takeAiGenerateTarget(request))
        }
    }

    @Test
    fun `options preserve their initial text once and stale editors cannot dispatch`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        val options = AiGenerateTarget(kind = PageKind.Whiteboard, parentId = "a", prompt = "Options")
        vm.openAiGenerate(options)
        val first = vm.state.value.aiGenerate!!.request
        val id = requireNotNull(vm.state.value.aiGenerate!!.target.openId)
        assertEquals(options.copy(openId = id), vm.takeAiGenerateTarget(first))
        val recovery = AiGenerateTarget(parentId = "a", openId = id, fallback = AiGenerateFallback(PageKind.Whiteboard, "Options"))
        assertEquals(recovery, vm.takeAiGenerateTarget(first))
        vm.onAiGenerateReady(null, id)
        assertEquals(recovery, vm.takeAiGenerateTarget(first))
        vm.onAiGenerateReady("a", id)
        assertEquals(AiGenerateTarget(parentId = "a"), vm.takeAiGenerateTarget(first))

        vm.openAiGenerate(options)
        val next = vm.state.value.aiGenerate!!.request
        vm.takeAiGenerateTarget(next)
        vm.closeNote()
        advanceUntilIdle()
        assertNull(vm.takeAiGenerateTarget(next))
        vm.openAiGenerate(options)
        val pending = vm.state.value.aiGenerate!!.request
        val pendingId = requireNotNull(vm.takeAiGenerateTarget(pending)?.openId)
        vm.onIdentityChanged()
        assertNull(vm.takeAiGenerateTarget(pending))
        vm.openAiGenerate(options)
        val fresh = vm.state.value.aiGenerate!!.request
        vm.takeAiGenerateTarget(fresh)
        vm.onAiGenerateReady(null, pendingId)
        assertEquals(recovery.fallback, vm.takeAiGenerateTarget(fresh)?.fallback)
    }

    @Test
    fun `saving as a new page drops the old backup even if the editor is reused`() = runTest(dispatcher) {
        val vm = notesVm()
        vm.openNote("a")
        advanceUntilIdle()
        vm.openAiGenerate(AiGenerateTarget(prompt = "Plan", parentId = "a"))
        val request = vm.state.value.aiGenerate!!.request
        vm.takeAiGenerateTarget(request)
        vm.onEditorReady("a", "copy", "Copy", null)
        assertNull(vm.takeAiGenerateTarget(request))
    }

    @Test
    fun `generation checks live cookies before first delivery and locks the first guest identity for retries`() = runTest(dispatcher) {
        fun cookie(name: String, value: String) = Cookie.Builder().name(name).value(value).domain("notes.example").build()
        val device = cookie(IdentityGate.DEVICE_COOKIE, "first")
        val other = cookie(IdentityGate.DEVICE_COOKIE, "other")
        val session = cookie("authjs.session-token.0", "session")
        val gate = IdentityGate("notes.example")
        var cookies = emptyList<Cookie>()
        val vm = NotesViewModel(FakeNotes(), MemoryPrefs()) { gate.aiGenerateIdentity(cookies) }
        val target = AiGenerateTarget(kind = PageKind.Slides, prompt = "Plan", autoStart = true)
        for ((before, after) in listOf(
            listOf(device, session) to listOf(device),
            listOf(session) to emptyList(),
            listOf(device) to emptyList(),
            listOf(other) to listOf(device),
            emptyList<Cookie>() to listOf(device, session),
        )) {
            cookies = before
            vm.openAiGenerate(target)
            val request = vm.state.value.aiGenerate!!.request
            cookies = after
            assertNull(vm.takeAiGenerateTarget(request))
            assertNull(vm.state.value.aiGenerate)
        }
        for (firstCookieBeforeDispatch in listOf(true, false)) {
            cookies = emptyList()
            vm.openAiGenerate(target)
            val panel = vm.state.value.aiGenerate!!
            if (firstCookieBeforeDispatch) cookies = listOf(device)
            assertTrue(vm.takeAiGenerateTarget(panel.request)!!.autoStart)
            cookies = listOf(device)
            vm.onAiGenerateShown(panel.request)
            assertEquals(gate.aiGenerateIdentity(cookies), vm.state.value.aiGenerate?.owner)
            vm.refresh()
            advanceUntilIdle()
            repeat(2) {
                assertEquals(AiGenerateFallback(PageKind.Slides, "Plan"), vm.takeAiGenerateTarget(panel.request)?.fallback)
            }
            cookies = listOf(other)
            assertNull(vm.takeAiGenerateTarget(panel.request))
            assertNull(vm.state.value.aiGenerate)
        }
    }

    @Test
    fun `generation cannot carry input across an identity reset or a server account mismatch`() = runTest(dispatcher) {
        val root = java.nio.file.Files.createTempDirectory("notes-cache").toFile()
        try {
            var epoch = 1
            val cache = testDataCache(root) { IdentitySnapshot(epoch, "fp") }
            val vm = NotesViewModel(FakeNotes(), MemoryPrefs(), dataCache = cache)
            val target = AiGenerateTarget(kind = PageKind.Note, prompt = "Plan", autoStart = true)
            for (dispatched in listOf(false, true)) {
                vm.openAiGenerate(target)
                val request = vm.state.value.aiGenerate!!.request
                if (dispatched) assertTrue(vm.takeAiGenerateTarget(request)!!.autoStart)
                epoch++ // 身份已变，资料请求尚未结束，界面还没调 onIdentityChanged。
                assertNull(vm.takeAiGenerateTarget(request))
                assertNull(vm.state.value.aiGenerate)
            }
            assertFalse(cache.verifyAccount("user:first", cache.token()))
            vm.openAiGenerate(target)
            val request = vm.state.value.aiGenerate!!.request
            vm.takeAiGenerateTarget(request)
            assertTrue(cache.verifyAccount("user:second", cache.token()))
            assertNull(vm.takeAiGenerateTarget(request))
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `ai generate covers open editor or full screen, ignores stale close and clears on identity change`() = runTest(dispatcher) {
        val vm = notesVm()
        val target = AiGenerateTarget(kind = PageKind.Whiteboard, prompt = "Map")
        vm.openAiGenerate(target)
        val first = vm.state.value.aiGenerate!!
        assertNull(first.editor)
        assertEquals(target, first.target.copy(openId = null))
        assertFalse(first.shown)
        // 还没 shown 之前，旧的 closed 不关掉新的面板。
        vm.onAiGenerateClosed()
        assertEquals(first.request, vm.state.value.aiGenerate?.request)

        vm.takeAiGenerateTarget(first.request)
        vm.onAiGenerateOpened(null)
        assertTrue(vm.state.value.aiGenerate!!.shown)
        vm.onAiGenerateClosed()
        assertNull(vm.state.value.aiGenerate)

        vm.openNote("a")
        advanceUntilIdle()
        vm.openAiGenerate(AiGenerateTarget(kind = PageKind.Note))
        assertEquals("a", vm.state.value.aiGenerate?.editor)
        vm.closeNote()
        advanceUntilIdle()
        vm.dropStaleAiGenerate()
        assertNull(vm.state.value.aiGenerate)

        vm.openAiGenerate(target)
        vm.onIdentityChanged()
        advanceUntilIdle()
        assertNull(vm.state.value.aiGenerate)
    }

    @Test
    fun `the cached page list shows before the server answers, then the server list replaces and is stored`() = runTest(dispatcher) {
        val root = java.nio.file.Files.createTempDirectory("notes-cache").toFile()
        try {
            val seed = testDataCache(root)
            seed.store(
                com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PAGES_KEY,
                NotesList(listOf(NotePageSummary("cached", "Cached page", null))), NotesList.serializer(), seed.token(),
            )
            seed.awaitWrites()
            val cache = testDataCache(root)
            val backend = FakeNotes()
            val hold = CompletableDeferred<Unit>()
            backend.holds["notes"] = hold
            val vm = NotesViewModel(backend, MemoryPrefs(), dataCache = cache)
            vm.preloadList()
            advanceUntilIdle()
            assertTrue(vm.state.value.loaded)
            assertEquals(listOf("cached"), vm.state.value.pages.map { it.id })

            hold.complete(Unit)
            advanceUntilIdle()
            testScheduler.advanceTimeBy(1_000)
            advanceUntilIdle()
            assertEquals(listOf("a", "b"), vm.state.value.pages.map { it.id })
            assertEquals(
                listOf("a", "b"),
                cache.read(com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PAGES_KEY, NotesList.serializer())?.pages?.map { it.id },
            )
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `a cached page list from another identity is never shown`() = runTest(dispatcher) {
        val root = java.nio.file.Files.createTempDirectory("notes-cache").toFile()
        try {
            val seed = testDataCache(root) { com.kakumine.notefable.data.IdentitySnapshot(0, "fp-other") }
            seed.store(
                com.kakumine.notefable.data.PersistentCache.Kind.Lists, com.kakumine.notefable.data.PersistentCache.PAGES_KEY,
                NotesList(listOf(NotePageSummary("theirs", "Their page", null))), NotesList.serializer(), seed.token(),
            )
            seed.awaitWrites()
            val backend = FakeNotes()
            backend.holds["notes"] = CompletableDeferred()
            val vm = NotesViewModel(backend, MemoryPrefs(), dataCache = testDataCache(root))
            vm.preloadList()
            advanceUntilIdle()
            assertFalse(vm.state.value.loaded)
            assertTrue(vm.state.value.pages.isEmpty())
        } finally {
            root.deleteRecursively()
        }
    }
}
