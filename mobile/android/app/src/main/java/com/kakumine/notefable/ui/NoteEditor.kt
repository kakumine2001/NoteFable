package com.kakumine.notefable.ui

import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.Role

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.ActivityManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ActivityInfo
import android.view.WindowManager
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.kakumine.notefable.BuildConfig
import com.kakumine.notefable.R
import com.kakumine.notefable.data.isUntitledPageTitle
import com.kakumine.notefable.data.AppLanguage
import com.kakumine.notefable.data.ChatLink
import com.kakumine.notefable.data.EditBarMenus
import com.kakumine.notefable.data.EditBarState
import com.kakumine.notefable.data.EditBlocksOp
import com.kakumine.notefable.data.EditCommand
import com.kakumine.notefable.data.EditContext
import com.kakumine.notefable.data.EmbedMessage
import com.kakumine.notefable.data.ExportFile
import com.kakumine.notefable.data.ExportFileAssembler
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.NoteEmbedIdentity
import com.kakumine.notefable.data.NoteEmbedPoolPolicy
import com.kakumine.notefable.data.NoteFileLinks
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.AI_GENERATE_OPEN_ID
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.PptxImportTarget
import com.kakumine.notefable.data.SlidesWizardSource
import com.kakumine.notefable.data.WebIdentity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume

/**
 * 原生和网页编辑器（/note-embed）之间的 JS 桥。约定见 src/lib/native-bridge.ts：
 * 网页 → 原生：`window.NoteFableNative.postMessage(json)`；原生 → 网页：`window.notefableEmbed.flush(id)` / `openHistory()` / `pageUpdated(pageJson)`。
 * 外观：网页打开时读 `window.NoteFableNative.theme()`，之后变了由 App 调 `window.notefableEmbed.theme(value)`。
 * 传的是 App 现在实际的外观（`light` / `dark`），不传 `system`：WebView 自己的 prefers-color-scheme 跟的是 Activity 的主题
 * （固定浅色）和系统设置，和 App 里选的"外观"不一定一致，交给它解析的话编辑器会和原生顶栏、侧栏不同色。
 */
