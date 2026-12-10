package com.kakumine.notefable

import android.content.Context
import android.content.ContextWrapper
import coil3.Canvas
import coil3.Image
import coil3.ImageLoader
import coil3.decode.DataSource
import coil3.intercept.Interceptor
import coil3.memory.MemoryCache
import coil3.network.HttpException
import coil3.network.NetworkResponse
import coil3.request.ErrorResult
import coil3.request.ImageRequest
import coil3.request.ImageResult
import coil3.request.SuccessResult
import coil3.size.Size
import com.kakumine.notefable.data.IdentitySnapshot
import com.kakumine.notefable.data.ImageCaches
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

/**
 * App 的 Coil 图片加载器的接线（NoteFableImageLoader.kt）：Coil 自己的磁盘缓存关着，内存缓存的键按身份分开。
 *
 * Coil 的引擎本身在这里跑不了（普通 JVM 单元测试里 Android 的类是空壳），所以用一个照它的约定做的假引擎：
 * 内存缓存的键 = 图片地址 + 请求的 `memoryCacheKeyExtras`（Coil 3.3.0 `MemoryCacheService.newCacheKey`），先读内存、没有再去取、取到后写内存。
 * 图片请求在网络层的行为（302、磁盘命中）见 `data/ImageCachesTest`。
 */
