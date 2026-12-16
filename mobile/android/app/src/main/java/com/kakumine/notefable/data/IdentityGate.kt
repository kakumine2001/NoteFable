package com.kakumine.notefable.data

import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Response
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * 身份确定之前只放一个请求过去。
 *
 * 匿名身份（`notefable_device` Cookie）由第一个到达服务端的请求签发。App 刚启动、或刚登录 / 退出时，
 * 聊天、笔记、账号几个请求同时发出的话，服务端会各签发一个身份，后到的 Cookie 盖掉先到的，前面那个身份下建的东西就读不回来了。
 * 所以在身份"未确定"时，第一个请求单独走，其它请求等它拿到响应头（Set-Cookie 已经存进 Cookie jar）再走；
 * 之后身份确定，请求并行。登录、退出时 [reset]，下一个请求又单独走。
 *
 * 冷启动：身份确定时把当时的身份 Cookie 记成一个指纹（[IdentityMemory]，只存散列，不另存 Cookie 本身）。
 * 下次启动时，存盘的身份 Cookie（没过期、属于本站）和记下的指纹一致，说明这组 Cookie 已经被服务端确认过，闸门一开始就是"已确定"，
 * 启动时的会话、项目、页面列表并行读取。新装（没有身份 Cookie）、[reset] 之后（登录、退出、删号会清掉指纹）、
 * 或 Cookie 和指纹对不上（会话 Cookie 过期、设备 Cookie 换了）时仍从"未确定"开始，第一个请求单独走。
 *
 * 装在 [NoteFableApi] 的 OkHttp 客户端上，聊天、笔记、账号、附件图片、笔记文件下载都经过它。只拦本站的请求。
 */