class NoteEmbedBridge(
    /** 设置里现在选的图标（null 是默认标志）。会在 WebView 的 JS 线程上调用，所以要能在任何线程读。 */
    private val currentIcon: () -> String? = { null },
    /** 身份闸门确定的身份指纹（没确定时是空字符串）：网页的页面缓存按它分区。会在 JS 线程上调用。 */
    private val currentCacheScope: () -> String = { "" },
    /** 网页导出的文件（fileStart / fileChunk / fileEnd / fileAbort）就在 JS 线程上写进这里的临时文件，不占主线程。 */
    private val exports: ExportFileAssembler,
    /** 导出的文件拼好了（fileEnd）：在主线程上调用。null 是没拼成（类型、大小、顺序不对或写不进去），要提示保存失败。 */
    private val onExportFile: (ExportFile?) -> Unit,
    private val onMessage: (EmbedMessage) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val pending = ConcurrentHashMap<String, CompletableDeferred<FlushResult>>()
    private val evaluations = ConcurrentHashMap.newKeySet<CompletableDeferred<Boolean>>()
    private val exportEpoch = AtomicInteger(0)

    /** 主线程写，JS 线程只比对实例，拆掉或换掉之后不再接收它的消息。 */
    @Volatile
    var webView: WebView? = null
        set(value) {
            field = value
            if (value != null) exports.reopen()
        }

    /** 当前打开着的编辑器（[OpenNote.editor]）；停在列表或聊天里、WebView 只保留热缓存时为 null。主线程写，JS 线程经 [hasActiveEditor] 读。 */
    var activeEditor: String? = null
        set(value) {
            field = value
            hasActiveEditor = value != null
        }

    @Volatile
    private var hasActiveEditor = false

    /**
     * 现在这一篇的 ready 到了之后才收导出文件的块。切页时（[discardExports]）先关上：上一篇在 openPage 生效之前
     * 发出的文件不会在新的一篇上弹出保存位置，也不会因为临时文件已被丢掉而提示保存失败。主线程写，JS 线程读。
     */
    @Volatile
    var acceptingFiles = false

    /** App 现在实际的外观（`light` / `dark`）。界面在主线程写，[theme] 在 WebView 的 JS 线程读。 */
    @Volatile
    var currentTheme: String = THEME_LIGHT

    /** 网页打开时读外观（`window.NoteFableNative.theme()`，src/lib/native-bridge.ts 的 readNativeTheme）。在 WebView 的 JS 线程上调用。 */
    @JavascriptInterface
    fun theme(): String = currentTheme

    /** 编辑器开着时外观变了（设置里换了，或跟随系统时系统切了深色）：交给网页（`window.notefableEmbed.theme`），不重新加载。 */
    fun pushTheme(value: String) {
        currentTheme = value
        webView?.evaluateJavascript(themeScript(value), null)
    }

    /** 网页打开时读图标（`window.NoteFableNative.appIcon()`）：表情或图片的 data URL，默认标志是空字符串。在 WebView 的 JS 线程上调用。 */
    @JavascriptInterface
    fun appIcon(): String = currentIcon().orEmpty()

    @JavascriptInterface
    fun language(): String = AppLanguage.uiLocale

    /**
     * 网页的页面缓存（IndexedDB，src/lib/persistent-cache.ts）按它分区（[PersistentCache.webScope]）：和存的时候不同（换了身份、App 清了缓存）
     * 或是空的（身份还没确定）时清掉不用。
     * 旧版 App 没有这个方法，网页就不用页面缓存。在 WebView 的 JS 线程上调用。
     */
    @JavascriptInterface
    fun cacheScope(): String = currentCacheScope()

    /** 网页据此知道这个 App 会处理 `openPage`（笔记里的页面提及 / 页面链接）；旧版 App 没有这个方法，网页就照旧用新窗口打开链接。 */
    @JavascriptInterface
    fun canOpenPage(): Boolean = true

    /** 网页据此在笔记下方的反向链接里列出聊天，点了发 `openChat`；旧版 App 没有这个方法，网页就不列聊天。 */
    @JavascriptInterface
    fun canOpenChat(): Boolean = true

    /** 网页据此把"存储空间不够"交给 App 显示（`storageLimit` 消息）；旧版 App 没有这个方法，网页就在编辑器里只说明原因。 */
    @JavascriptInterface
    fun canShowStorageLimit(): Boolean = true

    /** 网页据此把使用次数上限（`usageLimit` 消息）交给 App 显示登录 / 升级提示；旧版 App 没有这个方法，网页就在 WebView 里只说明原因。 */
    @JavascriptInterface
    fun canShowUsageLimit(): Boolean = true

    /** 网页据此把幻灯片的放映交给 App（横屏、全屏、屏幕常亮；`presentation` 消息）。旧版 App 没有这个方法，网页只在 WebView 里放映。 */
    @JavascriptInterface
    fun canPresent(): Boolean = true

    /** 网页据此把导出的文件（白板的 PNG / SVG / PDF，幻灯片的 PDF / PNG / PPTX）分块交给 App 保存；旧版 App 没有这个方法，网页就提示要更新 App。 */
    @JavascriptInterface
    fun canSaveFile(): Boolean = true

    @JavascriptInterface
    fun canUseVoiceInput(): Boolean = true

    /**
     * 网页据此发 `slidesWizard` 的 open / closed（AI 生成幻灯片的向导，#150），笔记 AI 面板里的「生成幻灯片」也只对这样的 App 显示；
     * 旧版 App 没有这个方法。
     */
    @JavascriptInterface
    fun canShowSlidesWizard(): Boolean = true

    /**
     * 网页据此发 `pptxImport` 的 open / closed（PowerPoint 导入窗口，#154），幻灯片编辑器工具栏里的「导入 PowerPoint」也只对这样的 App 显示；
     * 旧版 App 没有这个方法。
     */
    @JavascriptInterface
    fun canShowPptxImport(): Boolean = true

    /** 网页据此发 `aiGenerate` 的 open / closed（统一 AI 生成面板：笔记 / 白板 / 幻灯片）。旧版 App 没有这个方法。 */
    @JavascriptInterface
    fun canShowAiGenerate(): Boolean = true

    /**
     * 网页据此知道这个 App 自己画笔记的编辑栏（键盘上方的格式 / 插入 / 块操作，[NoteEditBar]）：发 `editState` / `editMenus`，
     * 不再显示自己的浮动格式工具栏和块选择栏。旧版 App 没有这个方法，网页一切照旧。
     */
    @JavascriptInterface
    fun canShowEditBar(): Boolean = true

    /**
     * 网页据此知道这个 App 可以在原生顶栏直接修改页面标题和图标（白板）：不再在画布左上角重复显示浮动标题条。
     * 旧版 App 没有这个方法，网页保留浮动标题条兼容。
     */
    @JavascriptInterface
    fun canEditPageMeta(): Boolean = true

    /** 编辑栏的操作（`window.notefableEmbed.edit`）。网页不会收的值不发；旧版网页没有这个函数时什么都不做。 */
    fun edit(command: EditCommand) {
        val script = editScript(command) ?: return
        webView?.evaluateJavascript(script, null)
    }

    /** 网页里现在聚焦的是不是能打字的地方（正文、标题、输入框）：编辑栏的列表 / 对话框关掉后，据此决定要不要把键盘请回来。 */
    fun editableFocused(onResult: (Boolean) -> Unit) {
        val view = webView ?: return onResult(false)
        view.evaluateJavascript(EDITABLE_FOCUSED_SCRIPT) { result -> onResult(result == "true") }
    }

    /** 编辑栏挡住正文的高度（CSS 像素 = dp，`window.notefableEmbed.editBar`）：编辑栏排在 WebView 下面、不盖着正文，所以传 0。 */
    fun editBar(height: Int) {
        webView?.evaluateJavascript(editBarScript(height), null)
    }

    /** 幻灯片的操作（"…"菜单的放映 / 导出、放映中的返回键）：交给网页（`window.notefableEmbed.slides`）。 */
    fun slides(command: String, onResult: ((Boolean) -> Unit)? = null) {
        val view = webView ?: return run { onResult?.invoke(false) }
        view.evaluateJavascript("(function(){var e=window.notefableEmbed;if(e&&typeof e.slides==='function')return e.slides(${JSONObject.quote(command)})===true;return false})()") { result ->
            onResult?.invoke(result == "true")
        }
    }

    /**
     * 页面内查找（"…"菜单的 Find in page，`window.notefableEmbed.find`）：[query] 不是 null 时找这个词并到第一处，
     * 否则按 [action]（next / previous / close）走。结果随 find 消息回来。旧版网页没有这个函数时什么都不做。
     */
    fun find(action: String, query: String? = null) {
        val request = if (query != null) "{action:'search',query:${JsonPrimitive(query)}}" else "{action:${JsonPrimitive(action)}}"
        webView?.evaluateJavascript("(function(){var e=window.notefableEmbed;if(e&&typeof e.find==='function')e.find($request)})()", null)
    }

    /** 向导开着时的「返回」：网页关掉最上面一层（选笔记的面板，其次向导，草稿保留）。没有可关的回 false。 */
    fun slidesWizardBack(onResult: (Boolean) -> Unit) {
        val view = webView ?: return onResult(false)
        view.evaluateJavascript(SLIDES_WIZARD_BACK_SCRIPT) { result -> onResult(result == "true") }
    }

    /** PPTX 导入窗口开着时的「返回」：关闭窗口（导入中时取消并清理）。没有可关的回 false。 */
    fun pptxImportBack(onResult: (Boolean) -> Unit) {
        val view = webView ?: return onResult(false)
        view.evaluateJavascript(PPTX_IMPORT_BACK_SCRIPT) { result -> onResult(result == "true") }
    }

    /** 统一 AI 生成面板开着时的「返回」：关闭最上面一层（选笔记、大纲或面板）；没有可关的回 false。 */
    fun aiGenerateBack(onResult: (Boolean) -> Unit) {
        val view = webView ?: return onResult(false)
        view.evaluateJavascript(AI_GENERATE_BACK_SCRIPT) { result -> onResult(result == "true") }
    }

    /** Swap the dictionary without reloading the note, its draft or AI stream. */
    fun pushLanguage(code: String) {
        webView?.evaluateJavascript("(function(){var e=window.notefableEmbed;if(e&&typeof e.language==='function')e.language(${JSONObject.quote(code)})})()", null)
    }

    /** 编辑器开着时在设置里换了图标：交给网页（`window.notefableEmbed.appIcon`），AI 按钮马上跟着变。 */
    fun pushAppIcon(icon: String?) {
        webView?.evaluateJavascript(appIconScript(icon), null)
    }

    // 在 WebView 的 JS 线程上调用，转到主线程处理。
    @JavascriptInterface
    fun postMessage(json: String) {
        val source = webView ?: return
        val message = EmbedMessage.parse(json) ?: return
        when (message) {
            is EmbedMessage.Flushed -> {
                pending.remove(message.requestId)?.complete(FlushResult(message.ok, message.kept))
                return
            }
            // 导出文件的块（每块最多 512 KiB）直接在 JS 线程上写进临时文件，拼好了才到主线程上让用户选保存位置。
            // 编辑器已经拆掉（[release]）时不再开始新的文件（不留下没人关的临时文件）。
            is EmbedMessage.FileStart -> {
                if (webView === source && hasActiveEditor && acceptingFiles) exports.start(message.id, message.name, message.mime, message.size)
                return
            }
            is EmbedMessage.FileChunk -> {
                if (webView === source && hasActiveEditor && acceptingFiles) exports.chunk(message.id, message.index, message.data)
                return
            }
            is EmbedMessage.FileAbort -> {
                exports.abort(message.id)
                return
            }
            is EmbedMessage.FileEnd -> {
                // 切页后、新的一篇 ready 之前到的：是上一篇的文件（已经丢掉了），不保存也不提示失败。
                if (!acceptingFiles) {
                    exports.abort(message.id)
                    return
                }
                val epoch = exportEpoch.get()
                val file = exports.finish(message.id)
                main.post {
                    // 拼好之前编辑器关掉了、换了另一篇笔记或渲染进程崩溃：不在别的画面上弹出保存位置，也不提示失败，只删临时文件。
                    if (webView == null || activeEditor == null || exportEpoch.get() != epoch) {
                        file?.let { stale -> Thread { stale.file.delete() }.start() }
                        return@post
                    }
                    onExportFile(file)
                }
                return
            }
            else -> Unit
        }
        main.post {
            // 这条消息排队期间可能已经换了身份或渲染进程。旧实例的 ready 不能让新实例提前进入可编辑状态。
            if (webView !== source) return@post
            if (message is EmbedMessage.Ready) {
                pushLanguage(AppLanguage.uiLocale)
                // 页面加载期间外观变了的话，地址里带的那个值已经旧了。
                pushTheme(currentTheme)
                // 首次 HTML 还没加载完用户就已经离开了笔记：立刻让网页卸载编辑器 DOM，不留孤立的编辑实例。
                if (activeEditor == null) {
                    close()
                    return@post
                }
            }
            if (message is EmbedMessage.PagesChanged || message is EmbedMessage.SlidesWizard || message is EmbedMessage.PptxImport || message is EmbedMessage.SlidesJobs || message is EmbedMessage.AiGenerate) {
                // 笔记 AI 面板的后台画成图、生成幻灯片可能在用户离开编辑页（常驻 WebView 停靠中）后完成；离开页面时网页收起向导或导入窗口的
                // closed 也在停靠中才到。只要 WebView 还在就转发，不要求 activeEditor。
                if (webView != null) onMessage(message)
                return@post
            }
            if (activeEditor == null) return@post
            onMessage(message)
        }
    }

    /**
     * 让网页立刻保存。ok 表示没有未保存的内容。
     * 编辑器还没挂上（页面没加载完、加载失败）时没有可保存的编辑，直接算成功；
     * 整个过程（包括 evaluateJavascript 本身）15 秒没结果、或者 WebView 中途被销毁，都算失败。
     */
    suspend fun flush(): FlushResult = withTimeoutOrNull(FLUSH_TIMEOUT_MS) { flushNow() } ?: FlushResult(false)

    /** 保存和修改图标都要等脚本的回调。渲染进程退出时由 release 唤醒它们，旧实例迟到的结果不再采纳。 */
    private suspend fun evaluateBoolean(view: WebView, script: String): Boolean {
        val result = CompletableDeferred<Boolean>()
        evaluations.add(result)
        try {
            view.evaluateJavascript(script) { result.complete(it == "true") }
            return result.await() && webView === view
        } finally {
            evaluations.remove(result)
        }
    }

    private suspend fun flushNow(): FlushResult {
        val view = webView ?: return FlushResult(true)
        val id = UUID.randomUUID().toString()
        val answer = CompletableDeferred<FlushResult>()
        pending[id] = answer
        try {
            val script = "(function(){var e=window.notefableEmbed;if(e&&typeof e.flush==='function'){e.flush(${JSONObject.quote(id)});return true}return false})()"
            if (!evaluateBoolean(view, script)) return FlushResult(webView === view)
            return answer.await()
        } finally {
            pending.remove(id)
        }
    }

    /** 换页或离开笔记时丢弃未拼完的导出文件（保留常驻 WebView 不销毁）。 */
    fun discardExports() {
        acceptingFiles = false
        exportEpoch.incrementAndGet()
        exports.discard()
    }

    /** WebView 被销毁（换身份、系统内存紧张、退到后台、空闲超时、渲染进程崩溃）：等着它回答的保存都算失败，不再等；没拼完的导出文件也不会再来了。 */
    fun release(view: WebView) {
        // 已经换上新的 WebView 时，不动它正在进行的导出。
        if (webView !== view) return
        webView = null
        activeEditor = null
        acceptingFiles = false
        evaluations.forEach { it.complete(false) }
        pending.values.forEach { it.complete(FlushResult(false)) }
        exportEpoch.incrementAndGet()
        exports.close()
    }

    /** 在常驻 WebView 里就地切到另一篇笔记（返回 false 表示旧版服务端或网页尚未挂好，由宿主回退到 loadUrl）。 */
    fun openPage(
        id: String,
        reveal: String? = null,
        model: String? = null,
        reasoning: String? = null,
        onResult: (Boolean) -> Unit,
    ) {
        val view = webView ?: return onResult(false)
        val script = openPageScript(id, reveal, model, reasoning) ?: return onResult(false)
        view.evaluateJavascript(script) { result -> onResult(result == "true") }
    }

    /** 离开笔记回到列表 / 聊天时，让常驻 WebView 卸载当前编辑器 DOM，只保留轻量缓存。 */
    fun close() {
        webView?.evaluateJavascript(CLOSE_SCRIPT, null)
    }

    /** 回收站删掉的页面从常驻 WebView 缓存里清掉（停在列表或聊天里时同样生效）。 */
    fun pageTrashed(ids: Collection<String>) {
        val script = pageTrashedScript(ids) ?: return
        webView?.evaluateJavascript(script, null)
    }

    /** [cacheScope] 换了（App 清了缓存）：让开着的网页马上重新读，对不上就清掉网页自己存的页面（不等下次加载）。 */
    fun cacheScopeChanged() {
        webView?.evaluateJavascript(CACHE_SCOPE_CHANGED_SCRIPT, null)
    }

    fun openHistory() {
        webView?.evaluateJavascript("(function(){var e=window.notefableEmbed;if(e&&typeof e.openHistory==='function')e.openHistory()})()", null)
    }

    /**
     * 检索结果就在开着的这一页（不重新加载）：让网页滚到那一块（笔记）或选中并缩放到那个元素（白板），
     * 和第一次加载时地址里的 `reveal` 一样（`window.notefableEmbed.reveal`）。网页不认的 id 不发（[revealScript]）。
     */
    fun reveal(target: String) {
        val script = revealScript(target) ?: return
        webView?.evaluateJavascript(script, null)
    }

    /**
     * 别处（聊天里的提案）改了这篇笔记：把服务端返回的新版本交给网页，走网页 notefable:page-updated 的同一条路
     * （没有未保存的编辑就换成新版本，有就提示冲突），否则编辑器还拿着旧版本，下次保存会 409。
     */
    fun pageUpdated(pageJson: String) {
        webView?.evaluateJavascript(pageUpdatedScript(pageJson), null)
    }

    /** 原生"…"菜单改了字体、小字号、全宽、锁定或收藏：把服务端返回的一览项交给网页（window.notefableEmbed.pageSettings）。 */
    fun pageSettings(pageJson: String) {
        webView?.evaluateJavascript(pageSettingsScript(pageJson), null)
    }

    /** 原生顶栏或侧栏改了当前打开页面的图标：交给网页编辑器自动保存（window.notefableEmbed.pageIcon）。 */
    suspend fun pageIcon(icon: String?, pageId: String? = null): Boolean {
        val view = webView ?: return false
        return withTimeoutOrNull(FLUSH_TIMEOUT_MS) { evaluateBoolean(view, pageIconScript(icon, pageId)) } ?: false
    }

    /** 抽屉或回收站里改了别的页面（改名、换图标、复原）：让开着的笔记重读下方的反向链接。 */
    fun refreshBacklinks() {
        webView?.evaluateJavascript(REFRESH_BACKLINKS_SCRIPT, null)
    }

    companion object {
        /** 页面 JSON 作为字符串字面量传过去，网页里再 JSON.parse。 */
        /** [edit] 的脚本；[EditCommand.toJson] 不给（网页不会收的值）时是 null。 */
        fun editScript(command: EditCommand): String? = command.toJson()?.let { json ->
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit($json)===true;return false})()"
        }

        /** [editBar] 的脚本：高度限制在网页收的范围里（0–400，EDIT_BAR_INSET_MAX）。 */
        fun editBarScript(height: Int) =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.editBar==='function')e.editBar(${height.coerceIn(0, 400)})})()"

        fun pageUpdatedScript(pageJson: String) =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.pageUpdated==='function')e.pageUpdated(${JSONObject.quote(pageJson)})})()"

        fun pageSettingsScript(pageJson: String) =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.pageSettings==='function')e.pageSettings(${JSONObject.quote(pageJson)})})()"

        /** 页面图标作为 JSON 字符串字面量传过去（null 为移除），带 pageId 校验当前打开页；返回网页是否接下。 */
        fun pageIconScript(icon: String?, pageId: String? = null): String {
            val iconArg = icon?.let { JsonPrimitive(it).toString() } ?: "null"
            val idArg = pageId?.let { ",${JsonPrimitive(it)}" } ?: ""
            return "(function(){var e=window.notefableEmbed;if(e&&typeof e.pageIcon==='function')return e.pageIcon($iconArg$idArg)===true;return false})()"
        }

        /** 图标作为字符串字面量传过去；默认标志传 null。 */
        fun appIconScript(icon: String?) =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.appIcon==='function')e.appIcon(${icon?.let(JSONObject::quote) ?: "null"})})()"

        const val THEME_LIGHT = "light"
        const val THEME_DARK = "dark"

        /** App 实际的外观在桥上用的值（网页 ThemePreference 的 "light" / "dark"）。 */
        fun themeValue(dark: Boolean) = if (dark) THEME_DARK else THEME_LIGHT

        fun themeScript(value: String) =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.theme==='function')e.theme(${JSONObject.quote(value)})})()"

        /** 网页只认这种块 / 元素 id（src/lib/native-bridge.ts 的 REVEAL_TARGET，地址里的 reveal 也一样）。 */
        private val REVEAL_TARGET = Regex("^[A-Za-z0-9_-]{1,120}$")

        /**
         * 让开着的编辑器跳到 [target] 的脚本；网页不认的 id 返回 null（不发）。id 写成 JSON 字符串
         * （用 kotlinx 的 JsonPrimitive，不用 org.json：单元测试里 android.jar 的 org.json 是空壳）。
         */
        fun revealScript(target: String): String? {
            if (!REVEAL_TARGET.matches(target)) return null
            return "(function(){var e=window.notefableEmbed;if(e&&typeof e.reveal==='function')e.reveal(${JsonPrimitive(target)})})()"
        }

        /**
         * 打开 AI 生成幻灯片向导的脚本（`window.notefableEmbed.slidesWizard`）。结果是 'open'（出来了）、'loading'（网页还没挂好，
         * 过一会儿再问）、'unsupported'（旧服务端没有向导）或 'rejected'。[source] 里有网页不认的 id 时返回 null。
         */
        fun slidesWizardOpenScript(source: SlidesWizardSource, model: String? = null, reasoning: String? = null): String? {
            val fields = linkedMapOf<String, kotlinx.serialization.json.JsonElement>()
            val ids = when (source) {
                is SlidesWizardSource.New -> {
                    fields["type"] = JsonPrimitive("new")
                    listOf("groupId" to source.groupId, "parentId" to source.parentId)
                }
                is SlidesWizardSource.Note -> {
                    fields["type"] = JsonPrimitive("note")
                    listOf("pageId" to source.pageId)
                }
                is SlidesWizardSource.Chat -> {
                    fields["type"] = JsonPrimitive("chat")
                    listOf("sessionId" to source.sessionId)
                }
            }
            for ((key, id) in ids) {
                if (id == null) continue
                if (!REVEAL_TARGET.matches(id)) return null
                fields[key] = JsonPrimitive(id)
            }
            val request = linkedMapOf<String, kotlinx.serialization.json.JsonElement>("action" to JsonPrimitive("open"), "source" to JsonObject(fields))
            model?.trim()?.takeIf { it.isNotEmpty() }?.let { request["model"] = JsonPrimitive(it) }
            reasoning?.trim()?.takeIf { it.isNotEmpty() }?.let { request["reasoning"] = JsonPrimitive(it) }
            return "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.slidesWizard!=='function')return 'unsupported';" +
                "return e.slidesWizard(${JsonObject(request)})===true?'open':'rejected'})()"
        }

        /** [slidesWizardOpenScript] 的结果（evaluateJavascript 给的 JSON）：true 打开了，false 打不开，null 还要再问。 */
        fun slidesWizardAnswer(result: String?): Boolean? = when (result) {
            "\"open\"" -> true
            "\"unsupported\"", "\"rejected\"" -> false
            else -> null
        }

        const val SLIDES_WIZARD_BACK_SCRIPT =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.slidesWizard==='function')return e.slidesWizard({\"action\":\"back\"})===true;return false})()"

        /**
         * 打开 PowerPoint（.pptx）导入窗口的脚本（`window.notefableEmbed.pptxImport`）。结果同 [slidesWizardOpenScript]：
         * 'open' / 'loading' / 'unsupported' / 'rejected'。[target] 里有网页不认的 id 时返回 null。
         */
        fun pptxImportOpenScript(target: PptxImportTarget = PptxImportTarget()): String? {
            val request = linkedMapOf<String, kotlinx.serialization.json.JsonElement>("action" to JsonPrimitive("open"))
            target.groupId?.let { id ->
                if (!REVEAL_TARGET.matches(id)) return null
                request["groupId"] = JsonPrimitive(id)
            }
            target.parentId?.let { id ->
                if (!REVEAL_TARGET.matches(id)) return null
                request["parentId"] = JsonPrimitive(id)
            }
            return "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.pptxImport!=='function')return 'unsupported';" +
                "return e.pptxImport(${JsonObject(request)})===true?'open':'rejected'})()"
        }

        /**
         * 在停着的常驻 WebView 里就地显示画布提案预览的脚本（`window.notefableEmbed.proposalPreview`，#310）。结果是 'shown'、
         * 'loading'（网页还没挂好，过一会儿再问）、'unsupported'（旧服务端没有，改用独立的 WebView）或 'refused'（网页开着页面或面板）。
         * id 不合法时返回 null。
         */
        fun proposalPreviewScript(proposalId: String): String? {
            if (!REVEAL_TARGET.matches(proposalId)) return null
            val request = JsonObject(mapOf("action" to JsonPrimitive("open"), "id" to JsonPrimitive(proposalId)))
            return "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.proposalPreview!=='function')return 'unsupported';" +
                "return e.proposalPreview($request)===true?'shown':'refused'})()"
        }

        /** [proposalPreviewScript] 的结果：true 显示了，false 显示不了（改用独立的 WebView），null 还要再问。 */
        fun proposalPreviewAnswer(result: String?): Boolean? = when (result) {
            "\"shown\"" -> true
            "\"unsupported\"", "\"refused\"" -> false
            else -> null
        }

        const val PPTX_IMPORT_BACK_SCRIPT =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.pptxImport==='function')return e.pptxImport({\"action\":\"back\"})===true;return false})()"

        /** 打开统一「用 AI 生成」面板的脚本（`window.notefableEmbed.aiGenerate`）。id 不合法时返回 null。 */
        fun aiGenerateOpenScript(
            target: AiGenerateTarget = AiGenerateTarget(),
            model: String? = null,
            reasoning: String? = null,
        ): String? {
            val request = linkedMapOf<String, kotlinx.serialization.json.JsonElement>("action" to JsonPrimitive("open"))
            target.openId?.let { id ->
                if (!AI_GENERATE_OPEN_ID.matches(id)) return null
                request["openId"] = JsonPrimitive(id)
            }
            target.groupId?.let { id ->
                if (!REVEAL_TARGET.matches(id)) return null
                request["groupId"] = JsonPrimitive(id)
            }
            target.parentId?.let { id ->
                if (!REVEAL_TARGET.matches(id)) return null
                request["parentId"] = JsonPrimitive(id)
            }
            fun String?.promptText() = this?.trim()?.takeIf { it.isNotEmpty() }?.take(2000)
            val fallback = target.fallback
            if (fallback == null) {
                target.kind?.let { request["kind"] = JsonPrimitive(it.wire) }
                target.prompt.promptText()?.let { request["prompt"] = JsonPrimitive(it) }
                if (target.autoStart) request["autoStart"] = JsonPrimitive(true)
            } else {
                if (target.openId == null) return null
                request["fallback"] = buildJsonObject {
                    fallback.kind?.let { put("kind", JsonPrimitive(it.wire)) }
                    fallback.prompt.promptText()?.let { put("prompt", JsonPrimitive(it)) }
                }
            }
            model?.trim()?.takeIf { it.isNotEmpty() }?.let { request["model"] = JsonPrimitive(it) }
            reasoning?.trim()?.takeIf { it.isNotEmpty() }?.let { request["reasoning"] = JsonPrimitive(it) }
            return "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.aiGenerate!=='function')return 'unsupported';" +
                "return e.aiGenerate(${JsonObject(request)})===true?'open':'rejected'})()"
        }

        const val AI_GENERATE_BACK_SCRIPT =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.aiGenerate==='function')return e.aiGenerate({\"action\":\"back\"})===true;return false})()"

        /** 旧版网页没有这个函数时什么都不做。 */
        const val REFRESH_BACKLINKS_SCRIPT =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.refreshBacklinks==='function')e.refreshBacklinks()})()"

        const val CLOSE_SCRIPT =
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.close==='function')return e.close()===true;return false})()"

        /** 网页的页面缓存（src/lib/persistent-cache.ts）收到它就重新读 cacheScope()。旧版网页不认，什么都不做。 */
        const val CACHE_SCOPE_CHANGED_SCRIPT =
            "(function(){try{window.dispatchEvent(new Event('notefable:cache-scope'))}catch(e){}})()"

        /** 在常驻 WebView 里就地切页的脚本（window.notefableEmbed.openPage）；id 不合法时返回 null。 */
        fun openPageScript(
            id: String,
            reveal: String? = null,
            model: String? = null,
            reasoning: String? = null,
        ): String? {
            if (!REVEAL_TARGET.matches(id)) return null
            val fields = linkedMapOf<String, kotlinx.serialization.json.JsonElement>("id" to JsonPrimitive(id))
            reveal?.takeIf { REVEAL_TARGET.matches(it) }?.let { fields["reveal"] = JsonPrimitive(it) }
            model?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["model"] = JsonPrimitive(it) }
            reasoning?.trim()?.takeIf { it.isNotEmpty() }?.let { fields["reasoning"] = JsonPrimitive(it) }
            return "(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage(${JsonObject(fields)})===true;return false})()"
        }

        /**
         * 让网页先读好接下来可能打开的页面（window.notefableEmbed.prefetch，最多 8 篇）。结果是 `"done"`、`"loading"`（网页还没挂好，
         * 过一会儿再问）或 `"unsupported"`（旧服务端没有先读）。没有合法的 id 时返回 null。
         */
        fun prefetchScript(pages: List<Pair<String, PageKind>>): String? {
            val entries = pages.filter { REVEAL_TARGET.matches(it.first) }.take(8).map { (id, kind) ->
                JsonObject(mapOf("id" to JsonPrimitive(id), "kind" to JsonPrimitive(kind.wire)))
            }
            if (entries.isEmpty()) return null
            return "(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.prefetch!=='function')return 'unsupported';" +
                "e.prefetch(${JsonObject(mapOf("pages" to JsonArray(entries)))});return 'done'})()"
        }

        /** 把移进回收站的页面 id 通知常驻 WebView 清理缓存（window.notefableEmbed.pageTrashed）。 */
        fun pageTrashedScript(ids: Collection<String>): String? {
            val valid = ids.filter { REVEAL_TARGET.matches(it) }
            if (valid.isEmpty()) return null
            return "(function(){var e=window.notefableEmbed;if(e&&typeof e.pageTrashed==='function')return e.pageTrashed(${JsonArray(valid.map(::JsonPrimitive))})===true;return false})()"
        }

        private const val FLUSH_TIMEOUT_MS = 15_000L
    }
}

