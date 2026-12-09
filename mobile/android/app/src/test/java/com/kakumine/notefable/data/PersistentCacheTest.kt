package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import org.junit.After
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

/** 侧栏列表、聊天历史的磁盘缓存（PersistentCache）：按身份分区、换身份清掉、过期凭证不写、上限和坏条目。 */
class PersistentCacheTest {
    private lateinit var root: File
    private var clock = 1_000_000L
    private var identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")

    private val sessions = ListSerializer(SessionSummary.serializer())
    private val messages = ListSerializer(MessageDto.serializer())

    @Before
    fun setUp() {
        root = Files.createTempDirectory("persistent-cache").toFile()
    }

    @After
    fun tearDown() {
        root.deleteRecursively()
    }

    /** Unconfined：写入在 store 里同步做完，测试里不用等。 */
    private fun cache(limits: Map<PersistentCache.Kind, PersistentCache.Limit> = PersistentCache.DEFAULT_LIMITS) = PersistentCache(
        root,
        identity = { identity },
        scope = CoroutineScope(Dispatchers.Unconfined),
        io = Dispatchers.Unconfined,
        now = { clock },
        limits = limits,
    )

    private fun list(vararg ids: String) = ids.map { SessionSummary(it, "Chat $it") }

    private fun namespaces() = root.listFiles().orEmpty().filter { it.name.startsWith("v1-") }

    private fun tick(): Long {
        clock += 1_000
        return clock
    }

