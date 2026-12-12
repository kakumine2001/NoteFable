package com.kakumine.notefable.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.roundToIntRect
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatProjectSummary
import com.kakumine.notefable.data.SessionSummary

/*
 * 侧栏聊天列表（与网页 chat-sidebar.tsx 对齐）：
 * - 分区标题加大加粗高对比度（Pinned / Projects › / Chats）；
 * - Pinned 同时容纳置顶项目（彩色图标徽章 + 右侧直达新建 ✎）与置顶聊天；
 * - Projects › 点击进入项目总览，每个项目为彩色图标行（点击进 Project Hub，右侧 ✎ 直接在该项目开聊），
 *   超过 4 个时显示 Show all (N)；支持将聊天拖放到项目行移入项目；
 * - Chats 保留 Emoji 图标，采用更清晰饱满的字号与字重。
 */

private val ErrorRed: Color get() = Sm.Danger
private const val MAX_SIDEBAR_PROJECTS = 4

@Composable
internal fun ChatDrawerBody(
    state: ChatUiState,
    sidebar: SidebarViewModel,
    onOpen: (String) -> Unit,
    onOpenProject: (String) -> Unit,
    onOpenProjectsOverview: () -> Unit,
    onQuickChatInProject: (String) -> Unit,
    onRetry: () -> Unit,
    closeDrawer: () -> Unit,
    onChangeIcon: (sessionId: String, icon: String?) -> Unit,
    modifier: Modifier = Modifier,
) {
    val side by sidebar.state.collectAsStateWithLifecycle()
    var action by remember { mutableStateOf<ChatAction?>(null) }
    // 菜单的「Change chat icon」或读屏操作打开的那一行的图标选择器（轻点行首图标只打开聊天）。
    var iconPickerFor by remember { mutableStateOf<String?>(null) }
    val scroll = rememberScrollState()
    val drag = remember(scroll) { DragState(scroll) }
    val projectDrag = remember(scroll) { DragState(scroll) }
    BackHandler(enabled = action != null) { action = null }

    val activeProjectId = (side.surface as? ProjectSurface.Hub)?.projectId
    val overviewActive = side.surface is ProjectSurface.Overview

    Column(modifier) {
        Column(
            Modifier.weight(1f).fillMaxWidth()
                .onGloballyPositioned {
                    val bounds = it.boundsInWindow()
                    drag.listBounds = bounds
                    projectDrag.listBounds = bounds
                }
                .verticalScroll(scroll)
                .padding(start = 10.dp, end = 10.dp, top = 2.dp, bottom = 14.dp),
        ) {
            val groups = SidebarGroups.of(state.sessions, side.projects)
            val pinnedProjects = side.projects.filter { it.pinned }
            val regularProjects = side.projects.filterNot { it.pinned }
            val visibleRegularProjects = regularProjects.take(MAX_SIDEBAR_PROJECTS)
            val hasMoreProjects = regularProjects.size > MAX_SIDEBAR_PROJECTS
            val hasPinned = pinnedProjects.isNotEmpty() || groups.pinned.isNotEmpty()

            val rowProps = RowProps(
                activeId = if (side.surface == null) state.activeSessionId else null,
                side = side,
                drag = drag,
                onOpen = onOpen,
                onChangeIcon = onChangeIcon,
                iconPickerFor = iconPickerFor,
                onIconPicker = { id -> iconPickerFor = id },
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
            val chatsOpen = "chats" !in side.collapsedSections

            if (hasPinned) {
                SidebarSectionHeading(
                    title = stringResource(R.string.sb_pinned),
                    open = pinnedOpen,
                    isFirst = true,
                    onToggle = { sidebar.toggleSection("pinned") },
                )
                if (pinnedOpen) {
                    pinnedProjects.forEach { project ->
                        key("pin-proj-${project.id}") {
                            DisposableEffect(project.id) {
                                onDispose {
                                    drag.zones.remove(project.id)
                                    projectDrag.rows.remove(project.id)
                                }
                            }
                            ProjectRow(
                                project = project,
                                active = activeProjectId == project.id,
                                dropActive = drag.target == DropTarget.Into(project.id),
                                projectDrag = projectDrag,
                                moveBusy = project.id in side.moveBusy,
                                reorderError = side.reorderError?.takeIf { it.first == project.id }?.second,
                                onDismissError = sidebar::dismissReorderError,
                                onPositioned = {
                                    drag.zones[project.id] = it
                                    projectDrag.rows[project.id] = it
                                },
                                onReorderDrop = {
                                    (projectDrag.target as? DropTarget.Row)?.let { target ->
                                        sidebar.reorderProject(ReorderMove(project.id, target.id, target.after))
                                    }
                                    projectDrag.clear()
                                },
                                onOpen = { onOpenProject(project.id) },
                                onQuickChat = { onQuickChatInProject(project.id) },
                                onMenu = { anchor -> action = ChatAction.ProjectMenu(project, anchor) },
                            )
                        }
                    }
                    groups.pinned.forEach { key(it.id) { SessionRow(it, rowProps) } }
                }
            }

            SidebarSectionHeading(
                title = stringResource(R.string.projects),
                open = true,
                isFirst = !hasPinned,
                asNavigationLink = true,
                active = overviewActive,
                onToggle = onOpenProjectsOverview,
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
                    ) { LucideIcon(Lucide.Plus, 16.dp, Sm.Muted) }
                },
            )
            if (side.projectsFailed) SmallNote(stringResource(R.string.sb_err_load_projects), ErrorRed)
            visibleRegularProjects.forEach { project ->
                key(project.id) {
                    DisposableEffect(project.id) {
                        onDispose {
                            drag.zones.remove(project.id)
                            projectDrag.rows.remove(project.id)
                        }
                    }
                    ProjectRow(
                        project = project,
                        active = activeProjectId == project.id,
                        dropActive = drag.target == DropTarget.Into(project.id),
                        projectDrag = projectDrag,
                        moveBusy = project.id in side.moveBusy,
                        reorderError = side.reorderError?.takeIf { it.first == project.id }?.second,
                        onDismissError = sidebar::dismissReorderError,
                        onPositioned = {
                            drag.zones[project.id] = it
                            projectDrag.rows[project.id] = it
                        },
                        onReorderDrop = {
                            (projectDrag.target as? DropTarget.Row)?.let { target ->
                                sidebar.reorderProject(ReorderMove(project.id, target.id, target.after))
                            }
                            projectDrag.clear()
                        },
                        onOpen = { onOpenProject(project.id) },
                        onQuickChat = { onQuickChatInProject(project.id) },
                        onMenu = { anchor -> action = ChatAction.ProjectMenu(project, anchor) },
                    )
                }
            }
            if (hasMoreProjects) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 38.dp)
                        .clip(RoundedCornerShape(9.dp))
                        .clickable(onClick = onOpenProjectsOverview)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        stringResource(R.string.sb_show_all_count, side.projects.size),
                        color = Sm.Muted,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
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
            onAction = { next ->
                if (next is ChatAction.ChangeIcon) {
                    action = null
                    iconPickerFor = next.session.id
                } else action = next
            },
            onClose = { action = null },
            onNewChatInProject = { projectId ->
                closeDrawer()
                onQuickChatInProject(projectId)
            },
            onProjectCreated = { created ->
                closeDrawer()
                onOpenProject(created.id)
            },
        )
    }
}

