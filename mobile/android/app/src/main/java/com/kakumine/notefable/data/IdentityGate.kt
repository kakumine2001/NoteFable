package com.kakumine.notefable.data

import android.content.Context
import okhttp3.Interceptor
import okhttp3.Response
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * 跨进程重启持久化“刚退出登录 / 删除账号，尚未从服务端换回新匿名身份”标记：
 * 退出登录时本地会保留旧的账号关联 `notefable_device`，若离线退出后重启 App，
 * 启动预热必须等 [IdentityGate] 放行首个请求拿到新身份后才能并行加载 WebView。
 */
interface PendingIdentityStore {
    var awaitingNewIdentity: Boolean
}

class InMemoryPendingIdentityStore(initial: Boolean = false) : PendingIdentityStore {
    @Volatile
    override var awaitingNewIdentity: Boolean = initial
}

class PrefsPendingIdentityStore(context: Context) : PendingIdentityStore {
    private val prefs = context.getSharedPreferences("identity", Context.MODE_PRIVATE)

    override var awaitingNewIdentity: Boolean
        get() = prefs.getBoolean(KEY_AWAITING_NEW_IDENTITY, false)
        set(value) {
            // 退出登录或删除账号后进程可能立刻被杀，同步落盘保证重启后仍生效。
            prefs.edit().putBoolean(KEY_AWAITING_NEW_IDENTITY, value).commit()
        }

    companion object {
        private const val KEY_AWAITING_NEW_IDENTITY = "awaiting_new_identity"
    }
}

/**
 * 身份确定之前只放一个请求过去。
 *
 * 匿名身份（`notefable_device` Cookie）由第一个到达服务端的请求签发。App 刚启动、或刚登录 / 退出时，
 * 聊天、笔记、账号几个请求同时发出的话，服务端会各签发一个身份，后到的 Cookie 盖掉先到的，前面那个身份下建的东西就读不回来了。
 * 所以在身份"未确定"时，第一个请求单独走，其它请求等它拿到响应头（Set-Cookie 已经存进 Cookie jar）再走；
 * 之后身份确定，请求并行。登录、退出时 [reset]，下一个请求又单独走。
 *
 * 装在 [NoteFableApi] 的 OkHttp 客户端上，聊天、笔记、账号、附件图片、笔记文件下载都经过它。只拦本站的请求。
 */
class IdentityGate(
    private val host: String,
    private val pendingStore: PendingIdentityStore = InMemoryPendingIdentityStore(),
) : Interceptor {
    // 排队用的锁会被"单独走"的请求一直拿着；改状态用另一把短锁，reset 不会被慢请求卡住（它在主线程上调用）。
    private val lock = ReentrantLock()
    private val stateLock = Any()

    @Volatile
    private var settled = false

    @Volatile
    private var awaitingNewIdentity = pendingStore.awaitingNewIdentity

    /** 每次 [reset] 加一。重置前就发出去的那个"单独走"的请求回来时，不能把新身份标成已确定。 */
    private var epoch = 0

    /** 身份变了（登录、退出）：下一个请求重新单独走。退出登录 / 删除账号传 [awaitingNewIdentity] = true 并落盘；登录传 false 清除待换匿名身份标记。 */
    fun reset(awaitingNewIdentity: Boolean = false) {
        val changed = synchronized(stateLock) {
            epoch++
            settled = false
            val diff = this.awaitingNewIdentity != awaitingNewIdentity
            this.awaitingNewIdentity = awaitingNewIdentity
            diff
        }
        if (changed) {
            pendingStore.awaitingNewIdentity = awaitingNewIdentity
        }
    }

    val isSettled: Boolean get() = settled

    /** 上一次退出登录 / 删除账号后还没拿到新身份响应（跨进程重启保留，直到闸门 settled 才清除）。 */
    val isAwaitingNewIdentity: Boolean get() = awaitingNewIdentity

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        if (settled || request.url.host != host || request.url.encodedPath in IDENTITY_FREE_PATHS) return chain.proceed(request)
        return lock.withLock {
            // 等锁期间前一个请求可能已经把身份定下来了。
            if (settled) return@withLock chain.proceed(request)
            val started = synchronized(stateLock) { epoch }
            val response = chain.proceed(request)
            // 拿到响应（不论状态码）时 Set-Cookie 已经处理完；网络错误时没有 Cookie，身份仍未确定，下一个请求再单独走。
            val clearPending = synchronized(stateLock) {
                if (epoch == started) {
                    settled = true
                    if (awaitingNewIdentity) {
                        awaitingNewIdentity = false
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
            if (clearPending) {
                pendingStore.awaitingNewIdentity = false
            }
            response
        }
    }

    companion object {
        /**
         * 不读也不签发身份的接口：不排队，也不能把身份标成已确定。
         * 否则启动时最先发出的 /api/models 一回来闸门就开了，后面的会话、账号请求又会各拿一个新身份。
         */
        val IDENTITY_FREE_PATHS = setOf("/api/models")
    }
}
