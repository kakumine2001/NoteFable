package com.kakumine.notefable.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 笔记的原生编辑栏：桥消息的解析、操作的 JSON（网页 src/lib/note-edit-bridge.ts 的 parseEditCommand）和各状态下栏里的内容。 */
class NoteEditBarTest {
    private fun state(json: String) = (EmbedMessage.parse(json) as EmbedMessage.EditState).state

    @Test
    fun `editState carries what the web sends`() {
        val state = state(
            """{"type":"editState","context":"text","marks":["bold","code"],"block":"heading2","canIndent":true,"canOutdent":false,""" +
                """"canUndo":true,"canRedo":false,"link":"https://example.com/","textColor":"red","backgroundColor":"yellow","count":0,"canTurnInto":false,"canColor":false}""",
        )
        assertEquals(
            EditBarState(
                context = EditContext.Text, marks = setOf(EditMark.Bold, EditMark.Code), block = "heading2", canIndent = true, canUndo = true,
                link = "https://example.com/", textColor = "red", backgroundColor = "yellow",
            ),
            state,
        )
        val blocks = state("""{"type":"editState","context":"blocks","marks":[],"block":null,"link":null,"count":3,"canTurnInto":true,"canColor":true,"canUndo":true}""")
        assertEquals(EditBarState(context = EditContext.Blocks, count = 3, canTurnInto = true, canColor = true, canUndo = true), blocks)
    }

    @Test
    fun `editState tolerates values this version does not know`() {
        // 不认识的 context：不显示编辑栏，别的字段也不留。
        assertEquals(EditBarState.None, state("""{"type":"editState","context":"table","marks":["bold"],"canUndo":true}"""))
        assertEquals(EditBarState.None, state("""{"type":"editState"}"""))
        assertEquals(EditBarState.None, state("""{"type":"editState","context":5}"""))
        // 不认识的格式和颜色丢掉；类型不对的字段用默认值。
        val state = state(
            """{"type":"editState","context":"caret","marks":["bold","sparkle",3,null],"block":7,"canIndent":"true","canUndo":1,""" +
                """"link":"  ","textColor":"teal","backgroundColor":null,"count":-2,"future":{"x":1}}""",
        )
        assertEquals(EditBarState(context = EditContext.Caret, marks = setOf(EditMark.Bold)), state)
        assertEquals(EditBarState(context = EditContext.Media), state("""{"type":"editState","context":"media","marks":"bold"}"""))
    }

    @Test
    fun `editMenus keeps only the items the web would take back`() {
        val menus = (
            EmbedMessage.parse(
                """{"type":"editMenus","insert":[{"key":"heading","title":"Heading 1","group":"Headings"},{"key":"bad key","title":"X","group":"G"},""" +
                    """{"key":"table","title":"Table"},{"key":"nameless","title":" "},"junk"],""" +
                    """"turnInto":[{"key":"paragraph","title":"Text"},{"title":"No key"}],""" +
                    """"colors":[{"key":"default","title":"Default"},{"key":"red","title":"Red"},{"key":"teal","title":"Teal"}]}""",
            ) as EmbedMessage.EditMenus
            ).menus
        assertEquals(listOf(EditMenuItem("heading", "Heading 1", "Headings"), EditMenuItem("table", "Table", "")), menus.insert)
        assertEquals(listOf(EditMenuItem("paragraph", "Text")), menus.turnInto)
        assertEquals(listOf("default", "red"), menus.colors.map { it.key })
        assertEquals(EditBarMenus(), (EmbedMessage.parse("""{"type":"editMenus","insert":"x"}""") as EmbedMessage.EditMenus).menus)
    }

