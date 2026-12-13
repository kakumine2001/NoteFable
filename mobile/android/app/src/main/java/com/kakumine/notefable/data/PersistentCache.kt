package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList

/** [IdentityGate.snapshot]：身份代数（每次 reset 加一）和已确定的身份指纹（没确定时为 null）。 */
data class IdentitySnapshot(val epoch: Int, val fingerprint: String?)

/**
 * 侧栏列表（聊天、项目、工作区页面）和最近打开过的聊天历史的磁盘缓存（stale-while-revalidate，网页 src/lib/persistent-cache.ts）。
 * 冷启动时先显示上次存下的，同时照常向服务端读，读到后换成服务端的版本；只存服务端正常返回的内容（不存进行中的回答、本机先放上的消息、Cookie）。
 *
 * - 按身份分区：条目放在 `<root>/v1-<命名空间>/`，命名空间里的 `scope.json` 记着写入时 [IdentityGate] 确定的身份指纹（Cookie 的散列，不是 Cookie）
 *   和账号标记（[verifyAccount]）。第一次用时，存盘的 Cookie 和这个指纹对不上（换了 Cookie、没确定、过期）就整个移走不读。
 * - 换身份（登录、退出、删号，NoteFableRoot 的 onIdentityChanged）调 [removeAll]：换新的命名空间，旧目录改名后在后台删，之前拿的凭证（[Token]）全部作废。
 *   /api/account 说的账号和存的时候不同（例如登录过期、账号在别处删了）时 [verifyAccount] 也清掉，并通知界面丢掉还没被服务端确认的内容。
 * - 写入：请求发出前拿 [token]，结果回来后带着它写；期间换过身份（这里的代数或闸门的代数变了、指纹不同）就不写。
 *   先写临时文件再改名（原子），按写入顺序一个一个做（[Mutex] 先到先得），磁盘操作都在 [io] 上。
 * - 每类（[Kind]）有条目数和总字节上限，超过时按最近使用（文件修改时间）删最旧的；读不出来（坏了）的条目删掉当没有。
 * - 放在 noBackupFilesDir（不进云备份，系统也不会在用户不知情时清掉一半）。
 */
