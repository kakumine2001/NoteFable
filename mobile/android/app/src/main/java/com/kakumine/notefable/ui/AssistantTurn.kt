package com.kakumine.notefable.ui

import android.Manifest
import android.animation.ValueAnimator
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import coil3.compose.AsyncImage
import com.kakumine.notefable.BuildConfig
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ActivityStep
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.GeneratedImageDto
import com.kakumine.notefable.data.ImageSaver
import com.kakumine.notefable.data.ProposalStore
import com.kakumine.notefable.data.ReportTarget
import com.kakumine.notefable.data.WebCitation
import com.kakumine.notefable.data.mergeProposals
import com.kakumine.notefable.data.progressSteps
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// 回答一回合（网页 chat-message.tsx 的助手部分），从上到下：
// 标签 → 过程面板（等待中或有步骤时）→ 生成的图片 / 生成中占位 → 正文 → 提案卡片 → 失败文 → 操作行。
// 数值来自网页 412x915 的实测（见 docs/architecture/android-native.md 的对照表）。

/** 回答里"打开笔记"（项目参考笔记、提案的 Open the note）的去处。由 NoteFableRoot 接到笔记页。 */
val LocalOpenNote = staticCompositionLocalOf<(String) -> Unit> { {} }

private val ActionErrorText get() = TextStyle(fontSize = 13.sp, lineHeight = 18.2.sp, color = Sm.ErrorText, letterSpacing = 0.sp)

