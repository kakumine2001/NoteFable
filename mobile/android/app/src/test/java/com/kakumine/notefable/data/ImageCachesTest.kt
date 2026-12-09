package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.CacheControl
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * 图片请求的整条网络链路（Coil 拿到的就是这个 OkHttp 客户端，它只调 `newCall` 然后读响应）：
 * App 的客户端（Cookie、身份闸门）+ [ImageCaches.httpClient] 的磁盘缓存，对着两个假服务器——本站和 Private Blob。
 * 本站对附件图片回 302（`private, max-age=N`、`Vary: Cookie`）转去 Blob 的短时签名地址。
 */
class ImageCachesTest {
    private class SiteJar : CookieJar {
        val cookies: MutableList<Cookie> = Collections.synchronizedList(mutableListOf())
        override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(this.cookies) {
            for (cookie in cookies) {
                this.cookies.removeAll { it.name == cookie.name && it.domain == cookie.domain && it.path == cookie.path }
                if (cookie.expiresAt > System.currentTimeMillis()) this.cookies += cookie
            }
        }
        override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(cookies) { cookies.filter { it.matches(url) } }
        fun put(name: String, value: String, domain: String) {
            cookies.removeAll { it.name == name }
            cookies += Cookie.Builder().name(name).value(value).domain(domain).path("/").build()
        }
    }

    private class Memory(override var settledIdentity: String? = null) : IdentityMemory

    private companion object {
        const val SITE_HOST = "localhost"
    }

    private class Fetched(val code: Int, val bytes: ByteArray, val fromDisk: Boolean, val contentType: String?)

    private lateinit var dir: File
    private val app = MockWebServer()
    private val blob = MockWebServer()
    private val jar = SiteJar()
    private val memory = Memory()
    private var clock = 1_800_000_000_000L

    /** 本站各路径的回答（没列的回 404 JSON）。 */
    private val routes = mutableMapOf<String, (RecordedRequest) -> MockResponse>()
    private val appRequests: MutableList<RecordedRequest> = Collections.synchronizedList(mutableListOf())
    private val blobRequests: MutableList<RecordedRequest> = Collections.synchronizedList(mutableListOf())

    /** Blob 回图片之前要等的闸（测"请求还在路上时换身份"）。 */
    private val blobGate = AtomicReference<CountDownLatch?>(null)
    private val blobArrived = AtomicReference(CountDownLatch(1))
    private var signed = 0

