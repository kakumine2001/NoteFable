package com.kakumine.notefable.ui

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.roundToIntRect
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.SessionSummary
import kotlinx.coroutines.launch

/*
 * 侧栏的聊天部分（网页 chat-sidebar.tsx，#287 现代极简重设计）：
 * - 顶部操作区：无边框扁平「新聊天」（PenLine）与「搜索」（Search），无粗硬底部分隔线。
 * - 分区（Pinned / Projects / Chats）：全部支持轻点标题折叠/展开；无彩色徽章、无数量胶囊、无分割线，仅靠留白与静谧 12.5sp 小标题层级区分。
 * - 聊天行：纯文字 15sp、高 44dp、圆角 10dp；选中态柔和无边框圆角底色（无竖条与描边）；无左侧自动 Emoji，无行尾常驻 "..."，
 *   长按原地打开更多菜单（含无障碍 customActions），长按拖动排序 / 移入项目或移出到 Chats。
 */

private val ErrorRed: Color get() = Sm.Danger

@Composable
internal fun ChatDrawerBody(
    state: ChatUiState,
    sidebar: SidebarViewModel,
    onNewChat: () -> Unit,
    onOpen: (String) -> Unit,
    onRetry: () -> Unit,
    closeDrawer: () -> Unit,
    /** 行首图标改表情（网页 chat-sidebar.tsx 的 .chat-row-icon-button）。 */
    onChangeIcon: (sessionId: String, icon: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val side by sidebar.state.collectAsStateWithLifecycle()
    var action by remember { mutableStateOf<ChatAction?>(null) }
    val scope = rememberCoroutineScope()
    val scroll = rememberScrollState()
    val drag = remember(scroll) { DragState(scroll) }
    // 菜单 / 对话框开着时返回键先关它（网页 useBackToClose）。对话框自己的 onDismissRequest 也会处理返回键。
    BackHandler(enabled = action != null) { action = null }

    Column(modifier) {
        // 顶部紧凑「新聊天」行（搜索已收进抽屉顶栏右上角圆钮，与 iOS / Web 一致）。
        Column(Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 4.dp)) {
            Row(
                Modifier.padding(horizontal = 10.dp).fillMaxWidth().height(42.dp)
                    .clip(RoundedCornerShape(10.dp)).clickable(onClick = onNewChat)
                    .semantics { role = Role.Button }
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                LucideIcon(Lucide.PenLine, 16.5.dp, Sm.Ink.copy(alpha = 0.88f))
                Text(stringResource(R.string.new_chat), color = Sm.Ink, fontSize = 15.sp, fontWeight = FontWeight(540))
            }
        }

        Column(
            Modifier.weight(1f).fillMaxWidth()
                .onGloballyPositioned { drag.listBounds = it.boundsInWindow() }
                .verticalScroll(scroll)
                .padding(start = 10.dp, end = 10.dp, bottom = 16.dp),
        ) {
            val groups = SidebarGroups.of(state.sessions, side.projects)
            val rowProps = RowProps(
                activeId = state.activeSessionId,
                side = side,
                drag = drag,
                onOpen = onOpen,
                onChangeIcon = onChangeIcon,
                onMenu = { session, anchor -> action = ChatAction.Menu(session, anchor) },
                onDrop = { id ->
                    when (val target = drag.target) {
                        is DropTarget.Row -> sidebar.reorder(ReorderMove(id, target.id, target.after))
                        is DropTarget.Into -> sidebar.dropIntoProject(id, target.containerId)
                        null -> Unit
                    }
                    drag.clear()
                },
                onDismissError = sidebar::dismissReorderError,
            )

            val pinnedOpen = "pinned" !in side.collapsedSections
            val projectsOpen = "projects" !in side.collapsedSections
            val chatsOpen = "chats" !in side.collapsedSections

            if (groups.pinned.isNotEmpty()) {
                SidebarSectionHeading(
                    title = stringResource(R.string.sb_pinned),
                    open = pinnedOpen,
                    isFirst = true,
                    onToggle = { sidebar.toggleSection("pinned") },
                )
                if (pinnedOpen) {
                    groups.pinned.forEach { key(it.id) { SessionRow(it, rowProps) } }
                }
            }

            SidebarSectionHeading(
                title = stringResource(R.string.projects),
                open = projectsOpen,
                isFirst = groups.pinned.isEmpty(),
                onToggle = { sidebar.toggleSection("projects") },
                trailing = {
                    val newProject = stringResource(R.string.new_project)
                    Box(
                        Modifier.size(36.dp).clip(RoundedCornerShape(8.dp))
                            .clickable {
                                sidebar.expandSection("projects")
                                action = ChatAction.CreateProject
                            }
                            .semantics { contentDescription = newProject; role = Role.Button },
                        Alignment.Center,
                    ) { LucideIcon(Lucide.Plus, 15.dp, Sm.Muted) }
                },
            )
            if (projectsOpen) {
                if (side.projectsFailed) SmallNote(stringResource(R.string.sb_err_load_projects), ErrorRed)
                side.createError?.let { SmallNote(sidebarErrorText(it), ErrorRed) }
                side.projects.forEach { project ->
                    key(project.id) {
                        val collapsed = project.id in side.collapsed
                        DisposableEffect(project.id) { onDispose { drag.zones.remove(project.id) } }
                        ProjectRow(
                            project = project,
                            collapsed = collapsed,
                            dropActive = drag.target == DropTarget.Into(project.id),
                            onPositioned = { drag.zones[project.id] = it },
                            onToggle = { sidebar.toggleProject(project.id) },
                            onMenu = { anchor -> action = ChatAction.ProjectMenu(project, anchor) },
                        )
                        if (!collapsed) Column(
                            Modifier.padding(start = 12.dp).fillMaxWidth()
                                .drawBehind {
                                    val lineW = 1.dp.toPx()
                                    val lineX = if (layoutDirection == LayoutDirection.Rtl) size.width - lineW else 0f
                                    drawRect(Sm.Border, topLeft = Offset(lineX, 0f), size = Size(lineW, size.height))
                                }
                                .padding(start = 4.dp),
                        ) {
                            val rows = groups.byProject[project.id].orEmpty()
                            rows.forEach { key(it.id) { SessionRow(it, rowProps) } }
                            if (rows.isEmpty()) {
                                SmallNote(
                                    stringResource(if (project.id in groups.allPinned) R.string.sb_all_chats_pinned else R.string.sb_no_chats),
                                    Sm.Faint, vertical = 4.dp,
                                )
                            }
                        }
                    }
                }
            }

            // Chats 标题同时是"移出项目"的投放区（网页 data-chat-project-drop=""）。
            SidebarSectionHeading(
                title = stringResource(R.string.chats),
                open = chatsOpen,
                isFirst = false,
                onToggle = { sidebar.toggleSection("chats") },
                modifier = Modifier.dropZone(drag.target == DropTarget.Into(null)).onGloballyPositioned { drag.zones[""] = it.boundsInWindow() },
            )
            if (chatsOpen) {
                when {
                    state.sessionsLoading && state.sessions.isEmpty() -> Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(24.dp), color = Sm.Muted, strokeWidth = 2.dp)
                    }
                    state.sessionsFailed && state.sessions.isEmpty() -> TextButton(onClick = onRetry) {
                        Text(stringResource(R.string.retry), color = Sm.Blue)
                    }
                    else -> groups.loose.forEach { key(it.id) { SessionRow(it, rowProps) } }
                }
                if (state.sessions.isEmpty() && !state.sessionsLoading && !state.sessionsFailed) {
                    Text(
                        stringResource(R.string.chats_empty), color = Sm.Faint, fontSize = 13.sp, lineHeight = 20.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                }
            }
        }
    }

    action?.let { current ->
        ChatActions(
            action = current,
            sidebar = sidebar,
            projects = side.projects,
            onAction = { action = it },
            onClose = { action = null },
            onNewChatInProject = { projectId ->
                scope.launch { if (sidebar.newChatInProject(projectId)) closeDrawer() }
            },
        )
    }
}

