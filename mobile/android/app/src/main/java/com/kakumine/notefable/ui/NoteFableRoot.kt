package com.kakumine.notefable.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.kakumine.notefable.BuildConfig
import com.kakumine.notefable.R
import com.kakumine.notefable.data.editablePageTitle
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.auth.clearGoogleCredentialState
import com.kakumine.notefable.auth.requestGoogleIdToken
import com.kakumine.notefable.data.AiGenerateTarget
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.EmbedMessage
import com.kakumine.notefable.data.NoteEmbedPoolPolicy
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.OnboardingAutoAction
import com.kakumine.notefable.data.OnboardingPrefs
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.PptxImportTarget
import com.kakumine.notefable.data.SlidesWizardSource
import com.kakumine.notefable.data.TRASH_RETENTION_DAYS
import com.kakumine.notefable.data.resolveOnboardingAutoAction
import kotlinx.coroutines.launch

/** 侧栏里打开的笔记与统一项目对话框（网页 NotesSidebar / NotesHome 里的同名对话框）。 */
private sealed interface NotesDialogState {
    data class Move(val pageId: String) : NotesDialogState
    data object CreateProject : NotesDialogState
    data class EditProject(val project: ChatProjectSummary) : NotesDialogState
    data class RenamePage(val page: NotePageSummary) : NotesDialogState
    data class DeleteProject(val project: ChatProjectSummary) : NotesDialogState
    data class TrashNote(val page: NotePageSummary) : NotesDialogState
    /** [kind]：幻灯片是公开树的叶子，没有“包含子页面”（网页 note-share-dialog.tsx 的 kind）。 */
    data class Share(val pageId: String, val kind: com.kakumine.notefable.data.PageKind = com.kakumine.notefable.data.PageKind.Note) : NotesDialogState
}

