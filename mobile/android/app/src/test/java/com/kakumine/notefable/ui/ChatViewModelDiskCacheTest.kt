package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamDone
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.IdentitySnapshot
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.PersistentCache
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.builtins.ListSerializer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** 测试用的磁盘缓存：写入同步做完（Unconfined）。 */
internal fun testDataCache(root: File, identity: () -> IdentitySnapshot = { IdentitySnapshot(0, "fp") }) = PersistentCache(
    root,
    identity = identity,
    scope = CoroutineScope(Dispatchers.Unconfined),
    io = Dispatchers.Unconfined,
)

/** 聊天的磁盘缓存：冷启动先显示、服务端回来后换掉并写回、完成事件接上这一回合、404 和账号不同时丢掉。 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelDiskCacheTest {
    private val dispatcher = StandardTestDispatcher()
    private lateinit var root: File

    private val sessionList = ListSerializer(SessionSummary.serializer())
    private val messageList = ListSerializer(MessageDto.serializer())

    @Before
    fun setUp() {
        Dispatchers.setMain(dispatcher)
        root = Files.createTempDirectory("chat-disk-cache").toFile()
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        root.deleteRecursively()
    }

    private class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    private class Backend : ChatBackend {
        var sessionsHandler: suspend () -> List<SessionSummary> = { emptyList() }
        var messagesHandler: suspend (String) -> List<MessageDto> = { emptyList() }
        val messageCalls = mutableListOf<String>()
        val events = Channel<ChatStreamEvent>(Channel.UNLIMITED)

        override suspend fun sessions() = sessionsHandler()
        override suspend fun messages(sessionId: String): List<MessageDto> {
            messageCalls += sessionId
            return messagesHandler(sessionId)
        }
        override suspend fun models() = ModelsResponse(defaultModel = "a")
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> = events.receiveAsFlow()
        override suspend fun generateImage(request: ChatRequest) = ImageResult()
        override suspend fun prepareUploads(files: List<LocalFile>) = UploadPlan(emptyList<UploadSlot>(), "local")
        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) = Unit
        override suspend fun discardUploads(tickets: List<String>) = Unit
        override fun absoluteUrl(path: String) = "https://example.test$path"
    }

    private suspend fun seed(cache: PersistentCache, sessions: List<SessionSummary>, histories: Map<String, List<MessageDto>>) {
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions, sessionList, cache.token())
        for ((id, list) in histories) cache.store(PersistentCache.Kind.Messages, id, list, messageList, cache.token())
        cache.awaitWrites()
    }

    private val cachedHistory = listOf(MessageDto("u0", "USER", "cached question"), MessageDto("a0", "ASSISTANT", "cached answer"))

    @Test
    fun `cold launch shows cached chats and history at once, then swaps in and stores the server version`() = runTest(dispatcher) {
        seed(testDataCache(root), listOf(SessionSummary("s1", "Cached chat")), mapOf("s1" to cachedHistory))
        val cache = testDataCache(root)
        val backend = Backend()
        val sessionsGate = CompletableDeferred<List<SessionSummary>>()
        val messagesGate = CompletableDeferred<List<MessageDto>>()
        backend.sessionsHandler = { sessionsGate.await() }
        backend.messagesHandler = { messagesGate.await() }

        val vm = ChatViewModel(backend, MemorySettings(), dataCache = cache)
        advanceUntilIdle()
        assertEquals(listOf("Cached chat"), vm.state.value.sessions.map { it.title })
        assertFalse(vm.state.value.sessionsLoading)

        vm.openSession("s1")
        advanceUntilIdle()
        assertEquals(listOf("cached question", "cached answer"), vm.state.value.messages.map { it.content })
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("s1"), backend.messageCalls)

        val server = cachedHistory + listOf(MessageDto("u1", "USER", "from another device"), MessageDto("a1", "ASSISTANT", "new answer"))
        messagesGate.complete(server)
        sessionsGate.complete(listOf(SessionSummary("s1", "Renamed elsewhere"), SessionSummary("s2", "Second")))
        advanceUntilIdle()
        advanceTimeBy(1_000)
        advanceUntilIdle()

        assertEquals(server.map { it.content }, vm.state.value.messages.map { it.content })
        assertEquals(listOf("Renamed elsewhere", "Second"), vm.state.value.sessions.map { it.title })
        assertEquals(server, cache.read(PersistentCache.Kind.Messages, "s1", messageList))
        assertEquals(listOf("s1", "s2"), cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessionList)?.map { it.id })
    }

    @Test
    fun `a cached chat the server no longer has (404) is evicted and the screen falls back to a new chat`() = runTest(dispatcher) {
        seed(testDataCache(root), listOf(SessionSummary("s1", "Gone")), mapOf("s1" to cachedHistory))
        val cache = testDataCache(root)
        val backend = Backend()
        val messagesGate = CompletableDeferred<List<MessageDto>>()
        backend.sessionsHandler = { listOf(SessionSummary("s1", "Gone")) }
        backend.messagesHandler = { messagesGate.await() }
        val vm = ChatViewModel(backend, MemorySettings(), dataCache = cache)
        advanceUntilIdle()

        vm.openSession("s1")
        advanceUntilIdle()
        assertEquals(2, vm.state.value.messages.size)
        messagesGate.completeExceptionally(ApiException(404, "Session not found."))
        advanceUntilIdle()

        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals(ComposerNotice.LoadFailed, vm.state.value.notice)
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messageList))
    }

    @Test
    fun `a failed refresh keeps showing the cached history with a notice instead of an error screen`() = runTest(dispatcher) {
        seed(testDataCache(root), listOf(SessionSummary("s1", "Offline")), mapOf("s1" to cachedHistory))
        val backend = Backend()
        val messagesGate = CompletableDeferred<List<MessageDto>>()
        backend.sessionsHandler = { listOf(SessionSummary("s1", "Offline")) }
        backend.messagesHandler = { messagesGate.await() }
        val vm = ChatViewModel(backend, MemorySettings(), dataCache = testDataCache(root))
        advanceUntilIdle()
        vm.openSession("s1")
        advanceUntilIdle()
        messagesGate.completeExceptionally(java.io.IOException("offline"))
        advanceUntilIdle()

        assertEquals(2, vm.state.value.messages.size)
        assertFalse(vm.state.value.messagesFailed)
        assertEquals(ComposerNotice.LoadFailed, vm.state.value.notice)
    }

    @Test
    fun `a turn reconciled from the done event is appended to the stored history without reloading`() = runTest(dispatcher) {
        val cache = testDataCache(root)
        val backend = Backend()
        backend.sessionsHandler = { listOf(SessionSummary("s1", "Chat")) }
        backend.messagesHandler = { cachedHistory }
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, dataCache = cache)
        advanceUntilIdle()
        vm.openSession("s1")
        advanceUntilIdle()
        backend.messageCalls.clear()

        vm.send("next question")
        backend.events.send(ChatStreamEvent.Started("s1"))
        backend.events.send(ChatStreamEvent.Delta("Streamed answer"))
        advanceTimeBy(100)
        runCurrent()
        // 回答进行中：磁盘上还是之前的版本（不存进行中的回答和本机 ID）。
        assertEquals(cachedHistory, cache.read(PersistentCache.Kind.Messages, "s1", messageList))
        backend.events.send(
            ChatStreamEvent.Done(
                ChatStreamDone(
                    sessionId = "s1", userMessageId = "cu1", assistantMessageId = "ca1", parentId = "a0", active = true,
                    versions = false, attachments = false, proposals = 0, thinkingMs = 1200, model = "saved-model",
                ),
            ),
        )
        backend.events.close()
        advanceUntilIdle()

        assertTrue(backend.messageCalls.isEmpty())
        val stored = cache.read(PersistentCache.Kind.Messages, "s1", messageList)!!
        assertEquals(listOf("u0", "a0", "cu1", "ca1"), stored.map { it.id })
        assertEquals(listOf("USER", "ASSISTANT", "USER", "ASSISTANT"), stored.map { it.role })
        assertEquals("next question", stored[2].content)
        assertEquals("Streamed answer", stored[3].content)
        assertEquals("saved-model", stored[3].model)
        assertEquals(1200L, stored[3].thinkingMs)
    }

    @Test
    fun `an account mismatch drops cached chats the server has not confirmed yet`() = runTest(dispatcher) {
        val first = testDataCache(root)
        first.verifyAccount(PersistentCache.accountTag("old@example.com"), first.token())
        seed(first, listOf(SessionSummary("s1", "Someone else's chat")), mapOf("s1" to cachedHistory))
        val cache = testDataCache(root)
        val backend = Backend()
        val sessionsGate = CompletableDeferred<List<SessionSummary>>()
        backend.sessionsHandler = { sessionsGate.await() }
        backend.messagesHandler = { CompletableDeferred<List<MessageDto>>().await() }
        val vm = ChatViewModel(backend, MemorySettings(), dataCache = cache)
        advanceUntilIdle()
        vm.openSession("s1")
        advanceUntilIdle()
        assertEquals(1, vm.state.value.sessions.size)
        assertEquals(2, vm.state.value.messages.size)

        // /api/account：登录已过期（user: null）。
        assertTrue(cache.verifyAccount(PersistentCache.accountTag(null), cache.token()))
        runCurrent()

        assertTrue(vm.state.value.sessions.isEmpty())
        assertTrue(vm.state.value.messages.isEmpty())
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messageList))
    }

    @Test
    fun `a sessions response that arrives after the identity changed is not stored`() = runTest(dispatcher) {
        var identity = IdentitySnapshot(0, "fp")
        val cache = testDataCache(root) { identity }
        val backend = Backend()
        val sessionsGate = CompletableDeferred<List<SessionSummary>>()
        backend.sessionsHandler = { sessionsGate.await() }
        ChatViewModel(backend, MemorySettings(), dataCache = cache)
        runCurrent()

        // 请求还在路上时退出了：闸门 reset，界面清掉缓存。
        identity = IdentitySnapshot(1, "fp-guest")
        cache.removeAll()
        sessionsGate.complete(listOf(SessionSummary("s1", "Old account")))
        advanceUntilIdle()
        advanceTimeBy(1_000)
        advanceUntilIdle()

        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessionList))
    }

    @Test
    fun `deleting a chat removes its stored history`() = runTest(dispatcher) {
        seed(testDataCache(root), listOf(SessionSummary("s1", "Chat")), mapOf("s1" to cachedHistory))
        val cache = testDataCache(root)
        val backend = Backend()
        backend.sessionsHandler = { listOf(SessionSummary("s1", "Chat")) }
        val vm = ChatViewModel(backend, MemorySettings(), dataCache = cache)
        advanceUntilIdle()
        vm.onSessionDeleted("s1")
        advanceUntilIdle()
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messageList))
    }
}