@Composable
internal fun AssistantTurn(
    message: UiMessage,
    modelLabel: String?,
    characterState: CharacterState = CharacterState.Idle,
) {
    val systemText = rememberSystemText()
    val openNote = LocalOpenNote.current
    val app = LocalContext.current.applicationContext as? NoteFableApp
    val saveImage = rememberImageSaver()
    // A remounted, already finished row may still have an inline source. Only reveal a
    // result in a row that was showing its generation placeholder.
    var firstDeliveredImageId by remember(message.key) { mutableStateOf<String?>(null) }
    var postcardStart by remember(message.key) { mutableStateOf<Long?>(null) }
    if (message.drawingImage && postcardStart == null) postcardStart = SystemClock.uptimeMillis()
    if (postcardStart != null && firstDeliveredImageId == null && message.images.isNotEmpty()) {
        firstDeliveredImageId = message.images.first().id
    }
    // 网页 shouldShowThinking：还在等、没有正文也没有图片。
    val thinking = message.streaming && !message.generatingImage && message.content.isEmpty() && message.images.isEmpty()
    val markdown = message.answerMarkdown
    val interrupted = markdown != message.content
    val displayed = remember(
        message.role,
        message.content,
        message.usageLimit,
        message.failure,
        message.errorDetail,
        message.activity,
        systemText,
    ) {
        message.displayedAnswerWithCitations(systemText, markdown)
    }
    val progress = remember(message.activity) { message.activity.progressSteps() }
    val proposals = remember(message.proposals, message.activity) { mergeProposals(message.proposals, message.activity) }
    val aiReplyLabel = stringResource(R.string.ai_reply)
    val headerLabel = if (modelLabel != null) "$aiReplyLabel · $modelLabel" else aiReplyLabel

    val hideHeader = message.hideAssistantHeader(displayed.body)
    val animate = ValueAnimator.areAnimatorsEnabled()
    val visibility = remember(message.key) { MutableTransitionState(!hideHeader) }
    visibility.targetState = !hideHeader
    var lastLabel by remember(message.key) { mutableStateOf(modelLabel) }
    if (!hideHeader) lastLabel = modelLabel
    val avatar = if (message.drawingImage || hideHeader) CharacterState.Idle else characterState
    val duration = if (animate) 260 else 0
    Column(Modifier.fillMaxWidth().semantics { if (hideHeader) contentDescription = headerLabel }) {
        // AI 回答顶部只显示选中的角色与模型名（不再重复 NOTEFABLE 文字），保留无障碍说明。
        // 网页 .notion-role-label.is-assistant：角色 40px、间距 8、下距 8.8；模型名用正文字体 13px、500、灰色。
        AnimatedVisibility(
            visibleState = visibility,
            modifier = if (hideHeader) Modifier.clearAndSetSemantics { } else Modifier,
            enter = fadeIn(tween(duration)) + expandVertically(tween(duration, easing = FastOutSlowInEasing), expandFrom = Alignment.Top),
            exit = fadeOut(tween(duration)) + shrinkVertically(tween(duration, easing = FastOutSlowInEasing), shrinkTowards = Alignment.Top),
        ) {
            Row(
                Modifier.padding(bottom = 8.8.dp).semantics(mergeDescendants = true) { contentDescription = headerLabel },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AppIcon(
                    40.dp,
                    Sm.Ink,
                    stage = CharacterStage.Chat,
                    state = avatar,
                    animated = avatar != CharacterState.Idle && avatar != CharacterState.Hidden,
                )
                lastLabel?.let { label ->
                    Spacer(Modifier.width(8.dp))
                    Text(label, style = AssistantModelLabel)
                }
            }
        }
        AnimatedVisibility(
            visible = thinking || progress.isNotEmpty(),
            enter = androidx.compose.animation.EnterTransition.None,
            exit = if (message.drawingImage && animate) {
                fadeOut(tween(260)) + shrinkVertically(tween(260), shrinkTowards = Alignment.Top)
            } else androidx.compose.animation.ExitTransition.None,
        ) {
            // 等待中是已等的秒数，完成后是正文出现前用的秒数（最少 1 秒）。
            val waiting = thinking || (message.drawingImage && progress.isEmpty())
            val seconds = if (waiting) rememberWaitingSeconds(message.startedAt)
            else message.thinkingMs?.let { maxOf(1, (it / 1000.0).roundToInt()) }
            // The steps can close while their summary remains tappable.
            Box(Modifier.animateContentSize(tween(if (message.drawingImage) duration else 0))) {
                ChatActivity(progress, waiting, seconds, onOpenNote = openNote)
            }
        }
        if (message.images.isNotEmpty()) {
            // .generated-image-grid：最宽 576、间距 12、下距 13.6；每张圆角 16、极淡内细线，点击打开全屏查看器，右下角是下载键。
            val openViewer = LocalOpenImageViewer.current
            val generatedAlt = stringResource(R.string.generated_image)
            Column(Modifier.widthIn(max = 576.dp).padding(bottom = 13.6.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                message.images.forEach { image ->
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        GeneratedImage(
                            image = image,
                            postcardStart = postcardStart.takeIf { image.id == firstDeliveredImageId },
                            onOpen = { displayedImage ->
                                openViewer(
                                    ViewerImage(
                                        id = displayedImage.id,
                                        dataUrl = displayedImage.dataUrl,
                                        mimeType = displayedImage.mimeType,
                                        alt = generatedAlt,
                                    ),
                                )
                            },
                            onSave = saveImage,
                        )
                    }
                }
            }
        }
        if (message.drawingImage) {
            Box(Modifier.padding(bottom = 13.6.dp)) { GeneratingImagePreview(requireNotNull(postcardStart)) }
        }
        if (displayed.body.isNotEmpty()) {
            val answer = @Composable { menu: Modifier ->
                SelectionContainer(menu) {
                    // 报错单独显示，避免未闭合的代码块把报错一起复制。
                    AnswerMarkdown(displayed.body)
                }
            }
            // 本文完整的回答，选中文字时菜单里多一个「问 NoteFable」（网页 data-quotable：和操作行同样的条件）。
            val quoteSelection = LocalQuoteSelection.current
            val quotable = quoteSelection != null && !message.streaming && message.errorDetail == null && !message.usageLimit &&
                !message.generatingImage && displayed.body.isNotBlank()
            if (quotable && quoteSelection != null) {
                // 引用后换一个 key 重建选区，选中的高亮随之消失。
                key(quoteSelection.resetKey) {
                    // 旧版文字菜单走 LocalTextToolbar，新版走选区上的 Modifier：两边都接上。
                    // 「问 NoteFable」借选区的「复制」拿文字，由这里换上的剪贴板接住，不碰系统剪贴板。
                    val clipboard = rememberQuoteClipboard()
                    CompositionLocalProvider(
                        LocalClipboard provides clipboard,
                        LocalTextToolbar provides rememberQuoteTextToolbar(clipboard, quoteSelection.onQuote),
                    ) {
                        answer(rememberQuoteMenuModifier(clipboard, quoteSelection.onQuote))
                    }
                }
            } else answer(Modifier)
        }
        val store = app?.proposals
        if (proposals.isNotEmpty() && store != null) ProposalCards(proposals, store, openNote)
        val errorDetail = if (interrupted) message.answerFailure?.detail else message.errorDetail
        errorDetail?.let { detail ->
            Text(
                stringResource(
                    R.string.request_failed,
                    if (detail == CONNECTION_FAILED) stringResource(R.string.check_connection) else systemText.localize(detail),
                ),
                color = Sm.Danger,
                fontSize = 15.sp,
                modifier = Modifier.padding(top = 6.dp),
            )
        }
        // 只有报错的历史回答仍可重新生成和举报。
        val failed = message.errorDetail != null || message.usageLimit
        val turnActions = LocalTurnActions.current
        val storedFailure = interrupted && !message.id.startsWith("local-")
        if (!message.streaming && !message.usageLimit && !message.generatingImage && (markdown.isNotBlank() || storedFailure)) {
            AnswerActions(message.key, message.id, markdown, message.versions, displayed.citations, message.savedPageId)
        } else if (message.streaming && !failed && !message.generatingImage && message.content.isNotBlank()) {
            // 生成中先预留与操作行相同的高度（上距 6.4 + 按钮 36），避免完成瞬间正文往上跳（网页 answer-actions-placeholder）。
            Spacer(Modifier.height(42.4.dp))
        } else if (!message.streaming) {
            // 重新生成的纯图片回答同样能切换版本，保留独立的举报按钮。
            val versions = message.versions
            val report = !failed && !message.generatingImage && message.images.isNotEmpty() && !message.id.startsWith("local-")
            if ((versions != null && turnActions != null) || report) {
                Row(
                    Modifier.padding(top = 6.4.dp).offset(x = (-10.4).dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (versions != null && turnActions != null) VersionNav(versions, turnActions.busy, turnActions.showVersion)
                    if (report) ReportOnlyAction(message.id)
                }
            }
        }
    }
}

@Composable
private fun ProposalCards(proposals: List<com.kakumine.notefable.data.Proposal>, store: ProposalStore, openNote: (String) -> Unit) {
    val local by store.states.collectAsState()
    val previewProposal = LocalPreviewProposal.current
    proposals.forEach { proposal ->
        androidx.compose.runtime.key(proposal.id) {
            ProposalCard(
                proposal = proposal,
                state = store.stateOf(proposal, local),
                onApply = { store.apply(proposal) },
                onDiscard = { store.discard(proposal) },
                onUndo = { store.undo(proposal) },
                onOpen = openNote,
                onPreview = previewProposal?.let { open -> { open(proposal) } },
            )
        }
    }
}

// 操作行（网页 answer-actions.tsx，手机）：36x36 的按钮，整体左移 10.4 让图标和正文左边缘对齐，距正文 6.4。
// 复制后图标换成 ✓ 停 2 秒；复制失败在下面一行显示红字。存到笔记和"…"菜单（下载对话等）见 AnswerActions.kt。
// 错误和网页一样只有一处（error）：有"…"时复制失败也放进它的 error，任何一个操作开始时都清掉上一条。
// key 是列表项的 key（对账换 ID 时不变），菜单状态跟着它，不跟着 ID。
@Composable
private fun AnswerActions(
    key: String,
    messageId: String,
    content: String,
    versions: com.kakumine.notefable.data.MessageVersions?,
    citations: List<WebCitation>,
    savedPageId: String?,
) {
    val more = rememberAnswerMoreState(key, messageId, content)
    val turnActions = LocalTurnActions.current
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copiedTick by remember { mutableIntStateOf(0) }
    var failed by rememberSaveable { mutableStateOf(false) }
    var sourcesOpen by rememberSaveable(key) { mutableStateOf(false) }
    LaunchedEffect(copiedTick) {
        if (copiedTick > 0) {
            delay(2000)
            copiedTick = 0
        }
    }
    val copyLabel = stringResource(R.string.copy)
    // 网页复制后有一段读屏才读的"Copied"：复制成功的 2 秒内把按钮的说明换成它。
    val copiedLabel = stringResource(R.string.answer_copied)
    Column(Modifier.fillMaxWidth().padding(top = 6.4.dp)) {
        AnswerActionsBar(
            versions = {
                if (versions != null && turnActions != null) VersionNav(versions, turnActions.busy, turnActions.showVersion)
            },
            hasSession = more != null,
            leading = {
                Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (content.isNotBlank()) Box(
                        Modifier.size(36.dp).clip(RoundedCornerShape(4.8.dp)).clickable {
                            failed = false
                            more?.error = null
                            scope.launch {
                                val ok = try {
                                    clipboard.setClipEntry(ClipEntry(ClipData.newPlainText("NoteFable", content)))
                                    true
                                } catch (e: CancellationException) {
                                    throw e
                                } catch (_: Throwable) {
                                    false
                                }
                                when {
                                    ok -> copiedTick++
                                    more != null -> more.error = MenuError.Copy
                                    else -> failed = true
                                }
                            }
                        }.semantics { contentDescription = if (copiedTick > 0) copiedLabel else copyLabel; role = Role.Button },
                        Alignment.Center,
                    ) {
                        if (copiedTick > 0) LucideIcon(Lucide.Check, 16.dp, Sm.Muted, strokeWidth = 2f)
                        else LucideIcon(Lucide.Copy, 16.dp, Sm.Muted, strokeWidth = 1.9f)
                    }
                    if (more != null) {
                        AnswerSaveButton(more, savedPageId, Modifier.weight(1f, fill = false))
                        AnswerMoreButton(more)
                    }
                }
            },
            trailing = if (citations.isNotEmpty()) {
                {
                    CitationSourcesButton(
                        citations = citations,
                        onClick = { sourcesOpen = true },
                    )
                }
            } else {
                null
            },
        )
        if (more != null) AnswerMoreRowError(more)
        else if (failed) {
            Text(
                stringResource(R.string.answer_copy_failed),
                style = ActionErrorText,
                modifier = Modifier.padding(top = 2.4.dp),
            )
        }
    }
    if (sourcesOpen && citations.isNotEmpty()) {
        CitationSourcesSheet(
            citations = citations,
            onDismiss = { sourcesOpen = false },
        )
    }
}

