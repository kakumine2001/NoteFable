package com.kakumine.notefable.ui

import android.content.ClipData
import android.util.LruCache
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.content.TransferableContent
import androidx.compose.foundation.content.consume
import androidx.compose.foundation.content.contentReceiver
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.runtime.SideEffect
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextLayoutResult
import kotlinx.coroutines.delay
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import com.kakumine.notefable.R
import com.kakumine.notefable.data.mergeTranscribedText
import com.kakumine.notefable.data.ChatQuote
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.ModelInfo
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.LocalFile
import com.mikepenz.markdown.m3.Markdown
import com.mikepenz.markdown.m3.markdownColor
import com.mikepenz.markdown.model.markdownPadding
import com.mikepenz.markdown.m3.markdownTypography
import kotlinx.coroutines.launch

// 以下数值来自网页端在 412x915 手机视口下的实测（见 docs/architecture/android-native.md 的对照表）。
private val PageGutter = 24.dp
private val TurnGap = 36.dp

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
internal fun ChatScreen(
    state: ChatUiState,
    voice: VoiceInput,
    input: String,
    onInputChange: (String) -> Unit,
    onMenu: () -> Unit,
    onNewChat: () -> Unit,
    onSend: (String) -> Unit,
    onStop: () -> Unit,
    onSelectModel: (String) -> Unit,
    onSelectReasoning: (String) -> Unit,
    onRetryMessages: () -> Unit,
    /** 在后台读出附件再加进输入栏；读的期间不能发送（见 ChatViewModel.importFiles）。 */
    onImportFiles: (suspend () -> List<LocalFile>) -> Unit,
    onRemoveFile: (String) -> Unit,
    onImageMode: (Boolean) -> Unit,
    onSwitchWorkspace: (Workspace) -> Unit,
    /** 上传失败的附件点了重试。 */
    onRetryUpload: (String) -> Unit = {},
    /** 改当前聊天的图标。 */
    onChangeIcon: (String?) -> Unit,
    account: AccountUiState = AccountUiState(),
    onRetrySession: () -> Unit = {},
    onSignIn: () -> Unit = {},
    onDismissGuestLimit: () -> Unit = {},
    onDismissUpgradeLimit: () -> Unit = {},
    onDismissStorageLimit: () -> Unit = {},
    onSearch: () -> Unit = {},
    onRevealDone: (Long) -> Unit = {},
    /** 添加笔记窗口打开时读自己的笔记列表（GET /api/pages）。 */
    loadNotes: suspend () -> List<ChatProjectNote> = { emptyList() },
    /** 已加载的工作区页面快照（打开「添加页面」时按需读取并后台刷新）。 */
    cachedNotes: () -> List<ChatProjectNote>? = { null },
    recentNotes: List<NotePageSummary> = emptyList(),
    onToggleRecentNote: (ChatProjectNote) -> Unit = {},
    onAttachPages: (List<ChatProjectNote>) -> Unit = {},
    onRemovePage: (String) -> Unit = {},
    /** 回答里选中文字点了「问 NoteFable」 / 点掉输入栏上方的引用。 */
    onQuote: (String) -> Unit = {},
    onRemoveQuote: () -> Unit = {},
    /** 顶栏「整理成笔记」：打开那个聊天的窗口。 */
    onCreatePage: (String) -> Unit = {},
    /** “＋”抽屉的「生成幻灯片」：用那个聊天开向导。 */
    onGenerateSlides: (String) -> Unit = {},
    /** 消息上的编辑、重新生成、版本切换、分支；为空时不显示。 */
    turnActions: TurnActions? = null,
    /** 项目主页 / 项目总览支持（与网页端对齐）。 */
    projectSurface: ProjectSurface? = null,
    hubProject: ChatProjectSummary? = null,
    activeSessionProject: ChatProjectSummary? = null,
    onOpenProject: (String) -> Unit = {},
    onOpenProjectsOverview: () -> Unit = {},
    hubBody: (@Composable () -> Unit)? = null,
    overviewBody: (@Composable () -> Unit)? = null,
) {
    var sheetOpen by rememberSaveable { mutableStateOf(false) }
    var attachOpen by rememberSaveable { mutableStateOf(false) }
    var pagesOpen by rememberSaveable { mutableStateOf(false) }
    var viewingImage by remember { mutableStateOf<ViewerImage?>(null) }
    val saveImage = rememberImageSaver()
    var composerFocused by remember { mutableStateOf(false) }
    // 每引用一次加 1：回答换 key 重建选区，选中的高亮消失。
    var quoteCount by remember { mutableIntStateOf(0) }
    val heroCharacterState = state.heroCharacterState(isTyping = composerFocused || input.isNotBlank())
    val activeReplyCharacterState = state.activeReplyCharacterState()
    val composerFocus = remember { FocusRequester() }
    val hubFocusTick = (projectSurface as? ProjectSurface.Hub)?.focusTick ?: 0L
    LaunchedEffect(hubFocusTick) {
        if (hubFocusTick > 0L) runCatching { composerFocus.requestFocus() }
    }
    val pickFiles = rememberFilePicker(onImportFiles)
    val pickQuickPhotos = rememberQuickPhotoPicker(onImportFiles)
    val context = LocalContext.current
    val pasteFiles: (List<android.net.Uri>, TransferableContent) -> Unit = { uris, content ->
        onImportFiles {
            // 键盘或剪贴板插入的文件，临时读取权限挂在 content 里的 InputContentInfo 上：拷贝期间一直引用着 content，
            // 免得它被回收、权限跟着失效；拷完再主动释放。
            try {
                withContext(Dispatchers.IO) { uris.mapNotNull { copyPastedFile(context, it) } }
            } finally {
                releaseKeyboardContentPermission(content)
            }
        }
    }
    val onProjectsOverview = projectSurface is ProjectSurface.Overview && overviewBody != null
    val onProjectHub = projectSurface is ProjectSurface.Hub && hubProject != null && hubBody != null
    val onProjectSurface = onProjectsOverview || onProjectHub
    LaunchedEffect(state.notice, state.filesError) {
        if (state.notice != null || state.filesError != null) voice.notice = null
    }
    // A refreshed project list can remove the visible hub without an explicit navigation action.
    DisposableEffect(hubProject?.id) { onDispose { voice.cancel() } }
    // 空白页（网页 emptyState：没有消息）：标题在页面中间，顶栏不放标题和"新建聊天"。读历史中 / 失败时不算。
    val isEmptyChat = !onProjectSurface && state.messages.isEmpty() && !state.messagesLoading && !state.messagesFailed
    // 聊天内查找（ChatFind.kt）：有消息的聊天里顶栏的搜索在这段聊天里找（网页顶栏同一个键）：顶栏换成查找栏，输入栏让位（草稿留着）。
    // 换了聊天、进了项目页、聊天在读取或变空时关掉；系统返回键先关查找。全局检索在侧栏顶部的搜索和空白新聊天的顶栏。
    val find = remember { ChatFindController() }
    val findSystemText = rememberSystemText()
    val findSessionKey = state.activeSessionId.orEmpty()
    val canFindInChat = !onProjectSurface && !state.messagesLoading && !state.messagesFailed && state.messages.isNotEmpty()
    val findOpen = canFindInChat && find.openFor == findSessionKey
    LaunchedEffect(findOpen) { if (!findOpen) find.close() }
    val findEntries = { find.entries(state.messages) { it.displayedAnswer(findSystemText) } }
    // 回答在流式输出、换了版本、重新生成：命中重新数（停一下再数，不跟着每个字跑），现在那处尽量留在原处。
    LaunchedEffect(findOpen, state.messages) {
        if (!findOpen || find.needle.isEmpty()) return@LaunchedEffect
        delay(250)
        find.refresh(findEntries())
    }
    BackHandler(enabled = findOpen) { find.close() }

    Scaffold(
        containerColor = Sm.Background,
        // 底部的系统栏/键盘留白交给输入栏自己处理，这样键盘弹出时输入栏贴着键盘。
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        topBar = {
            if (findOpen) NotePageFindBar(
                query = find.query,
                count = find.count,
                index = find.index,
                onQuery = { find.setQuery(it, findEntries()) },
                onStep = { forward -> find.step(forward) },
                onClose = { find.close() },
                label = stringResource(R.string.find_in_chat),
            ) else TopBar(
                title = state.activeTitle.takeIf { !isEmptyChat && !onProjectSurface },
                icon = state.activeIcon,
                onProjectsOverview = onProjectsOverview,
                hubProject = hubProject.takeIf { onProjectHub },
                activeSessionProject = activeSessionProject.takeIf { !onProjectSurface },
                onOpenProject = onOpenProject,
                onOpenProjectsOverview = onOpenProjectsOverview,
                // 网页的空白首页顶栏没有"新建聊天"，因为已经在新聊天里。
                showNewChat = !isEmptyChat,
                onMenu = onMenu,
                onNewChat = onNewChat,
                onChangeIcon = onChangeIcon,
                onSearch = if (canFindInChat) { { find.open(findSessionKey) } } else onSearch,
                searchLabel = stringResource(if (canFindInChat) R.string.find_in_chat else R.string.search_chats_and_notes),
            )
        },
    ) { inner ->
        Column(Modifier.padding(inner).fillMaxSize()) {
            Box(Modifier.weight(1f).fillMaxWidth()) {
                when {
                    onProjectsOverview -> overviewBody?.invoke()
                    onProjectHub -> hubBody?.invoke()
                    else -> androidx.compose.runtime.CompositionLocalProvider(
                        LocalTurnActions provides turnActions,
                        LocalOpenImageViewer provides { image -> viewingImage = image },
                        // 上传附件时引用不能改（ViewModel 不收），菜单里只去掉「问 NoteFable」，复制和全选照常（网页同样不显示）。
                        LocalQuoteSelection provides remember(quoteCount, onQuote) {
                            QuoteSelection(
                                onQuote = { text ->
                                    onQuote(text)
                                    quoteCount++
                                    // 接着打提问：聚焦输入栏，弹出键盘。
                                    composerFocus.requestFocus()
                                },
                                resetKey = quoteCount,
                            )
                        }.takeIf { state.upload == null },
                    ) {
                        MessageList(
                            state = state,
                            hasDraft = input.isNotBlank(),
                            heroCharacterState = heroCharacterState,
                            activeReplyCharacterState = activeReplyCharacterState,
                            onRetry = onRetryMessages,
                            onSwitchWorkspace = onSwitchWorkspace,
                            onRevealDone = onRevealDone,
                            find = find.takeIf { findOpen },
                            recentNotes = if (recentNotes.isEmpty()) null else {
                                {
                                    ChatRecentNotes(
                                        pages = recentNotes, selected = state.attachedPages, enabled = state.upload == null,
                                        onToggle = { onToggleRecentNote(it); composerFocus.requestFocus() },
                                        onOpen = LocalOpenNote.current, onViewAll = { onSwitchWorkspace(Workspace.Notes) },
                                    )
                                }
                            },
                        )
                    }
                }
            }
            val guestLimit = state.guestLimit
            val storageLimit = state.storageLimit
            // 查找时输入栏让位：消息列表停在系统栏 / 键盘上面。
            if (findOpen) Spacer(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)))
            else if (!onProjectsOverview) Composer(
                voice = voice,
                // 存储空间不够（网页 StorageLimitPrompt）优先：总要说明原因。
                prompt = if (storageLimit != null) {
                    {
                        StorageLimitPrompt(
                            limit = storageLimit,
                            account = account,
                            attachmentsLost = state.files.isNotEmpty(),
                            onSignIn = onSignIn,
                            onClose = onDismissStorageLimit,
                        )
                    }
                } else
                // 未登录撞到上限：网页只在服务端开了登录、且还没登录时显示（GuestLimitPrompt 里的判断）。
                if (guestLimit != null && account.configured && account.user == null) {
                    {
                        GuestLimitPrompt(
                            kind = guestLimit,
                            attachmentsLost = state.files.isNotEmpty() || state.attachedPages.isNotEmpty(),
                            onSignIn = onSignIn,
                            onClose = onDismissGuestLimit,
                        )
                    }
                } else state.upgradeLimit?.takeIf { account.user != null }?.let { upgradeLimit ->
                    {
                        UpgradeLimitPrompt(
                            kind = upgradeLimit,
                            onClose = onDismissUpgradeLimit,
                        )
                    }
                },
                input = input,
                onInputChange = onInputChange,
                sending = state.sending,
                stopping = state.stopping,
                checkingSession = state.checkingSession,
                retrySession = account.retrySession,
                canSend = state.canStartTurn && state.filesError == null && state.importing == 0 && !state.uploadsPending,
                modelLabel = state.selectedModel?.displayLabel(),
                effortLabel = state.selectedReasoning?.let { reasoningLabel(it) },
                files = state.files,
                uploads = state.uploads,
                pages = state.attachedPages,
                quote = state.quote,
                onRemoveQuote = onRemoveQuote,
                upload = state.upload,
                imageMode = state.imageMode,
                placeholderOverride = hubProject?.takeIf { onProjectHub && !state.imageMode }?.let {
                    stringResource(R.string.sb_ask_in_project, it.name)
                },
                error = if (account.retrySession) stringResource(R.string.signin_error_offline)
                else state.filesError?.let { attachErrorText(it) } ?: when (val notice = state.notice) {
                    is ComposerNotice.Rejected -> attachErrorText(notice.error)
                    ComposerNotice.UploadFailed -> stringResource(R.string.upload_attachment_failed)
                    ComposerNotice.LoadFailed -> stringResource(R.string.messages_load_failed)
                    ComposerNotice.IconFailed -> stringResource(R.string.em_chat_icon_failed)
                    ComposerNotice.LinkFailed -> stringResource(R.string.messages_load_failed)
                    ComposerNotice.PagesInImageMode -> stringResource(R.string.err_pages_image_mode)
                    // 网页 msg("You can attach up to 5 pages to a message.")，译文在系统文词典里（服务端也用这句）。
                    ComposerNotice.TooManyPages -> rememberSystemText().localize(TOO_MANY_PAGES)
                    // 编辑、重新生成、切换版本、分支没成功：服务端或字典里的原句，按语言显示。
                    is ComposerNotice.Failed ->
                        if (notice.detail == CONNECTION_FAILED) stringResource(R.string.check_connection) else rememberSystemText().localize(notice.detail)
                    null -> null
                },
                onSend = { if (account.retrySession) onRetrySession() else onSend(input) },
                onStop = onStop,
                onModelClick = { sheetOpen = true },
                onAddClick = { attachOpen = true },
                onLongAddClick = pickQuickPhotos,
                onRemoveFile = onRemoveFile,
                onRetryUpload = onRetryUpload,
                onRemovePage = onRemovePage,
                onImageModeOff = { onImageMode(false) },
                onPasteFiles = pasteFiles,
                onFocusChange = { composerFocused = it },
                focus = composerFocus,
            )
        }
    }

    if (sheetOpen) {
        ModelSheet(state, onSelectModel, onSelectReasoning, onDismiss = { sheetOpen = false })
    }
    if (attachOpen) {
        AttachSheet(
            imageMode = state.imageMode,
            onPickFiles = pickFiles,
            onAttachPages = { pagesOpen = true },
            onToggleImageMode = { onImageMode(!state.imageMode) },
            // 网页：有消息的已保存聊天才有；当前聊天在发送（含上传附件）时不能点，最后的回答还没存下。
            onCreatePage = state.activeSessionId?.takeIf { !isEmptyChat }?.let { id -> { onCreatePage(id) } },
            createPageEnabled = !state.sending && state.upload == null,
            onGenerateSlides = state.activeSessionId?.takeIf { !isEmptyChat }?.let { id -> { onGenerateSlides(id) } },
            onDismiss = { attachOpen = false },
        )
    }
    if (pagesOpen) {
        AttachPagesDialog(
            initial = state.attachedPages,
            loadNotes = loadNotes,
            onClose = { pagesOpen = false },
            onAttach = onAttachPages,
            initialPages = cachedNotes,
        )
    }
    viewingImage?.let { image ->
        ImageViewerDialog(
            image = image,
            onSave = saveImage,
            onDismiss = { viewingImage = null },
        )
    }
}

