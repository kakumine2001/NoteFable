package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AnswerExportStore
import com.kakumine.notefable.data.AnswerSave
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ExportBackend
import com.kakumine.notefable.data.answerSave
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.CharacterOutcome
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.AttachError
import com.kakumine.notefable.data.ChatStreamDone
import com.kakumine.notefable.data.ChatStreamParser
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.FailureInfo
import com.kakumine.notefable.data.ActivityStep
import com.kakumine.notefable.data.Proposal
import com.kakumine.notefable.data.WebAction
import com.kakumine.notefable.data.GeneratedImageDto
import com.kakumine.notefable.data.GeneratedImagePayload
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelInfo
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.SessionSummary
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    internal class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    internal class FakeBackend : ChatBackend {
        val requests = mutableListOf<ChatRequest>()
        var models: ModelsResponse? = ModelsResponse(
            defaultModel = "a",
            models = listOf(
                ModelInfo("a", "Model A", supportsWebSearch = true, reasoningEfforts = listOf("low", "medium", "high"), defaultReasoning = "medium"),
                ModelInfo("b", "Model B", supportsWebSearch = false, reasoningEfforts = listOf("low", "high"), defaultReasoning = "high"),
            ),
        )
        var stored = listOf<MessageDto>()
        var events = Channel<ChatStreamEvent>(Channel.UNLIMITED)
        var streamError: Throwable? = null

        var sessionsHandler: suspend (call: Int) -> List<SessionSummary> = { emptyList() }
        var messagesHandler: suspend (sessionId: String) -> List<MessageDto> = { stored }
        private var sessionsCalls = 0

        override suspend fun sessions(): List<SessionSummary> = sessionsHandler(++sessionsCalls)
        override suspend fun messages(sessionId: String): List<MessageDto> = messagesHandler(sessionId)
        override suspend fun models(): ModelsResponse = models ?: throw IOException("404")
        override fun absoluteUrl(path: String) = "https://example.test$path"
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> {
            requests += request
            val error = streamError
            return if (error != null) flow { throw error } else events.receiveAsFlow()
        }

        val imageRequests = mutableListOf<ChatRequest>()
        var imageResult = ImageResult(sessionId = "img-1", image = GeneratedImagePayload("data:image/png;base64,AAAA"))
        val uploaded = mutableListOf<String>()
        val discarded = mutableListOf<String>()
        var uploadError: Throwable? = null

        override suspend fun generateImage(request: ChatRequest): ImageResult {
            imageRequests += request
            return imageResult
        }

        override suspend fun prepareUploads(files: List<LocalFile>) =
            UploadPlan(files.indices.map { UploadSlot("path-$it", "ticket-$it") }, "local")

        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) {
            uploadError?.let { throw it }
            onProgress(50)
            uploaded += slot.ticket
        }

        override suspend fun discardUploads(tickets: List<String>) {
            discarded += tickets
        }

        var stopAcknowledged = false
        val stops = mutableListOf<String>()

        override suspend fun stopSession(sessionId: String) {
            if (!stopAcknowledged) throw IOException("offline")
            stops += sessionId
        }
    }

    private val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)
    private val photo = LocalFile("content://photo", "photo.png", "image/png", 3400)

    // 回答进行中刷新定时器一直在排队，advanceUntilIdle 永远等不到空闲；这里只推进一小段虚拟时间。
    private fun TestScope.settle() {
        advanceTimeBy(100)
        runCurrent()
    }

    private fun TestScope.newViewModel(backend: FakeBackend, settings: SettingsStore = MemorySettings()): ChatViewModel {
        val viewModel = ChatViewModel(backend, settings, flushIntervalMs = 10)
        advanceUntilIdle()
        return viewModel
    }

    @Test
    fun `streams text into the assistant bubble, adopts the new session id and reconciles with the server`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("  hi  ")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Hel"))
        backend.events.send(ChatStreamEvent.Delta("lo"))
        settle()

        assertEquals("s1", vm.state.value.activeSessionId)
        assertTrue(vm.state.value.sending)
        assertEquals(listOf("hi", "Hello"), vm.state.value.messages.map { it.content })
        assertTrue(vm.state.value.messages.last().streaming)

        backend.stored = listOf(
            MessageDto("db-1", "USER", "hi"),
            MessageDto("db-2", "ASSISTANT", "Hello", thinkingMs = 1200),
        )
        backend.events.close()
        advanceUntilIdle()

        val state = vm.state.value
        assertFalse(state.sending)
        assertEquals(listOf("db-1", "db-2"), state.messages.map { it.id })
        assertEquals(1200L, state.messages.last().thinkingMs)
        assertFalse(state.messages.last().streaming)
    }

    @Test
    fun `a plain turn adopts the saved ids and list row from the done event without reloading`() = runTest(dispatcher) {
        val backend = FakeBackend()
        var sessionCalls = 0
        backend.sessionsHandler = { call ->
            sessionCalls = call
            if (call == 1) emptyList() else listOf(SessionSummary("s1", "hi", updatedAt = "2026-12-09T00:00:00.000Z"))
        }
        val messageCalls = mutableListOf<String>()
        backend.messagesHandler = { id -> messageCalls += id; backend.stored }
        val renamed = mutableListOf<Pair<String, String>>()
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, onMessageIdChanged = { _, from, to -> renamed += from to to })
        advanceUntilIdle()

        vm.send("hi")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Hello"))
        advanceTimeBy(100)
        runCurrent()
        val keys = vm.state.value.messages.map { it.key }
        val callsBeforeEnd = sessionCalls
        backend.events.send(
            ChatStreamEvent.Done(
                com.kakumine.notefable.data.ChatStreamDone(
                    sessionId = "s1", userMessageId = "cuser", assistantMessageId = "canswer", parentId = "root", active = true, versions = false,
                    attachments = false, proposals = 0, thinkingMs = 900, model = "saved-model", updatedAt = "2026-12-09T00:00:05.000Z",
                    title = "Greeting", icon = "👋",
                ),
            ),
        )
        backend.events.close()
        advanceUntilIdle()

        val state = vm.state.value
        assertFalse(state.sending)
        assertEquals(listOf("cuser", "canswer"), state.messages.map { it.id })
        // 行的 key 不变（不重建），"存到笔记"跟着换 ID。
        assertEquals(keys, state.messages.map { it.key })
        assertEquals(900L, state.messages.last().thinkingMs)
        assertEquals("saved-model", state.messages.last().modelId)
        assertEquals("Hello", state.messages.last().content)
        assertEquals(2, renamed.size)
        assertEquals(listOf("cuser", "canswer"), renamed.map { it.second })
        // 没有重读消息和列表。
        assertTrue(messageCalls.isEmpty())
        assertEquals(callsBeforeEnd, sessionCalls)
        val row = state.sessions.single()
        assertEquals("Greeting", row.title)
        assertEquals("👋", row.icon)
        assertEquals("2026-12-09T00:00:05.000Z", row.updatedAt)
    }

    @Test
    fun `image-only and illustrated answers survive history refresh failure with saved IDs`() = runTest(dispatcher) {
        for (text in listOf("", "How it works")) {
            val backend = FakeBackend()
            backend.sessionsHandler = { listOf(SessionSummary("s1", "chat")) }
            val vm = newViewModel(backend)
            vm.openSession("s1")
            advanceUntilIdle()
            var refreshes = 0
            backend.messagesHandler = { refreshes++; throw IOException("offline") }
            vm.send("Draw a diagram")
            backend.events.send(ChatStreamEvent.ImageGenerating)
            runCurrent()
            val pending = vm.state.value.messages.last()
            assertTrue(pending.generatingImage && pending.imageTurn)
            assertNotNull(pending.thinkingMs)
            assertTrue(pending.activity.isEmpty())
            if (text.isNotEmpty()) backend.events.send(ChatStreamEvent.Delta(text))
            advanceTimeBy(100)
            assertEquals(pending.thinkingMs, vm.state.value.messages.last().thinkingMs)
            assertTrue(vm.state.value.messages.last().generatingImage)
            backend.events.send(checkNotNull(ChatStreamParser.parseLine(
                """data: {"done":{"sessionId":"s1","userMessageId":"cu","assistantMessageId":"ca","attachments":true,"versions":false,"proposals":0,""" +
                    """"thinkingMs":1234,"generatedImage":{"id":"pic","dataUrl":"/api/attachments/pic/image","mimeType":"image/png","modelLabel":"Nano Banana 3"}}}""",
            )))
            backend.events.close(IOException("reset after done"))
            advanceUntilIdle()
            assertEquals(1, refreshes)
            val messages = vm.state.value.messages
            assertEquals(listOf("cu", "ca"), messages.map { it.id })
            assertEquals(text, messages.last().content)
            assertFalse(messages.last().streaming)
            assertFalse(messages.last().generatingImage)
            assertTrue(messages.last().imageTurn)
            assertEquals(1234L, messages.last().thinkingMs)
            assertEquals(GeneratedImageDto("pic", "https://example.test/api/attachments/pic/image", modelLabel = "Nano Banana 3"), messages.last().images.single())
        }
    }

    @Test
    fun `image stage flushes pending text and ends on disconnect without losing it`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.send("Explain")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Caption"))
        backend.events.send(ChatStreamEvent.ImageGenerating)
        runCurrent()
        assertEquals("Caption", vm.state.value.messages.last().content)
        assertTrue(vm.state.value.messages.last().generatingImage)
        backend.events.close(IOException("offline"))
        advanceUntilIdle()
        val result = vm.state.value.messages.last()
        assertTrue(result.imageTurn)
        assertFalse(result.generatingImage)
        assertEquals("Caption", result.content)
    }

    @Test
    fun `only accept generated images for this active chat and its own attachment route`() = runTest(dispatcher) {
        val image = GeneratedImageDto("pic", "/api/attachments/pic/image")
        val done = ChatStreamDone("s1", "cu", "ca", generatedImage = image)
        for (invalid in listOf(
            done.copy(active = false), done.copy(sessionId = "s2"),
            done.copy(generatedImage = image.copy(dataUrl = "https://example.org/pic")),
            done.copy(generatedImage = image.copy(id = "other")),
            done.copy(generatedImage = image.copy(mimeType = "text/html")),
        )) {
            val backend = FakeBackend()
            backend.sessionsHandler = { listOf(SessionSummary("s1", "chat")) }
            val vm = newViewModel(backend)
            vm.openSession("s1")
            advanceUntilIdle()
            vm.send("Describe this")
            backend.events.send(ChatStreamEvent.Delta("Description"))
            backend.events.send(ChatStreamEvent.Done(invalid))
            backend.events.close()
            advanceUntilIdle()
            assertTrue(vm.state.value.messages.last().images.isEmpty())
        }
    }

    @Test
    fun `turns with attachments, versions or no done event still reload in the background`() = runTest(dispatcher) {
        val backend = FakeBackend()
        backend.sessionsHandler = { listOf(SessionSummary("s1", "hi")) }
        val messageCalls = mutableListOf<String>()
        backend.messagesHandler = { id -> messageCalls += id; backend.stored }
        val vm = newViewModel(backend)
        vm.openSession("s1")
        advanceUntilIdle()
        messageCalls.clear()

        // 回答有别的版本：完成事件说要重读。
        vm.send("again")
        backend.events.send(ChatStreamEvent.Delta("Sure"))
        backend.events.send(
            ChatStreamEvent.Done(com.kakumine.notefable.data.ChatStreamDone("s1", "cu2", "ca2", versions = true, attachments = false, proposals = 0)),
        )
        backend.stored = listOf(MessageDto("cu2", "USER", "again"), MessageDto("ca2", "ASSISTANT", "Sure"))
        backend.events.close()
        advanceUntilIdle()
        assertEquals(listOf("s1"), messageCalls)
        assertEquals(listOf("cu2", "ca2"), vm.state.value.messages.map { it.id })

        // 旧服务端：没有完成事件。
        messageCalls.clear()
        backend.events = Channel(Channel.UNLIMITED)
        vm.send("third")
        backend.events.send(ChatStreamEvent.Delta("Ok"))
        backend.stored = backend.stored + listOf(MessageDto("cu3", "USER", "third"), MessageDto("ca3", "ASSISTANT", "Ok"))
        backend.events.close()
        advanceUntilIdle()
        assertEquals(listOf("s1"), messageCalls)
        assertEquals(listOf("cu2", "ca2", "cu3", "ca3"), vm.state.value.messages.map { it.id })
    }

    @Test
    fun `the done event keeps a rename made meanwhile and is not trusted when what comes before the turn changed`() = runTest(dispatcher) {
        val backend = FakeBackend()
        backend.sessionsHandler = { call -> if (call == 1) emptyList() else listOf(SessionSummary("s1", "hi")) }
        val messageCalls = mutableListOf<String>()
        backend.messagesHandler = { id -> messageCalls += id; backend.stored }
        val vm = newViewModel(backend)
        advanceUntilIdle()

        // 发送中改了名：完成事件的标题不覆盖。
        vm.send("hi")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Hello"))
        advanceTimeBy(100)
        runCurrent()
        vm.patchSessions { list -> list.map { it.copy(title = "Mine") } }
        backend.events.send(
            ChatStreamEvent.Done(
                com.kakumine.notefable.data.ChatStreamDone(
                    "s1", "cu1", "ca1", parentId = "root", versions = false, attachments = false, proposals = 0, title = "Greeting",
                ),
            ),
        )
        backend.events.close()
        advanceUntilIdle()
        assertEquals("Mine", vm.state.value.sessions.single().title)
        assertEquals(listOf("cu1", "ca1"), vm.state.value.messages.map { it.id })
        assertTrue(messageCalls.isEmpty())

        // 别的设备加了消息：服务端的父节点不是本机提问前面那条，重读。
        backend.events = Channel(Channel.UNLIMITED)
        vm.send("next")
        backend.events.send(ChatStreamEvent.Delta("Sure"))
        backend.events.send(
            ChatStreamEvent.Done(
                com.kakumine.notefable.data.ChatStreamDone(
                    "s1", "cu3", "ca3", parentId = "cother", versions = false, attachments = false, proposals = 0,
                ),
            ),
        )
        backend.stored = listOf(
            MessageDto("cu1", "USER", "hi"), MessageDto("ca1", "ASSISTANT", "Hello"), MessageDto("cu2", "USER", "elsewhere"),
            MessageDto("cother", "ASSISTANT", "there"), MessageDto("cu3", "USER", "next"), MessageDto("ca3", "ASSISTANT", "Sure"),
        )
        backend.events.close()
        advanceUntilIdle()
        assertEquals(listOf("s1"), messageCalls)
        assertEquals(listOf("cu1", "ca1", "cu2", "cother", "cu3", "ca3"), vm.state.value.messages.map { it.id })
    }

    // ---- 添加页面（网页 attachedPages） ----

    private val planNote = com.kakumine.notefable.data.ChatProjectNote("n1", "Plan", "📘")
    private val todoNote = com.kakumine.notefable.data.ChatProjectNote("n2", "Todo", null)

    @Test
    fun `attached pages go out as ids, show on the question and clear from the composer`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.setAttachedPages(listOf(planNote, todoNote))
        vm.removeAttachedPage("n2")
        assertEquals(listOf(planNote), vm.state.value.attachedPages)

        vm.send("summarize")
        settle()
        assertEquals(listOf("n1"), backend.requests.single().pages)
        assertEquals(listOf(planNote), vm.state.value.messages.first().pages)
        assertTrue(vm.state.value.attachedPages.isEmpty())

        // 历史里的页面（标题和图标由服务端从笔记取）。
        backend.stored = listOf(MessageDto("db-1", "USER", "summarize", pages = listOf(planNote)), MessageDto("db-2", "ASSISTANT", "ok"))
        backend.events.close()
        advanceUntilIdle()
        assertEquals(listOf(planNote), vm.state.value.messages.first().pages)
    }

    @Test
    fun `a history load started before a save cannot erase it but the next refresh can replace it`() = runTest(dispatcher) {
        val exports = AnswerExportStore(object : ExportBackend {
            override suspend fun saveAnswer(markdown: String, sessionId: String, messageId: String, savedOn: String) = "page-1"
            override suspend fun exportConversation(sessionId: String, date: String) = error("unexpected export")
            override suspend fun createPageFromChat(sessionId: String, model: String?, savedOn: String) = error("unexpected page")
        }, this)
        val backend = FakeBackend()
        val gate = CompletableDeferred<Unit>()
        backend.messagesHandler = {
            gate.await()
            backend.stored
        }
        backend.stored = listOf(MessageDto("m1", "ASSISTANT", savedPageId = "old"))
        val vm = ChatViewModel(backend, MemorySettings(), answerExports = exports, allowPrefetch = { false })
        advanceUntilIdle()
        vm.openSession("s1")
        runCurrent()
        exports.save("s1", "m1", "A", "2026-11-14").await()
        gate.complete(Unit)
        advanceUntilIdle()
        val key = AnswerExportStore.key("s1", "m1")
        fun action() = answerSave(exports.saves.value[key], vm.state.value.messages.single().savedPageId, exports.unavailablePages.value)
        assertEquals("page-1", vm.state.value.messages.single().savedPageId)
        assertEquals(AnswerSave.Saved("page-1"), action())
        backend.stored = listOf(MessageDto("m1", "ASSISTANT", savedPageId = "page-2"))
        vm.refreshActiveQuietly()
        advanceUntilIdle()
        exports.setPageAvailability(setOf("page-1"), true)
        assertEquals(AnswerSave.Saved("page-2"), action())
        backend.stored = listOf(MessageDto("m1", "ASSISTANT"))
        vm.refreshActiveQuietly()
        advanceUntilIdle()
        assertNull(action())
    }

    @Test
    fun `saved answer page survives history decoding and cache round trip`() = runTest(dispatcher) {
        val history = Json.decodeFromString<List<MessageDto>>(
            """[{"id":"m1","role":"ASSISTANT","content":"Plan","savedPageId":"note-1"},{"id":"m2","role":"ASSISTANT","content":"Old"}]""",
        )
        val backend = FakeBackend().apply { stored = Json.decodeFromString<List<MessageDto>>(Json.encodeToString(history)) }
        val vm = newViewModel(backend)
        vm.openSession("s1")
        advanceUntilIdle()
        assertEquals(listOf("note-1", null), vm.state.value.messages.map { it.savedPageId })
    }

    @Test
    fun `pages are refused in image mode and over the limit instead of being dropped`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.setAttachedPages(listOf(planNote))
        vm.setImageMode(true)
        vm.send("draw it")
        advanceUntilIdle()
        assertEquals(ComposerNotice.PagesInImageMode, vm.state.value.notice)
        assertTrue(backend.imageRequests.isEmpty())
        assertEquals(listOf(planNote), vm.state.value.attachedPages)

        vm.setImageMode(false)
        vm.setAttachedPages((1..6).map { com.kakumine.notefable.data.ChatProjectNote("p$it", "P$it") })
        vm.send("hi")
        advanceUntilIdle()
        assertEquals(ComposerNotice.TooManyPages, vm.state.value.notice)
        assertTrue(backend.requests.isEmpty())
        // 移除一篇就清掉提示。
        vm.removeAttachedPage("p6")
        assertNull(vm.state.value.notice)
    }

    @Test
    fun `restored pages go first and pages picked meanwhile stay`() {
        assertEquals(listOf(planNote, todoNote), ChatViewModel.mergeRestoredPages(listOf(planNote), listOf(todoNote, planNote)))
        assertEquals(listOf(todoNote), ChatViewModel.mergeRestoredPages(emptyList(), listOf(todoNote)))
    }

    @Test
    fun `the attach dialog keeps current titles and drops trashed pages`() {
        val renamed = planNote.copy(title = "Plan v2")
        assertEquals(listOf(renamed), refreshAttachedPages(listOf(planNote, todoNote), listOf(renamed)))
    }

    @Test
    fun `the first send of a project draft carries the project, and the chat shows up only once the server takes it`() = runTest(dispatcher) {
        val listed = CompletableDeferred<List<SessionSummary>>()
        val backend = FakeBackend().apply { sessionsHandler = { call -> if (call == 1) emptyList() else listed.await() } }
        val vm = newViewModel(backend)

        vm.newChatInProject("p1")
        vm.send("Plan the   trip")
        settle()
        val request = backend.requests.single()
        assertNull(request.sessionId)
        assertEquals("p1", request.projectId)
        // 服务端收下之前，列表里没有这个聊天。
        assertTrue(vm.state.value.sessions.isEmpty())
        assertNull(vm.state.value.activeSessionId)

        backend.events.send(ChatStreamEvent.Started("s1"))
        settle()
        assertEquals("s1", vm.state.value.activeSessionId)
        assertNull(vm.state.value.draftProjectId)
        assertEquals(listOf(SessionSummary("s1", "Plan the trip", projectId = "p1")), vm.state.value.sessions)

        listed.complete(listOf(SessionSummary("s1", "Plan the trip", projectId = "p1", updatedAt = "2026-12-12")))
        backend.events.close()
        advanceUntilIdle()
        assertEquals("2026-12-12", vm.state.value.sessions.single().updatedAt)

        // 已有的聊天：只带会话 ID，不带项目。
        backend.events = Channel(Channel.UNLIMITED)
        vm.send("next")
        settle()
        assertEquals("s1", backend.requests.last().sessionId)
        assertNull(backend.requests.last().projectId)
        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `an image as the first send of a project draft carries the project too`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.newChatInProject("p1")
        vm.setImageMode(true)

        vm.send("a red kite")
        advanceUntilIdle()

        val request = backend.imageRequests.single()
        assertNull(request.sessionId)
        assertEquals("p1", request.projectId)
        assertEquals("img-1", vm.state.value.activeSessionId)
    }

    @Test
    fun `project deletion and identity change clear the target but keep draft text`() = runTest(dispatcher) {
        val vm = newViewModel(FakeBackend())
        vm.newChatInProject("p1")
        vm.updateDraft("keep me")
        vm.onProjectDeleted("other")
        assertEquals("p1", vm.state.value.draftProjectId)
        vm.onProjectDeleted("p1")
        assertNull(vm.state.value.draftProjectId)
        vm.newChatInProject("p2")
        vm.setQuote("From the old conversation")
        vm.onIdentityChanged()
        advanceUntilIdle()
        assertNull(vm.state.value.draftProjectId)
        assertNull(vm.state.value.quote)
        assertEquals("keep me", vm.draft)
    }

    @Test
    fun `a plain new chat sends no project`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.newChatInProject("p1")
        vm.newChat()

        vm.send("hi")
        settle()
        assertNull(backend.requests.single().projectId)
        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `a refused first send leaves no chat and puts the text back in the composer`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { streamError = ApiException(404, "Project not found.", turnStored = false) }
        val vm = newViewModel(backend)
        vm.newChatInProject("gone")
        vm.updateDraft("Plan the trip")

        vm.send("Plan the trip")
        advanceUntilIdle()

        assertTrue(vm.state.value.sessions.isEmpty())
        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals("Plan the trip", vm.draft)
        assertEquals(ComposerNotice.Failed("Project not found."), vm.state.value.notice)
        // 还是那个项目的新聊天：改好后再发，照样建在那里。
        assertEquals("gone", vm.state.value.draftProjectId)
        assertFalse(vm.state.value.sending)
    }

    @Test
    fun `a stop pressed before the chat id arrives asks the server to stop once it does`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { stopAcknowledged = true }
        val vm = newViewModel(backend)

        vm.newChatInProject("p1")
        vm.send("q")
        settle()
        vm.stop()
        runCurrent()
        assertTrue(vm.state.value.stopping)
        assertTrue(backend.stops.isEmpty())

        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("partial"))
        settle()
        assertEquals(listOf("s1"), backend.stops)
        backend.events.close()
        advanceUntilIdle()
        assertFalse(vm.state.value.sending)
        assertEquals(listOf("q", "partial"), vm.state.value.messages.map { it.content })
    }

    @Test
    fun `new chat titles follow the server rule`() {
        assertEquals("Plan the trip", newChatTitle("  Plan\n the   trip "))
        assertEquals("x".repeat(42) + "...", newChatTitle("x".repeat(60)))
        assertEquals("New chat", newChatTitle("   "))
        assertEquals("The question", newChatTitle("> quoted line\n\nThe question"))
    }

    @Test
    fun `a failed request records the reason on the assistant bubble`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        backend.streamError = IOException("Daily limit reached")

        vm.send("hi")
        advanceUntilIdle()

        val assistant = vm.state.value.messages.last()
        assertEquals("Daily limit reached", assistant.errorDetail)
        assertFalse(assistant.streaming)
        assertFalse(vm.state.value.sending)
    }

    @Test
    fun `remembers where the server appended its failure text, live and from stored activity`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        val failure = FailureInfo(9, "Note not found.")

        vm.send("hi")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Partial\n\nRequest failed: Note not found."))
        backend.events.send(
            ChatStreamEvent.Activity(
                Json.parseToJsonElement("""{"type":"failure","id":"request-failure","offset":9,"detail":"Note not found."}""").jsonObject,
            ),
        )
        settle()
        assertEquals(failure, vm.state.value.messages.last().failure)

        backend.stored = listOf(
            MessageDto("db-1", "USER", "hi"),
            MessageDto(
                "db-2", "ASSISTANT", "Partial\n\nRequest failed: Note not found.",
                activity = Json.parseToJsonElement(
                    """[{"id":"t","kind":"thought","text":"x"},{"id":"request-failure","kind":"failure","offset":9,"detail":"Note not found."}]""",
                ),
            ),
        )
        backend.events.close()
        advanceUntilIdle()
        assertEquals(listOf("db-1", "db-2"), vm.state.value.messages.map { it.id })
        assertEquals(failure, vm.state.value.messages.last().failure)
        assertNull(vm.state.value.messages.first().failure)
    }

    @Test
    fun `merges live activity into the answer and restores activity and proposals from history`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("hi")
        backend.events.send(ChatStreamEvent.Started("s1"))
        fun activity(json: String) = ChatStreamEvent.Activity(Json.parseToJsonElement(json).jsonObject)
        backend.events.send(activity("""{"type":"thought","id":"rs:0","delta":"**Plan**"}"""))
        backend.events.send(activity("""{"type":"thought","id":"rs:0","delta":" more"}"""))
        backend.events.send(activity("""{"type":"web","id":"ws","status":"running"}"""))
        settle()
        val waiting = vm.state.value.messages.last()
        assertEquals(listOf(ActivityStep.Thought("rs:0", "**Plan** more"), ActivityStep.Web("ws", false)), waiting.activity)
        assertNotNull(waiting.startedAt)
        assertNull(waiting.thinkingMs)

        backend.events.send(activity("""{"type":"web","id":"ws","status":"done","action":{"kind":"open_page","url":"https://a.com/x"}}"""))
        backend.events.send(ChatStreamEvent.Delta("Answer"))
        settle()
        val answering = vm.state.value.messages.last()
        assertEquals(ActivityStep.Web("ws", true, WebAction.OpenPage("https://a.com/x")), answering.activity[1])
        assertNotNull(answering.thinkingMs)

        backend.stored = listOf(
            MessageDto("db-1", "USER", "hi"),
            MessageDto(
                "db-2", "ASSISTANT", "Answer",
                activity = Json.parseToJsonElement("""[{"id":"rs:0","kind":"thought","text":"**Plan** more"}]"""),
                proposals = Json.parseToJsonElement(
                    """[{"kind":"create_proposal","id":"np1","title":"Plan","content":"","proposed":{"title":"Plan","blocks":[]},"status":"applied","appliedPageId":"pg1"}]""",
                ),
            ),
        )
        backend.events.close()
        advanceUntilIdle()
        val stored = vm.state.value.messages.last()
        assertEquals(listOf(ActivityStep.Thought("rs:0", "**Plan** more")), stored.activity)
        assertEquals(listOf(Proposal.Create("np1", "Plan", null, "", status = "applied", appliedPageId = "pg1")), stored.proposals)
    }

    @Test
    fun `stopping keeps what arrived, and drops an empty bubble`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("one")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("partial"))
        settle()
        vm.stop()
        advanceUntilIdle()
        assertEquals(listOf("one", "partial"), vm.state.value.messages.map { it.content }.take(2))
        assertFalse(vm.state.value.sending)

        backend.events = Channel(Channel.UNLIMITED)
        vm.newChat()
        vm.send("two")
        settle()
        vm.stop()
        advanceUntilIdle()
        assertEquals(listOf("two"), vm.state.value.messages.map { it.content })
    }

    @Test
    fun `stopping keeps an answer that so far holds only activity`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("q")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Activity(Json.parseToJsonElement("""{"type":"thought","id":"rs:0","delta":"Plan"}""").jsonObject))
        settle()
        // 这个假后端不认识"停止"的请求：走自己取消的后备路径，不知道服务端存了什么，本机这份留着。
        vm.stop()
        advanceUntilIdle()

        val answer = vm.state.value.messages.last()
        assertEquals(listOf(ActivityStep.Thought("rs:0", "Plan")), answer.activity)
        assertFalse(answer.streaming)
    }

    @Test
    fun `switching chats keeps the running answer in its own chat without leaking into the other one`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { messagesHandler = { id -> if (id == "s2") listOf(MessageDto("o-1", "USER", "other")) else stored } }
        val vm = newViewModel(backend)

        vm.send("q")
        backend.events.send(ChatStreamEvent.Started("s1"))
        settle()
        vm.openSession("s2")
        backend.events.send(ChatStreamEvent.Delta("late"))
        settle()

        assertFalse(vm.state.value.sending)
        assertEquals("s2", vm.state.value.activeSessionId)
        assertEquals(listOf("other"), vm.state.value.messages.map { it.content })
        assertEquals(setOf("s1"), vm.state.value.generatingSessionIds)

        vm.openSession("s1")
        assertTrue(vm.state.value.sending)
        assertEquals(listOf("q", "late"), vm.state.value.messages.map { it.content })
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `a second send while one is running is ignored`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("first")
        vm.send("second")
        settle()

        assertEquals(1, backend.requests.size)
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `request carries the chosen model, a supported reasoning level and web search support`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val settings = MemorySettings()
        val vm = newViewModel(backend, settings)

        vm.selectModel("a")
        vm.selectReasoning("medium") // b 不支持 medium
        vm.selectModel("b")
        assertEquals("high", vm.state.value.selectedReasoning)

        vm.selectModel("a")
        vm.selectReasoning("low") // b 也支持 low，切换后保留
        vm.selectModel("b")
        assertEquals("low", vm.state.value.selectedReasoning)

        vm.send("x")
        settle()
        val request = backend.requests.single()
        assertEquals("b", request.model)
        assertEquals("low", request.reasoning)
        assertEquals("off", request.webSearch)
        assertEquals("b", settings.modelId)
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `an unsupported saved reasoning level falls back to the model default`() = runTest(dispatcher) {
        val settings = MemorySettings().apply {
            modelId = "b"
            reasoning = "medium"
        }
        val vm = newViewModel(FakeBackend(), settings)
        assertEquals("high", vm.state.value.selectedReasoning)
    }

    @Test
    fun `the bundled model list is used when the server cannot supply one`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { models = null }
        val bundled = ModelsResponse("b", listOf(ModelInfo("b", "Model B", reasoningEfforts = listOf("low", "high"), defaultReasoning = "high")))
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, bundledModels = { bundled })
        advanceUntilIdle()

        assertEquals(listOf("b"), vm.state.value.models.map { it.id })
        assertEquals("high", vm.state.value.selectedReasoning)
    }

    @Test
    fun `without a model list the request leaves model and reasoning to the server`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { models = null }
        val vm = newViewModel(backend)

        vm.send("x")
        settle()

        val request = backend.requests.single()
        assertNull(request.model)
        assertNull(request.reasoning)
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `the first chat request waits for the initial session list so only one device identity is created`() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val backend = FakeBackend().apply {
            sessionsHandler = {
                gate.await()
                emptyList()
            }
        }
        val vm = newViewModel(backend)

        vm.send("hello")
        settle()
        assertTrue("chat request must not start while the session list is in flight", backend.requests.isEmpty())
        assertTrue(vm.state.value.sending)

        gate.complete(Unit)
        settle()
        assertEquals(1, backend.requests.size)

        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `an older session list response cannot overwrite a newer one`() = runTest(dispatcher) {
        val slow = CompletableDeferred<List<SessionSummary>>()
        val backend = FakeBackend().apply {
            sessionsHandler = { call -> if (call == 1) slow.await() else listOf(SessionSummary("new", "New")) }
        }
        val vm = newViewModel(backend) // 第 1 次刷新卡在 slow 上
        vm.refreshSessions() // 第 2 次立即返回
        advanceUntilIdle()
        assertEquals(listOf("new"), vm.state.value.sessions.map { it.id })

        slow.complete(listOf(SessionSummary("old", "Old")))
        advanceUntilIdle()
        assertEquals(listOf("new"), vm.state.value.sessions.map { it.id })
    }

    @Test
    fun `a later successful refresh clears the failed state`() = runTest(dispatcher) {
        val backend = FakeBackend().apply {
            sessionsHandler = { call -> if (call == 1) throw IOException("offline") else listOf(SessionSummary("a", "A")) }
        }
        val vm = newViewModel(backend)
        assertTrue(vm.state.value.sessionsFailed)

        vm.refreshSessions()
        advanceUntilIdle()
        assertFalse(vm.state.value.sessionsFailed)
        assertEquals(listOf("a"), vm.state.value.sessions.map { it.id })
    }

    @Test
    fun `sending starts a new question that a late history response cannot erase`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        // 第一个回答正常结束，触发静默对账；让对账请求卡住。
        vm.send("first")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("answer"))
        val reconcile = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { reconcile.await() }
        backend.events.close()
        advanceUntilIdle()
        assertFalse(vm.state.value.sending)

        // 对账还没返回时就追问。
        backend.events = Channel(Channel.UNLIMITED)
        vm.send("second")
        backend.events.send(ChatStreamEvent.Delta("again"))
        settle()

        // 迟到的快照（发送前的内容）不应该覆盖屏幕。
        reconcile.complete(listOf(MessageDto("db-1", "USER", "first"), MessageDto("db-2", "ASSISTANT", "answer")))
        settle()
        assertEquals(listOf("first", "answer", "second", "again"), vm.state.value.messages.map { it.content })

        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `sending is ignored while the chat history is still loading`() = runTest(dispatcher) {
        val gate = CompletableDeferred<List<MessageDto>>()
        val backend = FakeBackend().apply { messagesHandler = { gate.await() } }
        val vm = newViewModel(backend)

        vm.openSession("s1")
        advanceUntilIdle()
        assertTrue(vm.state.value.messagesLoading)

        vm.send("too early")
        advanceUntilIdle()
        assertTrue(backend.requests.isEmpty())
        assertFalse(vm.state.value.sending)

        gate.complete(listOf(MessageDto("db-1", "USER", "old")))
        advanceUntilIdle()
        assertEquals(listOf("old"), vm.state.value.messages.map { it.content })
    }

    @Test
    fun `sending is ignored after the history failed to load, until a reload succeeds`() = runTest(dispatcher) {
        var failing = true
        val backend = FakeBackend().apply {
            messagesHandler = {
                if (failing) throw IOException("offline")
                listOf(MessageDto("db-1", "USER", "old"))
            }
        }
        val vm = newViewModel(backend)

        vm.openSession("s1")
        advanceUntilIdle()
        assertTrue(vm.state.value.messagesFailed)

        // 失败页盖在消息列表上，此时发出去的提问和回答用户看不到。
        vm.send("hello")
        advanceUntilIdle()
        assertTrue(backend.requests.isEmpty())
        assertFalse(vm.state.value.sending)

        failing = false
        vm.reloadActive()
        advanceUntilIdle()
        assertFalse(vm.state.value.messagesFailed)
        vm.send("hello")
        settle()
        assertEquals(1, backend.requests.size)
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `attachments upload as soon as they are added, and sending hands over their tickets at once`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.addFiles(listOf(notes))
        assertEquals(FileUpload.Uploading(), vm.state.value.uploads[notes.uri])
        assertTrue(vm.state.value.uploadsPending)
        advanceUntilIdle()
        assertEquals(listOf("ticket-0"), backend.uploaded)
        assertTrue(vm.state.value.uploads[notes.uri] is FileUpload.Ready)
        assertFalse(vm.state.value.uploadsPending)

        // 已经传好：按下发送立即发出，不再有"准备附件"的等待。
        vm.send("summarise")
        assertNull(vm.state.value.upload)
        assertEquals(1, vm.state.value.sentCount)
        settle()

        assertEquals(listOf("ticket-0"), backend.uploaded)
        assertEquals(listOf("ticket-0"), backend.requests.single().uploads)
        assertTrue(vm.state.value.files.isEmpty())
        assertTrue(vm.state.value.uploads.isEmpty())
        // 凭证交给了这次发送（服务端用完删掉），这边不删。
        assertTrue(backend.discarded.isEmpty())
        assertEquals("notes.txt", vm.state.value.messages.first().attachments.single().filename)

        // 结束这次回答，否则刷新定时器会一直排队。
        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `sending waits until imported attachments are copied, then includes them`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        val copied = CompletableDeferred<List<LocalFile>>()

        vm.importFiles { copied.await() }
        runCurrent()
        assertEquals(1, vm.state.value.importing)

        // 还在拷贝：发送被拦下，没有请求，草稿里的附件也不会丢到下一条。
        vm.send("summarise")
        advanceUntilIdle()
        assertTrue(backend.requests.isEmpty())
        assertFalse(vm.state.value.sending)

        copied.complete(listOf(notes))
        advanceUntilIdle()
        assertEquals(0, vm.state.value.importing)
        assertEquals(listOf(notes), vm.state.value.files)

        vm.send("summarise")
        settle()
        assertEquals(listOf("ticket-0"), backend.requests.single().uploads)

        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `a failed import releases the send lock and adds nothing`() = runTest(dispatcher) {
        val vm = newViewModel(FakeBackend())

        vm.importFiles { throw IOException("revoked") }
        vm.importFiles { emptyList() }
        advanceUntilIdle()

        assertEquals(0, vm.state.value.importing)
        assertTrue(vm.state.value.files.isEmpty())
        assertNull(vm.state.value.notice)
    }

    @Test
    fun `a failed upload marks the tile, blocks sending until a retry succeeds and keeps the draft`()= runTest(dispatcher) {
        val backend = FakeBackend().apply { uploadError = IOException("offline") }
        val vm = newViewModel(backend)
        vm.addFiles(listOf(notes))
        advanceUntilIdle()

        assertEquals(FileUpload.Failed(), vm.state.value.uploads[notes.uri])
        assertEquals(listOf("ticket-0"), backend.discarded)
        vm.send("summarise")
        advanceUntilIdle()

        assertTrue(backend.requests.isEmpty())
        assertEquals(listOf(notes), vm.state.value.files)
        assertEquals(ComposerNotice.UploadFailed, vm.state.value.notice)
        assertFalse(vm.state.value.sending)
        assertEquals(0, vm.state.value.sentCount)
        assertTrue(vm.state.value.messages.isEmpty())

        // 重试只重传这一个；提示随之消失，传好后可以发送。
        backend.uploadError = null
        vm.retryUpload(notes.uri)
        assertNull(vm.state.value.notice)
        assertEquals(FileUpload.Uploading(), vm.state.value.uploads[notes.uri])
        advanceUntilIdle()
        assertTrue(vm.state.value.uploads[notes.uri] is FileUpload.Ready)
        vm.send("summarise")
        settle()
        assertEquals(listOf("ticket-0"), backend.requests.single().uploads)
        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `removing an uploaded attachment deletes its upload, and the same file is not added twice`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.addFiles(listOf(notes))
        vm.addFiles(listOf(notes, notes))
        assertEquals(listOf(notes), vm.state.value.files)
        advanceUntilIdle()
        assertEquals(listOf("ticket-0"), backend.uploaded)

        vm.removeFile(notes.uri)
        advanceUntilIdle()
        assertTrue(vm.state.value.files.isEmpty())
        assertTrue(vm.state.value.uploads.isEmpty())
        assertEquals(listOf("ticket-0"), backend.discarded)
    }

    @Test
    fun `signing in or out drops attachments and deletes what they already uploaded`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.addFiles(listOf(notes))
        advanceUntilIdle()

        vm.onIdentityChanged()
        advanceUntilIdle()
        assertTrue(vm.state.value.files.isEmpty())
        assertTrue(vm.state.value.uploads.isEmpty())
        assertEquals(listOf("ticket-0"), backend.discarded)
    }

    @Test
    fun `an attachment refused for storage shows the storage prompt and blocks sending`() = runTest(dispatcher) {
        val backend = FakeBackend().apply {
            uploadError = ApiException(413, "Storage is full.", code = ApiException.STORAGE_LIMIT_CODE, tier = "guest", used = 5, limit = 5)
        }
        val vm = newViewModel(backend)
        vm.addFiles(listOf(notes))
        advanceUntilIdle()

        val info = StorageLimitInfo("guest", 5, 5)
        assertEquals(info, vm.state.value.storageLimit)
        assertEquals(FileUpload.Failed(info), vm.state.value.uploads[notes.uri])
        assertTrue(vm.state.value.uploadsPending)
        vm.send("hi")
        advanceUntilIdle()
        assertTrue(backend.requests.isEmpty())
        assertEquals(listOf(notes), vm.state.value.files)
    }

    @Test
    fun `an image is refused while the model cannot read images, and accepted in image mode`() = runTest(dispatcher) {
        val vm = newViewModel(FakeBackend())

        vm.addFiles(listOf(photo))
        assertTrue(vm.state.value.files.isEmpty())
        assertEquals(ComposerNotice.Rejected(AttachError.NotAdded(AttachError.ModelCannotReadImages)), vm.state.value.notice)

        vm.setImageMode(true)
        vm.addFiles(listOf(photo))
        assertEquals(listOf(photo), vm.state.value.files)
        assertNull(vm.state.value.notice)

        // 关掉图片模式后，这张图对当前模型又不能用了：留在输入栏里，但不能发送。
        vm.setImageMode(false)
        assertEquals(AttachError.ModelCannotReadImages, vm.state.value.filesError)
        vm.send("describe")
        advanceUntilIdle()
        assertTrue(vm.state.value.messages.isEmpty())
    }

    @Test
    fun `image result keeps the stored attachment id before history arrives`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        backend.imageResult = ImageResult(
            sessionId = "img-1", image = GeneratedImagePayload("data:image/png;base64,AAAA", id = "attachment-1", modelLabel = "Nano Banana 3"),
        )
        vm.setImageMode(true)
        vm.send("a red kite")
        advanceUntilIdle()
        assertEquals("attachment-1", vm.state.value.messages.last().images.single().id)
        assertEquals("Nano Banana 3", vm.state.value.messages.last().images.single().modelLabel)
    }

    @Test
    fun `an immediate refresh keeps only the matching delivered image for the UI handoff`() {
        val inline = GeneratedImageDto("a", "data:image/png;base64,AAAA")
        val saved = GeneratedImageDto("a", "/api/attachments/a/image")
        val old = listOf(UiMessage("local-1", MessageRole.Assistant, "", images = listOf(inline)))
        val loaded = listOf(UiMessage("db-1", MessageRole.Assistant, "", images = listOf(saved)))
        val merged = carryLocalKeys(old, loaded)
        assertEquals(inline, withDeliveredImage(old, merged).single().images.single())
        assertEquals(saved, merged.single().images.single())
        val other = GeneratedImageDto("b", "/api/attachments/b/image")
        val changed = listOf(loaded.single().copy(images = listOf(other)))
        assertEquals(other, withDeliveredImage(old, carryLocalKeys(old, changed)).single().images.single())
    }

    @Test
    fun `image mode sends the prompt to the image API and shows the result`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        vm.setImageMode(true)
        backend.stored = listOf(MessageDto("db-1", "USER", "a red kite"), MessageDto("db-2", "ASSISTANT", ""))

        vm.send("a red kite")
        assertTrue(vm.state.value.messages.last().generatingImage)
        advanceUntilIdle()

        assertTrue(backend.requests.isEmpty())
        assertEquals("a red kite", backend.imageRequests.single().message)
        assertEquals("img-1", vm.state.value.activeSessionId)
        assertFalse(vm.state.value.sending)
        assertEquals(listOf("db-1", "db-2"), vm.state.value.messages.map { it.id })
    }

    @Test
    fun `a usage limit shows the server sentence as the answer, not as a failure`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)
        val limit = "You've used today's free messages. Sign in for more, or try again tomorrow."
        backend.streamError = ApiException(429, limit, code = ApiException.USAGE_LIMIT_CODE, tier = "guest", kind = "chat")

        vm.send("hi")
        advanceUntilIdle()

        val assistant = vm.state.value.messages.last()
        assertEquals(limit, assistant.content)
        assertTrue(assistant.usageLimit)
        assertEquals(null, assistant.errorDetail)
        assertFalse(assistant.streaming)
        assertFalse(vm.state.value.sending)
    }

    @Test
    fun `a failed image request ends the placeholder with the reason`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { imageResult = ImageResult(error = "No image today.") }
        val vm = newViewModel(backend)
        vm.setImageMode(true)

        vm.send("a red kite")
        advanceUntilIdle()

        val answer = vm.state.value.messages.last()
        assertFalse(answer.generatingImage)
        assertTrue(answer.images.isEmpty())
        // Failed image turns keep imageTurn/isImageAnswer=true and omit the text-chat model ID.
        assertTrue(answer.imageTurn)
        assertTrue(answer.isImageAnswer)
        assertNull(answer.modelId)
        assertEquals("No image today.", answer.errorDetail)
        assertFalse(vm.state.value.sending)

        // Even if a message carried a modelId, imageTurn=true keeps isImageAnswer=true after generatingImage clears.
        val syntheticFailedImage = UiMessage(
            id = "img-fail",
            role = MessageRole.Assistant,
            content = "",
            modelId = "a",
            generatingImage = false,
            imageTurn = true,
            errorDetail = "No image today.",
        )
        assertTrue(syntheticFailedImage.isImageAnswer)
    }

    @Test
    fun `the composer draft lives in the view model and clears only once the message is sent`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { uploadError = IOException("offline") }
        val vm = newViewModel(backend)
        vm.updateDraft("half-written question")
        // 切到笔记再回来时 ChatScreen 重新组合，草稿从 ViewModel 读回。
        vm.onIdentityChanged()
        advanceUntilIdle()
        assertEquals("half-written question", vm.draft)

        vm.addFiles(listOf(notes))
        advanceUntilIdle()
        vm.send(vm.draft)
        advanceUntilIdle()
        assertEquals("half-written question", vm.draft)

        backend.uploadError = null
        vm.retryUpload(notes.uri)
        advanceUntilIdle()
        vm.send(vm.draft)
        settle()
        assertEquals("", vm.draft)
        backend.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `the draft survives the process being recreated`() {
        val saved = androidx.lifecycle.SavedStateHandle()
        val first = ChatViewModel(FakeBackend(), MemorySettings(), flushIntervalMs = 10, savedState = saved)
        first.updateDraft("keep me")
        val second = ChatViewModel(FakeBackend(), MemorySettings(), flushIntervalMs = 10, savedState = saved)
        assertEquals("keep me", second.draft)
    }

    @Test
    fun `history keeps a failed image turn without reviving the drawing or changing another reply`() {
        val local = UiMessage("local-1", MessageRole.Assistant, "Caption", imageTurn = true)
        val saved = UiMessage("saved", MessageRole.Assistant, "Caption")
        val merged = carryLocalKeys(listOf(local), listOf(saved))
        assertTrue(merged.single().imageTurn)
        assertFalse(merged.single().generatingImage)
        assertTrue(carryLocalKeys(merged, listOf(saved)).single().imageTurn)
        assertFalse(carryLocalKeys(listOf(local), listOf(saved.copy(content = "Earlier"))).single().imageTurn)
    }

    @Test
    fun `reconcile keeps the list keys of the turn that was just sent`() {
        val old = listOf(
            UiMessage("cm0", MessageRole.Assistant, "Earlier"),
            UiMessage("local-1", MessageRole.User, "Q"),
            UiMessage("local-2", MessageRole.Assistant, "A"),
        )
        val loaded = listOf(
            UiMessage("cm0", MessageRole.Assistant, "Earlier"),
            UiMessage("cm1", MessageRole.User, "Q"),
            UiMessage("cm2", MessageRole.Assistant, "A"),
        )
        val merged = carryLocalKeys(old, loaded)
        assertEquals(listOf("cm0", "cm1", "cm2"), merged.map { it.id })
        assertEquals(listOf("cm0", "local-1", "local-2"), merged.map { it.key })
    }

    @Test
    fun `reconcile keeps local keys of earlier turns that already have stored ids`() {
        // 第一回合对账后：id 是服务端的，key 还是 local-*；第二回合刚发送。
        val old = listOf(
            UiMessage("cm1", MessageRole.User, "Q1", key = "local-1"),
            UiMessage("cm2", MessageRole.Assistant, "A1", key = "local-2"),
            UiMessage("local-3", MessageRole.User, "Q2"),
            UiMessage("local-4", MessageRole.Assistant, "A2"),
        )
        val loaded = listOf(
            UiMessage("cm1", MessageRole.User, "Q1"),
            UiMessage("cm2", MessageRole.Assistant, "A1"),
            UiMessage("cm3", MessageRole.User, "Q2"),
            UiMessage("cm4", MessageRole.Assistant, "A2"),
        )
        val merged = carryLocalKeys(old, loaded)
        assertEquals(listOf("cm1", "cm2", "cm3", "cm4"), merged.map { it.id })
        assertEquals(listOf("local-1", "local-2", "local-3", "local-4"), merged.map { it.key })
        // 只有这次换了 ID 的消息才需要搬保存状态。
        assertEquals(listOf("local-3" to "cm3", "local-4" to "cm4"), replacedLocalIds(old, merged))
    }

    @Test
    fun `reconcile reports replaced ids even when the answer is not on screen`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val renames = mutableListOf<Triple<String, String, String>>()
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, onMessageIdChanged = { s, from, to -> renames += Triple(s, from, to) })
        advanceUntilIdle()

        vm.send("hi")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Hello"))
        settle()
        val localIds = vm.state.value.messages.map { it.id }
        backend.stored = listOf(MessageDto("db-1", "USER", "hi"), MessageDto("db-2", "ASSISTANT", "Hello"))
        backend.events.close()
        advanceUntilIdle()

        assertEquals(listOf(Triple("s1", localIds[0], "db-1"), Triple("s1", localIds[1], "db-2")), renames)
        assertEquals(localIds, vm.state.value.messages.map { it.key })
    }

    @Test
    fun `character state tracks real turn lifecycle and clears immediately on stop`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10)
        advanceUntilIdle()

        assertEquals(CharacterState.Idle, vm.state.value.heroCharacterState())
        assertEquals(CharacterState.Typing, vm.state.value.heroCharacterState(isTyping = true))

        vm.send("hi")
        runCurrent()
        assertEquals(CharacterState.Thinking, vm.state.value.activeReplyCharacterState())

        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Hello"))
        settle()
        assertEquals(CharacterState.Responding, vm.state.value.activeReplyCharacterState())

        backend.stored = listOf(MessageDto("db-1", "USER", "hi"), MessageDto("db-2", "ASSISTANT", "Hello"))
        backend.events.close()
        runCurrent()
        advanceTimeBy(100)
        assertEquals(CharacterOutcome.Completed, vm.state.value.characterOutcome)
        assertEquals(CharacterState.Completed, vm.state.value.activeReplyCharacterState())

        advanceUntilIdle()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())

        // Stopping a turn clears Thinking/Responding without flashing Completed.
        backend.events = Channel(Channel.UNLIMITED)
        vm.send("stop me")
        runCurrent()
        assertEquals(CharacterState.Thinking, vm.state.value.activeReplyCharacterState())
        vm.stop()
        runCurrent()
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
        advanceUntilIdle()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())

        // Failed turn flashes Error briefly, then returns to Idle.
        backend.streamError = IOException("network down")
        vm.send("fail me")
        runCurrent()
        advanceTimeBy(100)
        assertEquals(CharacterOutcome.Error, vm.state.value.characterOutcome)
        assertEquals(CharacterState.Error, vm.state.value.activeReplyCharacterState())
        advanceUntilIdle()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
    }

    @Test
    fun `streamed failure after partial output flashes Error instead of Completed and preserves partial answer`() = runTest(dispatcher) {
        val backend = FakeBackend()
        val vm = newViewModel(backend)

        vm.send("explain photosynthesis")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Photosynthesis converts light"))
        settle()
        assertEquals(CharacterState.Responding, vm.state.value.activeReplyCharacterState())

        val errorSuffix = "\n\nRequest failed: Provider connection reset."
        backend.events.send(ChatStreamEvent.Delta(errorSuffix))
        backend.events.send(
            ChatStreamEvent.Activity(
                Json.parseToJsonElement("""{"type":"failure","id":"request-failure","offset":31,"detail":"Provider connection reset."}""").jsonObject,
            ),
        )
        backend.stored = listOf(
            MessageDto("db-1", "USER", "explain photosynthesis"),
            MessageDto(
                "db-2",
                "ASSISTANT",
                "Photosynthesis converts light$errorSuffix",
                activity = Json.parseToJsonElement("""[{"id":"request-failure","kind":"failure","offset":31,"detail":"Provider connection reset."}]"""),
            ),
        )
        backend.events.close()
        runCurrent()
        advanceTimeBy(100)
        runCurrent()

        assertEquals(CharacterOutcome.Error, vm.state.value.characterOutcome)
        assertEquals(CharacterState.Error, vm.state.value.activeReplyCharacterState())
        assertEquals("Photosynthesis converts light$errorSuffix", vm.state.value.messages.last().content)
        assertEquals(FailureInfo(31, "Provider connection reset."), vm.state.value.messages.last().failure)

        advanceUntilIdle()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
    }

    @Test
    fun `server-acknowledged stop after partial output ends idle and never flashes Completed`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { stopAcknowledged = true }
        val vm = newViewModel(backend)

        vm.send("write an essay")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Partial essay"))
        settle()
        assertEquals(CharacterState.Responding, vm.state.value.activeReplyCharacterState())

        vm.stop()
        runCurrent()
        assertEquals(listOf("s1"), backend.stops)
        assertTrue(vm.state.value.stopping)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
        assertNull(vm.state.value.characterOutcome)

        // Server saves partial answer and closes SSE stream normally.
        backend.stored = listOf(
            MessageDto("db-1", "USER", "write an essay"),
            MessageDto("db-2", "ASSISTANT", "Partial essay"),
        )
        backend.events.close()
        runCurrent()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())

        advanceTimeBy(100)
        runCurrent()
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())

        advanceUntilIdle()
        assertFalse(vm.state.value.sending)
        assertFalse(vm.state.value.stopping)
        assertNull(vm.state.value.characterOutcome)
        assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
        assertEquals("Partial essay", vm.state.value.messages.last().content)
    }

    @Test
    fun `outcome timers are scoped per session so sending in another chat never freezes an earlier chat error cue`() = runTest(dispatcher) {
        val backend = FakeBackend().apply {
            stored = listOf(MessageDto("u1", "USER", "earlier"))
            messagesHandler = { id ->
                if (id == "s2") listOf(MessageDto("o1", "USER", "other")) else stored
            }
        }
        val vm = newViewModel(backend)
        vm.openSession("s1")
        advanceUntilIdle()

        // Chat s1 fails -> 1100ms error cue starts on s1.
        backend.streamError = IOException("network down")
        vm.send("fail in s1")
        runCurrent()
        assertEquals(CharacterOutcome.Error, vm.state.value.characterOutcome)

        // 200ms later user switches to s2 and starts a live turn (clearing s2's outcome).
        advanceTimeBy(200)
        runCurrent()
        vm.openSession("s2")
        runCurrent()
        assertNull(vm.state.value.characterOutcome)

        backend.streamError = null
        backend.events = Channel(Channel.UNLIMITED)
        try {
            vm.send("work in s2")
            backend.events.send(ChatStreamEvent.Started("s2"))
            runCurrent()

            // Return to s1 at 600ms elapsed for s1 (while s2 is still waiting in background): s1 still shows Error.
            advanceTimeBy(400)
            runCurrent()
            vm.openSession("s1")
            runCurrent()
            assertEquals(CharacterOutcome.Error, vm.state.value.characterOutcome)
            assertEquals(CharacterState.Error, vm.state.value.activeReplyCharacterState())

            // At 1100ms total for s1 (500ms more), s1's own timer expires even while s2 is still waiting.
            advanceTimeBy(500)
            runCurrent()
            assertNull(vm.state.value.characterOutcome)
            assertEquals(CharacterState.Idle, vm.state.value.activeReplyCharacterState())
        } finally {
            // Clean up the running background stream on s2 even when an assertion above fails,
            // so its ticker cannot keep the test scheduler alive.
            vm.openSession("s2")
            runCurrent()
            vm.stop()
            advanceUntilIdle()
        }
    }
}