    @Test
    fun `commands are the JSON the web parses`() {
        assertEquals("""{"action":"mark","mark":"strike"}""", EditCommand.Mark(EditMark.Strike).toJson())
        assertEquals("""{"action":"turnInto","key":"heading2"}""", EditCommand.TurnInto("heading2").toJson())
        assertEquals("""{"action":"insert","key":"toggle_list-1"}""", EditCommand.Insert("toggle_list-1").toJson())
        assertEquals("""{"action":"link","url":"example.com/a?b=\"c\""}""", EditCommand.Link("  example.com/a?b=\"c\" ").toJson())
        assertEquals("""{"action":"link","url":""}""", EditCommand.Link("").toJson())
        assertEquals("""{"action":"color","kind":"text","color":"red"}""", EditCommand.Color(background = false, color = "red").toJson())
        assertEquals("""{"action":"color","kind":"background","color":"default"}""", EditCommand.Color(background = true, color = "default").toJson())
        assertEquals("""{"action":"blocks","op":"moveUp"}""", EditCommand.Blocks(EditBlocksOp.MoveUp).toJson())
        assertEquals(
            listOf("moveUp", "moveDown", "duplicate", "delete", "clear"),
            EditBlocksOp.entries.map { it.key },
        )
        val simple = mapOf(
            EditCommand.Indent to "indent", EditCommand.Outdent to "outdent", EditCommand.Undo to "undo", EditCommand.Redo to "redo",
            EditCommand.Menus to "menus", EditCommand.Math to "math", EditCommand.AskAi to "askAi", EditCommand.SelectBlock to "selectBlock", EditCommand.Blur to "blur",
        )
        simple.forEach { (command, action) -> assertEquals("""{"action":"$action"}""", command.toJson()) }
        assertEquals(listOf("bold", "italic", "underline", "strike", "code"), EditMark.entries.map { it.key })
    }

    @Test
    fun `values the web would reject are never sent`() {
        // 网页的 KEY 是 /^[A-Za-z0-9_-]{1,64}$/。
        for (bad in listOf("", " ", "a b", "x'y", "\"});alert(1);({\"", "日本", "a".repeat(65))) {
            assertNull(bad, EditCommand.TurnInto(bad).toJson())
            assertNull(bad, EditCommand.Insert(bad).toJson())
        }
        assertEquals("""{"action":"insert","key":"${"a".repeat(64)}"}""", EditCommand.Insert("a".repeat(64)).toJson())
        assertNull(EditCommand.Color(background = false, color = "teal").toJson())
        // 链接最长 2000 个字符（EDIT_LINK_MAX）。
        assertNull(EditCommand.Link("a".repeat(EDIT_LINK_MAX + 1)).toJson())
        assertEquals(EDIT_LINK_MAX, 2000)
        assertTrue(EditCommand.Link("a".repeat(EDIT_LINK_MAX)).toJson() != null)
    }

    private fun actions(state: EditBarState) = editBarLayout(state)!!.groups.map { group -> group.map { it.action } }

    @Test
    fun `the bar holds what the contract lists for each context`() {
        assertNull(editBarLayout(EditBarState.None))

        val title = editBarLayout(EditBarState(context = EditContext.Title))!!
        assertEquals(listOf(listOf(EditBarItem(EditBarAction.AskAi, labeled = true))), title.groups)
        assertEquals(EditBarTrailing.HideKeyboard, title.trailing)

        assertEquals(
            listOf(
                // 光标下没有"类型"按钮：转换类型在"＋"面板的"转换"一栏里。
                listOf(EditBarAction.Insert, EditBarAction.AskAi),
                listOf(EditBarAction.Bold, EditBarAction.Italic, EditBarAction.Underline, EditBarAction.Strike, EditBarAction.Code),
                listOf(EditBarAction.Link, EditBarAction.Color, EditBarAction.Math),
                listOf(EditBarAction.Outdent, EditBarAction.Indent),
                listOf(EditBarAction.SelectBlock),
                listOf(EditBarAction.Undo, EditBarAction.Redo),
            ),
            actions(EditBarState(context = EditContext.Caret)),
        )
        assertEquals(EditBarTrailing.HideKeyboard, editBarLayout(EditBarState(context = EditContext.Caret))!!.trailing)

        assertEquals(
            listOf(
                listOf(EditBarAction.AskAi),
                listOf(EditBarAction.Bold, EditBarAction.Italic, EditBarAction.Underline, EditBarAction.Strike, EditBarAction.Code),
                listOf(EditBarAction.Link, EditBarAction.Color, EditBarAction.Math),
                listOf(EditBarAction.TurnInto),
                listOf(EditBarAction.Undo, EditBarAction.Redo),
            ),
            actions(EditBarState(context = EditContext.Text)),
        )
        assertEquals(EditBarTrailing.HideKeyboard, editBarLayout(EditBarState(context = EditContext.Text))!!.trailing)

        assertEquals(
            listOf(
                listOf(EditBarAction.AskAi),
                listOf(EditBarAction.MoveUp, EditBarAction.MoveDown),
                listOf(EditBarAction.TurnInto, EditBarAction.Color),
                listOf(EditBarAction.Duplicate, EditBarAction.Delete),
                listOf(EditBarAction.Undo, EditBarAction.Redo),
            ),
            actions(EditBarState(context = EditContext.Blocks)),
        )
        assertEquals(EditBarTrailing.Done, editBarLayout(EditBarState(context = EditContext.Blocks))!!.trailing)

        assertEquals(
            listOf(listOf(EditBarAction.SelectBlock, EditBarAction.AskAi), listOf(EditBarAction.Undo, EditBarAction.Redo)),
            actions(EditBarState(context = EditContext.Media)),
        )
        assertEquals(EditBarTrailing.HideKeyboard, editBarLayout(EditBarState(context = EditContext.Media))!!.trailing)
    }