/** 保留 36dp 的图标按钮。版本切换或出典实在放不下时才单独换行。 */
@Composable
private fun AnswerActionsBar(
    versions: @Composable () -> Unit,
    hasSession: Boolean,
    leading: @Composable () -> Unit,
    trailing: (@Composable () -> Unit)?,
) {
    Layout(
        modifier = Modifier.fillMaxWidth(),
        content = {
            Box { versions() }
            leading()
            trailing?.invoke()
        },
    ) { measurables, constraints ->
        val width = constraints.maxWidth
        val overhang = 10.4.dp.roundToPx()
        val gap = 2.dp.roundToPx()
        val rowGap = 4.dp.roundToPx()
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val nav = measurables[0].measure(loose)
        val sources = measurables.getOrNull(2)?.measure(loose)
        val minimum = if (hasSession) 3 * 36.dp.roundToPx() + 2 * gap else 36.dp.roundToPx()
        val navWidth = if (nav.width > 0) nav.width + gap else 0
        val wrapNav = navWidth + minimum > width + overhang
        val start = if (wrapNav) -overhang else navWidth - overhang
        val sourcesWidth = if (sources == null) 0 else sources.width + 8.dp.roundToPx()
        val wrapSources = start + minimum + sourcesWidth > width
        val available = width - start - if (wrapSources) 0 else sourcesWidth
        val actions = measurables[1].measure(loose.copy(maxWidth = available.coerceAtLeast(0)))
        val top = if (wrapNav) nav.height + rowGap else 0
        val height = maxOf(actions.height, if (wrapNav) 0 else nav.height, if (wrapSources) 0 else sources?.height ?: 0)
        val bottom = if (wrapSources && sources != null) rowGap + sources.height else 0
        layout(width, top + height + bottom) {
            nav.placeRelative(-overhang, if (wrapNav) 0 else (height - nav.height) / 2)
            actions.placeRelative(start, top + (height - actions.height) / 2)
            sources?.placeRelative(width - sources.width, top + if (wrapSources) height + rowGap else (height - sources.height) / 2)
        }
    }
}

