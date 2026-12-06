package com.kakumine.notefable.ui

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.EDIT_LINK_MAX
import com.kakumine.notefable.data.EditBarAction
import com.kakumine.notefable.data.EditBarItem
import com.kakumine.notefable.data.EditBarMenus
import com.kakumine.notefable.data.EditBarState
import com.kakumine.notefable.data.EditBarTrailing
import com.kakumine.notefable.data.EditBlockMode
import com.kakumine.notefable.data.EditBlocksOp
import com.kakumine.notefable.data.EditCommand
import com.kakumine.notefable.data.EditMenuItem
import com.kakumine.notefable.data.blockPanelItems
import com.kakumine.notefable.data.command
import com.kakumine.notefable.data.editBarLayout
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

// 笔记的原生编辑栏（notes-flow.md 的"原生编辑栏"；iOS 是键盘上方的 Liquid Glass 胶囊，这里是 Material 3 的工具栏）。
// 贴在键盘上方（没有键盘时在导航栏上方）的一条整宽色面（侧栏同色 = 主题的 surfaceContainer，上边 1dp 细线）：
// 高 48，一行横向滚动的图标按钮（每个 48×48 的触摸区，图标 20；生效的格式是 40×40 圆角 8 的浅蓝底 + 蓝色图标，
// 做不了的操作 38% 透明度），组之间 1×24 的分隔线；行尾固定一个不随着滚动的按钮（收起键盘，块选择时是 Done），
// 前面一条分隔线，滚动区还有内容时在它前面渐隐。宽窗口里内容最宽 840、居中。
// 放什么按 [editBarLayout]（data/NoteEditBar.kt）；这里只照着画，点了把 [EditCommand] 交出去。
// 按钮都不能获得焦点（[focusProperties]）：点它们不会把焦点从 WebView 拿走，光标、选区和键盘都留着。

/** 编辑栏打开的列表 / 对话框。它们的窗口会拿走 WebView 的焦点（网页随即报 context = none、编辑栏消失），所以状态放在编辑页里。 */
internal sealed interface EditBarPanel {
    /** "＋"：带搜索的块面板（插入 / 转换两栏）。[block] 是打开时光标所在块的类型（面板开着时网页报 none，所以先记下来）。 */
    data class Insert(val block: String?, val canTurnInto: Boolean) : EditBarPanel
    /** 链接对话框；[url] 是选区里现有的链接。 */
    data class Link(val url: String?) : EditBarPanel
}

/** 编辑栏的高度（不含下面让给键盘 / 导航栏的部分）。 */
internal val EditBarHeight = 48.dp
private val EditBarMaxWidth = 840.dp
/** 滚动区两头渐隐的宽度。 */
private val EditBarFade = 32.dp
private const val DisabledAlpha = 0.38f
/** 点菜单外面关掉菜单的那一下如果落在它自己的按钮上，这么久之内不再打开（按下到抬起的时间）。 */
private const val MENU_REOPEN_GUARD_MS = 500L

// BlockNote 的默认色板（@blocknote/core 的 COLORS_DEFAULT；网页的颜色菜单用同一份画色样）：文字色 to 背景色。
private val BlockNoteColors = mapOf(
    "gray" to (Color(0xFF9B9A97) to Color(0xFFEBECED)),
    "brown" to (Color(0xFF64473A) to Color(0xFFE9E5E3)),
    "red" to (Color(0xFFE03E3E) to Color(0xFFFBE4E4)),
    "orange" to (Color(0xFFD9730D) to Color(0xFFF6E9D9)),
    "yellow" to (Color(0xFFDFAB01) to Color(0xFFFBF3DB)),
    "green" to (Color(0xFF4D6461) to Color(0xFFDDEDEA)),
    "blue" to (Color(0xFF0B6E99) to Color(0xFFDDEBF1)),
    "purple" to (Color(0xFF6940A5) to Color(0xFFEAE4F2)),
    "pink" to (Color(0xFFAD1A72) to Color(0xFFF4DFEB)),
)

