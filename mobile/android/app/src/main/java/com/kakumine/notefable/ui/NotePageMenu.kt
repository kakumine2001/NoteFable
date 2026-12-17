package com.kakumine.notefable.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.NotePageSettings
import com.kakumine.notefable.data.NotePageSummary
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.isShared
import com.kakumine.notefable.data.ReportTarget
import kotlin.math.roundToInt

/** 笔记和幻灯片都支持在"…"菜单里放映（导出仅幻灯片可用）。 */
internal fun supportsPresentation(kind: PageKind): Boolean = kind == PageKind.Note || kind == PageKind.Slides

/** 笔记顶栏"…"菜单的操作（网页 note-page-menu.tsx）。 */
class NotePageMenuActions(
    val error: NotesError?,
    val busy: Boolean,
    val onSettings: (NotePageSettings) -> Unit,
    val onFavorite: (Boolean) -> Unit,
    val onDuplicate: () -> Unit,
    val onAddInside: () -> Unit,
    val onMove: () -> Unit,
    /** "Copy as Markdown"：把这一篇转成 Markdown 复制到剪贴板。 */
    val onCopyMarkdown: (() -> Unit)? = null,
    /** "Export Markdown"：把这一篇存成 .md 文件。 */
    val onExport: () -> Unit,
    val onTrash: () -> Unit,
    /** 放映和导出（网页 `window.notefableEmbed.slides` 的 JSON 命令）。只有编辑页传入，笔记显示放映、幻灯片显示放映和导出。 */
    val onSlides: ((String) -> Unit)? = null,
    /** 「画成图」（#153）：只给笔记（不给白板、幻灯片）。先存好这篇再开始，窗口在 NoteFableRoot。 */
    val onDrawDiagram: (() -> Unit)? = null,
    /** 这篇的「画成图」正在画（网页的菜单项显示转圈和"正在画图…"）。 */
    val drawingDiagram: Boolean = false,
    /** 「生成幻灯片」（#150）：只给笔记，用这一篇开向导。 */
    val onGenerateSlides: (() -> Unit)? = null,
    /** 这篇的幻灯片正在生成（网页的菜单项显示转圈和"正在生成幻灯片…"）。 */
    val generatingSlides: Boolean = false,
    /** 「导入 PowerPoint」（#154）：只给幻灯片，打开 PPTX 导入窗口。 */
    val onImportPptx: (() -> Unit)? = null,
) {
    fun withSlides(handler: (String) -> Unit) = NotePageMenuActions(
        error, busy, onSettings, onFavorite, onDuplicate, onAddInside, onMove, onCopyMarkdown, onExport, onTrash, onSlides = handler,
        onDrawDiagram = onDrawDiagram, drawingDiagram = drawingDiagram, onGenerateSlides = onGenerateSlides, generatingSlides = generatingSlides,
        onImportPptx = onImportPptx,
    )
}

private val MenuDivider: Color get() = Sm.Border