private val attachmentImagePath = Regex("/api/attachments/[a-zA-Z0-9_-]+/image")

internal fun effectiveUrl(baseUrl: String, attempt: Int): String {
    if (attempt <= 0 || !attachmentImagePath.matches(baseUrl.removePrefix(BuildConfig.BASE_URL.trimEnd('/')))) return baseUrl
    return if (attempt == 1) "$baseUrl?retry=1" else "$baseUrl?retry=$attempt&direct=1"
}

// .generated-image-shell + .generated-image-download：圆角 16、淡色内细线（浅色 .06 / 深色 .10）；
// 整图可点打开全屏查看器；右下角 36 圆形下载键（44 触控区、视觉端距底与末端均为 12，半透明黑底 .5、白色 20 图标、无阴影）。
@Composable
private fun GeneratedImage(
    image: GeneratedImageDto,
    postcardStart: Long?,
    onOpen: (GeneratedImageDto) -> Unit,
    onSave: (GeneratedImageDto) -> Unit,
) {
    val openDescription = stringResource(R.string.image_open)
    val downloadDescription = stringResource(R.string.image_download)
    val shape = RoundedCornerShape(16.dp)
    var attempt by remember(image.id) { mutableIntStateOf(0) }
    // The inline bytes and the later history URL refer to one attachment. Keep the
    // delivered source mounted for display, open and save even when the device goes offline.
    val source = remember(image.id, attempt) { image }
    var loaded by remember(image.id, attempt) { mutableStateOf(false) }
    var failed by remember(image.id, attempt) { mutableStateOf(false) }
    val requestUrl = remember(source.dataUrl, attempt) { effectiveUrl(source.dataUrl, attempt) }
    val displayedSource = source.copy(dataUrl = requestUrl)
    val fresh = postcardStart?.takeIf { attempt <= 2 }
    if (failed && attempt < 2 && effectiveUrl(source.dataUrl, 1) != source.dataUrl) {
        LaunchedEffect(image.id, attempt) {
            delay(if (attempt == 0) 500L else 800L)
            attempt++
        }
    } else if (failed) {
        Box(
            Modifier.fillMaxWidth().height(144.dp).clip(shape).background(Sm.Sidebar)
                .clickable(role = Role.Button) { attempt++ },
            Alignment.Center,
        ) { Text(stringResource(R.string.retry), color = Sm.Text) }
        return
    }
    Box(Modifier.fillMaxWidth().clip(shape)) {
        Box(
            Modifier
                .fillMaxWidth()
                .heightIn(min = if (!loaded && fresh == null) 144.dp else 0.dp)
                .clip(shape)
                .background(Sm.pick(Color(0xFFFCFCFC), Sm.Sidebar))
                .clickable(enabled = loaded, role = Role.Button) { onOpen(displayedSource) }
                .semantics { contentDescription = openDescription },
        ) {
            AsyncImage(
                model = remember(requestUrl) { imageModel(requestUrl) },
                contentDescription = null,
                contentScale = ContentScale.FillWidth,
                onSuccess = { loaded = true },
                onError = { failed = true },
                modifier = Modifier
                    .fillMaxWidth()
                    .drawBehind {
                        // 加载完成后在细边框内垫白底，避免深色模式下透明/半透明 PNG 变灰发黑。
                        if (loaded && size.width > 2f && size.height > 2f) {
                            drawRect(Color.White, Offset(1f, 1f), Size(size.width - 2f, size.height - 2f))
                        }
                    },
            )
            Box(
                Modifier
                    .matchParentSize()
                    .border(1.dp, Sm.pick(Color(0x0F0F172A), Color(0x1AFFFFFF)), shape),
            )
        }
        if (!loaded) {
            if (fresh != null) GeneratingImagePreview(fresh)
            return@Box
        }
        // 44dp 触控区包裹居中 36dp 圆形，视觉边缘距底与末端均为 12dp。
        Box(
            Modifier
                .align(Alignment.BottomEnd)
                .padding(end = 8.dp, bottom = 8.dp)
                .size(44.dp)
                .clip(CircleShape)
                .clickable(role = Role.Button) { onSave(displayedSource) }
                .semantics { contentDescription = downloadDescription },
            Alignment.Center,
        ) {
            Box(
                Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(Color(0x80000000)),
                Alignment.Center,
            ) {
                LucideIcon(Lucide.Download, 20.dp, Color.White)
            }
        }
        if (fresh != null) PaperReveal(Modifier.matchParentSize(), fresh)
    }
    if (loaded) {
        (image.modelLabel ?: source.modelLabel)?.let { label ->
            Text(stringResource(R.string.generated_by_model, label), color = Sm.Muted, fontSize = 12.sp, lineHeight = 16.sp)
        }
    }
}

