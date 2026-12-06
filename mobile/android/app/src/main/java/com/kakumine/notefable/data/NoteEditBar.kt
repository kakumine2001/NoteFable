package com.kakumine.notefable.data

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull

// 笔记的原生编辑栏（键盘上方的格式 / 插入 / 块操作栏）和网页编辑器之间的约定：状态（editState）、菜单内容（editMenus）、
// 操作（window.notefableEmbed.edit）以及"什么状态下栏里放什么"。约定见 docs/architecture/notes-flow.md 的"原生编辑栏"，
// 网页一侧是 src/lib/note-edit-bridge.ts（parseEditCommand）；两边要一起改。这里是纯 Kotlin，界面（ui/NoteEditBar.kt）只照着画。

/** 编辑器现在在做什么（网页 EditContext）。[None] 时不显示编辑栏。 */
enum class EditContext(val key: String) {
    None("none"), Title("title"), Caret("caret"), Text("text"), Blocks("blocks"), Media("media");

    companion object {
        /** 不认识的值（网页先加了新的状态）按 [None]：不显示编辑栏。 */
        fun of(key: String?): EditContext = entries.firstOrNull { it.key == key } ?: None
    }
}

/** 行内格式（网页 EDIT_MARKS）。 */
enum class EditMark(val key: String) {
    Bold("bold"), Italic("italic"), Underline("underline"), Strike("strike"), Code("code");

    companion object {
        fun of(key: String?): EditMark? = entries.firstOrNull { it.key == key }
    }
}

/** BlockNote 的颜色名（文字色、背景色共用，网页 EDIT_COLORS）。 */
val EDIT_COLORS = listOf("default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red")
const val EDIT_COLOR_DEFAULT = "default"

/** 链接地址最长这么多字符（网页 EDIT_LINK_MAX）。 */
const val EDIT_LINK_MAX = 2000

/** 菜单项的 key（网页 parseEditCommand 的 KEY）。 */
private val EDIT_KEY = Regex("^[A-Za-z0-9_-]{1,64}$")

