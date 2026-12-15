package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.ChatRequest
import com.kakumine.notefable.data.ChatStreamEvent
import com.kakumine.notefable.data.GeneratedImagePayload
import com.kakumine.notefable.data.ImageResult
import com.kakumine.notefable.data.IncomingShareRequest
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.ModelsResponse
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.UploadPlan
import com.kakumine.notefable.data.UploadSlot
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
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

/** 切换聊天、开新聊天时回答在后台继续（网页 page.tsx 的 streamingSessions / sessionMessagesRef）。 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatViewModelBackgroundTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private class MemorySettings : SettingsStore {
        override var modelId: String? = null
        override var reasoning: String? = null
    }

    /** 每个请求一条自己的流，按发送顺序编号。 */
    private class Backend : ChatBackend {
        val requests = mutableListOf<ChatRequest>()
        val streams = mutableListOf<Channel<ChatStreamEvent>>()
        val stored = mutableMapOf<String, List<MessageDto>>()
        val messageCalls = mutableListOf<String>()
        var messagesGate: CompletableDeferred<Unit>? = null
        var messagesError: Throwable? = null
        var imageGate = CompletableDeferred<ImageResult>()

        override suspend fun sessions(): List<SessionSummary> = emptyList()
        override suspend fun messages(sessionId: String): List<MessageDto> {
            messageCalls += sessionId
            messagesGate?.await()
            messagesError?.let { throw it }
            return stored[sessionId] ?: emptyList()
        }
        override suspend fun models(): ModelsResponse = ModelsResponse(defaultModel = "")
        override fun absoluteUrl(path: String) = "https://example.test$path"
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> {
            requests += request
            val channel = Channel<ChatStreamEvent>(Channel.UNLIMITED)
            streams += channel
            return channel.receiveAsFlow()
        }
        override suspend fun generateImage(request: ChatRequest): ImageResult {
            requests += request
            return imageGate.await()
        }
        override suspend fun prepareUploads(files: List<LocalFile>) =
            UploadPlan(files.indices.map { UploadSlot("path-$it", "ticket-$it") }, "local")
        var uploadGate = CompletableDeferred<Unit>()
        val discarded = mutableListOf<String>()
        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) {
            uploadGate.await()
        }
        override suspend fun discardUploads(tickets: List<String>) {
            discarded += tickets
        }
    }

    private fun TestScope.settle() {
        advanceTimeBy(100)
        runCurrent()
    }

    private val created = mutableListOf<ChatViewModel>()

    private fun TestScope.newViewModel(backend: Backend, clock: () -> Long = { 0L }): ChatViewModel {
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, uploadClock = clock)
        created += vm
        advanceUntilIdle()
        return vm
    }

    /** 断言失败时还在跑的回答会让 runTest 收尾时的 advanceUntilIdle 永远等下去：先全部停掉。 */
    private fun test(body: suspend TestScope.() -> Unit) = runTest(dispatcher) {
        try {
            body()
        } finally {
            created.forEach { it.onIdentityChanged() }
        }
    }

    private fun ChatViewModel.contents() = state.value.messages.map { it.content }

    @Test
    fun `a new chat keeps generating after starting another new chat, and moves to its session id`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("first")
        settle()
        // 还没拿到 X-Session-Id 就开了新聊天：新聊天是空的，可以直接发。
        vm.newChat()
        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        assertFalse(vm.state.value.sending)

        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("one"))
        settle()
        // 迁到 s1 的是第一个聊天，不是现在看着的新聊天。
        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals(setOf("s1"), vm.state.value.generatingSessionIds)

        vm.send("second")
        settle()
        assertEquals(2, backend.requests.size)
        assertNull(backend.requests[1].sessionId)
        backend.streams[1].send(ChatStreamEvent.Started("s2"))
        backend.streams[1].send(ChatStreamEvent.Delta("two"))
        settle()
        assertEquals("s2", vm.state.value.activeSessionId)
        assertEquals(listOf("second", "two"), vm.contents())
        assertEquals(setOf("s1", "s2"), vm.state.value.generatingSessionIds)

        // 回到 s1：显示它的进行中状态，不去读历史。
        val callsBefore = backend.messageCalls.size
        vm.openSession("s1")
        assertEquals(listOf("first", "one"), vm.contents())
        assertTrue(vm.state.value.sending)
        assertTrue(vm.state.value.messages.last().streaming)
        assertFalse(vm.state.value.messagesLoading)
        settle()
        assertEquals(callsBefore, backend.messageCalls.size)

        // 停止只停当前聊天。
        vm.stop()
        advanceTimeBy(50)
        runCurrent()
        assertFalse(vm.state.value.sending)
        assertEquals(setOf("s2"), vm.state.value.generatingSessionIds)
        backend.streams[1].send(ChatStreamEvent.Delta(" more"))
        settle()
        vm.openSession("s2")
        assertEquals(listOf("second", "two more"), vm.contents())
        assertTrue(vm.state.value.sending)
        backend.streams[1].close()
        advanceUntilIdle()
    }

    @Test
    fun `a chat finishing in the background reconciles only its own cache`() = test {
        val backend = Backend()
        backend.stored["s9"] = listOf(MessageDto("o-1", "USER", "other chat"))
        val vm = newViewModel(backend)

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("answer"))
        settle()
        vm.openSession("s9")
        settle()
        assertEquals(listOf("other chat"), vm.contents())

        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "q"), MessageDto("db-2", "ASSISTANT", "answer", thinkingMs = 900))
        backend.streams[0].close()
        advanceUntilIdle()
        // 当前看着的聊天不受影响。
        assertEquals(listOf("other chat"), vm.contents())
        assertTrue(vm.state.value.generatingSessionIds.isEmpty())

        // 回到 s1：先显示对账后的缓存，再静默刷新，不出现加载中。
        backend.messagesGate = CompletableDeferred()
        vm.openSession("s1")
        assertFalse(vm.state.value.messagesLoading)
        assertEquals(listOf("db-1", "db-2"), vm.state.value.messages.map { it.id })
        assertEquals(900L, vm.state.value.messages.last().thinkingMs)
        backend.messagesGate!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("db-1", "db-2"), vm.state.value.messages.map { it.id })
    }

    @Test
    fun `another chat can send while one is generating`() = test {
        val backend = Backend()
        backend.stored["s5"] = listOf(MessageDto("o-1", "USER", "old"))
        val vm = newViewModel(backend)

        vm.send("first")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        settle()
        vm.openSession("s5")
        settle()
        vm.send("second")
        settle()

        assertEquals(2, backend.requests.size)
        assertEquals("s5", backend.requests[1].sessionId)
        assertEquals(setOf("s1", "s5"), vm.state.value.generatingSessionIds)
        // 同一个聊天里在回答结束前不能再发。
        vm.send("third")
        settle()
        assertEquals(2, backend.requests.size)

        backend.streams.forEach { it.close() }
        advanceUntilIdle()
    }

    @Test
    fun `image generation for a new chat continues in the background and lands in its session`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.setImageMode(true)
        vm.send("a cat")
        settle()
        vm.newChat()
        backend.stored["img-1"] = listOf(MessageDto("db-1", "USER", "a cat"))
        backend.imageGate.complete(ImageResult(sessionId = "img-1", image = GeneratedImagePayload("data:image/png;base64,AAAA")))
        advanceUntilIdle()

        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        vm.openSession("img-1")
        advanceUntilIdle()
        assertEquals(listOf("db-1"), vm.state.value.messages.map { it.id })
    }

    @Test
    fun `attachments keep uploading in the composer while the user switches chats, then send right away`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)
        val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)

        vm.addFiles(listOf(notes))
        vm.updateDraft("with file")
        // 还在上传：发送键不可用，按了也不发、不锁输入栏。
        vm.send("with file")
        settle()
        assertTrue(vm.state.value.uploadsPending)
        assertFalse(vm.state.value.sending)
        assertNull(vm.state.value.upload)
        vm.openSession("s7")
        backend.uploadGate.complete(Unit)
        advanceUntilIdle()

        // 附件属于输入栏，不属于哪个聊天：换了聊天也照样传完，不删。
        assertTrue(backend.requests.isEmpty())
        assertTrue(backend.discarded.isEmpty())
        assertEquals(listOf(notes), vm.state.value.files)
        assertTrue(vm.state.value.uploads[notes.uri] is FileUpload.Ready)
        assertEquals("with file", vm.draft)

        vm.send(vm.draft)
        settle()
        assertEquals("s7", backend.requests.single().sessionId)
        assertEquals(listOf("ticket-0"), backend.requests.single().uploads)
        backend.streams[0].close()
        advanceUntilIdle()
    }

    @Test
    fun `signing in or out stops every chat's answer and forgets their caches`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("partial"))
        settle()
        vm.newChat()
        vm.onIdentityChanged()
        advanceUntilIdle()

        assertTrue(vm.state.value.generatingSessionIds.isEmpty())
        vm.openSession("s1")
        advanceUntilIdle()
        // 旧身份的半截回答不会冒出来，显示的是服务器读回的内容。
        assertTrue(vm.state.value.messages.isEmpty())
        assertFalse(vm.state.value.sending)
    }

    @Test
    fun `deleting the open chat returns to a new chat without touching another chat's answer`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        settle()
        vm.openSession("s3")
        settle()
        vm.onSessionDeleted("s3")
        assertNull(vm.state.value.activeSessionId)
        assertEquals(setOf("s1"), vm.state.value.generatingSessionIds)
        backend.streams[0].close()
        advanceUntilIdle()
    }

    @Test
    fun `opening a new chat's session before its id arrives keeps both sends`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("first")
        runCurrent()
        // 服务端已经建好 s1（还没回 X-Session-Id），用户从侧栏打开了它：读到的历史只有这次的提问。
        vm.newChat()
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "first"))
        vm.openSession("s1")
        settle()
        assertEquals(listOf("first"), vm.contents())
        vm.send("second")
        runCurrent()

        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("one"))
        settle()
        // 本机这份换掉读来的历史，后发的那条接在后面，两个任务都还在。
        assertEquals(listOf("first", "one", "second", ""), vm.contents())
        assertTrue(vm.state.value.sending)

        backend.streams[0].close()
        settle()
        assertTrue(vm.state.value.sending)
        backend.streams[1].send(ChatStreamEvent.Delta("two"))
        settle()
        assertEquals(listOf("first", "one", "second", "two"), vm.contents())
        vm.stop()
        advanceUntilIdle()
        assertFalse(vm.state.value.sending)
    }

    @Test
    fun `a turn finished and reconciled in the new chat's session survives the late migration`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("first")
        runCurrent()
        vm.newChat()
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "first"))
        vm.openSession("s1")
        settle()
        vm.send("second")
        runCurrent()
        // 第二回合先结束并对账：读到的历史里它已经是服务端 ID。
        backend.stored["s1"] = listOf(
            MessageDto("db-1", "USER", "first"),
            MessageDto("db-2", "USER", "second"),
            MessageDto("db-3", "ASSISTANT", "two"),
        )
        backend.streams[1].send(ChatStreamEvent.Delta("two"))
        backend.streams[1].close()
        settle()

        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("one"))
        settle()
        assertEquals(listOf("first", "one", "second", "two"), vm.contents())
        vm.stop()
        advanceUntilIdle()
    }

    @Test
    fun `a new chat that fails after the user left puts the prompt back`() = test {
        val backend = Backend()
        backend.stored["s9"] = listOf(MessageDto("o-1", "USER", "other chat"))
        val vm = newViewModel(backend)

        vm.updateDraft("lost?")
        vm.send("lost?")
        runCurrent()
        assertEquals("", vm.draft)
        vm.openSession("s9")
        settle()
        backend.streams[0].close(java.io.IOException("boom"))
        advanceUntilIdle()

        assertEquals("lost?", vm.draft)
        assertEquals(listOf("other chat"), vm.contents())
        assertTrue(vm.state.value.generatingSessionIds.isEmpty())
    }

    @Test
    fun `new chat on an unsent new chat keeps the upload going`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)
        val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)

        vm.addFiles(listOf(notes))
        settle()
        vm.newChat()
        backend.uploadGate.complete(Unit)
        settle()
        vm.send("with file")
        settle()

        assertEquals(1, backend.requests.size)
        assertEquals(listOf("ticket-0"), backend.requests[0].uploads)
        assertEquals("with file", vm.contents().first())
        backend.streams[0].close()
        advanceUntilIdle()
    }

    @Test
    fun `an upload failing after the user left shows no error in the other chat`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.addFiles(listOf(LocalFile("content://notes", "notes.txt", "text/plain", 1200)))
        vm.send("with file")
        settle()
        vm.openSession("s7")
        backend.uploadGate.completeExceptionally(java.io.IOException("offline"))
        advanceUntilIdle()

        assertNull(vm.state.value.notice)
        assertNull(vm.state.value.upload)
    }

    @Test
    fun `a failed quiet reload keeps the cache and shows a notice, and a missing chat unbinds`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        settle()
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "q"), MessageDto("db-2", "ASSISTANT", "a"))
        backend.streams[0].close()
        advanceUntilIdle()
        vm.openSession("s9")
        advanceUntilIdle()

        backend.messagesError = java.io.IOException("offline")
        vm.openSession("s1")
        advanceUntilIdle()
        assertEquals("s1", vm.state.value.activeSessionId)
        assertEquals(listOf("q", "a"), vm.contents())
        assertEquals(ComposerNotice.LoadFailed, vm.state.value.notice)
        assertFalse(vm.state.value.messagesFailed)

        vm.openSession("s9")
        assertNull(vm.state.value.notice)
        advanceUntilIdle()
        backend.messagesError = ApiException(404, "Session not found")
        vm.openSession("s1")
        advanceUntilIdle()
        assertNull(vm.state.value.activeSessionId)
        assertTrue(vm.state.value.messages.isEmpty())
        assertEquals(ComposerNotice.LoadFailed, vm.state.value.notice)
    }

    @Test
    fun `a background chat's reconcile carries local keys and reports replaced ids`() = test {
        val backend = Backend()
        val renames = mutableListOf<Triple<String, String, String>>()
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, onMessageIdChanged = { s, from, to -> renames += Triple(s, from, to) })
        created += vm
        advanceUntilIdle()

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("a"))
        settle()
        val localIds = vm.state.value.messages.map { it.id }
        // 回答结束前去了别的聊天：对账在后台进行。
        vm.openSession("s9")
        settle()
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "q"), MessageDto("db-2", "ASSISTANT", "a"))
        backend.streams[0].close()
        advanceUntilIdle()

        assertEquals(listOf(Triple("s1", localIds[0], "db-1"), Triple("s1", localIds[1], "db-2")), renames)
        backend.messagesGate = CompletableDeferred()
        vm.openSession("s1")
        runCurrent()
        assertEquals(listOf("db-1", "db-2"), vm.state.value.messages.map { it.id })
        assertEquals(localIds, vm.state.value.messages.map { it.key })
        // 回来时的静默重读同样沿用 key，不再重复报告。
        backend.messagesGate!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(localIds, vm.state.value.messages.map { it.key })
        assertEquals(2, renames.size)
    }

    @Test
    fun `revealing a hit missing from a cached background chat waits for the reload`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)
        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        settle()
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "q"), MessageDto("db-2", "ASSISTANT", "a"))
        backend.streams[0].close()
        advanceUntilIdle()
        vm.openSession("s9")
        advanceUntilIdle()

        backend.stored["s1"] = backend.stored["s1"]!! + MessageDto("db-3", "USER", "from another device")
        vm.openSessionAt("s1", "db-3")
        // 缓存先显示，但定位要等服务器版本。
        assertEquals(listOf("q", "a"), vm.contents())
        assertTrue(vm.state.value.messagesLoading)
        advanceUntilIdle()
        assertFalse(vm.state.value.messagesLoading)
        assertEquals("db-3", vm.state.value.reveal!!.messageId)
        assertEquals(3, vm.state.value.messages.size)

        // 缓存里已有的消息直接定位，不等读取。
        vm.openSession("s9")
        advanceUntilIdle()
        vm.openSessionAt("s1", "db-1")
        assertFalse(vm.state.value.messagesLoading)
        assertEquals("db-1", vm.state.value.reveal!!.messageId)
        advanceUntilIdle()
    }
    /** 私有的缓存表（cache）里现有的键：确认没有留下再也打不开的新聊天。 */
    private fun ChatViewModel.privateKeys(field: String): Set<String> {
        val f = ChatViewModel::class.java.getDeclaredField(field)
        f.isAccessible = true
        return (f.get(this) as Map<*, *>).keys.map { it as String }.toSet()
    }

    private fun ChatViewModel.leftoverNewChats() =
        privateKeys("cache").filter { it.startsWith("new-chat:") }

    @Test
    fun `a discarded upload of a new chat the user left leaves no cache`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.addFiles(listOf(LocalFile("content://notes", "notes.txt", "text/plain", 1200)))
        vm.send("with file")
        settle()
        vm.openSession("s7")
        backend.uploadGate.complete(Unit)
        advanceUntilIdle()

        assertTrue(backend.requests.isEmpty())
        assertEquals(emptyList<String>(), vm.leftoverNewChats())
    }

    @Test
    fun `a usage limit on a new chat the user left puts the prompt back and leaves no cache`() = test {
        val backend = Backend()
        backend.stored["s9"] = listOf(MessageDto("o-1", "USER", "other chat"))
        val vm = newViewModel(backend)

        vm.updateDraft("over")
        vm.send("over")
        runCurrent()
        vm.openSession("s9")
        settle()
        backend.streams[0].close(ApiException(429, "Daily limit reached.", code = ApiException.USAGE_LIMIT_CODE, tier = "guest", kind = "chat"))
        advanceUntilIdle()

        assertEquals("over", vm.draft)
        assertEquals("chat", vm.state.value.guestLimit)
        assertEquals(listOf("other chat"), vm.contents())
        assertTrue(vm.state.value.generatingSessionIds.isEmpty())
        assertEquals(emptyList<String>(), vm.leftoverNewChats())
    }

    @Test
    fun `a prompt put back while stale attachments re-upload survives that send`() = test {
        val backend = Backend()
        backend.stored["s9"] = listOf(MessageDto("o-1", "USER", "other chat"))
        var now = 0L
        val vm = newViewModel(backend) { now }
        val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)

        vm.updateDraft("lost?")
        vm.send("lost?")
        runCurrent()
        vm.openSession("s9")
        settle()
        vm.addFiles(listOf(notes))
        backend.uploadGate.complete(Unit)
        settle()
        assertTrue(vm.state.value.uploads[notes.uri] is FileUpload.Ready)
        // 附件放了 45 分钟以上：凭证快过期，发送前先重传（这期间输入栏不能改）。
        now = EAGER_UPLOAD_MAX_AGE_MS + 1
        backend.uploadGate = CompletableDeferred()
        vm.updateDraft("with file")
        vm.send("with file")
        settle()
        assertTrue(vm.state.value.upload != null)
        assertEquals(listOf("ticket-0"), backend.discarded)
        // 后台的新聊天失败：现在放回去会被这次发送清掉，等上传结束再放。
        backend.streams[0].close(java.io.IOException("boom"))
        settle()
        assertEquals("with file", vm.draft)

        backend.uploadGate.complete(Unit)
        settle()
        assertEquals(2, backend.requests.size)
        assertEquals("with file", backend.requests[1].message)
        assertEquals("lost?", vm.draft)
        assertTrue(vm.state.value.files.isEmpty())
        backend.streams[1].close()
        advanceUntilIdle()
        assertEquals("lost?", vm.draft)
    }

    @Test
    fun `deleting a session cancels in-flight reconcile so it does not resurrect deleted cache`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)

        vm.send("q")
        runCurrent()
        backend.streams[0].send(ChatStreamEvent.Started("s1"))
        backend.streams[0].send(ChatStreamEvent.Delta("answer"))
        settle()

        val reconcileGate = CompletableDeferred<Unit>()
        backend.messagesGate = reconcileGate
        backend.stored["s1"] = listOf(MessageDto("db-1", "USER", "q"), MessageDto("db-2", "ASSISTANT", "answer"))
        backend.streams[0].close()
        runCurrent()

        vm.onSessionDeleted("s1")
        assertNull(vm.state.value.activeSessionId)
        reconcileGate.complete(Unit)
        advanceUntilIdle()

        assertFalse("s1" in vm.privateKeys("cache"))
    }

    @Test
    fun `identity change cancels in-flight file imports, ignores stale icon failures, discards old uploads and flushes text restores`() = test {
        val backend = Backend()
        val iconGate = CompletableDeferred<Boolean>()
        val vm = ChatViewModel(backend, MemorySettings(), flushIntervalMs = 10, saveIcon = { _, _ -> iconGate.await() })
        created += vm
        advanceUntilIdle()

        val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)
        vm.addFiles(listOf(notes))
        backend.uploadGate.complete(Unit)
        advanceUntilIdle()
        assertTrue(vm.state.value.uploads[notes.uri] is FileUpload.Ready)

        val importGate = CompletableDeferred<List<LocalFile>>()
        vm.importFiles { importGate.await() }
        assertEquals(1, vm.state.value.importing)

        vm.patchSessions { listOf(SessionSummary("s1", "Old")) }
        vm.changeSessionIcon("s1", "🔥")
        runCurrent()

        vm.onIdentityChanged()
        assertEquals(0, vm.state.value.importing)
        assertTrue(vm.state.value.files.isEmpty())

        importGate.complete(listOf(LocalFile("content://late", "late.txt", "text/plain", 10)))
        iconGate.complete(false)
        advanceUntilIdle()

        assertEquals(0, vm.state.value.importing)
        assertTrue(vm.state.value.files.isEmpty())
        assertNull(vm.state.value.notice)
        assertEquals(listOf("ticket-0"), backend.discarded)
    }

    @Test
    fun `identity change keeps queued handwritten text but not old quotes or shared files`() = test {
        val backend = Backend()
        var now = 0L
        val vm = newViewModel(backend) { now }
        vm.setQuote("private quote")
        vm.send("first draft")
        settle()
        vm.newChat()
        val file = LocalFile("content://notes", "notes.txt", "text/plain", 1200)
        vm.addFiles(listOf(file))
        backend.uploadGate.complete(Unit)
        settle()
        now = EAGER_UPLOAD_MAX_AGE_MS + 1
        backend.uploadGate = CompletableDeferred()
        vm.updateDraft("second draft")
        vm.send(vm.draft)
        settle()
        assertTrue(vm.state.value.upload != null)
        backend.streams.single().close(java.io.IOException("offline"))
        settle()
        vm.applyIncomingShare(IncomingShareRequest("queued") { listOf(file) })
        vm.requestShare(IncomingShareRequest("deferred") { listOf(file) })
        vm.onIdentityChanged()
        vm.applyIncomingShare(vm.shareRequests.first())
        advanceUntilIdle()
        assertNull(vm.state.value.quote)
        assertTrue(vm.state.value.files.isEmpty())
        assertEquals("first draft\n\nsecond draft\n\nqueued\n\ndeferred", vm.draft)
    }

    @Test
    fun `sendWhenReady runs beforeStart only when send preconditions pass`() = test {
        val backend = Backend()
        val vm = newViewModel(backend)
        vm.setAttachedPages(listOf(com.kakumine.notefable.data.ChatProjectNote("p1", "Spec")))
        vm.setImageMode(true)

        var started = false
        assertFalse(vm.sendWhenReady("draw") { started = true })
        assertFalse(started)
        assertEquals(ComposerNotice.PagesInImageMode, vm.state.value.notice)
        assertTrue(backend.requests.isEmpty())

        vm.setImageMode(false)
        assertTrue(vm.sendWhenReady("summarize") {
            started = true
            vm.newChatInProject("proj-1")
        })
        assertTrue(started)
        settle()
        assertEquals("proj-1", backend.requests.single().projectId)
        backend.streams[0].close()
        advanceUntilIdle()
    }

    @Test
    fun `account verification unlocks retry during file renewal without submitting the draft`() = test {
        val backend = Backend()
        var now = 0L
        val vm = newViewModel(backend) { now }
        val file = LocalFile("content://notes", "notes.txt", "text/plain", 1200)
        vm.addFiles(listOf(file))
        backend.uploadGate.complete(Unit)
        settle()
        now = EAGER_UPLOAD_MAX_AGE_MS + 1
        backend.uploadGate = CompletableDeferred()
        vm.updateDraft("first")
        vm.send(vm.draft)
        settle()
        assertTrue(vm.state.value.upload != null)
        vm.setCheckingSession(true)
        settle()
        assertNull(vm.state.value.upload)
        assertFalse(vm.state.value.sending)
        assertEquals("first", vm.draft)
        assertEquals(listOf(file), vm.state.value.files)
        vm.setCheckingSession(false)
        backend.uploadGate.complete(Unit)
        advanceUntilIdle()
        assertTrue(backend.requests.isEmpty())
        assertEquals("first", vm.draft)
    }

    @Test
    fun `changing draftProjectId cancels stale prepareSend so it does not send to the wrong project`() = test {
        val backend = Backend()
        var now = 0L
        val vm = newViewModel(backend) { now }
        val notes = LocalFile("content://notes", "notes.txt", "text/plain", 1200)

        vm.newChatInProject("p1")
        vm.addFiles(listOf(notes))
        backend.uploadGate.complete(Unit)
        settle()
        now = EAGER_UPLOAD_MAX_AGE_MS + 1
        backend.uploadGate = CompletableDeferred()

        vm.send("for p1")
        settle()
        assertTrue(vm.state.value.upload != null)

        vm.newChatInProject("p2")
        backend.uploadGate.complete(Unit)
        advanceUntilIdle()

        assertTrue(backend.requests.isEmpty())
        assertEquals("p2", vm.state.value.draftProjectId)
        assertNull(vm.state.value.upload)
    }
}
