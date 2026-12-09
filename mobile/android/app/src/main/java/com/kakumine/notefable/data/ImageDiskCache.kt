package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID

/**
 * 哪些本站图片可以放进磁盘缓存、放多久（[ImageDiskCache]；规则和 iOS 的 `ImageDiskCachePolicy` 一样）。
 * 只认"地址定了内容就不变"的本站图片；别的地址（外站、`data:` / `content:` / `file:`、没带版本的头像）都不存。
 */
object ImageDiskCachePolicy {
    /** 地址里的键或版本一变内容就换的（服务端 `Cache-Control: private, max-age=31536000, immutable`）：封面 / 页面图标、笔记文件、带版本的头像。 */
    const val IMMUTABLE_MAX_AGE_MS = 30L * 24 * 60 * 60 * 1000

    /** 按 ID 不变、但会随聊天一起删掉的：聊天附件图片、提案缩略图。留得短一些。 */
    const val CHAT_IMAGE_MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000

    private const val ID_SEGMENT = "[A-Za-z0-9_-]{1,64}"
    private val ATTACHMENT_IMAGE = Regex("^/api/attachments/$ID_SEGMENT/image$")
    private val PROPOSAL_IMAGE = Regex("^/api/proposals/$ID_SEGMENT/image$")
    private val CHANGE_INDEX = Regex("^[0-9]{1,4}$")

    /** 可以存就返回保留的毫秒数，不能存是 null。[site] 是本站的地址（`BuildConfig.BASE_URL`）：协议、主机、端口都一样才算本站。 */
    fun maxAgeMillis(url: HttpUrl, site: HttpUrl): Long? {
        if (url.scheme != site.scheme || url.host != site.host || url.port != site.port) return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null) return null
        // 恰好出现一次、而且不是空的参数值；否则 null。
        fun value(name: String): String? = url.queryParameterValues(name).singleOrNull()?.takeIf { it.isNotEmpty() }
        val path = url.encodedPath
        return when {
            path == "/api/pages/covers" || path == "/api/pages/files" -> if (value("key") != null) IMMUTABLE_MAX_AGE_MS else null
            path == "/api/account/avatar" -> if (value("v") != null) IMMUTABLE_MAX_AGE_MS else null
            ATTACHMENT_IMAGE.matches(path) -> if (url.querySize == 0) CHAT_IMAGE_MAX_AGE_MS else null
            PROPOSAL_IMAGE.matches(path) -> {
                val change = value("change")
                val side = value("side")
                if (change != null && CHANGE_INDEX.matches(change) && (side == "before" || side == "after")) CHAT_IMAGE_MAX_AGE_MS else null
            }
            else -> null
        }
    }

    /** 同上，地址是字符串时用（不是 http(s) 地址的一律不存）。 */
    fun maxAgeMillis(url: String, baseUrl: String): Long? {
        val site = baseUrl.toHttpUrlOrNull() ?: return null
        return maxAgeMillis(url.toHttpUrlOrNull() ?: return null, site)
    }
}

/**
 * 本站图片的磁盘缓存（图片的原始字节，iOS `ImageDiskCache.swift`）：冷启动后封面、页面图标、头像、聊天里的图片不用再下载一遍。
 * Coil 自带的磁盘缓存不分身份、也不过期，已经关掉；图片请求经过 [ImageCacheInterceptor] 时读写这里。
 *
 * - 只存 [ImageDiskCachePolicy] 认的地址，键是本站的那个稳定地址；服务端转去的 Private Blob 短时签名地址从不落盘。
 * - 按身份分区（和 [PersistentCache] 同一套）：条目放在 `<root>/v1-<命名空间>/`，命名空间里的 `identity` 文件记着写入时
 *   [IdentityGate] 确定的身份指纹（Cookie 的散列，不是 Cookie）。第一次用时，存盘的 Cookie 和这个指纹对不上
 *   （换了 Cookie、还没确定、命名空间不止一个）就整个移走不读。
 * - 换身份（登录、退出、切换账号、删号）和 /api/account 说账号不同时调 [removeAll]：换新的命名空间，旧目录当场改名、在后台删，
 *   之前拿的凭证（[Token]）全部作废——换身份之前发出的请求回来后写不进新身份的缓存。
 * - 总大小有上限（默认 100 MB），超过时按最近使用的先后删到 90%；单张太大的不存。先写临时文件再改名（原子）。
 *   过期的条目读到时删；每次启动时也在后台把过期（或文件头坏了）的扫掉。
 * - 放在 cacheDir（不进云备份，空间不够时系统可以清）。读写都会碰磁盘，不要在主线程上调（[token] 和 [removeAll] 除外）。
 */
