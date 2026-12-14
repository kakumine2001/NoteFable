package com.kakumine.notefable.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectDetail
import com.kakumine.notefable.data.ChatProjectFileSummary
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.MAX_PROJECT_FILE_BYTES
import com.kakumine.notefable.data.MAX_PROJECT_NOTES
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.fileBadgeInfo
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

internal val PROJECT_FILE_MIME_TYPES = arrayOf(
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

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ProjectKnowledgeSheet(
    project: ChatProjectSummary,
    detail: ChatProjectDetail,
    sidebar: SidebarViewModel,
    onClose: () -> Unit,
    onDetailUpdated: ((ChatProjectDetail) -> ChatProjectDetail) -> Unit,
    detailVerified: Boolean = true,
) {
    val scope = rememberCoroutineScope()
    val untitled = stringResource(R.string.sb_untitled)

    var selectedNotes by remember(detail.id, detailVerified, detail.notes) { mutableStateOf(detail.notes) }
    var allPages by remember { mutableStateOf(sidebar.cachedPickerPages()) }
    var pagesVerified by remember { mutableStateOf(false) }
    var pagesLoading by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf("") }
    var savingNotes by remember { mutableStateOf(false) }
    // 存错误本身，显示时再按当前界面语言取文案：请求回来前后换了语言也不会留着旧语言。
    var error by remember { mutableStateOf<SidebarError?>(null) }

    LaunchedEffect(project.id) {
        if (pagesVerified) return@LaunchedEffect
        if (allPages == null) pagesLoading = true
        sidebar.loadNotesForPicker()
            .onSuccess { live ->
                allPages = live
                pagesVerified = true
            }
            .onFailure {
                allPages = null
                pagesVerified = false
                error = SidebarError(detail = null, fallback = R.string.sb_err_load_your_notes)
            }
        pagesLoading = false
    }

    fun toggleNote(note: ChatProjectNote) {
        if (!detailVerified || !pagesVerified || savingNotes) return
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
                error = SidebarError(err.detail, R.string.sb_err_save_project_settings)
            }
        }
    }

    val projectPageIds = remember(detail.pages) { detail.pages.mapTo(HashSet()) { it.id } }
    val selectedIds = selectedNotes.mapTo(HashSet()) { it.id }
    val full = selectedNotes.size >= MAX_PROJECT_NOTES
    val listedPages = remember(allPages, filter, untitled) {
        filterProjectNotes(allPages.orEmpty(), filter, untitled)
    }

    Dialog(
        onDismissRequest = { if (!savingNotes) onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window, Sm.isDark) { window?.setDimAmount(dialogDim()) }

        val screenHeightDp = LocalConfiguration.current.screenHeightDp
        val compactHeight = screenHeightDp < 420
        val maxDialogHeight = (screenHeightDp - if (compactHeight) 16 else 48).coerceAtLeast(220).dp
        val sheetTitle = stringResource(R.string.sb_add_from_workspace)
        val countBg = if (full) (if (Sm.isDark) Color(0x29FBBF24) else Color(0x24D97706)) else Sm.Hover
        val countFg = if (full) (if (Sm.isDark) Color(0xFFFBBF24) else Color(0xFFB45309)) else Sm.Muted
        val countPill: @Composable () -> Unit = {
            Box(
                Modifier
                    .clip(CircleShape)
                    .background(countBg)
                    .padding(horizontal = 8.dp, vertical = 2.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    "${selectedNotes.size}/$MAX_PROJECT_NOTES",
                    color = countFg,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
        val subtitleText = "${project.name} · ${stringResource(R.string.sb_always_included)}"

        Column(
            Modifier
                .imePadding()
                .padding(horizontal = 16.dp, vertical = if (compactHeight) 4.dp else 8.dp)
                .widthIn(max = 480.dp)
                .fillMaxWidth()
                .heightIn(max = maxDialogHeight)
                .shadow(16.dp, RoundedCornerShape(14.dp))
                .border(1.dp, Sm.Ring, RoundedCornerShape(14.dp))
                .clip(RoundedCornerShape(14.dp))
                .background(Sm.Surface),
        ) {
            Row(
                Modifier.fillMaxWidth().padding(start = 18.dp, end = 10.dp, top = if (compactHeight) 10.dp else 16.dp, bottom = if (compactHeight) 8.dp else 10.dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Column(Modifier.weight(1f)) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            sheetTitle,
                            color = Sm.Ink,
                            style = TextStyle(
                                fontSize = 17.sp,
                                lineHeight = 22.sp,
                                fontWeight = FontWeight.SemiBold,
                                lineBreak = headingLineBreakFor(sheetTitle),
                            ),
                        )
                        if (!compactHeight) countPill()
                    }
                    if (!compactHeight) {
                        Text(
                            subtitleText,
                            color = Sm.Muted,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
                TopIconButton(Lucide.X, stringResource(R.string.close), { if (!savingNotes) onClose() }, iconSize = 18.dp)
            }

            Box(Modifier.fillMaxWidth().height(1.dp).background(Sm.Border))

            Column(
                Modifier
                    .weight(1f, fill = false)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (compactHeight) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        countPill()
                        Text(
                            subtitleText,
                            color = Sm.Muted,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Text(
                    stringResource(R.string.sb_knowledge_picker_hint, MAX_PROJECT_NOTES),
                    color = Sm.Muted,
                    fontSize = 12.5.sp,
                    lineHeight = 17.5.sp,
                )

                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(Sm.Sidebar)
                        .border(1.dp, Sm.Border, RoundedCornerShape(10.dp))
                        .padding(horizontal = 10.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    LucideIcon(Lucide.Search, 14.dp, Sm.Muted)
                    Box(Modifier.weight(1f)) {
                        if (filter.isEmpty()) Text(stringResource(R.string.sb_filter_notes), color = Sm.Faint, fontSize = 14.sp)
                        BasicTextField(
                            value = filter,
                            onValueChange = { filter = it },
                            singleLine = true,
                            textStyle = TextStyle(color = Sm.Ink, fontSize = 14.sp),
                            cursorBrush = SolidColor(Sm.Blue),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }

                error?.let {
                    Text(sidebarErrorText(it), color = Sm.Danger, fontSize = 13.sp, lineHeight = 18.sp)
                }

                when {
                    pagesLoading -> Row(
                        Modifier.padding(vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Spinner(14.dp, Sm.Muted)
                        Text(stringResource(R.string.sb_loading), color = Sm.Muted, fontSize = 13.sp)
                    }
                    allPages == null -> Unit
                    listedPages.isEmpty() -> Text(
                        stringResource(if (allPages.orEmpty().isNotEmpty()) R.string.sb_no_notes_match else R.string.sb_no_notes_yet),
                        color = Sm.Muted,
                        fontSize = 13.sp,
                        modifier = Modifier.padding(vertical = 10.dp),
                    )
                    else -> Column(
                        Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        listedPages.take(MAX_LISTED_NOTES).forEach { page ->
                            val checked = page.id in selectedIds
                            val blocked = !checked && full
                            val kindLabel = stringResource(pageKindLabel(page.kind))
                            val ago = formatShortRelativeTime(page.updatedAt)
                            val inThisProject = page.inProject || page.projectId == project.id || page.id in projectPageIds
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(9.dp))
                                    .then(if (checked) Modifier.background(Sm.AccentSoft) else Modifier)
                                    .clickable(enabled = detailVerified && pagesVerified && !savingNotes && !blocked) { toggleNote(page) }
                                    .padding(horizontal = 8.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(9.dp),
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
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        page.title.ifBlank { untitled },
                                        color = if (blocked) Sm.Faint else Sm.Ink,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    FlowRow(
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                        itemVerticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            if (ago.isNotEmpty()) "$kindLabel · $ago" else kindLabel,
                                            color = Sm.Muted,
                                            fontSize = 11.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (inThisProject) {
                                            KnowledgePill(stringResource(R.string.sb_in_this_project))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                if (!pagesLoading && full) {
                    Text(
                        stringResource(R.string.sb_notes_limit, MAX_PROJECT_NOTES),
                        color = if (Sm.isDark) Color(0xFFFBBF24) else Color(0xFFB45309),
                        fontSize = 12.sp,
                        lineHeight = 16.5.sp,
                    )
                }
            }
        }
    }
}

@Composable
internal fun FileKindTag(file: ChatProjectFileSummary) {
    FileTypeBadge(
        info = fileBadgeInfo(file.filename, file.mimeType, isImage = file.isImage),
        size = 32.dp,
        cornerRadius = 8.dp,
        fontSize = 9.5.sp,
    )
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

internal data class PickedProjectFile(val filename: String, val mimeType: String, val bytes: ByteArray)

internal fun readPickedProjectFile(context: Context, uri: Uri): PickedProjectFile? {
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
