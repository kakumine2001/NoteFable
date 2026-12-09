package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.LocalFile
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.io.IOException

/** 输入栏里一个附件的上传状态（网页 src/lib/eager-uploads.ts 的 EagerUploadState）。 */
sealed interface FileUpload {
    /** 正在上传或排队。[progress] 是 0..100；还不知道（排队、申请凭证）时为 null。 */
    data class Uploading(val progress: Int? = null) : FileUpload

    /** 传好了：发送时直接把 [ticket] 交给服务端。[uploadedAt] 用来判断凭证是不是快过期了。 */
    data class Ready(val ticket: String, val path: String, val uploadedAt: Long) : FileUpload

    /** 没传上去。[storageLimit] 不为 null 时是存储空间不够（413 storage_limit）。 */
    data class Failed(val storageLimit: StorageLimitInfo? = null) : FileUpload
}

/** 同时上传的个数（和网页 EAGER_UPLOAD_CONCURRENCY 一致）。 */
const val EAGER_UPLOAD_CONCURRENCY = 3

/** 凭证一小时过期（服务端 chat-upload-ticket.ts）：超过 45 分钟的在发送前重新上传。 */
const val EAGER_UPLOAD_MAX_AGE_MS = 45L * 60 * 1000

/**
 * 加进输入栏的附件立刻在后台逐个上传（最多 [concurrency] 个同时），发送时只交出已经传好的凭证（网页 EagerUploads）。
 * 键是附件的 uri。只在主线程上调用；进度回调可以来自任何线程。
 *
 * - 移除上传中的附件会取消它，凭证（包括取消时刚好传完的）随后删掉；移除传好的附件在后台删掉它的临时文件。
 * - 发送时 [detach] 把凭证交给这次发送，之后由服务端处理完删掉；被拒绝放回输入栏的附件没有状态，[sync] 会重新上传。
 * - 换身份或界面销毁时 [dispose]：取消上传、删掉传好的临时文件（服务端定时清理兜底）。
 */