private class RowProps(
    val activeId: String?,
    val side: SidebarUiState,
    val drag: DragState,
    val onOpen: (String) -> Unit,
    val onChangeIcon: (String, String?) -> Unit,
    /** 图标选择器开着的那一行（菜单或读屏操作打开）；[onIconPicker] 传 null 关上。 */
    val iconPickerFor: String?,
    val onIconPicker: (String?) -> Unit,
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
        Modifier.size(34.dp).clip(RoundedCornerShape(8.dp))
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
    active: Boolean,
    dropActive: Boolean,
    projectDrag: DragState,
    moveBusy: Boolean,
    reorderError: SidebarError?,
    onDismissError: () -> Unit,
    onPositioned: (Rect) -> Unit,
    onReorderDrop: () -> Unit,
    onOpen: () -> Unit,
    onQuickChat: () -> Unit,
    onMenu: (IntRect) -> Unit,
) {
    var anchor by remember { mutableStateOf(IntRect.Zero) }
    var rowAnchor by remember { mutableStateOf(IntRect.Zero) }
    val rowShape = RoundedCornerShape(10.dp)
    val quickLabel = stringResource(R.string.sb_new_chat_in_name, project.name)
    val target = projectDrag.target as? DropTarget.Row
    val lineBefore = target?.id == project.id && !target.after
    val lineAfter = target?.id == project.id && target.after
    Box {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 44.dp)
                .alpha(if (projectDrag.dragging == project.id) 0.5f else 1f)
                .sidebarActiveRow(active, rowShape)
                .dropZone(dropActive)
                .dropLine(lineBefore, lineAfter)
                .onGloballyPositioned {
                    val bounds = it.boundsInWindow()
                    onPositioned(bounds)
                    rowAnchor = bounds.roundToIntRect()
                },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier
                    .weight(1f)
                    .heightIn(min = 44.dp)
                    .clickable(onClick = onOpen)
                    .reorderDrag(
                        id = project.id,
                        drag = projectDrag,
                        locked = moveBusy,
                        onStart = onDismissError,
                        onDrop = onReorderDrop,
                        onHold = { onMenu(rowAnchor) },
                    )
                    .padding(start = 8.dp, end = 4.dp)
                    .semantics {
                        if (active) selected = true
                        contentDescription = project.name
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                ProjectBadge(icon = project.icon, color = project.color, size = ProjectBadgeSize.Sm)
                Text(
                    project.name,
                    Modifier.weight(1f),
                    color = if (active) Sm.Ink else Sm.Ink.copy(alpha = 0.92f),
                    fontSize = 15.5.sp,
                    lineHeight = 21.sp,
                    fontWeight = if (active) FontWeight(620) else FontWeight(520),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Box(
                Modifier
                    .size(34.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(onClick = onQuickChat)
                    .semantics { contentDescription = quickLabel; role = Role.Button },
                Alignment.Center,
            ) {
                LucideIcon(Lucide.PenLine, 15.dp, Sm.Muted, strokeWidth = 1.9f)
            }
            QuietRowMore(stringResource(R.string.sb_actions_for_project, project.name), onAnchor = { anchor = it }) {
                onMenu(anchor)
            }
        }
        if (reorderError != null) ReorderErrorPopup(sidebarErrorText(reorderError), onDismissError)
    }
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
    val changeIconLabel = stringResource(R.string.em_change_chat_icon)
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
                        CustomAccessibilityAction(changeIconLabel) {
                            props.onIconPicker(session.id)
                            true
                        },
                    )
                }
                .padding(start = 4.dp, end = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // 轻点行首图标和点标题一样打开聊天；换图标在长按菜单（Change chat icon）和读屏的操作里。
            RowIconPickerAnchor(
                open = props.iconPickerFor == session.id,
                current = session.icon,
                onChange = { icon -> props.onChangeIcon(session.id, icon) },
                onClose = { props.onIconPicker(null) },
                modifier = Modifier.size(36.dp),
            ) {
                if (session.icon != null) Text(session.icon, fontSize = 16.sp, lineHeight = 16.sp)
                else LucideIcon(Lucide.MessageSquareText, 15.5.dp, if (active) Sm.Ink else Sm.Muted)
            }
            Spacer(Modifier.width(4.dp))
            Text(
                session.title,
                modifier = Modifier.weight(1f).padding(vertical = 10.dp),
                color = if (active) Sm.Ink else Sm.Ink.copy(alpha = 0.9f),
                fontSize = 15.5.sp,
                lineHeight = 21.sp,
                fontWeight = if (active) FontWeight(600) else FontWeight(460),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (reorderError != null) ReorderErrorPopup(sidebarErrorText(reorderError), props.onDismissError)
    }
}
