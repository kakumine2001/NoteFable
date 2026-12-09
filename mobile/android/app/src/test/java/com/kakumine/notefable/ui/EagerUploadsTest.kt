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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class EagerUploadsTest {
    /** 每个文件一次 prepareUploads（凭证按文件名和第几次编号），上传卡在各自的闸门上，直到测试放行。 */
    private class Backend : ChatBackend {
        val prepared = mutableListOf<String>()
        val discarded = mutableListOf<String>()
        val active = mutableSetOf<String>()
        var peak = 0
        val gates = mutableMapOf<String, CompletableDeferred<Unit>>()
        val failures = mutableMapOf<String, Throwable>()
        val progress = mutableMapOf<String, Int>()
        private val counts = mutableMapOf<String, Int>()

        fun gate(name: String) = gates.getOrPut(name) { CompletableDeferred() }

        override suspend fun prepareUploads(files: List<LocalFile>): UploadPlan {
            val file = files.single()
            prepared += file.name
            val n = (counts[file.name] ?: 0) + 1
            counts[file.name] = n
            return UploadPlan(listOf(UploadSlot("path/${file.name}", "${file.name}#$n")), "local")
        }

        override suspend fun uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: (Int) -> Unit) {
            active += file.name
            peak = maxOf(peak, active.size)
            try {
                progress[file.name]?.let(onProgress)
                gate(file.name).await()
                failures.remove(file.name)?.let { throw it }
            } finally {
                active -= file.name
                gates.remove(file.name)
            }
        }

        override suspend fun discardUploads(tickets: List<String>) {
            discarded += tickets
        }

        override suspend fun sessions(): List<SessionSummary> = emptyList()
        override suspend fun messages(sessionId: String): List<MessageDto> = emptyList()
        override suspend fun models() = ModelsResponse(defaultModel = "a")
        override fun streamChat(request: ChatRequest): Flow<ChatStreamEvent> = emptyFlow()
        override suspend fun generateImage(request: ChatRequest) = ImageResult()
        override fun absoluteUrl(path: String) = path
    }

    private fun file(name: String, type: String = "text/plain") = LocalFile("content://$name", name, type, 100)

    private class Harness(val uploads: EagerUploads, val backend: Backend, val limits: MutableList<StorageLimitInfo>) {
        var now = 0L
    }

    /** 和测试共用调度器的普通作用域：advanceUntilIdle 会跑它的任务（backgroundScope 的任务不算在内）。 */
    private fun TestScope.uploadScope() = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))

    private fun TestScope.harness(concurrency: Int = EAGER_UPLOAD_CONCURRENCY): Harness {
        val backend = Backend()
        val limits = mutableListOf<StorageLimitInfo>()
        lateinit var h: Harness
        val uploads = EagerUploads(
            scope = uploadScope(),
            backend = backend,
            concurrency = concurrency,
            now = { h.now },
            onStorageLimit = { limits += it },
        )
        h = Harness(uploads, backend, limits)
        return h
    }

    @Test
    fun `uploads at most three files at a time and starts the next when one finishes`() = runTest {
        val h = harness()
        val files = (1..5).map { file("f$it") }
        files.forEach(h.uploads::start)
        runCurrent()

        assertEquals(listOf("f1", "f2", "f3"), h.backend.prepared)
        assertEquals(3, h.backend.peak)
        assertTrue(files.all { h.uploads.state(it.uri) == FileUpload.Uploading() })

        h.backend.gate("f2").complete(Unit)
        runCurrent()
        assertTrue(h.uploads.state("content://f2") is FileUpload.Ready)
        assertEquals(listOf("f1", "f2", "f3", "f4"), h.backend.prepared)

        listOf("f1", "f3", "f4", "f5").forEach { h.backend.gate(it).complete(Unit) }
        advanceUntilIdle()
        assertEquals(3, h.backend.peak)
        assertEquals(files.map { "${it.name}#1" }, h.uploads.freshTickets(files.map { it.uri }))
    }

    @Test
    fun `starting a file that already has a state does nothing`() = runTest {
        val h = harness()
        val notes = file("notes")
        h.uploads.start(notes)
        h.uploads.start(notes)
        h.backend.gate("notes").complete(Unit)
        advanceUntilIdle()
        h.uploads.start(notes)
        advanceUntilIdle()
        assertEquals(listOf("notes"), h.backend.prepared)
    }

    @Test
    fun `reports progress while uploading`() = runTest {
        val h = harness()
        h.backend.progress["big"] = 42
        h.uploads.start(file("big"))
        runCurrent()
        assertEquals(FileUpload.Uploading(42), h.uploads.state("content://big"))
        h.backend.gate("big").complete(Unit)
        advanceUntilIdle()
        assertTrue(h.uploads.state("content://big") is FileUpload.Ready)
    }

    @Test
    fun `removing an uploading file cancels it and deletes its ticket`() = runTest {
        val h = harness()
        h.uploads.start(file("a"))
        runCurrent()
        assertEquals(setOf("a"), h.backend.active)

        h.uploads.remove("content://a")
        advanceUntilIdle()
        assertTrue(h.backend.active.isEmpty())
        assertNull(h.uploads.state("content://a"))
        assertEquals(listOf("a#1"), h.backend.discarded)
        assertTrue(h.uploads.states.value.isEmpty())
    }

    @Test
    fun `removing a queued file never asks for a ticket, and the next one takes its place`() = runTest {
        val h = harness(concurrency = 1)
        h.uploads.start(file("a"))
        h.uploads.start(file("b"))
        h.uploads.start(file("c"))
        runCurrent()
        h.uploads.remove("content://b")
        h.backend.gate("a").complete(Unit)
        runCurrent()
        assertEquals(listOf("a", "c"), h.backend.prepared)
        h.backend.gate("c").complete(Unit)
        advanceUntilIdle()
        assertTrue(h.backend.discarded.isEmpty())
    }

    @Test
    fun `removing a ready file deletes its temporary upload in the background`() = runTest {
        val h = harness()
        h.uploads.start(file("a"))
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()
        h.uploads.remove("content://a")
        advanceUntilIdle()
        assertEquals(listOf("a#1"), h.backend.discarded)
    }

    @Test
    fun `a failed file can be retried on its own`() = runTest {
        val h = harness()
        h.uploads.start(file("a"))
        h.uploads.start(file("b"))
        h.backend.failures["a"] = IOException("offline")
        h.backend.gate("a").complete(Unit)
        h.backend.gate("b").complete(Unit)
        advanceUntilIdle()

        assertEquals(FileUpload.Failed(), h.uploads.state("content://a"))
        assertEquals(listOf("a#1"), h.backend.discarded)
        assertNull(h.uploads.freshTickets(listOf("content://a", "content://b")))

        h.uploads.retry("content://a")
        assertEquals(FileUpload.Uploading(), h.uploads.state("content://a"))
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("a", "b", "a"), h.backend.prepared)
        assertEquals(listOf("a#2", "b#1"), h.uploads.freshTickets(listOf("content://a", "content://b")))
        // 重试只对失败的附件有效。
        h.uploads.retry("content://b")
        assertTrue(h.uploads.state("content://b") is FileUpload.Ready)
    }

    @Test
    fun `a storage refusal marks the file and reports the limit`() = runTest {
        val h = harness()
        h.backend.failures["big"] = ApiException(
            413, "Storage is full.", code = ApiException.STORAGE_LIMIT_CODE, tier = "member", used = 10, limit = 10,
        )
        h.uploads.start(file("big"))
        h.backend.gate("big").complete(Unit)
        advanceUntilIdle()

        val info = StorageLimitInfo("member", 10, 10)
        assertEquals(FileUpload.Failed(info), h.uploads.state("content://big"))
        assertEquals(listOf(info), h.limits)
    }

    @Test
    fun `sync starts eligible files, skips the rest and drops files that left the composer`() = runTest {
        val h = harness()
        val notes = file("notes")
        val photo = file("photo", "image/png")
        h.uploads.sync(listOf(notes, photo)) { !it.isImage }
        runCurrent()
        assertEquals(listOf("notes"), h.backend.prepared)
        assertNull(h.uploads.state(photo.uri))

        // 换成能读图的模型：图片开始上传。
        h.uploads.sync(listOf(notes, photo)) { true }
        runCurrent()
        assertEquals(listOf("notes", "photo"), h.backend.prepared)

        h.uploads.sync(listOf(photo)) { true }
        advanceUntilIdle()
        assertNull(h.uploads.state(notes.uri))
        assertEquals(listOf("notes#1"), h.backend.discarded)
    }

    @Test
    fun `prepareSend re-uploads tickets close to expiry and returns them in order`() = runTest {
        val h = harness()
        val a = file("a")
        val b = file("b")
        h.uploads.start(a)
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()
        h.now = 10 * 60 * 1000L
        h.uploads.start(b)
        h.backend.gate("b").complete(Unit)
        advanceUntilIdle()

        h.now = EAGER_UPLOAD_MAX_AGE_MS + 1
        // a 放了 45 分钟以上，b 还新鲜。
        assertNull(h.uploads.freshTickets(listOf(a.uri, b.uri)))
        val send = async { h.uploads.prepareSend(listOf(a.uri, b.uri)) }
        runCurrent()
        assertEquals(FileUpload.Uploading(), h.uploads.state(a.uri))
        assertFalse(send.isCompleted)
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()

        assertEquals(listOf("a#2", "b#1"), send.await())
        assertEquals(listOf("a#1"), h.backend.discarded)
    }

    @Test
    fun `prepareSend gives up when a file fails or is removed while waiting`() = runTest {
        val h = harness()
        val a = file("a")
        h.uploads.start(a)
        runCurrent()
        val failed = async { h.uploads.prepareSend(listOf(a.uri)) }
        runCurrent()
        h.backend.failures["a"] = IOException("offline")
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()
        assertNull(failed.await())
        // 已经失败的附件不用等。
        assertNull(h.uploads.prepareSend(listOf(a.uri)))

        h.uploads.retry(a.uri)
        runCurrent()
        val removed = async { h.uploads.prepareSend(listOf(a.uri)) }
        runCurrent()
        h.uploads.remove(a.uri)
        advanceUntilIdle()
        assertNull(removed.await())
    }

    @Test
    fun `prepareSend with a failed file leaves expiring tickets alone`() = runTest {
        val h = harness()
        val a = file("a")
        val b = file("b")
        h.uploads.start(a)
        h.uploads.start(b)
        h.backend.failures["b"] = IOException("offline")
        h.backend.gate("a").complete(Unit)
        h.backend.gate("b").complete(Unit)
        advanceUntilIdle()
        h.now = EAGER_UPLOAD_MAX_AGE_MS + 1

        assertNull(h.uploads.prepareSend(listOf(a.uri, b.uri)))
        advanceUntilIdle()
        // a 的凭证没被删也没重传，界面上仍是传好的。
        assertTrue(h.uploads.state(a.uri) is FileUpload.Ready)
        assertEquals(listOf("a", "b"), h.backend.prepared)
        // 只删了失败那次 b 自己的凭证，a 的没动。
        assertEquals(listOf("b#1"), h.backend.discarded)
    }

    @Test
    fun `detach hands tickets to the send, and a file put back after a refusal uploads again`() = runTest {
        val h = harness()
        val a = file("a")
        h.uploads.start(a)
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()

        assertEquals(listOf("a#1"), h.uploads.detach(listOf(a.uri)))
        assertNull(h.uploads.state(a.uri))
        // 发送清空输入栏：凭证归这次发送，不删。
        h.uploads.sync(emptyList()) { true }
        advanceUntilIdle()
        assertTrue(h.backend.discarded.isEmpty())

        // 被上限拒绝放回输入栏：服务端已经删了那份上传，重新传一份。
        h.uploads.sync(listOf(a)) { true }
        h.backend.gate("a").complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("a#2"), h.uploads.freshTickets(listOf(a.uri)))
    }

    @Test
    fun `dispose cancels uploads and deletes finished ones, and the manager stays usable`() = runTest {
        val h = harness()
        h.uploads.start(file("done"))
        h.backend.gate("done").complete(Unit)
        advanceUntilIdle()
        h.uploads.start(file("busy"))
        runCurrent()

        h.uploads.dispose()
        advanceUntilIdle()
        assertTrue(h.uploads.states.value.isEmpty())
        assertTrue(h.backend.active.isEmpty())
        assertEquals(setOf("done#1", "busy#1"), h.backend.discarded.toSet())

        h.uploads.start(file("next"))
        h.backend.gate("next").complete(Unit)
        advanceUntilIdle()
        assertTrue(h.uploads.state("content://next") is FileUpload.Ready)
    }

    @Test
    fun `waits for the identity request before asking for tickets`() = runTest {
        val backend = Backend()
        val ready = CompletableDeferred<Unit>()
        val uploads = EagerUploads(uploadScope(), backend, beforeUpload = { ready.await() })
        uploads.start(file("a"))
        runCurrent()
        assertTrue(backend.prepared.isEmpty())
        ready.complete(Unit)
        runCurrent()
        assertEquals(listOf("a"), backend.prepared)
    }
}