    private fun item(state: EditBarState, action: EditBarAction) = editBarLayout(state)!!.groups.flatten().single { it.action == action }

    @Test
    fun `active formats light up and impossible actions are disabled`() {
        val plain = EditBarState(context = EditContext.Caret)
        for (action in listOf(EditBarAction.Indent, EditBarAction.Outdent, EditBarAction.Undo, EditBarAction.Redo)) assertFalse(item(plain, action).enabled)
        for (action in listOf(EditBarAction.Bold, EditBarAction.Link, EditBarAction.Color)) assertFalse(item(plain, action).active)
        // 选中文字：类型按 canTurnInto（表格单元格里不能换）。
        assertFalse(item(plain.copy(context = EditContext.Text), EditBarAction.TurnInto).enabled)
        assertTrue(item(plain.copy(context = EditContext.Text, canTurnInto = true), EditBarAction.TurnInto).enabled)
        // 只有光标时 AI 是图标；选中文字 / 块时带文字。
        assertFalse(item(plain, EditBarAction.AskAi).labeled)
        assertTrue(item(plain.copy(context = EditContext.Text), EditBarAction.AskAi).labeled)
        assertTrue(item(plain.copy(context = EditContext.Blocks), EditBarAction.AskAi).labeled)

        val rich = plain.copy(
            marks = setOf(EditMark.Bold, EditMark.Strike), canIndent = true, canOutdent = true, canUndo = true, canRedo = true,
            link = "https://example.com/", backgroundColor = "blue",
        )
        assertTrue(item(rich, EditBarAction.Bold).active)
        assertTrue(item(rich, EditBarAction.Strike).active)
        assertFalse(item(rich, EditBarAction.Italic).active)
        assertTrue(item(rich, EditBarAction.Link).active)
        assertTrue(item(rich, EditBarAction.Color).active)
        for (action in listOf(EditBarAction.Indent, EditBarAction.Outdent, EditBarAction.Undo, EditBarAction.Redo)) assertTrue(item(rich, action).enabled)

        // 块选择：类型 / 颜色按 canTurnInto / canColor。
        val blocks = EditBarState(context = EditContext.Blocks, count = 2)
        assertFalse(item(blocks, EditBarAction.TurnInto).enabled)
        assertFalse(item(blocks, EditBarAction.Color).enabled)
        assertTrue(item(blocks.copy(canTurnInto = true), EditBarAction.TurnInto).enabled)
        assertTrue(item(blocks.copy(canColor = true, textColor = "red"), EditBarAction.Color).let { it.enabled && it.active })
        assertTrue(item(blocks, EditBarAction.Delete).enabled)
    }

    @Test
    fun `buttons map to their commands`() {
        assertEquals(EditCommand.Mark(EditMark.Underline), EditBarAction.Underline.command())
        assertEquals(EditCommand.Blocks(EditBlocksOp.Duplicate), EditBarAction.Duplicate.command())
        assertEquals(EditCommand.SelectBlock, EditBarAction.SelectBlock.command())
        // 这四个先开菜单 / 列表 / 对话框。
        for (action in listOf(EditBarAction.Insert, EditBarAction.TurnInto, EditBarAction.Link, EditBarAction.Color)) assertNull(action.command())
        for (action in EditBarAction.entries - setOf(EditBarAction.Insert, EditBarAction.TurnInto, EditBarAction.Link, EditBarAction.Color)) {
            assertTrue(action.name, action.command()?.toJson() != null)
        }
    }