/** 一行聊天需要的共享参数（避免每层都传十几个参数）。 */
private class RowProps(
    val activeId: String?,
    val side: SidebarUiState,
    val drag: DragState,
    val onOpen: (String) -> Unit,
    val onChangeIcon: (String, String?) -> Unit,
    val onMenu: (SessionSummary, IntRect) -> Unit,
    val onDrop: (String) -> Unit,
    val onDismissError: () -> Unit,
)

@Composable
private fun SmallNote(text: String, color: Color, vertical: Dp = 0.dp) =
    Text(text, color = color, fontSize = 12.sp, lineHeight = 16.sp, modifier = Modifier.padding(horizontal = 12.dp, vertical = vertical))

@Composable
private fun QuietRowMore(
    description: String,
    onAnchor: (IntRect) -> Unit,
    onClick: () -> Unit,
) {
    var coords by remember { mutableStateOf<LayoutCoordinates?>(null) }
    Box(
        Modifier.padding(end = 2.dp).size(36.dp).clip(RoundedCornerShape(8.dp))
            .onGloballyPositioned { coords = it }
            .clickable {
                coords?.let { onAnchor(it.boundsInWindow().roundToIntRect()) }
                onClick()
            }
            .semantics { contentDescription = description; role = Role.Button },
        Alignment.Center,
    ) { LucideIcon(Lucide.MoreHorizontal, 16.dp, Sm.Faint) }
}

