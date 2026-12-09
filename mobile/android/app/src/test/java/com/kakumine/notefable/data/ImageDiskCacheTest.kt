package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** 图片的磁盘缓存（ImageDiskCache）：按身份分区、换身份清掉、过期凭证不写、过期和启动时的清扫、上限和坏条目。 */
class ImageDiskCacheTest {
    private lateinit var root: File
    private var clock = 1_800_000_000_000L

    /** 下一次有人看时钟时做一次（读图片时解文件头在锁外面看时钟：用它在"读到一半"的时候换身份）。 */
    private var onNextClockRead: (() -> Unit)? = null
    private var identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")

    private val cover = "https://app.notefable.test/api/pages/covers?key=page-covers%2Fu1%2Fa.png"
    private val photo = "https://app.notefable.test/api/attachments/att1/image"
    private val hour = 60L * 60 * 1000

    @Before
    fun setUp() {
        root = Files.createTempDirectory("image-disk-cache").toFile()
    }

    @After
    fun tearDown() {
        root.deleteRecursively()
    }

    /** Unconfined：后台的清理在调用处同步做完，测试里不用等。 */
    private fun cache(maxBytes: Long = 1_000_000, maxEntryBytes: Long = 500_000) = ImageDiskCache(
        root,
        identity = { identity },
        scope = CoroutineScope(Dispatchers.Unconfined),
        io = Dispatchers.Unconfined,
        now = {
            onNextClockRead?.also { onNextClockRead = null }?.invoke()
            clock
        },
        maxBytes = maxBytes,
        maxEntryBytes = maxEntryBytes,
    )

    private fun bytes(count: Int, fill: Int = 7) = ByteArray(count) { fill.toByte() }

    private fun ImageDiskCache.put(key: String, data: ByteArray, maxAge: Long = hour, type: String? = "image/png") =
        store(key, data, type, maxAge, token())

    private fun namespaces() = root.listFiles().orEmpty().filter { it.name.startsWith("v1-") }

    private fun entries() = namespaces().flatMap { it.listFiles().orEmpty().toList() }.filter { it.name.endsWith(".img") }

    private fun tick(millis: Long = 1_000): Long {
        clock += millis
        return clock
    }

    @Test
    fun `stores and reads back the raw bytes and content type across launches of the same identity`() {
        val first = cache()
        assertNull(first.read(cover))
        assertTrue(first.put(cover, bytes(100)))
        assertArrayEquals(bytes(100), first.read(cover)!!.bytes)

        val next = cache()
        val image = next.read(cover)!!
        assertArrayEquals(bytes(100), image.bytes)
        assertEquals("image/png", image.contentType)
        assertNull(next.read(photo))
        assertEquals(1, namespaces().size)
    }

