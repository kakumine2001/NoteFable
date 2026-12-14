package com.kakumine.notefable.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.roundToIntRect
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.MAX_PROJECT_FILES
import com.kakumine.notefable.data.MAX_PROJECT_FILE_BYTES
import com.kakumine.notefable.data.MAX_PROJECT_INSTRUCTIONS
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.SessionSummary
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.URLEncoder

private enum class HubTab { Chats, Knowledge }
private enum class HubSheet { Instructions, Knowledge, Edit, Delete }

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProjectHubBody(
    project: ChatProjectSummary,
    sessions: List<SessionSummary>,
    sidebar: SidebarViewModel,
    onOpenChat: (String) -> Unit,
    onOpenNote: (String) -> Unit,
    modifier: Modifier = Modifier,
    detailRevision: Int = 0,
    kinds: List<PageKind> = listOf(PageKind.Note),
    onCreatePage: ((PageKind) -> Unit)? = null,
    onGeneratePage: (() -> Unit)? = null,
    onImportPptx: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val downloadFile = rememberNoteFileDownloader((context.applicationContext as NoteFableApp).api)
    val scope = rememberCoroutineScope()
    val untitled = stringResource(R.string.sb_untitled)
    val initialDetail = remember(project.id) { sidebar.cachedProjectDetail(project.id) }
    var detail by remember(project.id) { mutableStateOf(initialDetail) }
    var detailVerified by remember(project.id) { mutableStateOf(false) }
    var loading by remember(project.id) { mutableStateOf(initialDetail == null) }
    var loadError by remember(project.id) { mutableStateOf<SidebarError?>(null) }
    var tab by remember(project.id) { mutableStateOf(HubTab.Chats) }
    var sheet by remember(project.id) { mutableStateOf<HubSheet?>(null) }
    var menuAnchor by remember(project.id) { mutableStateOf<IntRect?>(null) }
    var addMenuAnchor by remember(project.id) { mutableStateOf<IntRect?>(null) }
    var pinBusy by remember { mutableStateOf(false) }
    var uploading by remember(project.id) { mutableStateOf(false) }
    var deletingFileId by remember(project.id) { mutableStateOf<String?>(null) }
    var savingNotes by remember(project.id) { mutableStateOf(false) }
    // 存错误本身，显示时再按当前界面语言取文案：请求回来前后换了语言也不会留着旧语言。
    var knowledgeError by remember(project.id) { mutableStateOf<SidebarError?>(null) }
    val currentProjectId by rememberUpdatedState(project.id)

    val pickFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri == null || !detailVerified) return@rememberLauncherForActivityResult
        val targetProjectId = currentProjectId
        val currentFiles = detail?.files.orEmpty()
        if (currentFiles.size >= MAX_PROJECT_FILES) {
            knowledgeError = SidebarError(detail = null, fallback = R.string.sb_project_files_limit, fallbackArgs = listOf(MAX_PROJECT_FILES))
            return@rememberLauncherForActivityResult
        }
        uploading = true
        knowledgeError = null
        scope.launch {
            val loaded = withContext(Dispatchers.IO) { readPickedProjectFile(context, uri) }
            if (currentProjectId != targetProjectId) return@launch
            if (loaded == null) {
                uploading = false
                knowledgeError = SidebarError(detail = null, fallback = R.string.sb_err_upload_project_file)
                return@launch
            }
            if (loaded.bytes.size > MAX_PROJECT_FILE_BYTES) {
                uploading = false
                knowledgeError = SidebarError(detail = null, fallback = R.string.sb_file_too_large)
                return@launch
            }
            val (created, err) = sidebar.uploadProjectFile(targetProjectId, loaded.filename, loaded.mimeType, loaded.bytes)
            if (currentProjectId != targetProjectId) return@launch
            uploading = false
            if (created != null) {
                detail?.let { current ->
                    val next = current.copy(files = current.files.filterNot { it.id == created.id } + created)
                    detail = next
                    sidebar.cacheProjectDetail(next)
                }
            } else {
                knowledgeError = SidebarError(err?.detail, R.string.sb_err_upload_project_file)
            }
        }
    }

    fun removeFile(fileId: String) {
        if (!detailVerified || deletingFileId != null) return
        val targetProjectId = currentProjectId
        deletingFileId = fileId
        knowledgeError = null
        scope.launch {
            val err = sidebar.deleteProjectFile(targetProjectId, fileId)
            if (currentProjectId != targetProjectId) return@launch
            deletingFileId = null
            if (err == null) {
                detail?.let { current ->
                    val next = current.copy(files = current.files.filterNot { it.id == fileId })
                    detail = next
                    sidebar.cacheProjectDetail(next)
                }
            } else {
                knowledgeError = SidebarError(err.detail, R.string.sb_err_delete_project_file)
            }
        }
    }

    fun removeLinkedNote(noteId: String) {
        val current = detail ?: return
        if (!detailVerified || savingNotes) return
        val targetProjectId = currentProjectId
        val nextNotes = current.notes.filterNot { it.id == noteId }
        savingNotes = true
        knowledgeError = null
        scope.launch {
            val err = sidebar.saveProjectSettings(targetProjectId, ProjectSettingsChanges(instructions = null, noteIds = nextNotes.map { it.id }))
            if (currentProjectId != targetProjectId) return@launch
            savingNotes = false
            if (err == null) {
                detail?.let { latest ->
                    val next = latest.copy(notes = nextNotes)
                    detail = next
                    sidebar.cacheProjectDetail(next)
                }
            } else {
                knowledgeError = SidebarError(err.detail, R.string.sb_err_save_project_settings)
            }
        }
    }

    LaunchedEffect(project.id, detailRevision) {
        if (detail == null) loading = true
        detailVerified = false
        loadError = null
        sidebar.loadProjectDetail(project.id)
            .onSuccess {
                detail = it
                detailVerified = true
                loadError = null
            }
            .onFailure {
                detail = null
                detailVerified = false
                if (sheet == HubSheet.Instructions || sheet == HubSheet.Knowledge) {
                    sheet = null
                }
                loadError = SidebarError.of(it, R.string.sb_err_load_project_settings)
            }
        loading = false
    }

    val projectSessions = remember(sessions, project.id) {
        orderedSessions(sessions.filter { it.projectId == project.id })
    }
    val files = detail?.files.orEmpty()
    val projectPages = detail?.pages.orEmpty()
    val linkedNoteIds = detail?.linkedNoteIds.orEmpty()
    val externalNotes = detail?.externalNotes.orEmpty()
    val knowledgeCount = detail?.knowledgeCount ?: project.resolvedKnowledgeCount

    Column(
        modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 14.dp),
    ) {
        // Hero header
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            ProjectBadge(icon = project.icon, color = project.color, size = ProjectBadgeSize.Lg)
            Column(Modifier.weight(1f)) {
                Text(
                    project.name,
                    color = Sm.Ink,
                    fontSize = 22.sp,
                    lineHeight = 27.sp,
                    fontWeight = FontWeight(740),
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!project.description.isNullOrBlank()) {
                    Text(
                        project.description,
                        color = Sm.Muted,
                        fontSize = 13.5.sp,
                        lineHeight = 19.sp,
                        modifier = Modifier.padding(top = 3.dp).clickable { sheet = HubSheet.Edit },
                    )
                } else {
                    Text(
                        stringResource(R.string.sb_add_description),
                        color = Sm.Faint,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(top = 3.dp).clickable { sheet = HubSheet.Edit },
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                val pinLabel = stringResource(if (project.pinned) R.string.sb_unpin else R.string.sb_pin)
                val pinFg = if (project.pinned) (if (Sm.isDark) Color(0xFFFBBF24) else Color(0xFFD97706)) else Sm.Muted
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(Sm.Surface)
                        .border(1.dp, if (project.pinned) pinFg.copy(alpha = 0.4f) else Sm.Border, CircleShape)
                        .clickable(enabled = !pinBusy) {
                            pinBusy = true
                            scope.launch {
                                sidebar.toggleProjectPin(project)
                                pinBusy = false
                            }
                        }
                        .semantics { contentDescription = pinLabel; role = Role.Button },
                    contentAlignment = Alignment.Center,
                ) {
                    LucideIcon(if (project.pinned) Lucide.PinOff else Lucide.Pin, 16.dp, pinFg)
                }
                var moreBounds by remember { mutableStateOf(IntRect.Zero) }
                val moreLabel = stringResource(R.string.sb_actions_for_project, project.name)
                Box(
                    Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(Sm.Surface)
                        .border(1.dp, Sm.Border, CircleShape)
                        .onGloballyPositioned { moreBounds = it.boundsInWindow().roundToIntRect() }
                        .clickable { menuAnchor = moreBounds }
                        .semantics { contentDescription = moreLabel; role = Role.Button },
                    contentAlignment = Alignment.Center,
                ) {
                    LucideIcon(Lucide.MoreHorizontal, 16.dp, Sm.Muted)
                }
            }
        }

        Spacer(Modifier.height(16.dp))

        val instructionsPreview = when {
            loading && detail == null -> stringResource(R.string.sb_loading)
            !detail?.instructions.isNullOrBlank() -> detail!!.instructions!!
            else -> stringResource(R.string.sb_instructions_empty)
        }
        InstructionsCard(
            preview = instructionsPreview,
            enabled = detail != null,
            onClick = { if (detail != null) sheet = HubSheet.Instructions },
        )

        loadError?.let {
            Text(sidebarErrorText(it), color = Sm.Danger, fontSize = 13.sp, modifier = Modifier.padding(top = 10.dp))
        }

        Spacer(Modifier.height(18.dp))

        // Segmented Tabs: Chats (N) | Knowledge (N) + unified Add menu
        FlowRow(
            Modifier.fillMaxWidth().padding(bottom = 10.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(8.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                HubTabPill(
                    label = stringResource(R.string.chats),
                    count = projectSessions.size,
                    active = tab == HubTab.Chats,
                    onClick = { tab = HubTab.Chats },
                )
                HubTabPill(
                    label = stringResource(R.string.sb_knowledge),
                    count = knowledgeCount,
                    active = tab == HubTab.Knowledge,
                    onClick = { tab = HubTab.Knowledge },
                )
            }
            if (tab == HubTab.Knowledge && (onCreatePage != null || detail != null)) {
                var addBounds by remember { mutableStateOf(IntRect.Zero) }
                Row(
                    Modifier
                        .clip(CircleShape)
                        .background(Sm.Surface)
                        .border(1.dp, Sm.Border, CircleShape)
                        .onGloballyPositioned { addBounds = it.boundsInWindow().roundToIntRect() }
                        .clickable(enabled = !uploading) { addMenuAnchor = addBounds }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    if (uploading) {
                        Spinner(14.dp, Sm.Ink)
                    } else {
                        LucideIcon(Lucide.Plus, 14.dp, Sm.Ink, strokeWidth = 2.1f)
                    }
                    Text(
                        stringResource(if (uploading) R.string.sb_uploading else R.string.attach_add),
                        color = Sm.Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(Sm.Border))
        Spacer(Modifier.height(8.dp))

        when (tab) {
            HubTab.Chats -> {
                if (projectSessions.isEmpty()) {
                    Text(
                        stringResource(R.string.sb_no_project_chats),
                        color = Sm.Muted,
                        fontSize = 14.sp,
                        modifier = Modifier.padding(vertical = 24.dp, horizontal = 8.dp),
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        projectSessions.forEach { session ->
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(11.dp))
                                    .clickable { onOpenChat(session.id) }
                                    .padding(horizontal = 10.dp, vertical = 11.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(Modifier.size(26.dp), contentAlignment = Alignment.Center) {
                                    if (!session.icon.isNullOrBlank()) Text(session.icon, fontSize = 17.sp)
                                    else LucideIcon(Lucide.MessageSquareText, 16.dp, Sm.Muted)
                                }
                                Text(
                                    session.title,
                                    color = Sm.Ink,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                if (session.pinned) LucideIcon(Lucide.Pin, 12.dp, Sm.Faint)
                                val ago = formatShortRelativeTime(session.updatedAt)
                                if (ago.isNotEmpty()) Text(ago, color = Sm.Faint, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
            HubTab.Knowledge -> {
                knowledgeError?.let {
                    Text(sidebarErrorText(it), color = Sm.Danger, fontSize = 13.sp, modifier = Modifier.padding(bottom = 10.dp))
                }
                when {
                    loading && detail == null -> Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) {
                        Spinner(18.dp, Sm.Muted)
                    }
                    detail == null -> Unit
                    files.isEmpty() && projectPages.isEmpty() && externalNotes.isEmpty() -> Text(
                        stringResource(R.string.sb_knowledge_empty_hint),
                        color = Sm.Muted,
                        fontSize = 14.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp, horizontal = 8.dp),
                    )
                    else -> Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        if (files.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                KnowledgeSectionHeader(
                                    title = stringResource(R.string.sb_uploaded_files),
                                    hint = "${files.size}/$MAX_PROJECT_FILES",
                                )
                                files.forEach { file ->
                                    val sizeText = formatBytesCompact(file.size)
                                    val meta = if (file.isImage) "$sizeText · ${stringResource(R.string.sb_image_label)}" else sizeText
                                    val downloadLabel = stringResource(R.string.sb_download_name, file.filename)
                                    val removeLabel = stringResource(R.string.sb_remove_title, file.filename)
                                    val deleting = deletingFileId == file.id
                                    Row(
                                        Modifier.fillMaxWidth().clip(RoundedCornerShape(11.dp)),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Row(
                                            Modifier
                                                .weight(1f)
                                                .clip(RoundedCornerShape(11.dp))
                                                .clickable(enabled = deletingFileId == null) {
                                                    val pid = URLEncoder.encode(project.id, "UTF-8")
                                                    val fid = URLEncoder.encode(file.id, "UTF-8")
                                                    val fname = URLEncoder.encode(file.filename, "UTF-8")
                                                    downloadFile("/api/chat-projects/$pid/files/$fid?name=$fname")
                                                }
                                                .semantics { contentDescription = downloadLabel }
                                                .padding(horizontal = 10.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            FileKindTag(file)
                                            Column(Modifier.weight(1f)) {
                                                Text(
                                                    file.filename,
                                                    color = Sm.Ink,
                                                    fontSize = 15.sp,
                                                    fontWeight = FontWeight.Medium,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                Text(
                                                    meta,
                                                    color = Sm.Muted,
                                                    fontSize = 12.sp,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                            LucideIcon(Lucide.Download, 14.dp, Sm.Faint)
                                        }
                                        Box(
                                            Modifier
                                                .padding(end = 4.dp)
                                                .size(34.dp)
                                                .clip(RoundedCornerShape(9.dp))
                                                .clickable(enabled = detailVerified && deletingFileId == null) { removeFile(file.id) }
                                                .semantics { contentDescription = removeLabel; role = Role.Button },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            if (deleting) {
                                                Spinner(14.dp, Sm.Muted)
                                            } else {
                                                LucideIcon(Lucide.Trash2, 15.dp, if (detailVerified) Sm.Faint else Sm.Faint.copy(alpha = 0.45f))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if (projectPages.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                KnowledgeSectionHeader(
                                    title = stringResource(R.string.sb_pages_in_project),
                                    hint = stringResource(R.string.sb_included_automatically),
                                )
                                projectPages.forEach { page ->
                                    val alwaysIncluded = page.id in linkedNoteIds
                                    HubKnowledgePageRow(
                                        note = page,
                                        untitled = untitled,
                                        badge = if (alwaysIncluded) stringResource(R.string.sb_always_included) else null,
                                        onClick = { onOpenNote(page.id) },
                                        onRemove = if (alwaysIncluded) ({ removeLinkedNote(page.id) }) else null,
                                        removeEnabled = detailVerified && !savingNotes,
                                    )
                                }
                            }
                        }
                        if (externalNotes.isNotEmpty()) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                KnowledgeSectionHeader(
                                    title = stringResource(R.string.sb_linked_from_workspace),
                                    hint = stringResource(R.string.sb_always_included),
                                )
                                externalNotes.forEach { note ->
                                    HubKnowledgePageRow(
                                        note = note,
                                        untitled = untitled,
                                        badge = null,
                                        onClick = { onOpenNote(note.id) },
                                        onRemove = { removeLinkedNote(note.id) },
                                        removeEnabled = detailVerified && !savingNotes,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    menuAnchor?.let { anchor ->
        ActionsMenu(anchor, stringResource(R.string.sb_actions_for_project, project.name), { menuAnchor = null }, animated = true) {
            MenuItem(stringResource(R.string.sb_edit_project), Lucide.Pencil) {
                menuAnchor = null
                sheet = HubSheet.Edit
            }
            Box(Modifier.padding(horizontal = 8.dp, vertical = 4.dp).fillMaxWidth().height(1.dp).background(Sm.Border))
            MenuItem(stringResource(R.string.delete_project), Lucide.Trash2, danger = true) {
                menuAnchor = null
                sheet = HubSheet.Delete
            }
        }
    }

    addMenuAnchor?.let { anchor ->
        val importPptx = onImportPptx?.takeIf { PageKind.Slides in kinds }
        val filesFull = files.size >= MAX_PROJECT_FILES
        ActionsMenu(anchor, stringResource(R.string.attach_add), { addMenuAnchor = null }, animated = true) {
            if (onCreatePage != null) {
                kinds.forEach { kind ->
                    val name = if (kinds.size > 1) pageKindLabel(kind) else newPageLabel(kind)
                    MenuItem(stringResource(name), pageKindIcon(kind)) {
                        addMenuAnchor = null
                        onCreatePage(kind)
                    }
                }
                if (onGeneratePage != null || importPptx != null) {
                    Box(Modifier.padding(horizontal = 8.dp, vertical = 4.dp).fillMaxWidth().height(1.dp).background(Sm.Border))
                }
                if (onGeneratePage != null) {
                    MenuItem(stringResource(R.string.slides_generate_with_ai), Lucide.FileText, leading = { AppIcon(16.dp) }) {
                        addMenuAnchor = null
                        onGeneratePage()
                    }
                }
                if (importPptx != null) {
                    MenuItem(stringResource(R.string.slides_import_pptx), Lucide.Upload) {
                        addMenuAnchor = null
                        importPptx()
                    }
                }
            }
            if (onCreatePage != null && detail != null) {
                Box(Modifier.padding(horizontal = 8.dp, vertical = 4.dp).fillMaxWidth().height(1.dp).background(Sm.Border))
            }
            if (detail != null) {
                MenuItem(
                    stringResource(R.string.sb_upload_file),
                    Lucide.Paperclip,
                    enabled = detailVerified && !uploading && !filesFull,
                ) {
                    addMenuAnchor = null
                    pickFile.launch(PROJECT_FILE_MIME_TYPES)
                }
                MenuItem(stringResource(R.string.sb_add_from_workspace), Lucide.Link) {
                    addMenuAnchor = null
                    sheet = HubSheet.Knowledge
                }
            }
        }
    }

    when (sheet) {
        HubSheet.Instructions -> detail?.let { currentDetail ->
            ProjectInstructionsDialog(
                project = project,
                initial = currentDetail.instructions ?: "",
                detailVerified = detailVerified,
                onClose = { sheet = null },
                onSave = { nextText ->
                    val err = sidebar.saveProjectSettings(project.id, ProjectSettingsChanges(instructions = nextText, noteIds = null))
                    if (err == null) detail = (detail ?: currentDetail).copy(instructions = nextText.trim().ifEmpty { null })
                    err
                },
            )
        }
        HubSheet.Knowledge -> detail?.let { currentDetail ->
            ProjectKnowledgeSheet(
                project = project,
                detail = currentDetail,
                detailVerified = detailVerified,
                sidebar = sidebar,
                onClose = { sheet = null },
                onDetailUpdated = { transform ->
                    val next = transform(detail ?: currentDetail)
                    detail = next
                    sidebar.cacheProjectDetail(next)
                },
            )
        }
        HubSheet.Edit -> ProjectEditorDialog(
            project = project,
            onClose = { sheet = null },
            onSave = { name, desc, iconKey, colorKey ->
                val (saved, err) = sidebar.updateProject(
                    id = project.id,
                    name = name,
                    description = desc,
                    clearDescription = desc == null,
                    icon = iconKey,
                    color = colorKey,
                )
                if (saved != null && detail != null) {
                    detail = detail!!.copy(name = saved.name, description = saved.description, icon = saved.icon, color = saved.color)
                }
                err
            },
        )
        HubSheet.Delete -> DeleteDialog(
            title = stringResource(R.string.delete_project),
            name = project.name,
            body = stringResource(R.string.sb_project_delete_body, project.name),
            onClose = { sheet = null },
        ) { sidebar.deleteProject(project.id) }
        null -> Unit
    }
}

/** Leave room for a full heading or a readable error line before placing its action inline. */
@Composable
private fun OverviewActionRow(
    modifier: Modifier = Modifier,
    error: Boolean = false,
    message: @Composable () -> Unit,
    action: @Composable () -> Unit,
) {
    Layout(
        content = {
            message()
            action()
        },
        modifier = modifier.fillMaxWidth(),
    ) { (text, button), constraints ->
        val width = constraints.maxWidth
        val control = button.measure(constraints.copy(minWidth = 0))
        val remaining = width - control.width - 12.dp.roundToPx()
        val lineWidth = text.maxIntrinsicWidth(Constraints.Infinity)
        val stacked = remaining < if (error) minOf(lineWidth, 12.8.sp.roundToPx() * 13) else lineWidth
        val label = text.measure(Constraints.fixedWidth(if (stacked) width else remaining))
        val height = if (stacked) label.height + 8.dp.roundToPx() + control.height else maxOf(label.height, control.height)
        layout(width, height) {
            label.placeRelative(0, if (stacked) 0 else (height - label.height) / 2)
            control.placeRelative(if (stacked) 0 else width - control.width,
                if (stacked) height - control.height else (height - control.height) / 2)
        }
    }
}

@Composable
internal fun ProjectsOverviewBody(
    projects: List<ChatProjectSummary>,
    sessions: List<SessionSummary>,
    createProject: suspend (name: String, description: String?, icon: String, color: String) -> Pair<ChatProjectSummary?, SidebarError?>,
    onOpenProject: (String) -> Unit,
    onQuickChatInProject: (String) -> Unit,
    modifier: Modifier = Modifier,
    /** 项目列表至少读到过一次（服务端或磁盘缓存）。没读到时不把空白当成"没有项目"。 */
    loaded: Boolean = true,
    /** 读项目列表失败（SidebarUiState.projectsFailed）：留着已有列表，上面出错误和重试。 */
    failed: Boolean = false,
    onRetry: () -> Unit = {},
) {
    var query by remember { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }

    val chatCounts = remember(sessions) {
        buildMap<String, Int> {
            sessions.forEach { s -> s.projectId?.let { put(it, (get(it) ?: 0) + 1) } }
        }
    }
    val filtered = remember(projects, query) {
        val sorted = orderedProjects(projects)
        val q = query.trim().lowercase()
        if (q.isEmpty()) sorted
        else sorted.filter { it.name.lowercase().contains(q) || (it.description ?: "").lowercase().contains(q) }
    }
    // 没有项目时不出搜索框（新建只留标题旁一个）；搜索框里还有字时留着，免得藏住旧的检索词。
    // 还没读到列表（读取中、失败）时也不出：空白和"没有项目"要分得开。
    val showSearch = projects.isNotEmpty() || (loaded && query.isNotEmpty())

    Column(
        modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            OverviewActionRow(message = {
                Text(stringResource(R.string.projects), color = Sm.Ink, fontSize = 24.sp, fontWeight = FontWeight(750))
            }) {
                NotionButton(stringResource(R.string.new_project), primary = true, onClick = { creating = true })
            }
            Text(
                stringResource(R.string.sb_projects_subtitle),
                color = Sm.Muted,
                fontSize = 13.5.sp,
                lineHeight = 19.sp,
                style = TextStyle(lineBreak = LineBreak.Paragraph.copy(wordBreak = LineBreak.WordBreak.Phrase)),
            )
        }

        if (failed) {
            OverviewActionRow(
                error = true,
                modifier = Modifier.clip(RoundedCornerShape(4.8.dp)).background(Sm.ErrorBg)
                    .padding(horizontal = 10.4.dp, vertical = 8.8.dp),
                message = {
                    Text(stringResource(R.string.sb_err_load_projects), color = Sm.ErrorText,
                        fontSize = 12.8.sp, style = TextStyle(lineBreak = LineBreak.Paragraph.copy(wordBreak = LineBreak.WordBreak.Phrase)))
                },
            ) { NotionButton(stringResource(R.string.retry), onClick = onRetry) }
        }
        if (!loaded && !failed && projects.isEmpty()) {
            Text(stringResource(R.string.sb_loading), color = Sm.Muted, fontSize = 14.sp)
        }

        if (showSearch) {
            val searchShape = RoundedCornerShape(12.dp)
            BasicTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                textStyle = TextStyle(color = Sm.Ink, fontSize = 14.5.sp),
                cursorBrush = SolidColor(Sm.Blue),
                modifier = Modifier.fillMaxWidth().clip(searchShape)
                    .background(Sm.Sidebar).border(1.dp, Sm.Border, searchShape),
                decorationBox = { input ->
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        LucideIcon(Lucide.Search, 15.dp, Sm.Muted)
                        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                            if (query.isEmpty()) Text(stringResource(R.string.sb_search_projects), color = Sm.Faint,
                                fontSize = 14.5.sp, style = TextStyle(lineBreak = LineBreak.Heading))
                            input()
                        }
                    }
                },
            )
        }

        if (filtered.isEmpty()) {
            if (showSearch) {
                Column(
                    Modifier.fillMaxWidth().padding(vertical = 32.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        stringResource(R.string.sb_no_matching_projects),
                        color = Sm.Muted,
                        fontSize = 14.sp,
                    )
                }
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                filtered.forEach { project ->
                    val chatsCount = chatCounts[project.id] ?: 0
                    val knowledgeCount = project.resolvedKnowledgeCount
                    OverviewProjectCard(project, chatsCount, knowledgeCount, onOpenProject, onQuickChatInProject)
                }
            }
        }
    }

    if (creating) {
        ProjectEditorDialog(
            onClose = { creating = false },
            onSave = { name, desc, iconKey, colorKey ->
                val (created, err) = createProject(name, desc, iconKey, colorKey)
                if (created != null) onOpenProject(created.id)
                err
            },
        )
    }
}

@Composable
private fun OverviewProjectCard(
    project: ChatProjectSummary,
    chatsCount: Int,
    knowledgeCount: Int,
    onOpenProject: (String) -> Unit,
    onQuickChatInProject: (String) -> Unit,
) {
    BoxWithConstraints(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp))
            .background(Sm.Sidebar).border(1.dp, Sm.Border, RoundedCornerShape(14.dp))
            .clickable { onOpenProject(project.id) }
            .padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        // Reserve space for the badge, chat action and gaps before sizing the details.
        val compact = maxWidth >= 96.dp + with(LocalDensity.current) { 12.sp.toDp() * 12 }
        @Composable
        fun Details() {
            if (!project.description.isNullOrBlank()) {
                Text(project.description, color = Sm.Muted, fontSize = 12.5.sp,
                    maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp))
            }
            Text(
                stringResource(R.string.sb_chats_and_knowledge, chatsCount, knowledgeCount),
                color = Sm.Faint, fontSize = 12.sp,
                style = TextStyle(lineBreak = LineBreak.Heading),
                modifier = Modifier.padding(top = 3.dp),
            )
        }
        Column {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ProjectBadge(icon = project.icon, color = project.color, size = ProjectBadgeSize.Md)
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(project.name, color = Sm.Ink, fontSize = 15.5.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = if (compact) 1 else 2, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false))
                        if (project.pinned) LucideIcon(Lucide.Pin, 12.dp, Sm.Faint)
                    }
                    if (compact) Details()
                }
                val quickLabel = stringResource(R.string.sb_new_chat_in_name, project.name)
                Box(
                    Modifier.size(36.dp).clip(RoundedCornerShape(9.dp))
                        .clickable { onQuickChatInProject(project.id) }
                        .semantics { contentDescription = quickLabel; role = Role.Button },
                    contentAlignment = Alignment.Center,
                ) { LucideIcon(Lucide.PenLine, 16.dp, Sm.Muted) }
            }
            if (!compact) Details()
        }
    }
}

@Composable
private fun InstructionsCard(
    preview: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Sm.Sidebar)
            .border(1.dp, Sm.Border, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                LucideIcon(Lucide.SlidersHorizontal, 14.dp, Sm.Ink)
                Text(
                    stringResource(R.string.sb_instructions),
                    color = Sm.Ink,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight(650),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(Modifier.width(6.dp))
            LucideIcon(Lucide.ChevronRight, 14.dp, Sm.Faint)
        }
        Text(preview, color = Sm.Muted, fontSize = 12.5.sp, lineHeight = 17.5.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun KnowledgeSectionHeader(title: String, hint: String? = null) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            title,
            color = Sm.Muted,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false).padding(end = 8.dp),
        )
        if (!hint.isNullOrBlank()) {
            Text(
                hint,
                color = Sm.Faint,
                fontSize = 11.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun HubKnowledgePageRow(
    note: ChatProjectNote,
    untitled: String,
    badge: String?,
    onClick: () -> Unit,
    onRemove: (() -> Unit)? = null,
    removeEnabled: Boolean = true,
) {
    val kindLabel = stringResource(pageKindLabel(note.kind))
    val ago = formatShortRelativeTime(note.updatedAt)
    val noteTitle = note.title.ifBlank { untitled }
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(11.dp)),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier
                .weight(1f)
                .clip(RoundedCornerShape(11.dp))
                .clickable(onClick = onClick)
                .padding(horizontal = 10.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            PageKindTag(note.kind, note.icon)
            Column(Modifier.weight(1f)) {
                Text(
                    noteTitle,
                    color = Sm.Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    if (ago.isNotEmpty()) "$kindLabel · $ago" else kindLabel,
                    color = Sm.Muted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (badge != null && onRemove != null) {
            val removeLabel = stringResource(R.string.sb_remove_title, badge)
            Box(
                Modifier
                    .padding(end = 6.dp)
                    .heightIn(min = 36.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(enabled = removeEnabled, onClick = onRemove)
                    .semantics { contentDescription = removeLabel; role = Role.Button }
                    .padding(horizontal = 2.dp),
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    Modifier
                        .clip(CircleShape)
                        .background(Sm.AccentSoft)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        badge,
                        color = if (removeEnabled) Sm.Blue else Sm.Blue.copy(alpha = 0.5f),
                        fontSize = 11.sp,
                        lineHeight = 14.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                    )
                    LucideIcon(Lucide.X, 11.dp, if (removeEnabled) Sm.Blue else Sm.Blue.copy(alpha = 0.5f), strokeWidth = 2.4f)
                }
            }
        } else if (onRemove != null) {
            val removeLabel = stringResource(R.string.sb_remove_title, noteTitle)
            Box(
                Modifier
                    .padding(end = 4.dp)
                    .size(34.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .clickable(enabled = removeEnabled, onClick = onRemove)
                    .semantics { contentDescription = removeLabel; role = Role.Button },
                contentAlignment = Alignment.Center,
            ) {
                LucideIcon(Lucide.X, 14.dp, if (removeEnabled) Sm.Faint else Sm.Faint.copy(alpha = 0.45f))
            }
        }
    }
}

@Composable
internal fun KnowledgePill(text: String, accent: Boolean = false) {
    val bg = if (accent) Sm.AccentSoft else Sm.Hover
    val fg = if (accent) Sm.Blue else Sm.Muted
    Box(
        Modifier
            .clip(CircleShape)
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text,
            color = fg,
            fontSize = 11.sp,
            lineHeight = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun HubTabPill(label: String, count: Int, active: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(9.dp)
    Row(
        Modifier
            .clip(shape)
            .then(if (active) Modifier.background(Sm.ActiveRow) else Modifier)
            .clickable(onClick = onClick)
            .semantics { role = Role.Tab; selected = active }
            .padding(horizontal = 11.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(label, color = if (active) Sm.Ink else Sm.Muted, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
        Text(count.toString(), color = if (active) Sm.Ink.copy(alpha = 0.72f) else Sm.Faint, fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

@Composable
private fun ProjectInstructionsDialog(
    project: ChatProjectSummary,
    initial: String,
    detailVerified: Boolean = true,
    onClose: () -> Unit,
    onSave: suspend (String) -> SidebarError?,
) {
    var text by remember(project.id, detailVerified) { mutableStateOf(initial) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<SidebarError?>(null) }
    val scope = rememberCoroutineScope()

    Dialog(
        onDismissRequest = { if (!busy) onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window, Sm.isDark) { window?.setDimAmount(dialogDim()) }

        Column(
            Modifier
                .padding(horizontal = 19.dp)
                .widthIn(max = 500.dp)
                .fillMaxWidth()
                .heightIn(max = (LocalConfiguration.current.screenHeightDp - 48).coerceAtLeast(240).dp)
                .shadow(16.dp, RoundedCornerShape(14.dp))
                .border(1.dp, Sm.Ring, RoundedCornerShape(14.dp))
                .clip(RoundedCornerShape(14.dp))
                .background(Sm.Surface)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.sb_instructions), color = Sm.Ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                Text("${text.length}/$MAX_PROJECT_INSTRUCTIONS", color = Sm.Faint, fontSize = 12.sp)
            }
            Text(project.name, color = Sm.Muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 140.dp, max = 260.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(Sm.Sidebar)
                    .border(1.dp, Sm.Border, RoundedCornerShape(10.dp))
                    .verticalScroll(rememberScrollState())
                    .padding(12.dp),
            ) {
                if (text.isEmpty()) {
                    Text(stringResource(R.string.sb_instructions_placeholder), color = Sm.Faint, fontSize = 14.sp, lineHeight = 20.sp)
                }
                BasicTextField(
                    value = text,
                    onValueChange = { text = clipInstructions(it, MAX_PROJECT_INSTRUCTIONS) },
                    enabled = !busy && detailVerified,
                    textStyle = TextStyle(color = Sm.Ink, fontSize = 14.sp, lineHeight = 20.sp),
                    cursorBrush = SolidColor(Sm.Blue),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            error?.let { Text(sidebarErrorText(it), color = Sm.Danger, fontSize = 13.sp) }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                NotionButton(stringResource(R.string.cancel), enabled = !busy, onClick = onClose)
                Spacer(Modifier.width(8.dp))
                NotionButton(
                    text = stringResource(if (busy) R.string.sb_saving else R.string.save),
                    primary = true,
                    enabled = !busy && detailVerified,
                    onClick = {
                        if (busy || !detailVerified) return@NotionButton
                        busy = true
                        error = null
                        scope.launch {
                            val err = onSave(text)
                            busy = false
                            if (err == null) onClose() else error = err
                        }
                    },
                )
            }
        }
    }
}