    private val png = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) + ByteArray(300) { (it % 251).toByte() }
    private val jpeg = byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 0xe0.toByte()) + ByteArray(200) { 5 }

    // 两个假服务器都在本机，主机名不同才是两个站点（Cookie 按主机给，不看端口）：本站用 localhost，Blob 用 127.0.0.1。
    private val base: String get() = "http://localhost:${app.port}"
    private val blobBase: String get() = "http://127.0.0.1:${blob.port}"
    private val photo: String get() = "$base/api/attachments/att1/image"

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("image-caches").toFile()
        app.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                appRequests += request
                val handler = routes[request.requestUrl!!.encodedPath]
                return handler?.invoke(request) ?: MockResponse().setResponseCode(404).setBody("""{"error":"Not found."}""")
            }
        }
        blob.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                blobRequests += request
                blobArrived.get().countDown()
                blobGate.get()?.await(5, TimeUnit.SECONDS)
                return image(png)
            }
        }
        app.start(InetAddress.getByName("127.0.0.1"), 0)
        blob.start(InetAddress.getByName("127.0.0.1"), 0)
        // 附件图片、提案缩略图：核对归属后转去只读这一张、5 分钟有效的签名地址（src/lib/storage.ts 的 storedImageRedirect）。
        routes["/api/attachments/att1/image"] = { redirectToBlob("att1") }
        routes["/api/proposals/p1/image"] = { redirectToBlob("p1") }
        routes["/api/sessions"] = { MockResponse().setBody("""{"sessions":[]}""") }
        signIn("device-a")
    }

    @After
    fun tearDown() {
        blobGate.get()?.countDown()
        app.shutdown()
        blob.shutdown()
        dir.deleteRecursively()
    }

    private fun image(bytes: ByteArray, type: String = "image/png") =
        MockResponse().setBody(Buffer().write(bytes)).addHeader("Content-Type", type)

    private fun redirectToBlob(name: String): MockResponse = MockResponse()
        .setResponseCode(302)
        .addHeader("Location", "$blobBase/images/2026/$name.png?token=SIGNED-SECRET-${++signed}")
        .addHeader("Cache-Control", "private, max-age=240")
        .addHeader("Vary", "Cookie")
        .addHeader("Referrer-Policy", "no-referrer")

    /** 存盘的 Cookie 是这个设备身份，而且上次已经确定过（冷启动时闸门直接放开）。 */
    private fun signIn(device: String, settled: Boolean = true) {
        jar.put(IdentityGate.DEVICE_COOKIE, device, SITE_HOST)
        memory.settledIdentity = if (settled) IdentityGate.identityFingerprint(jar, base.toHttpUrl()) else null
    }

    /** 一次启动：App 的客户端和图片缓存（磁盘上的东西留着）。 */
    private inner class Launch(maxEntryBytes: Long = ImageDiskCache.DEFAULT_MAX_ENTRY_BYTES) {
        val cleared = mutableListOf<Unit>()
        val api = NoteFableApi(base, jar, identityMemory = memory)
        val images = ImageCaches(
            dir, base, identity = api.identityGate::snapshot,
            scope = CoroutineScope(Dispatchers.Unconfined), io = Dispatchers.Unconfined, now = { clock }, maxEntryBytes = maxEntryBytes,
        ).also { caches -> caches.addClearListener { cleared += Unit } }
        val client = images.httpClient(api.httpClient)

        fun get(url: String, configure: Request.Builder.() -> Unit = {}): Fetched =
            client.newCall(Request.Builder().url(url).apply(configure).build()).execute().use { response ->
                Fetched(
                    response.code,
                    response.body.bytes(),
                    response.header(ImageCacheInterceptor.SOURCE_HEADER) == ImageCacheInterceptor.SOURCE_DISK,
                    response.header("Content-Type"),
                )
            }

        /** NoteFableRoot 的 onIdentityChanged：登录 / 退出的请求先换了 Cookie、重置了闸门，然后界面清缓存。 */
        fun changeIdentity(device: String) {
            jar.put(IdentityGate.DEVICE_COOKIE, device, SITE_HOST)
            api.identityGate.reset()
            images.clear()
        }
    }

    private fun cachedFiles() = File(dir, "image-cache").walkTopDown().filter { it.isFile && it.name.endsWith(".img") }.toList()

    private fun diskContains(text: String) =
        dir.walkTopDown().filter { it.isFile }.any { String(it.readBytes(), Charsets.ISO_8859_1).contains(text) }

    // ---- 302 → 签名地址 ----

    @Test
    fun `a redirect to a signed blob address is followed once and only the image bytes are kept under the stable app path`() {
        val launch = Launch()
        val first = launch.get(photo)
        assertEquals(200, first.code)
        assertArrayEquals(png, first.bytes)
        assertFalse(first.fromDisk)
        assertEquals(1, appRequests.size)
        assertEquals(1, blobRequests.size)
        // 归属检查带着 App 的 Cookie；签名地址是别的源，不带。
        assertTrue(appRequests[0].getHeader("Cookie")!!.contains("notefable_device=device-a"))
        assertNull(blobRequests[0].getHeader("Cookie"))

        // 第二次：磁盘命中，一个请求都不发（连换签名地址的那一跳也没有）。
        val second = launch.get(photo)
        assertEquals(200, second.code)
        assertArrayEquals(png, second.bytes)
        assertTrue(second.fromDisk)
        assertEquals("image/png", second.contentType)
        assertEquals(1, appRequests.size)
        assertEquals(1, blobRequests.size)

        // 落盘的只有图片字节和那个稳定的本站地址：签名地址、令牌、Blob 的主机都不在磁盘上。
        assertEquals(1, cachedFiles().size)
        assertTrue(diskContains("/api/attachments/att1/image"))
        assertFalse(diskContains("SIGNED-SECRET"))
        assertFalse(diskContains("token="))
        assertFalse(diskContains("/images/2026/"))
        assertFalse(diskContains(":${blob.port}"))
        // OkHttp 自己的 HTTP 缓存没开：302 那一跳（`private, max-age=240`）也没被存在别处。
        assertNull(launch.client.cache)
    }

    @Test
    fun `the next launch of the same identity reads from disk without any request, even after the signed address expired`() {
        assertFalse(Launch().get(photo).fromDisk)
        // 签名地址 5 分钟就过期；存着的是字节，不需要它。
        clock += 6 * 60 * 60 * 1000
        val next = Launch().get(photo)
        assertTrue(next.fromDisk)
        assertArrayEquals(png, next.bytes)
        assertEquals(1, appRequests.size)
        assertEquals(1, blobRequests.size)
    }

    @Test
    fun `after the retention time the image goes through the ownership check and a fresh signed address again`() {
        val launch = Launch()
        launch.get(photo)
        clock += ImageDiskCachePolicy.CHAT_IMAGE_MAX_AGE_MS - 1_000
        assertTrue(launch.get(photo).fromDisk)
        clock += 1_000
        assertFalse(launch.get(photo).fromDisk)
        assertEquals(2, appRequests.size)
        assertEquals(2, blobRequests.size)
        assertNotEquals(blobRequests[0].requestUrl!!.queryParameter("token"), blobRequests[1].requestUrl!!.queryParameter("token"))
        assertTrue(launch.get(photo).fromDisk)
        assertFalse(diskContains("SIGNED-SECRET"))
    }

    @Test
    fun `proposal thumbnails are cached per change and side`() {
        val launch = Launch()
        val before = "$base/api/proposals/p1/image?change=1&side=before"
        val after = "$base/api/proposals/p1/image?change=1&side=after"
        assertFalse(launch.get(before).fromDisk)
        assertFalse(launch.get(after).fromDisk)
        assertTrue(launch.get(before).fromDisk)
        assertTrue(launch.get(after).fromDisk)
        assertEquals(2, appRequests.size)
        assertEquals(2, cachedFiles().size)
    }

    // ---- 哪些存、哪些不存 ----

    @Test
    fun `images the app serves directly are cached, but not when it says no-store`() {
        routes["/api/pages/covers"] = { image(jpeg, "image/jpeg").addHeader("Cache-Control", "private, max-age=31536000, immutable") }
        // 头像：版本对得上才是不变的；对不上时回的是现在的照片，带 no-store（src/app/api/account/avatar/route.ts）。
        routes["/api/account/avatar"] = { request ->
            val current = request.requestUrl!!.queryParameter("v") == "v2"
            image(png).addHeader("Cache-Control", if (current) "private, max-age=31536000, immutable" else "private, no-store")
        }
        val launch = Launch()
        val cover = "$base/api/pages/covers?key=page-covers%2Fu1%2Fa.jpg"
        assertFalse(launch.get(cover).fromDisk)
        val cached = launch.get(cover)
        assertTrue(cached.fromDisk)
        assertArrayEquals(jpeg, cached.bytes)
        assertEquals("image/jpeg", cached.contentType)

        assertFalse(launch.get("$base/api/account/avatar?v=v2").fromDisk)
        assertTrue(launch.get("$base/api/account/avatar?v=v2").fromDisk)
        // 旧版本的地址：每次都问服务端。
        repeat(2) { assertFalse(launch.get("$base/api/account/avatar?v=v1").fromDisk) }
        // 没带版本的头像：地址不变内容会变，不存。
        repeat(2) { assertFalse(launch.get("$base/api/account/avatar").fromDisk) }
        assertEquals(2, cachedFiles().size)
    }

    @Test
    fun `other hosts are passed through untouched and never stored`() {
        val launch = Launch()
        // 外站图片（Google 头像等）：这里用 Blob 那个假服务器当外站。路径长得像本站的也不算。
        val external = "$blobBase/api/attachments/att1/image"
        repeat(2) {
            val fetched = launch.get(external)
            assertArrayEquals(png, fetched.bytes)
            assertFalse(fetched.fromDisk)
        }
        assertEquals(2, blobRequests.size)
        assertTrue(blobRequests.all { it.getHeader("Cookie") == null })
        assertTrue(cachedFiles().isEmpty())
        assertFalse(File(dir, "image-cache").exists())
    }

    @Test
    fun `errors, non-images, oversized and partial answers are delivered as they are but not stored`() {
        routes["/api/attachments/gone/image"] = { MockResponse().setResponseCode(404).setBody("""{"error":"Attachment not found."}""") }
        routes["/api/attachments/html/image"] = { MockResponse().setBody("<html>Sign in</html>").addHeader("Content-Type", "image/png") }
        routes["/api/attachments/empty/image"] = { MockResponse().addHeader("Content-Type", "image/png") }
        routes["/api/attachments/big/image"] = { image(png + ByteArray(1_000)) }
        // 没有 Content-Length（分块传输）：读到上限还没完才知道太大。
        routes["/api/attachments/stream/image"] = {
            MockResponse().setChunkedBody(Buffer().write(png + ByteArray(1_000)), 256).addHeader("Content-Type", "image/png")
        }
        routes["/api/attachments/partial/image"] = { image(png).setResponseCode(206) }
        val launch = Launch(maxEntryBytes = 1_000)
        repeat(2) {
            assertEquals(404, launch.get("$base/api/attachments/gone/image").code)
            assertEquals("<html>Sign in</html>", launch.get("$base/api/attachments/html/image").bytes.decodeToString())
            assertEquals(0, launch.get("$base/api/attachments/empty/image").bytes.size)
            // 超过单张上限：不存，但读到的仍是完整的图片。
            val big = launch.get("$base/api/attachments/big/image")
            assertFalse(big.fromDisk)
            assertArrayEquals(png + ByteArray(1_000), big.bytes)
            assertArrayEquals(png + ByteArray(1_000), launch.get("$base/api/attachments/stream/image").bytes)
            assertEquals(206, launch.get("$base/api/attachments/partial/image").code)
        }
        assertEquals(12, appRequests.size)
        assertTrue(cachedFiles().isEmpty())
        // 不超过上限的照常存。
        launch.get(photo)
        assertTrue(launch.get(photo).fromDisk)
    }

    @Test
    fun `a body cut off midway fails the request and stores nothing`() {
        routes["/api/attachments/cut/image"] = { image(png + ByteArray(4_000)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY) }
        val launch = Launch()
        val failure = runCatching { launch.get("$base/api/attachments/cut/image") }.exceptionOrNull()
        assertTrue(failure.toString(), failure is IOException)
        assertTrue(cachedFiles().isEmpty())
    }

    @Test
    fun `only plain GET requests are served from or written to the cache`() {
        val launch = Launch()
        launch.get(photo)
        assertFalse(launch.get(photo) { header("Range", "bytes=0-9") }.fromDisk)
        assertFalse(launch.get(photo) { post(ByteArray(0).toRequestBody(null)) }.fromDisk)
        assertTrue(launch.get(photo).fromDisk)
    }

    @Test
    fun `coil's disk cache policies arrive as request cache-control and are honoured`() {
        val launch = Launch()
        // diskCachePolicy 只写不读（no-cache）：不读缓存，重新下载并存。
        assertFalse(launch.get(photo) { cacheControl(CacheControl.Builder().noCache().build()) }.fromDisk)
        assertFalse(launch.get(photo) { cacheControl(CacheControl.Builder().noCache().build()) }.fromDisk)
        assertEquals(2, appRequests.size)
        assertTrue(launch.get(photo).fromDisk)

        // 读写都关（no-cache, no-store）：不读，也不存。
        val thumbnail = "$base/api/proposals/p1/image?change=1&side=after"
        assertFalse(launch.get(thumbnail) { cacheControl(CacheControl.Builder().noCache().noStore().build()) }.fromDisk)
        assertFalse(launch.get(thumbnail).fromDisk)
        assertTrue(launch.get(thumbnail).fromDisk)

        // 离线（only-if-cached）：存着的照样给；没存的由 OkHttp 回 504，不发请求。
        val sent = appRequests.size
        assertTrue(launch.get(photo) { cacheControl(CacheControl.FORCE_CACHE) }.fromDisk)
        assertEquals(504, launch.get("$base/api/attachments/other/image") { cacheControl(CacheControl.FORCE_CACHE) }.code)
        assertEquals(sent, appRequests.size)
    }

    // ---- 身份 ----

    @Test
    fun `the disk cache sits in front of the identity gate and shares the app client's cookies`() {
        val launch = Launch()
        val interceptors = launch.client.interceptors
        assertTrue(interceptors.first() is ImageCacheInterceptor)
        assertTrue(interceptors.indexOf(launch.api.identityGate) > 0)
        assertEquals(launch.api.httpClient.cookieJar, launch.client.cookieJar)
        assertEquals(launch.api.httpClient.connectionPool, launch.client.connectionPool)
    }

    @Test
    fun `changing identity clears disk and memory, and nothing stored before is served afterwards`() {
        val launch = Launch()
        launch.get(photo)
        assertTrue(launch.get(photo).fromDisk)
        val scope = launch.images.memoryScope()

        launch.changeIdentity("device-b")
        assertEquals(1, launch.cleared.size)
        assertNotEquals(scope, launch.images.memoryScope())
        assertTrue(cachedFiles().isEmpty())
        assertFalse(diskContains("/api/attachments/att1/image"))

        // 新身份再要同一个地址：重新走归属检查（带着新身份的 Cookie）。
        assertFalse(launch.get(photo).fromDisk)
        assertEquals(2, appRequests.size)
        assertTrue(appRequests[1].getHeader("Cookie")!!.contains("notefable_device=device-b"))
        assertTrue(launch.get(photo).fromDisk)
    }

    @Test
    fun `a request in flight across an identity change is not stored for the new identity`() {
        val launch = Launch()
        val release = CountDownLatch(1).also(blobGate::set)
        val result = AtomicReference<Result<Fetched>>()
        // 旧身份发出的请求停在 Blob 那一跳。
        val worker = Thread { result.set(runCatching { launch.get(photo) }) }.apply { start() }
        assertTrue(blobArrived.get().await(5, TimeUnit.SECONDS))

        launch.changeIdentity("device-b")
        release.countDown()
        blobGate.set(null)
        worker.join(5_000)

        // HTTP 这一层照常把响应交回去（Coil 那一层按范围丢掉，见 NoteFableImageLoaderTest）；但它没有进新身份的缓存。
        assertArrayEquals(png, result.get().getOrThrow().bytes)
        assertTrue(cachedFiles().isEmpty())
        assertEquals(0, launch.images.disk.storedBytes)
        assertFalse(launch.get(photo).fromDisk)
        assertEquals(2, appRequests.size)
    }

    @Test
    fun `a request in flight when the account turns out to be a different one is not stored either`() {
        val launch = Launch()
        val release = CountDownLatch(1).also(blobGate::set)
        val worker = Thread { runCatching { launch.get(photo) } }.apply { start() }
        assertTrue(blobArrived.get().await(5, TimeUnit.SECONDS))

        // /api/account 说账号不同：Cookie 和闸门都没动，只有缓存清了。
        launch.images.clear()
        release.countDown()
        blobGate.set(null)
        worker.join(5_000)

        assertTrue(cachedFiles().isEmpty())
        assertFalse(launch.get(photo).fromDisk)
    }

    @Test
    fun `a request in flight when sign-in completes is dropped even before the ui clears the caches`() {
        val launch = Launch()
        val release = CountDownLatch(1).also(blobGate::set)
        val worker = Thread { runCatching { launch.get(photo) } }.apply { start() }
        assertTrue(blobArrived.get().await(5, TimeUnit.SECONDS))

        // 登录的请求回来了：Cookie 换了、闸门重置；界面的 onIdentityChanged 还没跑到。
        jar.put(IdentityGate.DEVICE_COOKIE, "device-b", SITE_HOST)
        launch.api.identityGate.reset()
        val scope = launch.images.memoryScope()
        release.countDown()
        blobGate.set(null)
        worker.join(5_000)
        assertTrue(cachedFiles().isEmpty())

        // 新身份的第一个请求把身份定下来，也可以存；旧身份那张仍然没有进来。
        launch.api.httpClient.newCall(Request.Builder().url("$base/api/sessions").build()).execute().close()
        assertTrue(launch.api.identityGate.isSettled)
        assertTrue(cachedFiles().isEmpty())
        launch.images.clear()
        assertNotEquals(scope, launch.images.memoryScope())
    }

    @Test
    fun `a cold start with different cookies wipes the cache before serving anything`() {
        Launch().get(photo)
        assertEquals(1, cachedFiles().size)

        // 存盘的 Cookie 换了（记下的指纹对不上，身份未确定）。
        signIn("device-b", settled = false)
        memory.settledIdentity = "stale-fingerprint"
        val next = Launch()
        assertFalse(next.api.identityGate.isSettled)
        assertFalse(next.get(photo).fromDisk)
        assertTrue(appRequests.last().getHeader("Cookie")!!.contains("notefable_device=device-b"))
        // 上一个身份存的那张已经不在；这次下载的属于新身份（这个请求自己把身份定了下来）。
        assertEquals(1, cachedFiles().size)
        assertTrue(next.api.identityGate.isSettled)
        assertTrue(next.get(photo).fromDisk)
        assertEquals(2, appRequests.size)
    }

    @Test
    fun `nothing is served from disk before the identity is settled`() {
        Launch().get(photo)
        // 同一组 Cookie，但上次没记下已确定（例如换身份后还没发过请求就被杀了）。
        memory.settledIdentity = null
        val next = Launch()
        assertFalse(next.get(photo).fromDisk)
        assertEquals(2, appRequests.size)
    }

    @Test
    fun `memory scope follows both the caches' own generation and the gate's epoch`() {
        val launch = Launch()
        val start = launch.images.memoryScope()
        assertEquals(start, launch.images.memoryScope())
        launch.api.identityGate.reset()
        val afterReset = launch.images.memoryScope()
        assertNotEquals(start, afterReset)
        launch.images.clear()
        val afterClear = launch.images.memoryScope()
        assertNotEquals(afterReset, afterClear)
        assertNotEquals(start, afterClear)
    }

    // ---- /api/account 说账号不同 ----

    @Test
    fun `when the data cache is wiped for an account mismatch the image caches are wiped with it`() = runBlocking {
        val launch = Launch()
        val dataCache = PersistentCache(
            File(dir, "data-cache"), identity = launch.api.identityGate::snapshot,
            scope = CoroutineScope(Dispatchers.Unconfined), io = Dispatchers.Unconfined, now = { clock },
        )
        launch.images.follow(dataCache)
        launch.get(photo)
        assertTrue(launch.get(photo).fromDisk)

        // 第一次读到账号：记下来，不清。
        assertFalse(dataCache.verifyAccount(PersistentCache.accountTag("google:alice"), dataCache.token()))
        assertTrue(launch.get(photo).fromDisk)
        assertTrue(launch.cleared.isEmpty())
        val scope = launch.images.memoryScope()

        // 登录过期 / 账号在别处删了：/api/account 回 user: null。
        assertTrue(dataCache.verifyAccount(PersistentCache.accountTag(null), dataCache.token()))
        assertEquals(1, launch.cleared.size)
        assertNotEquals(scope, launch.images.memoryScope())
        assertTrue(cachedFiles().isEmpty())
        assertFalse(launch.get(photo).fromDisk)
    }

    @Test
    fun `an account mismatch clears the images even when the coroutine that checked the account is cancelled`() = runBlocking {
        val launch = Launch()
        val dataCache = PersistentCache(
            File(dir, "data-cache"), identity = launch.api.identityGate::snapshot,
            scope = CoroutineScope(Dispatchers.Unconfined), io = Dispatchers.Unconfined, now = { clock },
        )
        launch.images.follow(dataCache)
        var notified = 0
        dataCache.addWipeListener { notified++ }
        launch.get(photo)
        assertFalse(dataCache.verifyAccount(PersistentCache.accountTag("google:alice"), dataCache.token()))
        assertTrue(launch.get(photo).fromDisk)

        // 核对账号的那个界面在清的途中关掉了（ViewModel 的协程被取消）：通知界面的那一步不会再跑。
        var returned = false
        lateinit var checking: Job
        dataCache.addWipeHook { checking.cancel() }
        checking = launch(start = CoroutineStart.LAZY) {
            dataCache.verifyAccount(PersistentCache.accountTag(null), dataCache.token())
            returned = true
        }
        checking.join()
        assertFalse(returned)
        assertEquals(0, notified)

        // 图片照样清掉了，进程还活着的下一个界面读不到上一个账号的。
        assertEquals(1, launch.cleared.size)
        assertTrue(cachedFiles().isEmpty())
        assertFalse(launch.get(photo).fromDisk)
    }

    // ---- 以前的 Coil 磁盘缓存 ----

    @Test
    fun `coil's old unscoped disk cache directory is deleted`() {
        val legacy = File(dir, "coil3_disk_cache").apply { mkdirs() }
        File(legacy, "abc.0").writeText("metadata")
        File(legacy, "abc.1").writeBytes(png)
        Launch()
        assertFalse(legacy.exists())
    }

    @Test
    fun `an undecodable cached image is evicted so the next request downloads it again`() {
        val launch = Launch()
        launch.get(photo)
        assertEquals(1, cachedFiles().size)
        // 不认的地址、不是地址的数据：什么都不做。
        launch.images.evictUndecodable("https://example.test/a.png")
        launch.images.evictUndecodable("$base/api/account/avatar")
        launch.images.evictUndecodable(ByteArray(4))
        assertEquals(1, cachedFiles().size)
        launch.images.evictUndecodable(photo)
        assertTrue(cachedFiles().isEmpty())
        assertFalse(launch.get(photo).fromDisk)
        // 地址也可能是别的写法（Coil 的 Uri）：按同一个规范形式找。
        launch.images.evictUndecodable(photo.toHttpUrl())
        assertTrue(cachedFiles().isEmpty())
    }
}