@Composable
internal fun NoteEditBar(
    state: EditBarState,
    /** 菜单内容（网页的 editMenus）；还没取到时是 null，取到了菜单才打开。 */
    menus: EditBarMenus?,
    onCommand: (EditCommand) -> Unit,
    onHideKeyboard: () -> Unit,
    onPanel: (EditBarPanel) -> Unit,
    /** 要用菜单内容了（点了"＋"、类型、颜色）：调用处借机向网页再要一次，换语言后晚到的译文也能跟上。 */
    onMenusNeeded: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val layout = editBarLayout(state) ?: return
    val density = LocalDensity.current
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    // 开着的菜单（类型 / 颜色）。菜单窗口不拿焦点，点外面时那一下也会落到下面的按钮上：点自己的按钮关掉的菜单，不被同一下再打开。
    var menu by remember { mutableStateOf<EditBarAction?>(null) }
    var closedMenu by remember { mutableStateOf<EditBarAction?>(null) }
    var menuClosedAt by remember { mutableLongStateOf(0L) }
    val anchors = remember { mutableStateMapOf<EditBarAction, IntRect>() }
    val closeMenu = {
        if (menu != null) {
            closedMenu = menu
            menuClosedAt = SystemClock.uptimeMillis()
        }
        menu = null
    }
    LaunchedEffect(state.context) { menu = null }

    fun click(item: EditBarItem) {
        when (item.action) {
            EditBarAction.Insert -> { onMenusNeeded(); onPanel(EditBarPanel.Insert(state.block, state.canTurnInto)) }
            EditBarAction.Link -> onPanel(EditBarPanel.Link(state.link))
            EditBarAction.TurnInto, EditBarAction.Color -> {
                // 菜单内容还没到（刚载入、刚换语言）：先去要，这一下不开；免得过一会儿菜单自己弹出来。
                if (menus == null) { onMenusNeeded(); return }
                val reopening = menu == null && closedMenu == item.action && SystemClock.uptimeMillis() - menuClosedAt < MENU_REOPEN_GUARD_MS
                if (menu == item.action) closeMenu() else if (!reopening) { onMenusNeeded(); menu = item.action }
            }
            else -> item.action.command()?.let(onCommand)
        }
    }

    Surface(modifier = modifier.fillMaxWidth(), color = Sm.Sidebar, contentColor = Sm.Text, tonalElevation = 0.dp) {
        Column {
            Box(Modifier.fillMaxWidth().height(1.dp).background(Sm.Border))
            Box(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime)), Alignment.Center) {
                Row(Modifier.widthIn(max = EditBarMaxWidth).fillMaxWidth().height(EditBarHeight), verticalAlignment = Alignment.CenterVertically) {
                    // 换了状态（光标 → 选中文字等）内容不同，滚动位置从头开始。
                    key(state.context) {
                        val scroll = rememberScrollState()
                        Box(Modifier.weight(1f).fillMaxHeight()) {
                            Row(Modifier.fillMaxHeight().horizontalScroll(scroll).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                layout.groups.forEachIndexed { index, group ->
                                    if (index > 0) GroupDivider()
                                    group.forEach { item ->
                                        BarButton(
                                            // 菜单开着时，开它的按钮也显示成"开着"。
                                            if (menu == item.action) item.copy(active = true) else item,
                                            Modifier.onGloballyPositioned { coords ->
                                                if (item.action == EditBarAction.TurnInto || item.action == EditBarAction.Color) {
                                                    val b = coords.boundsInWindow()
                                                    anchors[item.action] = IntRect(b.left.roundToInt(), b.top.roundToInt(), b.right.roundToInt(), b.bottom.roundToInt())
                                                }
                                            },
                                        ) { click(item) }
                                    }
                                }
                            }
                            // 两头还能滚时渐隐；行尾另有一个小箭头：按钮宽度和屏幕宽度凑巧时，渐隐下面可能只是空白，看不出后面还有按钮。
                            // 渐隐和箭头只是提示，不接收点击：点到下面露着的按钮照样生效（往后看靠横划）。
                            val clear = Sm.Sidebar.copy(alpha = 0f)
                            if (scroll.canScrollBackward) {
                                Box(
                                    Modifier.align(Alignment.CenterStart).width(EditBarFade).fillMaxHeight()
                                        .background(Brush.horizontalGradient(if (rtl) listOf(clear, Sm.Sidebar) else listOf(Sm.Sidebar, clear))),
                                )
                            }
                            if (scroll.canScrollForward) {
                                Box(
                                    Modifier.align(Alignment.CenterEnd).width(EditBarFade).fillMaxHeight()
                                        .background(
                                            Brush.horizontalGradient(
                                                *(if (rtl) arrayOf(0f to Sm.Sidebar, 0.45f to Sm.Sidebar, 1f to clear) else arrayOf(0f to clear, 0.55f to Sm.Sidebar, 1f to Sm.Sidebar)),
                                            ),
                                        )
                                        .clearAndSetSemantics {},
                                    Alignment.CenterEnd,
                                ) { LucideIcon(Lucide.ChevronRight, 16.dp, Sm.Muted, mirrorInRtl = true) }
                            }
                        }
                    }
                    if (layout.groups.isNotEmpty()) GroupDivider(margin = 0.dp)
                    when (layout.trailing) {
                        EditBarTrailing.HideKeyboard -> IconBarButton(Lucide.KeyboardOff, stringResource(R.string.edit_bar_hide_keyboard), onClick = onHideKeyboard)
                        EditBarTrailing.Done -> Box(
                            // 短的语言（阿拉伯语的 "تم"）也不小于触摸区。
                            Modifier.heightIn(min = EditBarHeight).widthIn(min = 64.dp).focusProperties { canFocus = false }
                                .clickable(role = Role.Button) { onCommand(EditCommand.Blocks(EditBlocksOp.Clear)) }.padding(horizontal = 16.dp),
                            Alignment.Center,
                        ) { Text(stringResource(R.string.done), color = Sm.Blue, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, maxLines = 1) }
                    }
                }
            }
        }
    }

    // 类型 / 颜色菜单：App 里别处的"更多"菜单同一个外框（ActionsMenu），开在按钮上方（下面是键盘），不拿焦点。
    val open = menu?.takeIf { action -> layout.groups.any { group -> group.any { it.action == action && it.enabled } } }
    val at = open?.let { anchors[it] }
    if (open != null && at != null && menus != null) {
        BackHandler(onBack = closeMenu)
        val statusBar = WindowInsets.statusBars.getTop(density)
        val maxHeight = with(density) { (at.top - statusBar).coerceAtLeast(0).toDp() } - 12.dp
        val label = stringResource(if (open == EditBarAction.TurnInto) R.string.edit_bar_turn_into else R.string.edit_bar_color)
        ActionsMenu(at, label, closeMenu, alignStart = true, focusable = false, above = true, maxHeight = maxHeight.coerceAtLeast(132.dp)) {
            fun choose(command: EditCommand): () -> Unit = { closeMenu(); onCommand(command) }
            if (open == EditBarAction.TurnInto) {
                menus.turnInto.forEach { item ->
                    val current = item.key == state.block
                    MenuItem(
                        item.title, Lucide.Check, selected = current, onClick = choose(EditCommand.TurnInto(item.key)),
                        leading = { Box(Modifier.size(16.dp)) { if (current) LucideIcon(Lucide.Check, 16.dp, Sm.Text) } },
                    )
                }
            } else {
                ColorSection(stringResource(R.string.edit_bar_text_color), menus.colors, state.textColor, background = false) { choose(EditCommand.Color(false, it)) }
                Box(Modifier.padding(horizontal = 8.dp, vertical = 4.8.dp).fillMaxWidth().height(1.dp).background(Sm.Border))
                ColorSection(stringResource(R.string.edit_bar_background_color), menus.colors, state.backgroundColor, background = true) { choose(EditCommand.Color(true, it)) }
            }
        }
    }
}