/** 全屏的向导画面（[SlidesWizardScreen]）挂着常驻 WebView 时的 [NoteEmbedBridge.activeEditor]：不是任何页面的 id。 */
internal const val SLIDES_WIZARD_EDITOR = "#slides-wizard"

/** 全屏的 PowerPoint 导入画面（[PptxImportScreen]）挂着常驻 WebView 时的 [NoteEmbedBridge.activeEditor]。 */
internal const val PPTX_IMPORT_EDITOR = "#pptx-import"

/** 全屏的统一「用 AI 生成」画面（[AiGenerateScreen]）挂着常驻 WebView 时的 [NoteEmbedBridge.activeEditor]。 */
internal const val AI_GENERATE_EDITOR = "#ai-generate"

/** 画布提案预览画面（[ProposalPreviewScreen]）就地借用常驻 WebView 时的 [NoteEmbedBridge.activeEditor]（#310）。 */
internal const val PROPOSAL_PREVIEW_EDITOR = "#proposal-preview"

/** 挂着常驻 WebView 的全屏画面（不是哪个页面的编辑器）：它们的 activeEditor。 */
internal val SCREEN_EDITORS = setOf(SLIDES_WIZARD_EDITOR, PPTX_IMPORT_EDITOR, AI_GENERATE_EDITOR, PROPOSAL_PREVIEW_EDITOR)

/** 常驻 WebView 发来的消息交给谁。 */
internal enum class EmbedRoute { PagesChanged, Wizard, PptxImport, AiGenerate, SlidesJobs, Editor, Drop }

/**
 * [activeEditor] 是 [NoteEmbedBridge.activeEditor]。向导 / 导入 / AI 生成的出现 / 消失和 pagesChanged 在编辑器停靠时也要收；
 * 全屏向导 / 导入 / AI 生成画面只收「打开页面」和上限提示，别的是上一个页面晚到的消息。盖在编辑器上时和编辑器的一样处理。
 * 提案预览画面什么都不收（预览只读，不发编辑器的消息）。
 */
internal fun embedRoute(message: EmbedMessage, activeEditor: String?): EmbedRoute = when {
    message is EmbedMessage.PagesChanged -> EmbedRoute.PagesChanged
    message is EmbedMessage.SlidesWizard -> EmbedRoute.Wizard
    message is EmbedMessage.PptxImport -> EmbedRoute.PptxImport
    message is EmbedMessage.AiGenerate -> EmbedRoute.AiGenerate
    message is EmbedMessage.AiGenerateReady ->
        if (activeEditor == AI_GENERATE_EDITOR || (activeEditor != null && activeEditor !in SCREEN_EDITORS)) EmbedRoute.AiGenerate else EmbedRoute.Drop
    message is EmbedMessage.SlidesJobs -> EmbedRoute.SlidesJobs
    activeEditor == null -> EmbedRoute.Drop
    activeEditor == SLIDES_WIZARD_EDITOR ->
        if (message is EmbedMessage.OpenPage || message is EmbedMessage.UsageLimit || message is EmbedMessage.StorageLimit) EmbedRoute.Wizard else EmbedRoute.Drop
    activeEditor == AI_GENERATE_EDITOR ->
        if (message is EmbedMessage.OpenPage || message is EmbedMessage.UsageLimit || message is EmbedMessage.StorageLimit) EmbedRoute.AiGenerate else EmbedRoute.Drop
    activeEditor == PPTX_IMPORT_EDITOR ->
        if (message is EmbedMessage.OpenPage || message is EmbedMessage.StorageLimit) EmbedRoute.PptxImport else EmbedRoute.Drop
    activeEditor == PROPOSAL_PREVIEW_EDITOR -> EmbedRoute.Drop
    else -> EmbedRoute.Editor
}

private suspend fun WebView.evaluate(script: String): String? = suspendCancellableCoroutine { cont ->
    evaluateJavascript(script) { result -> if (cont.isActive) cont.resume(result) }
}

private const val CLOSE_TOP_DIALOG =
    "(function(){var d=document.querySelectorAll('dialog[open]');if(!d.length)return false;" +
        "d[d.length-1].dispatchEvent(new Event('cancel',{cancelable:true}));return true})()"

// Android 的 CookieManager 由所有 WebView 共用。整组更新时排队，不能让另一轮清空或取消把它留在没有 Cookie 的状态。
private val webCookieLock = Mutex()

private suspend fun syncCookies(baseUrl: String, jar: CookieJar, reuse: () -> Boolean = { false }): String? =
    webCookieLock.withLock {
        val url = baseUrl.toHttpUrl()
        if (reuse()) return@withLock IdentityGate.identityFingerprint(jar, url)
        withContext(NonCancellable) {
            val manager = CookieManager.getInstance()
            manager.setAcceptCookie(true)
            suspendCancellableCoroutine { cont -> manager.removeAllCookies { cont.resume(Unit) } }
            val cookies = jar.loadForRequest(url)
            cookies.forEach { manager.setCookie(baseUrl, it.toString()) }
            manager.flush()
            IdentityGate.identityFingerprint(cookies)
        }
    }

/** 网页的语言代码（en / zh / zh-Hant / ja）：和 App 界面实际用的语言（资源里的 ui_locale）一致。 */
@Composable
private fun embedLanguage(): String = stringResource(R.string.ui_locale)

/**
 * 这次加载的地址要带的检索命中块（[OpenNote.reveal]）：只在编辑器第一次加载（[generation] 是 0）时带，
 * 渲染进程崩溃后重新加载时不再跳过去。已经开着的那一页不重新加载，改走 [NoteEmbedBridge.reveal]。
 */
internal fun loadReveal(open: OpenNote, generation: Int): String? = open.reveal.takeIf { generation == 0 }

/**
 * 整个笔记工作区共用的常驻 /note-embed WebView 宿主：存着服务端确认过的身份时启动就、否则列表读到后在后台提前建好并加载空白的
 * `/note-embed?warm=1`（预热，[prewarm]），
 * 切页或回到列表 / 聊天时保留网页壳和缓存（最多 8 篇），离开笔记时调 `window.notefableEmbed.close()` 卸载编辑器 DOM；
 * 工作区首页显示着时把最近的几篇交给网页先读好（[prefetch]）。
 * 退到后台时保留约 5 分钟宽限期（超时或系统内存压力才释放）；换身份、渲染进程崩溃或宿主销毁时彻底释放 WebView；
 * 前台停靠超过 30 分钟换一个新的（网页发了新版本后不一直用旧的壳）。
 *
 * AI 生成幻灯片的向导（#150）也开在这个 WebView 里：开着页面时盖在编辑器上，没有页面时挂到全屏的 [SlidesWizardScreen]（[showWizard]）。
 * 向导关掉时还有生成没完成的话，空闲时限是 360 秒，退到后台也先不释放（释放了请求就断了）。
 */