class IdentityGate(
    private val host: String,
    /** 现在存着的身份 Cookie 的指纹（[identityFingerprint]）；没有设备 Cookie 时为 null。 */
    private val currentIdentity: () -> String? = { null },
    /** 上次身份确定时记下的指纹。不传（单元测试、没有存储）时每次启动都从"未确定"开始。 */
    private val memory: IdentityMemory? = null,
) : Interceptor {
    // 排队用的锁会被"单独走"的请求一直拿着；改状态用另一把短锁，reset 不会被慢请求卡住（它在主线程上调用）。
    private val lock = ReentrantLock()
    private val stateLock = Any()

    @Volatile
    private var settled = startsSettled()

    /** 每次 [reset] 加一。重置前就发出去的那个"单独走"的请求回来时，不能把新身份标成已确定。 */
    private var epoch = 0

    /** 身份变了（登录、退出）：下一个请求重新单独走。下次冷启动也一样（记下的指纹清掉）。 */
    fun reset() = synchronized(stateLock) {
        epoch++
        settled = false
        memory?.settledIdentity = null
    }

    val isSettled: Boolean get() = settled

    /**
     * 现在的身份代数（每次 [reset] 加一）和已确定的身份指纹（没确定、或确定时没记下指纹时为 null）。
     * 磁盘缓存（[PersistentCache]）按指纹分区，并用代数判断请求期间是否换过身份；/note-embed 的网页缓存也按它分区（NoteFableNative.cacheScope）。
     */
    fun snapshot(): IdentitySnapshot = synchronized(stateLock) {
        IdentitySnapshot(epoch, if (settled) memory?.settledIdentity else null)
    }

    /**
     * 服务端确认过、现在仍存着的身份指纹：闸门已确定、确定时记下了指纹，而且 Cookie jar 里现在的身份和它一致。
     * 冷启动时存盘的身份 Cookie 和记下的指纹对得上（闸门一开始就是"已确定"）就不是 null：App 据此在启动时就并行预热常驻 /note-embed WebView。
     * 新装、[reset] 之后（登录、退出、删号）、Cookie 和指纹对不上时为 null，照旧等第一个请求定下身份。
     */
    fun confirmedIdentity(): String? {
        val remembered = snapshot().fingerprint ?: return null
        return remembered.takeIf { runCatching { currentIdentity() }.getOrNull() == it }
    }

    /**
     * 现在能不能把 App 的 Cookie 交给 WebView：闸门未确定（新装还没收到第一个响应、登录 / 退出刚发生）时 [WebIdentity.settled] 为 false，
     * 这时同步进 WebView 的是没有身份或旧身份的 Cookie，网页的请求会被服务端发一个别的身份。[WebIdentity.fingerprint] 是 jar 里现在的身份指纹。
     */
    fun webIdentity(): WebIdentity = WebIdentity(settled, runCatching { currentIdentity() }.getOrNull())

    /** 生成面板的输入跟随当前 Cookie，而不是闸门上一次确认的指纹。没有设备 Cookie 时也要区分登录和访客。 */
    fun aiGenerateIdentity(cookies: List<Cookie>) = AiGenerateIdentity(
        epoch = synchronized(stateLock) { epoch },
        fingerprint = identityFingerprint(cookies),
        signedIn = hasSession(cookies),
    )

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (settled || request.url.host != host || isIdentityFreePath(request.url.encodedPath)) return chain.proceed(request)
        return lock.withLock {
            // 等锁期间前一个请求可能已经把身份定下来了。
            if (settled) return@withLock chain.proceed(request)
            val started = synchronized(stateLock) { epoch }
            val response = chain.proceed(request)
            // 拿到响应（不论状态码）时 Set-Cookie 已经处理完；网络错误时没有 Cookie，身份仍未确定，下一个请求再单独走。
            // 只有成功的响应才记指纹：服务端出错时可能还没认这组 Cookie（例如建用户行前数据库出错），下次启动照样单独走。
            val identity = if (memory != null && response.isSuccessful) currentIdentity() else null
            synchronized(stateLock) {
                if (epoch == started) {
                    settled = true
                    // 没有设备 Cookie（服务端出错没签发）就不记：下次启动照样让第一个请求单独走。
                    memory?.settledIdentity = identity
                }
            }
            response
        }
    }

    private fun startsSettled(): Boolean {
        val remembered = memory?.settledIdentity ?: return false
        return runCatching { currentIdentity() }.getOrNull() == remembered
    }

    companion object {
        /**
         * 不读也不签发身份的接口：不排队，也不能把身份标成已确定。
         * 否则启动时最先发出的 /api/models 一回来闸门就开了，后面的会话请求又会各拿一个新身份。
         * /api/account 只看登录会话，未登录时不签发设备 Cookie（退出后它先回来的话，闸门会在没有新身份时打开，还会记下旧指纹）。
         * 只列出确定不认领设备的登录步骤。Apple 换码可能关联访客行，不能仅按路径前缀跳过。
         */
        val IDENTITY_FREE_PATHS = setOf(
            "/api/models", "/api/account", "/api/i18n", "/api/native-auth/nonce", "/api/native-auth/google",
            "/api/auth/email/start", "/api/auth/email/verify", "/api/auth/csrf", "/api/auth/signout", "/api/auth/session",
        )

        fun isIdentityFreePath(path: String): Boolean = path in IDENTITY_FREE_PATHS

        const val DEVICE_COOKIE = "notefable_device"
        private const val SESSION_COOKIE = "authjs.session-token"

        internal fun hasSession(cookies: List<Cookie>) =
            cookies.any { it.name.contains(SESSION_COOKIE) && it.value.isNotEmpty() }

        /**
         * 一组 Cookie 的身份指纹：设备 Cookie 的值加上"有没有登录会话"（会话 Cookie 的值会随续期变，只看有没有）。
         * 没有设备 Cookie 时为 null（新装或被清掉，第一个请求一定要单独走）。存的是 64 位 FNV-1a 散列，不是 Cookie 本身。
         */
        fun identityFingerprint(cookies: List<Cookie>): String? {
            val device = cookies.lastOrNull { it.name == DEVICE_COOKIE && it.value.isNotEmpty() }?.value ?: return null
            val signedIn = hasSession(cookies)
            return fnv1a64("$device\n${if (signedIn) "session" else "anonymous"}")
        }

        /** [jar] 里这个站点（[url]）现在的身份指纹。过期的 Cookie 由 jar 自己滤掉。 */
        fun identityFingerprint(jar: CookieJar, url: HttpUrl): String? = identityFingerprint(jar.loadForRequest(url))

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

/** [IdentityGate.webIdentity]：闸门是否已确定，和 Cookie jar 里现在的身份指纹（没有设备 Cookie 时为 null）。 */
data class WebIdentity(val settled: Boolean, val fingerprint: String?)

/** 首次收到设备 Cookie 可以补上指纹，已经绑定的输入不能转交给另一身份。 */
data class AiGenerateIdentity(val epoch: Int, val fingerprint: String?, val signedIn: Boolean) {
    fun allows(now: AiGenerateIdentity) =
        epoch == now.epoch && signedIn == now.signedIn && (fingerprint == null || fingerprint == now.fingerprint)
}

/** [IdentityGate] 记下的"上次确定的身份指纹"。App 里存在 SharedPreferences（NoteFableApp）。 */
interface IdentityMemory {
    var settledIdentity: String?
}