@Composable
private fun ColorSection(title: String, colors: List<EditMenuItem>, current: String, background: Boolean, onChoose: (String) -> () -> Unit) {
    Text(
        title, color = Sm.Muted, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
        modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 5.6.dp, bottom = 2.4.dp).semantics { heading() },
    )
    colors.forEach { item ->
        val picked = item.key == current
        val swatch = BlockNoteColors[item.key]
        MenuItem(
            item.title, Lucide.Palette, selected = picked, onClick = onChoose(item.key),
            leading = {
                // 色样（网页 .notes-block-bar-swatch）：文字色是带颜色的 "A"，背景色是色块；default 没有颜色。
                val shape = RoundedCornerShape(4.dp)
                Box(
                    Modifier.size(16.dp).clip(shape).background(if (background) swatch?.second ?: Color.Transparent else Color.Transparent).border(1.dp, Sm.BorderStrong, shape),
                    Alignment.Center,
                ) {
                    if (!background) Text("A", color = swatch?.first ?: Sm.Text, fontSize = 11.sp, lineHeight = 14.sp, fontWeight = FontWeight.SemiBold)
                }
            },
            trailing = { if (picked) LucideIcon(Lucide.Check, 16.dp, Sm.Text) },
        )
    }
}

@Composable
private fun GroupDivider(margin: Dp = 4.dp) {
    Box(Modifier.padding(horizontal = margin).width(1.dp).height(24.dp).background(Sm.BorderStrong))
}