class EagerUploads(
    private val scope: CoroutineScope,
    private val backend: ChatBackend,
    private val concurrency: Int = EAGER_UPLOAD_CONCURRENCY,
    private val now: () -> Long = System::currentTimeMillis,
    /** 申请凭证前要等的事（例如第一次请求还在建立匿名身份 cookie）。 */
    private val beforeUpload: suspend () -> Unit = {},
    private val onStorageLimit: (StorageLimitInfo) -> Unit = {},
    private val onChange: (Map<String, FileUpload>) -> Unit = {},
) {
    private class Entry(val file: LocalFile, var state: FileUpload) {
        var attempt = 0L
        var job: Job? = null
    }

    /** 删临时文件用：和 [scope] 同一个线程，但不随它取消（换身份、界面销毁后也要删完）。 */
    private val cleanupScope = CoroutineScope(scope.coroutineContext.minusKey(Job) + SupervisorJob())
    private val entries = LinkedHashMap<String, Entry>()
    private val permits = Semaphore(concurrency.coerceAtLeast(1))
    private var attempts = 0L
    private val _states = MutableStateFlow<Map<String, FileUpload>>(emptyMap())
    val states: StateFlow<Map<String, FileUpload>> = _states.asStateFlow()

    fun state(uri: String): FileUpload? = entries[uri]?.state

    /** 开始上传一个附件。已经有状态的附件不重复上传。 */
    fun start(file: LocalFile) {
        if (file.uri in entries) return
        val entry = Entry(file, FileUpload.Uploading())
        entries[file.uri] = entry
        launch(file.uri, entry)
        changed()
    }

    /** 失败的附件点了重试：只重传这一个。 */
    fun retry(uri: String) {
        val entry = entries[uri] ?: return
        if (entry.state !is FileUpload.Failed) return
        entry.state = FileUpload.Uploading()
        launch(uri, entry)
        changed()
    }

    /** 附件被移除：上传中的取消；传好的删掉临时文件。 */
    fun remove(uri: String) {
        val entry = entries.remove(uri) ?: return
        entry.attempt = -1
        entry.job?.cancel()
        (entry.state as? FileUpload.Ready)?.let { discard(listOf(it.ticket)) }
        changed()
    }

    /**
     * 跟输入栏的附件对齐：不在了的移除，还没有状态的开始上传。
     * 当前模型用不了的附件（[eligible] 为 false，例如不能读图的模型下的图片）先不传，换回能用的模型时再传。
     */
    fun sync(files: List<LocalFile>, eligible: (LocalFile) -> Boolean) {
        val present = files.mapTo(HashSet()) { it.uri }
        entries.keys.filter { it !in present }.forEach(::remove)
        files.forEach { if (eligible(it)) start(it) }
    }

    /** 这组附件都传好了，而且凭证都还新鲜：按顺序返回凭证；否则 null。 */
    fun freshTickets(uris: List<String>, maxAgeMs: Long = EAGER_UPLOAD_MAX_AGE_MS): List<String>? {
        val time = now()
        return uris.map { uri ->
            val ready = entries[uri]?.state as? FileUpload.Ready ?: return null
            if (time - ready.uploadedAt > maxAgeMs) return null
            ready.ticket
        }
    }

    /**
     * 发送前：快过期的凭证重新上传，等这组附件都传完，按顺序返回凭证。
     * 有失败的、或等待期间被移除的，返回 null（文字和附件留在输入栏）。
     */
    suspend fun prepareSend(uris: List<String>, maxAgeMs: Long = EAGER_UPLOAD_MAX_AGE_MS): List<String>? {
        // 先看有没有失败或被移除的：有就什么都不重传，直接不发（网页同样）。
        if (uris.any { uri -> entries[uri]?.state.let { it == null || it is FileUpload.Failed } }) return null
        val time = now()
        var restarted = false
        for (uri in uris) {
            val entry = entries.getValue(uri)
            val state = entry.state
            if (state is FileUpload.Ready && time - state.uploadedAt > maxAgeMs) {
                discard(listOf(state.ticket))
                entry.state = FileUpload.Uploading()
                launch(uri, entry)
                restarted = true
            }
        }
        if (restarted) changed()
        _states.first { states -> uris.none { states[it] is FileUpload.Uploading } }
        return uris.map { uri -> (entries[uri]?.state as? FileUpload.Ready)?.ticket ?: return null }
    }

    /** 发送拿走这组附件的凭证：之后由服务端用完删掉，这里不再删、不再管。返回按顺序的凭证。 */
    fun detach(uris: List<String>): List<String> {
        val tickets = uris.mapNotNull { uri ->
            val ready = entries[uri]?.state as? FileUpload.Ready ?: return@mapNotNull null
            entries.remove(uri)
            ready.ticket
        }
        if (tickets.isNotEmpty()) changed()
        return tickets
    }

    /** 换身份、界面销毁：取消所有上传，删掉传好的临时文件。 */
    fun dispose() {
        if (entries.isEmpty()) return
        val tickets = mutableListOf<String>()
        entries.values.forEach { entry ->
            entry.attempt = -1
            entry.job?.cancel()
            (entry.state as? FileUpload.Ready)?.let { tickets += it.ticket }
        }
        entries.clear()
        discard(tickets)
        changed()
    }

    private fun launch(uri: String, entry: Entry) {
        val attempt = ++attempts
        entry.attempt = attempt
        entry.job?.cancel()
        fun current() = entries[uri] === entry && entry.attempt == attempt
        entry.job = scope.launch {
            var ticket: String? = null
            try {
                permits.withPermit {
                    if (!current()) return@launch
                    beforeUpload()
                    val plan = backend.prepareUploads(listOf(entry.file))
                    val slot = plan.uploads.singleOrNull() ?: throw IOException("Invalid upload response.")
                    ticket = slot.ticket
                    var reported = -1
                    backend.uploadFile(slot, plan.mode, entry.file) { percent ->
                        val value = percent.coerceIn(0, 100)
                        if (value == reported) return@uploadFile
                        reported = value
                        // 进度可能来自网络线程：回到主线程再改状态。
                        scope.launch { if (current() && entry.state is FileUpload.Uploading) setState(entry, FileUpload.Uploading(value)) }
                    }
                    if (!current()) {
                        // 移除、重试或换身份时刚好传完：这个临时文件没人用了。
                        discard(listOf(slot.ticket))
                        return@launch
                    }
                    entry.job = null
                    setState(entry, FileUpload.Ready(slot.ticket, slot.path, now()))
                }
            } catch (cancelled: CancellationException) {
                ticket?.let { discard(listOf(it)) }
                throw cancelled
            } catch (error: Throwable) {
                ticket?.let { discard(listOf(it)) }
                if (!current()) return@launch
                val storage = error.storageLimitInfo()
                entry.job = null
                setState(entry, FileUpload.Failed(storage))
                storage?.let(onStorageLimit)
            }
        }
    }

    private fun setState(entry: Entry, state: FileUpload) {
        entry.state = state
        changed()
    }

    /** 删掉没人用的临时文件。不随取消（换身份、界面销毁）一起停掉。 */
    private fun discard(tickets: List<String>) {
        if (tickets.isEmpty()) return
        cleanupScope.launch { backend.discardUploads(tickets) }
    }

    private fun changed() {
        val snapshot = LinkedHashMap<String, FileUpload>()
        entries.forEach { (uri, entry) -> snapshot[uri] = entry.state }
        _states.value = snapshot
        onChange(snapshot)
    }
}