class ImageDiskCache(
    val root: File,
    /** 现在的身份（[IdentityGate.snapshot]）。 */
    private val identity: () -> IdentitySnapshot,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val now: () -> Long = System::currentTimeMillis,
    val maxBytes: Long = DEFAULT_MAX_BYTES,
    maxEntryBytes: Long = DEFAULT_MAX_ENTRY_BYTES,
) {
    /** 单张图片的上限（字节）。 */
    val maxEntryBytes: Long = minOf(maxEntryBytes, maxBytes)

    /** 发请求前拿的凭证。[identity] 是拿的时候已确定的指纹（没确定时为 null，写入时再看确定的是谁）。 */
    class Token internal constructor(internal val generation: Long, internal val epoch: Int, internal val identity: String?)

    /** 存着的一张图片：原始字节和下载时的 Content-Type。 */
    class Image(val bytes: ByteArray, val contentType: String?)

    private class Entry(val size: Long, var lastUsed: Long)

    private val lock = Any()

    @Volatile
    private var generation = 0L
    private var ready = false
    private var namespace = UUID.randomUUID().toString()

    /** 当前命名空间属于谁（`identity` 文件里的指纹）；还没存过东西时为 null。 */
    private var owner: String? = null

    /** 当前命名空间里的条目（文件名 → 大小、最近使用）。第一次要用时从目录读。 */
    private var index: HashMap<String, Entry>? = null
    private var totalBytes = 0L

    /** 发请求前调。不碰磁盘。 */
    fun token(): Token {
        val snapshot = identity()
        return Token(generation, snapshot.epoch, snapshot.fingerprint)
    }

    /** 存着、没过期、属于现在这个身份的那张图片；没有、坏了或身份对不上时为 null。 */
    fun read(key: String): Image? {
        val (file, started) = synchronized(lock) {
            ensureReady()
            if (!readableLocked()) return null
            entryFile(key) to generation
        }
        if (!file.isFile) return null
        val image = runCatching { decode(file, key) }.getOrNull()
        synchronized(lock) {
            // 读的途中换了身份：这是上一个身份的，不给，也不动新命名空间里的东西。
            if (generation != started || !readableLocked()) return null
            if (image == null) {
                // 过期或文件头坏了：删掉（在锁里再看一次，刚被重新写过的不删）。别的读不出来的情况留给下一次写入盖掉。
                if (isExpired(file, now())) removeEntryLocked(file.name)
                return null
            }
            // 记下最近使用（文件修改时间，下次启动时按它排先后）。
            val stamp = now()
            index?.get(file.name)?.lastUsed = stamp
            file.setLastModified(stamp)
        }
        return image
    }

    /**
     * 存一张图片（[size] 字节，由 [write] 写出），[maxAgeMillis] 后过期。
     * 凭证是换身份之前拿的、身份还没确定、太大或写不进去时不存，返回 false。
     */
    fun store(key: String, size: Long, contentType: String?, maxAgeMillis: Long, token: Token, write: (OutputStream) -> Unit): Boolean {
        val keyBytes = key.encodeToByteArray()
        val typeBytes = contentType.orEmpty().encodeToByteArray().takeIf { it.size <= MAX_TYPE_BYTES } ?: ByteArray(0)
        if (maxAgeMillis <= 0 || size <= 0 || size > maxEntryBytes || keyBytes.size > MAX_KEY_BYTES) return false
        synchronized(lock) {
            ensureReady()
            if (settledFor(token) == null) return false
        }
        val tmp = File(File(root, TMP_NAME).apply { mkdirs() }, UUID.randomUUID().toString())
        val expected = HEADER_FIXED_BYTES + keyBytes.size + typeBytes.size + size
        val written = runCatching {
            DataOutputStream(BufferedOutputStream(FileOutputStream(tmp))).use { out ->
                out.write(MAGIC)
                out.writeByte(FORMAT_VERSION)
                out.writeLong(now() + maxAgeMillis)
                out.writeInt(size.toInt())
                out.writeInt(keyBytes.size)
                out.write(keyBytes)
                out.writeShort(typeBytes.size)
                out.write(typeBytes)
                write(out)
            }
            tmp.length()
        }.getOrDefault(-1L)
        if (written != expected) {
            tmp.delete()
            return false
        }
        synchronized(lock) {
            val fingerprint = settledFor(token)
            if (fingerprint == null) {
                tmp.delete()
                return false
            }
            if (owner != null && owner != fingerprint) {
                // 指纹不同的旧内容（不该出现：换身份时都会 removeAll）不和新的混在一起。
                rotateLocked()
                scope.launch(io) { cleanupTrash() }
            } else if (owner != null && !namespaceDirectory().isDirectory) {
                // 目录在运行中没了（在系统设置里清了缓存）：当成空的重新开始，不然要到下次启动才能再存。
                owner = null
                index = HashMap()
                totalBytes = 0
            }
            if (owner == null && !writeOwnerLocked(fingerprint)) {
                tmp.delete()
                return false
            }
            val entries = loadIndexLocked()
            val destination = entryFile(key)
            removeEntryLocked(destination.name)
            if (!tmp.renameTo(destination)) {
                tmp.delete()
                return false
            }
            val stamp = now()
            destination.setLastModified(stamp)
            entries[destination.name] = Entry(written, stamp)
            totalBytes += written
            evictLocked(keep = destination.name)
        }
        return true
    }

    /** 同上，字节已经在手上时用。 */
    fun store(key: String, bytes: ByteArray, contentType: String?, maxAgeMillis: Long, token: Token): Boolean =
        store(key, bytes.size.toLong(), contentType, maxAgeMillis, token) { it.write(bytes) }

    /** 删掉一张（读出来解不成图片时）。带 [token] 时，如果期间换过身份就不再动新身份里的同名条目。 */
    fun remove(key: String, token: Token? = null) {
        synchronized(lock) {
            ensureReady()
            if (token != null && (token.generation != generation || token.epoch != identity().epoch)) return
            removeEntryLocked(entryFile(key).name)
        }
    }

    /**
     * 换身份、账号对不上时调（任何线程，主线程也行：只改名）：之前存的全部不再给出，之前拿的凭证全部作废。
     * 旧目录在这里当场改名（返回时它已经不在任何命名空间下，进程这时被杀也一样），真正的删除在后台做。
     */
    fun removeAll() {
        synchronized(lock) {
            if (ready) {
                rotateLocked()
            } else {
                // 这次启动还没用过：不看存的是谁的，全部移走。
                ready = true
                generation++
                root.listFiles()?.forEach(::moveToTrash)
                index = HashMap()
                totalBytes = 0
            }
        }
        scope.launch(io) { cleanupTrash() }
    }

    /** 现在这个身份存着的总字节数（测试和调试用）。 */
    val storedBytes: Long
        get() = synchronized(lock) {
            ensureReady()
            loadIndexLocked()
            totalBytes
        }

    // ---- 内部 ----

    /**
     * 要在锁里调：凭证还有效（没换过身份）、现在已经确定了身份、而且和拿凭证时确定的一样时，返回现在的指纹；否则 null。
     */
    private fun settledFor(token: Token): String? {
        if (token.generation != generation) return null
        val snapshot = identity()
        val fingerprint = snapshot.fingerprint ?: return null
        return fingerprint.takeIf { token.epoch == snapshot.epoch && (token.identity == null || token.identity == it) }
    }

    /** 要在锁里调：现在确定的身份就是写入时的身份。 */
    private fun readableLocked(): Boolean {
        val current = owner ?: return false
        return current == identity().fingerprint
    }

    /** 要在锁里调。第一次用时：接着用上次的命名空间（指纹和现在存盘的 Cookie 对得上时），别的都移走。 */
    private fun ensureReady() {
        if (ready) return
        ready = true
        root.mkdirs()
        val children = root.listFiles().orEmpty()
        // 命名空间不止一个（换身份时旧的没能移走）就分不清哪个是现在这个身份的：全部不用。
        val candidate = children.filter { it.isDirectory && it.name.startsWith(ENTRY_PREFIX) }.singleOrNull()
        val stored = candidate?.let(::readOwner)
        val fingerprint = identity().fingerprint
        if (candidate != null && stored != null && fingerprint != null && stored == fingerprint) {
            namespace = candidate.name.removePrefix(ENTRY_PREFIX)
            owner = stored
        }
        for (child in children) {
            if (child.name != ENTRY_PREFIX + namespace) moveToTrash(child)
        }
        val kept = namespace
        scope.launch(io) {
            cleanupTrash()
            sweepExpired(kept)
        }
    }

    /** 要在锁里调：换一个新的命名空间，旧目录移走，之前拿的凭证作废。 */
    private fun rotateLocked() {
        generation++
        moveToTrash(namespaceDirectory())
        namespace = UUID.randomUUID().toString()
        owner = null
        index = HashMap()
        totalBytes = 0
    }

    /** 要在锁里调。 */
    private fun loadIndexLocked(): HashMap<String, Entry> {
        index?.let { return it }
        val entries = HashMap<String, Entry>()
        var total = 0L
        for (file in namespaceDirectory().listFiles().orEmpty()) {
            if (!file.isFile || !file.name.endsWith(FILE_SUFFIX)) continue
            val size = file.length()
            entries[file.name] = Entry(size, file.lastModified())
            total += size
        }
        index = entries
        totalBytes = total
        evictLocked(keep = null)
        return entries
    }

    /** 要在锁里调。超过上限时删最久没用的，直到降到上限的 90%（不用每存一张就删一次）。 */
    private fun evictLocked(keep: String?) {
        val entries = index ?: return
        if (totalBytes <= maxBytes) return
        val target = maxBytes / 10 * 9
        for ((name, _) in entries.entries.sortedBy { it.value.lastUsed }) {
            if (totalBytes <= target) break
            if (name != keep) removeEntryLocked(name)
        }
    }

    /** 要在锁里调。 */
    private fun removeEntryLocked(name: String) {
        index?.remove(name)?.let { totalBytes -= it.size }
        File(namespaceDirectory(), name).delete()
    }

    /** 后台把 [swept] 这个命名空间里过期（或文件头坏了）的条目删掉。只读每个文件开头的几个字节。 */
    private fun sweepExpired(swept: String) {
        val files = File(root, ENTRY_PREFIX + swept).listFiles().orEmpty()
        for (file in files) {
            if (!file.name.endsWith(FILE_SUFFIX) || !isExpired(file, now())) continue
            synchronized(lock) {
                // 换过身份（目录已经移走）就不管；在锁里再看一次，刚被重新写过的不删。
                if (namespace == swept && isExpired(file, now())) removeEntryLocked(file.name)
            }
        }
    }

    /** 文件头对（魔数、版本、键一样，长度对得上）而且没过期时的图片；否则 null。 */
    private fun decode(file: File, key: String): Image? {
        val stream = FileInputStream(file)
        // 长度从已经打开的这个文件上拿：读的途中同名文件被新的一份换掉也对得上。
        val length = runCatching { stream.channel.size() }.getOrElse { stream.close(); throw it }
        return DataInputStream(stream.buffered()).use { input ->
            val magic = ByteArray(MAGIC.size).also(input::readFully)
            if (!magic.contentEquals(MAGIC) || input.readByte().toInt() != FORMAT_VERSION) return null
            if (input.readLong() <= now()) return null
            val size = input.readInt()
            val keyLength = input.readInt()
            if (keyLength !in 1..MAX_KEY_BYTES) return null
            val storedKey = ByteArray(keyLength).also(input::readFully)
            if (!storedKey.contentEquals(key.encodeToByteArray())) return null
            val typeLength = input.readUnsignedShort()
            if (typeLength > MAX_TYPE_BYTES) return null
            val type = ByteArray(typeLength).also(input::readFully).decodeToString()
            // 文件比文件头说的短或长（断电时没写完）：当成坏的。
            if (size <= 0 || size > maxEntryBytes || length != HEADER_FIXED_BYTES + keyLength + typeLength + size) return null
            Image(ByteArray(size).also(input::readFully), type.ifEmpty { null })
        }
    }

    private fun readOwner(directory: File): String? =
        runCatching { File(directory, OWNER_FILE).readText() }.getOrNull()?.takeIf { it.isNotEmpty() }

    /** 要在锁里调：记下当前命名空间属于 [fingerprint]。写不进去返回 false。 */
    private fun writeOwnerLocked(fingerprint: String): Boolean {
        val directory = namespaceDirectory().apply { mkdirs() }
        val tmp = File(directory, "$OWNER_FILE.tmp")
        val target = File(directory, OWNER_FILE)
        val saved = runCatching {
            tmp.writeText(fingerprint)
            tmp.renameTo(target) || (target.delete() && tmp.renameTo(target))
        }.getOrDefault(false)
        if (!saved) {
            tmp.delete()
            return false
        }
        owner = fingerprint
        return true
    }

    private fun namespaceDirectory() = File(root, ENTRY_PREFIX + namespace)

    private fun entryFile(key: String) = File(namespaceDirectory(), fileName(key))

    /** 改名是一瞬间的事：改完以后旧的就不会再被读到，真正的删除在后台做。 */
    private fun moveToTrash(file: File) {
        if (!file.exists() || file.name.startsWith(TRASH_PREFIX)) return
        val trash = File(root, TRASH_PREFIX + UUID.randomUUID())
        if (!file.renameTo(trash)) file.deleteRecursively()
    }

    private fun cleanupTrash() {
        root.listFiles()?.filter { it.name.startsWith(TRASH_PREFIX) }?.forEach { it.deleteRecursively() }
    }

    companion object {
        const val DEFAULT_MAX_BYTES = 100L * 1024 * 1024
        const val DEFAULT_MAX_ENTRY_BYTES = 16L * 1024 * 1024

        private const val ENTRY_PREFIX = "v1-"
        private const val TRASH_PREFIX = "trash-"
        private const val TMP_NAME = "tmp"
        private const val OWNER_FILE = "identity"
        private const val FILE_SUFFIX = ".img"

        // 文件格式：魔数 "NFIC" + 版本 1 + 过期时刻（毫秒，Long）+ 图片的字节数（Int）+ 键的长度（Int）+ 键（UTF-8）
        // + Content-Type 的长度（Short）+ Content-Type + 图片字节。
        private val MAGIC = "NFIC".encodeToByteArray()
        private const val FORMAT_VERSION = 1
        private const val HEADER_FIXED_BYTES = 4L + 1 + 8 + 4 + 4 + 2
        private const val MAX_KEY_BYTES = 4096
        private const val MAX_TYPE_BYTES = 255

        /** 两个不同起点的 FNV-1a 64 位散列拼成 32 位十六进制（文件名里看不出地址）；万一撞上，文件头里的键对不上就当没有。 */
        internal fun fileName(key: String): String {
            var first = 0xcbf29ce484222325uL.toLong()
            var second = 0x84222325cbf29ce4uL.toLong()
            for (byte in key.encodeToByteArray()) {
                first = (first xor (byte.toLong() and 0xff)) * 0x100000001b3L
                second = (second xor (byte.toLong() and 0xff)) * 0x100000001b3L
            }
            fun hex(value: Long) = java.lang.Long.toHexString(value).padStart(16, '0')
            return hex(first) + hex(second) + FILE_SUFFIX
        }

        /** 文件头里的过期时刻已过，或文件头读不出来（坏了）。读不到文件（已经没了）不算。 */
        internal fun isExpired(file: File, now: Long): Boolean {
            val input = runCatching { DataInputStream(FileInputStream(file)) }.getOrNull() ?: return false
            return input.use {
                runCatching {
                    val magic = ByteArray(MAGIC.size).also(it::readFully)
                    !magic.contentEquals(MAGIC) || it.readByte().toInt() != FORMAT_VERSION || it.readLong() <= now
                }.getOrDefault(true)
            }
        }
    }
}