@Composable
private fun ProjectRow(
    project: ChatProjectSummary,
    collapsed: Boolean,
    dropActive: Boolean,
    onPositioned: (Rect) -> Unit,
    onToggle: () -> Unit,
    onMenu: (IntRect) -> Unit,
) {
    val hint = projectHint(project)
    var anchor by remember { mutableStateOf(IntRect.Zero) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(RoundedCornerShape(10.dp)).dropZone(dropActive)
            .onGloballyPositioned { onPositioned(it.boundsInWindow()) },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier.weight(1f).heightIn(min = 44.dp).clickable(onClick = onToggle).padding(start = 10.dp, end = 6.dp)
                .semantics { contentDescription = if (hint.isEmpty()) project.name else "${project.name} ($hint)" },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            LucideIcon(if (collapsed) Lucide.ChevronRight else Lucide.ChevronDown, 13.dp, Sm.Faint)
            Spacer(Modifier.width(7.dp))
            LucideIcon(Lucide.Folder, 15.dp, Sm.Muted)
            Spacer(Modifier.width(8.dp))
            Text(
                project.name,
                Modifier.weight(1f, fill = false),
                color = Sm.Text,
                fontSize = 15.sp,
                lineHeight = 21.sp,
                fontWeight = FontWeight(500),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (hint.isNotEmpty()) {
                Spacer(Modifier.width(6.dp))
                LucideIcon(Lucide.ScrollText, 12.dp, Sm.Faint)
            }
        }
        QuietRowMore(stringResource(R.string.sb_actions_for_project, project.name), onAnchor = { anchor = it }) {
            onMenu(anchor)
        }
    }
}

/** 项目行的简短说明（网页 projectHint）：有共通指示和 / 或参考笔记时才有。 */
@Composable
private fun projectHint(project: ChatProjectSummary): String {
    val parts = buildList {
        if (project.hasInstructions) add(stringResource(R.string.sb_hint_instructions))
        if (project.noteCount == 1) add(stringResource(R.string.sb_one_reference_note))
        else if (project.noteCount > 1) add(stringResource(R.string.sb_n_reference_notes, project.noteCount))
    }
    return parts.joinToString(" + ")
}

@Composable
private fun SessionRow(session: SessionSummary, props: RowProps) {
    val active = session.id == props.activeId
    val drag = props.drag
    val target = drag.target as? DropTarget.Row
    val lineBefore = target?.id == session.id && !target.after
    val lineAfter = target?.id == session.id && target.after
    val reorderError = props.side.reorderError?.takeIf { it.first == session.id }?.second
    DisposableEffect(session.id) { onDispose { drag.rows.remove(session.id) } }

    val rowShape = RoundedCornerShape(10.dp)
    val moveBusy = session.id in props.side.moveBusy
    val actionsLabel = stringResource(R.string.sb_actions_for_title, session.title)
    var rowAnchor by remember { mutableStateOf(IntRect.Zero) }

    Box {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 44.dp)
                .alpha(if (drag.dragging == session.id) 0.5f else 1f)
                .onGloballyPositioned { coords ->
                    val bounds = coords.boundsInWindow()
                    drag.rows[session.id] = bounds
                    rowAnchor = bounds.roundToIntRect()
                }
                .sidebarActiveRow(active, rowShape)
                .drawWithContent {
                    drawContent()
                    val line = 2.dp.toPx()
                    if (lineBefore) drawRect(DropBlue, size = Size(size.width, line))
                    if (lineAfter) drawRect(DropBlue, topLeft = Offset(0f, size.height - line), size = Size(size.width, line))
                }
                .clickable { props.onOpen(session.id) }
                .reorderDrag(
                    session.id,
                    drag,
                    locked = moveBusy,
                    onStart = props.onDismissError,
                    onDrop = { props.onDrop(session.id) },
                    onHold = { props.onMenu(session, rowAnchor) },
                )
                .semantics {
                    if (active) selected = true
                    customActions = listOf(
                        CustomAccessibilityAction(actionsLabel) {
                            props.onMenu(session, rowAnchor)
                            true
                        },
                    )
                }
                .padding(start = 4.dp, end = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            EmojiTriggerButton(
                current = session.icon,
                onChange = { icon -> props.onChangeIcon(session.id, icon) },
                description = stringResource(R.string.em_change_icon_of, session.title),
                modifier = Modifier.size(36.dp),
            ) {
                if (session.icon != null) Text(session.icon, fontSize = 15.sp, lineHeight = 15.sp)
                else LucideIcon(Lucide.MessageSquareText, 15.dp, if (active) Sm.Ink else Sm.Muted)
            }
            Spacer(Modifier.width(4.dp))
            Text(
                session.title,
                modifier = Modifier.weight(1f).padding(vertical = 10.dp),
                color = if (active) Sm.Ink else Sm.Text,
                fontSize = 15.sp,
                lineHeight = 21.sp,
                fontWeight = if (active) FontWeight(560) else FontWeight(420),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (reorderError != null) ReorderErrorPopup(sidebarErrorText(reorderError), props.onDismissError)
    }
}