class PersistentCache(
    val root: File,
    /** 现在的身份（[IdentityGate.snapshot]）。 */
    private val identity: () -> IdentitySnapshot,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val now: () -> Long = System::currentTimeMillis,
    private val limits: Map<Kind, Limit> = DEFAULT_LIMITS,
) {
    enum class Kind(val dir: String) { Lists("lists"), Messages("messages") }

    data class Limit(val maxEntries: Int, val maxBytes: Long)

    /** 发请求前拿的凭证。[identity] 是拿的时候已确定的指纹（没确定时为 null，写入时再看确定的是谁）。 */
    class Token internal constructor(internal val generation: Long, internal val epoch: Int, internal val identity: String?)

    private class ScopeRecord(val identity: String, val account: String?, val confirmedAt: Long?)

    private val lock = Any()
    private val writes = Mutex()

    @Volatile
    private var generation = 0L
    private var ready = false
    private var wipeOnReady = false
    private var namespace = UUID.randomUUID().toString()
    private var record: ScopeRecord? = null
    private val wipeListeners = CopyOnWriteArrayList<() -> Unit>()
    private val wipeHooks = CopyOnWriteArrayList<() -> Unit>()

    /** 发请求前调（主线程，不碰磁盘）。 */
    fun token(): Token {
        val snapshot = identity()
        return Token(generation, snapshot.epoch, snapshot.fingerprint)
    }

    /** 凭证是否仍属于当前已确认身份且未被清掉（不碰磁盘，可在主线程调用）。 */
    fun isCurrent(token: Token): Boolean {
        if (token.generation != generation) return false
        val snapshot = identity()
        val fingerprint = snapshot.fingerprint ?: return false
        return token.epoch == snapshot.epoch && (token.identity == null || token.identity == fingerprint)
    }

    /** 存着的、属于现在这个身份的条目；没有、坏了或身份对不上时为 null。 */
    suspend fun <T> read(kind: Kind, key: String, serializer: KSerializer<T>): T? = withContext(io) {
        val (file, started) = synchronized(lock) {
            ensureReady()
            if (!readableLocked()) return@withContext null
            entryFile(kind, key) to generation
        }
        val raw = runCatching { file.readText() }.getOrNull() ?: return@withContext null
        val value = runCatching {
            val envelope = NoteFableJson.parseToJsonElement(raw) as JsonObject
            require(envelope["key"]?.jsonPrimitive?.content == key)
            NoteFableJson.decodeFromJsonElement(serializer, envelope.getValue("value"))
        }.getOrNull()
        synchronized(lock) {
            // 读的途中换了身份：这是上一个身份的，不给，也不动新命名空间里的东西。
            if (generation != started || !readableLocked()) return@withContext null
            if (value == null) {
                file.delete()
                return@withContext null
            }
            file.setLastModified(now())
        }
        value
    }

    /** 存一份（按调用顺序在后台写）。凭证是换身份之前拿的、太大或写不进去时不存。 */
    fun <T> store(kind: Kind, key: String, value: T, serializer: KSerializer<T>, token: Token) {
        if (!accepts(token)) return
        enqueue { storeNow(kind, key, value, serializer, token) }
    }

    /** 删掉一份（服务端说没有了：404、删除）。 */
    fun evict(kind: Kind, key: String) {
        enqueue {
            synchronized(lock) {
                ensureReady()
                entryFile(kind, key).delete()
            }
        }
    }

    /** 只留下 [keep] 里这些键（聊天列表读到后，删掉已经不在列表里的聊天历史）。 */
    fun retain(kind: Kind, keep: Set<String>, token: Token) {
        if (!accepts(token)) return
        val names = keep.mapTo(HashSet()) { fileName(it) }
        enqueue {
            synchronized(lock) {
                ensureReady()
                if (!validLocked(token)) return@synchronized
                kindDirectory(kind).listFiles()?.forEach { if (it.name !in names) it.delete() }
            }
        }
    }

    /**
     * /api/account 读到的账号（[accountTag]）。和存的时候记下的不同就全部清掉并通知界面（返回 true）；
     * 一样（或还没记）就记下来。[token] 是发请求前拿的：期间换过身份就不算。
     */
    suspend fun verifyAccount(tag: String, token: Token): Boolean {
        val wiped = withContext(io) {
            writes.withLock {
                synchronized(lock) {
                    ensureReady()
                    if (!validLocked(token)) return@synchronized false
                    val current = record
                    if (current != null && current.account != null && current.account != tag) {
                        wipeLocked()
                        return@synchronized true
                    }
                    val fingerprint = identity().fingerprint ?: return@synchronized false
                    if (current != null && current.identity != fingerprint) {
                        wipeLocked()
                        return@synchronized true
                    }
                    writeScopeLocked(ScopeRecord(fingerprint, tag, now()))
                    false
                }
            }
        }
        if (wiped) wipeListeners.forEach { it() }
        return wiped
    }

    /** 换身份时调（主线程）：之前存的全部不再给出，之前拿的凭证全部作废。 */
    fun removeAll() {
        synchronized(lock) {
            generation++
            if (ready) {
                moveToTrash(namespaceDirectory())
                namespace = UUID.randomUUID().toString()
                record = null
            } else {
                wipeOnReady = true
            }
        }
        scope.launch(io) { cleanupTrash() }
    }

    /**
     * 交给 /note-embed 网页（WebView 里网页自己的缓存，window.NoteFableNative.cacheScope()）的范围标记：身份指纹加这里的命名空间。
     * 换身份（[removeAll]）、/api/account 说账号不同（[verifyAccount]）时命名空间会换，网页看到标记变了就把自己存的也清掉。
     * 身份还没确定、过期或对不上时为空字符串（网页不读也不写，并清掉旧的）。会碰一次磁盘（第一次用时），不要在主线程上调。
     */
    fun webScope(): String = synchronized(lock) {
        ensureReady()
        val fingerprint = identity().fingerprint ?: return@synchronized ""
        val current = record
        if (current == null) {
            // 还没存过：先记下这个命名空间属于谁，下次启动接着用（网页存的不会因为命名空间重新生成被清掉）。
            writeScopeLocked(ScopeRecord(fingerprint, null, null))
        } else if (current.identity != fingerprint || expired(current)) {
            return@synchronized ""
        }
        "$fingerprint:$namespace"
    }

    /** [verifyAccount] 清掉缓存时调（在调用它的线程上，App 里是主线程）。返回取消订阅的函数。 */
    fun addWipeListener(listener: () -> Unit): () -> Unit {
        wipeListeners += listener
        return { wipeListeners -= listener }
    }

    /**
     * 跟着这里一起清的 App 级缓存（图片，[ImageCaches.follow]）：这里因为账号或指纹对不上要清掉时，先调它、再清这里。
     * - 在清的那个线程上、拿着这里的锁调：只能做很快、不碰这个缓存的事。
     * - 不经过调 [verifyAccount] 的协程：那个协程在清的途中被取消（界面关了）时 [addWipeListener] 的通知会漏掉，这个不会。
     *   先清它再清这里：途中进程被杀的话，这里的账号标记还在，下次启动会再清一次。
     * 换身份（[removeAll]）不经过这里，由调用方自己清（NoteFableRoot 的 onIdentityChanged）。
     */
    fun addWipeHook(hook: () -> Unit) {
        wipeHooks += hook
    }

    /** 等排着的写入都做完（测试用）。 */
    suspend fun awaitWrites() {
        writes.withLock { }
    }

    // ---- 内部 ----

    private fun enqueue(work: () -> Unit) {
        // UNDISPATCHED：在调用的线程上立刻去排 Mutex（先到先得），写入顺序和调用顺序一致。
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            writes.withLock { withContext(io) { runCatching(work) } }
        }
    }

    private fun accepts(token: Token): Boolean = token.generation == generation && token.epoch == identity().epoch

    /** 要在锁里调：凭证还有效（没换过身份），现在已经确定了身份，而且和拿凭证时确定的一样。 */
    private fun validLocked(token: Token): Boolean {
        if (token.generation != generation) return false
        val snapshot = identity()
        val fingerprint = snapshot.fingerprint ?: return false
        return token.epoch == snapshot.epoch && (token.identity == null || token.identity == fingerprint)
    }

    /** 要在锁里调：现在确定的身份就是写入时的身份。 */
    private fun readableLocked(): Boolean {
        val current = record ?: return false
        val fingerprint = identity().fingerprint ?: return false
        return current.identity == fingerprint && !expired(current)
    }

    private fun expired(record: ScopeRecord): Boolean {
        val account = record.account ?: return false
        if (!account.startsWith("user:")) return false
        val confirmedAt = record.confirmedAt ?: return true
        return now() - confirmedAt > SIGNED_IN_MAX_AGE_MS
    }

    private fun <T> storeNow(kind: Kind, key: String, value: T, serializer: KSerializer<T>, token: Token) {
        synchronized(lock) {
            ensureReady()
            if (!validLocked(token)) return
        }
        val limit = limits.getValue(kind)
        val bytes = buildJsonObject {
            put("key", key)
            put("savedAt", now())
            put("value", NoteFableJson.encodeToJsonElement(serializer, value))
        }.toString().encodeToByteArray()
        if (bytes.size > minOf(limit.maxBytes, MAX_ENTRY_BYTES)) return
        val tmpDirectory = File(root, TMP_NAME).apply { mkdirs() }
        val tmp = File(tmpDirectory, UUID.randomUUID().toString())
        if (runCatching { tmp.writeBytes(bytes) }.isFailure) {
            tmp.delete()
            return
        }
        synchronized(lock) {
            val fingerprint = identity().fingerprint
            if (!validLocked(token) || fingerprint == null) {
                tmp.delete()
                return
            }
            val current = record
            // 指纹不同的旧内容（不该出现：换身份时都会 removeAll）不和新的混在一起。
            if (current == null || current.identity != fingerprint) {
                if (current != null) wipeLocked()
                writeScopeLocked(ScopeRecord(fingerprint, null, null))
            }
            val destination = entryFile(kind, key)
            destination.parentFile?.mkdirs()
            if (!tmp.renameTo(destination)) {
                destination.delete()
                if (!tmp.renameTo(destination)) {
                    tmp.delete()
                    return
                }
            }
            destination.setLastModified(now())
            evictLocked(kind, limit, keep = destination.name)
        }
    }

    /** 要在锁里调。第一次用时：接着用上次的命名空间（指纹和现在存盘的 Cookie 对得上时），别的都移走。 */
    private fun ensureReady() {
        if (ready) return
        ready = true
        root.mkdirs()
        val children = root.listFiles().orEmpty()
        val namespaces = children.filter { it.isDirectory && it.name.startsWith(ENTRY_PREFIX) }
        val candidate = namespaces.singleOrNull()
        val stored = candidate?.let { readScope(it) }
        val fingerprint = identity().fingerprint
        val keep = !wipeOnReady && stored != null && fingerprint != null && stored.identity == fingerprint && !expired(stored)
        wipeOnReady = false
        if (keep && candidate != null) {
            namespace = candidate.name.removePrefix(ENTRY_PREFIX)
            record = stored
        } else {
            namespace = UUID.randomUUID().toString()
            record = null
        }
        for (child in children) {
            if (child.name != ENTRY_PREFIX + namespace) moveToTrash(child)
        }
        namespaceDirectory().mkdirs()
        scope.launch(io) { cleanupTrash() }
    }

    /** 要在锁里调。 */
    private fun wipeLocked() {
        wipeHooks.forEach { runCatching(it) }
        generation++
        moveToTrash(namespaceDirectory())
        namespace = UUID.randomUUID().toString()
        record = null
        namespaceDirectory().mkdirs()
        scope.launch(io) { cleanupTrash() }
    }

    private fun evictLocked(kind: Kind, limit: Limit, keep: String) {
        val files = kindDirectory(kind).listFiles()?.filter { it.isFile }.orEmpty().sortedByDescending { it.lastModified() }
        var count = 0
        var total = 0L
        for (file in files) {
            val size = file.length()
            if (file.name == keep || (count < limit.maxEntries && total + size <= limit.maxBytes)) {
                count++
                total += size
            } else {
                file.delete()
            }
        }
    }

    private fun readScope(directory: File): ScopeRecord? = runCatching {
        val json = NoteFableJson.parseToJsonElement(File(directory, SCOPE_FILE).readText()) as JsonObject
        ScopeRecord(
            identity = json.getValue("identity").jsonPrimitive.content,
            account = (json["account"] as? JsonPrimitive)?.takeIf { it.isString }?.content,
            confirmedAt = (json["confirmedAt"] as? JsonPrimitive)?.longOrNull,
        )
    }.getOrNull()

    private fun writeScopeLocked(next: ScopeRecord) {
        val directory = namespaceDirectory().apply { mkdirs() }
        val json: JsonElement = buildJsonObject {
            put("identity", next.identity)
            next.account?.let { put("account", it) }
            next.confirmedAt?.let { put("confirmedAt", it) }
        }
        val tmp = File(directory, "$SCOPE_FILE.tmp")
        val target = File(directory, SCOPE_FILE)
        runCatching {
            tmp.writeText(json.toString())
            if (!tmp.renameTo(target)) {
                target.delete()
                tmp.renameTo(target)
            }
        }
        record = next
    }

    private fun namespaceDirectory() = File(root, ENTRY_PREFIX + namespace)

    private fun kindDirectory(kind: Kind) = File(namespaceDirectory(), kind.dir)

    private fun entryFile(kind: Kind, key: String) = File(kindDirectory(kind), fileName(key))

    private fun moveToTrash(file: File) {
        if (!file.exists() || file.name.startsWith(TRASH_PREFIX)) return
        val trash = File(root, TRASH_PREFIX + UUID.randomUUID())
        if (!file.renameTo(trash)) file.deleteRecursively()
    }

    private fun cleanupTrash() {
        root.listFiles()?.filter { it.name.startsWith(TRASH_PREFIX) }?.forEach { it.deleteRecursively() }
    }

    companion object {
        const val SESSIONS_KEY = "sessions"
        const val PROJECTS_KEY = "projects"
        const val PAGES_KEY = "pages"

        /** 登录用户的缓存多久没被 /api/account 确认过就不用（Auth.js 会话的最长期限，网页 SIGNED_IN_CACHE_MAX_AGE_MS）。 */
        const val SIGNED_IN_MAX_AGE_MS = 365L * 24 * 60 * 60 * 1000

        /** 单个条目的上限。 */
        const val MAX_ENTRY_BYTES = 8L * 1024 * 1024

        /** 和网页一样：列表 8 份 / 4 MB，聊天历史 24 份 / 12 MB。 */
        val DEFAULT_LIMITS = mapOf(
            Kind.Lists to Limit(maxEntries = 8, maxBytes = 4L * 1024 * 1024),
            Kind.Messages to Limit(maxEntries = 24, maxBytes = 12L * 1024 * 1024),
        )

        private const val ENTRY_PREFIX = "v1-"
        private const val TRASH_PREFIX = "trash-"
        private const val TMP_NAME = "tmp"
        private const val SCOPE_FILE = "scope.json"
        private val SAFE_KEY = Regex("^[A-Za-z0-9_-]{1,80}$")

        /** 服务端 ID 这样的键直接当文件名（[retain] 要从文件名认出键）；别的用散列。 */
        internal fun fileName(key: String): String = if (SAFE_KEY.matches(key)) "$key.json" else "h-${fnv1a64(key)}.json"

        /** /api/account 的账号在缓存里的标记：未登录是 guest，登录是账号标识的散列（不存邮箱本身）。 */
        fun accountTag(identityKey: String?): String = if (identityKey == null) "guest" else "user:${fnv1a64(identityKey)}"

        private fun fnv1a64(text: String): String {
            var hash = -0x340d631b7bdddcdbL // 0xcbf29ce484222325
            for (byte in text.encodeToByteArray()) {
                hash = hash xor (byte.toLong() and 0xff)
                hash *= 0x100000001b3L
            }
            return java.lang.Long.toHexString(hash).padStart(16, '0')
        }
    }
}
