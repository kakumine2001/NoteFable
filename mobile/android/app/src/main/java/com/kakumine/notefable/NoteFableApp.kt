package com.kakumine.notefable

import android.app.Application
import android.net.Uri
import java.io.IOException
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import com.kakumine.notefable.data.AccountApi
import com.kakumine.notefable.data.AppIconStore
import com.kakumine.notefable.data.AppThemeStore
import com.kakumine.notefable.data.AppIconSync
import com.kakumine.notefable.data.AppIconSyncMemory
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.IdentityMemory
import com.kakumine.notefable.data.ImageCaches
import com.kakumine.notefable.data.PersistentCache
import com.kakumine.notefable.data.PersistentCookieJar
import com.kakumine.notefable.data.ProposalApi
import com.kakumine.notefable.data.ProposalStore
import com.kakumine.notefable.data.PlayBilling
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.MainScope
import okhttp3.HttpUrl.Companion.toHttpUrl
import com.kakumine.notefable.data.NoteFableApi
import com.kakumine.notefable.data.SystemText
import com.kakumine.notefable.data.VoiceRecorder

class NoteFableApp : Application(), SingletonImageLoader.Factory {
    override fun onCreate() {
        super.onCreate()
        VoiceRecorder.sweep(cacheDir)
        // 页面类型的功能表：服务端的 kinds 到之前先用安装包里的（scripts/gen-native-page-kinds.ts 从网页生成）。
        runCatching { assets.open("page-kinds.json").use { com.kakumine.notefable.data.PageKindTable.loadBundled(it.readBytes().decodeToString()) } }
    }

    val cookieJar: PersistentCookieJar by lazy { PersistentCookieJar(this) }
    val api: NoteFableApi by lazy {
        // 身份闸门记下的"上次确定的身份"（只存散列）。和 Cookie 一样存在应用私有目录，清除应用数据时一起清掉。
        val identityPrefs = getSharedPreferences("identity_gate", MODE_PRIVATE)
        val identityMemory = object : IdentityMemory {
            override var settledIdentity: String?
                get() = identityPrefs.getString("settled", null)
                set(value) { identityPrefs.edit().apply { if (value != null) putString("settled", value) else remove("settled") }.apply() }
        }
        NoteFableApi(BuildConfig.BASE_URL, cookieJar, openFile = { uri ->
            contentResolver.openInputStream(Uri.parse(uri)) ?: throw IOException("cannot open $uri")
        }, identityMemory = identityMemory)
    }

    /**
     * 侧栏列表和最近聊天历史的磁盘缓存（data/PersistentCache.kt）：按身份闸门确定的身份分区，换身份时清掉。
     * 放在 noBackupFilesDir：不进云备份（换机恢复后 Cookie 不在，内容也不该在）。
     */
    val dataCache: PersistentCache by lazy {
        val gate = api.identityGate
        PersistentCache(java.io.File(noBackupFilesDir, "data-cache"), identity = gate::snapshot, scope = scope)
            // /api/account 说账号不同而清掉这里时，图片缓存先一起清。建的时候就接上：之后任何一次清都不会漏。
            .also { imageCaches.follow(it) }
    }

    /**
     * 图片的磁盘缓存和 Coil 内存缓存的身份范围（data/ImageCaches.kt）：本站图片的原始字节按身份分区存在 cacheDir
     * （不进云备份，空间不够时系统可以清），换身份（NoteFableRoot 的 onIdentityChanged）和账号对不上时磁盘、内存一起清。
     */
    val imageCaches: ImageCaches by lazy {
        ImageCaches(cacheDir, BuildConfig.BASE_URL, identity = { api.identityGate.snapshot() }, scope = scope)
    }

    /** AI 笔记提案的应用 / 放弃状态（按提案 ID，跨界面重建保留；网页 page-proposal.tsx 的 states）。 */
    val proposals: ProposalStore by lazy { ProposalStore(ProposalApi(api.httpClient, api::absoluteUrl), scope) }

    /** 设置里选的图标（角色 / 图片，存在这台设备上；网页 localStorage 的 notefable:app-icon）。登录时由 [appIconSync] 和账号同步。 */
    val appIcon: AppIconStore by lazy {
        val prefs = getSharedPreferences("app_icon", MODE_PRIVATE)
        AppIconStore(
            read = { prefs.getString("icon", null) },
            write = { icon -> prefs.edit().apply { if (icon != null) putString("icon", icon) else remove("icon") }.commit() },
        )
    }

    /** 外观主题（跟随系统 / 浅色 / 深色，只存在这台设备上；网页 localStorage 的 notefable:theme:v1）。 */
    val appTheme: AppThemeStore by lazy {
        val prefs = getSharedPreferences("app_theme", MODE_PRIVATE)
        AppThemeStore(
            read = { prefs.getString("theme", null) },
            write = { value -> prefs.edit().putString("theme", value).commit() },
        )
    }

    /** 登录时让图标跟着账号走（data/AppIconSync.kt，网页 app-icon-sync.ts）。 */
    val appIconSync: AppIconSync by lazy {
        // 图标属于哪个账号、有没有还没送到的选择，和图标存在同一个 SharedPreferences 里。
        val prefs = getSharedPreferences("app_icon", MODE_PRIVATE)
        val memory = object : AppIconSyncMemory {
            override var owner: String?
                get() = prefs.getString("owner", null)
                set(value) { prefs.edit().apply { if (value != null) putString("owner", value) else remove("owner") }.commit() }
            override var pending: Boolean
                get() = prefs.getBoolean("pending", false)
                set(value) { prefs.edit().putBoolean("pending", value).commit() }
        }
        val site = BuildConfig.BASE_URL.toHttpUrl()
        AppIconSync(appIcon, AccountApi(api.http), memory) {
            if (IdentityGate.hasSession(cookieJar.loadForRequest(site))) api.identityGate.snapshot().epoch else null
        }
    }

    /** Google Play 订阅回执确认后清理账号里的方案缓存（NoteFableRoot 绑定到 AccountViewModel）。 */
    internal var onPlanInvalidated: (() -> Unit)? = null

    /** Pro 的 Google Play 订阅（data/PlayBilling.kt）。购买结果回来时打开它的界面可能已经关了，所以放在 App 里。 */
    val playBilling: PlayBilling by lazy {
        PlayBilling(this, scope) { token ->
            try {
                AccountApi(api.http).claimPlayPurchase(token)
            } finally {
                onPlanInvalidated?.invoke()
            }
        }
    }

    /** App 级的协程作用域（主线程）：不该随界面离开而取消的事（提案的应用 / 放弃、图片下载）。 */
    val scope: CoroutineScope = MainScope()

    /** 服务端英文系统文的中 / 日译文（assets/system-text.json）。读不到时显示英文原句。 */
    val systemText: SystemText by lazy {
        runCatching { assets.open("system-text.json").use { SystemText.parse(it.readBytes().decodeToString()) } }
            .getOrDefault(SystemText.Empty)
    }

    /** 検索出典ファビコン専用の Cookie なし Coil 画像ローダー（本体の Cookie jar・認証とは分離）。 */
    val faviconImageLoader: ImageLoader by lazy { newFaviconImageLoader(this) }

    // 附件图片要带登录 Cookie 才能读（服务端校验归属），所以让 Coil 复用同一个 OkHttp 客户端；缓存按身份分区（NoteFableImageLoader.kt）。
    override fun newImageLoader(context: PlatformContext): ImageLoader =
        newNoteFableImageLoader(this, imageCaches) { imageCaches.httpClient(api.httpClient) }
}
