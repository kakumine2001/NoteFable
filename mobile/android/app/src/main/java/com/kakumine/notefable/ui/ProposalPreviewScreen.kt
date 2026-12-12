package com.kakumine.notefable.ui

import android.annotation.SuppressLint
import android.widget.FrameLayout
import android.webkit.CookieManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.kakumine.notefable.R
import com.kakumine.notefable.data.Proposal
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.CookieJar
import okhttp3.HttpUrl.Companion.toHttpUrl
import kotlin.coroutines.resume

/**
 * 画布提案（白板 / 幻灯片）的改前・改后可视化预览页。
 *
 * 常驻笔记 WebView 停着（没有编辑页、向导、导入、AI 生成在用）、加载好、身份一致时就地借用它（#310）：网页在空白的停靠画面上叠一层同样的预览
 * （`notefableEmbed.proposalPreview`），不用从头加载网页；离开时网页收起预览，WebView 回到停靠。借用绝不重新加载或切走它，
 * 所以编辑中的页面、网页缓存和后台任务都不受影响（以前用独立 WebView 就是为了这个）。
 * 借不了（停着的 WebView 不在、正在用、旧服务端、网页不肯）时用独立的轻量 WebView（`/note-embed?proposal=<id>&lang=…&theme=…`），
 * 同步 App Cookie 并限定同源导航。
 */
@Composable
internal fun ProposalPreviewScreen(
    proposal: Proposal,
    host: NoteEmbedHost,
    previewUrl: (lang: String, theme: String) -> String,
    baseUrl: String,
    cookieJar: CookieJar,
    onClose: () -> Unit,
) {
    val theme = NoteEmbedBridge.themeValue(Sm.isDark)
    val webBackground = Sm.Background.toArgb()
    val lang = stringResource(R.string.ui_locale)
    // 出现后决定一次：借用常驻 WebView，还是用独立的。借用中途失败（网页不肯、渲染进程崩溃）改成独立的，不再借。
    // 在效果里决定（不在组合时）：换了提案时旧画面的 onDispose 先把借用的 WebView 停回去，新画面才看得到它停着。
    var inPlace by remember { mutableStateOf<Boolean?>(null) }
    LaunchedEffect(Unit) { if (inPlace == null) inPlace = host.canBorrowForProposalPreview() }
    var shown by remember { mutableStateOf(false) }

    val focus = LocalFocusManager.current
    LaunchedEffect(Unit) { focus.clearFocus() }

    BackHandler(onBack = onClose)

    val title = when (proposal) {
        is Proposal.Edit -> stringResource(R.string.proposal_edit_title, proposal.pageTitle)
        is Proposal.Create -> proposal.title
    }

    Column(
        Modifier.fillMaxSize()
            .pointerInput(Unit) { awaitPointerEventScope { while (true) awaitPointerEvent() } }
            .background(Sm.Background)
            .statusBarsPadding()
            .windowInsetsPadding(WindowInsets.navigationBars),
    ) {
        Row(
            Modifier.fillMaxWidth().height(56.dp)
                .drawBehind {
                    drawLine(Sm.Border, Offset(0f, size.height - 0.5.dp.toPx()), Offset(size.width, size.height - 0.5.dp.toPx()), 1.dp.toPx())
                }
                .padding(horizontal = 10.4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            LucideIcon(pageKindIcon(proposal.pageKind), 16.dp, Sm.Text, strokeWidth = 2f)
            Text(
                title,
                color = Sm.Text,
                fontSize = 15.sp,
                lineHeight = 20.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TopIconButton(Lucide.X, stringResource(R.string.close), onClose)
        }

        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (inPlace == true) {
                BorrowedPreviewWebView(
                    host = host,
                    proposalId = proposal.id,
                    theme = theme,
                    lang = lang,
                    webBackground = webBackground,
                    baseUrl = baseUrl,
                    onShown = { shown = true },
                    onFallback = {
                        shown = false
                        inPlace = false
                    },
                )
            } else if (inPlace == false) {
                SeparatePreviewWebView(
                    url = remember(proposal.id, lang, theme) { previewUrl(lang, theme) },
                    webBackground = webBackground,
                    baseUrl = baseUrl,
                    cookieJar = cookieJar,
                    onLoaded = { shown = it },
                )
            }
            if (!shown) WebLoadingCover()
        }
    }
}

/**
 * 借用常驻笔记 WebView 显示提案：挂上后让网页就地显示（[NoteEmbedHost.openProposalPreview]），离开时收起并停回去。
 * 网页不肯、旧服务端、加载失败或渲染进程崩溃（[NoteEmbedHost.generation] 变了）时调 [onFallback]。
 */
@Composable
private fun BorrowedPreviewWebView(
    host: NoteEmbedHost,
    proposalId: String,
    theme: String,
    lang: String,
    webBackground: Int,
    baseUrl: String,
    onShown: () -> Unit,
    onFallback: () -> Unit,
) {
    val bridge = host.bridge
    val mount = remember { intArrayOf(host.mountCount) }
    val startGeneration = remember { host.generation }
    DisposableEffect(host) { onDispose { host.parkProposalPreview(mount[0]) } }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
            FrameLayout(ctx).apply {
                addView(host.attachWebView(ctx, baseUrl, webBackground))
                mount[0] = host.mountCount
            }
        },
        onRelease = { frame -> frame.removeAllViews() },
    )
    LaunchedEffect(host) {
        host.showProposalPreview(theme, webBackground)
        if (host.openProposalPreview(proposalId)) onShown() else onFallback()
    }
    LaunchedEffect(bridge, theme) {
        bridge.webView?.setBackgroundColor(webBackground)
        bridge.pushTheme(theme)
    }
    LaunchedEffect(bridge, lang) { bridge.pushLanguage(lang) }
    LaunchedEffect(host.generation) {
        if (host.generation != startGeneration) onFallback()
    }
}

