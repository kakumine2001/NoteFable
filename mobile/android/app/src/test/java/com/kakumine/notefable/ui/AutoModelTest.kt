package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatStreamDone
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.NoteFableApi
import com.kakumine.notefable.data.NoteFableJson
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.SlidesWizardSource
import com.kakumine.notefable.ui.ChatViewModelTest.FakeBackend
import com.kakumine.notefable.ui.ChatViewModelTest.MemorySettings
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.CookieJar
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class AutoModelTest {
    private val dispatcher = StandardTestDispatcher()
    private val catalog = NoteFableJson.decodeFromString<ModelsResponse>(
        """
        {
          "defaultModel": "b",
          "models": [
            {"id":"a","label":"Model A","reasoningEfforts":["low","medium","high"]},
            {"id":"b","label":"Model B","reasoningEfforts":["low","high"],"defaultReasoning":"high"}
          ],
          "autoModel": {
            "id":"auto","label":"Auto","provider":"auto","supportsImageInput":true,
            "supportsWebSearch":true,"reasoningEfforts":["medium"],"defaultReasoning":"medium"
          }
        }
        """.trimIndent(),
    )

    @Before fun setUp() = Dispatchers.setMain(dispatcher)
    @After fun tearDown() = Dispatchers.resetMain()

    private fun TestScope.start(backend: FakeBackend, settings: MemorySettings = MemorySettings()): ChatViewModel {
        val vm = ChatViewModel(backend, settings, allowPrefetch = { false })
        advanceUntilIdle()
        return vm
    }

    @Test
    fun `auto is opt-in from the server and keeps manual preferences across app restarts`() = runTest(dispatcher) {
        val settings = MemorySettings().apply { modelId = "b"; reasoning = "low" }
        val backend = FakeBackend().apply { models = catalog }
        val vm = start(backend, settings)
        assertEquals(listOf("auto", "a", "b"), vm.state.value.models.map { it.id })
        assertEquals("b", vm.state.value.selectedModel?.id)
        assertEquals("low", vm.state.value.selectedReasoning)
        vm.selectModel("auto")
        vm.selectReasoning("medium") // 延迟到达的滑动事件也不能覆盖手动档位。
        assertEquals("auto", settings.modelId)
        assertEquals("low", settings.reasoning)
        assertNull(vm.state.value.selectedReasoning)

        backend.models = NoteFableJson.decodeFromString(
            """{"defaultModel":"b","models":[{"id":"a","label":"A"},{"id":"b","label":"B","reasoningEfforts":["low","high"]}]}""",
        )
        val legacy = start(backend, settings)
        legacy.selectModel("auto")
        assertEquals(listOf("a", "b"), legacy.state.value.models.map { it.id })
        assertEquals("b", legacy.state.value.selectedModel?.id)
        assertEquals("low", legacy.state.value.selectedReasoning)
        assertEquals("auto", settings.modelId)

        backend.models = catalog
        val restored = start(backend, settings)
        assertEquals("auto", restored.state.value.selectedModel?.id)
        restored.selectModel("a")
        assertEquals("low", restored.state.value.selectedReasoning)
        assertEquals("a", settings.modelId)
    }

    @Test
    fun `a real model registered with id auto remains manually selectable`() = runTest(dispatcher) {
        val backend = FakeBackend().apply {
            models = NoteFableJson.decodeFromString(
                """{"defaultModel":"auto","models":[{"id":"auto","provider":"openai","label":"Registered","reasoningEfforts":["low","high"],"defaultReasoning":"high"}]}""",
            )
        }
        val vm = start(backend)
        assertEquals("Registered", vm.state.value.selectedModel?.label)
        assertEquals("high", vm.state.value.selectedReasoning)
        vm.selectReasoning("low")
        assertEquals("low", vm.state.value.selectedReasoning)
    }

    @Test
    fun `a slider-only preference from an older app still applies to the real default`() = runTest(dispatcher) {
        val settings = MemorySettings().apply { reasoning = "low" }
        val backend = FakeBackend().apply { models = catalog }
        val vm = start(backend, settings)
        assertEquals("b", vm.state.value.selectedModel?.id)
        assertEquals("low", vm.state.value.selectedReasoning)
        vm.selectModel("auto")
        assertTrue(start(backend, settings).state.value.selectedModel!!.isAuto)
    }

    @Test
    fun `the first send waits for the advertised default if the catalog arrives late`() = runTest(dispatcher) {
        val server = FakeBackend()
        val catalogReady = CompletableDeferred<ModelsResponse>()
        val backend = object : ChatBackend by server {
            override suspend fun models() = catalogReady.await()
        }
        val vm = ChatViewModel(backend, MemorySettings())
        runCurrent()
        vm.send("first")
        runCurrent()
        assertTrue(server.requests.isEmpty())
        catalogReady.complete(catalog)
        runCurrent()
        assertEquals("auto", server.requests.single().model)
        assertNull(server.requests.single().reasoning)
        server.events.close()
        advanceUntilIdle()
    }

    @Test
    fun `stopping a queued send restores the draft and never dispatches after the catalog loads`() = runTest(dispatcher) {
        val server = FakeBackend()
        val gate = CompletableDeferred<ModelsResponse>()
        val vm = ChatViewModel(object : ChatBackend by server {
            override suspend fun models() = gate.await()
        }, MemorySettings())
        val file = LocalFile("content://notes", "notes.txt", "text/plain", 10)
        vm.addFiles(listOf(file))
        runCurrent()
        vm.send("first")
        runCurrent()
        assertTrue(vm.state.value.sending)
        vm.updateDraft("next")
        vm.stop()
        runCurrent()
        assertFalse(vm.state.value.sending)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals("first\n\nnext", vm.draft)
        assertEquals(listOf(file), vm.state.value.files)
        assertEquals(listOf("ticket-0"), server.discarded)
        gate.complete(catalog)
        advanceUntilIdle()
        assertTrue(server.requests.isEmpty())
    }

    @Test
    fun `a canceled edit survives navigating away before cancellation completes`() = runTest(dispatcher) {
        val server = FakeBackend().apply {
            sessionsHandler = { listOf(SessionSummary("s", "Chat")) }
            stored = listOf(MessageDto("u", "USER", "question"), MessageDto("r", "ASSISTANT", "answer"))
        }
        val gate = CompletableDeferred<ModelsResponse>()
        val vm = ChatViewModel(object : ChatBackend by server {
            override suspend fun models() = gate.await()
        }, MemorySettings(), allowPrefetch = { false })
        vm.openSession("s")
        runCurrent()
        vm.editMessage("u", "edited")
        runCurrent()
        vm.stop()
        vm.newChat()
        vm.updateDraft("new draft")
        gate.complete(catalog)
        advanceUntilIdle()
        assertTrue(server.requests.isEmpty())
        assertEquals("edited\n\nnew draft", vm.draft)
    }

    @Test
    fun `stopping a queued edit reopens the original conversation with the pending revision`() = runTest(dispatcher) {
        val server = FakeBackend().apply {
            sessionsHandler = { listOf(SessionSummary("s", "Chat")) }
            stored = listOf(MessageDto("u", "USER", "question"), MessageDto("r", "ASSISTANT", "answer"))
        }
        val gate = CompletableDeferred<ModelsResponse>()
        val vm = ChatViewModel(object : ChatBackend by server {
            override suspend fun models() = gate.await()
        }, MemorySettings(), allowPrefetch = { false })
        vm.openSession("s")
        runCurrent()
        vm.editMessage("u", "edited")
        runCurrent()
        vm.stop()
        runCurrent()
        gate.complete(catalog)
        advanceUntilIdle()
        assertEquals(listOf("u", "r"), vm.state.value.messages.map { it.id })
        assertEquals(RejectedEdit("u", "edited"), vm.state.value.rejectedEdit)
        assertTrue(server.requests.isEmpty())
        assertTrue(server.stops.isEmpty())
    }

    @Test
    fun `auto sends no placeholder effort and only the answer adopts the server choice`() = runTest(dispatcher) {
        val backend = FakeBackend().apply { models = catalog }
        val settings = MemorySettings()
        val vm = start(backend, settings)
        assertTrue(vm.state.value.supportsImages)
        assertNull(settings.modelId)
        vm.send("question")
        backend.events.send(ChatStreamEvent.Started("s"))
        backend.events.send(ChatStreamEvent.Delta("answer"))
        runCurrent()
        val request = backend.requests.single()
        assertEquals("auto", request.model)
        assertNull(request.reasoning)
        assertEquals("auto", request.webSearch)
        assertNull(vm.state.value.messages.last().modelId)
        assertNull(vm.state.value.messages.last().reasoningEffort)
        backend.events.send(ChatStreamEvent.Done(ChatStreamDone(
            "s", "u", "r", parentId = "root", versions = false, attachments = false, proposals = 0,
            model = "a", reasoningEffort = "HIGH",
        )))
        advanceUntilIdle()
        assertEquals("a", vm.state.value.messages.last().modelId)
        assertEquals("HIGH", vm.state.value.messages.last().reasoningEffort)
        assertEquals("auto", vm.state.value.selectedModel?.id)
        assertNull(settings.modelId)
        assertNull(settings.reasoning)

        vm.send("follow-up")
        runCurrent()
        assertEquals("auto", backend.requests.last().model)
        vm.selectModel("b")
        vm.selectReasoning("low")
        backend.events.send(ChatStreamEvent.Delta("next"))
        backend.events.send(ChatStreamEvent.Done(ChatStreamDone(
            "s", "u2", "r2", parentId = "r", versions = false, attachments = false, proposals = 0,
            model = "a", reasoningEffort = "MEDIUM",
        )))
        advanceUntilIdle()
        assertEquals("a", vm.state.value.messages.last().modelId)
        assertEquals("b", vm.state.value.selectedModel?.id)
        assertEquals("low", vm.state.value.selectedReasoning)
    }

    @Test
    fun `edits and retries use auto even when history has an actual model and a later refresh fails`() = runTest(dispatcher) {
        for (edit in listOf(false, true)) {
            val backend = FakeBackend().apply {
                models = catalog.copy(autoModel = catalog.autoModel!!.copy(supportsWebSearch = false, supportsImageInput = false))
                sessionsHandler = { listOf(SessionSummary("s", "Chat")) }
                stored = listOf(MessageDto("u", "USER", "question"), MessageDto("r", "ASSISTANT", "old", model = "a", reasoningEffort = "LOW"))
            }
            val vm = start(backend)
            vm.openSession("s")
            advanceUntilIdle()
            assertEquals("LOW", vm.state.value.messages.last().reasoningEffort)
            assertFalse(vm.state.value.supportsImages)
            backend.messagesHandler = { throw IOException("offline") }
            if (edit) vm.editMessage("u", "new question") else vm.regenerate("r")
            runCurrent()
            val request = backend.requests.single()
            assertEquals(if (edit) "u" else null, request.edit)
            assertEquals(if (edit) null else "r", request.regenerate)
            assertEquals("auto", request.model)
            assertNull(request.reasoning)
            assertEquals("off", request.webSearch)
            assertNull(vm.state.value.messages.last().modelId)
            backend.events.send(ChatStreamEvent.Delta("new answer"))
            backend.events.send(ChatStreamEvent.Done(ChatStreamDone("s", "u2", "r2", model = "b", reasoningEffort = "HIGH")))
            advanceUntilIdle()
            assertEquals("b", vm.state.value.messages.last().modelId)
            assertEquals("HIGH", vm.state.value.messages.last().reasoningEffort)
            assertEquals("auto", vm.state.value.selectedModel?.id)
        }
    }

    @Test
    fun `an inactive or unrelated completion cannot supply a model for this answer`() = runTest(dispatcher) {
        val saved = ChatStreamDone("s", "u", "r", model = "b", reasoningEffort = "LOW")
        for (ignored in listOf(saved.copy(active = false), saved.copy(sessionId = "other"))) {
            val backend = FakeBackend().apply { models = catalog }
            val vm = start(backend)
            vm.send("question")
            backend.events.send(ChatStreamEvent.Started("s"))
            backend.events.send(ChatStreamEvent.Delta("answer"))
            backend.events.send(ChatStreamEvent.Done(ignored))
            advanceUntilIdle()
            assertNull(vm.state.value.messages.last().modelId)
            assertNull(vm.state.value.messages.last().reasoningEffort)
        }
    }

    @Test
    fun `both cold URLs and warm workspace commands pass auto without reasoning`() = runTest(dispatcher) {
        val state = start(FakeBackend().apply { models = catalog }).state.value
        val model = state.selectedModel?.id
        val effort = state.selectedReasoning
        val api = NoteFableApi("https://example.test", CookieJar.NO_COOKIES)
        assertEquals("https://example.test/note-embed?page=p&model=auto", api.noteEmbedUrl("p", null, model, effort))
        assertEquals("https://example.test/note-embed?warm=1&model=auto", api.slidesWizardUrl(null, model, effort))
        for (script in listOf(
            NoteEmbedBridge.openPageScript("p", model = model, reasoning = effort),
            NoteEmbedBridge.slidesWizardOpenScript(SlidesWizardSource.New(), model, effort),
            NoteEmbedBridge.aiGenerateOpenScript(AiGenerateTarget(), model, effort),
        )) {
            assertTrue(requireNotNull(script).contains("\"model\":\"auto\""))
            assertFalse(script.contains("reasoning"))
        }
    }
}