/**
 * 生成图片的"下载"：存进相册的 Pictures，成功后用系统的"打开方式"打开（与笔记文件下载一致，提示用网页已有的 "Downloading…"）。
 * Android 8–9 先申请存储写入权限（清单里 maxSdkVersion=28）。
 */
@Composable
internal fun rememberImageSaver(): (GeneratedImageDto) -> Unit {
    val context = LocalContext.current
    val system = rememberSystemText()
    val currentSystem by rememberUpdatedState(system)
    var pending by remember { mutableStateOf<GeneratedImageDto?>(null) }
    // 在 App 级的作用域里存：这一回合滚出屏幕、或对账换了消息 ID 时，下载不被取消。
    val save: (GeneratedImageDto) -> Unit = { image ->
        val downloadingLabel = context.getString(R.string.downloading)
        val failedTemplate: (String) -> String = { detail -> context.getString(R.string.request_failed, detail) }
        val translator = currentSystem
        (context.applicationContext as? NoteFableApp)?.let { app ->
            app.scope.launch { saveImage(app, image, downloadingLabel, failedTemplate, translator) }
        }
    }
    val currentSave by rememberUpdatedState(save)
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val image = pending
        pending = null
        if (granted && image != null) currentSave(image)
    }
    return remember(context) {
        { image: GeneratedImageDto ->
            val needsPermission = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
            if (needsPermission) {
                pending = image
                permission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            } else {
                currentSave(image)
            }
        }
    }
}