/** 编辑器现在的编辑状态（网页的 editState 消息）。 */
data class EditBarState(
    val context: EditContext = EditContext.None,
    val marks: Set<EditMark> = emptySet(),
    /** 第一个块的类型（[EditBarMenus.turnInto] 的 key）；表格、图片等没有对应类型时是 null。 */
    val block: String? = null,
    val canIndent: Boolean = false,
    val canOutdent: Boolean = false,
    val canUndo: Boolean = false,
    val canRedo: Boolean = false,
    /** 选区里链接的地址（没有是 null）。 */
    val link: String? = null,
    val textColor: String = EDIT_COLOR_DEFAULT,
    val backgroundColor: String = EDIT_COLOR_DEFAULT,
    /** 选中的块数；[canColor]：选中的块里有能上色的（只在 [EditContext.Blocks] 下有意义）。[canTurnInto]：选中的块 / 光标所在的块里有能换类型的（表格单元格里是 false）。 */
    val count: Int = 0,
    val canTurnInto: Boolean = false,
    val canColor: Boolean = false,
) {
    companion object {
        val None = EditBarState()

        /** 从桥消息读。不认识的 context 整个按 [None]；不认识的格式、颜色丢掉（颜色回到 default）；类型不对的字段用默认值。 */
        fun parse(obj: JsonObject): EditBarState {
            val context = EditContext.of(obj.string("context"))
            if (context == EditContext.None) return None
            return EditBarState(
                context = context,
                marks = (obj["marks"] as? JsonArray).orEmpty().mapNotNull { EditMark.of((it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content) }.toSet(),
                block = obj.string("block")?.takeIf { it.isNotEmpty() },
                canIndent = obj.flag("canIndent"),
                canOutdent = obj.flag("canOutdent"),
                canUndo = obj.flag("canUndo"),
                canRedo = obj.flag("canRedo"),
                link = obj.string("link")?.takeIf { it.isNotBlank() },
                textColor = obj.color("textColor"),
                backgroundColor = obj.color("backgroundColor"),
                count = ((obj["count"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull ?: 0).coerceAtLeast(0),
                canTurnInto = obj.flag("canTurnInto"),
                canColor = obj.flag("canColor"),
            )
        }
    }
}

/** 菜单里的一项。[title]（和 [group]）是网页按当前显示语言译好的。[group] 只有"＋"列表用。 */
/** [aliases] 是网页斜杠菜单的检索词（"todo""toc" 等），"＋"列表搜索时和标题一起看。 */
data class EditMenuItem(val key: String, val title: String, val group: String = "", val aliases: List<String> = emptyList())

/** 编辑栏各菜单的内容（网页的 editMenus 消息）：[insert] 是"＋"能插入的块，[turnInto] 是能转换成的类型，[colors] 是颜色名。 */
data class EditBarMenus(
    val insert: List<EditMenuItem> = emptyList(),
    val turnInto: List<EditMenuItem> = emptyList(),
    val colors: List<EditMenuItem> = emptyList(),
) {
    companion object {
        /** 从桥消息读。key 不合规（发回去网页也不收）、没有标题或 key 重复的项丢掉；颜色只留认识的。 */
        fun parse(obj: JsonObject): EditBarMenus = EditBarMenus(
            insert = obj.items("insert"),
            turnInto = obj.items("turnInto"),
            colors = obj.items("colors").filter { it.key in EDIT_COLORS },
        )

        private fun JsonObject.items(name: String): List<EditMenuItem> = (this[name] as? JsonArray).orEmpty().mapNotNull { element ->
            val item = element as? JsonObject ?: return@mapNotNull null
            val key = item.string("key")?.takeIf { EDIT_KEY.matches(it) } ?: return@mapNotNull null
            val title = item.string("title")?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val aliases = (item["aliases"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }
            EditMenuItem(key, title, item.string("group").orEmpty(), aliases)
        }.distinctBy { it.key }
    }
}

/** "＋"列表按 [query] 筛选（标题、分组或检索词里有这个词，不分大小写和音调符号，和 iOS 相同），再按分组归拢；分组和项都保持网页给的顺序。 */
fun filterInsertItems(items: List<EditMenuItem>, query: String): List<Pair<String, List<EditMenuItem>>> {
    val needle = foldForSearch(query.trim())
    val shown = if (needle.isEmpty()) items else items.filter { item ->
        (listOf(item.title, item.group) + item.aliases).any { foldForSearch(it).contains(needle) }
    }
    return shown.groupBy { it.group }.toList()
}

/** "＋"面板的两栏：插入一个新块，或把光标所在的块转换成别的类型。 */
enum class EditBlockMode {
    Insert, TurnInto;

    /** 选中 [key] 时交给网页的操作。 */
    fun command(key: String): EditCommand = if (this == Insert) EditCommand.Insert(key) else EditCommand.TurnInto(key)
}

/**
 * "＋"面板"转换"一栏的内容：能转换成的类型，不分组（一组，组名是空的）。[query] 不是空白时只留标题或检索词里有它的
 * （检索词借"＋"列表里同一个 key 的那一项的）。一项都没有时是空列表。和 iOS 的 turnIntoGroups 相同。
 */
fun filterTurnIntoItems(menus: EditBarMenus, query: String): List<Pair<String, List<EditMenuItem>>> {
    val aliases = menus.insert.associate { it.key to it.aliases }
    val needle = foldForSearch(query.trim())
    val shown = menus.turnInto.map { it.copy(group = "", aliases = aliases[it.key].orEmpty()) }.filter { item ->
        needle.isEmpty() || (listOf(item.title) + item.aliases).any { foldForSearch(it).contains(needle) }
    }
    return if (shown.isEmpty()) emptyList() else listOf("" to shown)
}

/** "＋"面板里 [mode] 一栏的内容（菜单内容还没到时是空的）。 */
fun blockPanelItems(menus: EditBarMenus?, mode: EditBlockMode, query: String): List<Pair<String, List<EditMenuItem>>> = when {
    menus == null -> emptyList()
    mode == EditBlockMode.Insert -> filterInsertItems(menus.insert, query)
    else -> filterTurnIntoItems(menus, query)
}

private val COMBINING_MARKS = Regex("\\p{Mn}+")

/** 去掉音调符号并转小写（"Équation" → "equation"）。 */
internal fun foldForSearch(text: String): String =
    COMBINING_MARKS.replace(java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFD), "").lowercase()

/** 选中的块的操作（`blocks` 的 op）。 */
enum class EditBlocksOp(val key: String) { MoveUp("moveUp"), MoveDown("moveDown"), Duplicate("duplicate"), Delete("delete"), Clear("clear") }

/** 编辑栏的操作（App → 网页，`window.notefableEmbed.edit(command)`；网页 EditCommand）。 */
sealed interface EditCommand {
    data class Mark(val mark: EditMark) : EditCommand
    data class TurnInto(val key: String) : EditCommand
    data object Indent : EditCommand
    data object Outdent : EditCommand
    data object Undo : EditCommand
    data object Redo : EditCommand
    /** 要菜单内容，网页回复 editMenus。 */
    data object Menus : EditCommand
    data class Insert(val key: String) : EditCommand
    /** [url] 为空是去掉链接。 */
    data class Link(val url: String) : EditCommand
    /** [background] 为 false 是文字色。[color] 是 [EDIT_COLORS] 里的名字，default 是去掉。 */
    data class Color(val background: Boolean, val color: String) : EditCommand
    data object Math : EditCommand
    data object AskAi : EditCommand
    data object SelectBlock : EditCommand
    data class Blocks(val op: EditBlocksOp) : EditCommand
    /** 让网页里聚焦的元素失焦（收起键盘）。 */
    data object Blur : EditCommand

    /** 网页认的那份 JSON（parseEditCommand）；网页不会收的值（key 不合规、颜色不认识、地址太长）返回 null，不发。 */
    fun toJson(): String? {
        fun json(action: String, vararg fields: Pair<String, String>) =
            JsonObject(buildMap { put("action", JsonPrimitive(action)); fields.forEach { (name, value) -> put(name, JsonPrimitive(value)) } }).toString()
        return when (this) {
            is Mark -> json("mark", "mark" to mark.key)
            is TurnInto -> if (EDIT_KEY.matches(key)) json("turnInto", "key" to key) else null
            Indent -> json("indent")
            Outdent -> json("outdent")
            Undo -> json("undo")
            Redo -> json("redo")
            Menus -> json("menus")
            is Insert -> if (EDIT_KEY.matches(key)) json("insert", "key" to key) else null
            is Link -> url.trim().takeIf { it.length <= EDIT_LINK_MAX }?.let { json("link", "url" to it) }
            is Color -> if (color in EDIT_COLORS) json("color", "kind" to if (background) "background" else "text", "color" to color) else null
            Math -> json("math")
            AskAi -> json("askAi")
            SelectBlock -> json("selectBlock")
            is Blocks -> json("blocks", "op" to op.key)
            Blur -> json("blur")
        }
    }
}

/** 编辑栏里的按钮。 */
enum class EditBarAction {
    Insert, TurnInto, AskAi, Bold, Italic, Underline, Strike, Code, Link, Color, Math,
    Outdent, Indent, SelectBlock, Undo, Redo, MoveUp, MoveDown, Duplicate, Delete,
}

/** 栏里的一个按钮：[enabled] 为 false 置灰，[active] 高亮（生效的格式、已有链接、已上色），[labeled] 是图标后面带文字（Ask NoteFable）。 */
data class EditBarItem(val action: EditBarAction, val enabled: Boolean = true, val active: Boolean = false, val labeled: Boolean = false)

/** 行尾固定的按钮：收起键盘，或 Done（取消块选择）。 */
enum class EditBarTrailing { HideKeyboard, Done }

/** 一种状态下编辑栏的内容：[groups] 是滚动区里从行首起的各组（组之间画分隔线），[trailing] 是行尾固定的按钮。 */
data class EditBarLayout(val groups: List<List<EditBarItem>>, val trailing: EditBarTrailing)

/** [state] 下编辑栏放什么（notes-flow.md "编辑栏的内容"的那张表，和 iOS 相同）；不显示编辑栏（[EditContext.None]）时是 null。 */
fun editBarLayout(state: EditBarState): EditBarLayout? {
    fun item(action: EditBarAction, enabled: Boolean = true, active: Boolean = false) = EditBarItem(action, enabled, active)
    val marks = listOf(
        item(EditBarAction.Bold, active = EditMark.Bold in state.marks),
        item(EditBarAction.Italic, active = EditMark.Italic in state.marks),
        item(EditBarAction.Underline, active = EditMark.Underline in state.marks),
        item(EditBarAction.Strike, active = EditMark.Strike in state.marks),
        item(EditBarAction.Code, active = EditMark.Code in state.marks),
    )
    val colored = state.textColor != EDIT_COLOR_DEFAULT || state.backgroundColor != EDIT_COLOR_DEFAULT
    val inline = listOf(item(EditBarAction.Link, active = state.link != null), item(EditBarAction.Color, active = colored), item(EditBarAction.Math))
    val history = listOf(item(EditBarAction.Undo, enabled = state.canUndo), item(EditBarAction.Redo, enabled = state.canRedo))
    val askLabeled = EditBarItem(EditBarAction.AskAi, labeled = true)
    return when (state.context) {
        EditContext.None -> null
        // 标题、图片时编辑栏也有 AI 入口：网页右下角的 AI 按钮在编辑栏显示着时总是藏起来。
        EditContext.Title -> EditBarLayout(listOf(listOf(askLabeled)), EditBarTrailing.HideKeyboard)
        EditContext.Caret -> EditBarLayout(
            listOf(
                // 光标下没有"类型"按钮：转换类型在"＋"面板的"转换"一栏里。
                listOf(item(EditBarAction.Insert), item(EditBarAction.AskAi)),
                marks,
                inline,
                listOf(item(EditBarAction.Outdent, enabled = state.canOutdent), item(EditBarAction.Indent, enabled = state.canIndent)),
                listOf(item(EditBarAction.SelectBlock)),
                history,
            ),
            EditBarTrailing.HideKeyboard,
        )
        EditContext.Text -> EditBarLayout(listOf(listOf(askLabeled), marks, inline, listOf(item(EditBarAction.TurnInto, enabled = state.canTurnInto)), history), EditBarTrailing.HideKeyboard)
        EditContext.Blocks -> EditBarLayout(
            listOf(
                listOf(askLabeled),
                listOf(item(EditBarAction.MoveUp), item(EditBarAction.MoveDown)),
                listOf(item(EditBarAction.TurnInto, enabled = state.canTurnInto), item(EditBarAction.Color, enabled = state.canColor, active = colored)),
                listOf(item(EditBarAction.Duplicate), item(EditBarAction.Delete)),
                history,
            ),
            EditBarTrailing.Done,
        )
        EditContext.Media -> EditBarLayout(listOf(listOf(item(EditBarAction.SelectBlock), item(EditBarAction.AskAi)), history), EditBarTrailing.HideKeyboard)
    }
}

/** 按钮对应的直接操作；要先开菜单 / 列表 / 对话框的（＋、类型、链接、颜色）是 null。 */
fun EditBarAction.command(): EditCommand? = when (this) {
    EditBarAction.Insert, EditBarAction.TurnInto, EditBarAction.Link, EditBarAction.Color -> null
    EditBarAction.AskAi -> EditCommand.AskAi
    EditBarAction.Bold -> EditCommand.Mark(EditMark.Bold)
    EditBarAction.Italic -> EditCommand.Mark(EditMark.Italic)
    EditBarAction.Underline -> EditCommand.Mark(EditMark.Underline)
    EditBarAction.Strike -> EditCommand.Mark(EditMark.Strike)
    EditBarAction.Code -> EditCommand.Mark(EditMark.Code)
    EditBarAction.Math -> EditCommand.Math
    EditBarAction.Outdent -> EditCommand.Outdent
    EditBarAction.Indent -> EditCommand.Indent
    EditBarAction.SelectBlock -> EditCommand.SelectBlock
    EditBarAction.Undo -> EditCommand.Undo
    EditBarAction.Redo -> EditCommand.Redo
    EditBarAction.MoveUp -> EditCommand.Blocks(EditBlocksOp.MoveUp)
    EditBarAction.MoveDown -> EditCommand.Blocks(EditBlocksOp.MoveDown)
    EditBarAction.Duplicate -> EditCommand.Blocks(EditBlocksOp.Duplicate)
    EditBarAction.Delete -> EditCommand.Blocks(EditBlocksOp.Delete)
}

// 只认对应的 JSON 类型（字符串的 "true" 不算布尔值，数字不算字符串）。
private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonObject.flag(key: String): Boolean = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull == true
private fun JsonObject.color(key: String): String = string(key)?.takeIf { it in EDIT_COLORS } ?: EDIT_COLOR_DEFAULT
