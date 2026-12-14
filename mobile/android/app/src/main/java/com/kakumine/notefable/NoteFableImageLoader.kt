package com.kakumine.notefable

import coil3.ImageLoader
import coil3.PlatformContext
import coil3.intercept.Interceptor
import coil3.memory.MemoryCache
import coil3.network.HttpException
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.ErrorResult
import coil3.request.ImageResult
import coil3.request.SuccessResult
import com.kakumine.notefable.data.ImageCaches
import okhttp3.Call
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * App 的 Coil 图片加载器（`NoteFableApp.newImageLoader`）。
 *
 * - 网络：用 [callFactory]（[ImageCaches.httpClient]：带登录 Cookie，本站图片的磁盘缓存按身份分区）。
 *   附件图片要带 Cookie 才能读（服务端校验归属）。
 * - Coil 自带的磁盘缓存关掉（`diskCache(null)`）：它按地址存、不分身份、不过期，换身份也不清。
 * - 内存缓存：键里带身份的范围（[ImageScopeInterceptor]），换身份时清空（[ImageCaches.clear]）。
 */
internal fun newNoteFableImageLoader(
    context: PlatformContext,
    images: ImageCaches,
    /** 默认和 Coil 自己建的一样大。 */
    memoryCache: () -> MemoryCache = { MemoryCache.Builder().maxSizePercent(context).build() },
    callFactory: () -> Call.Factory,
): ImageLoader {
    // 用到时才建；自己拿着它，是为了换身份时能清它，而不用为了清先把它（或图片加载器）建出来。
    val memory = lazy(memoryCache)
    images.addClearListener { if (memory.isInitialized()) memory.value.clear() }
    return ImageLoader.Builder(context)
        .components {
            add(ImageScopeInterceptor(images) { if (memory.isInitialized()) memory.value else null })
            add(OkHttpNetworkFetcherFactory(callFactory = callFactory))
        }
        .memoryCache { memory.value }
        .diskCache(null)
        .build()
}

/** 外部ファビコン専用の Cookie なし OkHttp クライアント（NoteFable の Cookie や認証情報を一切送受信しない）。 */
internal fun newFaviconOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .cookieJar(CookieJar.NO_COOKIES)
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(10, TimeUnit.SECONDS)
    .callTimeout(15, TimeUnit.SECONDS)
    .build()

/** 外部ファビコン専用の Coil ImageLoader（Cookie なし・ディスクキャッシュなし）。 */
internal fun newFaviconImageLoader(
    context: PlatformContext,
    callFactory: () -> Call.Factory = ::newFaviconOkHttpClient,
): ImageLoader = ImageLoader.Builder(context)
    .components {
        add(OkHttpNetworkFetcherFactory(callFactory = callFactory))
    }
    .diskCache(null)
    .build()

/**
 * 让 Coil 的内存缓存按身份分开：每张图片的缓存键里加上 [ImageCaches.memoryScope]。
 *
 * - 换身份后范围变了，上一个身份解好的图片不再命中；换身份之前发出的请求回来后写在旧的键下，新身份读不到。
 * - 读的途中换了身份：回来的是上一个身份的图片，不交给界面，从内存缓存里拿掉，按新身份重新读一次。
 * - 存在磁盘缓存里的图片解不出来（坏了）：删掉，下次重新下载。
 */
internal class ImageScopeInterceptor(
    private val images: ImageCaches,
    private val memoryCache: () -> MemoryCache?,
) : Interceptor {
    override suspend fun intercept(chain: Interceptor.Chain): ImageResult {
        while (true) {
            val scope = images.memoryScope()
            val request = chain.request.newBuilder().memoryCacheKeyExtra(SCOPE_EXTRA, scope).build()
            val result = chain.withRequest(request).proceed()
            if (images.memoryScope() == scope) {
                if (result is ErrorResult && result.throwable !is IOException && result.throwable !is HttpException) {
                    images.evictUndecodable(request.data)
                }
                return result
            }
            (result as? SuccessResult)?.memoryCacheKey?.let { memoryCache()?.remove(it) }
        }
    }

    companion object {
        const val SCOPE_EXTRA = "notefable-identity"
    }
}