private suspend fun saveImage(
    context: Context,
    image: GeneratedImageDto,
    downloadingLabel: String,
    failedMessage: (String) -> String,
    system: com.kakumine.notefable.data.SystemTextTranslator,
) {
    val app = context.applicationContext as? NoteFableApp ?: return
    Toast.makeText(context, downloadingLabel, Toast.LENGTH_SHORT).show()
    val (uri, mimeType) = try {
        ImageSaver.save(context, app.imageCaches.httpClient(app.api.httpClient), image, app.api::absoluteUrl)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Throwable) {
        val reason = system.localize(chatFailureDetail(e))
        Toast.makeText(context, failedMessage(reason), Toast.LENGTH_LONG).show()
        return
    }
    // 媒体库没扫到（Android 8–9 偶尔会）就不打开：file:// 地址交给别的 App 会抛 FileUriExposedException。图片已经存好了。
    if (uri == null) return
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mimeType).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    try {
        context.startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (_: ActivityNotFoundException) {
        // 没有能打开图片的 App：图片已经在相册里了。
    } catch (_: RuntimeException) {
        // 其它打不开的情况（如 FileUriExposedException）同样不影响已存好的图片。
    }
}

// 只有"报告"一个按钮的操作行（网页 ReportAnswerButton）：和操作行同样 36x36、左移 10.4、上距 6.4，旗子 16。
// 还没换成服务端 ID（local-N）的回答不显示。
@Composable
private fun ReportOnlyAction(messageId: String) {
    var open by remember { mutableStateOf(false) }
    val label = stringResource(R.string.report_answer)
    Box(
        Modifier.size(36.dp).clip(RoundedCornerShape(4.8.dp))
            .clickable { open = true }.semantics { contentDescription = label; role = Role.Button },
        Alignment.Center,
    ) {
        LucideIcon(FlagIcon, 16.dp, Sm.Muted, strokeWidth = 1.9f)
    }
    if (open) ReportDialog(ReportTarget.Answer(messageId), onClose = { open = false })
}