@Composable
private fun BarButton(item: EditBarItem, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val description = stringResource(
        when (item.action) {
            EditBarAction.Insert -> R.string.edit_bar_insert
            EditBarAction.TurnInto -> R.string.edit_bar_turn_into
            EditBarAction.AskAi -> R.string.ask_notefable
            EditBarAction.Bold -> R.string.edit_bar_bold
            EditBarAction.Italic -> R.string.edit_bar_italic
            EditBarAction.Underline -> R.string.edit_bar_underline
            EditBarAction.Strike -> R.string.edit_bar_strike
            EditBarAction.Code -> R.string.edit_bar_code
            EditBarAction.Link -> R.string.edit_bar_link
            EditBarAction.Color -> R.string.edit_bar_color
            EditBarAction.Math -> R.string.edit_bar_math
            EditBarAction.Outdent -> R.string.edit_bar_outdent
            EditBarAction.Indent -> R.string.edit_bar_indent
            EditBarAction.SelectBlock -> R.string.edit_bar_select_block
            EditBarAction.Undo -> R.string.edit_bar_undo
            EditBarAction.Redo -> R.string.edit_bar_redo
            EditBarAction.MoveUp -> R.string.edit_bar_move_up
            EditBarAction.MoveDown -> R.string.edit_bar_move_down
            EditBarAction.Duplicate -> R.string.edit_bar_duplicate
            EditBarAction.Delete -> R.string.edit_bar_delete
        },
    )
    if (item.action == EditBarAction.AskAi) {
        // AI 入口和别处一样用角色图标（设置里选的角色 / 图片）；选中文字、选中块时后面带 "Ask NoteFable"。
        Row(
            modifier.heightIn(min = EditBarHeight).then(if (item.labeled) Modifier else Modifier.width(EditBarHeight)).focusProperties { canFocus = false }
                .clickable(enabled = item.enabled, role = Role.Button, onClick = onClick)
                .padding(horizontal = if (item.labeled) 10.dp else 0.dp)
                .then(if (item.labeled) Modifier else Modifier.semantics { contentDescription = description }),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            AppIcon(22.dp)
            if (item.labeled) {
                Spacer(Modifier.width(6.dp))
                Text(description, color = Sm.Text, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        return
    }
    val icon = when (item.action) {
        EditBarAction.Insert -> Lucide.Plus
        EditBarAction.TurnInto -> Lucide.Type
        EditBarAction.Bold -> Lucide.Bold
        EditBarAction.Italic -> Lucide.Italic
        EditBarAction.Underline -> Lucide.Underline
        EditBarAction.Strike -> Lucide.Strikethrough
        EditBarAction.Code -> Lucide.Code
        EditBarAction.Link -> Lucide.Link
        EditBarAction.Color -> Lucide.Palette
        EditBarAction.Math -> Lucide.Radical
        EditBarAction.Outdent -> Lucide.ListIndentDecrease
        EditBarAction.Indent -> Lucide.ListIndentIncrease
        EditBarAction.SelectBlock -> Lucide.SquareDashedMousePointer
        EditBarAction.Undo -> Lucide.Undo2
        EditBarAction.Redo -> Lucide.Redo2
        EditBarAction.MoveUp -> Lucide.ArrowUp
        EditBarAction.MoveDown -> Lucide.ArrowDown
        EditBarAction.Duplicate -> Lucide.Copy
        EditBarAction.Delete -> Lucide.Trash2
        EditBarAction.AskAi -> Lucide.Sparkles
    }
    // 有方向的图标（缩进、撤销 / 重做）在 RTL 下镜像；Undo2 在别处（提案卡片）不镜像，所以这里单独指定。
    val mirrored = item.action == EditBarAction.Undo || icon in Lucide.RtlMirrored
    IconBarButton(icon, description, modifier, enabled = item.enabled, active = item.active, mirrorInRtl = mirrored, onClick = onClick)
}

@Composable
private fun IconBarButton(
    icon: List<String>,
    description: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    active: Boolean = false,
    mirrorInRtl: Boolean = icon in Lucide.RtlMirrored,
    onClick: () -> Unit,
) {
    Box(
        modifier.size(EditBarHeight).focusProperties { canFocus = false }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description; if (active) selected = true },
        Alignment.Center,
    ) {
        Box(Modifier.size(40.dp).clip(RoundedCornerShape(8.dp)).background(if (active) Sm.AccentSoft else Color.Transparent), Alignment.Center) {
            val tint = if (active) Sm.Blue else Sm.Text
            LucideIcon(icon, 20.dp, if (enabled) tint else tint.copy(alpha = tint.alpha * DisabledAlpha), mirrorInRtl = mirrorInRtl)
        }
    }
}

/** 块面板里一种块的图标（lucide）。不认识的 key（网页先加了新的块）用加号。iOS noteBlockIcon 同一张表。 */
internal fun blockIcon(key: String): List<String> = when (key) {
    "paragraph" -> Lucide.Type
    "heading", "toggle_heading" -> Lucide.Heading1
    "heading_2", "toggle_heading_2" -> Lucide.Heading2
    "heading_3", "toggle_heading_3" -> Lucide.Heading3
    "heading_4" -> Lucide.Heading4
    "heading_5" -> Lucide.Heading5
    "heading_6" -> Lucide.Heading6
    "check_list" -> Lucide.ListTodo
    "bullet_list" -> Lucide.List
    "numbered_list" -> Lucide.ListOrdered
    "toggle_list" -> Lucide.ListCollapse
    "code_block" -> Lucide.Code
    "quote" -> Lucide.TextQuote
    "callout" -> Lucide.Lightbulb
    "table_of_contents" -> Lucide.TableOfContents
    "math_block" -> Lucide.Sigma
    "math_inline" -> Lucide.Radical
    "columns_2" -> Lucide.Columns2
    "columns_3" -> Lucide.Columns3
    "columns_4" -> Lucide.Columns4
    "divider" -> Lucide.Minus
    "table" -> Lucide.Table
    "image" -> Lucide.Image
    "generate_image" -> Lucide.ImagePlus
    "video" -> Lucide.Video
    "audio" -> Lucide.Volume2
    "file" -> Lucide.Paperclip
    "whiteboard" -> Lucide.Shapes
    else -> Lucide.Plus
}

/** RTL 下要镜像的块图标：行首有项目符号 / 箭头 / 引用线的那几个（带数字、对勾的不镜像）。 */
private val MirroredBlockIcons = setOf("bullet_list", "toggle_list", "quote", "table_of_contents")

/**
 * "＋"的块面板：和输入栏"＋"抽屉同款的底部面板（[AttachSheet]）。最上面在"插入 / 转换"两栏之间切换，下面是搜索框和带图标的网格
 * （手机上两列，宽窗口里列数跟着变多）。
 * - 插入：网页斜杠菜单的同一份项目，按 [EditMenuItem.group] 分组。
 * - 转换：能转换成的类型，[current]（打开时光标所在块的类型）标出来。
 * 选了一项先收起面板再把操作交出去；没有匹配时显示 No results。菜单里没有能转换的类型，或者光标所在的块不能换类型
 * （[convertible] 为 false，表格单元格里）时只有"插入"，不显示切换。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun EditBlockSheet(menus: EditBarMenus?, current: String?, convertible: Boolean, onPick: (EditCommand) -> Unit, onDismiss: () -> Unit) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    var picked by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var chosenMode by remember { mutableStateOf(EditBlockMode.Insert) }
    val canTurnInto = convertible && menus?.turnInto?.isNotEmpty() == true
    val mode = if (canTurnInto) chosenMode else EditBlockMode.Insert
    val groups = remember(menus, query, mode) { blockPanelItems(menus, mode, query) }
    val searchLabel = stringResource(R.string.search)
    // 换一栏、改了搜索词，网格回到最上面（不然"转换"一栏打开时可能停在上一栏滚到的位置，看不到现在的类型）。
    val gridState = rememberLazyGridState()
    LaunchedEffect(mode, query) { gridState.scrollToItem(0) }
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
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.6f).padding(horizontal = 16.dp).windowInsetsPadding(WindowInsets.navigationBars).imePadding()) {
            if (canTurnInto) {
                BlockModeSwitch(mode) { chosenMode = it }
                Spacer(Modifier.height(10.dp))
            }
            // 搜索框：和对话框的输入框同样的外框（1px 深描边、圆角 6、内边距 8.8×11.2、16 字，聚焦 2px 蓝）。不自动聚焦，先看到网格。
            var focused by remember { mutableStateOf(false) }
            BasicTextField(
                value = query,
                onValueChange = { query = it.take(80) },
                singleLine = true,
                textStyle = TextStyle(color = Sm.Text, fontSize = 16.sp, lineHeight = 24.sp),
                cursorBrush = SolidColor(Sm.Text),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused }.semantics { contentDescription = searchLabel },
                decorationBox = { inner ->
                    Row(
                        Modifier.fillMaxWidth().border(if (focused) 2.dp else 1.dp, if (focused) Sm.Blue else Sm.BorderStrong, RoundedCornerShape(6.dp))
                            .padding(horizontal = 11.2.dp, vertical = 8.8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        LucideIcon(Lucide.Search, 16.dp, Sm.Muted)
                        Spacer(Modifier.width(8.dp))
                        Box(Modifier.weight(1f)) {
                            if (query.isEmpty()) Text(searchLabel, color = Sm.Faint, fontSize = 16.sp, lineHeight = 24.sp)
                            inner()
                        }
                    }
                },
            )
            if (menus != null && groups.isEmpty()) {
                Text(
                    stringResource(R.string.edit_bar_no_results), color = Sm.Muted, fontSize = 14.sp, lineHeight = 21.sp,
                    modifier = Modifier.padding(horizontal = 4.dp, vertical = 20.dp),
                )
            }
            LazyVerticalGrid(
                columns = GridCells.Adaptive(136.dp),
                state = gridState,
                modifier = Modifier.weight(1f).fillMaxWidth().padding(top = 12.dp),
                contentPadding = PaddingValues(bottom = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                groups.forEachIndexed { index, (group, entries) ->
                    if (group.isNotEmpty()) item(key = "group:$group", span = { GridItemSpan(maxLineSpan) }) {
                        Text(
                            group, color = Sm.Muted, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = if (index == 0) 0.dp else 8.dp).semantics { heading() },
                        )
                    }
                    items(entries, key = { "item:${it.key}" }) { entry ->
                        BlockTile(entry, selected = mode == EditBlockMode.TurnInto && entry.key == current) {
                            // 收起动画期间格子还点得到：只认第一次，免得连点插入两块。
                            if (picked) return@BlockTile
                            picked = true
                            scope.launch { sheetState.hide() }.invokeOnCompletion {
                                onDismiss()
                                onPick(mode.command(entry.key))
                            }
                        }
                    }
                }
            }
        }
    }
}

/** "插入 / 转换"的切换：和 Chat / Workspace 切换（[WorkspaceSwitch]）同样的轨道和选中的白底，两栏各占一半。 */
@Composable
private fun BlockModeSwitch(mode: EditBlockMode, onChange: (EditBlockMode) -> Unit) {
    val trackShape = RoundedCornerShape(10.dp)
    val segmentShape = RoundedCornerShape(7.5.dp)
    val activeBg = Sm.pick(Sm.Surface, Color(0x1CFFFFFF))
    val segShadow = Sm.pick(Color(0x100F172A), Color.Transparent)
    Row(
        Modifier.fillMaxWidth().height(42.dp).clip(trackShape).background(Sm.pick(Color(0x0E181A20), Color(0x0FFFFFFF))).padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        EditBlockMode.entries.forEach { option ->
            val active = option == mode
            Box(
                Modifier.weight(1f).fillMaxHeight()
                    .then(if (active && !Sm.isDark) Modifier.shadow(1.dp, segmentShape, ambientColor = segShadow, spotColor = segShadow) else Modifier)
                    .clip(segmentShape)
                    .then(if (active) Modifier.background(activeBg) else Modifier)
                    .clickable { onChange(option) }
                    .semantics { role = Role.Tab; selected = active }
                    .padding(horizontal = 6.dp),
                Alignment.Center,
            ) {
                Text(
                    stringResource(if (option == EditBlockMode.Insert) R.string.edit_bar_tab_insert else R.string.edit_bar_turn_into),
                    color = if (active) Sm.Ink else Sm.TabMuted, fontSize = 14.sp, lineHeight = 20.sp,
                    fontWeight = if (active) FontWeight(580) else FontWeight(520),
                    maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** 网格里的一格：图标 + 名字，浅色圆角底。"转换"一栏里现在的类型是蓝字、浅蓝底，行尾打勾。 */
@Composable
private fun BlockTile(entry: EditMenuItem, selected: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    val tint = if (selected) Sm.Blue else Sm.Text
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(shape).background(if (selected) Sm.AccentSoft else Sm.Hover)
            .clickable(role = Role.Button, onClick = onClick)
            .semantics { if (selected) this.selected = true }
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LucideIcon(blockIcon(entry.key), 20.dp, if (selected) Sm.Blue else Sm.Muted, mirrorInRtl = entry.key in MirroredBlockIcons)
        Spacer(Modifier.width(10.dp))
        Text(
            entry.title, color = tint, fontSize = 15.sp, lineHeight = 20.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        if (selected) {
            Spacer(Modifier.width(6.dp))
            LucideIcon(Lucide.Check, 16.dp, Sm.Blue)
        }
    }
}

/**
 * 链接对话框（笔记对话框同一个外框 [NotesDialog]）：地址输入框（已有链接时预填），取消 / Apply；已有链接时多一个 Remove link。
 * [onApply] 的地址为空是去掉链接。地址由网页校验（没写协议补 https://，只收 http / https / mailto）。
 */
@Composable
internal fun EditLinkDialog(current: String?, onApply: (String) -> Unit, onDismiss: () -> Unit) {
    var url by remember { mutableStateOf(current.orEmpty()) }
    val label = stringResource(R.string.edit_bar_link)
    val submit = { if (url.isNotBlank()) { onDismiss(); onApply(url.trim()) } }
    NotesDialog(onDismiss) {
        Text(label, color = Sm.Text, fontSize = 16.sp, lineHeight = 24.sp, fontWeight = FontWeight.SemiBold)
        SidebarInput(url, { url = it }, maxLength = EDIT_LINK_MAX, label = label, placeholder = null, onDone = submit, keyboardType = KeyboardType.Uri)
        if (current != null) {
            Row(Modifier.fillMaxWidth().padding(top = 8.dp)) {
                NotionButton(stringResource(R.string.edit_bar_remove_link), danger = true, onClick = { onDismiss(); onApply("") })
            }
        }
        Row(Modifier.fillMaxWidth().padding(top = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
            NotionButton(stringResource(R.string.cancel), onClick = onDismiss)
            NotionButton(stringResource(R.string.edit_bar_apply), onClick = submit, enabled = url.isNotBlank(), primary = true)
        }
    }
}