    @Test
    fun `a list stored in one launch is shown in the next launch of the same identity`() = runBlocking {
        val first = cache()
        first.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1", "s2"), sessions, first.token())
        first.awaitWrites()

        val next = cache()
        assertEquals(list("s1", "s2"), next.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `a newer server version replaces the stored one`() = runBlocking {
        val cache = cache()
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, cache.token())
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s2", "s3"), sessions, cache.token())
        cache.awaitWrites()
        assertEquals(list("s2", "s3"), cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `cookies that no longer match the stored fingerprint wipe the cache at launch without reading it`() = runBlocking {
        val first = cache()
        first.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, first.token())
        first.awaitWrites()

        // 下次启动：存盘的 Cookie 换了（例如别的账号、设备 Cookie 被清掉）。
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-b")
        val next = cache()
        assertNull(next.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        // 旧命名空间已移走删掉，换回原来的 Cookie 也读不回来。
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
        assertNull(cache().read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        assertTrue(root.listFiles().orEmpty().none { it.name.startsWith("trash-") && it.exists() && it.listFiles().orEmpty().isNotEmpty() })
    }

    @Test
    fun `an unsettled identity at launch wipes and reads nothing`() = runBlocking {
        val first = cache()
        first.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, first.token())
        first.awaitWrites()

        identity = IdentitySnapshot(epoch = 0, fingerprint = null)
        val next = cache()
        assertNull(next.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
        assertNull(next.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `sign-out, account switch and deletion (removeAll) drop everything and void earlier tokens`() = runBlocking {
        val cache = cache()
        val before = cache.token()
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, before)
        cache.store(PersistentCache.Kind.Messages, "s1", listOf(MessageDto("m1", "USER", "hi")), messages, before)
        cache.awaitWrites()

        cache.removeAll()
        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        // 换身份前发出的请求晚回来：不写。
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("late"), sessions, before)
        cache.awaitWrites()
        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        // 新身份的写入照常。
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("new"), sessions, cache.token())
        cache.awaitWrites()
        assertEquals(list("new"), cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        assertEquals(1, namespaces().size)
    }

    @Test
    fun `a write whose request spanned an identity gate reset is rejected even before removeAll runs`() = runBlocking {
        val cache = cache()
        val token = cache.token()
        // 退出：闸门 reset（代数加一、指纹清掉），界面还没来得及调 removeAll。
        identity = IdentitySnapshot(epoch = 1, fingerprint = null)
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("old-account"), sessions, token)
        // 新身份确定了。
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-b")
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("old-account"), sessions, token)
        cache.awaitWrites()
        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `a token taken before the identity settled writes under the identity that settled`() = runBlocking {
        identity = IdentitySnapshot(epoch = 3, fingerprint = null)
        val cache = cache()
        val token = cache.token()
        identity = IdentitySnapshot(epoch = 3, fingerprint = "fp-c")
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, token)
        cache.awaitWrites()
        assertEquals(list("s1"), cache().read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `an account that differs from the stored one wipes and notifies, the same account keeps it`() = runBlocking {
        val cache = cache()
        var wipes = 0
        cache.addWipeListener { wipes++ }
        assertFalse(cache.verifyAccount(PersistentCache.accountTag("me@example.com"), cache.token()))
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, cache.token())
        cache.awaitWrites()

        assertFalse(cache.verifyAccount(PersistentCache.accountTag("me@example.com"), cache.token()))
        assertEquals(list("s1"), cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
        assertEquals(0, wipes)

        // /api/account 说 user: null（登录过期、账号在别处删了）。
        assertTrue(cache.verifyAccount(PersistentCache.accountTag(null), cache.token()))
        assertEquals(1, wipes)
        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `wipe hooks run on the spot before the wipe, and not for the same account or an identity change`() = runBlocking {
        val cache = cache()
        // 钩子在清之前调：那一刻旧的命名空间还在原处（之后才移走）。
        val seen = mutableListOf<List<String>>()
        cache.addWipeHook { seen += namespaces().map { it.name } }
        // 抛出来的错不拦住清。
        cache.addWipeHook { error("hook failed") }
        cache.verifyAccount(PersistentCache.accountTag("me@example.com"), cache.token())
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, cache.token())
        cache.awaitWrites()
        val before = namespaces().single().name

        assertFalse(cache.verifyAccount(PersistentCache.accountTag("me@example.com"), cache.token()))
        cache.removeAll()
        assertTrue(seen.isEmpty())

        cache.verifyAccount(PersistentCache.accountTag("me@example.com"), cache.token())
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s2"), sessions, cache.token())
        cache.awaitWrites()
        val current = namespaces().single().name
        assertNotEquals(before, current)

        assertTrue(cache.verifyAccount(PersistentCache.accountTag("other@example.com"), cache.token()))
        assertEquals(listOf(listOf(current)), seen)
        assertNotEquals(current, namespaces().single().name)
        assertNull(cache.read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))

        // 写入时发现存着的是别的指纹的（不该出现）：也先调钩子。
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s3"), sessions, cache.token())
        cache.awaitWrites()
        identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-b")
        cache.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s4"), sessions, cache.token())
        cache.awaitWrites()
        assertEquals(2, seen.size)
    }

    @Test
    fun `an account check from before an identity change is ignored`() = runBlocking {
        val cache = cache()
        cache.verifyAccount(PersistentCache.accountTag("a@example.com"), cache.token())
        val stale = cache.token()
        cache.removeAll()
        assertFalse(cache.verifyAccount(PersistentCache.accountTag("b@example.com"), stale))
    }

    @Test
    fun `the account tag is a hash, not the email`() {
        val tag = PersistentCache.accountTag("me@example.com")
        assertTrue(tag.startsWith("user:"))
        assertFalse(tag.contains("example"))
        assertEquals("guest", PersistentCache.accountTag(null))
    }

    @Test
    fun `a signed-in cache that was not confirmed for over a year is not used`() = runBlocking {
        val first = cache()
        first.verifyAccount(PersistentCache.accountTag("me@example.com"), first.token())
        first.store(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, list("s1"), sessions, first.token())
        first.awaitWrites()

        clock += PersistentCache.SIGNED_IN_MAX_AGE_MS + 1
        assertNull(cache().read(PersistentCache.Kind.Lists, PersistentCache.SESSIONS_KEY, sessions))
    }

    @Test
    fun `chat histories beyond the entry limit drop the least recently used`() = runBlocking {
        val cache = cache(mapOf(
            PersistentCache.Kind.Lists to PersistentCache.Limit(8, 1_000_000),
            PersistentCache.Kind.Messages to PersistentCache.Limit(2, 1_000_000),
        ))
        tick()
        cache.store(PersistentCache.Kind.Messages, "s1", listOf(MessageDto("m1", "USER", "one")), messages, cache.token())
        tick()
        cache.store(PersistentCache.Kind.Messages, "s2", listOf(MessageDto("m2", "USER", "two")), messages, cache.token())
        tick()
        // 读一次 s1：它成了最近用过的。
        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        tick()
        cache.store(PersistentCache.Kind.Messages, "s3", listOf(MessageDto("m3", "USER", "three")), messages, cache.token())
        cache.awaitWrites()

        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        assertNull(cache.read(PersistentCache.Kind.Messages, "s2", messages))
        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s3", messages))
    }

    @Test
    fun `the byte cap evicts older entries and an oversized entry is not stored`() = runBlocking {
        val big = "x".repeat(600)
        val cache = cache(mapOf(
            PersistentCache.Kind.Lists to PersistentCache.Limit(8, 1_000_000),
            PersistentCache.Kind.Messages to PersistentCache.Limit(10, 1_500),
        ))
        tick()
        cache.store(PersistentCache.Kind.Messages, "s1", listOf(MessageDto("m1", "USER", big)), messages, cache.token())
        tick()
        cache.store(PersistentCache.Kind.Messages, "s2", listOf(MessageDto("m2", "USER", big)), messages, cache.token())
        tick()
        cache.store(PersistentCache.Kind.Messages, "s3", listOf(MessageDto("m3", "USER", big)), messages, cache.token())
        tick()
        cache.store(PersistentCache.Kind.Messages, "huge", listOf(MessageDto("m4", "USER", "y".repeat(5_000))), messages, cache.token())
        cache.awaitWrites()

        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s2", messages))
        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s3", messages))
        assertNull(cache.read(PersistentCache.Kind.Messages, "huge", messages))
    }

    @Test
    fun `a corrupted entry reads as missing and is removed`() = runBlocking {
        val cache = cache()
        cache.store(PersistentCache.Kind.Messages, "s1", listOf(MessageDto("m1", "USER", "hi")), messages, cache.token())
        cache.awaitWrites()
        val file = File(File(namespaces().single(), "messages"), PersistentCache.fileName("s1"))
        assertTrue(file.exists())
        file.writeText("{not json")

        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        assertFalse(file.exists())
        // 形状对但类型不对（旧版本写的）也一样。
        cache.store(PersistentCache.Kind.Messages, "s2", listOf(MessageDto("m2", "USER", "hi")), messages, cache.token())
        cache.awaitWrites()
        assertNull(cache.read(PersistentCache.Kind.Messages, "s2", String.serializer()))
    }

    @Test
    fun `a history the server reports missing (404) or deleted is evicted`() = runBlocking {
        val cache = cache()
        cache.store(PersistentCache.Kind.Messages, "s1", listOf(MessageDto("m1", "USER", "hi")), messages, cache.token())
        cache.awaitWrites()
        cache.evict(PersistentCache.Kind.Messages, "s1")
        cache.awaitWrites()
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
    }

    @Test
    fun `histories of chats no longer in the list are pruned`() = runBlocking {
        val cache = cache()
        for (id in listOf("s1", "s2", "s3")) {
            cache.store(PersistentCache.Kind.Messages, id, listOf(MessageDto("m-$id", "USER", id)), messages, cache.token())
        }
        cache.retain(PersistentCache.Kind.Messages, setOf("s2"), cache.token())
        cache.awaitWrites()
        assertNull(cache.read(PersistentCache.Kind.Messages, "s1", messages))
        assertNotNull(cache.read(PersistentCache.Kind.Messages, "s2", messages))
        assertNull(cache.read(PersistentCache.Kind.Messages, "s3", messages))
    }

    @Test
    fun `keys that are not plain ids are hashed into a file name`() {
        assertEquals("cabc123.json", PersistentCache.fileName("cabc123"))
        val hashed = PersistentCache.fileName("../escape")
        assertTrue(hashed.startsWith("h-"))
        assertFalse(hashed.contains("/"))
    }

    @Test
    fun `the note editor web cache scope changes whenever the native cache is wiped`() = runBlocking {
        val cache = cache()
        val first = cache.webScope()
        assertTrue(first.startsWith("fp-a:"))
        // 冷启动：同一个身份接着用同一个分区（网页存的页面不会被清）。
        assertEquals(first, cache().webScope())

        // 换身份：分区换掉，网页看到后清掉自己存的。
        cache.removeAll()
        val afterSwitch = cache.webScope()
        assertNotEquals(first, afterSwitch)

        // 身份还没确定：空的（网页不用缓存）。
        identity = IdentitySnapshot(epoch = 1, fingerprint = null)
        assertEquals("", cache.webScope())
        identity = IdentitySnapshot(epoch = 1, fingerprint = "fp-a")

        // /api/account 说账号不同（登录过期、在别处删号）：也换。
        assertFalse(cache.verifyAccount(PersistentCache.accountTag("user:a"), cache.token()))
        val confirmed = cache.webScope()
        assertEquals(afterSwitch, confirmed)
        assertTrue(cache.verifyAccount(PersistentCache.accountTag(null), cache.token()))
        assertNotEquals(confirmed, cache.webScope())
    }
}