/** 独立的轻量 WebView：同步 App Cookie 后加载 [url]（`?proposal=`），限定同源导航。整页加载完（或失败）时 [onLoaded] 为 true。 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun SeparatePreviewWebView(
    url: String,
    webBackground: Int,
    baseUrl: String,
    cookieJar: CookieJar,
    onLoaded: (Boolean) -> Unit,
) {
    val allowedHost = remember(baseUrl) { runCatching { baseUrl.toHttpUrl().host }.getOrNull() }
    var cookiesReady by remember(baseUrl) { mutableStateOf(false) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    LaunchedEffect(baseUrl, cookieJar) {
        syncPreviewCookies(baseUrl, cookieJar)
        cookiesReady = true
    }

    LaunchedEffect(webViewRef, webBackground) {
        webViewRef?.setBackgroundColor(webBackground)
    }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.apply {
                stopLoading()
                destroy()
            }
            webViewRef = null
        }
    }

    if (cookiesReady) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    setBackgroundColor(webBackground)
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.allowFileAccess = false
                    settings.allowContentAccess = false
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                            val target = request.url ?: return true
                            val scheme = target.scheme?.lowercase()
                            if (scheme != "http" && scheme != "https") return true
                            if (allowedHost != null && target.host != allowedHost) return true
                            val path = target.path ?: ""
                            return !(path == "/note-embed" || path.endsWith("/note-embed"))
                        }

                        override fun onPageFinished(view: WebView, finishedUrl: String) {
                            onLoaded(true)
                        }

                        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                            if (request.isForMainFrame) onLoaded(true)
                        }

                        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                            if (request.isForMainFrame) onLoaded(true)
                        }
                    }
                    webViewRef = this
                    loadUrl(url)
                }
            },
            update = { view ->
                view.setBackgroundColor(webBackground)
                if (view.url != url) {
                    onLoaded(false)
                    view.loadUrl(url)
                }
            },
        )
    }
}

private suspend fun syncPreviewCookies(baseUrl: String, jar: CookieJar) {
    val manager = CookieManager.getInstance()
    manager.setAcceptCookie(true)
    suspendCancellableCoroutine { cont -> manager.removeAllCookies { if (cont.isActive) cont.resume(Unit) } }
    val url = baseUrl.toHttpUrl()
    jar.loadForRequest(url).forEach { manager.setCookie(baseUrl, it.toString()) }
    manager.flush()
}