/** 网页 msg("You can attach up to 5 pages to a message.")：英文原句，界面经系统文词典翻译。 */
private const val TOO_MANY_PAGES = "You can attach up to 5 pages to a message."

// ---------------------------------------------------------------------------------------------
// 顶栏：高 56，左右内边距 10.4，图标按钮 40x40（图标 20，圆角 4.8），标题 14sp 灰。

@Composable
private fun TopBar(
    title: String?,
    icon: String?,
    onProjectsOverview: Boolean,
    hubProject: ChatProjectSummary?,
    activeSessionProject: ChatProjectSummary?,
    onOpenProject: (String) -> Unit,
    onOpenProjectsOverview: () -> Unit,
    showNewChat: Boolean,
    onMenu: () -> Unit,
    onNewChat: () -> Unit,
    onChangeIcon: (String?) -> Unit,
    onSearch: () -> Unit,
    /** 有消息的聊天里是 Find in chat（聊天内查找），其余是全局检索。 */
    searchLabel: String,
) {
    Row(
        Modifier.fillMaxWidth().statusBarsPadding().height(56.dp).padding(horizontal = 10.4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TopIconButton(Lucide.Menu, stringResource(R.string.open_menu), onMenu)
        when {
            onProjectsOverview -> {
                Spacer(Modifier.width(12.dp))
                Text(
                    stringResource(R.string.projects),
                    modifier = Modifier.weight(1f),
                    color = Sm.Ink,
                    fontSize = 15.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            hubProject != null -> {
                Spacer(Modifier.width(8.dp))
                Row(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = onOpenProjectsOverview)
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    LucideIcon(Lucide.ChevronLeft, 15.dp, Sm.Muted)
                    ProjectBadge(icon = hubProject.icon, color = hubProject.color, size = ProjectBadgeSize.Sm)
                    Text(
                        hubProject.name,
                        color = Sm.Ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            title != null -> {
                Spacer(Modifier.width(8.dp))
                if (activeSessionProject != null) {
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { onOpenProject(activeSessionProject.id) }
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        ProjectBadge(icon = activeSessionProject.icon, color = activeSessionProject.color, size = ProjectBadgeSize.Sm)
                        LucideIcon(Lucide.ChevronRight, 13.dp, Sm.Faint)
                    }
                }
                ChatIconButton(icon, onChangeIcon, Modifier.size(38.dp), RoundedCornerShape(4.dp)) {
                    if (icon != null) Text(icon, fontSize = 18.sp, lineHeight = 18.sp)
                    else LucideIcon(Lucide.MessageSquareText, 15.dp, Sm.Muted)
                }
                Text(
                    title,
                    modifier = Modifier.weight(1f).padding(start = 4.dp, end = 6.dp),
                    color = Sm.Muted,
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            else -> {
                Spacer(Modifier.weight(1f))
            }
        }
        // 右侧按钮组（gap 8）：搜索在"新建聊天"前面，空白首页只有搜索（Batch 4）。
        TopIconButton(Lucide.Search, searchLabel, onSearch)
        if (showNewChat) {
            Spacer(Modifier.width(8.dp))
            TopIconButton(Lucide.Plus, stringResource(R.string.new_chat), onNewChat)
        }
    }
}

@Composable
internal fun TopIconButton(
    paths: List<String>,
    description: String,
    onClick: () -> Unit,
    iconSize: androidx.compose.ui.unit.Dp = 20.dp,
    enabled: Boolean = true,
) {
    Box(
        Modifier.size(40.dp).clip(RoundedCornerShape(4.8.dp)).clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = description; role = Role.Button },
        Alignment.Center,
    ) {
        LucideIcon(paths, iconSize, Sm.Muted)
    }
}

// ---------------------------------------------------------------------------------------------
// 消息列表

@Composable
private fun MessageList(
    state: ChatUiState,
    hasDraft: Boolean,
    heroCharacterState: CharacterState,
    activeReplyCharacterState: CharacterState,
    onRetry: () -> Unit,
    onSwitchWorkspace: (Workspace) -> Unit,
    onRevealDone: (Long) -> Unit,
    /** 聊天内查找开着时的状态（涂色、滚到现在那处）；没开时是 null。 */
    find: ChatFindController?,
    recentNotes: (@Composable () -> Unit)?,
) {
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    // 和网页一样按"是否跟着最新内容"决定回答变长时要不要贴住底部（page.tsx 的 followBottomRef）：
    // 打开会话、发出新消息、点"滚动到底部"时跟随；用户一滚（拖动、滚轮、无障碍滚动）离开底部就停止，
    // 滚动停在底部 2 以内又跟随。判断规则在 followAction（ChatFollow.kt）。
    val follow = remember { mutableStateOf(true) }
    // "滚动到底部"按钮自己发起的滚动：不能当成用户往回滚而停止跟随。
    val programmaticScroll = remember { mutableStateOf(false) }
    val lastIndex = state.messages.lastIndex
    // 检索结果 / 链接要定位到某条消息：定位完之前不贴底（网页 openChatFromLink 关掉 pinToBottom）。
    val revealPending = rememberUpdatedState(state.reveal != null && state.reveal.sessionId == state.activeSessionId)
    LaunchedEffect(state.activeSessionId, state.messages.size) { follow.value = true }
    LaunchedEffect(listState) {
        listState.interactionSource.interactions.collect { interaction ->
            when (interaction) {
                is DragInteraction.Start -> follow.value = false
                is DragInteraction.Stop, is DragInteraction.Cancel ->
                    if (distanceToBottom(listState) <= with(density) { 2.dp.toPx() }) follow.value = true
            }
        }
    }
    LaunchedEffect(listState) {
        val threshold = with(density) { 2.dp.toPx() }
        snapshotFlow {
            followAction(
                following = follow.value,
                distanceToBottomPx = distanceToBottom(listState),
                thresholdPx = threshold,
                scrolling = listState.isScrollInProgress,
                programmaticScroll = programmaticScroll.value,
                hasItems = listState.layoutInfo.totalItemsCount > 0,
                revealPending = revealPending.value,
            )
        }.collect { action ->
            when (action) {
                FollowAction.Follow -> follow.value = true
                FollowAction.Unfollow -> follow.value = false
                // 回答在列表没重组时也会变高（Markdown 异步排版），或刚开始跟随：补一次贴底。
                FollowAction.Pin -> listState.requestScrollToItem(listState.layoutInfo.totalItemsCount - 1, PIN_TO_END)
                FollowAction.None -> Unit
            }
        }
    }
    // 跟随时，在这一帧的测量之前就把位置定到最底部：新增的文字直接出现在底部，不会先跳一下。
    SideEffect {
        if (follow.value && !revealPending.value && lastIndex >= 0 && !listState.isScrollInProgress) {
            listState.requestScrollToItem(lastIndex, PIN_TO_END)
        }
    }
    val atBottom by remember {
        derivedStateOf { distanceToBottom(listState) <= with(density) { 8.dp.toPx() } }
    }
    // 检索结果 / 链接：读完后滚到那条消息并闪一下（见 SearchScreen.kt 的 revealMessage）。
    // 滚到了就停止跟随，免得马上被拉回底部；消息已不存在就恢复跟随，停在最底部。
    val flash = revealMessage(state, listState, onRevealed = { found -> follow.value = !found }, onRevealDone = onRevealDone)
    // 聊天内查找：换了词、上一处 / 下一处时，先让那条消息出现在列表里（不在可视区时跳过去），再由那段文字自己滚进可视区
    // （ChatFindReveal）。不再跟随底部。
    var findRevealToken by remember { mutableIntStateOf(0) }
    val findTick = find?.revealTick ?: 0
    LaunchedEffect(findTick) {
        val target = find?.current
        if (findTick == 0 || target == null) return@LaunchedEffect
        val index = state.messages.indexOfFirst { it.key == target.messageKey }
        if (index < 0) return@LaunchedEffect
        follow.value = false
        if (listState.layoutInfo.visibleItemsInfo.none { it.index == index }) listState.scrollToItem(index)
        findRevealToken = findTick
    }
    val findHighlight = find?.highlight

    when {
        state.messagesLoading -> Box(Modifier.fillMaxSize(), Alignment.Center) {
            CircularProgressIndicator(Modifier.size(24.dp), color = Sm.Muted, strokeWidth = 2.dp)
        }
        state.messagesFailed -> Column(
            Modifier.fillMaxSize().padding(PageGutter),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text(stringResource(R.string.messages_load_failed), color = Sm.Muted, fontSize = 15.sp)
            TextButton(onClick = onRetry) { Text(stringResource(R.string.retry), color = Sm.Blue) }
        }
        // 空白首页：网页手机版在顶栏下方放 Chat / Note 切换（左右 24、上距 4），标题在剩下的空间里居中；
        // 内容超过可用高度（如无障碍大字号或软键盘弹出）时从顶部开始滚动，保证主标题初始可见、下方快捷区可滚达。
        state.messages.isEmpty() -> BoxWithConstraints(Modifier.fillMaxSize()) {
            val showMascot = recentNotes == null || maxHeight >= 400.dp
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).heightIn(min = maxHeight),
                verticalArrangement = Arrangement.SpaceBetween) {
                WorkspaceSwitch(Workspace.Chat, onSwitchWorkspace, Modifier.padding(start = PageGutter, end = PageGutter, top = 4.dp))
                EmptyState(state.activeTitle.takeIf { state.activeSessionId != null }, hasDraft,
                    heroCharacterState, reserveBottomSpace = recentNotes == null,
                    showMascot = showMascot)
                if (recentNotes != null) Box(Modifier.padding(start = PageGutter, end = PageGutter, bottom = 4.dp)) { recentNotes() }
                else Spacer(Modifier.height(0.dp))
            }
        }
        else -> Box(Modifier.fillMaxSize()) {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                // 左右 24；顶部 4（顶栏下方）；底部 96 = 网页消息列自己的 pb-12（48）+ 输入栏区顶部"滚动到底部"那一行
                // （按钮 40 + 下距 8；手机宽度下按钮隐藏时也只是透明，照样占位）。
                contentPadding = PaddingValues(start = PageGutter, end = PageGutter, top = 4.dp, bottom = ListBottomPadding),
                verticalArrangement = Arrangement.spacedBy(TurnGap),
            ) {
                itemsIndexed(state.messages, key = { _, it -> it.key }) { index, message ->
                    // 生成图片的提问不能编辑（改写后会按文字回答重做；网页 page.tsx 的 canEdit）。
                    val reply = state.messages.getOrNull(index + 1)
                    val canEdit = !(reply != null && reply.role == MessageRole.Assistant && reply.isImageAnswer)
                    // 查找时每条消息只拿到和自己有关的“现在那处”：换到别的消息的命中时这一条不用重画。
                    val findRow = findHighlight?.let { highlight ->
                        val mine = highlight.current?.takeIf { it.messageKey == message.key }
                        ChatFindRow(message.key, highlight.copy(current = mine), if (mine != null) findRevealToken else 0)
                    }
                    CompositionLocalProvider(LocalChatFindRow provides findRow) {
                        Box(Modifier.revealFlash(flash?.takeIf { it.messageId == message.id })) {
                            if (message.role == MessageRole.User) {
                                val rejected = state.rejectedEdit?.takeIf { it.messageId == message.id }
                                UserTurn(message, canEdit, rejected?.text, if (rejected != null) state.rejectedEditToken else 0L)
                            } else {
                                val turnState = if (index == state.messages.lastIndex) activeReplyCharacterState else CharacterState.Idle
                                AssistantTurn(message, message.answerModelLabel(state.models), turnState)
                            }
                        }
                    }
                }
            }
            ScrollToBottomButton(
                visible = !atBottom,
                modifier = Modifier.align(Alignment.BottomCenter),
                onClick = {
                    follow.value = true
                    scope.launch {
                        // 生成中直接跳到底（动画追不上变长的末尾），否则平滑滚动，和网页 scrollChatToBottom 一样。
                        val index = state.messages.lastIndex.coerceAtLeast(0)
                        val lastVisible = listState.layoutInfo.visibleItemsInfo.any { it.index == index }
                        programmaticScroll.value = true
                        try {
                            if (state.sending || !lastVisible) listState.scrollToItem(index, PIN_TO_END)
                            else listState.animateScrollBy(distanceToBottom(listState).toFloat())
                        } finally {
                            programmaticScroll.value = false
                        }
                    }
                },
            )
        }
    }
}

/** 网页消息列的 pb-12（48）+ 输入栏区顶部"滚动到底部"那一行（40 + 8）。 */
private val ListBottomPadding = 96.dp

/** 足够大的偏移：定位到最后一项后由列表自己收回到"刚好看到末尾"。 */
private const val PIN_TO_END = 1_000_000

/** 列表末尾（含底部内边距）离可视区底边还有多少像素。最后一项不在可视区时返回一个很大的数。 */
private fun distanceToBottom(state: LazyListState): Int {
    val info = state.layoutInfo
    val last = info.visibleItemsInfo.lastOrNull() ?: return 0
    if (last.index < info.totalItemsCount - 1) return Int.MAX_VALUE / 2
    return (last.offset + last.size + info.afterContentPadding - info.viewportEndOffset).coerceAtLeast(0)
}

// "滚动到底部"（.notion-scroll-bottom 里的 .notion-icon-button）：40 的白底按钮、圆角 4.8、--notion-shadow
// （0 4 14 .12 + 1px .05 的细环），ArrowDown 20 / 描边 2.1 灰。位于输入栏区顶部、和下面隔 8；离开底部时 150ms 淡入 + 从 .95 放大。
@Composable
private fun ScrollToBottomButton(visible: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val progress by animateFloatAsState(if (visible) 1f else 0f, tween(150, easing = FastOutSlowInEasing), label = "scroll-bottom")
    if (progress == 0f) return
    val label = stringResource(R.string.scroll_to_bottom)
    val shape = RoundedCornerShape(4.8.dp)
    // 网页里按钮在输入栏区的上内边距 12 之下；原生输入栏区上内边距也是 12，按钮放在列表底部再往下 4，下沿离输入栏内容正好 8。
    Box(
        modifier.offset(y = 4.dp).graphicsLayer {
            alpha = progress
            val scale = 0.95f + 0.05f * progress
            scaleX = scale
            scaleY = scale
        }
            .size(40.dp)
            .shadow(6.dp, shape, ambientColor = Color(0x1F0F0F0F), spotColor = Color(0x1F0F0F0F))
            .background(Sm.Surface, shape)
            .border(1.dp, Sm.Ring, shape)
            .clip(shape)
            .clickable(enabled = visible, onClick = onClick)
            .semantics { contentDescription = label; role = Role.Button },
        Alignment.Center,
    ) {
        LucideIcon(Lucide.ArrowDown, 20.dp, Sm.Muted, strokeWidth = 2.1f)
    }
}

// 空白首页：左对齐的"AI 角色（48×51）+ 32sp 粗体标题"同行排布，下面一行 17sp 灰色说明，整体在可用区域里垂直居中。
// 网页的消息列容器自带 48 的底部内边距，居中的是"标题块 + 48"；手机宽度（< 640）下输入栏区顶部那一行"滚动到底部"
// （40 + 8）在空白首页也只是透明、照样占位（只有 ≥ 640 才 display: none）。所以这里底部留 48 + 48，标题的位置才和网页一致。
@Composable
private fun EmptyState(
    title: String?,
    hasDraft: Boolean,
    characterState: CharacterState,
    reserveBottomSpace: Boolean,
    showMascot: Boolean,
) {
    Column(
        Modifier.fillMaxWidth().padding(start = PageGutter, end = PageGutter, top = 12.dp, bottom = if (reserveBottomSpace) ListBottomPadding else 0.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            // 与标题同行的 AI 角色（网页手机端 .nf-mascot-stage：48 × 51，右距 10）；跟随真实输入与会话状态反馈。
            if (showMascot) {
                Mascot(lookDown = hasDraft, state = characterState, size = 48.dp)
                Spacer(Modifier.width(10.dp))
            }
            DisplayHeading(
                text = title ?: stringResource(R.string.new_chat),
                maxFontSize = 32.sp,
                minFontSize = 24.sp,
                lineHeightRatio = 36.8f / 32f,
                letterSpacingRatio = -1.28f / 32f,
                fontWeight = FontWeight.Bold,
                color = Sm.Ink,
                modifier = Modifier.weight(1f),
            )
        }
        Text(
            stringResource(R.string.empty_hint),
            modifier = Modifier.padding(top = 8.8.dp),
            color = Sm.Muted,
            fontSize = 17.sp,
            lineHeight = 27.2.sp,
        )
    }
}

// 角色标签：12sp 等宽、大写、字距 .06em、灰色，和下面的内容隔 7.2。
internal val RoleLabelBase get() = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontSize = 12.sp,
    lineHeight = 18.sp,
    fontWeight = FontWeight.Medium,
    letterSpacing = 0.72.sp,
    color = Sm.Muted,
)

// 回答头部的模型名：网页 .notion-role-model，正文字体 13px、500、无字距、灰色。
internal val AssistantModelLabel get() = RoleLabelBase.copy(fontFamily = FontFamily.Default, fontSize = 13.sp, letterSpacing = 0.sp)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UserTurn(message: UiMessage, canEdit: Boolean, editDraft: String?, editToken: Long = 0L) {
    // 提问上方没有标签（网页只给回答显示"NoteFable · 模型名"）。
    // 与网页 / iOS 及主流 AI 客户端一致：整体靠行尾对齐，图片/文件/页面独立排在文字气泡上方，纯图不出空气泡。
    val actions = LocalTurnActions.current
    // 正在这条提问里直接改写（网页 chat-message.tsx 的 editing）。
    // 被拒绝的改写（editDraft）回来时，编辑框带着那段文字重新打开（editToken 区分连续同文案失败）。
    var editing by rememberSaveable(message.key, editDraft, editToken) { mutableStateOf(editDraft != null) }
    val images = message.attachments.filter { it.dataUrl != null && it.mimeType.startsWith("image/") }
    val files = message.attachments.filterNot { it in images }

    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val columnWidthDp = maxWidth.value
        val bubbleMaxWidth = UserAttachmentLayout.bubbleMaxWidthDp(columnWidthDp).dp
        val attachMaxWidth = minOf(maxWidth * 0.88f, 560.dp)

        Column(
            Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (images.isNotEmpty()) {
                UserTurnImages(images, columnWidthDp, attachMaxWidth)
            }
            if (files.isNotEmpty()) {
                FlowRow(
                    Modifier.widthIn(max = attachMaxWidth),
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    files.forEach { file -> SentFileCard(file) }
                }
            }
            if (message.pages.isNotEmpty()) {
                val label = stringResource(R.string.attached_pages)
                val openNote = LocalOpenNote.current
                FlowRow(
                    Modifier.widthIn(max = attachMaxWidth).semantics { contentDescription = label },
                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    message.pages.forEach { page -> PageChip(page, removable = false) { openNote(page.id) } }
                }
            }
            if (editing && actions != null) {
                Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Sm.UserBubble)
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                ) {
                    UserMessageEditor(
                        editDraft ?: message.content,
                        busy = actions.busy,
                        onCancel = {
                            editing = false
                            if (editDraft != null) actions.dismissEditDraft()
                        },
                    ) { text ->
                        editing = false
                        actions.edit(message.id, text)
                    }
                }
            } else if (message.content.isNotEmpty()) {
                // 提问文字气泡：按内容自适应宽度（上限 82% / 560dp）、20dp 圆角、内边距 10×16、字 15 / 行高 28。
                val (quote, body) = remember(message.content) { ChatQuote.split(message.content) }
                Column(
                    Modifier
                        .widthIn(max = bubbleMaxWidth)
                        .clip(RoundedCornerShape(20.dp))
                        .background(Sm.UserBubble)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    SelectionContainer {
                        Column {
                            // 聊天内查找：引用和正文各是一个单元，命中处涂底色，现在那处滚进可视区（ChatFind.kt）。
                            if (quote != null) {
                                val quoteSpans = chatFindSpans(ChatFind.USER_QUOTE, quote)
                                val quoteRequester = remember { BringIntoViewRequester() }
                                ChatFindReveal(quoteRequester, quoteSpans)
                                QuoteText(
                                    quote, Modifier.padding(bottom = 8.dp), maxLines = Int.MAX_VALUE,
                                    textModifier = Modifier.bringIntoViewRequester(quoteRequester), find = quoteSpans,
                                )
                            }
                            val bodySpans = chatFindSpans(ChatFind.USER_BODY, body)
                            val bodyRequester = remember { BringIntoViewRequester() }
                            val bodyLayout = remember { mutableStateOf<TextLayoutResult?>(null) }
                            ChatFindReveal(bodyRequester, bodySpans) { bodyLayout.value }
                            Text(
                                AnnotatedString(body).withFind(bodySpans),
                                color = Sm.Text, fontSize = 15.sp, lineHeight = 28.sp,
                                modifier = Modifier.bringIntoViewRequester(bodyRequester),
                                onTextLayout = { bodyLayout.value = it },
                            )
                        }
                    }
                }
            }
            // 复制、编辑、版本切换：已经保存到服务端的提问才有（网页 isSavedMessageId），靠行尾排在气泡下方。
            if (actions != null && !editing && !message.id.startsWith("local-")) {
                UserTurnActions(message, actions, canEdit, onEdit = { editing = true })
            }
        }
    }
}