// 网页上部栏的"…"（.notes-page-menu = .chat-actions-menu 宽 248）：
// 分组顺序与网页一致：收藏・锁定 → 样式（三种字体 + 小号字体 / 全宽，仅笔记）→ 放映・分享 →
// 版本历史・复制・添加子页面・移动到 → AI 工具（画成图・生成幻灯片，仅笔记）→ 导入与导出 → 报告 AI 内容・移到回收站。
// 项目按页面类型出（[PageKindFeatures]，网页 PAGE_KIND_FEATURES）。
@Composable
fun NotePageMenuButton(
    page: NotePageSummary?,
    actions: NotePageMenuActions?,
    /** 公开分享对话框（网页 onShare）。 */
    onShare: (() -> Unit)? = null,
    /** 版本历史对话框（网页 onHistory）。 */
    onHistory: (() -> Unit)? = null,
) {
    if ((page == null || actions == null) && onHistory == null) return
    var anchor by remember { mutableStateOf<IntRect?>(null) }
    var open by remember { mutableStateOf(false) }
    var reporting by remember { mutableStateOf(false) }
    val label = stringResource(R.string.pg_page_options)
    Box(
        Modifier.onGloballyPositioned { coords ->
            val b = coords.boundsInWindow()
            anchor = IntRect(b.left.roundToInt(), b.top.roundToInt(), b.right.roundToInt(), b.bottom.roundToInt())
        },
    ) {
        TopIconButton(Lucide.Ellipsis, label, { if (actions?.busy != true) open = true })
    }
    val at = anchor
    if (open && at != null) {
        val close = { open = false }
        // 选了操作先关菜单再执行（和网页 run() 一样，不和对话框、换页叠在一起）；开关留在菜单里。
        fun run(action: () -> Unit): () -> Unit = { close(); action() }
        if (page == null || actions == null) {
            ActionsMenu(at, label, close, width = 248.dp) {
                if (onHistory != null) {
                    MenuItem(stringResource(R.string.version_history), Lucide.History, onClick = run(onHistory))
                }
            }
        } else {
            val features = page.kind.features
            val slides = actions.onSlides
            val canPresent = slides != null && supportsPresentation(page.kind)
            val canShare = onShare != null && features.publicShare
            val isShared = canShare && page.isShared()
            val drawDiagram = actions.onDrawDiagram?.takeIf { page.kind == PageKind.Note }
            val generateSlides = actions.onGenerateSlides?.takeIf { page.kind == PageKind.Note }
            val importPptx = actions.onImportPptx?.takeIf { page.kind == PageKind.Slides }
            val canSlidesExport = slides != null && page.kind == PageKind.Slides
            val canImportOrExport = importPptx != null || canSlidesExport || features.markdownExport
            ActionsMenu(at, label, close, width = 248.dp) {
                val favorite = page.favoritedAt != null
                MenuItem(stringResource(if (favorite) R.string.pg_remove_from_favorites else R.string.pg_add_to_favorites), if (favorite) Lucide.StarOff else Lucide.Star,
                    onClick = run { actions.onFavorite(!favorite) })
                ToggleItem(stringResource(R.string.pg_lock_page), Lucide.Lock, page.locked) { actions.onSettings(NotePageSettings(locked = !page.locked)) }
                if (features.typography) {
                    Divider()
                    Text(stringResource(R.string.pg_style), color = Sm.Muted, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 5.6.dp, bottom = 2.4.dp))
                    FontChoices(Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 4.dp, bottom = 5.6.dp)) {
                        listOf(
                            Triple("default", R.string.pg_font_default, FontFamily.Default),
                            Triple("serif", R.string.pg_font_serif, FontFamily.Serif),
                            Triple("mono", R.string.pg_font_mono, FontFamily.Monospace),
                        ).forEach { (key, name, family) ->
                            val checked = page.font == key
                            val color = if (checked) Sm.Blue else Sm.Muted
                            Column(
                                Modifier.clip(RoundedCornerShape(6.4.dp)).clickable { actions.onSettings(NotePageSettings(font = key)) }
                                    .padding(vertical = 6.4.dp, horizontal = 4.dp).semantics { role = Role.RadioButton; selected = checked },
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text("Ag", color = if (checked) Sm.Blue else Sm.Text, fontSize = 22.sp, lineHeight = 26.4.sp, fontFamily = family)
                                Text(stringResource(name), color = color, fontSize = 12.sp, lineHeight = 16.sp, textAlign = TextAlign.Center)
                            }
                        }
                    }
                    ToggleItem(stringResource(R.string.pg_small_text), null, page.smallText) { actions.onSettings(NotePageSettings(smallText = !page.smallText)) }
                    ToggleItem(stringResource(R.string.pg_full_width), null, page.fullWidth) { actions.onSettings(NotePageSettings(fullWidth = !page.fullWidth)) }
                }
                if (canPresent || canShare) {
                    Divider()
                    if (canPresent) {
                        MenuItem(stringResource(R.string.slides_present), Lucide.Presentation, onClick = run { slides("""{"action":"present"}""") })
                    }
                    if (canShare) {
                        MenuItem(
                            text = stringResource(R.string.share_action),
                            icon = Lucide.Globe,
                            leading = if (isShared) ({ LucideIcon(Lucide.Globe, 16.dp, Sm.Blue) }) else null,
                            onClick = run(onShare),
                        )
                    }
                }
                Divider()
                if (onHistory != null) {
                    MenuItem(stringResource(R.string.version_history), Lucide.History, onClick = run(onHistory))
                }
                MenuItem(stringResource(R.string.pg_duplicate), Lucide.Copy, onClick = run(actions.onDuplicate))
                MenuItem(stringResource(R.string.pg_add_page_inside), Lucide.FilePlus2, onClick = run(actions.onAddInside))
                MenuItem(stringResource(R.string.pg_move_to), Lucide.FolderInput, onClick = run(actions.onMove))
                if (drawDiagram != null || generateSlides != null) {
                    Divider()
                    if (drawDiagram != null) {
                        MenuItem(
                            stringResource(if (actions.drawingDiagram) R.string.diagram_working else R.string.diagram_draw),
                            Lucide.Workflow, spinning = actions.drawingDiagram, onClick = run(drawDiagram),
                        )
                    }
                    if (generateSlides != null) {
                        MenuItem(
                            stringResource(if (actions.generatingSlides) R.string.slides_generating else R.string.slides_generate),
                            Lucide.Presentation, spinning = actions.generatingSlides, onClick = run(generateSlides),
                        )
                    }
                }
                if (canImportOrExport) {
                    Divider()
                    if (importPptx != null) {
                        MenuItem(stringResource(R.string.slides_import_pptx), Lucide.Upload, onClick = run(importPptx))
                    }
                    if (canSlidesExport) {
                        MenuItem(stringResource(R.string.slides_export_pdf), Lucide.Download, onClick = run { slides("""{"action":"export","format":"pdf"}""") })
                        MenuItem(stringResource(R.string.slides_export_pdf_notes), Lucide.Download, onClick = run { slides("""{"action":"export","format":"pdf-notes"}""") })
                        MenuItem(stringResource(R.string.slides_export_png), Lucide.Download, onClick = run { slides("""{"action":"export","format":"png"}""") })
                        MenuItem(stringResource(R.string.slides_export_pptx), Lucide.Download, onClick = run { slides("""{"action":"export","format":"pptx"}""") })
                        Text(
                            stringResource(R.string.slides_export_pptx_transition_note),
                            color = Sm.Muted,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                            modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 2.dp, bottom = 6.dp),
                        )
                    }
                    if (features.markdownExport) {
                        actions.onCopyMarkdown?.let { MenuItem(stringResource(R.string.copy_as_markdown), Lucide.Copy, onClick = run(it)) }
                        MenuItem(stringResource(R.string.export_markdown), Lucide.Download, onClick = run(actions.onExport))
                    }
                }
                Divider()
                if (page.aiUpdatedAt != null) MenuItem(stringResource(R.string.report_ai_content), FlagIcon, onClick = run { reporting = true })
                MenuItem(stringResource(R.string.move_to_trash), Lucide.Trash2, danger = true, onClick = run(actions.onTrash))
                actions.error?.let {
                    // .answer-menu-error：上下 5.6、左右 12、13/18.2、#933b34。
                    Text(notesErrorText(it), color = Sm.ErrorText, fontSize = 13.sp, lineHeight = 18.2.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.6.dp))
                }
            }
        }
    }
    if (reporting && page != null) ReportDialog(ReportTarget.Page(page.id), onClose = { reporting = false })
}