@SuppressLint("SetJavaScriptEnabled")
class NoteEmbedHost(
    cacheDir: File,
    private val hostScope: CoroutineScope,
    currentIcon: () -> String?,
    /** 网页页面缓存的分区（[NoteEmbedBridge.cacheScope]）。 */
    private val cacheScope: () -> String = { "" },
    /** 向当前 ViewModel 领取一次启动参数，避免使用重建前的 Compose 快照。 */
    private val takeAiGenerateTarget: (Int) -> AiGenerateTarget? = { null },
    /** App 现在的身份（[IdentityGate.webIdentity]）：WebView 只在身份确定后加载，接着用之前比对加载时同步进去的身份。 */
    private val webIdentity: () -> WebIdentity,
) {
    var onMessage: (String, EmbedMessage) -> Unit = { _, _ -> }
    var onPagesChanged: () -> Unit = {}
    var onDownload: (String) -> Unit = {}
    var onChatLink: (ChatLink) -> Unit = {}
    var onExportFile: (ExportFile?) -> Unit = {}
    var onShowFileChooser: ((ValueCallback<Array<Uri>>, WebChromeClient.FileChooserParams) -> Boolean)? = null
    internal var requestMicrophone: (() -> Unit)? = null
    private var pendingMicrophone: PermissionRequest? = null

    internal fun resolveMicrophone(allow: Boolean) {
        val request = pendingMicrophone ?: return
        pendingMicrophone = null
        if (allow && webView?.context?.canRecordAudio() == true) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else request.deny()
    }

    /** 停着太久被换掉之后调用：界面据此再预热一个新的。 */
    var onIdleDestroyed: () -> Unit = {}
    var excludeEdges: Boolean = false
    /**
     * 向导的消息：`slidesWizard`（出现 / 消失），以及全屏向导画面的 `openPage` 和 `usageLimit`。[editor] 是向导盖着的编辑器
     * （[OpenNote.editor]），全屏画面或停靠中是 null。
     */
    var onSlidesWizard: (editor: String?, EmbedMessage) -> Unit = { _, _ -> }

    /** PowerPoint 导入窗口的消息：`pptxImport`（出现 / 消失），以及全屏导入画面的 `openPage` 和 `storageLimit`。 */
    var onPptxImport: (editor: String?, EmbedMessage) -> Unit = { _, _ -> }

    /** 统一「用 AI 生成」面板的消息：`aiGenerate`（出现 / 消失），以及全屏画面的 `openPage`、`usageLimit` 和 `storageLimit`。 */
    var onAiGenerate: (editor: String?, EmbedMessage) -> Unit = { _, _ -> }

    /** 网页现在显示着向导（按它的 slidesWizard 消息和打开的结果）；WebView 换掉后是 false。 */
    var slidesWizardVisible = false
        private set

    /** 网页现在显示着统一「用 AI 生成」面板；WebView 换掉后是 false。 */
    var aiGenerateVisible = false
        private set

    private var onGenerationPanelOpened: ((EmbedRoute) -> Unit)? = null

    /** 网页现在显示着 PPTX 导入窗口；WebView 换掉后是 false。 */
    var pptxImportVisible = false
        private set

    /** 向导关掉时还有生成没完成。 */
    var slidesWizardBusy = false
        private set

    /** 统一「用 AI 生成」关掉时还有生成没完成。 */
    var aiGenerateBusy = false
        private set

    /** 任意 AI 生成任务仍在后台进行中（延迟释放常驻 WebView）。 */
    val anyAiBusy: Boolean get() = slidesWizardBusy || aiGenerateBusy

    /** 网页正在做幻灯片的笔记（slidesJobs 消息）：笔记"…"的「生成幻灯片」显示生成中。WebView 换掉后清空。 */
    var generatingSlides by mutableStateOf(emptySet<String>())
        private set

    /** 幻灯片放映中（网页发 presentation start / end）：横屏、全屏、屏幕常亮，原生顶栏收起。 */
    var presenting by mutableStateOf(false)
        private set

    /** 页面内查找最近一次的结果（网页的 find 消息）；查找栏只用和输入框里的词对得上的那一条。网页（重新）载入后清掉。 */
    var findResult by mutableStateOf<EmbedMessage.Find?>(null)
        private set

    /**
     * 笔记编辑器现在的编辑状态（网页的 editState 消息）：原生编辑栏（[NoteEditBar]）据此显示。换页、离开、WebView 重新载入或换掉时回到
     * [EditBarState.None]（上一篇晚到的消息在新的一篇 ready 之前本来就不收）。
     */
    var editState by mutableStateOf(EditBarState.None)
        private set

    /** 编辑栏各菜单的内容（网页的 editMenus 消息）和要它时的界面语言；WebView 重新载入或换掉后清空。 */
    private var editMenus by mutableStateOf<EditBarMenus?>(null)
    private var editMenusLang: String? = null

    /** [lang] 这个界面语言下取到的菜单内容；还没取到，或取到的是换语言之前的，是 null。 */
    fun editMenusFor(lang: String): EditBarMenus? = editMenus.takeIf { editMenusLang == lang }

    /** 向网页要编辑栏的菜单内容（回复是 editMenus 消息）。 */
    fun requestEditMenus(lang: String) {
        if (editMenusLang != lang) editMenus = null
        editMenusLang = lang
        bridge.edit(EditCommand.Menus)
    }

    private fun resetEditBar(menus: Boolean = false) {
        editState = EditBarState.None
        if (menus) {
            editMenus = null
            editMenusLang = null
        }
    }

    /** 网页每（重新）载入好一次（ready）加一：查找栏开着时，把输入框里的词再交给网页（载入前发的命令被丢掉了）。 */
    var readyCount by mutableIntStateOf(0)
        private set

    /** 渲染进程崩溃后递增，促使正在显示的编辑页重新挂上新的 WebView 并重新加载。 */
    var generation by mutableIntStateOf(0)
        private set

    var webView: WebView? = null
        private set

    private var loadedForIdentity = false
    /** 这次加载前同步进 WebView 的身份指纹（[syncCookies] 的返回值）：接着用之前和 App 现在的比（[identityCurrent]）。 */
    private var loadedIdentity: String? = null
    /** 同一次打开的 5 分钟内只自动恢复一次真正的崩溃。系统回收不计入，切换页面、停靠或换身份时重置。 */
    private data class RendererExit(val editor: String, val crashAtMs: Long?, val blocked: Boolean)
    private var rendererExit by mutableStateOf<RendererExit?>(null)
    internal val failedEditor: String? get() = rendererExit?.takeIf { it.blocked }?.editor

    internal fun retryEditor(editor: String) {
        if (failedEditor != editor) return
        rendererExit = rendererExit?.copy(blocked = false)
        generation++
    }

    // 用户在崩溃后新建的空白视图上返回。它还没有就绪的页面或保存队列，不等它回复关闭对话框或保存请求。
    // 正常切页、已收到 ready 或已有向导任务的实例照旧先保存。
    internal fun cancelPendingRecovery(editor: String): Boolean {
        if (rendererExit?.editor != editor || bridge.activeEditor != editor || awaitingPageId == null || hasEverResponded) return false
        destroy()
        // 若另一次导航正在进行，返回请求可能被忽略。画面仍在时需重新挂载。
        generation++
        return true
    }

    private fun prepareEditor(editor: String): Boolean {
        if (rendererExit?.editor != editor) rendererExit = null
        return failedEditor == null
    }

    /** 当前活跃笔记的页面 id（用于过滤已切走旧页面的晚到 missing 消息）。 */
    private var currentPageId: String? = null
    /** 这次加载以来在这个 WebView 里打开过的页面：只有它们可能在网页的缓存里，别的页面的更新不用推过去（白板、幻灯片的整页数据很大）。 */
    private val openedPageIds = HashSet<String>()
    /** 正在切往的目标页面 id：在该页的 Ready 到达前，丢弃旧页残留的晚到消息，避免串到新页上。 */
    private var awaitingPageId: String? = null
    private var idleJob: Job? = null
    private var loadJob: Job? = null
    private var prefetchJob: Job? = null
    private val poolPolicy = NoteEmbedPoolPolicy()
    private var showEpoch = 0

    val bridge: NoteEmbedBridge = NoteEmbedBridge(
        currentIcon = currentIcon,
        currentCacheScope = cacheScope,
        exports = ExportFileAssembler(File(cacheDir, ExportFileAssembler.DIR_NAME)),
        onExportFile = { file -> onExportFile(file) },
    ) { message ->
        when (embedRoute(message, bridge.activeEditor)) {
            EmbedRoute.PagesChanged -> {
                if (webView != null) onPagesChanged()
                return@NoteEmbedBridge
            }
            EmbedRoute.Wizard -> {
                if (webView != null) receiveWizard(message)
                return@NoteEmbedBridge
            }
            EmbedRoute.PptxImport -> {
                if (webView != null) receivePptxImport(message)
                return@NoteEmbedBridge
            }
            EmbedRoute.AiGenerate -> {
                if (webView != null) receiveAiGenerate(message)
                return@NoteEmbedBridge
            }
            EmbedRoute.SlidesJobs -> {
                if (webView != null) generatingSlides = (message as EmbedMessage.SlidesJobs).pageIds
                return@NoteEmbedBridge
            }
            EmbedRoute.Drop -> return@NoteEmbedBridge
            EmbedRoute.Editor -> Unit
        }
        val editor = bridge.activeEditor ?: return@NoteEmbedBridge
        val expected = awaitingPageId
        if (expected != null) {
            when (message) {
                is EmbedMessage.Ready -> {
                    if (message.id != expected) return@NoteEmbedBridge
                    awaitingPageId = null
                    currentPageId = message.id
                }
                is EmbedMessage.Missing -> {
                    if (message.id != null && message.id != expected) return@NoteEmbedBridge
                    awaitingPageId = null
                }
                else -> return@NoteEmbedBridge
            }
        } else {
            when (message) {
                // 冲突后"另存为新笔记"：开着的换成了副本，它也在网页的缓存里。
                is EmbedMessage.Ready -> {
                    currentPageId = message.id
                    openedPageIds += message.id
                }
                is EmbedMessage.Missing -> {
                    val current = currentPageId
                    if (message.id != null && current != null && message.id != current) return@NoteEmbedBridge
                }
                else -> Unit
            }
        }
        if (message is EmbedMessage.Ready) {
            hasEverResponded = true
            bridge.acceptingFiles = true
        }
        if (message is EmbedMessage.Presentation) presenting = message.state != "end"
        // 网页（重新）载入后不在放映：渲染进程崩溃后重载时收不到 end，这里清掉（否则一直横屏、没有顶栏，返回键也离不开）。
        if (message is EmbedMessage.Ready) {
            presenting = false
            findResult = null
            readyCount++
        }
        if (message is EmbedMessage.BlockDrag) {
            when (message.state) {
                "start" -> webView?.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
                "move" -> webView?.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
            }
        }
        if (message is EmbedMessage.Find) findResult = message
        // 编辑栏的状态和菜单只在这里收下，不往外转。
        if (message is EmbedMessage.EditState) {
            editState = message.state
            return@NoteEmbedBridge
        }
        if (message is EmbedMessage.EditMenus) {
            editMenus = message.menus
            return@NoteEmbedBridge
        }
        onMessage(editor, message)
    }

    private fun receiveWizard(message: EmbedMessage) {
        if (message is EmbedMessage.SlidesWizard) {
            hasEverResponded = true
            slidesWizardVisible = message.open
            if (message.open) {
                slidesWizardBusy = false
                onGenerationPanelOpened?.invoke(EmbedRoute.Wizard)
            } else {
                slidesWizardBusy = message.busy
                // 停靠中才到的（离开页面时网页收起向导）：按现在的时限重新计时。
                if (isParked && webView != null) scheduleIdle()
            }
        }
        onSlidesWizard(bridge.activeEditor?.takeIf { it !in SCREEN_EDITORS }, message)
    }

    private fun receivePptxImport(message: EmbedMessage) {
        if (message is EmbedMessage.PptxImport) {
            hasEverResponded = true
            pptxImportVisible = message.open
        }
        onPptxImport(bridge.activeEditor?.takeIf { it !in SCREEN_EDITORS }, message)
    }

    private fun receiveAiGenerate(message: EmbedMessage) {
        if (message is EmbedMessage.AiGenerate) {
            hasEverResponded = true
            aiGenerateVisible = message.open
            if (message.open) {
                aiGenerateBusy = false
                onGenerationPanelOpened?.invoke(EmbedRoute.AiGenerate)
            } else {
                aiGenerateBusy = message.busy
                if (isParked && webView != null) scheduleIdle()
            }
        }
        onAiGenerate(bridge.activeEditor?.takeIf { it !in SCREEN_EDITORS }, message)
    }

    /** 这次加载的网页是否真的回应过（ready / slidesWizard / openSlidesWizard 成功）：离线或加载失败停在错误页时为 false。 */
    private var hasEverResponded = false

    /** 当前这次整页加载失败了（没有网络、服务器错误页）。这样的 WebView 离开编辑页时不留作热缓存。 */
    private var loadFailed = false

    private fun onMainFrameLoadFailed(view: WebView) {
        if (webView !== view) return
        if (isParked) {
            view.post { if (webView === view && isParked) destroy() }
        } else {
            loadFailed = true
        }
    }

    /**
     * 编辑页已经把 WebView 挂上（[attachWebView]）还没离开（[park]）。挂上到 [show] 之间 activeEditor 还是 null，
     * 这时不能当成"停着"被空闲计时、内存紧张或退到后台销毁（否则画面上挂的是已销毁的 WebView，一直空白）。
     */
    private var mounted = false

    /** 第几次挂上（[attachWebView]）：全屏向导画面离开时据此知道 WebView 是不是已经被别处接走。 */
    var mountCount = 0
        private set

    /** 当前没有笔记显示（停在列表或聊天，WebView 只保留热缓存）。 */
    val isParked: Boolean get() = bridge.activeEditor == null && !mounted

    fun endPresentationLocally() {
        presenting = false
    }

    /** 确保单实例 WebView 存在（不从现有父视图摘除，供同屏切页使用）。 */
    fun ensureWebView(context: Context, baseUrl: String, webBackground: Int): WebView {
        webView?.let { existing ->
            existing.setBackgroundColor(webBackground)
            return existing
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        return WebView(context).apply {
            layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            setBackgroundColor(webBackground)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportMultipleWindows(false)
            attachBridge(bridge)
            // 网页按下载处理的响应（Content-Disposition: attachment）：本站的笔记文件由 App 下载，其它交给系统。
            setDownloadListener { url, _, _, _, _ ->
                if (NoteFileLinks.isNoteFile(url, baseUrl)) onDownload(url)
                else try {
                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                } catch (_: ActivityNotFoundException) { }
            }
            webViewClient = object : WebViewClient() {
                // 只在 WebView 里打开本站的 /note-embed；本站的笔记文件由 App 带着 Cookie 下载
                // （系统浏览器没有 App 的 Cookie，只会拿到 404）；其它链接（笔记里的网址等）交给系统浏览器。
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val target = request.url
                    if (NoteFileLinks.isNoteFile(target.toString(), baseUrl)) {
                        onDownload(target.toString())
                        return true
                    }
                    val base = Uri.parse(baseUrl)
                    val sameSite = target.scheme == base.scheme && target.host == base.host && target.port == base.port
                    if (sameSite && target.path.orEmpty().contains("/note-embed")) return false
                    // 本站的聊天链接（保存的回答里写的 /?chat=…&message=…）：在 App 里打开，不交给浏览器。
                    ChatLink.parse(target.toString(), baseUrl)?.let { link ->
                        onChatLink(link)
                        return true
                    }
                    try {
                        context.startActivity(Intent(Intent.ACTION_VIEW, target))
                    } catch (_: ActivityNotFoundException) { }
                    return true
                }

                override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                    if (webView === view) {
                        loadFailed = false
                        // 网页重新载入：编辑器没了，菜单内容也要重新取。
                        resetEditBar(menus = true)
                    }
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    if (webView === view) debugLog("pageFinished parked=$isParked")
                }

                // 网页没加载成（没有网络，或服务器回了错误页）。停着（预热）的时候：丢掉这个 WebView，下次预热或打开页面时
                // 重新加载（回调里不直接销毁 WebView，排到后面做）。开着页面或向导时留在原地，只记下来，离开时不再留着它（park）。
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) onMainFrameLoadFailed(view)
                }

                override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                    if (request.isForMainFrame) onMainFrameLoadFailed(view)
                }

                // 渲染进程被系统杀掉或崩溃：不处理的话整个 App 会跟着退出。正在看笔记就换新的重载；
                // 停靠中则销毁：系统回收（didCrash=false）不计入防循环保护、正常再预热；真正崩溃按 5 分钟防循环保护处理。
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    rendererGone(view, detail.didCrash())
                    return true
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    val launch = requestMicrophone
                    if (launch == null || pendingMicrophone != null ||
                        request.resources.singleOrNull() != PermissionRequest.RESOURCE_AUDIO_CAPTURE ||
                        !trustedVoiceOrigin(request.origin.toString(), baseUrl)
                    ) {
                        request.deny()
                        return
                    }
                    pendingMicrophone = request
                    if (context.canRecordAudio()) resolveMicrophone(true) else launch()
                }

                override fun onPermissionRequestCanceled(request: PermissionRequest) {
                    if (pendingMicrophone === request) pendingMicrophone = null
                }

                // 图片 / 文件块的"上传"：用系统文件选择器。
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    val handler = onShowFileChooser ?: return false
                    return handler(callback, params)
                }
            }
            addOnLayoutChangeListener(drawingEdgeListener { excludeEdges })
            bridge.webView = this
            this@NoteEmbedHost.webView = this
        }
    }

    // 在宿主上清理整个实例。WebView.apply 里的 destroy() 只会销毁视图，留下可复用标记、等待中的任务和桥。
    private fun rendererGone(view: WebView, didCrash: Boolean) {
        if (webView !== view) return
        val editor = bridge.activeEditor
        val parked = isParked
        val now = SystemClock.elapsedRealtime()
        val rewarm = parked && poolPolicy.onParkedProcessTerminated(now, didCrash)
        val last = rendererExit?.takeIf { it.editor == editor }?.crashAtMs
        val repeated = didCrash && last != null && now - last < poolPolicy.parkedCrashLoopWindowMs
        debugLog("onRenderProcessGone didCrash=$didCrash wasEditor=$editor wasParked=$parked shouldRewarm=$rewarm repeated=$repeated")
        destroy(rendererGone = true)
        if (parked) {
            if (rewarm) onIdleDestroyed()
            return
        }
        if (editor != null) {
            rendererExit = RendererExit(editor, if (didCrash) now else last, repeated)
            if (editor !in SCREEN_EDITORS) {
                onMessage(editor, EmbedMessage.Drawing(false))
                onMessage(editor, EmbedMessage.BlockDrag("end"))
            }
        }
        // 保持 mounted，避免后台预热抢先加载空壳。刚挂上、尚未 show 的视图也必须换掉。
        generation++
    }

    /** 调试版的计时日志（`adb logcat -s NoteEmbedWarmup`）：带上进程启动以来的毫秒数，用来量启动到编辑器预热好、打开面板要多久。 */
    private fun debugLog(message: String) {
        if (BuildConfig.DEBUG) Log.d(LOG_TAG, "+${SystemClock.elapsedRealtime() - android.os.Process.getStartElapsedRealtime()}ms $message")
    }

    /** 这个 WebView 加载时同步进去的身份和 App 现在的一致，可以接着用（[NoteEmbedIdentity.canReuse]）。 */
    private fun identityCurrent(): Boolean = NoteEmbedIdentity.canReuse(loadedIdentity, webIdentity())

    /**
     * 冷加载前把 App 的 Cookie 换进 WebView，返回同步进去的身份指纹。身份还没确定（新装还没收到第一个响应、登录 / 退出刚发生）时
     * 先等它确定（最多 10 秒，之后照旧加载）：否则 WebView 带着没有身份或旧身份的 Cookie 加载，网页的请求会被服务端发一个别的身份。
     */
    private suspend fun syncForLoad(baseUrl: String, cookieJar: CookieJar, reuse: () -> Boolean = { false }): String? {
        if (NoteEmbedIdentity.mustWaitBeforeLoad(webIdentity())) {
            val started = SystemClock.elapsedRealtime()
            withTimeoutOrNull(NoteEmbedIdentity.IDENTITY_WAIT_MS) {
                while (NoteEmbedIdentity.mustWaitBeforeLoad(webIdentity())) delay(NoteEmbedIdentity.IDENTITY_POLL_MS)
            }
            debugLog("cold load waited ${SystemClock.elapsedRealtime() - started}ms for identity")
        }
        return syncCookies(baseUrl, cookieJar, reuse)
    }

    /** 独立预览也用同一份 Cookie。常驻编辑器已同步过当前身份时，不能打断它的保存或后台生成。 */
    suspend fun preparePreviewCookies(baseUrl: String, cookieJar: CookieJar) {
        syncForLoad(baseUrl, cookieJar) {
            NoteEmbedIdentity.canShareWithPreview(loadedForIdentity, loadedIdentity, webIdentity())
        }
    }

    /**
     * 预热：还没有 WebView、也没有画面在用时提前建一个，带上 Cookie 在后台加载 [embedUrl]（空白的 `/note-embed?warm=1`：
     * 网页壳、JS 和笔记编辑器先到位），之后第一次打开页面直接走 `openPage`，不用从头加载。
     * 身份还没确定、或还没有设备 Cookie 时不做（WebView 会被发一个别的匿名身份，[NoteEmbedIdentity.canPrewarm]）。
     */
    fun prewarm(
        context: Context,
        theme: String,
        webBackground: Int,
        embedUrl: String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        if (webView != null || !isParked) return
        val now = SystemClock.elapsedRealtime()
        if (!poolPolicy.canPrewarmAt(now)) {
            debugLog("prewarm skipped: blocked or background")
            return
        }
        // 内存小的设备不提前占一个渲染进程，照旧在第一次打开页面时才创建。
        if ((context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager)?.isLowRamDevice == true) return
        if (!NoteEmbedIdentity.canPrewarm(webIdentity())) return
        val epoch = ++showEpoch
        bridge.currentTheme = theme
        ensureWebView(context, baseUrl, webBackground)
        poolPolicy.onParked(now)
        debugLog("prewarm start")
        loadJob?.cancel()
        loadJob = hostScope.launch {
            val synced = syncCookies(baseUrl, cookieJar)
            if (epoch != showEpoch || !isParked) return@launch
            val target = webView ?: return@launch
            loadedForIdentity = true
            loadedIdentity = synced
            debugLog("prewarm loadUrl warm=1")
            target.loadUrl(embedUrl)
            scheduleIdle()
        }
    }

    /**
     * 停着的时候让网页先读好 [pages]（最多 8 篇）：预热的网页还没挂好、编辑页还没离开时每 500 毫秒再看一次（最多 30 秒）；
     * 打开了页面（[show] 会取消）、换了 WebView 或旧服务端没有先读就停。
     */
    fun prefetch(pages: List<Pair<String, PageKind>>) {
        prefetchJob?.cancel()
        prefetchJob = null
        val script = NoteEmbedBridge.prefetchScript(pages) ?: return
        val view = webView ?: return
        prefetchJob = hostScope.launch {
            repeat(PREFETCH_ATTEMPTS) {
                if (webView !== view) return@launch
                if (isParked && loadedForIdentity) {
                    // 加载时同步进去的身份和现在的不一样：不让网页带着旧身份的 Cookie 去读页面。
                    if (!identityCurrent()) return@launch
                    when (withTimeoutOrNull(WIZARD_ASK_TIMEOUT_MS) { view.evaluate(script) }) {
                        "\"done\"" -> {
                            // 先读好的页面在网页的缓存里：别处改了它（聊天提案、侧栏换图标）也要推过去，让缓存作废。
                            if (webView === view) openedPageIds += pages.map { it.first }
                            return@launch
                        }
                        "\"unsupported\"" -> return@launch
                        else -> Unit
                    }
                }
                delay(PREFETCH_POLL_MS)
            }
        }
    }

    /** App 退到后台（`ON_STOP`）：不立即销毁停靠中的热 WebView，改记下时间戳并按约 5 分钟宽限期回收；有打开的编辑页或后台 AI 生成时不销毁。 */
    fun onBackground() {
        val now = SystemClock.elapsedRealtime()
        poolPolicy.onBackground(now)
        debugLog("onBackground parked=$isParked hasWebView=${webView != null} anyAiBusy=$anyAiBusy")
        if (isParked && webView != null) {
            scheduleIdle()
        }
    }

    /** App 回到前台（`ON_START`）：取消后台宽限倒计时；若在后台已超过宽限期或停靠累计超 30 分钟（含进程被冻结期间），立刻释放并按策略决定是否触发再预热；延迟内存压力释放时重设冷却期且不立即再预热。 */
    fun onForeground() {
        val now = SystemClock.elapsedRealtime()
        idleJob?.cancel()
        idleJob = null
        when (poolPolicy.onForeground(now, isParked = isParked, hasWebView = webView != null, anyAiBusy = anyAiBusy)) {
            NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyAndRewarm -> {
                debugLog("onForeground expired -> destroy + rewarm")
                destroy()
                onIdleDestroyed()
                return
            }
            NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyWithoutRewarm -> {
                debugLog("onForeground deferred release -> destroy (no rewarm)")
                destroy()
                return
            }
            NoteEmbedPoolPolicy.ParkedReleaseAction.Keep -> Unit
        }
        debugLog("onForeground kept parked=$isParked loaded=$loadedForIdentity hasWebView=${webView != null} anyAiBusy=$anyAiBusy")
        if (isParked && webView != null) {
            scheduleIdle()
        }
    }

    /** 系统内存压力：停着的 WebView 立刻释放（有后台 AI 生成时等结束后立刻释放），并且这之后的一段时间不再预热（要用时照旧按需创建）。 */
    fun releaseForMemoryPressure(reason: String = "pressure") {
        val now = SystemClock.elapsedRealtime()
        val shouldDestroy = poolPolicy.onMemoryPressure(now, isParked = isParked, hasWebView = webView != null, anyAiBusy = anyAiBusy)
        debugLog("releaseForMemoryPressure reason=$reason parked=$isParked hasWebView=${webView != null} anyAiBusy=$anyAiBusy destroy=$shouldDestroy")
        if (shouldDestroy) {
            destroy()
        }
    }

    /** 给新挂上的 AndroidView 返回单实例 WebView（若还挂在旧容器上先摘除）。 */
    fun attachWebView(context: Context, baseUrl: String, webBackground: Int): WebView {
        idleJob?.cancel()
        idleJob = null
        poolPolicy.onActivated()
        mounted = true
        mountCount++
        val view = ensureWebView(context, baseUrl, webBackground)
        (view.parent as? ViewGroup)?.removeView(view)
        return view
    }

    /** 打开或切到 [open]：已加载过同一身份的 /note-embed 时优先走 `openPage` 就地切页，失败则重建干净 WebView 回退整页加载。 */
    fun show(
        context: Context,
        open: OpenNote,
        lang: String,
        theme: String,
        webBackground: Int,
        appIcon: String?,
        model: String?,
        reasoning: String?,
        embedUrl: (lang: String, theme: String, reveal: String?) -> String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        if (!prepareEditor(open.editor)) return
        idleJob?.cancel()
        idleJob = null
        loadJob?.cancel()
        loadJob = null
        prefetchJob?.cancel()
        prefetchJob = null
        // 挂上之后、这里之前 WebView 被销毁了（换身份等）：画面上的是旧的，换一个新的重新挂上再来（generation 变了会再调 show）。
        if (webView == null && mounted) {
            generation++
            return
        }
        // 加载时同步进去的身份和 App 现在的不一样：不接着用，换一个新的 WebView（generation 变了会再调 show，走整页加载、带上现在的 Cookie）。
        if (loadedForIdentity && !identityCurrent()) {
            debugLog("show identity changed -> fresh WebView page=${open.id}")
            destroy()
            bridge.activeEditor = open.editor
            currentPageId = open.id
            awaitingPageId = open.id
            generation++
            return
        }
        val epoch = ++showEpoch
        // 恢复当前编辑器不重复跳到检索命中的位置。离开后重新打开同一篇照常跳过去。
        val useReveal = open.reveal.takeIf { rendererExit == null }
        presenting = false
        resetEditBar()
        bridge.discardExports()
        currentPageId = open.id
        awaitingPageId = open.id
        openedPageIds += open.id
        bridge.activeEditor = open.editor
        bridge.currentTheme = theme
        val view = ensureWebView(context, baseUrl, webBackground)
        view.setBackgroundColor(webBackground)
        if (loadedForIdentity) {
            debugLog("show openPage (warm reuse) page=${open.id}")
            bridge.pushTheme(theme)
            bridge.pushLanguage(lang)
            bridge.pushAppIcon(appIcon)
            val script = NoteEmbedBridge.openPageScript(open.id, useReveal, model, reasoning)
            loadJob = hostScope.launch {
                val handled = script != null && openWarm(view, script)
                // ready 可能先于脚本回调到达。页面已有保存队列，不能再因回调超时而销毁。
                if (epoch != showEpoch || bridge.activeEditor != open.editor || awaitingPageId != open.id) return@launch
                if (!handled || !identityCurrent()) {
                    // 旧版服务端不支持 openPage 或网页一直没挂好：销毁旧 WebView 并递增 generation，
                    // 用全新 WebView 整页加载，避免上一篇笔记留在 WebView 的后退栈里（canGoBack）。
                    destroy()
                    bridge.activeEditor = open.editor
                    currentPageId = open.id
                    awaitingPageId = open.id
                    generation++
                }
            }
        } else {
            debugLog("show loadFresh (cold) page=${open.id}")
            loadFresh(epoch, open, lang, theme, useReveal, embedUrl, baseUrl, cookieJar)
        }
    }

    /** 预热交接的 3 秒包括脚本本身。渲染进程失联时 evaluateJavascript 可能永远不回调。 */
    private suspend fun openWarm(view: WebView, script: String): Boolean =
        withTimeoutOrNull(WARM_OPEN_TIMEOUT_MS) {
            if (!identityCurrent()) return@withTimeoutOrNull false
            var handled = view.evaluate(script) == "true"
            // 已经回应过却不支持 openPage 的是旧版服务端，不等。
            while (!handled && !hasEverResponded && identityCurrent()) {
                val mounted = view.evaluate(EMBED_MOUNTED_SCRIPT) == "true"
                if (!mounted) delay(WARM_OPEN_POLL_MS)
                if (hasEverResponded || !identityCurrent()) break
                handled = view.evaluate(script) == "true"
                if (mounted) break
            }
            handled
        } ?: false

    private fun loadFresh(
        epoch: Int,
        open: OpenNote,
        lang: String,
        theme: String,
        reveal: String?,
        embedUrl: (lang: String, theme: String, reveal: String?) -> String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        loadJob?.cancel()
        loadJob = hostScope.launch {
            val synced = syncForLoad(baseUrl, cookieJar)
            if (epoch != showEpoch || bridge.activeEditor != open.editor) return@launch
            val view = webView ?: return@launch
            loadedForIdentity = true
            loadedIdentity = synced
            view.loadUrl(embedUrl(lang, theme, reveal))
        }
    }

    /**
     * 全屏向导画面挂上常驻 WebView（[attachWebView]）之后：没加载过时带上 Cookie 加载 [embedUrl]（空白的编辑器），
     * 加载过的直接用（不重新加载）。打开向导另由 [openSlidesWizard] 做。
     */
    fun showWizard(
        context: Context,
        theme: String,
        lang: String,
        webBackground: Int,
        appIcon: String?,
        embedUrl: String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        if (!prepareEditor(SLIDES_WIZARD_EDITOR)) return
        idleJob?.cancel()
        idleJob = null
        loadJob?.cancel()
        loadJob = null
        // 和 [show] 一样：挂上之后 WebView 被销毁了就换一个新的重新挂上。
        if (webView == null && mounted) {
            generation++
            return
        }
        val epoch = ++showEpoch
        presenting = false
        resetEditBar()
        bridge.discardExports()
        currentPageId = null
        awaitingPageId = null
        // 加载时同步进去的身份和 App 现在的不一样：换一个新的 WebView（generation 变了画面会重新挂上、再调这里）。
        if (loadedForIdentity && !identityCurrent()) {
            destroy()
            generation++
            return
        }
        bridge.activeEditor = SLIDES_WIZARD_EDITOR
        bridge.currentTheme = theme
        val view = ensureWebView(context, baseUrl, webBackground)
        view.setBackgroundColor(webBackground)
        if (loadedForIdentity) {
            bridge.pushTheme(theme)
            bridge.pushLanguage(lang)
            bridge.pushAppIcon(appIcon)
            return
        }
        loadJob = hostScope.launch {
            val synced = syncForLoad(baseUrl, cookieJar)
            if (epoch != showEpoch || bridge.activeEditor != SLIDES_WIZARD_EDITOR) return@launch
            val target = webView ?: return@launch
            loadedForIdentity = true
            loadedIdentity = synced
            target.loadUrl(embedUrl)
        }
    }

    // 只轮询网页是否挂好，不能轮询打开指令。脚本可能已经触发生成，但回调迟到或丢失，此时也接受网页的 open 消息。
    private suspend fun openGenerationPanel(route: EmbedRoute, script: () -> String?): Boolean {
        if (failedEditor != null) return false
        val view = webView ?: throw CancellationException("WebView detached")
        val opened = withTimeoutOrNull(WIZARD_OPEN_TIMEOUT_MS) {
            while (webView === view) {
                val mounted = withTimeoutOrNull(WIZARD_ASK_TIMEOUT_MS) { view.evaluate(EMBED_MOUNTED_SCRIPT) }
                if (mounted == "true") break
                delay(WIZARD_POLL_MS)
            }
            if (webView !== view) return@withTimeoutOrNull false
            val command = script() ?: return@withTimeoutOrNull false
            val reply = CompletableDeferred<Boolean>()
            val onOpen: (EmbedRoute) -> Unit = { if (it == route) reply.complete(true) }
            onGenerationPanelOpened = onOpen
            try {
                view.evaluateJavascript(command) { result -> NoteEmbedBridge.slidesWizardAnswer(result)?.let(reply::complete) }
                reply.await()
            } finally {
                if (onGenerationPanelOpened === onOpen) onGenerationPanelOpened = null
            }
        } ?: false
        // 旧视图的结果不能更新新宿主，也不能让旧的失败处理关掉正在恢复的面板。
        if (webView !== view) throw CancellationException("WebView replaced")
        if (opened) hasEverResponded = true
        return opened
    }

    suspend fun openSlidesWizard(script: String): Boolean {
        val started = SystemClock.elapsedRealtime()
        val opened = openGenerationPanel(EmbedRoute.Wizard) { script }
        if (opened) slidesWizardVisible = true
        debugLog("openSlidesWizard opened=$opened after ${SystemClock.elapsedRealtime() - started}ms")
        return opened
    }

    /** 全屏向导画面离开（[mount] 是它挂上时的 [mountCount]）。之后编辑页又挂上过的话，WebView 归编辑页，什么都不做。 */
    fun parkWizard(mount: Int) {
        if (mount == mountCount) park()
    }

    /** 全屏向导打不开（页面没加载成、旧服务端）：丢掉这个 WebView，下次重新加载。 */
    fun discardWizard() {
        if (bridge.activeEditor == SLIDES_WIZARD_EDITOR) destroy()
    }

    /** 网页还没出现向导就被用户关闭：如果这个 WebView 从未成功打开过页面或向导（比如离线加载失败），直接丢掉避免停靠坏页面。 */
    fun discardWizardIfUnready() {
        if (bridge.activeEditor == SLIDES_WIZARD_EDITOR && !hasEverResponded) destroy()
    }

    /**
     * 全屏 PowerPoint 导入画面挂上常驻 WebView 之后：没加载过时带上 Cookie 加载空白编辑器（[embedUrl]），
     * 加载过的直接用。打开导入窗口另由 [openPptxImport] 做。
     */
    fun showPptxImport(
        context: Context,
        theme: String,
        lang: String,
        webBackground: Int,
        appIcon: String?,
        embedUrl: String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        if (!prepareEditor(PPTX_IMPORT_EDITOR)) return
        idleJob?.cancel()
        idleJob = null
        loadJob?.cancel()
        loadJob = null
        if (webView == null && mounted) {
            generation++
            return
        }
        val epoch = ++showEpoch
        presenting = false
        resetEditBar()
        bridge.discardExports()
        currentPageId = null
        awaitingPageId = null
        // 加载时同步进去的身份和 App 现在的不一样：换一个新的 WebView（generation 变了画面会重新挂上、再调这里）。
        if (loadedForIdentity && !identityCurrent()) {
            destroy()
            generation++
            return
        }
        bridge.activeEditor = PPTX_IMPORT_EDITOR
        bridge.currentTheme = theme
        val view = ensureWebView(context, baseUrl, webBackground)
        view.setBackgroundColor(webBackground)
        if (loadedForIdentity) {
            bridge.pushTheme(theme)
            bridge.pushLanguage(lang)
            bridge.pushAppIcon(appIcon)
            return
        }
        loadJob = hostScope.launch {
            val synced = syncForLoad(baseUrl, cookieJar)
            if (epoch != showEpoch || bridge.activeEditor != PPTX_IMPORT_EDITOR) return@launch
            val target = webView ?: return@launch
            loadedForIdentity = true
            loadedIdentity = synced
            target.loadUrl(embedUrl)
        }
    }

    /** 用 [script]（[NoteEmbedBridge.pptxImportOpenScript]）打开 PowerPoint 导入窗口。 */
    suspend fun openPptxImport(script: String): Boolean {
        if (failedEditor != null) return false
        val started = SystemClock.elapsedRealtime()
        val opened = withTimeoutOrNull(WIZARD_OPEN_TIMEOUT_MS) {
            var answer: Boolean? = null
            while (answer == null) {
                val result = webView?.let { view -> withTimeoutOrNull(WIZARD_ASK_TIMEOUT_MS) { view.evaluate(script) } }
                answer = NoteEmbedBridge.slidesWizardAnswer(result)
                if (answer == null) delay(WIZARD_POLL_MS)
            }
            answer
        } ?: false
        if (opened) {
            hasEverResponded = true
            pptxImportVisible = true
        }
        debugLog("openPptxImport opened=$opened after ${SystemClock.elapsedRealtime() - started}ms")
        return opened
    }

    /** 全屏导入画面离开：之后编辑页又挂上过的话，WebView 归编辑页，什么都不做。 */
    fun parkPptxImport(mount: Int) {
        if (mount == mountCount) park()
    }

    /** 全屏导入画面打不开（页面没加载成、旧服务端）：丢掉这个 WebView，下次重新加载。 */
    fun discardPptxImport() {
        if (bridge.activeEditor == PPTX_IMPORT_EDITOR) destroy()
    }

    /** 网页还没出现导入窗口就被用户关闭：从未成功响应过时直接丢掉避免停靠坏页面。 */
    fun discardPptxImportIfUnready() {
        if (bridge.activeEditor == PPTX_IMPORT_EDITOR && !hasEverResponded) destroy()
    }

    fun showAiGenerate(
        context: Context,
        theme: String,
        lang: String,
        webBackground: Int,
        appIcon: String?,
        embedUrl: String,
        baseUrl: String,
        cookieJar: CookieJar,
    ) {
        if (!prepareEditor(AI_GENERATE_EDITOR)) return
        idleJob?.cancel()
        idleJob = null
        loadJob?.cancel()
        loadJob = null
        if (webView == null && mounted) {
            generation++
            return
        }
        val epoch = ++showEpoch
        presenting = false
        resetEditBar()
        bridge.discardExports()
        currentPageId = null
        awaitingPageId = null
        // 加载时同步进去的身份和 App 现在的不一样：换一个新的 WebView（generation 变了画面会重新挂上、再调这里）。
        if (loadedForIdentity && !identityCurrent()) {
            destroy()
            generation++
            return
        }
        bridge.activeEditor = AI_GENERATE_EDITOR
        bridge.currentTheme = theme
        val view = ensureWebView(context, baseUrl, webBackground)
        view.setBackgroundColor(webBackground)
        if (loadedForIdentity) {
            bridge.pushTheme(theme)
            bridge.pushLanguage(lang)
            bridge.pushAppIcon(appIcon)
            return
        }
        loadJob = hostScope.launch {
            val synced = syncForLoad(baseUrl, cookieJar)
            if (epoch != showEpoch || bridge.activeEditor != AI_GENERATE_EDITOR) return@launch
            val target = webView ?: return@launch
            loadedForIdentity = true
            loadedIdentity = synced
            target.loadUrl(embedUrl)
        }
    }

    suspend fun openAiGenerate(request: Int, model: String?, reasoning: String?): Boolean {
        val started = SystemClock.elapsedRealtime()
        val opened = openGenerationPanel(EmbedRoute.AiGenerate) {
            val target = takeAiGenerateTarget(request) ?: throw CancellationException("AI generation dismissed")
            // 等待桥挂载期间，当前 Cookie 可能已经与这个 WebView 的加载身份不同。
            if (!loadedForIdentity || !identityCurrent()) return@openGenerationPanel null
            NoteEmbedBridge.aiGenerateOpenScript(target, model, reasoning)
        }
        if (opened) aiGenerateVisible = true
        debugLog("openAiGenerate opened=$opened after ${SystemClock.elapsedRealtime() - started}ms")
        return opened
    }

    fun parkAiGenerate(mount: Int) {
        if (mount == mountCount) park()
    }

    fun discardAiGenerate() {
        if (bridge.activeEditor == AI_GENERATE_EDITOR) destroy()
    }

    fun discardAiGenerateIfUnready() {
        if (bridge.activeEditor == AI_GENERATE_EDITOR && !hasEverResponded) destroy()
    }

    /**
     * 画布提案的改前・改后预览能不能就地借用常驻 WebView（#310）：只在它停着（没有编辑页、向导、导入、AI 生成挂着或显示着）、
     * 这次加载没出错、没有后台 AI 生成、加载时的身份和现在一致时借。借不了就用独立的 WebView（`?proposal=`）。
     * 借用绝不重新加载或切走它：网页只在空白的停靠画面上叠一层预览，离开时 [park] 收起。
     */
    fun canBorrowForProposalPreview(): Boolean =
        webView != null && isParked && loadedForIdentity && !loadFailed && !anyAiBusy &&
            !slidesWizardVisible && !aiGenerateVisible && !pptxImportVisible && identityCurrent()

    /** 预览画面挂上常驻 WebView（[attachWebView]）之后：标成预览在用（网页的消息都不收），主题和语言由画面推。 */
    fun showProposalPreview(theme: String, webBackground: Int) {
        idleJob?.cancel()
        idleJob = null
        loadJob?.cancel()
        loadJob = null
        prefetchJob?.cancel()
        prefetchJob = null
        showEpoch++
        rendererExit = null
        presenting = false
        resetEditBar()
        bridge.discardExports()
        currentPageId = null
        awaitingPageId = null
        bridge.activeEditor = PROPOSAL_PREVIEW_EDITOR
        bridge.currentTheme = theme
        webView?.setBackgroundColor(webBackground)
    }

    /**
     * 让网页就地显示提案 [proposalId]：预热的网页壳还在加载时 window.notefableEmbed 还没有，每 50 毫秒问一次，最多 20 秒。
     * 显示了返回 true；旧服务端没有 proposalPreview、网页不肯（开着页面或面板）、加载失败、WebView 被换掉或超时返回 false（改用独立的 WebView）。
     */
    suspend fun openProposalPreview(proposalId: String): Boolean {
        val script = NoteEmbedBridge.proposalPreviewScript(proposalId) ?: return false
        val view = webView ?: return false
        val started = SystemClock.elapsedRealtime()
        val shown = withTimeoutOrNull(WIZARD_OPEN_TIMEOUT_MS) {
            var answer: Boolean? = null
            while (answer == null) {
                // 借之前 WebView 被换掉了（新建的还没加载，等不出来）、加载失败、或被别处接走：改用独立的 WebView。
                if (webView !== view || !loadedForIdentity || loadFailed || !identityCurrent() || bridge.activeEditor != PROPOSAL_PREVIEW_EDITOR) {
                    answer = false
                } else {
                    answer = NoteEmbedBridge.proposalPreviewAnswer(withTimeoutOrNull(WIZARD_ASK_TIMEOUT_MS) { view.evaluate(script) })
                    if (answer == null) delay(WIZARD_POLL_MS)
                }
            }
            answer
        } ?: false
        if (shown) hasEverResponded = true
        debugLog("proposalPreview in place shown=$shown after ${SystemClock.elapsedRealtime() - started}ms")
        return shown
    }

    /** 预览画面离开（[mount] 是它挂上时的 [mountCount]）：网页收起预览，WebView 回到停靠。之后别处又挂上过的话什么都不做。 */
    fun parkProposalPreview(mount: Int) {
        if (mount == mountCount) park()
    }

    /** 离开编辑页但保留热缓存：卸载网页编辑器 DOM，开始 30 分钟（向导还在生成时 360 秒）空闲倒计时，到期未重开则换一个新的。 */
    fun park() {
        loadJob?.cancel()
        loadJob = null
        idleJob?.cancel()
        idleJob = null
        showEpoch++
        mounted = false
        rendererExit = null
        presenting = false
        resetEditBar()
        currentPageId = null
        awaitingPageId = null
        bridge.activeEditor = null
        bridge.discardExports()
        excludeEdges = false
        webView?.excludeDrawingEdges(false)
        if (loadedForIdentity && !loadFailed && webView != null) {
            bridge.close()
            poolPolicy.onParked(SystemClock.elapsedRealtime())
            scheduleIdle()
        } else if (webView != null) {
            destroy()
        }
    }

    private fun scheduleIdle() {
        idleJob?.cancel()
        idleJob = null
        val now = SystemClock.elapsedRealtime()
        when (poolPolicy.evaluateParkedTimer(now, isParked = isParked, hasWebView = webView != null, anyAiBusy = anyAiBusy)) {
            NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyAndRewarm -> {
                debugLog("scheduleIdle expired immediately -> destroy + rewarm")
                destroy()
                onIdleDestroyed()
                return
            }
            NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyWithoutRewarm -> {
                debugLog("scheduleIdle expired immediately -> destroy (no rewarm)")
                destroy()
                return
            }
            NoteEmbedPoolPolicy.ParkedReleaseAction.Keep -> Unit
        }
        val timeout = poolPolicy.nextParkedTimeoutMs(now, anyAiBusy = anyAiBusy)
        idleJob = hostScope.launch {
            delay(timeout)
            if (!isParked) return@launch
            val wakeNow = SystemClock.elapsedRealtime()
            // 逐页配图等长时间后台任务仍在进行时续期，避免中途销毁 WebView 导致已扣费的图片丢失。
            when (poolPolicy.evaluateParkedTimer(wakeNow, isParked = isParked, hasWebView = webView != null, anyAiBusy = anyAiBusy)) {
                NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyAndRewarm -> {
                    debugLog("scheduleIdle timer expired -> destroy + rewarm")
                    destroy()
                    onIdleDestroyed()
                }
                NoteEmbedPoolPolicy.ParkedReleaseAction.DestroyWithoutRewarm -> {
                    debugLog("scheduleIdle timer expired -> destroy (no rewarm)")
                    destroy()
                }
                NoteEmbedPoolPolicy.ParkedReleaseAction.Keep -> scheduleIdle()
            }
        }
    }

    /** 彻底销毁 WebView 与其缓存（换身份、内存紧张、后台宽限期到期、空闲超时、进程崩溃、页面销毁）。 */
    fun destroy(rendererGone: Boolean = false) {
        resolveMicrophone(false)
        rendererExit = null
        loadJob?.cancel()
        loadJob = null
        idleJob?.cancel()
        idleJob = null
        prefetchJob?.cancel()
        prefetchJob = null
        poolPolicy.onDestroyed()
        showEpoch++
        presenting = false
        findResult = null
        resetEditBar(menus = true)
        loadedForIdentity = false
        loadedIdentity = null
        hasEverResponded = false
        loadFailed = false
        currentPageId = null
        awaitingPageId = null
        openedPageIds.clear()
        excludeEdges = false
        slidesWizardVisible = false
        slidesWizardBusy = false
        aiGenerateVisible = false
        aiGenerateBusy = false
        onGenerationPanelOpened = null
        pptxImportVisible = false
        generatingSlides = emptySet()
        bridge.activeEditor = null
        val view = webView
        webView = null
        if (view != null) {
            view.excludeDrawingEdges(false)
            bridge.release(view)
            (view.parent as? ViewGroup)?.removeView(view)
            if (!rendererGone) view.stopLoading()
            view.destroy()
        }
    }

    /**
     * 别处（聊天提案、侧栏改图标）改了笔记：即使 WebView 停在热缓存里也同步更新，下次点开直接显示新版。
     * 知道页面 id 时，这次加载以来没在这个 WebView 里打开过的页面不推（不在网页的缓存里）。
     */
    fun pageUpdated(pageJson: String, pageId: String? = null) {
        if (pageId != null && pageId !in openedPageIds) return
        if (loadedForIdentity && webView != null) bridge.pageUpdated(pageJson)
    }

    /** 没打开着的一篇的收藏、显示设置、锁定变了：更新热缓存里的一览，下次打开就是新的设置。 */
    fun pageSettings(pageJson: String) {
        if (loadedForIdentity && webView != null) bridge.pageSettings(pageJson)
    }

    /** 页面移进回收站：从热缓存里清掉。 */
    fun pageTrashed(ids: Collection<String>) {
        if (loadedForIdentity && webView != null) bridge.pageTrashed(ids)
    }

    /** App 清了磁盘缓存（/api/account 说账号对不上）：开着的网页也马上清掉自己存的页面正文。 */
    fun cacheScopeChanged() {
        if (webView != null) bridge.cacheScopeChanged()
    }

    companion object {
        private const val LOG_TAG = "NoteEmbedWarmup"
        private const val PREFETCH_ATTEMPTS = 60
        private const val PREFETCH_POLL_MS = 500L
        private const val WARM_OPEN_TIMEOUT_MS = 3_000L
        private const val WARM_OPEN_POLL_MS = 150L
        private const val EMBED_MOUNTED_SCRIPT = "!!window.notefableEmbed"
        private const val WIZARD_OPEN_TIMEOUT_MS = 20_000L
        private const val WIZARD_ASK_TIMEOUT_MS = 2_000L
        private const val WIZARD_POLL_MS = 50L
    }
}