/** 跨 LazyColumn 复用保留已解码单图的自然宽高，避免向上翻回或本地→服务端切址时回退 200×200 造成列表跳动。 */
private object UserImageSizeCache {
    private val cache = LruCache<String, Pair<Int, Int>>(128)

    fun get(id: String, url: String): Pair<Int, Int>? = synchronized(cache) {
        cache.get(url) ?: cache.get(id)
    }

    fun put(id: String, url: String, size: Pair<Int, Int>) = synchronized(cache) {
        cache.put(url, size)
        cache.put(id, size)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UserTurnImages(
    images: List<com.kakumine.notefable.data.AttachmentDto>,
    columnWidthDp: Float,
    attachMaxWidth: androidx.compose.ui.unit.Dp,
) {
    val openViewer = LocalOpenImageViewer.current
    val openImageLabel = stringResource(R.string.image_open)
    val imageLabel = stringResource(R.string.sb_image_label)
    val cornerRadius = UserAttachmentLayout.imageCornerRadiusDp(images.size).dp
    val hairline = Sm.pick(Color(0x0F0F172A), Color(0x1AFFFFFF))
    val placeholder = Sm.pick(Color(0xFFFCFCFC), Color(0xFF202020))

    if (images.size == 1) {
        val image = images.first()
        val url = image.dataUrl ?: return
        var naturalSize by remember(image.id) { mutableStateOf(UserImageSizeCache.get(image.id, url)) }
        var loaded by remember(url) { mutableStateOf(false) }
        val cardSize = UserAttachmentLayout.singleImageSizeDp(naturalSize?.first, naturalSize?.second, columnWidthDp)
        val shape = RoundedCornerShape(cornerRadius)
        AsyncImage(
            model = remember(url) { imageModel(url) },
            contentDescription = image.filename.ifBlank { openImageLabel },
            contentScale = ContentScale.Crop,
            onSuccess = { success ->
                loaded = true
                val img = success.result.image
                if (img.width > 0 && img.height > 0) {
                    val resolved = img.width to img.height
                    UserImageSizeCache.put(image.id, url, resolved)
                    naturalSize = resolved
                }
            },
            modifier = Modifier
                .size(width = cardSize.widthDp.dp, height = cardSize.heightDp.dp)
                .clip(shape)
                .background(placeholder)
                .drawBehind {
                    if (loaded && size.width > 2f && size.height > 2f) {
                        drawRect(Color.White, Offset(1f, 1f), Size(size.width - 2f, size.height - 2f))
                    }
                }
                .border(1.dp, hairline, shape)
                .clickable(role = Role.Button) {
                    openViewer(
                        ViewerImage(
                            id = image.id,
                            dataUrl = url,
                            mimeType = image.mimeType,
                            alt = image.filename.ifBlank { imageLabel },
                        ),
                    )
                }
                .semantics { contentDescription = openImageLabel },
        )
    } else {
        val side = UserAttachmentLayout.multiImageSideDp(images.size, columnWidthDp).dp
        val shape = RoundedCornerShape(cornerRadius)
        FlowRow(
            Modifier.widthIn(max = attachMaxWidth),
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            images.forEach { image ->
                val url = image.dataUrl ?: return@forEach
                var loaded by remember(url) { mutableStateOf(false) }
                AsyncImage(
                    model = remember(url) { imageModel(url) },
                    contentDescription = image.filename.ifBlank { openImageLabel },
                    contentScale = ContentScale.Crop,
                    onSuccess = { loaded = true },
                    modifier = Modifier
                        .size(side)
                        .clip(shape)
                        .background(placeholder)
                        .drawBehind {
                            if (loaded && size.width > 2f && size.height > 2f) {
                                drawRect(Color.White, Offset(1f, 1f), Size(size.width - 2f, size.height - 2f))
                            }
                        }
                        .border(1.dp, hairline, shape)
                        .clickable(role = Role.Button) {
                            openViewer(
                                ViewerImage(
                                    id = image.id,
                                    dataUrl = url,
                                    mimeType = image.mimeType,
                                    alt = image.filename.ifBlank { imageLabel },
                                ),
                            )
                        }
                        .semantics { contentDescription = openImageLabel },
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// 输入栏（.notion-composer）：外边距 10.4 / 上 12 / 下 16，白底、1px 描边、圆角 16、内边距 10。

@OptIn(ExperimentalLayoutApi::class, ExperimentalFoundationApi::class)
@Composable
private fun Composer(
    voice: VoiceInput,
    prompt: (@Composable () -> Unit)?,
    input: String,
    onInputChange: (String) -> Unit,
    sending: Boolean,
    stopping: Boolean,
    checkingSession: Boolean,
    retrySession: Boolean,
    canSend: Boolean,
    modelLabel: String?,
    effortLabel: String?,
    files: List<LocalFile>,
    uploads: Map<String, FileUpload>,
    pages: List<ChatProjectNote>,
    quote: String?,
    onRemoveQuote: () -> Unit,
    upload: UploadProgress?,
    imageMode: Boolean,
    placeholderOverride: String? = null,
    error: String?,
    onSend: () -> Unit,
    onStop: () -> Unit,
    onModelClick: () -> Unit,
    onAddClick: () -> Unit,
    onLongAddClick: () -> Unit = {},
    onRemoveFile: (String) -> Unit,
    onRetryUpload: (String) -> Unit,
    onRemovePage: (String) -> Unit,
    onImageModeOff: () -> Unit,
    onPasteFiles: (List<android.net.Uri>, TransferableContent) -> Unit,
    onFocusChange: (Boolean) -> Unit = {},
    focus: FocusRequester,
) {
    var focused by remember { mutableStateOf(false) }
    // 输入框用 TextFieldState（粘贴图片要用 contentReceiver，只有这种输入框支持）；草稿仍在 ViewModel 里，两边同步：
    // 打字时把文字交给 ViewModel；ViewModel 自己改了草稿（发出后清空、上限时放回被拒的原文）时再写回输入框。
    val field = rememberTextFieldState(input)
    VoiceLifecycle(voice)
    LaunchedEffect(sending, upload) {
        if (sending || upload != null) voice.cancel()
    }
    var pushed by remember { mutableStateOf(input) }
    LaunchedEffect(field) {
        snapshotFlow { field.text.toString() }.collect { text ->
            if (text != pushed) {
                pushed = text
                onInputChange(text)
            }
        }
    }
    LaunchedEffect(input) {
        if (input != pushed) {
            pushed = input
            field.setTextAndPlaceCursorAtEnd(input)
        }
    }
    val context = LocalContext.current
    val shape = RoundedCornerShape(16.dp)
    val insets = WindowInsets.navigationBars.union(WindowInsets.ime)
    // 对应网页的 padding-bottom: max(1rem, safe-area)；键盘弹出时贴着键盘留 16。
    val density = LocalDensity.current
    val navBottom = with(density) { WindowInsets.navigationBars.getBottom(density).toDp() }
    val bottomPad = if (WindowInsets.isImeVisible) 16.dp else (16.dp - navBottom).coerceAtLeast(0.dp)

    Column(
        Modifier.fillMaxWidth().windowInsetsPadding(insets)
            .padding(start = 10.4.dp, end = 10.4.dp, top = 12.dp, bottom = bottomPad),
    ) {
        prompt?.invoke()
        val voiceError = when (val notice = voice.notice) {
            is VoiceNotice.Local -> stringResource(notice.message)
            is VoiceNotice.Server -> rememberSystemText().localize(notice.message)
            null -> null
        }
        (voiceError ?: error)?.let { ComposerError(it) }
        // 网页：引用在最上面，笔记在附件上面；发送前准备附件时引用和笔记不能移除。附件随时可以点掉（上传中的会停掉）。
        if (quote != null) ComposerQuote(quote, enabled = upload == null, onRemove = onRemoveQuote)
        if (pages.isNotEmpty()) PendingPages(pages, enabled = upload == null, onRemove = onRemovePage)
        if (files.isNotEmpty()) PendingFiles(files, uploads = uploads, onRemove = onRemoveFile, onRetry = onRetryUpload)
        Column(
            Modifier.fillMaxWidth()
                .shadow(8.dp, shape, ambientColor = Sm.ComposerShadow, spotColor = Sm.ComposerShadow)
                .background(Sm.Surface, shape)
                .drawBehind {
                    // 聚焦：3px 的浅蓝光圈（--nf-accent-soft）。
                    if (focused) {
                        val ring = 3.dp.toPx()
                        drawRoundRect(
                            color = Sm.AccentSoft,
                            topLeft = Offset(-ring / 2, -ring / 2),
                            size = Size(size.width + ring, size.height + ring),
                            cornerRadius = CornerRadius(16.dp.toPx() + ring / 2),
                            style = Stroke(ring),
                        )
                    }
                }
                .border(1.dp, if (focused) Sm.AccentLine else Sm.BorderStrong, shape)
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (imageMode) ImageModeChip(onImageModeOff)
            // Only the original field participates in draft sync and save/restore.
            val displayed = if (voice.active) {
                val spoken = voice.preview
                remember(spoken, field.text, field.selection) {
                    val merged = mergeTranscribedText(field.text.toString(), spoken, field.selection.min, field.selection.max)
                    TextFieldState(merged.text, TextRange(merged.cursor))
                }
            } else field
            BasicTextField(
                state = displayed,
                // 上传附件或语音录入期间不能改文字，保留插入光标（网页此时输入框是只读的）。
                readOnly = upload != null || voice.active,
                modifier = Modifier.fillMaxWidth().heightIn(min = 40.dp).focusRequester(focus).onFocusChanged {
                    focused = it.isFocused
                    onFocusChange(it.isFocused)
                }
                    // 粘贴图片或文件：把 content:// / file:// 项交给后台按支持的类型校验与拷贝（避免在 UI 线程查询文件提供方），其它内容照常粘贴成文字。
                    .contentReceiver { content ->
                        val files = mutableListOf<android.net.Uri>()
                        val rest = content.consume { item ->
                            val uri = item.uri
                            val isFileUri = uri != null && (uri.scheme == "content" || uri.scheme == "file")
                            isFileUri.also { if (it) files += uri!! }
                        }
                        if (files.isNotEmpty()) {
                            if (upload == null && !voice.active) onPasteFiles(files, content)
                            else releaseKeyboardContentPermission(content)
                        }
                        rest
                    },
                textStyle = TextStyle(fontSize = 16.sp, lineHeight = 24.sp, color = Sm.Text),
                cursorBrush = SolidColor(Sm.Ink),
                lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 6),
                decorator = { inner ->
                    Box(Modifier.padding(start = 6.dp, top = 4.dp)) {
                        if (displayed.text.isEmpty()) {
                            Text(
                                placeholderOverride ?: stringResource(if (imageMode) R.string.image_hint else R.string.message_hint),
                                color = Sm.Faint, fontSize = 16.sp, lineHeight = 24.sp,
                            )
                        }
                        inner()
                    }
                },
            )
            if (voice.active) VoiceBar(voice)
            else Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val addLabel = stringResource(R.string.attach_add)
                Box(
                    Modifier.size(40.dp).clip(RoundedCornerShape(4.8.dp))
                        .combinedClickable(
                            enabled = upload == null && !checkingSession,
                            onClick = onAddClick,
                            onLongClick = onLongAddClick,
                        )
                        .semantics { contentDescription = addLabel; role = Role.Button },
                    Alignment.Center,
                ) {
                    LucideIcon(Lucide.Plus, 18.dp, Sm.Muted, strokeWidth = 1.8f)
                }
                // Measure the fixed buttons first. The model label can only use the remaining width.
                Box(Modifier.weight(1f)) {
                    if (modelLabel != null) ModelPill(modelLabel, effortLabel, onModelClick)
                }
                if (!sending) VoiceMicButton(voice, enabled = canSend && upload == null) { spoken ->
                    val merged = mergeTranscribedText(field.text.toString(), spoken, field.selection.min, field.selection.max)
                    field.edit {
                        replace(0, length, merged.text)
                        selection = TextRange(merged.cursor)
                    }
                    pushed = merged.text
                    onInputChange(merged.text)
                }
                SendButton(
                    sending,
                    // 已经按了停止、在等回答结束时不能再点。
                    enabled = if (sending) !stopping else retrySession || (canSend && input.isNotBlank()),
                    retry = retrySession,
                    onClick = if (sending) onStop else onSend,
                )
            }
        }
        ComposerStatus(upload)
    }
}

@Composable
private fun ModelInfo.displayLabel(): String = if (isAuto) stringResource(R.string.model_auto) else label

@Composable
private fun UiMessage.answerModelLabel(models: List<ModelInfo>): String? {
    if (isImageAnswer || modelId == null) return null
    val label = models.firstOrNull { it.id == modelId && !it.isAuto }?.label ?: return null
    val effort = reasoningEffort?.takeIf { it.isNotBlank() } ?: return label
    return "$label · ${reasoningLabel(effort.lowercase())}"
}

@Composable
private fun ModelPill(label: String, effort: String?, onClick: () -> Unit) {
    Row(
        Modifier.height(40.dp).clip(CircleShape).background(Sm.ModelPill).clickable(onClick = onClick)
            .padding(horizontal = 13.6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.4.dp),
    ) {
        Text(
            label,
            modifier = Modifier.weight(1f, fill = false),
            color = Sm.Text,
            fontSize = 15.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (effort != null) Text(effort, color = Sm.Muted, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 1)
        LucideIcon(Lucide.ChevronDown, 16.dp, Sm.Text)
    }
}

// 发送键：40 的圆；可发送时深色底白箭头（箭头 24、描边 2.1），不可发送时 .08 灰底、.36 灰箭头。
// 生成中换成停止键：深色底的白色实心方块（网页 lucide Square 16、填充：边长 12、圆角 1.3）。
@Composable
private fun SendButton(sending: Boolean, enabled: Boolean, onClick: () -> Unit, retry: Boolean, modifier: Modifier = Modifier) {
    val label = stringResource(if (sending) R.string.stop else if (retry) R.string.retry else R.string.send)
    Box(
        modifier.size(40.dp).clip(CircleShape).background(if (enabled) Sm.Ink else Sm.Hover)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = label; role = Role.Button },
        Alignment.Center,
    ) {
        if (sending) {
            Box(Modifier.size(12.dp).background(Sm.OnInk, RoundedCornerShape(1.3.dp)))
        } else {
            LucideIcon(Lucide.ArrowUp, 24.dp, if (enabled) Sm.OnInk else Sm.Faint, strokeWidth = 2.1f)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// 模型与推理强度底部抽屉（.model-sheet）。

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelSheet(
    state: ChatUiState,
    onSelectModel: (String) -> Unit,
    onSelectReasoning: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val selected = state.selectedModel
    val current = state.selectedReasoning

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = Sm.Surface,
        shape = RoundedCornerShape(topStart = 17.6.dp, topEnd = 17.6.dp),
        scrimColor = Sm.scrim(Color(0x590F0F0F)),
        tonalElevation = 0.dp,
        dragHandle = {
            Box(Modifier.padding(top = 12.dp, bottom = 8.dp).size(width = 40.dp, height = 4.dp).clip(CircleShape).background(Sm.SheetGrab))
        },
    ) {
        // 内容超过可用高度（横屏、系统字体放大）时可以滚动，和网页的 overflow-y: auto 一致。
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 16.dp)
                .windowInsetsPadding(WindowInsets.navigationBars),
        ) {
            SheetTitle(stringResource(R.string.model))
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                state.models.forEach { model ->
                    val isSelected = model.id == selected?.id
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(RoundedCornerShape(10.4.dp))
                            .background(if (isSelected) Sm.Hover else Color.Transparent)
                            .selectable(selected = isSelected, role = Role.RadioButton) { onSelectModel(model.id) }
                            .padding(horizontal = 13.6.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                model.displayLabel(),
                                color = Sm.Text,
                                fontSize = 17.sp,
                                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                            )
                            if (model.isAuto) Text(
                                stringResource(R.string.model_auto_detail),
                                color = Sm.Muted,
                                fontSize = 14.sp,
                                lineHeight = 19.sp,
                            )
                        }
                        if (isSelected) LucideIcon(Lucide.Check, 20.dp, Sm.Text)
                    }
                }
            }

            if (selected != null && current != null && selected.reasoningEfforts.size > 1) {
                val activeLabel = reasoningLabel(current)
                val activeDesc = reasoningDescription(current)
                Row(
                    Modifier.fillMaxWidth().padding(start = 4.dp, end = 4.dp, top = 12.dp, bottom = 3.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        stringResource(R.string.reasoning),
                        color = Sm.Muted,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        activeLabel,
                        color = Sm.Text,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                Text(
                    activeDesc,
                    modifier = Modifier.padding(start = 4.dp, end = 4.dp, bottom = 8.dp),
                    color = Sm.Muted,
                    fontSize = 14.sp,
                    lineHeight = 19.sp,
                )
                ReasoningSlider(
                    provider = selected.provider,
                    efforts = selected.reasoningEfforts,
                    current = current,
                    currentLabel = activeLabel,
                    currentDescription = activeDesc,
                    onSelect = onSelectReasoning,
                )
            }

            Box(
                Modifier.padding(top = 16.dp).fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp))
                    .background(Sm.Text).clickable {
                        scope.launch { sheetState.hide() }.invokeOnCompletion { onDismiss() }
                    },
                Alignment.Center,
            ) {
                Text(stringResource(R.string.done), color = Sm.OnInk, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun SheetTitle(text: String) {
    Text(
        text,
        modifier = Modifier.padding(start = 4.dp, top = 12.dp, bottom = 5.6.dp),
        color = Sm.Muted,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
    )
}

@Composable
private fun reasoningLabel(effort: String): String = when (effort) {
    "none" -> stringResource(R.string.reasoning_none)
    "minimal" -> stringResource(R.string.reasoning_minimal)
    "low" -> stringResource(R.string.reasoning_low)
    "medium" -> stringResource(R.string.reasoning_medium)
    "high" -> stringResource(R.string.reasoning_high)
    "xhigh" -> stringResource(R.string.reasoning_xhigh)
    "max" -> stringResource(R.string.reasoning_max)
    else -> effort
}

@Composable
private fun reasoningDescription(effort: String): String = when (effort) {
    "none" -> stringResource(R.string.reasoning_none_desc)
    "minimal" -> stringResource(R.string.reasoning_minimal_desc)
    "low" -> stringResource(R.string.reasoning_low_desc)
    "medium" -> stringResource(R.string.reasoning_medium_desc)
    "high" -> stringResource(R.string.reasoning_high_desc)
    "xhigh" -> stringResource(R.string.reasoning_xhigh_desc)
    "max" -> stringResource(R.string.reasoning_max_desc)
    else -> ""
}
