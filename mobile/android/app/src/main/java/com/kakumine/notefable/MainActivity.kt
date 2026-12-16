package com.kakumine.notefable

import android.content.Intent
import android.content.res.Configuration
import android.content.res.Resources
import android.os.LocaleList
import androidx.appcompat.app.AppCompatDelegate
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import java.util.Locale
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.kakumine.notefable.data.AppLanguage
import com.kakumine.notefable.data.ChatLink
import com.kakumine.notefable.data.systemInDarkTheme
import com.kakumine.notefable.ui.AccountViewModel
import com.kakumine.notefable.ui.ChatViewModel
import com.kakumine.notefable.ui.NotesViewModel
import com.kakumine.notefable.ui.NoteFableRoot
import com.kakumine.notefable.ui.NoteFableTheme
import com.kakumine.notefable.ui.extractShareIntent

// AppCompatActivity：应用内切换语言（AppCompatDelegate.setApplicationLocales）在 Android 12 及以下也能生效
//（那里由 AppCompat 保存选择并就地更新 Resources，见 onConfigurationChanged）。
/** 深色时的窗口底色：网页 :root[data-theme="dark"] 的 --notion-bg（#191919），和 ui/Theme.kt 的 DarkSmPalette.background 相同。 */
private const val WINDOW_DARK = 0xFF191919.toInt()

class MainActivity : AppCompatActivity() {
    private val viewModel: ChatViewModel by viewModels { ChatViewModel.Factory }
    private val accountViewModel: AccountViewModel by viewModels { AccountViewModel.Factory }
    private val notesViewModel: NotesViewModel by viewModels { NotesViewModel.Factory }

    private var autoRequest = 0
    private var autoFallback: Pair<String, AppLanguage.Preference>? = null
    private val localeClient by lazy { OkHttpClient() }

    private fun systemTags(): List<String> = Resources.getSystem().configuration.locales.toLanguageTags().split(',')

