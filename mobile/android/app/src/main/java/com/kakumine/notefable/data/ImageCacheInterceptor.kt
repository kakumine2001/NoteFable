package com.kakumine.notefable.data

import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.decodeHex
import okio.ByteString.Companion.encodeUtf8

/**
 * 图片请求（Coil 用的那个 OkHttp 客户端，[ImageCaches.httpClient]）最外层的拦截器：本站图片的磁盘缓存（[ImageDiskCache]）在这里读写。
 *
 * - 只管 [ImageDiskCachePolicy] 认的本站地址的 GET；别的（外站、没带版本的头像……）原样放过，不读也不写。
 * - 命中：不发任何请求（连换签名地址的那一跳也不发），直接把存着的字节当 200 回给 Coil。
 * - 没命中：照常请求。服务端回 302 转去 Private Blob 的短时签名地址，OkHttp 在内部跟过去；这里看到的是最后的 200。
 *   存的键是最初那个本站地址（按 ID 不变），签名地址、302 的 `Location` 从不落盘——下次命中时不需要它，过期了也没关系。
 * - 只存读完整了、不超过上限、开头是图片格式的 200；凭证在发请求之前拿，途中换了身份就不存（[ImageDiskCache.store]）。
 *
 * 排在身份闸门（[IdentityGate]）前面：命中的请求不发出去，不该排队，也不能把身份标成已确定。
 * 身份还没确定时缓存本来就读不到（[ImageDiskCache.read]）。
 */
internal class ImageCacheInterceptor(private val cache: ImageDiskCache, private val site: HttpUrl) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val maxAge = maxAgeMillis(request) ?: return chain.proceed(request)
        val key = request.url.toString()
        // Coil 的 diskCachePolicy 关掉读 / 写时，请求头里带 no-cache / no-store。
        val control = request.cacheControl
        if (!control.noCache) {
            cache.read(key)?.let { return cached(request, it) }
        }
        // 凭证在发请求之前拿：途中换了身份，这张就不存。
        val token = cache.token()
        val response = chain.proceed(request)
        if (!control.noStore) {
            try {
                store(key, maxAge, token, response)
            } catch (failure: Throwable) {
                // 正文读到一半断了：这次请求本来也读不完，照常报错。
                response.close()
                throw failure
            }
        }
        return response
    }

    private fun maxAgeMillis(request: Request): Long? {
        if (request.method != "GET" || request.header("Range") != null) return null
        return ImageDiskCachePolicy.maxAgeMillis(request.url, site)
    }

    /** 把这次的 200 存下来。正文只是预读进缓冲区，没有消费：[response] 原样还给调用方读。 */
    private fun store(key: String, maxAge: Long, token: ImageDiskCache.Token, response: Response) {
        if (response.code != 200) return
        val final = response.request.url
        // 本站自己回的 no-store 照办（例如版本对不上的头像：回的是现在的照片，不能记在旧版本的地址下）。
        // 转去的签名地址是别的站回的，它的缓存头说的是那个临时地址；这张图能不能存由本站的路径规则定。
        if (final.host == site.host && final.port == site.port && response.cacheControl.noStore) return
        val body = response.body
        val declared = body.contentLength()
        if (declared > cache.maxEntryBytes) return
        val source = body.source()
        // 读到上限 + 1：还没读完就是太大，不存（已经读进来的留在缓冲区里，调用方接着读）。
        if (source.request(cache.maxEntryBytes + 1)) return
        val buffer = source.buffer
        val size = buffer.size
        if (size == 0L || (declared >= 0 && declared != size) || !looksLikeImage(buffer)) return
        cache.store(key, size, response.header("Content-Type"), maxAge, token) { out -> buffer.copyTo(out, 0, size) }
    }

    private fun cached(request: Request, image: ImageDiskCache.Image): Response {
        val moment = System.currentTimeMillis()
        return Response.Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(200)
            .message("OK")
            .apply { image.contentType?.let { header("Content-Type", it) } }
            .header(SOURCE_HEADER, SOURCE_DISK)
            .body(image.bytes.toResponseBody(image.contentType?.toMediaTypeOrNull()))
            .sentRequestAtMillis(moment)
            .receivedResponseAtMillis(moment)
            .build()
    }

    companion object {
        /** 从磁盘缓存回的响应带这个头（值 [SOURCE_DISK]）；网络回的没有。 */
        const val SOURCE_HEADER = "X-NoteFable-Image-Cache"
        const val SOURCE_DISK = "disk"

        private val PNG = "89504e470d0a1a0a".decodeHex()
        private val JPEG = "ffd8ff".decodeHex()
        private val GIF87 = "GIF87a".encodeUtf8()
        private val GIF89 = "GIF89a".encodeUtf8()
        private val RIFF = "RIFF".encodeUtf8()
        private val WEBP = "WEBP".encodeUtf8()

        /**
         * 开头是服务端会存的图片格式（PNG、JPEG、GIF、WebP，和 `src/lib/note-file-keys.ts` 的 `sniffImage` 一样）。
         * 回了 200 的错误页、JSON 之类不存。服务端多收一种格式时这里也要加，否则那种图片只是不进磁盘缓存。
         */
        internal fun looksLikeImage(buffer: Buffer): Boolean {
            fun at(offset: Long, bytes: ByteString) = buffer.rangeEquals(offset, bytes)
            return at(0, PNG) || at(0, JPEG) || at(0, GIF87) || at(0, GIF89) || (at(0, RIFF) && at(8, WEBP))
        }
    }
}
