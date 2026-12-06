package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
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
class ChatViewModelPrefetchTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    private class Backend : ChatBackend {
        var sessionsList: List<SessionSummary> = emptyList()
        val messageRequests = mutableListOf<String>()
        var messagesHandler: suspend (sessionId: String) -> List<MessageDto> = { emptyList() }

        override suspend fun sessions(): List<SessionSummary> = sessionsList
        override suspend fun messages(sessionId: String): List<MessageDto> {
            messageRequests += sessionId
            return messagesHandler(sessionId)
        }
        override suspend fun models() = ModelsResponse(defaultModel = "a")
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> = emptyFlow()
        override suspend fun generateImage(request: ChatRequest) = ImageResult()
        override suspend fun prepareUploads(files: List<LocalFile>) = UploadPlan(emptyList<UploadSlot>(), "local")
        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) = Unit
        override suspend fun discardUploads(tickets: List<String>) = Unit
        override fun absoluteUrl(path: String) = path
    }

    private fun session(id: String, updatedAt: String) =
        SessionSummary(id = id, title = id, updatedAt = updatedAt)

    @Test
    fun `idle prefetch loads the top 3 conversations one at a time silently without touching the screen`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(
                session("s1", "2026-12-04T00:00:00Z"),
                session("s2", "2026-12-03T00:00:00Z"),
                session("s3", "2026-12-02T00:00:00Z"),
                session("s4", "2026-12-01T00:00:00Z"),
            )
        }
        val gates = mapOf(
            "s1" to CompletableDeferred<List<MessageDto>>(),
            "s2" to CompletableDeferred<List<MessageDto>>(),
            "s3" to CompletableDeferred<List<MessageDto>>(),
        )
        backend.messagesHandler = { id -> gates[id]?.await() ?: emptyList() }

        val vm = ChatViewModel(backend, MemorySettings(), prefetchDelayMs = 400L)
        runCurrent()
        // Sessions loaded, idle delay hasn't elapsed yet.
        assertEquals(emptyList<String>(), backend.messageRequests)

        advanceTimeBy(400L)
        runCurrent()
        // Only the 1st conversation starts before it finishes (strictly sequential).
        assertEquals(listOf("s1"), backend.messageRequests)
        assertNull(vm.state.value.activeSessionId)
        assertFalse(vm.state.value.messagesLoading)
        assertFalse(vm.state.value.messagesFailed)
        assertNull(vm.state.value.notice)

        gates["s1"]!!.complete(listOf(MessageDto("m1", "USER", "hello 1")))
        runCurrent()
        assertEquals(listOf("s1", "s2"), backend.messageRequests)

        // s2 is an empty conversation; s3 fails silently.
        gates["s2"]!!.complete(emptyList())
        runCurrent()
        assertEquals(listOf("s1", "s2", "s3"), backend.messageRequests)

        gates["s3"]!!.completeExceptionally(IOException("offline"))
        advanceUntilIdle()
        // Does not touch screen, does not pull in s4.
        assertEquals(listOf("s1", "s2", "s3"), backend.messageRequests)
        assertNull(vm.state.value.activeSessionId)
        assertFalse(vm.state.value.messagesLoading)
        assertFalse(vm.state.value.messagesFailed)
        assertNull(vm.state.value.notice)

        // Opening s1 shows cached message immediately without loading spinner.
        val openGate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { openGate.await() }
        vm.openSession("s1")
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("hello 1"), vm.state.value.messages.map { it.content })
        openGate.complete(listOf(MessageDto("m1", "USER", "hello 1")))
        advanceUntilIdle()

        // Opening s2 (cached empty list) ALSO counts as a cache hit without loading spinner.
        val emptyRefreshGate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { emptyRefreshGate.await() }
        vm.openSession("s2")
        assertFalse(vm.state.value.messagesLoading)
        assertTrue(vm.state.value.messages.isEmpty())
        emptyRefreshGate.complete(emptyList())
        advanceUntilIdle()

        // Opening s3 (prefetch failed silently, not cached) shows normal loading state.
        val s3Gate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { s3Gate.await() }
        vm.openSession("s3")
        assertTrue(vm.state.value.messagesLoading)
        s3Gate.complete(listOf(MessageDto("m3", "USER", "loaded 3")))
        advanceUntilIdle()
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("loaded 3"), vm.state.value.messages.map { it.content })
    }

    @Test
    fun `empty cached conversation is a hit on openSession while openSessionAt still waits for a missing reveal message`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(session("empty", "2026-12-04T00:00:00Z"))
            messagesHandler = { emptyList() }
        }
        val vm = ChatViewModel(backend, MemorySettings(), prefetchDelayMs = 100L)
        advanceUntilIdle()

        // Normal open hits empty cache immediately.
        val refreshGate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { refreshGate.await() }
        vm.openSession("empty")
        assertFalse(vm.state.value.messagesLoading)
        assertTrue(vm.state.value.messages.isEmpty())
        refreshGate.complete(emptyList())
        advanceUntilIdle()

        // Reveal targeting a message not in the empty cache MUST wait (messagesLoading = true) until server responds.
        val revealGate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { revealGate.await() }
        vm.openSessionAt("empty", "m-remote")
        assertTrue(vm.state.value.messagesLoading)
        assertEquals("m-remote", vm.state.value.reveal?.messageId)
        revealGate.complete(listOf(MessageDto("m-remote", "USER", "from another device")))
        advanceUntilIdle()
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("m-remote"), vm.state.value.messages.map { it.id })
    }

    @Test
    fun `opening a conversation while its prefetch is in flight adopts that request for loaded 404 error and switch-away`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(
                session("s1", "2026-12-04T00:00:00Z"),
                session("s2", "2026-12-03T00:00:00Z"),
                session("s3", "2026-12-02T00:00:00Z"),
            )
        }
        val gates = mutableMapOf(
            "s1" to CompletableDeferred<List<MessageDto>>(),
            "s2" to CompletableDeferred<List<MessageDto>>(),
            "s3" to CompletableDeferred<List<MessageDto>>(),
        )
        backend.messagesHandler = { id -> gates[id]!!.await() }

        val vm = ChatViewModel(backend, MemorySettings(), prefetchDelayMs = 100L)
        advanceTimeBy(100L)
        runCurrent()
        // s1 prefetch is in flight.
        assertEquals(listOf("s1"), backend.messageRequests)

        // Open s1 while prefetch is in flight: adopts it instead of sending a 2nd request.
        vm.openSession("s1")
        runCurrent()
        assertTrue(vm.state.value.messagesLoading)
        assertEquals(listOf("s1"), backend.messageRequests)

        gates["s1"]!!.complete(listOf(MessageDto("m1", "USER", "adopted")))
        runCurrent()
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("adopted"), vm.state.value.messages.map { it.content })

        // Now s2 prefetch has started; open s2 and return 404 -> unbinds to new chat with LoadFailed notice.
        assertEquals(listOf("s1", "s2"), backend.messageRequests)
        vm.openSession("s2")
        runCurrent()
        assertEquals(listOf("s1", "s2"), backend.messageRequests)
        gates["s2"]!!.completeExceptionally(ApiException(404, "Session not found."))
        runCurrent()
        assertNull(vm.state.value.activeSessionId)
        assertEquals(ComposerNotice.LoadFailed, vm.state.value.notice)

        // Now s3 prefetch has started; open s3, then switch back to s1 -> prefetch is NOT cancelled and still caches s3.
        assertEquals(listOf("s1", "s2", "s3"), backend.messageRequests)
        vm.openSession("s3")
        runCurrent()
        assertEquals(listOf("s1", "s2", "s3"), backend.messageRequests)
        gates["s1"] = CompletableDeferred()
        vm.openSession("s1")
        runCurrent()
        // s3 finishes in background while viewing s1 -> silently populates s3 cache.
        gates["s3"]!!.complete(listOf(MessageDto("m3", "USER", "bg3")))
        gates["s1"]!!.complete(listOf(MessageDto("m1", "USER", "adopted")))
        advanceUntilIdle()

        // Re-opening s3 hits cache immediately.
        val s3Refresh = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { s3Refresh.await() }
        vm.openSession("s3")
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("bg3"), vm.state.value.messages.map { it.content })
        s3Refresh.complete(listOf(MessageDto("m3", "USER", "bg3")))
        advanceUntilIdle()
    }

    @Test
    fun `adopting a failing in-flight prefetch shows retry state matching normal load`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(session("s1", "2026-12-04T00:00:00Z"))
        }
        val gate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { gate.await() }

        val vm = ChatViewModel(backend, MemorySettings(), prefetchDelayMs = 100L)
        advanceTimeBy(100L)
        runCurrent()
        assertEquals(listOf("s1"), backend.messageRequests)

        vm.openSession("s1")
        runCurrent()
        assertEquals(listOf("s1"), backend.messageRequests)

        gate.completeExceptionally(IOException("boom"))
        advanceUntilIdle()
        assertFalse(vm.state.value.messagesLoading)
        assertTrue(vm.state.value.messagesFailed)
    }

    @Test
    fun `idle prefetch excludes unpinned in-project conversations and prefetches visible sidebar top 3`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(
                SessionSummary("proj-chat", "In project", projectId = "proj-1", updatedAt = "2026-12-09T00:00:00Z"),
                SessionSummary("pinned-proj", "Pinned in project", pinned = true, projectId = "proj-1", updatedAt = "2026-12-01T00:00:00Z"),
                SessionSummary("loose-1", "Loose 1", updatedAt = "2026-12-05T00:00:00Z"),
                SessionSummary("orphan", "Orphan", projectId = "removed-proj", updatedAt = "2026-12-04T00:00:00Z"),
                SessionSummary("loose-2", "Loose 2", updatedAt = "2026-12-03T00:00:00Z"),
            )
            messagesHandler = { id -> listOf(MessageDto("m-$id", "USER", id)) }
        }
        val vm = ChatViewModel(backend, MemorySettings(), prefetchDelayMs = 100L)
        vm.knownProjectIds = { setOf("proj-1") }
        advanceUntilIdle()

        assertEquals(listOf("pinned-proj", "loose-1", "orphan"), backend.messageRequests)
    }

    @Test
    fun `skips all prefetching when network policy disallows it and cancels in-flight prefetches on identity change`() = runTest(dispatcher) {
        val backend = Backend().apply {
            sessionsList = listOf(session("s1", "2026-12-04T00:00:00Z"))
        }
        var allowed = false
        val gate = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { gate.await() }

        val vm = ChatViewModel(backend, MemorySettings(), allowPrefetch = { allowed }, prefetchDelayMs = 100L)
        advanceUntilIdle()
        assertEquals(emptyList<String>(), backend.messageRequests)

        // Allow network and refresh -> starts prefetch for s1.
        allowed = true
        vm.refreshSessions()
        advanceTimeBy(100L)
        runCurrent()
        assertEquals(listOf("s1"), backend.messageRequests)

        // Identity changes before s1 completes -> old prefetch is cancelled and stale result cannot populate cache.
        backend.sessionsList = listOf(session("s2", "2026-12-05T00:00:00Z"))
        val gate2 = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { id -> if (id == "s1") gate.await() else gate2.await() }
        vm.onIdentityChanged()
        gate.complete(listOf(MessageDto("stale", "USER", "old account")))
        advanceTimeBy(100L)
        runCurrent()

        // New identity prefetches s2; s1 from old identity is NOT cached.
        assertEquals(listOf("s1", "s2"), backend.messageRequests)
        gate2.complete(listOf(MessageDto("new-m", "USER", "new account")))
        advanceUntilIdle()

        val s1Probe = CompletableDeferred<List<MessageDto>>()
        backend.messagesHandler = { s1Probe.await() }
        vm.openSession("s1")
        assertTrue(vm.state.value.messagesLoading)
        assertTrue(vm.state.value.messages.isEmpty())
        s1Probe.complete(emptyList())
        advanceUntilIdle()
    }
}