    @Test
    fun `the insert list filters by title or group and keeps the web's order`() {
        val items = listOf(
            EditMenuItem("heading", "Heading 1", "Headings"),
            EditMenuItem("paragraph", "Paragraph", "Basic blocks"),
            EditMenuItem("heading_2", "Heading 2", "Headings"),
            EditMenuItem("image", "Image", "Media"),
        )
        assertEquals(
            listOf("Headings" to listOf(items[0], items[2]), "Basic blocks" to listOf(items[1]), "Media" to listOf(items[3])),
            filterInsertItems(items, "  "),
        )
        assertEquals(listOf("Headings" to listOf(items[0], items[2])), filterInsertItems(items, "HEAD"))
        assertEquals(listOf("Media" to listOf(items[3])), filterInsertItems(items, "media"))
        assertEquals(emptyList<Pair<String, List<EditMenuItem>>>(), filterInsertItems(items, "zzz"))
    }

    @Test
    fun `the insert list searches the slash menu aliases and ignores accents`() {
        val menus = (
            EmbedMessage.parse(
                """{"type":"editMenus","insert":[{"key":"check_list","title":"To-do list","group":"Basic blocks","aliases":["todo","チェック",3]},""" +
                    """{"key":"math_block","title":"Équation en bloc","group":"Blocs de base"}]}""",
            ) as EmbedMessage.EditMenus
            ).menus
        assertEquals(listOf(listOf("todo", "チェック"), emptyList()), menus.insert.map { it.aliases })
        assertEquals(listOf("check_list"), filterInsertItems(menus.insert, "TODO").flatMap { it.second }.map { it.key })
        assertEquals(listOf("math_block"), filterInsertItems(menus.insert, "equation").flatMap { it.second }.map { it.key })
    }

    @Test
    fun `the turn-into tab of the block panel lists the types in one unnamed group`() {
        val menus = EditBarMenus(
            insert = listOf(
                EditMenuItem("check_list", "To-do list", "Basic blocks", listOf("todo", "チェック")),
                EditMenuItem("table", "Table", "Advanced"),
            ),
            turnInto = listOf(EditMenuItem("paragraph", "Text"), EditMenuItem("check_list", "To-do list"), EditMenuItem("callout", "Évidence")),
        )
        fun keys(query: String) = filterTurnIntoItems(menus, query).flatMap { it.second }.map { it.key }
        // 不分组：一组，组名是空的，顺序和网页给的一样。
        assertEquals(listOf(""), filterTurnIntoItems(menus, "").map { it.first })
        assertEquals(listOf("paragraph", "check_list", "callout"), keys(" "))
        // 标题和借来的检索词都能搜，不分大小写和音调符号。
        assertEquals(listOf("check_list"), keys("TODO"))
        assertEquals(listOf("callout"), keys("evid"))
        assertEquals(listOf("paragraph"), keys("tex"))
        // 只在"＋"列表里的块不在这一栏。
        assertEquals(emptyList<String>(), keys("table"))
        assertEquals(emptyList<Pair<String, List<EditMenuItem>>>(), filterTurnIntoItems(EditBarMenus(), ""))
        // 两栏各自的内容和选中时发的操作；菜单内容还没到时是空的。
        assertEquals(filterInsertItems(menus.insert, ""), blockPanelItems(menus, EditBlockMode.Insert, ""))
        assertEquals(filterTurnIntoItems(menus, "todo"), blockPanelItems(menus, EditBlockMode.TurnInto, "todo"))
        assertEquals(emptyList<Pair<String, List<EditMenuItem>>>(), blockPanelItems(null, EditBlockMode.Insert, ""))
        assertEquals(EditCommand.Insert("table"), EditBlockMode.Insert.command("table"))
        assertEquals(EditCommand.TurnInto("callout"), EditBlockMode.TurnInto.command("callout"))
    }
}
