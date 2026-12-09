package com.kakumine.notefable.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/**
 * App 里图片缓存的总管（`NoteFableApp.imageCaches`）：把磁盘上的（[ImageDiskCache]）和 Coil 内存里解好的图片都按身份分开，
 * 换身份时一起清。Coil 那一侧的接线在 `NoteFableImageLoader.kt`。
 *
 * - 磁盘：图片请求走 [httpClient]（最外层是 [ImageCacheInterceptor]）。Coil 自带的磁盘缓存不分身份，关掉不用，
 *   它以前留下的目录在这里删掉。
 * - 内存：Coil 内存缓存的键里带 [memoryScope]；换身份后键变了，上一个身份解好的图片不再命中，
 *   换身份之前发出的请求回来后也只会写在旧键下。
 * - [clear]：换身份（NoteFableRoot 的 onIdentityChanged）和 /api/account 说账号不同（[follow]）时调。
 */
class ImageCaches(
    cacheDir: File,
    baseUrl: String,
    /** 现在的身份（[IdentityGate.snapshot]）。 */
    private val identity: () -> IdentitySnapshot,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    now: () -> Long = System::currentTimeMillis,
    maxBytes: Long = ImageDiskCache.DEFAULT_MAX_BYTES,
    maxEntryBytes: Long = ImageDiskCache.DEFAULT_MAX_ENTRY_BYTES,
) {
    private val site = baseUrl.toHttpUrl()

    val disk = ImageDiskCache(File(cacheDir, DIRECTORY), identity, scope, io, now, maxBytes, maxEntryBytes)

    private val generation = AtomicLong()
    private val clearListeners = CopyOnWriteArrayList<() -> Unit>()

    init {
        // Coil 默认的磁盘缓存（不分身份、不过期）：以前的版本留下的，整个删掉。
        scope.launch(io) { File(cacheDir, LEGACY_COIL_DIRECTORY).deleteRecursively() }
    }

    /**
     * Coil 内存缓存的键里带的范围：这里的代数（[clear] 加一）加身份闸门的代数（登录、退出的请求一回来就加一）。
     * 任何一个变了，之前解好的图片就不再命中。每张图片开始读时调（主线程），不碰磁盘。
     */
    fun memoryScope(): String = "${generation.get()}:${identity().epoch}"

    /** 图片请求用的客户端：[base]（带 Cookie、身份闸门）最外面加上磁盘缓存。连接池等和 [base] 共用。 */
    fun httpClient(base: OkHttpClient): OkHttpClient =
        base.newBuilder().apply { interceptors().add(0, ImageCacheInterceptor(disk, site)) }.build()

    /** [clear] 时调（清 Coil 的内存缓存）。 */
    fun addClearListener(listener: () -> Unit) {
        clearListeners += listener
    }

    /**
     * 换身份、账号对不上时调（任何线程）：磁盘和内存里上一个身份的图片都不再给出，之前发出的请求回来后写不进新身份的缓存。
     * 先换范围、作废凭证，再清内存——清的那一刻还在路上的请求，回来后也只能写到旧的键下。
     */
    fun clear() {
        generation.incrementAndGet()
        disk.removeAll()
        clearListeners.forEach { it() }
    }

    /**
     * /api/account 说的账号和缓存的不同（登录过期、账号在别处删了，[PersistentCache.verifyAccount]）时，图片也一起清。
     * 接的是 [PersistentCache.addWipeHook]：在数据缓存清掉之前、当场清，核对账号的协程被取消也不会漏。
     */
    fun follow(dataCache: PersistentCache) {
        dataCache.addWipeHook(::clear)
    }

    /** 这张图片解不出来：磁盘上存着的那份删掉，下次重新下载（[data] 是交给 Coil 的地址）。 */
    fun evictUndecodable(data: Any) {
        val url = (data as? String ?: data.toString()).takeIf { it.length <= MAX_URL_LENGTH }?.toHttpUrlOrNull() ?: return
        if (ImageDiskCachePolicy.maxAgeMillis(url, site) == null) return
        val token = disk.token()
        scope.launch(io) { disk.remove(url.toString(), token) }
    }

    companion object {
        private const val DIRECTORY = "image-cache"

        /** Coil 3 默认磁盘缓存的位置：`java.io.tmpdir`（Android 上就是 cacheDir）下的这个目录。 */
        private const val LEGACY_COIL_DIRECTORY = "coil3_disk_cache"
        private const val MAX_URL_LENGTH = 4096
    }
}