    @Test
    fun `a missing content type stays missing`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(10), type = null))
        assertNull(cache.read(cover)!!.contentType)
    }

    @Test
    fun `cookies that no longer match the stored fingerprint wipe the cache at launch without reading it`() {
        val first = cache()
        assertTrue(first.put(cover, bytes(100)))
        val old = namespaces().single().name

        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-b")
        val next = cache()
        assertNull(next.read(cover))
        assertTrue(entries().isEmpty())
        assertFalse(File(root, old).exists())

        // 换回原来的指纹也不会再出现：已经删了。
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
        assertNull(cache().read(cover))
    }

    @Test
    fun `an identity that is not settled yet at launch wipes the cache`() {
        assertTrue(cache().put(cover, bytes(100)))

        identity = IdentitySnapshot(epoch = 0, fingerprint = null)
        val next = cache()
        assertNull(next.read(cover))
        assertTrue(entries().isEmpty())

        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
        assertNull(next.read(cover))
    }

    @Test
    fun `starts a fresh namespace when it cannot tell which one is current`() {
        assertTrue(cache().put(cover, bytes(100)))
        val kept = namespaces().single()
        // 换身份时旧目录没能移走：留下了两个命名空间，哪个都不用。
        kept.copyRecursively(File(root, "v1-stale"))

        val next = cache()
        assertNull(next.read(cover))
        assertTrue(entries().isEmpty())
        assertTrue(next.put(cover, bytes(8)))
        assertEquals(1, namespaces().size)
        assertNotEquals(kept.name, namespaces().single().name)
    }

    @Test
    fun `a namespace without an owner record is not trusted`() {
        assertTrue(cache().put(cover, bytes(100)))
        File(namespaces().single(), "identity").delete()
        assertNull(cache().read(cover))
        assertTrue(entries().isEmpty())
    }

    @Test
    fun `expired entries are not returned and are deleted`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100), maxAge = 60_000))
        tick(59_000)
        assertNotNull(cache.read(cover))
        tick(1_000)
        assertNull(cache.read(cover))
        assertTrue(entries().isEmpty())
        assertEquals(0, cache.storedBytes)
    }

    @Test
    fun `launch sweeps expired and corrupt entries that are never read again`() {
        val first = cache()
        assertTrue(first.put(cover, bytes(100), maxAge = 60_000))
        assertTrue(first.put(photo, bytes(100), maxAge = 24 * hour))
        val broken = File(namespaces().single(), "0000000000000000ffffffffffffffff.img").apply { writeText("not an entry") }
        assertEquals(3, entries().size)

        tick(2 * hour)
        val next = cache()
        // 第一次用（读别的图片）时在后台扫：过期的和文件头坏了的都删掉，没过期的留着。
        assertNotNull(next.read(photo))
        assertEquals(1, entries().size)
        assertFalse(broken.exists())
        assertNull(next.read(cover))
    }

    @Test
    fun `removeAll wipes everything and rejects writes that started before the identity change`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        val before = namespaces().single().name
        val stale = cache.token()

        cache.removeAll()
        assertNull(cache.read(cover))
        assertFalse(File(root, before).exists())
        assertTrue(root.listFiles().orEmpty().none { it.name.startsWith("trash-") })
        assertEquals(0, cache.storedBytes)

        // 换身份之前发出的请求这时才回来：不写进新身份的缓存。
        assertFalse(cache.store(cover, bytes(100), "image/png", hour, stale))
        assertNull(cache.read(cover))
        assertTrue(entries().isEmpty())

        // 换身份之后拿的凭证照常能写，也只在新的命名空间里。
        assertTrue(cache.put(cover, bytes(8, fill = 9)))
        assertArrayEquals(bytes(8, fill = 9), cache.read(cover)!!.bytes)
        assertNotEquals(before, namespaces().single().name)
        // 下次启动（同一个身份）接着用新的。
        assertArrayEquals(bytes(8, fill = 9), cache().read(cover)!!.bytes)
    }

    @Test
    fun `removeAll before the first use still removes what an earlier launch stored`() {
        assertTrue(cache().put(cover, bytes(100)))
        val before = namespaces().single().name

        // 这次启动还没读过图片就换了身份（指纹碰巧一样也不留）。
        val next = cache()
        next.removeAll()
        assertFalse(File(root, before).exists())
        assertNull(next.read(cover))
        assertTrue(entries().isEmpty())
    }

    @Test
    fun `an identity change in the middle of a write leaves nothing behind`() {
        val cache = cache()
        val token = cache.token()
        // 字节正往临时文件里写的时候换了身份。
        val stored = cache.store(cover, 100, "image/png", hour, token) { out ->
            out.write(bytes(100))
            cache.removeAll()
        }
        assertFalse(stored)
        assertNull(cache.read(cover))
        assertTrue(entries().isEmpty())
        assertTrue(File(root, "tmp").listFiles().orEmpty().isEmpty())
    }

    @Test
    fun `a write is rejected when the sign-in state changed even before removeAll ran`() {
        val cache = cache()
        val token = cache.token()
        // 登录的请求回来了（闸门的代数加一、身份未确定），界面还没来得及调 removeAll。
        identity = IdentitySnapshot(epoch = 1, fingerprint = null)
        assertFalse(cache.store(cover, bytes(100), "image/png", hour, token))
        // 新身份确定后，旧凭证仍然不行（代数不同）。
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-b")
        assertFalse(cache.store(cover, bytes(100), "image/png", hour, token))
        // 同一个代数下确定成了别的身份，也不行。
        val other = cache.token()
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-c")
        assertFalse(cache.store(cover, bytes(100), "image/png", hour, other))
        assertTrue(entries().isEmpty())
    }

    @Test
    fun `a request sent before the identity settled is not stored once sign-in reset the gate`() {
        val cache = cache()
        // 冷启动、身份还没确定时发出的请求（带的是旧 Cookie）。
        identity = IdentitySnapshot(epoch = 0, fingerprint = null)
        val early = cache.token()
        // 登录的请求回来：闸门重置，接着由别的请求确定成新身份。界面还没来得及调 removeAll。
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-b")
        assertFalse(cache.store(cover, bytes(100), "image/png", hour, early))
        assertTrue(entries().isEmpty())
        // 新身份自己的请求照常存。
        assertTrue(cache.put(cover, bytes(10)))
    }

    @Test
    fun `an identity change in the middle of a read gives nothing back`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))

        // 读到一半换了身份、新身份在同一个地址下存了自己的：读的人拿不到上一个身份的，新的那份也不受影响。
        onNextClockRead = {
            identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-b")
            cache.removeAll()
            assertTrue(cache.put(cover, bytes(30, fill = 5)))
        }
        assertNull(cache.read(cover))
        assertNull(onNextClockRead)
        assertArrayEquals(bytes(30, fill = 5), cache.read(cover)!!.bytes)

        // 读到一半登录的请求回来了（闸门重置，界面还没调 removeAll）：也不给。
        onNextClockRead = { identity = IdentitySnapshot(epoch = 2, fingerprint = null) }
        assertNull(cache.read(cover))
        assertNull(onNextClockRead)
    }

    @Test
    fun `nothing is read or written while the identity is unsettled, and a request that settles it may write`() {
        identity = IdentitySnapshot(epoch = 0, fingerprint = null)
        val cache = cache()
        assertFalse(cache.put(cover, bytes(100)))

        // 这个请求自己把身份定了下来：凭证是确定之前拿的，写入时已经确定。
        val token = cache.token()
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
        assertTrue(cache.store(cover, bytes(100), "image/png", hour, token))
        assertNotNull(cache.read(cover))

        // 又变回未确定（退出登录的请求回来了）：存着的不再给出。
        identity = IdentitySnapshot(epoch = 1, fingerprint = null)
        assertNull(cache.read(cover))
    }

    @Test
    fun `content stored under one fingerprint is never served to another without a restart`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        // 没经过 removeAll 身份就变了（不该出现）：读不到；新身份一写，旧的整个移走。
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-b")
        assertNull(cache.read(cover))
        val old = namespaces().single().name
        assertTrue(cache.put(photo, bytes(8)))
        assertFalse(File(root, old).exists())
        assertNull(cache.read(cover))
        assertNotNull(cache.read(photo))
        assertEquals(1, entries().size)
    }

    @Test
    fun `an entry over the per-image limit is not stored`() {
        val cache = cache(maxBytes = 10_000, maxEntryBytes = 1_000)
        assertFalse(cache.put(cover, bytes(1_001)))
        assertTrue(cache.put(cover, bytes(1_000)))
        assertFalse(cache.put(photo, ByteArray(0)))
        assertFalse(cache.put(photo, bytes(10), maxAge = 0))
        // 说好的长度和实际写出的不一样：不存。
        assertFalse(cache.store(photo, 10, "image/png", hour, cache.token()) { it.write(bytes(9)) })
        assertFalse(cache.store(photo, 10, "image/png", hour, cache.token()) { throw java.io.IOException("disk full") })
        assertEquals(1, entries().size)
        assertTrue(File(root, "tmp").listFiles().orEmpty().isEmpty())
    }

    @Test
    fun `evicts the least recently used entries over the size limit`() {
        val cache = cache(maxBytes = 10_000, maxEntryBytes = 5_000)
        val keys = (1..3).map { "https://app.notefable.test/api/attachments/a$it/image" }
        for (key in keys) {
            tick()
            assertTrue(cache.put(key, bytes(3_000)))
        }
        // 最早存的那张刚被看过：留着。
        tick()
        assertNotNull(cache.read(keys[0]))
        tick()
        assertTrue(cache.put(photo, bytes(3_000)))

        assertTrue(cache.storedBytes <= 10_000)
        assertNotNull(cache.read(keys[0]))
        assertNull(cache.read(keys[1]))
        assertNotNull(cache.read(photo))
    }

    @Test
    fun `the size limit holds after a restart too`() {
        val first = cache(maxBytes = 20_000, maxEntryBytes = 5_000)
        val keys = (1..4).map { "https://app.notefable.test/api/attachments/a$it/image" }
        for (key in keys) {
            tick()
            assertTrue(first.put(key, bytes(3_000)))
        }
        tick()
        assertNotNull(first.read(keys[0]))

        // 上限变小了（或文件是别的途径多出来的）：下次启动第一次用时按最近使用删到上限以内。
        tick()
        val next = cache(maxBytes = 7_000, maxEntryBytes = 5_000)
        assertTrue(next.storedBytes <= 7_000)
        assertNotNull(next.read(keys[0]))
        assertNull(next.read(keys[1]))
        assertNull(next.read(keys[2]))
        assertNotNull(next.read(keys[3]))
    }

    @Test
    fun `overwrites an entry and ignores corrupt or foreign files`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        assertTrue(cache.put(cover, bytes(50, fill = 3)))
        assertArrayEquals(bytes(50, fill = 3), cache.read(cover)!!.bytes)
        assertEquals(1, entries().size)

        // 文件坏了：读不出来，删掉。
        val file = entries().single()
        file.writeBytes(bytes(40))
        assertNull(cache.read(cover))
        assertFalse(file.exists())

        // 文件名对、里面记的却是别的地址（散列撞了）：不给。
        assertTrue(cache.put(photo, bytes(20)))
        entries().single().copyTo(File(namespaces().single(), ImageDiskCache.fileName(cover)))
        assertNull(cache.read(cover))
        assertNotNull(cache.read(photo))
    }

    @Test
    fun `a file cut short or padded is not served, and the next download replaces it`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        val file = entries().single()
        val whole = file.readBytes()

        // 断电时没写完：文件头是好的，图片只有一半。
        file.writeBytes(whole.copyOf(whole.size - 40))
        assertNull(cache.read(cover))
        file.writeBytes(whole + bytes(8))
        assertNull(cache.read(cover))

        assertTrue(cache.put(cover, bytes(100, fill = 9)))
        assertArrayEquals(bytes(100, fill = 9), cache.read(cover)!!.bytes)
        assertEquals(1, entries().size)
        assertEquals(cache().storedBytes, cache.storedBytes)
    }

    @Test
    fun `keeps working when the system clears the cache directory while the app is running`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        assertTrue(cache.put(photo, bytes(100)))

        // 在系统设置里"清除缓存"：cacheDir 下面的东西全没了，进程还在。
        root.listFiles().orEmpty().forEach { it.deleteRecursively() }
        assertNull(cache.read(cover))

        assertTrue(cache.put(cover, bytes(60)))
        assertArrayEquals(bytes(60), cache.read(cover)!!.bytes)
        assertNull(cache.read(photo))
        assertEquals(1, entries().size)
        // 记的总大小也从头算，没把清掉的那两张算进去。
        assertEquals(cache().storedBytes, cache.storedBytes)
        assertArrayEquals(bytes(60), cache().read(cover)!!.bytes)
    }

    @Test
    fun `remove deletes one entry and ignores a stale token from before an identity change`() {
        val cache = cache()
        assertTrue(cache.put(cover, bytes(100)))
        assertTrue(cache.put(photo, bytes(100)))
        cache.remove(cover)
        assertNull(cache.read(cover))
        assertNotNull(cache.read(photo))
        assertEquals(1, entries().size)

        val stale = cache.token()
        cache.removeAll()
        assertTrue(cache.put(photo, bytes(50, fill = 9)))
        cache.remove(photo, stale)
        assertArrayEquals(bytes(50, fill = 9), cache.read(photo)!!.bytes)
    }

    @Test
    fun `file names are stable and do not leak the address`() {
        val name = ImageDiskCache.fileName(cover)
        assertEquals(name, ImageDiskCache.fileName(cover))
        assertNotEquals(name, ImageDiskCache.fileName(photo))
        assertTrue(Regex("^[0-9a-f]{32}\\.img$").matches(name))
    }

    @Test
    fun `launch clears leftovers from an interrupted write or delete`() {
        assertTrue(cache().put(cover, bytes(100)))
        File(root, "tmp").apply { mkdirs() }.resolve("half-written").writeBytes(bytes(10))
        File(root, "trash-old").apply { mkdirs() }.resolve("x.img").writeBytes(bytes(10))
        File(root, "stray.txt").writeText("x")

        val next = cache()
        assertNotNull(next.read(cover))
        assertEquals(listOf(namespaces().single().name), root.listFiles().orEmpty().map { it.name })
    }

    @Test
    fun `concurrent reads, writes and identity changes never surface an earlier identity's image`() {
        val current = java.util.concurrent.atomic.AtomicReference(IdentitySnapshot(epoch = 0, fingerprint = "fp"))
        // token() 读到的身份代数（每个线程自己的）：图片的内容就写这个数，读出来就知道它是哪一代存的。
        val seen = ThreadLocal<Int>()
        val cache = ImageDiskCache(
            root,
            identity = { current.get().also { seen.set(it.epoch) } },
            scope = CoroutineScope(Dispatchers.Unconfined),
            io = Dispatchers.Unconfined,
            maxBytes = 200_000,
            maxEntryBytes = 50_000,
        )
        val failures = java.util.concurrent.ConcurrentLinkedQueue<String>()
        val stop = java.util.concurrent.atomic.AtomicBoolean(false)
        val workers = (0 until 4).map { worker ->
            Thread {
                var i = 0
                while (!stop.get()) {
                    val key = "https://app.notefable.test/api/attachments/w$worker-${i++ % 5}/image"
                    val token = cache.token()
                    cache.store(key, bytes(2_000, fill = seen.get()), "image/png", hour, token)
                    // 这之后读到的图片，不能是比这时更早的身份存的。
                    val floor = current.get().epoch
                    val image = cache.read(key) ?: continue
                    if (image.bytes[0].toInt() < floor) failures += "read an image of identity ${image.bytes[0]} under identity $floor"
                }
            }.apply { start() }
        }
        repeat(60) { round ->
            Thread.sleep(2)
            // 和 App 里一样的顺序：登录 / 退出的请求回来（代数加一、身份未确定）→ 界面清缓存 → 下一个请求把身份定下来。
            // 指纹故意不变：两个账号的指纹碰巧一样时也不能串。
            current.set(IdentitySnapshot(epoch = round + 1, fingerprint = null))
            cache.removeAll()
            current.set(IdentitySnapshot(epoch = round + 1, fingerprint = "fp"))
        }
        stop.set(true)
        workers.forEach { it.join(5_000) }
        assertTrue(failures.joinToString(), failures.isEmpty())
        assertTrue(workers.none { it.isAlive })
    }
}