    /** Keep Auto's inferred resources separate from the persisted app preference. */
    @Suppress("DEPRECATION")
    private fun resolveAutoConfiguration() {
        val requestId = ++autoRequest
        if (!AppCompatDelegate.getApplicationLocales().isEmpty) return
        val tags = systemTags()
        val key = tags.joinToString(",")
        val matched = tags.firstNotNullOfOrNull(AppLanguage::localeFromTag)
        fun display(language: AppLanguage.Preference) {
            val config = Configuration(resources.configuration)
            val tag = language.tag ?: "en"
            config.setLocales(LocaleList.forLanguageTags(tag))
            config.setLayoutDirection(Locale.forLanguageTag(tag))
            resources.updateConfiguration(config, resources.displayMetrics)
            AppLanguage.uiLocale = getString(R.string.ui_locale)
            window.decorView.layoutDirection = config.layoutDirection
            window.decorView.dispatchConfigurationChanged(config)
        }
        display(matched ?: autoFallback?.takeIf { it.first == key }?.second ?: AppLanguage.Preference.English)
        if (matched != null || autoFallback?.first == key) return
        // Only unsupported system lists need country inference. This endpoint is
        // private/no-store and does not read or create an account/device record.
        lifecycleScope.launch {
            val inferred = withContext(Dispatchers.IO) {
                runCatching {
                    val request = Request.Builder().url(BuildConfig.BASE_URL + "/api/i18n?preference=auto&format=locale")
                        .header("Accept-Language", key).build()
                    localeClient.newCall(request).execute().use { response ->
                        check(response.isSuccessful)
                        AppLanguage.preferenceOfCode(JSONObject(response.body.string()).getString("locale"))
                    }
                }.getOrNull()
            } ?: return@launch
            // Travel, a system change or a newer manual selection invalidates it.
            if (requestId == autoRequest && AppCompatDelegate.getApplicationLocales().isEmpty && systemTags() == tags) {
                autoFallback = key to inferred
                display(inferred)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // 外观（跟随系统 / 浅色 / 深色）：状态栏、导航栏的图标和窗口底色在第一帧之前就按它定好。
        val themeStore = (application as NoteFableApp).appTheme
        applyWindowTheme(themeStore.preference.value.resolveDark(systemInDarkTheme(resources.configuration)))
        super.onCreate(savedInstanceState)
        resolveAutoConfiguration()
        AppLanguage.uiLocale = getString(R.string.ui_locale)
        window.decorView.layoutDirection = resources.configuration.layoutDirection
        setContent {
            // 设置里换了外观，或"跟随系统"时系统切了深色（uiMode 在 configChanges 里，Activity 不重建）：就地换色板和系统栏。
            val themePref by themeStore.preference.collectAsState()
            val darkTheme = themePref.resolveDark(isSystemInDarkTheme())
            LaunchedEffect(darkTheme) { applyWindowTheme(darkTheme) }
            NoteFableTheme(darkTheme = darkTheme) {
                NoteFableRoot(viewModel, accountViewModel, notesViewModel)
            }
        }
        // 从外部打开的聊天链接。重建 Activity 时不再重复打开；从"最近任务"重新进入时系统会带着当初的 VIEW intent
        //（FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY），那是旧链接，也不打开（网页处理完就把 ?chat= 从地址里去掉）。
        val fromHistory = (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        if (savedInstanceState == null && !fromHistory) handleIncomingIntent(intent)
    }

    /**
     * 系统栏图标的深浅和窗口底色（网页 --notion-bg：#fff / #191919）。窗口底色是 Compose 画出第一帧之前、
     * 以及键盘弹出时露出来的颜色；系统是深色时冷启动的预览窗口由 values-night 的 window_background 负责。
     */
    private fun applyWindowTheme(dark: Boolean) {
        val bars = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
        window.setBackgroundDrawable(ColorDrawable(if (dark) WINDOW_DARK else Color.WHITE))
    }

    // singleTask：App 已在运行时，链接和分享从这里进来。
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    /** 外部交来的 Intent：聊天链接（VIEW）或系统分享（SEND / SEND_MULTIPLE）。别的不处理，照常打开 App。 */
    private fun handleIncomingIntent(intent: Intent?) {
        when (intent?.action) {
            Intent.ACTION_VIEW -> handleLink(intent)
            Intent.ACTION_SEND, Intent.ACTION_SEND_MULTIPLE ->
                extractShareIntent(applicationContext, intent, (application as NoteFableApp).scope)?.let(viewModel::requestShare)
        }
    }

    /** `https://<站点>/?chat=<会话>&message=<消息>`：在 App 里打开那段聊天（Batch 4）。别的链接不处理，照常打开 App。 */
    private fun handleLink(intent: Intent?) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val link = intent.dataString?.let { ChatLink.parse(it, BuildConfig.BASE_URL) } ?: return
        // 交给 NoteFableRoot：它先关掉检索面板和抽屉，再用 openChatLink 打开。
        viewModel.requestLink(link)
    }

    // 语言变化由 configChanges 接住（不重建 Activity、保留输入中的内容）：这里更新 Accept-Language 用的界面语言。
    // Android 12 及以下，应用内切换语言时 AppCompat 只就地更新 Resources 并调用 Activity.onConfigurationChanged，
    // 不经过 ViewRootImpl，Compose 的 LocalConfiguration 收不到变化（界面不重组、会混着旧语言）。
    // 这里把新配置交给 View 树，让 AndroidComposeView 更新 LocalConfiguration；系统发来的变化多走一次也无妨。
    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        resolveAutoConfiguration()
        AppLanguage.uiLocale = getString(R.string.ui_locale)
        window.decorView.layoutDirection = resources.configuration.layoutDirection
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            window.decorView.dispatchConfigurationChanged(Configuration(resources.configuration))
        }
    }
}