@Composable
fun NoteFableRoot(viewModel: ChatViewModel, accountViewModel: AccountViewModel, notesViewModel: NotesViewModel) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val account by accountViewModel.state.collectAsStateWithLifecycle()
    val notes by notesViewModel.state.collectAsStateWithLifecycle()
    val noteReorder = remember(notesViewModel) {
        NoteReorder(notesViewModel::reorder, notesViewModel::dropIntoGroup, notesViewModel::dismissReorderError)
    }
    // 侧栏的置顶、项目、整理（Batch 3）；会话列表本身仍在 ChatViewModel。
    val sidebarViewModel: SidebarViewModel = androidx.lifecycle.viewmodel.compose.viewModel(
        factory = SidebarViewModel.factory(viewModel, notesViewModel::cachedPickerPages),
    )
    DisposableEffect(viewModel, notesViewModel, sidebarViewModel) {
        viewModel.knownProjectIds = {
            val currentSide = sidebarViewModel.state.value
            if (currentSide.projectsLoaded) currentSide.projects.mapTo(HashSet()) { it.id } else null
        }
        notesViewModel.onPagesTrashedSidebar = sidebarViewModel::onPagesTrashed
        notesViewModel.onWorkspacePagesChanged = sidebarViewModel::onWorkspacePagesChanged
        notesViewModel.onEnsureWorkspaceProjects = sidebarViewModel::refreshProjectsIfNeeded
        sidebarViewModel.onProjectDeletedNotes = notesViewModel::onProjectDeleted
        onDispose {
            viewModel.knownProjectIds = { null }
            notesViewModel.onPagesTrashedSidebar = null
            notesViewModel.onWorkspacePagesChanged = null
            notesViewModel.onEnsureWorkspaceProjects = null
            sidebarViewModel.onProjectDeletedNotes = null
        }
    }
    val side by sidebarViewModel.state.collectAsStateWithLifecycle()
    LaunchedEffect(side.projectsLoaded, side.projects) {
        if (side.projectsLoaded) viewModel.onKnownProjectsUpdated()
    }
    val activity = LocalActivity.current ?: return
    val app = LocalContext.current.applicationContext as NoteFableApp
    DisposableEffect(app, accountViewModel) {
        val invalidate: () -> Unit = accountViewModel::invalidateCachedPlan
        app.onPlanInvalidated = invalidate
        onDispose { if (app.onPlanInvalidated === invalidate) app.onPlanInvalidated = null }
    }
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    // 幻灯片在放映（编辑页报上来的）：放映中侧栏不跟着滑动打开。
    var slidesPresenting by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    var dialog by remember { mutableStateOf<NotesDialogState?>(null) }
    // 笔记编辑器里上传因存储空间不够被拒绝（网页经桥发来的 storageLimit）：编辑器上方显示提示，关掉为止。
    // 记下是哪个编辑器的提示：只在那个编辑器上显示，换笔记、关掉编辑器时清掉（晚到的旧编辑器的消息不收）。
    var noteStorageLimit by remember { mutableStateOf<Pair<String, StorageLimitInfo>?>(null) }
    // 笔记编辑器里 AI 面板或幻灯片生图撞到使用次数上限（网页经桥发来的 usageLimit）：和 storageLimit 共用编辑器上方提示槽，互斥显示。
    var noteUsageLimit by remember { mutableStateOf<Pair<String, UsageLimitInfo>?>(null) }
    // AI 生成幻灯片的全屏向导里撞到使用次数上限或存储空间上限：提示放在向导上方（盖在编辑器上的向导用上面的 noteUsageLimit / noteStorageLimit）。
    var wizardUsageLimit by remember { mutableStateOf<UsageLimitInfo?>(null) }
    var wizardStorageLimit by remember { mutableStateOf<StorageLimitInfo?>(null) }
    // 统一「用 AI 生成」全屏画面里撞到使用次数上限或存储空间上限：提示放在画面上方。
    var aiGenerateUsageLimit by remember { mutableStateOf<UsageLimitInfo?>(null) }
    var aiGenerateStorageLimit by remember { mutableStateOf<StorageLimitInfo?>(null) }
    // 全屏 PPTX 导入画面里撞到存储空间上限：提示放在导入窗口上方。
    var pptxImportStorageLimit by remember { mutableStateOf<StorageLimitInfo?>(null) }
    // 画布提案（白板 / 幻灯片）改前・改后可视化预览当前打开的提案。
    var previewProposal by remember { mutableStateOf<com.kakumine.notefable.data.Proposal?>(null) }
    // 白板正在用画图工具的编辑器（网页经桥发来的 drawing 为 true）：只在那个编辑器上让开两侧的返回手势。
    // 同样只认打开着的编辑器发来的，换笔记、关掉编辑器时清掉。
    var drawingEditor by remember { mutableStateOf<String?>(null) }
    var blockDraggingEditor by remember { mutableStateOf<String?>(null) }
    val openEditor = notes.open?.editor
    LaunchedEffect(openEditor) {
        if (noteStorageLimit?.first != openEditor) noteStorageLimit = null
        if (noteUsageLimit?.first != openEditor) noteUsageLimit = null
        if (drawingEditor != openEditor) drawingEditor = null
        if (blockDraggingEditor != openEditor) blockDraggingEditor = null
    }
    LaunchedEffect(account.user) {
        noteStorageLimit = null
        noteUsageLimit = null
        wizardUsageLimit = null
        wizardStorageLimit = null
        aiGenerateUsageLimit = null
        aiGenerateStorageLimit = null
        pptxImportStorageLimit = null
        previewProposal = null
    }
    // 画面上的编辑器换了，上一处开的向导、统一 AI 生成和导入窗口不再算数；换了一次向导（或关掉），它的上限提示也去掉。
    LaunchedEffect(notes.visibleEditor) {
        notesViewModel.dropStaleSlidesWizard()
        notesViewModel.dropStaleAiGenerate()
        notesViewModel.dropStalePptxImport()
    }
    LaunchedEffect(notes.slidesWizard?.request) {
        wizardUsageLimit = null
        wizardStorageLimit = null
    }
    LaunchedEffect(notes.aiGenerate?.request) {
        aiGenerateUsageLimit = null
        aiGenerateStorageLimit = null
    }
    LaunchedEffect(notes.pptxImport?.request) {
        pptxImportStorageLimit = null
    }
    // 白板开着（类型和编辑页顶栏一样：列表里有这一篇就用列表的，否则用打开时知道的）：横向拖动是在画布上画 / 平移，
    // 不从边上拉出抽屉（手机上回到列表再开，宽窗口有菜单按钮）；抽屉开着时照常能拖回去、点遮罩关上。
    val whiteboardOpen = notes.workspace == Workspace.Notes && notes.open?.let { open ->
        (notes.pages.firstOrNull { it.id == open.id }?.kind ?: open.kind) == PageKind.Whiteboard
    } == true
    // 全屏检索（Batch 4）：抽屉的 Search 行和顶栏的搜索按钮打开。
    var searchOpen by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    // 还没读过笔记列表时（从聊天直接打开检索）顺便读一次：页面类型的表（检索的类型筛选）跟着 GET /api/pages 的 kinds。
    val openSearch = {
        viewModel.voice.cancel()
        searchOpen = true
        if (!notes.loaded && !notes.loading) notesViewModel.refresh()
    }
    // 整个工作区共用的常驻 /note-embed WebView 宿主：列表读到后在后台预热，切页与返回列表/聊天时保留热缓存，
    // 退到后台保留约 5 分钟宽限期，换身份、系统内存压力或界面销毁时立刻释放，前台停靠超过 30 分钟换一个新的。
    val iconStore = appIconStore()
    val noteEmbedHost = remember(app, activity, notesViewModel) {
        NoteEmbedHost(
            cacheDir = activity.cacheDir, hostScope = scope, currentIcon = { iconStore?.icon?.value },
            cacheScope = app.dataCache::webScope,
            takeAiGenerateTarget = notesViewModel::takeAiGenerateTarget,
            webIdentity = { app.api.identityGate.webIdentity() },
        )
    }
    DisposableEffect(noteEmbedHost) {
        onDispose { noteEmbedHost.destroy() }
    }
    // App 因账号对不上清了磁盘缓存：常驻 WebView 里网页存的页面正文也马上清（不等下次加载）。
    DisposableEffect(app, noteEmbedHost) {
        val remove = app.dataCache.addWipeListener { scope.launch { noteEmbedHost.cacheScopeChanged() } }
        onDispose { remove() }
    }
    DisposableEffect(notesViewModel, noteEmbedHost) {
        noteEmbedHost.onPagesChanged = {
            notesViewModel.invalidatePickerPagesCache()
            notesViewModel.refresh()
            sidebarViewModel.onWorkspacePagesChanged(refreshSummary = true)
        }
        noteEmbedHost.onSlidesWizard = { editor, message ->
            when (message) {
                is EmbedMessage.SlidesWizard ->
                    if (message.open) notesViewModel.onSlidesWizardOpened(editor) else notesViewModel.onSlidesWizardClosed()
                // 全屏向导的「打开幻灯片」：先关掉向导，再按链接打开那一页（列表里可能还没有它）。之后到的 closed 忽略。
                is EmbedMessage.OpenPage -> {
                    notesViewModel.dismissSlidesWizard()
                    notesViewModel.openNoteFromLink(message.id)
                }
                is EmbedMessage.UsageLimit -> {
                    wizardStorageLimit = null
                    wizardUsageLimit = UsageLimitInfo(message.tier, message.kind)
                }
                is EmbedMessage.StorageLimit -> {
                    wizardUsageLimit = null
                    wizardStorageLimit = StorageLimitInfo(message.tier, message.used, message.limit)
                }
                else -> Unit
            }
        }
        noteEmbedHost.onAiGenerate = { editor, message ->
            when (message) {
                is EmbedMessage.AiGenerate ->
                    if (message.open) notesViewModel.onAiGenerateOpened(editor) else notesViewModel.onAiGenerateClosed()
                is EmbedMessage.AiGenerateReady -> notesViewModel.onAiGenerateReady(editor, message.openId)
                is EmbedMessage.OpenPage -> {
                    notesViewModel.dismissAiGenerate()
                    notesViewModel.openNoteFromLink(message.id)
                }
                is EmbedMessage.UsageLimit -> {
                    aiGenerateStorageLimit = null
                    aiGenerateUsageLimit = UsageLimitInfo(message.tier, message.kind)
                }
                is EmbedMessage.StorageLimit -> {
                    aiGenerateUsageLimit = null
                    aiGenerateStorageLimit = StorageLimitInfo(message.tier, message.used, message.limit)
                }
                else -> Unit
            }
        }
        noteEmbedHost.onPptxImport = { editor, message ->
            when (message) {
                is EmbedMessage.PptxImport ->
                    if (message.open) notesViewModel.onPptxImportOpened(editor) else notesViewModel.onPptxImportClosed()
                is EmbedMessage.OpenPage -> {
                    notesViewModel.dismissPptxImport()
                    notesViewModel.openNoteFromLink(message.id)
                }
                is EmbedMessage.StorageLimit -> {
                    pptxImportStorageLimit = StorageLimitInfo(message.tier, message.used, message.limit)
                }
                else -> Unit
            }
        }
        notesViewModel.notifyPagesTrashed = noteEmbedHost::pageTrashed
        notesViewModel.onAnswerPageAvailability = app.answerExports()::setPageAvailability
        notesViewModel.notifyPageUpdated = { pageId, pageJson -> noteEmbedHost.pageUpdated(pageJson, pageId) }
        notesViewModel.notifyPageSettings = { page ->
            noteEmbedHost.pageSettings(com.kakumine.notefable.data.NoteFableJson.encodeToString(com.kakumine.notefable.data.NotePageSummary.serializer(), page))
        }
        onDispose {
            noteEmbedHost.onPagesChanged = {}
            noteEmbedHost.onSlidesWizard = { _, _ -> }
            noteEmbedHost.onAiGenerate = { _, _ -> }
            noteEmbedHost.onPptxImport = { _, _ -> }
            notesViewModel.notifyPagesTrashed = null
            notesViewModel.onAnswerPageAvailability = null
            notesViewModel.notifyPageUpdated = null
            notesViewModel.notifyPageSettings = null
        }
    }
    DisposableEffect(app, activity, noteEmbedHost) {
        val callbacks = object : ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) {
                val pressure = NoteEmbedPoolPolicy.isMemoryPressureTrimLevel(level)
                if (BuildConfig.DEBUG) android.util.Log.d("NoteEmbedWarmup", "onTrimMemory level=$level pressure=$pressure")
                if (pressure) {
                    activity.runOnUiThread { noteEmbedHost.releaseForMemoryPressure("trim($level)") }
                }
            }
            override fun onConfigurationChanged(newConfig: Configuration) = Unit
            @Deprecated("Deprecated in Java")
            override fun onLowMemory() {
                if (BuildConfig.DEBUG) android.util.Log.d("NoteEmbedWarmup", "onLowMemory")
                activity.runOnUiThread { noteEmbedHost.releaseForMemoryPressure("onLowMemory") }
            }
        }
        app.registerComponentCallbacks(callbacks)
        onDispose { app.unregisterComponentCallbacks(callbacks) }
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    // App 在前台（ON_START 到 ON_STOP 之间）：只在这期间预热网页编辑器。
    var appStarted by remember(lifecycleOwner) {
        mutableStateOf(lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
    }
    // 让"进工作区""点开页面"不用等：还没读过列表就先读；同时在后台建好网页编辑器（/note-embed?warm=1），
    // 工作区首页显示着时把最近改过的几篇交给它先读。启动、回到前台、换身份（identityTick）、停着太久换掉（rewarmTick）、
    // 列表读到、最近的页面变了的时候各看一次。
    // 预热的时机（#310）：存着服务端确认过的身份 Cookie（IdentityGate.confirmedIdentity）时启动就和列表并行预热；
    // 新装、登录 / 退出之后还没确定身份时照旧等列表读到（第一个请求先定下身份，WebView 不会被发另一个身份）。
    var rewarmTick by remember(noteEmbedHost) { mutableIntStateOf(0) }
    var identityTick by remember { mutableIntStateOf(0) }
    DisposableEffect(noteEmbedHost) {
        noteEmbedHost.onIdleDestroyed = { rewarmTick++ }
        onDispose { noteEmbedHost.onIdleDestroyed = {} }
    }
    val onNotesHome = notes.workspace == Workspace.Notes && notes.open == null
    val recentPages = remember(notes.pages, onNotesHome) {
        if (onNotesHome) notes.pages.sortedByDescending { it.updatedAt }.take(4).map { it.id to it.kind } else emptyList()
    }
    val warmTheme = NoteEmbedBridge.themeValue(Sm.isDark)
    val warmBackground = Sm.Background.toArgb()
    val warmLang = stringResource(R.string.ui_locale)
    val warmUrl by rememberUpdatedState(app.api.slidesWizardUrl(warmLang, state.selectedModel?.id, state.selectedReasoning, warmTheme))
    LaunchedEffect(noteEmbedHost, appStarted, notes.loaded, identityTick, rewarmTick, recentPages) {
        if (!appStarted) return@LaunchedEffect
        notesViewModel.preloadList()
        if (!notes.loaded && app.api.identityGate.confirmedIdentity() == null) return@LaunchedEffect
        noteEmbedHost.prewarm(activity, warmTheme, warmBackground, warmUrl, BuildConfig.BASE_URL, app.cookieJar)
        if (recentPages.isNotEmpty()) noteEmbedHost.prefetch(recentPages)
    }
    val downloadNoteFile = rememberNoteFileDownloader(app.api)
    // 回答"…"的"下载对话"的保存位置选择器：在根上注册，选择器开着时进程被杀后结果也有人接。
    val conversationDownloader = rememberConversationDownloader()
    // 笔记的 Markdown 导出（页面菜单）和导入（侧栏、笔记首页）用的系统文件选择器，同样注册在根上。
    val exportNote = rememberNoteExporter(notesViewModel)
    // 编辑器里导出的文件（白板的 PNG / SVG / PDF 等）的保存位置选择器，同样注册在根上。
    val saveExportFile = rememberExportFileSaver()
    val currentSide by rememberUpdatedState(side)
    val pickMarkdownImport = rememberMarkdownImportPicker({ notesViewModel.identityGeneration }) { files ->
        // 网页 importMarkdownFiles：先关侧栏；项目列表未就绪时先等待加载（失败则报错，不静默导入到无项目）；有项目时先问导入到哪里。
        scope.launch { drawerState.close() }
        notesViewModel.pickedForImport(
            files = files,
            hasProjects = currentSide.projects.isNotEmpty(),
            projectsLoaded = currentSide.projectsLoaded,
            loadProjects = sidebarViewModel::ensureProjectsLoaded,
        )
    }
    val closeDrawer: () -> Unit = { scope.launch { drawerState.close() } }
    // 「整理成笔记」窗口开着的聊天（网页 createPageSessionId）。
    var createPageSessionId by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    // 「画成图」窗口开着的任务（DiagramSource.key）。任务本身在 App 级的 DiagramStore 里，进程重建后没了，窗口随之关掉。
    var diagramKey by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
    val diagrams = remember(app) { app.diagrams() }
    // 笔记"…"的「画成图」项在画的期间显示转圈（网页同）。
    val diagramJobs by diagrams.jobs.collectAsStateWithLifecycle()
    // 菜单选「画成图」时用当时选着的模型（和「整理成笔记」一样）。
    val currentModel by rememberUpdatedState(state.selectedModel?.id)
    val drawAnswerDiagram = remember(diagrams) {
        object : AnswerDiagramLauncher {
            override val jobs = diagrams.jobs
            override fun draw(sessionId: String, messageId: String) {
                diagramKey = diagrams.start(com.kakumine.notefable.data.DiagramSource.Answer(sessionId, messageId), currentModel)
            }
        }
    }
    // 侧栏底部和上限登录提示（GuestLimitPrompt）的"登录"都只打开登录窗口（网页 SignInButton → SignInDialog）。
    var signInOpen by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    val onIdentityChanged = {
        identityTick++
        // 上一个身份存下的列表和聊天历史不再给出（在各个 ViewModel 重新读之前清，之后拿的凭证才属于新身份）。
        app.dataCache.removeAll()
        // 图片也一样：磁盘和内存里上一个身份的图片都清掉，还在路上的请求回来后写不进新身份的缓存。
        app.imageCaches.clear()
        noteEmbedHost.destroy()
        viewModel.onIdentityChanged()
        notesViewModel.onIdentityChanged()
        sidebarViewModel.onIdentityChanged()
        accountViewModel.clearSettingsCache()
        // 旧身份整理好的笔记、画好的白板、提案状态与弹窗打不开了（网页登录 / 退出会重新加载页面）。
        createPageSessionId = null
        app.answerExports().clearForIdentityChange()
        app.proposals.clear()
        diagramKey = null
        diagrams.clear()
        dialog = null
        searchOpen = false
        previewProposal = null
        signInOpen = false
        noteStorageLimit = null
        noteUsageLimit = null
        wizardUsageLimit = null
        wizardStorageLimit = null
        aiGenerateUsageLimit = null
        aiGenerateStorageLimit = null
        pptxImportStorageLimit = null
    }
    val onSessionChanged by rememberUpdatedState(onIdentityChanged)
    DisposableEffect(lifecycleOwner, noteEmbedHost, accountViewModel, viewModel) {
        val stopObserving = accountViewModel.observeSession(viewModel::setCheckingSession) { onSessionChanged() }
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_START) {
                accountViewModel.onForeground()
                noteEmbedHost.onForeground()
                appStarted = true
            }
            if (event == Lifecycle.Event.ON_STOP) {
                appStarted = false
                noteEmbedHost.onBackground()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            stopObserving()
        }
    }
    // AI 生成幻灯片的向导：聊天的“＋”、笔记“…”菜单从这里打开。
    val openSlidesWizard: (SlidesWizardSource) -> Unit = { source ->
        wizardUsageLimit = null
        notesViewModel.openSlidesWizard(source)
    }
    // 工作区统一「用 AI 生成」（笔记 / 白板 / 幻灯片）：工作区首页、空状态、侧栏新建菜单都从这里打开。
    val openAiGenerate: (AiGenerateTarget) -> Unit = { target ->
        aiGenerateUsageLimit = null
        aiGenerateStorageLimit = null
        notesViewModel.openAiGenerate(target)
    }
    // PowerPoint（.pptx）导入窗口：侧栏、笔记首页、幻灯片“…”菜单都从这里打开。
    val openPptxImport: (PptxImportTarget) -> Unit = { target ->
        pptxImportStorageLimit = null
        notesViewModel.openPptxImport(target)
    }

    // 返回键：先关抽屉；项目主页 / 总览回到聊天；笔记编辑页自己处理；笔记列表回到聊天；最后退出 App。
    BackHandler(enabled = drawerState.isOpen) { closeDrawer() }
    BackHandler(enabled = !drawerState.isOpen && notes.workspace == Workspace.Chat && side.surface != null) {
        sidebarViewModel.closeProjectSurface()
    }
    BackHandler(enabled = !drawerState.isOpen && notes.workspace == Workspace.Notes && notes.open == null) {
        notesViewModel.setWorkspace(Workspace.Chat)
    }
    // 从笔记切回聊天：当前会话可能刚在笔记的 AI 面板里聊过，重读一次。
    var lastWorkspace by remember { mutableStateOf(notes.workspace) }
    LaunchedEffect(notes.workspace) {
        if (notes.workspace == Workspace.Chat && lastWorkspace != Workspace.Chat) viewModel.refreshActiveQuietly()
        lastWorkspace = notes.workspace
    }
    // 每次打开抽屉都刷新列表，拿到其它设备或网页上的新内容。
    LaunchedEffect(drawerState.currentValue) {
        if (drawerState.currentValue == DrawerValue.Open) {
            if (viewModel.voice.active || viewModel.voice.requesting) viewModel.voice.cancel()
            if (notes.workspace == Workspace.Notes) {
                notesViewModel.refresh()
                sidebarViewModel.refreshProjects()
                // 网页的 iconError 是侧栏组件自己的状态，抽屉关掉就没了：重新打开时不再显示上次的失败。
                notesViewModel.dismissIconError()
            } else {
                viewModel.refreshSessions()
                sidebarViewModel.refreshProjects()
            }
        }
    }

    val onboardingPrefs = remember(app) { OnboardingPrefs.forDevice(app) }
    var onboardingOpen by rememberSaveable { mutableStateOf(false) }
    var onboardingAutoDone by rememberSaveable { mutableStateOf(false) }
    var onboardingRequestedPages by rememberSaveable { mutableStateOf(false) }
    var externalRequest by rememberSaveable { mutableStateOf(false) }
    // A launch from a share or link belongs to that action, even after its draft is cleared.
    fun handleExternalRequest() {
        externalRequest = true
        onboardingOpen = false
    }

    // 外部链接（MainActivity 的 VIEW intent）：和网页打开新页面一样，先关掉检索面板和抽屉，再切到那段聊天。
    LaunchedEffect(viewModel) {
        viewModel.linkRequests.collect { link ->
            handleExternalRequest()
            searchOpen = false
            sidebarViewModel.closeProjectSurface()
            notesViewModel.dismissFullScreenSlidesWizard()
            notesViewModel.dismissFullScreenAiGenerate()
            notesViewModel.dismissFullScreenPptxImport()
            closeDrawer()
            openChatLink(link, viewModel, notesViewModel)
        }
    }

    // 系统分享（MainActivity 的 SEND intent）：先关掉检索面板和抽屉再切到聊天。
    // 如果笔记保存失败暂时留在笔记里，把分享暂存下来，等真正回到聊天工作区时再放进输入栏，不丢用户的分享。
    var deferredShares by remember { mutableStateOf<List<com.kakumine.notefable.data.IncomingShareRequest>>(emptyList()) }
    LaunchedEffect(viewModel) {
        viewModel.shareRequests.collect { share ->
            handleExternalRequest()
            searchOpen = false
            sidebarViewModel.closeProjectSurface()
            notesViewModel.dismissFullScreenSlidesWizard()
            notesViewModel.dismissFullScreenAiGenerate()
            notesViewModel.dismissFullScreenPptxImport()
            closeDrawer()
            deferredShares = deferredShares + share
            if (notesViewModel.state.value.workspace != Workspace.Chat) {
                notesViewModel.setWorkspace(Workspace.Chat)
            }
        }
    }
    LaunchedEffect(notes.workspace, deferredShares) {
        if (notes.workspace == Workspace.Chat && deferredShares.isNotEmpty()) {
            val pending = deferredShares
            deferredShares = emptyList()
            pending.forEach(viewModel::applyIncomingShare)
        }
    }

    // 界面语言跟着账号上的语言走（网页 /app 里唯一的 AccountLocaleSync）。
    AccountLocaleSync(account)

    val openSignIn: () -> Unit = { signInOpen = true }
    // 登录成功（账号里有了用户）就关掉窗口。
    LaunchedEffect(account.user != null) { if (account.user != null) signInOpen = false }

    // 窗口里"使用 Google 继续"发起的登录。草稿在 ChatViewModel 里，换身份后仍在。
    val signIn: () -> Unit = {
        scope.launch {
            notesViewModel.flushBeforeIdentityChange()
            accountViewModel.signIn(
                fetchIdToken = { clientId, nonce -> requestGoogleIdToken(activity, clientId, nonce) },
                onSignedIn = onIdentityChanged,
            )
        }
    }

    if (signInOpen && account.configured && account.user == null) {
        SignInDialog(
            account = account,
            profile = accountViewModel,
            onGoogle = signIn,
            // 换身份前先把打开的笔记存掉（和 Google 登录、退出时一样）。
            beforeIdentityChange = { notesViewModel.flushBeforeIdentityChange() },
            onSignedIn = onIdentityChanged,
            onClose = { signInOpen = false },
        )
    }

    // Wait for server confirmation before treating cached empty lists as a brand-new user.
    // A stale empty disk cache can mark notes.loaded=true without pagesConfirmed; refresh once in that case.
    val needsOnboardingPagesRefresh = !onboardingAutoDone && !onboardingRequestedPages && appStarted &&
        !onboardingPrefs.seen && state.sessionsConfirmed && state.sessions.isEmpty() &&
        !notes.pagesConfirmed && !notes.loading && notes.error == null
    LaunchedEffect(needsOnboardingPagesRefresh) {
        if (needsOnboardingPagesRefresh) {
            onboardingRequestedPages = true
            notesViewModel.refresh()
        }
    }
    if (!onboardingAutoDone && appStarted && LocalWindowInfo.current.isWindowFocused) {
        val confirmedExisting = !onboardingPrefs.seen && (
            (state.sessionsConfirmed && state.sessions.isNotEmpty()) ||
                (notes.pagesConfirmed && notes.pages.isNotEmpty())
            )
        val action = if (confirmedExisting) {
            OnboardingAutoAction.MarkSeen
        } else {
            resolveOnboardingAutoAction(
                alreadySeen = onboardingPrefs.seen,
                sessionsLoaded = !state.sessionsLoading && state.sessionsConfirmed,
                sessionsError = state.sessionsFailed,
                sessionCount = state.sessions.size,
                notesLoaded = notes.loaded && notes.pagesConfirmed,
                notesError = notes.error != null,
                pageCount = notes.pages.size,
                hasActiveSession = state.activeSessionId != null || state.messages.isNotEmpty() || state.sending,
                hasOpenNote = notes.open != null || notes.workspace != Workspace.Chat,
                hasDraft = viewModel.draft.isNotEmpty() || state.files.isNotEmpty() || state.attachedPages.isNotEmpty() ||
                    state.quote != null || state.rejectedEdit != null || state.imageMode || state.draftProjectId != null,
                hasOpenOverlay = drawerState.isOpen || drawerState.targetValue == DrawerValue.Open || side.surface != null ||
                    searchOpen || signInOpen || account.signingIn || account.signingOut || dialog != null ||
                    state.guestLimit != null || state.upgradeLimit != null || state.storageLimit != null ||
                    notes.trash != null || notes.importTarget || notes.slidesWizard != null || notes.aiGenerate != null ||
                    notes.pptxImport != null || createPageSessionId != null || diagramKey != null || previewProposal != null,
                hasPendingShare = externalRequest || deferredShares.isNotEmpty() || state.importing > 0 || state.upload != null,
            )
        }
        LaunchedEffect(action) {
            when (action) {
                OnboardingAutoAction.Wait -> return@LaunchedEffect
                OnboardingAutoAction.MarkSeen -> onboardingPrefs.markSeen()
                // A queued intent can be delivered after composition but before this effect runs.
                OnboardingAutoAction.Show -> if (!externalRequest) onboardingOpen = true
                OnboardingAutoAction.Skip -> Unit
            }
            onboardingAutoDone = true
        }
    }
    if (onboardingOpen) {
        OnboardingDialog(onDismiss = {
            onboardingPrefs.markSeen()
            onboardingOpen = false
        })
    }

    val switchWorkspace: (Workspace) -> Unit = { target ->
        // 网页从抽屉里切换时先关抽屉。
        closeDrawer()
        if (target == Workspace.Notes) {
            sidebarViewModel.closeProjectSurface()
            notesViewModel.openWorkspaceFromSidebar()
        } else {
            notesViewModel.setWorkspace(target)
        }
    }

    val openProjectFromWorkspace: (String) -> Unit = { projectId ->
        closeDrawer()
        notesViewModel.setWorkspace(Workspace.Chat) {
            viewModel.newChat()
            sidebarViewModel.openProjectHub(projectId)
        }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        // 白板开着时横向拖动留给画布，幻灯片放映中和翻页、呼出系统栏的手势冲突，向导开着时原生菜单收起：这些时候不让侧栏跟着
        // 边缘滑动打开（开着时照常能拖回）。
        gesturesEnabled = drawerState.isOpen || (!whiteboardOpen && !slidesPresenting && (openEditor == null || blockDraggingEditor != openEditor) && notes.slidesWizard?.shown != true && notes.aiGenerate?.shown != true && notes.pptxImport?.shown != true),
        drawerContent = {
            AppDrawer(
                workspace = notes.workspace,
                onSwitch = switchWorkspace,
                onSearch = openSearch,
                onClose = closeDrawer,
                onOpenQuickGuide = {
                    closeDrawer()
                    onboardingAutoDone = true
                    onboardingOpen = true
                },
                footer = {
                    SidebarFooter(
                        account = account,
                        // 换身份前先把打开的笔记存掉（WebView 还带着旧身份的 Cookie），身份换了编辑器会被关掉。
                        onSignIn = openSignIn,
                        onSignOut = {
                            scope.launch {
                                notesViewModel.flushBeforeIdentityChange()
                                accountViewModel.signOut(
                                    clearDeviceChoice = { clearGoogleCredentialState(activity) },
                                    // 退出后按系统语言显示（网页 forgetLocaleChoice）。未登录时语言同步不再清本机的选择，所以在这里清。
                                    onSignedOut = { forgetLanguageChoice(); onIdentityChanged() },
                                )
                            }
                        },
                        profile = accountViewModel,
                        // 设置里的"删除账号"：成功后和退出一样换成新的匿名身份（打开的笔记属于被删的账号，不再保存）。
                        deleteAccount = {
                            accountViewModel.deleteAccount(
                                clearDeviceChoice = { clearGoogleCredentialState(activity) },
                                onDeleted = { forgetLanguageChoice(); onIdentityChanged() },
                            )
                        },
                        primaryAction = if (notes.workspace == Workspace.Chat) {
                            {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(42.dp)
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(Sm.Ink)
                                        .clickable {
                                            sidebarViewModel.closeProjectSurface()
                                            viewModel.newChat()
                                            closeDrawer()
                                        }
                                        .semantics { role = Role.Button }
                                        .padding(horizontal = 14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                                ) {
                                    LucideIcon(Lucide.PenLine, 15.dp, Sm.OnInk, strokeWidth = 2.1f)
                                    Text(
                                        stringResource(R.string.new_chat),
                                        color = Sm.OnInk,
                                        fontSize = 14.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        } else null,
                    )
                },
            ) {
                if (notes.workspace == Workspace.Notes) {
                    NotesDrawerBody(
                        state = notes,
                        projects = side.projects,
                        projectsLoaded = side.projectsLoaded,
                        projectsFailed = side.projectsFailed,
                        onRetry = {
                            notesViewModel.refresh()
                            sidebarViewModel.refreshProjectsIfNeeded()
                        },
                        onCreate = { kind, groupId -> closeDrawer(); notesViewModel.createNote(kind = kind, groupId = groupId) },
                        onOpen = { id -> closeDrawer(); notesViewModel.openNote(id) },
                        onToggleGroup = notesViewModel::toggleGroup,
                        onMove = { dialog = NotesDialogState.Move(it.id) },
                        onTrash = { dialog = NotesDialogState.TrashNote(it) },
                        onOpenProject = openProjectFromWorkspace,
                        onNewProject = { dialog = NotesDialogState.CreateProject },
                        onEditProject = { dialog = NotesDialogState.EditProject(it) },
                        onTogglePinProject = sidebarViewModel::toggleProjectPin,
                        onDeleteProject = { dialog = NotesDialogState.DeleteProject(it) },
                        onOpenTrash = notesViewModel::openTrash,
                        onChangeIcon = { page, icon -> scope.launch { notesViewModel.changeIcon(page.id, icon) } },
                        onUploadIcon = notesViewModel::uploadNoteIcon,
                        onIconStorageLimit = { limit ->
                            notes.open?.let { open ->
                                noteUsageLimit = null
                                noteStorageLimit = open.editor to limit
                            }
                        },
                        modifier = Modifier.weight(1f),
                        onSearch = openSearch,
                        reorder = noteReorder,
                        onReorderProject = sidebarViewModel::reorderProject,
                        projectMoveBusy = side.moveBusy,
                        projectReorderError = side.reorderError,
                        onDismissProjectReorderError = sidebarViewModel::dismissReorderError,
                        onToggleExpanded = notesViewModel::toggleExpanded,
                        onCreateInside = { page, kind -> closeDrawer(); notesViewModel.createNote(page.id, kind) },
                        onToggleSection = notesViewModel::toggleSection,
                        onToggleFavoritesSection = notesViewModel::toggleFavoritesSection,
                        onToggleProjectsSection = notesViewModel::toggleProjectsSection,
                        onUnfavorite = { page -> scope.launch { notesViewModel.setFavorite(page.id, false) } },
                        onRenamePage = { dialog = NotesDialogState.RenamePage(it) },
                        onToggleFavorite = { page -> scope.launch { notesViewModel.setFavorite(page.id, page.favoritedAt == null) } },
                        onGenerate = { target ->
                            closeDrawer()
                            openAiGenerate(target)
                        },
                        onImportPptx = {
                            closeDrawer()
                            openPptxImport(PptxImportTarget())
                        },
                    )
                } else {
                    ChatDrawerBody(
                        state = state,
                        sidebar = sidebarViewModel,
                        onOpen = { id ->
                            sidebarViewModel.closeProjectSurface()
                            viewModel.openSession(id)
                            closeDrawer()
                        },
                        onOpenProject = { projectId ->
                            viewModel.newChat()
                            sidebarViewModel.openProjectHub(projectId, focusComposer = false)
                            closeDrawer()
                        },
                        onOpenProjectsOverview = {
                            sidebarViewModel.openProjectsOverview()
                            closeDrawer()
                        },
                        onQuickChatInProject = { projectId ->
                            viewModel.newChat()
                            sidebarViewModel.openProjectHub(projectId, focusComposer = true)
                            closeDrawer()
                        },
                        onRetry = viewModel::refreshSessions,
                        closeDrawer = closeDrawer,
                        onChangeIcon = viewModel::changeSessionIcon,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        },
    ) {
        val open = notes.open
        // 回答里的"打开笔记"（项目参考笔记、提案卡片）去笔记页；应用、撤销了提案后刷新笔记列表（网页 notefable:page-updated / page-created），
        // 改动的笔记正开在编辑器里时把新版本交给网页编辑器（不然它还拿着旧版本，下次保存会 409）。
        // 撤销了新建的页面：移进回收站的页面先从列表里去掉，开着的关掉（网页 notefable:pages-trashed）。
        // 回答"存到笔记"建好了笔记（可能已离开那段对话）：同样刷新笔记列表（网页 notefable:page-created）。
        LaunchedEffect(app) {
            app.answerExports().created.collect {
                notesViewModel.invalidatePickerPagesCache()
                notesViewModel.refresh()
            }
        }
        // 「画成图」画好了白板（窗口关着、在后台画完也一样）：同样刷新笔记列表。
        LaunchedEffect(diagrams) {
            diagrams.created.collect {
                notesViewModel.invalidatePickerPagesCache()
                notesViewModel.refresh()
            }
        }
        LaunchedEffect(app, noteEmbedHost) {
            app.proposals.changes.collect { change ->
                if (change.trashed.isEmpty()) {
                    notesViewModel.invalidatePickerPagesCache()
                    sidebarViewModel.onWorkspacePagesChanged(refreshSummary = change.created)
                } else {
                    notesViewModel.onPagesTrashed(change.trashed)
                }
                notesViewModel.refresh()
                val page = change.page
                if (!change.created && page != null) {
                    noteEmbedHost.pageUpdated(page)
                }
            }
        }
        // 消息上的编辑、重新生成、版本切换、分支。分支出的新聊天叫「分支 · 原标题」（网页 branchChat）。
        val branchTitle = stringResource(R.string.branch_title, state.activeTitle ?: stringResource(R.string.new_chat))
        val turnBusy = !state.canStartTurn
        val turnActions = remember(viewModel, turnBusy, branchTitle) {
            TurnActions(
                regenerate = viewModel::regenerate,
                edit = viewModel::editMessage,
                showVersion = viewModel::showVersion,
                branch = { id -> viewModel.branch(id, branchTitle) },
                dismissEditDraft = viewModel::dismissRejectedEdit,
                busy = turnBusy,
            )
        }
        val showRecentNotes = notes.workspace == Workspace.Chat && state.messages.isEmpty() &&
            !state.messagesLoading && !state.messagesFailed && !state.sessionsLoading
        val recentNotes = if (showRecentNotes) key(identityTick) {
            // An export or applied proposal refreshes notes.pages, including while chat stays open.
            val recent by produceState<List<NotePageSummary>>(emptyList(), notes.pages) {
                try {
                    value = app.api.recentNotes()
                } catch (cancelled: kotlinx.coroutines.CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    value = emptyList()
                }
            }
            recent
        } else emptyList()
        val activeHubProject = (side.surface as? ProjectSurface.Hub)?.let { hub ->
            side.projects.firstOrNull { it.id == hub.projectId }
        }
        val activeSessionProject = if (side.surface == null) {
            // 还没拿到会话 ID 的项目新聊天也显示它属于的项目。
            (state.sessions.firstOrNull { it.id == state.activeSessionId }?.projectId
                ?: state.draftProjectId.takeIf { state.activeSessionId == null })?.let { pid ->
                side.projects.firstOrNull { it.id == pid }
            }
        } else null
        when {
            notes.workspace == Workspace.Chat -> androidx.compose.runtime.CompositionLocalProvider(
                LocalOpenNote provides notesViewModel::openNoteFromLink,
                LocalAnswerSessionId provides state.activeSessionId,
                LocalConversationDownloader provides conversationDownloader,
                LocalAnswerDiagram provides drawAnswerDiagram,
                LocalPreviewProposal provides { previewProposal = it },
            ) { ChatScreen(
                state = state,
                voice = viewModel.voice,
                // 草稿在 ViewModel 里：切到笔记时 ChatScreen 离开组合，回来时文字还在。
                input = viewModel.draft,
                onInputChange = viewModel::updateDraft,
                onMenu = { scope.launch { drawerState.open() } },
                onNewChat = {
                    sidebarViewModel.closeProjectSurface()
                    viewModel.newChat()
                },
                onSend = { text ->
                    // 项目页的输入栏：校验通过真正发出时才建项目草稿并离开项目页，失败（如图片模式带笔记、上传未完成）留在项目页提示。
                    val hub = activeHubProject
                    if (hub != null) {
                        viewModel.sendWhenReady(text) {
                            sidebarViewModel.newChatInProject(hub.id)
                            sidebarViewModel.closeProjectSurface()
                        }
                    } else {
                        viewModel.send(text)
                    }
                },
                onStop = viewModel::stop,
                onSelectModel = viewModel::selectModel,
                onSelectReasoning = viewModel::selectReasoning,
                onRetryMessages = viewModel::reloadActive,
                onRetrySession = { accountViewModel.refresh() },
                onImportFiles = viewModel::importFiles,
                onRemoveFile = viewModel::removeFile,
                onRetryUpload = viewModel::retryUpload,
                onImageMode = viewModel::setImageMode,
                onSwitchWorkspace = notesViewModel::setWorkspace,
                onChangeIcon = viewModel::changeIcon,
                onSearch = openSearch,
                onRevealDone = viewModel::consumeReveal,
                account = account,
                onSignIn = openSignIn,
                onDismissGuestLimit = viewModel::dismissGuestLimit,
                onDismissUpgradeLimit = viewModel::dismissUpgradeLimit,
                onDismissStorageLimit = viewModel::dismissStorageLimit,
                loadNotes = {
                    val owner = notesViewModel.identityGeneration
                    app.api.notes().pages
                        .map { com.kakumine.notefable.data.ChatProjectNote(it.id, it.title, it.icon, it.kind, it.updatedAt, projectId = it.resolvedProjectId) }
                        .also { notesViewModel.cachePickerPages(it, owner) }
                },
                cachedNotes = notesViewModel::cachedPickerPages,
                recentNotes = recentNotes,
                onToggleRecentNote = viewModel::toggleRecentNote,
                onAttachPages = viewModel::setAttachedPages,
                onRemovePage = viewModel::removeAttachedPage,
                onQuote = viewModel::setQuote,
                onRemoveQuote = viewModel::clearQuote,
                onCreatePage = { id -> createPageSessionId = id },
                onGenerateSlides = { id -> openSlidesWizard(SlidesWizardSource.Chat(id)) },
                turnActions = turnActions,
                projectSurface = side.surface,
                hubProject = activeHubProject,
                activeSessionProject = activeSessionProject,
                onOpenProject = { projectId ->
                    viewModel.newChat()
                    sidebarViewModel.openProjectHub(projectId)
                },
                onOpenProjectsOverview = { sidebarViewModel.openProjectsOverview() },
                hubBody = activeHubProject?.let { project ->
                    {
                        ProjectHubBody(
                            project = project,
                            sessions = state.sessions,
                            sidebar = sidebarViewModel,
                            onOpenChat = { id ->
                                sidebarViewModel.closeProjectSurface()
                                viewModel.openSession(id)
                            },
                            onOpenNote = { id ->
                                sidebarViewModel.closeProjectSurface()
                                notesViewModel.openNoteFromLink(id)
                            },
                            detailRevision = side.detailRevision,
                            kinds = notes.kinds,
                            onCreatePage = { kind ->
                                sidebarViewModel.closeProjectSurface()
                                notesViewModel.createNote(kind = kind, groupId = project.id)
                            },
                            onGeneratePage = {
                                sidebarViewModel.closeProjectSurface()
                                openAiGenerate(AiGenerateTarget(groupId = project.id))
                            },
                        )
                    }
                },
                overviewBody = if (side.surface is ProjectSurface.Overview) {
                    {
                        ProjectsOverviewBody(
                            projects = side.projects,
                            sessions = state.sessions,
                            createProject = { name, description, icon, color -> sidebarViewModel.createProject(name, description, icon, color) },
                            onOpenProject = { projectId ->
                                viewModel.newChat()
                                sidebarViewModel.openProjectHub(projectId)
                            },
                            onQuickChatInProject = { projectId ->
                                viewModel.newChat()
                                sidebarViewModel.openProjectHub(projectId, focusComposer = true)
                            },
                            loaded = side.projectsLoaded,
                            failed = side.projectsFailed,
                            onRetry = sidebarViewModel::refreshProjectsIfNeeded,
                        )
                    }
                } else null,
            ) }
            // 复用同一个 NoteEditorScreen 和常驻 WebView：切页走 window.notefableEmbed.openPage，不再整页重建；
            // 冲突后"另存为新笔记"只改 open.id 不改 open.editor，也不会触发重新切页。
            open != null -> NoteEditorScreen(
                    host = noteEmbedHost,
                    open = open,
                    saveState = notes.saveState,
                    notice = (notes.notice ?: notes.error)?.let { notesErrorText(it) },
                    // 编辑器里的 AI 助手用 App 里选的模型和推理强度（网页按服务端的模型列表核对）。
                    embedUrl = { lang, theme, reveal ->
                        // kind：网页据此在读页面的同时就开始读那种编辑器（白板、幻灯片的编辑器不小）。
                        app.api.noteEmbedUrl(open.id, lang, state.selectedModel?.id, state.selectedReasoning, theme, reveal) + "&kind=" + open.kind.wire
                    },
                    model = state.selectedModel?.id,
                    reasoning = state.selectedReasoning,
                    onDownload = downloadNoteFile,
                    baseUrl = BuildConfig.BASE_URL,
                    cookieJar = app.cookieJar,
                    drawerOpen = drawerState.isOpen,
                    onMenu = { scope.launch { drawerState.open() } },
                    onBack = notesViewModel::closeNote,
                    onDismissNotice = notesViewModel::dismissNotice,
                    onPresentingChange = { slidesPresenting = it },
                    onMessage = { editor, message ->
                        when (message) {
                            is EmbedMessage.Ready -> {
                                if (blockDraggingEditor == editor) blockDraggingEditor = null
                                notesViewModel.onEditorReady(editor, message.id, message.title, message.icon, message.kind, message.version)
                            }
                            is EmbedMessage.Meta -> notesViewModel.onEditorMeta(editor, message.title, message.icon, message.version)
                            is EmbedMessage.SaveState -> notesViewModel.onEditorSaveState(editor, message.state)
                            is EmbedMessage.Missing -> notesViewModel.onEditorMissing(editor)
                            EmbedMessage.Trashed -> notesViewModel.onEditorTrashed(editor)
                            is EmbedMessage.OpenPage -> notesViewModel.openNoteFromLink(message.id)
                            // 反向链接里的聊天：和搜索结果一样，先保存笔记、切到聊天，再打开（有发言就滚到那里）。
                            is EmbedMessage.OpenChat -> openChatLink(
                                com.kakumine.notefable.data.ChatLink.Open(message.id, message.messageId), viewModel, notesViewModel,
                            )
                            EmbedMessage.PagesChanged -> Unit // 由 NoteEmbedHost.onPagesChanged 处理（停靠或切页中也不丢）
                            is EmbedMessage.StorageLimit -> if (notesViewModel.state.value.open?.editor == editor) {
                                noteUsageLimit = null
                                noteStorageLimit = editor to StorageLimitInfo(message.tier, message.used, message.limit)
                            }
                            is EmbedMessage.UsageLimit -> {
                                val current = notesViewModel.state.value.open
                                if (current?.editor == editor && (message.pageId == null || message.pageId == current.id)) {
                                    noteStorageLimit = null
                                    noteUsageLimit = editor to UsageLimitInfo(message.tier, message.kind)
                                }
                            }
                            is EmbedMessage.Drawing -> if (notesViewModel.state.value.open?.editor == editor) {
                                drawingEditor = editor.takeIf { message.active }
                            }
                            is EmbedMessage.BlockDrag -> if (notesViewModel.state.value.open?.editor == editor) {
                                blockDraggingEditor = editor.takeIf { message.state == "start" || message.state == "move" }
                            }
                            is EmbedMessage.Find -> Unit // 由 NoteEmbedHost.findResult 处理（查找栏在编辑页里）
                            // 桥自己处理：flushed 交给等着的 flush；导出文件的块在 JS 线程上拼好，经 onExportFile 交出来；
                            // 放映（横屏、全屏、常亮）由编辑页自己处理（NoteEditorScreen）。
                            // 向导的出现 / 消失走 NoteEmbedHost.onSlidesWizard。
                            is EmbedMessage.Flushed, is EmbedMessage.Presentation, is EmbedMessage.FileStart, is EmbedMessage.FileChunk,
                            is EmbedMessage.FileEnd, is EmbedMessage.FileAbort, is EmbedMessage.SlidesWizard,
                            is EmbedMessage.AiGenerate, is EmbedMessage.AiGenerateReady, is EmbedMessage.PptxImport, is EmbedMessage.SlidesJobs,
                            // 编辑栏的状态和菜单由 NoteEmbedHost 收下（editState / editMenus），不到这里。
                            is EmbedMessage.EditState, is EmbedMessage.EditMenus -> Unit
                        }
                    },
                    registerFlush = { bridge ->
                        notesViewModel.flushEditor = bridge?.let { b -> { b.flush() } }
                        notesViewModel.pushPageSettings = bridge?.let { b ->
                            { page -> b.pageSettings(com.kakumine.notefable.data.NoteFableJson.encodeToString(com.kakumine.notefable.data.NotePageSummary.serializer(), page)) }
                        }
                        notesViewModel.revealInEditor = bridge?.let { b -> { target -> b.reveal(target) } }
                        notesViewModel.refreshBacklinks = bridge?.let { b -> { b.refreshBacklinks() } }
                        notesViewModel.pushOpenPageIcon = bridge?.let { b -> { pageId, icon -> b.pageIcon(icon, pageId) } }
                    },
                    onExportFile = saveExportFile,
                    // 抽屉、检索、向导、统一 AI 生成或导入窗口盖在白板上时不在画图，两侧照常能返回（关掉它们）。
                    drawing = drawingEditor == open.editor && !drawerState.isOpen && !searchOpen && notes.slidesWizard == null && notes.aiGenerate == null && notes.pptxImport == null,
                    blockDragging = blockDraggingEditor == open.editor && !drawerState.isOpen && !searchOpen && notes.slidesWizard == null && notes.aiGenerate == null && notes.pptxImport == null,
                    onChatLink = { link -> openChatLink(link, viewModel, notesViewModel) },
                    onChangeIcon = { icon -> scope.launch { notesViewModel.changeIcon(open.id, icon) } },
                    onUploadIcon = notesViewModel::uploadNoteIcon,
                    onIconStorageLimit = { limit ->
                        noteUsageLimit = null
                        noteStorageLimit = open.editor to limit
                    },
                    page = notes.pages.firstOrNull { it.id == open.id },
                    onRenamePage = notes.pages.firstOrNull { it.id == open.id }?.let { target -> { dialog = NotesDialogState.RenamePage(target.copy(title = open.title)) } },
                    menu = NotePageMenuActions(
                        error = notes.groupError,
                        busy = notes.busy,
                        onSettings = { settings -> scope.launch { notesViewModel.updateSettings(open.id, settings) } },
                        onFavorite = { favorite -> scope.launch { notesViewModel.setFavorite(open.id, favorite) } },
                        onDuplicate = { notesViewModel.duplicate(open.id) },
                        onAddInside = { notesViewModel.createNote(open.id) },
                        onMove = { dialog = NotesDialogState.Move(open.id) },
                        onCopyMarkdown = {
                            val pageId = open.id
                            scope.launch {
                                val exported = notesViewModel.exportNote(pageId) ?: return@launch
                                notesViewModel.takeExport(pageId)
                                if (notesViewModel.state.value.open?.id != pageId) return@launch
                                val copied = runCatching {
                                    val clipboard = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return@runCatching false
                                    clipboard.setPrimaryClip(ClipData.newPlainText("Markdown", exported.markdown))
                                    true
                                }.getOrDefault(false)
                                if (copied) {
                                    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                                        Toast.makeText(app, R.string.copied_as_markdown, Toast.LENGTH_SHORT).show()
                                    }
                                } else {
                                    notesViewModel.exportFailed()
                                }
                            }
                        },
                        onExport = { exportNote(open.id) },
                        onTrash = { notes.pages.firstOrNull { it.id == open.id }?.let { dialog = NotesDialogState.TrashNote(it) } },
                        // 画成图：先让编辑器存上（服务端读已保存的内容），存不上就提示、不开始；存上了开始（或重开同一篇的任务）并打开窗口。
                        onDrawDiagram = {
                            val pageId = open.id
                            val diagramGeneration = diagrams.currentGeneration
                            val notesGeneration = notesViewModel.identityGeneration
                            scope.launch {
                                if (notesViewModel.identityGeneration != notesGeneration) return@launch
                                diagrams.startWhenReady(
                                    com.kakumine.notefable.data.DiagramSource.Note(pageId),
                                    currentModel,
                                    expectedGeneration = diagramGeneration,
                                ) {
                                    notesViewModel.saveBeforeDiagram(pageId)
                                }?.let { diagramKey = it }
                            }
                        },
                        drawingDiagram = diagramJobs[com.kakumine.notefable.data.DiagramSource.Note(open.id).key] is com.kakumine.notefable.data.DiagramJob.Working,
                        // 生成幻灯片：向导盖在编辑器上，读这篇之前由网页自己保存。
                        onGenerateSlides = { openSlidesWizard(SlidesWizardSource.Note(open.id)) },
                        generatingSlides = open.id in noteEmbedHost.generatingSlides,
                        // 导入 PowerPoint：窗口盖在编辑器上，默认放到当前幻灯片所在项目。
                        onImportPptx = { openPptxImport(PptxImportTarget(groupId = notes.pages.firstOrNull { it.id == open.id }?.resolvedProjectId)) },
                    ),
                    slidesWizard = notes.slidesWizard?.takeIf { it.editor == open.editor },
                    onSlidesWizardShown = notesViewModel::onSlidesWizardShown,
                    onSlidesWizardDismiss = notesViewModel::dismissSlidesWizard,
                    aiGenerate = notes.aiGenerate?.takeIf { it.editor == open.editor },
                    onAiGenerateShown = notesViewModel::onAiGenerateShown,
                    onAiGenerateDismiss = notesViewModel::dismissAiGenerate,
                    pptxImport = notes.pptxImport?.takeIf { it.editor == open.editor },
                    onPptxImportShown = notesViewModel::onPptxImportShown,
                    onPptxImportDismiss = notesViewModel::dismissPptxImport,
                    onShare = { dialog = NotesDialogState.Share(open.id, notes.pages.firstOrNull { it.id == open.id }?.kind ?: open.kind) },
                    prompt = noteStorageLimit?.takeIf { it.first == open.editor }?.let<Pair<String, StorageLimitInfo>, @Composable () -> Unit> { (_, limit) ->
                        {
                            // 登录成功后编辑器会关掉（身份变了），提示随之消失；取消登录时提示留着。
                            StorageLimitPrompt(
                                limit = limit, account = account, attachmentsLost = false,
                                onSignIn = openSignIn, onClose = { noteStorageLimit = null },
                            )
                        }
                    } ?: noteUsageLimit?.takeIf { it.first == open.editor }?.let { (_, usage) ->
                        usageLimitPrompt(usage, account, openSignIn) { noteUsageLimit = null }
                    },
                )
            else -> Column(Modifier.fillMaxSize().background(Sm.Background)) {
                // 笔记列表的顶栏：网页手机版是左边菜单、右边搜索。
                Row(Modifier.fillMaxWidth().statusBarsPadding().height(56.dp).padding(horizontal = 10.4.dp), verticalAlignment = Alignment.CenterVertically) {
                    TopIconButton(Lucide.Menu, stringResource(R.string.open_menu), { scope.launch { drawerState.open() } })
                    Spacer(Modifier.weight(1f))
                    TopIconButton(Lucide.Search, stringResource(R.string.search_chats_and_notes), openSearch)
                }
                NotesHome(
                    state = notes,
                    projects = side.projects,
                    projectsLoaded = side.projectsLoaded,
                    projectsFailed = side.projectsFailed,
                    onSwitch = notesViewModel::setWorkspace,
                    onOpen = notesViewModel::openNote,
                    onCreate = { kind -> notesViewModel.createNote(kind = kind) },
                    onMove = { dialog = NotesDialogState.Move(it.id) },
                    onOpenProject = openProjectFromWorkspace,
                    onNewProject = { dialog = NotesDialogState.CreateProject },
                    onRetry = {
                        notesViewModel.refresh()
                        sidebarViewModel.refreshProjectsIfNeeded()
                    },
                    reorder = noteReorder,
                    onToggleExpanded = notesViewModel::toggleExpanded,
                    onImport = pickMarkdownImport,
                    onGenerate = openAiGenerate,
                    onImportPptx = { openPptxImport(PptxImportTarget()) },
                )
            }
        }
    }

    NotesDialogs(dialog, notes, side.projects, notesViewModel, sidebarViewModel) { dialog = null }
    if (notes.importTarget) ImportTargetDialog(side.projects, notesViewModel::chooseImportTarget, notesViewModel::cancelImportTarget)

    createPageSessionId?.let { sessionId ->
        androidx.compose.runtime.key(sessionId) {
            CreatePageDialog(
                sessionId = sessionId,
                model = state.selectedModel?.id,
                busy = sessionId == state.activeSessionId && (state.sending || state.upload != null),
                store = app.answerExports(),
                onOpenPage = { id, title -> notesViewModel.openNote(id, title) },
                onClose = { createPageSessionId = null },
            )
        }
    }

    diagramKey?.let { key ->
        androidx.compose.runtime.key(key) {
            DrawDiagramDialog(
                jobKey = key,
                model = state.selectedModel?.id,
                store = diagrams,
                account = account,
                onSignIn = openSignIn,
                onOpenPage = notesViewModel::openCreatedPage,
                onClose = { diagramKey = null },
            )
        }
    }

    previewProposal?.let { proposal ->
        // 换了提案时整个画面重来：旧画面先把借用的常驻 WebView 停回去（onDispose），新画面在效果里再决定借不借。
        androidx.compose.runtime.key(proposal.id) {
            ProposalPreviewScreen(
                proposal = proposal,
                host = noteEmbedHost,
                previewUrl = { lang, theme -> app.api.proposalPreviewUrl(proposal.id, lang, theme) },
                baseUrl = BuildConfig.BASE_URL,
                cookieJar = app.cookieJar,
                onClose = { previewProposal = null },
            )
        }
    }

    // 画面上没有编辑器时的向导（聊天、笔记列表）：全屏画面接过常驻 WebView。
    notes.slidesWizard?.takeIf { it.editor == null && notes.visibleEditor == null }?.let { wizard ->
        SlidesWizardScreen(
            host = noteEmbedHost,
            wizard = wizard,
            embedUrl = { lang, theme -> app.api.slidesWizardUrl(lang, state.selectedModel?.id, state.selectedReasoning, theme) },
            model = state.selectedModel?.id,
            reasoning = state.selectedReasoning,
            baseUrl = BuildConfig.BASE_URL,
            cookieJar = app.cookieJar,
            onShown = notesViewModel::onSlidesWizardShown,
            onDismiss = notesViewModel::dismissSlidesWizard,
            prompt = wizardStorageLimit?.let { limit ->
                { StorageLimitPrompt(limit = limit, account = account, attachmentsLost = false, onSignIn = openSignIn) { wizardStorageLimit = null } }
            } ?: wizardUsageLimit?.let { usageLimitPrompt(it, account, openSignIn) { wizardUsageLimit = null } },
        )
    }

    // 画面上没有编辑器时的统一「用 AI 生成」（工作区首页、空状态、侧栏）：全屏画面接过常驻 WebView。
    notes.aiGenerate?.takeIf { it.editor == null && notes.visibleEditor == null }?.let { aiGen ->
        AiGenerateScreen(
            host = noteEmbedHost,
            aiGenerate = aiGen,
            embedUrl = { lang, theme -> app.api.slidesWizardUrl(lang, state.selectedModel?.id, state.selectedReasoning, theme) },
            model = state.selectedModel?.id,
            reasoning = state.selectedReasoning,
            baseUrl = BuildConfig.BASE_URL,
            cookieJar = app.cookieJar,
            onShown = notesViewModel::onAiGenerateShown,
            onDismiss = notesViewModel::dismissAiGenerate,
            prompt = aiGenerateStorageLimit?.let { limit ->
                { StorageLimitPrompt(limit = limit, account = account, attachmentsLost = false, onSignIn = openSignIn) { aiGenerateStorageLimit = null } }
            } ?: aiGenerateUsageLimit?.let { usageLimitPrompt(it, account, openSignIn) { aiGenerateUsageLimit = null } },
        )
    }

    // 画面上没有编辑器时的 PowerPoint 导入（笔记列表、空状态、侧栏）：全屏画面接过常驻 WebView 与系统文件选择器。
    notes.pptxImport?.takeIf { it.editor == null && notes.visibleEditor == null }?.let { pptxImport ->
        PptxImportScreen(
            host = noteEmbedHost,
            pptxImport = pptxImport,
            embedUrl = { lang, theme -> app.api.slidesWizardUrl(lang, state.selectedModel?.id, state.selectedReasoning, theme) },
            baseUrl = BuildConfig.BASE_URL,
            cookieJar = app.cookieJar,
            onShown = notesViewModel::onPptxImportShown,
            onDismiss = notesViewModel::dismissPptxImport,
            prompt = pptxImportStorageLimit?.let { limit ->
                { StorageLimitPrompt(limit = limit, account = account, attachmentsLost = false, onSignIn = openSignIn) { pptxImportStorageLimit = null } }
            },
        )
    }

    if (searchOpen) {
        val searchBackend = remember { com.kakumine.notefable.data.SearchApi(app.api.http) }
        SearchScreen(
            backend = searchBackend,
            projects = side.projects,
            currentProjectId = if (notes.workspace == Workspace.Notes) {
                notes.open?.let { open -> notes.pages.firstOrNull { it.id == open.id }?.resolvedProjectId }
            } else {
                (side.surface as? ProjectSurface.Hub)?.projectId
                    ?: state.sessions.firstOrNull { it.id == state.activeSessionId }?.projectId
            },
            chatFirst = notes.workspace == Workspace.Chat,
            onClose = { searchOpen = false },
            onOpenChat = { id, messageId ->
                sidebarViewModel.closeProjectSurface()
                closeDrawer()
                openChatLink(com.kakumine.notefable.data.ChatLink.Open(id, messageId), viewModel, notesViewModel)
            },
            onOpenNote = { id, title, icon, kind, reveal ->
                sidebarViewModel.closeProjectSurface()
                closeDrawer()
                notesViewModel.openNote(id, title, icon, kind, reveal)
            },
        )
    }

    notes.trash?.let { trash ->
        TrashSheet(
            trash = trash,
            onClose = notesViewModel::closeTrash,
            onRetry = { notesViewModel.loadTrash() },
            onConfirmAll = notesViewModel::confirmEmptyTrash,
            onEmpty = notesViewModel::emptyTrash,
            onRestore = notesViewModel::restore,
            onConfirmOne = notesViewModel::confirmDeleteForever,
            onDeleteForever = notesViewModel::deleteForever,
        )
    }
}

/** 编辑器或向导上方的使用次数上限提示：未登录（服务端开了登录）给登录，免费会员给升级；其它情况网页里已经写了原因。 */
private fun usageLimitPrompt(
    usage: UsageLimitInfo,
    account: AccountUiState,
    onSignIn: () -> Unit,
    onClose: () -> Unit,
): (@Composable () -> Unit)? = when {
    usage.tier == "guest" && account.configured && account.user == null -> {
        { GuestLimitPrompt(kind = usage.kind, attachmentsLost = false, onSignIn = onSignIn, onClose = onClose) }
    }
    usage.tier == "member" && account.user != null -> {
        { UpgradeLimitPrompt(kind = usage.kind, onClose = onClose) }
    }
    else -> null
}

@Composable
private fun NotesDialogs(
    dialog: NotesDialogState?,
    notes: NotesUiState,
    projects: List<ChatProjectSummary>,
    vm: NotesViewModel,
    sidebar: SidebarViewModel,
    onClose: () -> Unit,
) {
    val close = {
        vm.clearGroupError()
        onClose()
    }
    when (dialog) {
        null -> Unit
        is NotesDialogState.Move -> {
            val page = notes.pages.firstOrNull { it.id == dialog.pageId }
            if (page == null) close() else MoveNoteDialog(
                page = page,
                projects = projects,
                error = notes.groupError,
                onMove = vm::moveNote,
                onCreateProject = { name ->
                    val result = sidebar.createProject(name)
                    if (result.first != null) vm.expandProjectsSection()
                    result
                },
                onClose = close,
                state = notes,
                onMoveToPage = vm::moveToPage,
            )
        }
        NotesDialogState.CreateProject -> ProjectEditorDialog(
            onClose = close,
            onSave = { name, description, icon, color ->
                val (created, err) = sidebar.createProject(name, description, icon, color)
                if (created != null) vm.expandProjectsSection()
                err
            },
        )
        is NotesDialogState.EditProject -> ProjectEditorDialog(
            project = dialog.project,
            onClose = close,
            onSave = { name, description, icon, color ->
                sidebar.updateProject(
                    id = dialog.project.id,
                    name = name,
                    description = description,
                    clearDescription = description == null,
                    icon = icon,
                    color = color,
                ).second
            },
        )
        is NotesDialogState.RenamePage -> GroupNameDialog(
            stringResource(R.string.pg_rename_page), editablePageTitle(dialog.page.title), stringResource(R.string.save), notes.groupError,
            placeholder = displayPageTitle(null, dialog.page.kind), maxLength = 200,
            onSubmit = { title -> vm.renamePage(dialog.page.id, title) }, onClose = close,
        )
        is NotesDialogState.DeleteProject -> DeleteDialog(
            title = stringResource(R.string.delete_project),
            name = dialog.project.name,
            body = stringResource(R.string.sb_project_delete_body, dialog.project.name),
            onClose = close,
        ) { sidebar.deleteProject(dialog.project.id) }
        is NotesDialogState.TrashNote -> ConfirmDialog(
            stringResource(R.string.trash_note_title),
            stringResource(R.string.trash_note_body, displayPageTitle(dialog.page.title, dialog.page.kind), TRASH_RETENTION_DAYS) +
                (if (notes.children(dialog.page.id).isNotEmpty()) " " + stringResource(R.string.pg_subpages_to_trash) else ""),
            stringResource(R.string.move_to_trash),
            notes.error,
            onConfirm = { vm.trashNote(dialog.page.id) },
            onClose = close,
        )
        is NotesDialogState.Share -> NoteShareDialog(dialog.pageId, vm, close, kind = dialog.kind)
    }
}

// 侧边栏（网页 .notion-sidebar，手机抽屉）：宽 292（最多 85% 屏宽）、底色 #F9F9FB / 深色 #0D0E11；头部高 56（品牌）；
// 下面是 Chat / Workspace 切换（左右 10、上距 2），再下面是当前模式的内容，最底部是账号区。
@Composable
internal fun AppDrawer(
    workspace: Workspace,
    onSwitch: (Workspace) -> Unit,
    onSearch: () -> Unit,
    onClose: () -> Unit,
    onOpenQuickGuide: () -> Unit,
    footer: @Composable () -> Unit,
    body: @Composable ColumnScope.() -> Unit,
) {
    val screenWidthDp = LocalConfiguration.current.screenWidthDp.dp
    val drawerWidth = minOf(280.dp, screenWidthDp * 0.85f)
    ModalDrawerSheet(
        modifier = Modifier.width(drawerWidth),
        drawerShape = RectangleShape,
        drawerContainerColor = Sm.Sidebar,
        drawerTonalElevation = 0.dp,
    ) {
        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth().height(56.dp).padding(start = 16.dp, end = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                // 网页 NoteFableLogo：设置里换过图标就画那个表情 / 图片。
                AppIcon(22.dp, Sm.Ink, stage = CharacterStage.Brand)
                Spacer(Modifier.width(9.dp))
                Text(stringResource(R.string.app_title), color = Sm.Ink, fontSize = 17.sp, fontWeight = FontWeight(680), letterSpacing = (-0.3).sp)
                Spacer(Modifier.weight(1f))
                TopIconButton(Lucide.Search, stringResource(R.string.search), onSearch, iconSize = 17.dp)
                Spacer(Modifier.width(2.dp))
                // 头部右侧的"关闭侧栏"（.notion-icon-button 40，PanelLeftClose 18 灰）；聊天和笔记两边的网页侧栏都有。
                TopIconButton(Lucide.PanelLeftClose, stringResource(R.string.sb_close_sidebar), onClose, iconSize = 18.dp)
            }
            // 无边框两行一级导航（Chat / Workspace），避免窄抽屉下日语/长语种挤压，字号与新版侧栏对齐。
            val navLabel = stringResource(R.string.workspace_mode)
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 2.dp)
                    .semantics { contentDescription = navLabel },
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                DrawerNavRow(stringResource(R.string.chat_mode), Lucide.MessageSquareText, workspace == Workspace.Chat) { onSwitch(Workspace.Chat) }
                DrawerNavRow(stringResource(R.string.note_mode), Lucide.LayoutGrid, workspace == Workspace.Notes) { onSwitch(Workspace.Notes) }
            }
            body()
            CompositionLocalProvider(LocalOpenQuickGuide provides onOpenQuickGuide) { footer() }
        }
    }
}

@Composable
private fun DrawerNavRow(label: String, icon: List<String>, active: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(11.dp)
    val lineBreak = remember(label) { headingLineBreakFor(label) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp)
            .clip(shape)
            .then(if (active) Modifier.background(Sm.ActiveRow) else Modifier)
            .clickable(onClick = onClick)
            .semantics {
                role = Role.Button
                selected = active
            }
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(11.dp),
    ) {
        LucideIcon(icon, 17.dp, if (active) Sm.Ink else Sm.Muted)
        Text(
            label,
            color = if (active) Sm.Ink else Sm.Text,
            fontSize = 15.5.sp,
            fontWeight = if (active) FontWeight(620) else FontWeight(500),
            style = TextStyle(lineBreak = lineBreak),
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