private const val EDITABLE_FOCUSED_SCRIPT =
    "(function(){var a=document.activeElement;return !!a&&document.hasFocus()&&(a.isContentEditable===true||a.tagName==='TEXTAREA'||a.tagName==='INPUT')})()"

/** 编辑栏的列表 / 对话框关掉后，等窗口焦点回到 WebView 再请键盘出来。 */
private const val EDIT_PANEL_REFOCUS_MS = 250L

// 笔记编辑页：原生顶栏 + 复用的 WebView 里的网页编辑器。
// 顶栏与网页手机版笔记页一致（高 56、左右 10.4）：菜单 40（图标 20）、间距 12、"<"返回列表 40（图标 22）、间距 12、
// 笔记图标（表情 15 / 页面类型图标 15）+ 间距 6 + 标题 14 灰；右侧搜索 40（图标 20）、间距 8、版本历史 40（图标 20）、间距 8、
// 保存状态 14 灰（出错 / 冲突时 #b45309）。白板、幻灯片都能公开（[PageKindFeatures.publicShare]），顶栏都有分享按钮。
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun NoteEditorScreen(
    host: NoteEmbedHost,
    open: OpenNote,
    saveState: String?,
    notice: String?,
    /**
     * [theme] 是 App 现在实际的外观（`light` / `dark`），放进地址让网页第一帧就按它画。
     * [reveal] 是检索命中的块（[OpenNote.reveal]），只在这个编辑器第一次加载时给，渲染进程崩溃后重新加载时是 null。
     */
    embedUrl: (lang: String, theme: String, reveal: String?) -> String,
    model: String?,
    reasoning: String?,
    baseUrl: String,
    cookieJar: CookieJar,
    drawerOpen: Boolean,
    onMenu: () -> Unit,
    onBack: () -> Unit,
    onDismissNotice: () -> Unit,
    /** 笔记里的私有文件（`/api/pages/files?…`）：由 App 带着 Cookie 下载。 */
    onDownload: (String) -> Unit,
    onMessage: (String, EmbedMessage) -> Unit,
    registerFlush: (NoteEmbedBridge?) -> Unit,
    /** 网页导出的文件拼好了（null 是没拼成）：交给保存位置选择器（[rememberExportFileSaver]）。在主线程上调用。 */
    onExportFile: (ExportFile?) -> Unit,
    /** 这个编辑器发来的最后一条 drawing 是 true（白板正在用画图工具）：白板时让开屏幕两侧的系统返回手势。 */
    drawing: Boolean = false,
    /** 笔记正在长按拖动块重排：让开屏幕两侧的系统返回手势，防止从边上起手拖块误触发返回。 */
    blockDragging: Boolean = false,
    /** 笔记里指向本站聊天的链接（?chat=&message=）：在 App 里打开聊天。 */
    onChatLink: (ChatLink) -> Unit = {},
    /** 列表里这一篇（收藏、显示设置、锁定）；不在列表里时没有"…"菜单。 */
    page: NotePageSummary? = null,
    menu: NotePageMenuActions? = null,
    onRenamePage: (() -> Unit)? = null,
    onChangeIcon: ((String?) -> Unit)? = null,
    onUploadIcon: (suspend (ByteArray, String, String) -> String)? = null,
    onIconStorageLimit: ((StorageLimitInfo) -> Unit)? = null,
    onShare: (() -> Unit)? = null,
    /** 编辑器上方的提示（上传因存储空间不够被拒绝时的 [StorageLimitPrompt]）。 */
    prompt: (@Composable () -> Unit)? = null,
    /** 幻灯片放映的开始 / 结束（放映中侧栏的滑动打开要关掉）。 */
    onPresentingChange: (Boolean) -> Unit = {},
    /** AI 生成幻灯片的向导盖在这个编辑器上（null 是没有）。网页里出来之后原生顶栏收起，返回键交给它。 */
    slidesWizard: SlidesWizardUi? = null,
    onSlidesWizardShown: (Int) -> Unit = {},
    onSlidesWizardDismiss: (Int) -> Unit = {},
    /** 统一「用 AI 生成」（笔记 / 白板 / 幻灯片）盖在这个编辑器上（null 是没有）。网页里出来之后原生顶栏收起，返回键交给它。 */
    aiGenerate: AiGenerateUi? = null,
    onAiGenerateShown: (Int) -> Unit = {},
    onAiGenerateDismiss: (Int) -> Unit = {},
    /** PowerPoint（.pptx）导入窗口盖在这个编辑器上（null 是没有）。网页里出来之后原生顶栏收起，返回键交给它。 */
    pptxImport: PptxImportUi? = null,
    onPptxImportShown: (Int) -> Unit = {},
    onPptxImportDismiss: (Int) -> Unit = {},
) {
    val context = LocalContext.current
    val bridge = host.bridge
    val presenting = host.presenting
    val failed = host.failedEditor == open.editor
    // 页面内查找（"…"菜单第一项）：null 是没开，否则是输入框里的词。换了页面就关掉（网页那边切页时自己停）。
    var findQuery by remember(open.editor, open.id) { mutableStateOf<String?>(null) }
    val closeFind = { findQuery = null; bridge.find("close") }
    LaunchedEffect(host.readyCount) { findQuery?.takeIf { it.isNotEmpty() }?.let { bridge.find("search", it) } }
    val currentEmbedUrl by rememberUpdatedState(embedUrl)
    val currentModel by rememberUpdatedState(model)
    val currentReasoning by rememberUpdatedState(reasoning)

    host.onMessage = onMessage
    host.onDownload = onDownload
    host.onChatLink = onChatLink
    host.onExportFile = onExportFile

    PresentationMode(presenting)
    val currentOnPresentingChange by rememberUpdatedState(onPresentingChange)
    LaunchedEffect(presenting) { currentOnPresentingChange(presenting) }
    DisposableEffect(Unit) { onDispose { currentOnPresentingChange(false) } }

    val appIcon = currentAppIcon()
    LaunchedEffect(bridge, appIcon) { bridge.pushAppIcon(appIcon) }
    // 外观：编辑器和原生界面用同一个结果（设置里选的，跟随系统时看系统）。先写进桥（网页加载时读），变了再推过去；
    // WebView 自己的底色也跟着换，网页画出来之前不闪白（深色是网页的 --notion-bg #191919）。
    val dark = Sm.isDark
    val theme = NoteEmbedBridge.themeValue(dark)
    val webBackground = Sm.Background.toArgb()
    // 组合时就写（和上面的 host.on… 一样），比任何加载都早；之后每次组合写的也正是马上要推的那个值。
    bridge.currentTheme = theme
    LaunchedEffect(bridge, theme) {
        bridge.webView?.setBackgroundColor(webBackground)
        bridge.pushTheme(theme)
    }

    RememberWebFileChooser(host, resetKey = open.editor)
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        host.resolveMicrophone(granted)
    }
    DisposableEffect(host, open.editor) {
        host.requestMicrophone = { microphone.launch(Manifest.permission.RECORD_AUDIO) }
        onDispose {
            host.requestMicrophone = null
            host.resolveMicrophone(false)
        }
    }

    DisposableEffect(host) {
        registerFlush(bridge)
        onDispose {
            registerFlush(null)
            host.park()
        }
    }

    val wizardShown = slidesWizard?.shown == true
    val aiGenerateShown = aiGenerate?.shown == true
    val pptxImportShown = pptxImport?.shown == true
    val modalOverlayShown = !failed && (wizardShown || aiGenerateShown || pptxImportShown)
    if (pptxImport != null) {
        LaunchPptxImport(host, pptxImport, onPptxImportShown, onPptxImportDismiss)
    }

    // 网页里打开的面板（版本历史、图标选择器）会往历史里推一条记录，返回键先交给网页关面板；没有了才离开笔记。
    // 从原生调用打开的面板没有用户手势，浏览器不一定给它留历史记录，所以再看一眼有没有打开的 <dialog>：
    // 有就发 cancel 事件（等同网页里按 Esc，只关最上面一层），没有才保存并离开。
    BackHandler(enabled = !drawerOpen) {
        val view = bridge.webView
        when {
            failed -> onBack()
            // 放映中：先结束放映（网页收到后发 presentation end，App 恢复竖屏和顶栏），不离开幻灯片。
            // 网页没有回应（加载失败等）时由这里结束放映，不把人困在横屏全屏里。
            presenting -> bridge.slides("""{"action":"end"}""") { handled -> if (!handled) host.endPresentationLocally() }
            // 向导开着：关它最上面一层（草稿保留），不离开笔记、也不走 WebView 的后退。网页没有可关的就当它已经关了。
            slidesWizard != null && slidesWizard.shown -> bridge.slidesWizardBack { handled -> if (!handled) onSlidesWizardDismiss(slidesWizard.request) }
            // 统一「用 AI 生成」开着：关它最上面一层（草稿保留），不离开笔记。
            aiGenerate != null && aiGenerate.shown -> bridge.aiGenerateBack { handled -> if (!handled) onAiGenerateDismiss(aiGenerate.request) }
            // PPTX 导入窗口开着：关掉窗口（导入中时中止并清理），不离开笔记。
            pptxImport != null && pptxImport.shown -> bridge.pptxImportBack { handled -> if (!handled) onPptxImportDismiss(pptxImport.request) }
            view == null -> if (findQuery != null) closeFind() else onBack()
            view.canGoBack() -> view.goBack()
            findQuery == null && host.cancelPendingRecovery(open.editor) -> onBack()
            // 网页开着的面板（它在查找栏之后打开、盖在上面）先关；没有可关的再关查找栏；都没有才离开页面。
            else -> view.evaluateJavascript(CLOSE_TOP_DIALOG) { closed ->
                if (bridge.webView !== view || bridge.activeEditor != open.editor) return@evaluateJavascript
                if (closed != "true") {
                    when {
                        findQuery != null -> closeFind()
                        // 选中了块（编辑栏是块操作那一组）：返回键先取消选择，和编辑栏的 Done 一样。
                        host.editState.context == EditContext.Blocks -> bridge.edit(EditCommand.Blocks(EditBlocksOp.Clear))
                        else -> onBack()
                    }
                }
            }
        }
    }

    // 页面类型：列表里有这一篇就用列表的，否则用打开时知道的（检索结果、网页的 ready 消息）。
    val kind = page?.kind ?: open.kind
    // 白板正在用画图工具时（网页的 drawing 消息）让开屏幕两侧的系统返回手势，从边上起笔不会变成"返回"；
    // 用手掌平移时、不是白板时都照常能返回。WebView 尺寸变了（键盘、旋转）就重算，关掉编辑器时清掉。
    val excludeEdges = (drawing && kind == PageKind.Whiteboard) || (blockDragging && kind == PageKind.Note)
    host.excludeEdges = excludeEdges
    // 向导或 PPTX 导入开着时没有原生顶栏：状态栏的留白改由外层让出。
    Column(
        Modifier.fillMaxSize().background(if (presenting) Color.Black else Sm.Background)
            .then(if (modalOverlayShown && !presenting) Modifier.statusBarsPadding() else Modifier),
    ) {
        val finding = findQuery.takeUnless { failed }
        if (!presenting && !modalOverlayShown && finding != null) {
            // 只用网页对输入框里这个词报来的结果（打字快时，前一个词的结果晚到）。
            val result = host.findResult?.takeIf { it.query == finding }
            NotePageFindBar(
                query = finding,
                count = result?.count ?: 0,
                index = result?.index ?: -1,
                onQuery = { text -> if (text != findQuery) { findQuery = text; bridge.find("search", text) } },
                onStep = { forward -> if ((result?.count ?: 0) > 0) bridge.find(if (forward) "next" else "previous") },
                onClose = closeFind,
            )
        } else if (!presenting && !modalOverlayShown) Row(
            Modifier.fillMaxWidth().statusBarsPadding().height(56.dp).padding(horizontal = 10.4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // 手机宽度（网页的 640 以下）行首只有 "<"：抽屉回到列表再开。宽窗口和网页一样留着菜单。
            val wideBar = LocalConfiguration.current.screenWidthDp >= 640
            if (wideBar) {
                TopIconButton(Lucide.Menu, stringResource(R.string.open_menu), onMenu)
                Spacer(Modifier.width(12.dp))
            }
            TopIconButton(Lucide.ChevronLeft, stringResource(R.string.all_notes), onClick = {
                host.cancelPendingRecovery(open.editor)
                onBack()
            }, iconSize = 22.dp)
            Spacer(Modifier.width(8.dp))
            val displayTitle = displayPageTitle(open.title, kind)
            val titleColor = if (isUntitledPageTitle(open.title)) Sm.Faint else Sm.Muted
            val canChangeIcon = !failed && onChangeIcon != null && page?.locked != true && saveState != null
            val canEditTopbarTitle = !failed && kind == PageKind.Whiteboard && page != null && !page.locked
            if (canChangeIcon) {
                EmojiTriggerButton(
                    current = open.icon,
                    onChange = onChangeIcon,
                    description = stringResource(R.string.em_change_icon_of, displayTitle),
                    modifier = Modifier.size(32.dp),
                    shape = RoundedCornerShape(6.dp),
                    enabled = menu?.busy != true,
                    allowUpload = onUploadIcon != null,
                    onUploadImage = onUploadIcon,
                    onStorageLimit = onIconStorageLimit,
                ) { NoteIcon(open.icon, 16.sp, 15.dp, Sm.Muted, kind) }
            } else {
                Box(Modifier.size(28.dp), Alignment.Center) { NoteIcon(open.icon, 15.sp, 15.dp, Sm.Muted, kind) }
            }
            Spacer(Modifier.width(if (canChangeIcon) 2.dp else 4.dp))
            if (canEditTopbarTitle && onRenamePage != null) {
                Box(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 36.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(
                            enabled = menu?.busy != true,
                            onClickLabel = stringResource(R.string.pg_rename_page),
                            onClick = onRenamePage,
                        )
                        .padding(horizontal = 4.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Text(
                        displayTitle,
                        color = titleColor, fontSize = 14.sp, lineHeight = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            } else {
                Text(
                    displayTitle,
                    modifier = Modifier.weight(1f),
                    color = titleColor, fontSize = 14.sp, lineHeight = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            if (failed) return@Row
            Spacer(Modifier.width(8.dp))
            // 锁定中（网页 .notes-locked-button，手机只有锁的图标）：高 32、左右 8、圆角 6、Lock 14 灰；点一下解锁。
            if (page?.locked == true && menu != null) {
                val unlock = stringResource(R.string.pg_unlock_page)
                Box(
                    Modifier.height(32.dp).clip(RoundedCornerShape(6.dp)).clickable { menu.onSettings(com.kakumine.notefable.data.NotePageSettings(locked = false)) }
                        .padding(horizontal = 8.dp).semantics { contentDescription = unlock; role = Role.Button },
                    Alignment.Center,
                ) { LucideIcon(Lucide.Lock, 14.dp, Sm.Muted) }
                Spacer(Modifier.width(8.dp))
            }
            // 页面内查找（从"…"移到顶栏，高频使用；分享与版本历史收进"…"菜单）。
            TopIconButton(Lucide.Search, stringResource(R.string.find_in_page), onClick = {
                // 笔记正文先失焦：查找时编辑栏不出现，网页也不再按"正在编辑"藏右下角的 AI 按钮。
                if (kind == PageKind.Note) bridge.edit(EditCommand.Blur)
                findQuery = ""
            })
            Spacer(Modifier.width(8.dp))
            val status = when (saveState) {
                "saved" -> stringResource(R.string.save_saved)
                "saving", "unsaved" -> stringResource(R.string.save_saving)
                "error" -> stringResource(R.string.save_not_saved)
                "conflict" -> stringResource(R.string.save_conflict)
                else -> ""
            }
            if (status.isNotEmpty()) {
                val isError = saveState == "error" || saveState == "conflict"
                val dotColor = when {
                    isError -> Color(0xFFD97706)
                    saveState == "saving" || saveState == "unsaved" -> Sm.Blue
                    else -> Color(0xFF10B981)
                }
                val pillBg = if (isError) Sm.pick(Color(0x1FD97706), Color(0x29F59E0B)) else Sm.Hover
                val pillText = if (isError) Sm.KindSlidesText else Sm.Muted
                Row(
                    Modifier.height(24.dp).clip(CircleShape).background(pillBg).padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(6.dp).clip(CircleShape).background(dotColor))
                    Spacer(Modifier.width(5.5.dp))
                    Text(status, color = pillText, fontSize = 12.sp, fontWeight = androidx.compose.ui.text.font.FontWeight(520), maxLines = 1)
                }
            }
            Spacer(Modifier.width(8.dp))
            // 笔记和幻灯片的"…"菜单多出放映，幻灯片还多出导出（交给网页做，文件再交回 App 保存）；
            // 列表尚未就绪时仍保留"…"里的版本历史入口。
            NotePageMenuButton(
                page = page,
                actions = menu?.let { if (supportsPresentation(kind)) it.withSlides(bridge::slides) else it },
                onShare = onShare?.takeIf { kind.features.publicShare },
                onHistory = bridge::openHistory,
            )
        }
        // 连续崩溃后不再挂载空 WebView，原生返回和重试均不依赖网页回应。
        if (failed) {
            ErrorBar(
                stringResource(R.string.err_load_notes),
                onRetry = { host.retryEditor(open.editor) },
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
            )
            return@Column
        }
        if (notice != null && !presenting) {
            ErrorBar(notice, null, Modifier.padding(horizontal = 24.dp, vertical = 8.dp).clickable(onClick = onDismissNotice))
        }
        if (prompt != null && !presenting) Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp)) { prompt() }

        val lang = embedLanguage()
        // 原生编辑栏（[NoteEditBar]）：只有笔记有；网页报的状态不是 none、不在放映、没有盖着的向导 / 生成 / 导入时显示。
        // 它排在 WebView 下面（WebView 本来就随键盘变矮），自己让出键盘 / 导航栏的位置，所以不盖正文，告诉网页挡住的高度是 0。
        val editState = host.editState
        // 打开页面内查找时网页的正文先失焦（onFind），查找框打字时这里是 None；查找开着时点回正文接着改，编辑栏照常出现。
        val editBarShown = kind == PageKind.Note && !presenting && !modalOverlayShown && editState.context != EditContext.None
        val editMenus = host.editMenusFor(lang)
        // 菜单内容：这个编辑器第一次显示编辑栏时取一次，换了界面语言（或网页重新载入）后再取。
        LaunchedEffect(host, editBarShown, lang, editMenus == null) { if (editBarShown && editMenus == null) host.requestEditMenus(lang) }
        LaunchedEffect(bridge, host.readyCount) { if (host.readyCount > 0) bridge.editBar(0) }
        // 收起键盘 / 列表和对话框关掉后把键盘叫回来：键盘是 WebView 的，直接找输入法管理器。
        val inputMethod = remember(context) { context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager }
        val editScope = rememberCoroutineScope()
        // 插入列表 / 链接对话框开着时 WebView 没有焦点（网页报 none、编辑栏不在），所以状态放在这里；换了页面就关掉。
        var editPanel by remember(open.editor, open.id) { mutableStateOf<EditBarPanel?>(null) }
        val closeEditPanel = {
            editPanel = null
            // 窗口关掉、焦点回到 WebView 之后（网页里的光标和选区还在）再请键盘出来，接着打字。
            editScope.launch {
                delay(EDIT_PANEL_REFOCUS_MS)
                // 只在网页里聚焦的是能打字的地方时请（插入图片等之后焦点不在正文里，不弹键盘）。
                bridge.editableFocused { editable ->
                    val view = bridge.webView
                    if (editable && view != null && view.isAttachedToWindow && view.hasFocus()) inputMethod?.showSoftInput(view, 0)
                }
            }
            Unit
        }
        androidx.compose.runtime.key(host.generation) { AndroidView(
            // 编辑栏在的时候键盘 / 导航栏的位置由它让出（它的底色一直铺到屏幕底），不在时由 WebView 自己让。
            // 编辑栏在的时候只让出左右（横屏时三键导航栏在侧边），下面由编辑栏让。
            modifier = Modifier.weight(1f).fillMaxWidth().then(
                when {
                    presenting -> Modifier
                    editBarShown -> Modifier.windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime).only(WindowInsetsSides.Horizontal))
                    else -> Modifier.windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                },
            ),
            factory = { ctx -> host.attachWebView(ctx, baseUrl, webBackground) },
            // 读的是 State：drawing 或页面类型变了就再跑一次。
            update = { view -> view.excludeDrawingEdges(excludeEdges) },
            onRelease = { view ->
                // 不在这里销毁 WebView：由 NoteEmbedHost 保留热缓存，按身份变化 / 内存压力 / 后台 / 空闲超时统一释放。
                view.excludeDrawingEdges(false)
                (view.parent as? ViewGroup)?.removeView(view)
            },
        ) }
        if (editBarShown) {
            NoteEditBar(
                state = editState,
                menus = editMenus,
                onCommand = bridge::edit,
                onHideKeyboard = {
                    bridge.edit(EditCommand.Blur)
                    bridge.webView?.let { view -> inputMethod?.hideSoftInputFromWindow(view.windowToken, 0) }
                },
                onPanel = { editPanel = it },
                onMenusNeeded = { host.requestEditMenus(lang) },
            )
        }
        when (val panel = editPanel) {
            is EditBarPanel.Insert -> EditBlockSheet(editMenus, panel.block, panel.canTurnInto, onPick = bridge::edit, onDismiss = closeEditPanel)
            is EditBarPanel.Link -> EditLinkDialog(panel.url, onApply = { url -> bridge.edit(EditCommand.Link(url)) }, onDismiss = closeEditPanel)
            null -> Unit
        }
        LaunchedEffect(bridge, lang) { bridge.pushLanguage(lang) }
        LaunchedEffect(host, open.editor, host.generation) {
            host.show(
                context = context,
                open = open,
                lang = lang,
                theme = theme,
                webBackground = webBackground,
                appIcon = appIcon,
                model = currentModel,
                reasoning = currentReasoning,
                embedUrl = currentEmbedUrl,
                baseUrl = baseUrl,
                cookieJar = cookieJar,
            )
        }
        // 先挂载并加载这次的编辑器。连续崩溃停在重试画面时保留向导，等用户重试后再恢复。
        if (slidesWizard != null) {
            LaunchSlidesWizard(host, slidesWizard, model, reasoning, onSlidesWizardShown, onSlidesWizardDismiss)
        }
        if (aiGenerate != null) {
            LaunchAiGenerate(host, aiGenerate, model, reasoning, onAiGenerateShown, onAiGenerateDismiss)
        }
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

/**
 * 幻灯片放映中：横屏（随传感器左右转）、隐藏状态栏和导航栏（从边缘滑动可暂时调出）、屏幕常亮。结束（或离开编辑器）时恢复原样。
 */
@Composable
private fun PresentationMode(active: Boolean) {
    val activity = LocalContext.current.findActivity() ?: return
    DisposableEffect(activity, active) {
        if (!active) return@DisposableEffect onDispose {}
        val window = activity.window
        val previousOrientation = activity.requestedOrientation
        activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
        onDispose {
            controller.show(WindowInsetsCompat.Type.systemBars())
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            activity.requestedOrientation = previousOrientation
        }
    }
}

/** 网页侧的 `window.NoteFableNative`。单独一个有具体类型的函数：lint 在 apply 块里看不出 [bridge] 的类型（只看到泛型 T）。 */
private fun WebView.attachBridge(bridge: NoteEmbedBridge) = addJavascriptInterface(bridge, "NoteFableNative")

internal const val PPTX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

/**
 * 把 `<input type="file" accept="…">` 的 acceptTypes 转成 `EXTRA_MIME_TYPES` 列表（空列表表示不限类型）。
 * `.pptx` 在 Android 文件管理器和云盘里常标成 `application/octet-stream` 或 `application/zip`，一并放行避免灰掉不可选。
 */
internal fun webFileChooserMimeTypes(acceptTypes: Array<out String>?): List<String> {
    if (acceptTypes == null) return emptyList()
    val raw = acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
    if (raw.isEmpty() || raw.any { it == "*/*" || it == "*" }) return emptyList()
    val out = LinkedHashSet<String>()
    for (entry in raw) {
        when {
            entry == ".pptx" || entry == PPTX_MIME_TYPE -> {
                out += PPTX_MIME_TYPE
                out += "application/octet-stream"
                out += "application/zip"
            }
            entry == ".pdf" || entry == "application/pdf" -> out += "application/pdf"
            entry == ".md" || entry == ".markdown" -> {
                out += "text/markdown"
                out += "text/plain"
                out += "application/octet-stream"
            }
            entry == ".png" -> out += "image/png"
            entry == ".jpg" || entry == ".jpeg" -> out += "image/jpeg"
            entry == ".gif" -> out += "image/gif"
            entry == ".webp" -> out += "image/webp"
            entry == ".svg" -> out += "image/svg+xml"
            entry.startsWith(".") -> {
                val ext = entry.removePrefix(".")
                val mapped = runCatching { MimeTypeMap.getSingleton()?.getMimeTypeFromExtension(ext) }.getOrNull()
                if (mapped != null) out += mapped else return emptyList()
            }
            '/' in entry -> out += entry
            else -> return emptyList()
        }
    }
    return out.toList()
}

internal fun buildWebFileChooserIntent(params: WebChromeClient.FileChooserParams): Intent {
    val mimeTypes = webFileChooserMimeTypes(params.acceptTypes)
    return Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = if (mimeTypes.size == 1) mimeTypes[0] else "*/*"
        if (mimeTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes.toTypedArray())
        if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
    }
}

internal fun parseWebFileChooserResult(resultCode: Int, data: Intent?): Array<Uri>? {
    if (resultCode != Activity.RESULT_OK || data == null) return null
    val clip = data.clipData
    if (clip != null && clip.itemCount > 0) {
        val uris = ArrayList<Uri>(clip.itemCount)
        for (i in 0 until clip.itemCount) {
            clip.getItemAt(i)?.uri?.let { uris += it }
        }
        if (uris.isNotEmpty()) return uris.toTypedArray()
    }
    return data.data?.let { arrayOf(it) } ?: WebChromeClient.FileChooserParams.parseResult(resultCode, data)
}

/**
 * 给挂着常驻 /note-embed WebView 的画面（编辑器、全屏向导、全屏 PPTX 导入）接上 `<input type="file">` 的系统文件选择器。
 * 优先用 `ACTION_OPEN_DOCUMENT`（支持 `.pptx`、多选和云盘文档），设备没有文档选择器时回退到 `params.createIntent()`。
 */
@Composable
internal fun RememberWebFileChooser(host: NoteEmbedHost, resetKey: Any = Unit) {
    val fileCallback = remember { arrayOfNulls<ValueCallback<Array<Uri>>>(1) }
    val chooser = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        fileCallback[0]?.onReceiveValue(parseWebFileChooserResult(result.resultCode, result.data))
        fileCallback[0] = null
    }
    val handler: (ValueCallback<Array<Uri>>, WebChromeClient.FileChooserParams) -> Boolean = remember(chooser) {
        { callback, params ->
            fileCallback[0]?.onReceiveValue(null)
            fileCallback[0] = callback
            try {
                chooser.launch(buildWebFileChooserIntent(params))
                true
            } catch (_: ActivityNotFoundException) {
                try {
                    chooser.launch(params.createIntent())
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback[0] = null
                    false
                }
            }
        }
    }
    DisposableEffect(host, handler) {
        host.onShowFileChooser = handler
        onDispose {
            if (host.onShowFileChooser === handler) host.onShowFileChooser = null
            fileCallback[0]?.onReceiveValue(null)
            fileCallback[0] = null
        }
    }
    DisposableEffect(resetKey) {
        onDispose {
            fileCallback[0]?.onReceiveValue(null)
            fileCallback[0] = null
        }
    }
}

// Only a same-origin frame may request the microphone. Unlike chat links, site aliases are not trusted.
internal fun trustedVoiceOrigin(origin: String, baseUrl: String): Boolean {
    val target = origin.toHttpUrlOrNull() ?: return false
    val base = baseUrl.toHttpUrlOrNull() ?: return false
    return target.scheme == base.scheme && target.host == base.host && target.port == base.port &&
        target.username.isEmpty() && target.password.isEmpty()
}
