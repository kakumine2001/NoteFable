package com.kakumine.notefable.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.text.format.DateUtils
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectFileSummary
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.MAX_PROJECT_FILES
import com.kakumine.notefable.data.MAX_PROJECT_FILE_BYTES
import com.kakumine.notefable.data.MAX_PROJECT_NOTES
import com.kakumine.notefable.data.PageKind
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

private val PROJECT_FILE_MIME_TYPES = arrayOf(
    "application/pdf",
    "text/*",
    "application/json",
    "application/xml",
    "application/javascript",
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
)

@Composable
internal fun ProjectKnowledgeSheet(
    project: ChatProjectSummary,
    detail: ChatProjectDetail,
    sidebar: SidebarViewModel,
    onClose: () -> Unit,
    onDetailUpdated: ((ChatProjectDetail) -> ChatProjectDetail) -> Unit,
    onOpenNote: (String) -> Unit,
    detailVerified: Boolean = true,
) {
    val context = LocalContext.current
    val downloadFile = rememberNoteFileDownloader((context.applicationContext as NoteFableApp).api)
    val scope = rememberCoroutineScope()
    val untitled = stringResource(R.string.sb_untitled)

    var files by remember(detail.id, detailVerified) { mutableStateOf(detail.files) }
    var selectedNotes by remember(detail.id, detailVerified) { mutableStateOf(detail.notes) }
    var allPages by remember { mutableStateOf(sidebar.cachedPickerPages()) }
    var pagesVerified by remember { mutableStateOf(false) }
    var pagesLoading by remember { mutableStateOf(false) }
    var showPicker by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf("") }
    var uploading by remember { mutableStateOf(false) }
    var deletingFileId by remember { mutableStateOf<String?>(null) }
    var savingNotes by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(showPicker) {
        if (!showPicker || pagesVerified) return@LaunchedEffect
        if (allPages == null) pagesLoading = true
        sidebar.loadNotesForPicker()
            .onSuccess { live ->
                allPages = live
                pagesVerified = true
            }
            .onFailure {
                allPages = null
                pagesVerified = false
                error = context.getString(R.string.sb_err_load_your_notes)
            }
        pagesLoading = false
    }

    val fileLimitMsg = stringResource(R.string.sb_project_files_limit, MAX_PROJECT_FILES)
    val fileTooLargeMsg = stringResource(R.string.sb_file_too_large)
    val uploadErrFallback = stringResource(R.string.sb_err_upload_project_file)
    val deleteErrFallback = stringResource(R.string.sb_err_delete_project_file)
    val systemText = rememberSystemText()

    val pickFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri == null || !detailVerified) return@rememberLauncherForActivityResult
        if (files.size >= MAX_PROJECT_FILES) {
            error = fileLimitMsg
            return@rememberLauncherForActivityResult
        }
        uploading = true
        error = null
        scope.launch {
            val loaded = withContext(Dispatchers.IO) { readPickedProjectFile(context, uri) }
            if (loaded == null) {
                uploading = false
                error = uploadErrFallback
                return@launch
            }
            if (loaded.bytes.size > MAX_PROJECT_FILE_BYTES) {
                uploading = false
                error = fileTooLargeMsg
                return@launch
            }
            val (created, err) = sidebar.uploadProjectFile(project.id, loaded.filename, loaded.mimeType, loaded.bytes)
            uploading = false
            if (created != null) {
                files = files + created
                onDetailUpdated { current -> current.copy(files = current.files.filterNot { it.id == created.id } + created) }
            } else {
                error = err?.detail?.let { systemText.localize(it) } ?: uploadErrFallback
            }
        }
    }

    fun removeFile(fileId: String) {
        if (!detailVerified || deletingFileId != null) return
        deletingFileId = fileId
        error = null
        scope.launch {
            val err = sidebar.deleteProjectFile(project.id, fileId)
            deletingFileId = null
            if (err == null) {
                files = files.filterNot { it.id == fileId }
                onDetailUpdated { current -> current.copy(files = current.files.filterNot { it.id == fileId }) }
            } else {
                error = err.detail?.let { systemText.localize(it) } ?: deleteErrFallback
            }
        }
    }

    fun toggleNote(note: ChatProjectNote, requirePagesVerified: Boolean = false) {
        if (!detailVerified || savingNotes || (requirePagesVerified && !pagesVerified)) return
        val exists = selectedNotes.any { it.id == note.id }
        if (!exists && selectedNotes.size >= MAX_PROJECT_NOTES) return
        val prev = selectedNotes
        val normalized = note.copy(inProject = note.inProject || note.projectId == project.id || detail.pages.any { it.id == note.id })
        val next = if (exists) selectedNotes.filterNot { it.id == note.id } else selectedNotes + normalized
        selectedNotes = next
        savingNotes = true
        error = null
        scope.launch {
            val err = sidebar.saveProjectSettings(project.id, ProjectSettingsChanges(instructions = null, noteIds = next.map { it.id }))
            savingNotes = false
            if (err == null) {
                onDetailUpdated { current -> current.copy(notes = next) }
            } else {
                selectedNotes = prev
                error = err.detail?.let { systemText.localize(it) } ?: context.getString(R.string.sb_err_save_project_settings)
            }
        }
    }

    val projectPageIds = remember(detail.pages) { detail.pages.mapTo(HashSet()) { it.id } }
    val totalCount = files.size + detail.pages.size + selectedNotes.count { !it.inProject && it.id !in projectPageIds }
    val selectedIds = selectedNotes.mapTo(HashSet()) { it.id }
    val listedPages = remember(allPages, filter, untitled) {
        filterProjectNotes(allPages.orEmpty(), filter, untitled)
    }

    Dialog(
        onDismissRequest = { if (!uploading && !savingNotes) onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window, Sm.isDark) { window?.setDimAmount(dialogDim()) }

        Column(
            Modifier
                .padding(horizontal = 16.dp)
                .widthIn(max = 520.dp)
                .fillMaxWidth()
                .heightIn(max = (LocalConfiguration.current.screenHeightDp - 48).coerceAtLeast(260).dp)
                .shadow(16.dp, RoundedCornerShape(14.dp))
                .border(1.dp, Sm.Ring, RoundedCornerShape(14.dp))
                .clip(RoundedCornerShape(14.dp))
                .background(Sm.Surface),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(start = 18.dp, end = 10.dp, top = 16.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(stringResource(R.string.sb_project_knowledge), color = Sm.Ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                        CountPill(totalCount)
                    }
                    Text(project.name, color = Sm.Muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                TopIconButton(Lucide.X, stringResource(R.string.close), { if (!uploading && !savingNotes) onClose() }, iconSize = 18.dp)
            }

            Column(
                Modifier
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState())
                    .padding(start = 18.dp, end = 18.dp, top = 4.dp, bottom = 18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Two side-by-side quick-add action cards
                Row(Modifier.fillMaxWidth().height(IntrinsicSize.Max), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    AddSourceCard(
                        icon = if (uploading) Lucide.LoaderCircle else Lucide.Upload,
                        spinning = uploading,
                        iconFg = if (Sm.isDark) Color(0xFF60A5FA) else Color(0xFF2563EB),
                        iconBg = if (Sm.isDark) Color(0x2E3B82F6) else Color(0x1F2563EB),
                        title = stringResource(if (uploading) R.string.sb_uploading else R.string.sb_upload_file),
                        subtitle = stringResource(R.string.sb_upload_file_sub),
                        enabled = detailVerified && !uploading && files.size < MAX_PROJECT_FILES,
                        active = false,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        onClick = { if (detailVerified) pickFile.launch(PROJECT_FILE_MIME_TYPES) },
                    )
                    AddSourceCard(
                        icon = Lucide.FileText,
                        spinning = false,
                        iconFg = if (Sm.isDark) Color(0xFFA78BFA) else Color(0xFF7C3AED),
                        iconBg = if (Sm.isDark) Color(0x2E8B5CF6) else Color(0x1F7C3AED),
                        title = stringResource(R.string.sb_add_from_workspace),
                        subtitle = stringResource(R.string.sb_workspace_pages_sub),
                        enabled = !savingNotes,
                        active = showPicker,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                        onClick = { showPicker = !showPicker },
                    )
                }

                error?.let {
                    Text(it, color = Sm.Danger, fontSize = 13.sp, lineHeight = 18.sp)
                }

                if (showPicker) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(Sm.Sidebar)
                            .border(1.dp, Sm.Border, RoundedCornerShape(12.dp))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                stringResource(R.string.sb_always_included),
                                color = Sm.Ink,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                "${selectedNotes.size}/$MAX_PROJECT_NOTES",
                                color = if (selectedNotes.size >= MAX_PROJECT_NOTES) Color(0xFFB45309) else Sm.Muted,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                        Text(
                            stringResource(R.string.sb_knowledge_picker_hint, MAX_PROJECT_NOTES),
                            color = Sm.Muted,
                            fontSize = 12.sp,
                            lineHeight = 16.5.sp,
                        )
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(9.dp))
                                .background(Sm.Surface)
                                .border(1.dp, Sm.Border, RoundedCornerShape(9.dp))
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            LucideIcon(Lucide.Search, 14.dp, Sm.Muted)
                            Box(Modifier.weight(1f)) {
                                if (filter.isEmpty()) Text(stringResource(R.string.sb_filter_notes), color = Sm.Faint, fontSize = 13.5.sp)
                                BasicTextField(
                                    value = filter,
                                    onValueChange = { filter = it },
                                    singleLine = true,
                                    textStyle = TextStyle(color = Sm.Ink, fontSize = 13.5.sp),
                                    cursorBrush = SolidColor(Sm.Blue),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                        when {
                            pagesLoading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Spinner(14.dp, Sm.Muted)
                                Text(stringResource(R.string.sb_loading), color = Sm.Muted, fontSize = 12.5.sp)
                            }
                            listedPages.isEmpty() -> Text(
                                stringResource(if (allPages.orEmpty().isNotEmpty()) R.string.sb_no_notes_match else R.string.sb_no_notes_yet),
                                color = Sm.Muted,
                                fontSize = 12.5.sp,
                                modifier = Modifier.padding(vertical = 4.dp),
                            )
                            else -> Column(
                                Modifier.heightIn(max = 190.dp).verticalScroll(rememberScrollState()),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                val full = selectedNotes.size >= MAX_PROJECT_NOTES
                                listedPages.take(MAX_LISTED_NOTES).forEach { page ->
                                    val checked = page.id in selectedIds
                                    val blocked = !checked && full
                                    val kindLabel = stringResource(pageKindLabel(page.kind))
                                    val ago = formatShortRelativeTime(page.updatedAt)
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(8.dp))
                                            .then(if (checked) Modifier.background(Sm.AccentSoft) else Modifier)
                                            .clickable(enabled = detailVerified && pagesVerified && !savingNotes && !blocked) { toggleNote(page, requirePagesVerified = true) }
                                            .padding(horizontal = 8.dp, vertical = 7.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Box(
                                            Modifier
                                                .size(18.dp)
                                                .clip(RoundedCornerShape(5.dp))
                                                .background(if (checked) Sm.Blue else Color.Transparent)
                                                .border(1.5.dp, if (checked) Sm.Blue else Sm.BorderStrong, RoundedCornerShape(5.dp)),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            if (checked) LucideIcon(Lucide.Check, 12.dp, Color.White, strokeWidth = 2.6f)
                                        }
                                        if (!page.icon.isNullOrBlank()) {
                                            Text(page.icon, fontSize = 14.sp)
                                        } else {
                                            LucideIcon(pageKindIcon(page.kind), 14.dp, Sm.Muted)
                                        }
                                        val inThisProject = page.inProject || page.projectId == project.id || page.id in projectPageIds
                                        Column(Modifier.weight(1f)) {
                                            Text(
                                                page.title.ifBlank { untitled },
                                                color = if (blocked) Sm.Faint else Sm.Ink,
                                                fontSize = 13.5.sp,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Text(
                                                if (ago.isNotEmpty()) "$kindLabel · $ago" else kindLabel,
                                                color = Sm.Muted,
                                                fontSize = 11.5.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        if (inThisProject) {
                                            KnowledgePill(stringResource(R.string.sb_in_this_project))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (files.isNotEmpty() || selectedNotes.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        files.forEach { file ->
                            ProjectFileRow(
                                file = file,
                                deleting = deletingFileId == file.id,
                                deleteEnabled = detailVerified,
                                onDownload = {
                                    val pid = URLEncoder.encode(project.id, "UTF-8")
                                    val fid = URLEncoder.encode(file.id, "UTF-8")
                                    val fname = URLEncoder.encode(file.filename, "UTF-8")
                                    downloadFile("/api/chat-projects/$pid/files/$fid?name=$fname")
                                },
                                onDelete = { removeFile(file.id) },
                            )
                        }
                        selectedNotes.forEach { note ->
                            val kindLabel = stringResource(pageKindLabel(note.kind))
                            val ago = formatShortRelativeTime(note.updatedAt)
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(Sm.Sidebar)
                                    .border(1.dp, Sm.Border, RoundedCornerShape(10.dp))
                                    .clickable {
                                        onClose()
                                        onOpenNote(note.id)
                                    }
                                    .padding(horizontal = 10.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                PageKindTag(note.kind, note.icon)
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        note.title.ifBlank { untitled },
                                        color = Sm.Ink,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val metaParts = buildList {
                                        add(kindLabel)
                                        if (ago.isNotEmpty()) add(ago)
                                        add(stringResource(R.string.sb_always_included))
                                    }
                                    Text(
                                        metaParts.joinToString(" · "),
                                        color = Sm.Muted,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                val removeLabel = stringResource(R.string.sb_remove_title, note.title.ifBlank { untitled })
                                Box(
                                    Modifier
                                        .size(32.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(enabled = detailVerified && !savingNotes) { toggleNote(note) }
                                        .semantics { contentDescription = removeLabel; role = Role.Button },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    LucideIcon(Lucide.X, 14.dp, if (detailVerified) Sm.Muted else Sm.Faint)
                                }
                            }
                        }
                    }
                } else {
                    Text(
                        stringResource(R.string.sb_knowledge_empty_hint),
                        color = Sm.Muted,
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        modifier = Modifier.padding(vertical = 10.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun AddSourceCard(
    icon: List<String>,
    spinning: Boolean,
    iconFg: Color,
    iconBg: Color,
    title: String,
    subtitle: String,
    enabled: Boolean,
    active: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier
            .clip(shape)
            .background(if (active) Sm.AccentSoft else Sm.Sidebar)
            .border(1.dp, if (active) Sm.Blue.copy(alpha = 0.45f) else Sm.Border, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(
            Modifier.size(32.dp).clip(RoundedCornerShape(9.dp)).background(iconBg),
            contentAlignment = Alignment.Center,
        ) {
            if (spinning) Spinner(16.dp, iconFg) else LucideIcon(icon, 16.dp, iconFg)
        }
        Text(title, color = if (enabled) Sm.Ink else Sm.Faint, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(subtitle, color = Sm.Muted, fontSize = 11.5.sp, lineHeight = 15.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun ProjectFileRow(
    file: ChatProjectFileSummary,
    deleting: Boolean,
    deleteEnabled: Boolean = true,
    onDownload: () -> Unit,
    onDelete: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Sm.Sidebar)
            .border(1.dp, Sm.Border, RoundedCornerShape(10.dp))
            .clickable(enabled = !deleting, onClick = onDownload)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        FileKindTag(file)
        Column(Modifier.weight(1f)) {
            Text(file.filename, color = Sm.Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            val meta = buildString {
                append(formatBytesCompact(file.size))
                if (file.isImage) append(" · ").append(stringResource(R.string.sb_image_label))
            }
            Text(meta, color = Sm.Muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        val downloadLabel = stringResource(R.string.sb_download_name, file.filename)
        Box(
            Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(enabled = !deleting, onClick = onDownload)
                .semantics { contentDescription = downloadLabel; role = Role.Button },
            contentAlignment = Alignment.Center,
        ) {
            LucideIcon(Lucide.Download, 14.dp, Sm.Muted)
        }
        val removeLabel = stringResource(R.string.sb_remove_title, file.filename)
        Box(
            Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(enabled = deleteEnabled && !deleting, onClick = onDelete)
                .semantics { contentDescription = removeLabel; role = Role.Button },
            contentAlignment = Alignment.Center,
        ) {
            if (deleting) Spinner(14.dp, Sm.Muted) else LucideIcon(Lucide.Trash2, 14.dp, if (deleteEnabled) Sm.Muted else Sm.Faint)
        }
    }
}

@Composable
internal fun FileKindTag(file: ChatProjectFileSummary) {
    val isPdf = file.mimeType == "application/pdf" || file.filename.endsWith(".pdf", ignoreCase = true)
    val tagFg = when {
        file.isImage -> if (Sm.isDark) Color(0xFF34D399) else Color(0xFF059669)
        isPdf -> if (Sm.isDark) Color(0xFFF87171) else Color(0xFFDC2626)
        else -> if (Sm.isDark) Color(0xFF60A5FA) else Color(0xFF2563EB)
    }
    Box(
        Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(tagFg.copy(alpha = 0.14f)),
        contentAlignment = Alignment.Center,
    ) {
        if (file.isImage) LucideIcon(Lucide.Image, 15.dp, tagFg)
        else Text(if (isPdf) "PDF" else "TXT", color = tagFg, fontSize = 10.sp, fontWeight = FontWeight.Bold)
    }
}

@Composable
internal fun PageKindTag(kind: PageKind, icon: String? = null) {
    val (fg, bg) = when (kind) {
        PageKind.Whiteboard -> Sm.KindWhiteboard to Sm.KindWhiteboardSoft
        PageKind.Slides -> Sm.KindSlides to Sm.KindSlidesSoft
        PageKind.Note -> Sm.KindNote to Sm.KindNoteSoft
    }
    Box(
        Modifier.size(32.dp).clip(RoundedCornerShape(8.dp)).background(bg),
        contentAlignment = Alignment.Center,
    ) {
        if (!icon.isNullOrBlank()) Text(icon, fontSize = 15.sp)
        else LucideIcon(pageKindIcon(kind), 15.dp, fg)
    }
}

internal fun formatBytesCompact(bytes: Long): String = when {
    bytes >= 1024L * 1024L -> String.format(Locale.getDefault(), "%.1f MB", bytes / (1024.0 * 1024.0))
    bytes >= 1024L -> "${(bytes + 512L) / 1024L} KB"
    else -> "$bytes B"
}

internal fun formatShortRelativeTime(iso: String?): String {
    if (iso.isNullOrBlank()) return ""
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return ""
    val nowMs = System.currentTimeMillis()
    val thenMs = instant.toEpochMilli()
    val diffMs = (nowMs - thenMs).coerceAtLeast(0L)
    if (diffMs < 30L * DateUtils.DAY_IN_MILLIS) {
        return DateUtils.getRelativeTimeSpanString(
            thenMs,
            nowMs,
            DateUtils.MINUTE_IN_MILLIS,
            DateUtils.FORMAT_ABBREV_RELATIVE,
        ).toString()
    }
    return DateTimeFormatter.ofLocalizedDate(FormatStyle.SHORT)
        .withLocale(Locale.getDefault())
        .format(instant.atZone(ZoneId.systemDefault()).toLocalDate())
}

private data class PickedProjectFile(val filename: String, val mimeType: String, val bytes: ByteArray)

private fun readPickedProjectFile(context: Context, uri: Uri): PickedProjectFile? {
    val resolver = context.contentResolver
    var filename = "file"
    runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            val col = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (col >= 0 && cursor.moveToFirst() && !cursor.isNull(col)) {
                filename = cursor.getString(col).ifBlank { "file" }
            }
        }
    }
    val mimeType = resolver.getType(uri) ?: "application/octet-stream"
    val bytes = runCatching {
        resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                out.write(buf, 0, n)
                // Stop slightly past the limit so the caller reports "Files must be 4 MB or smaller." without OOM.
                if (total > MAX_PROJECT_FILE_BYTES + 1L) break
            }
            out.toByteArray()
        }
    }.getOrNull() ?: return null
    return PickedProjectFile(filename, mimeType, bytes)
}