// 三个字体按钮：间距 4，按 [fontChoiceRows] 分行（长单词放不下时换行，不从单词中间断开）。
// 同一行的按钮一样高（网页 flex 的 stretch），只有一个标签折行时其余按钮的点按区域不会变小。
@Composable
private fun FontChoices(modifier: Modifier, content: @Composable () -> Unit) {
    Layout(content, modifier) { measurables, constraints ->
        val gap = 4.dp.roundToPx()
        val rows = fontChoiceRows(constraints.maxWidth, gap, measurables.map { it.minIntrinsicWidth(Constraints.Infinity) })
        var next = 0
        val placed = rows.map { widths ->
            val row = widths.map { measurables[next++] to it }
            val height = row.maxOf { (button, width) -> button.maxIntrinsicHeight(width) }
            row.map { (button, width) -> button.measure(Constraints.fixed(width, height)) }
        }
        val heights = placed.map { row -> row.maxOf { it.height } }
        layout(constraints.maxWidth, heights.sum() + gap * (heights.size - 1).coerceAtLeast(0)) {
            var y = 0
            placed.forEachIndexed { index, row ->
                var x = 0
                row.forEach { it.placeRelative(x, y); x += it.width + gap }
                y += heights[index] + gap
            }
        }
    }
}

@Composable
private fun Divider() {
    Box(Modifier.padding(horizontal = 8.dp, vertical = 4.8.dp).fillMaxWidth().height(1.dp).background(MenuDivider))
}

// 开关项（.chat-menu-item + .notes-menu-switch）：和 MenuItem 同样的行；右边 26×14 的圆角开关，
// 关是 rgba(55,53,47,.2)、开是蓝色，里面 10 的白点（开时右移 12）。
@Composable
private fun ToggleItem(text: String, icon: List<String>?, checked: Boolean, onToggle: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(RoundedCornerShape(6.4.dp)).clickable(onClick = onToggle)
            .padding(horizontal = 12.dp, vertical = 9.6.dp)
            .semantics { role = Role.Switch; toggleableState = if (checked) ToggleableState.On else ToggleableState.Off },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            LucideIcon(icon, 16.dp, Sm.Text)
            Spacer(Modifier.width(12.dp))
        }
        Text(text, color = Sm.Text, fontSize = 14.sp, lineHeight = 21.sp, modifier = Modifier.weight(1f))
        Box(
            Modifier.size(26.dp, 14.dp).clip(CircleShape).background(if (checked) Sm.Blue else Sm.pick(Color(0x3337352F), Color(0x3DFFFFFF))),
        ) {
            Box(Modifier.offset(x = if (checked) 14.dp else 2.dp, y = 2.dp).size(10.dp).clip(CircleShape).background(Color.White))
        }
    }
}