class NoteFableImageLoaderTest {
    /** 空壳的 Context：Coil 建加载器和请求时只拿它的 applicationContext。 */
    private class FakeContext : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
    }

    /** 一张"解好的图片"：[owner] 是取它时的身份。 */
    private class FakeImage(val owner: String) : Image {
        override val size: Long = 64
        override val width: Int = 4
        override val height: Int = 4
        override val shareable: Boolean = true
        override fun draw(canvas: Canvas) = Unit
    }

    private class FakeChain(
        override val request: ImageRequest,
        private val engine: suspend (ImageRequest) -> ImageResult,
    ) : Interceptor.Chain {
        override val size: Size = Size.ORIGINAL
        override fun withRequest(request: ImageRequest): Interceptor.Chain = FakeChain(request, engine)
        override fun withSize(size: Size): Interceptor.Chain = this
        override suspend fun proceed(): ImageResult = engine(request)
    }

    private lateinit var dir: File
    private val context = FakeContext()
    private var identity = IdentitySnapshot(epoch = 0, fingerprint = "fp-a")
    private val base = "https://app.notefable.test"
    private val photo = "$base/api/attachments/att1/image"

    private lateinit var images: ImageCaches
    private lateinit var loader: ImageLoader
    private lateinit var interceptor: Interceptor
    private val memory: MemoryCache get() = loader.memoryCache!!

    /** 现在登录着的人（假引擎"取图片"时拿到的就是这个人的）。 */
    private var signedIn = "alice"
    private var fetches = 0

    /** 设了的话，下一次取图片停在这里，等它完成。 */
    private var hold: CompletableDeferred<Unit>? = null
    private var holding = CompletableDeferred<Unit>()
    private var failure: Throwable? = null

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("image-loader").toFile()
        images = ImageCaches(dir, base, identity = { identity }, scope = CoroutineScope(Dispatchers.Unconfined), io = Dispatchers.Unconfined)
        loader = newNoteFableImageLoader(context, images) { error("no network in this test") }
        interceptor = loader.components.interceptors.single { it is ImageScopeInterceptor }
    }

    @After
    fun tearDown() {
        dir.deleteRecursively()
    }

    private suspend fun engine(request: ImageRequest): ImageResult {
        val key = MemoryCache.Key(request.data.toString(), request.memoryCacheKeyExtras)
        memory[key]?.let { return SuccessResult(it.image, request, DataSource.MEMORY_CACHE, key) }
        // 取图片：用的是发请求这一刻的身份。
        val owner = signedIn
        fetches++
        hold?.let { gate ->
            hold = null
            holding.complete(Unit)
            gate.await()
        }
        failure?.let { return ErrorResult(null, request, it) }
        val image = FakeImage(owner)
        memory[key] = MemoryCache.Value(image)
        return SuccessResult(image, request, DataSource.NETWORK, key)
    }

    private suspend fun load(url: String = photo): ImageResult =
        interceptor.intercept(FakeChain(ImageRequest.Builder(context).data(url).build(), ::engine))

    private fun owner(result: ImageResult) = ((result as SuccessResult).image as FakeImage).owner

    /** NoteFableRoot 的 onIdentityChanged：登录 / 退出的请求先重置了闸门，然后界面清缓存。 */
    private fun changeIdentity(to: String) {
        signedIn = to
        identity = IdentitySnapshot(epoch = identity.epoch + 1, fingerprint = null)
        images.clear()
        identity = identity.copy(fingerprint = "fp-$to")
    }

    @Test
    fun `coil's own disk cache is off and the memory cache is scoped ahead of the engine`() {
        assertNull(loader.diskCache)
        assertNotNull(loader.memoryCache)
        val interceptors = loader.components.interceptors
        // 引擎（读写内存缓存、取、解）排在最后；范围要在它之前加进键里。
        assertTrue(interceptors.indexOf(interceptor) < interceptors.lastIndex)
        assertTrue(interceptors.last() !is ImageScopeInterceptor)
        // Coil 默认的磁盘缓存目录没有被建出来。
        assertTrue(File(System.getProperty("java.io.tmpdir"), "coil3_disk_cache").listFiles().orEmpty().isEmpty())
    }

    @Test
    fun `every request's memory cache key carries the identity scope`() = runBlocking {
        val result = load() as SuccessResult
        assertEquals(images.memoryScope(), result.request.memoryCacheKeyExtras[ImageScopeInterceptor.SCOPE_EXTRA])
        assertEquals(images.memoryScope(), result.memoryCacheKey!!.extras[ImageScopeInterceptor.SCOPE_EXTRA])
        // 同一个身份再要一次：内存命中，不重新取。
        assertEquals(DataSource.MEMORY_CACHE, (load() as SuccessResult).dataSource)
        assertEquals(1, fetches)
    }

    @Test
    fun `an image decoded for one identity is never served from memory to the next`() = runBlocking {
        assertEquals("alice", owner(load()))
        assertEquals(1L, memory.keys.size.toLong())

        changeIdentity("bob")
        // 内存缓存当场清空。
        assertTrue(memory.keys.isEmpty())
        // 同一个地址（例如两个账号版本号碰巧一样的头像）：重新取，拿到的是新身份的。
        val result = load()
        assertEquals("bob", owner(result))
        assertEquals(DataSource.NETWORK, (result as SuccessResult).dataSource)
        assertEquals(2, fetches)
    }

    @Test
    fun `the scope alone separates identities even if the memory cache was not cleared`() = runBlocking {
        assertEquals("alice", owner(load()))
        // 登录的请求回来了（闸门的代数变了），界面的 onIdentityChanged 还没跑：内存里那张还在，但键对不上。
        signedIn = "bob"
        identity = IdentitySnapshot(epoch = 1, fingerprint = null)
        assertEquals(1, memory.keys.size)
        assertEquals("bob", owner(load()))
        assertEquals(2, fetches)
    }

    @Test
    fun `a request in flight across an identity change is neither delivered nor left in memory`() = runBlocking {
        val release = CompletableDeferred<Unit>().also { hold = it }
        // alice 的请求停在取图片这一步。
        val pending = async(Dispatchers.Unconfined) { load() }
        holding.await()
        assertEquals(1, fetches)

        changeIdentity("bob")
        release.complete(Unit)
        val result = pending.await()

        // 回来的那张是 alice 的：不交给界面，按新身份重新取了一次。
        assertEquals("bob", owner(result))
        assertEquals(2, fetches)
        // 内存里只有 bob 的，而且在新范围的键下。
        val keys = memory.keys
        assertEquals(1, keys.size)
        assertEquals(images.memoryScope(), keys.single().extras[ImageScopeInterceptor.SCOPE_EXTRA])
        assertEquals("bob", (memory[keys.single()]!!.image as FakeImage).owner)
        assertSame((result as SuccessResult).image, memory[keys.single()]!!.image)
    }

    @Test
    fun `a request in flight when the account turns out to be different is retried too`() = runBlocking {
        val release = CompletableDeferred<Unit>().also { hold = it }
        val pending = async(Dispatchers.Unconfined) { load() }
        holding.await()

        // /api/account 说账号不同：只清缓存，闸门没动。
        signedIn = "bob"
        images.clear()
        release.complete(Unit)

        assertEquals("bob", owner(pending.await()))
        assertEquals(1, memory.keys.size)
        assertEquals("bob", (memory[memory.keys.single()]!!.image as FakeImage).owner)
    }

    @Test
    fun `clearing before any image was loaded does not build the memory cache`() {
        val other = ImageCaches(File(dir, "other"), base, identity = { identity }, scope = CoroutineScope(Dispatchers.Unconfined), io = Dispatchers.Unconfined)
        var built = 0
        val fresh = newNoteFableImageLoader(context, other, memoryCache = { built++; MemoryCache.Builder().maxSizeBytes(1024).build() }) { error("unused") }
        // 换身份时还没读过图片：不为了清而把内存缓存建出来。
        other.clear()
        assertEquals(0, built)
        assertNotNull(fresh.memoryCache)
        other.clear()
        assertEquals(1, built)
    }

    @Test
    fun `an image that cannot be decoded drops its disk copy, a network failure does not`() = runBlocking {
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3)
        fun store() = assertTrue(images.disk.store(photo, png, "image/png", 60_000, images.disk.token()))

        store()
        failure = IOException("offline")
        assertTrue(load() is ErrorResult)
        assertNotNull(images.disk.read(photo))

        failure = HttpException(NetworkResponse(code = 404))
        assertTrue(load() is ErrorResult)
        assertNotNull(images.disk.read(photo))

        // 字节读到了却解不出来（BitmapFactory 回 null 时 Coil 抛的就是 IllegalStateException）：磁盘上那份删掉。
        failure = IllegalStateException("BitmapFactory returned a null bitmap.")
        assertTrue(load() is ErrorResult)
        assertNull(images.disk.read(photo))

        // 不归磁盘缓存管的地址：什么都不动。
        store()
        assertTrue(load("https://lh3.googleusercontent.test/a/photo") is ErrorResult)
        assertNotNull(images.disk.read(photo))
    }
}
