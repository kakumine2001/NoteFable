import Foundation
import XCTest
@testable import NoteFableCore

/// 原生编辑栏的约定（Core/Notes/NoteEditBarLogic.swift；网页 src/lib/note-edit-bridge.ts）：状态和菜单的读取、交给网页的操作、
/// 编辑栏上放什么，以及 ViewModel 收状态 / 要菜单的规则。
final class NoteEditBarTests: XCTestCase {
    private func state(_ json: String) -> EditBarState? {
        guard case .editState(let state)? = EmbedMessage.parse(json) else { return nil }
        return state
    }

    private func actions(_ layout: EditBarLayout?) -> [[EditBarAction]] {
        (layout?.groups ?? []).map { $0.items.map(\.action) }
    }

    private func item(_ layout: EditBarLayout?, _ action: EditBarAction) -> EditBarItem? {
        layout?.groups.flatMap(\.items).first { $0.action == action }
    }

    private let menus = EditBarMenus(
        insert: [.init(key: "table", title: "Table", group: "Advanced")],
        turnInto: [.init(key: "paragraph", title: "Text")],
        colors: [.init(color: .default, title: "Default"), .init(color: .red, title: "Red")]
    )

    // ---- 状态 ----

    func testParsesTheEditStateMessage() {
        let parsed = state("""
        {"type":"editState","context":"text","marks":["bold","code"],"block":"heading_2","canIndent":true,"canOutdent":false,
        "canUndo":true,"canRedo":false,"link":"https://example.com/a","textColor":"red","backgroundColor":"yellow",
        "count":0,"canTurnInto":false,"canColor":false}
        """)
        var expected = EditBarState()
        expected.context = .text
        expected.marks = [.bold, .code]
        expected.block = "heading_2"
        expected.canIndent = true
        expected.canUndo = true
        expected.link = "https://example.com/a"
        expected.textColor = .red
        expected.backgroundColor = .yellow
        XCTAssertEqual(parsed, expected)
        XCTAssertEqual(parsed?.isShown, true)
    }

    func testParsesTheBlocksContext() {
        let parsed = state(#"{"type":"editState","context":"blocks","marks":[],"block":null,"count":3,"canTurnInto":true,"canColor":true}"#)
        XCTAssertEqual(parsed?.context, .blocks)
        XCTAssertEqual(parsed?.count, 3)
        XCTAssertNil(parsed?.block)
        XCTAssertEqual(parsed?.canTurnInto, true)
        XCTAssertEqual(parsed?.canColor, true)
    }

    func testUnknownValuesFallBackInsteadOfDroppingTheMessage() {
        // 不认识的 context：当作 none（其它字段不看）。
        XCTAssertEqual(state(#"{"type":"editState","context":"table","marks":["bold"],"canUndo":true}"#), EditBarState.none)
        XCTAssertEqual(state(#"{"type":"editState"}"#), EditBarState.none)
        XCTAssertEqual(state(#"{"type":"editState","context":7}"#), EditBarState.none)
        // 不认识的格式丢掉，不认识的颜色当作 default，类型不对的字段按默认值。
        let parsed = state("""
        {"type":"editState","context":"caret","marks":["bold","sparkle",3,"italic"],"block":"not a key!","link":"",
        "textColor":"teal","backgroundColor":5,"canIndent":"yes","count":-2}
        """)
        XCTAssertEqual(parsed?.context, .caret)
        XCTAssertEqual(parsed?.marks, [.bold, .italic])
        XCTAssertNil(parsed?.block)
        XCTAssertNil(parsed?.link)
        XCTAssertEqual(parsed?.textColor, .default)
        XCTAssertEqual(parsed?.backgroundColor, .default)
        XCTAssertEqual(parsed?.canIndent, false)
        XCTAssertEqual(parsed?.count, 0)
    }

    // ---- 菜单 ----

    func testParsesTheEditMenusMessage() {
        let message = EmbedMessage.parse("""
        {"type":"editMenus",
        "insert":[{"key":"heading","title":"Heading 1","group":"Basic blocks"},{"key":"table","title":"Table","group":"Advanced"},
                  {"key":"bad key","title":"Bad","group":"x"},{"key":"empty","title":"","group":"x"},{"key":"heading","title":"Again","group":"x"},7],
        "turnInto":[{"key":"paragraph","title":"Text"},{"title":"No key"}],
        "colors":[{"key":"default","title":"Default"},{"key":"teal","title":"Teal"},{"key":"red","title":"Red"}]}
        """)
        guard case .editMenus(let menus)? = message else { return XCTFail("editMenus was not parsed") }
        XCTAssertEqual(menus.insert, [
            .init(key: "heading", title: "Heading 1", group: "Basic blocks"),
            .init(key: "table", title: "Table", group: "Advanced"),
        ])
        XCTAssertEqual(menus.turnInto, [.init(key: "paragraph", title: "Text")])
        XCTAssertEqual(menus.colors, [.init(color: .default, title: "Default"), .init(color: .red, title: "Red")])
        // 字段缺了也不丢消息：得到空的菜单。
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"editMenus"}"#), .editMenus(EditBarMenus()))
    }

    func testInsertGroupsKeepTheOrderAndFilterByTitleOrGroup() {
        let menus = EditBarMenus(insert: [
            .init(key: "paragraph", title: "Text", group: "Basic blocks"),
            .init(key: "table", title: "Table", group: "Advanced"),
            .init(key: "heading", title: "Heading 1", group: "Basic blocks"),
            .init(key: "image", title: "Image", group: "Média"),
        ])
        XCTAssertEqual(menus.insertGroups().map(\.title), ["Basic blocks", "Advanced", "Média"])
        XCTAssertEqual(menus.insertGroups().first?.items.map(\.key), ["paragraph", "heading"])
        XCTAssertEqual(menus.insertGroups(matching: "  ").count, 3)
        XCTAssertEqual(menus.insertGroups(matching: "TAB").flatMap(\.items).map(\.key), ["table"])
        // 组名也能找到；不分音调符号。
        XCTAssertEqual(menus.insertGroups(matching: "basic").flatMap(\.items).map(\.key), ["paragraph", "heading"])
        XCTAssertEqual(menus.insertGroups(matching: "media").flatMap(\.items).map(\.key), ["image"])
        XCTAssertTrue(menus.insertGroups(matching: "zzz").isEmpty)
    }

    func testTurnIntoGroupsForTheBlockPanel() {
        let menus = EditBarMenus(
            insert: [
                .init(key: "check_list", title: "To-do list", group: "Basic blocks", aliases: ["todo", "チェック"]),
                .init(key: "table", title: "Table", group: "Advanced"),
            ],
            turnInto: [
                .init(key: "paragraph", title: "Text"),
                .init(key: "check_list", title: "To-do list"),
                .init(key: "callout", title: "Évidence"),
            ]
        )
        // 不分组：一组，组名是空的，顺序和网页给的一样。
        XCTAssertEqual(menus.turnIntoGroups().map(\.title), [""])
        XCTAssertEqual(menus.turnIntoGroups().first?.items.map(\.key), ["paragraph", "check_list", "callout"])
        XCTAssertEqual(menus.turnIntoGroups(matching: " ").first?.items.count, 3)
        // 标题和借来的检索词都能搜，不分大小写和音调符号。
        XCTAssertEqual(menus.turnIntoGroups(matching: "TODO").flatMap(\.items).map(\.key), ["check_list"])
        XCTAssertEqual(menus.turnIntoGroups(matching: "evid").flatMap(\.items).map(\.key), ["callout"])
        XCTAssertEqual(menus.turnIntoGroups(matching: "tex").flatMap(\.items).map(\.key), ["paragraph"])
        // 只在“＋”列表里的块不在这一栏。
        XCTAssertTrue(menus.turnIntoGroups(matching: "table").isEmpty)
        XCTAssertTrue(EditBarMenus().turnIntoGroups().isEmpty)
        // 两栏各自的内容和选中时发的操作。
        XCTAssertEqual(menus.blockGroups(.insert), menus.insertGroups())
        XCTAssertEqual(menus.blockGroups(.turnInto, matching: "todo"), menus.turnIntoGroups(matching: "todo"))
        XCTAssertEqual(EditBarBlockMode.insert.command(key: "table"), .insert(key: "table"))
        XCTAssertEqual(EditBarBlockMode.turnInto.command(key: "callout"), .turnInto(key: "callout"))
    }

    func testNoneStateKeepsTheFocusedInputFlagOnly() {
        guard case .editState(let state)? = EmbedMessage.parse(#"{"type":"editState","context":"none","focusedInput":true,"marks":["bold"],"count":3}"#)
        else { return XCTFail("editState was not parsed") }
        XCTAssertFalse(state.isShown)
        XCTAssertTrue(state.focusedInput)
        // 其余字段在 none 下不用。
        XCTAssertEqual(state.marks, [])
        XCTAssertEqual(state.count, 0)
        guard case .editState(let plain)? = EmbedMessage.parse(#"{"type":"editState","context":"none"}"#)
        else { return XCTFail("editState was not parsed") }
        XCTAssertEqual(plain, .none)
    }

    func testInsertItemsCarryTheSlashMenuAliasesForSearch() {
        let message = EmbedMessage.parse(#"""
        {"type":"editMenus","insert":[{"key":"check_list","title":"To-do list","group":"Basic blocks","aliases":["todo","チェック",3]},
        {"key":"math_block","title":"Équation en bloc","group":"Blocs de base"}]}
        """#)
        guard case .editMenus(let menus)? = message else { return XCTFail("editMenus was not parsed") }
        // 不是字符串的检索词丢掉；没有 aliases 时是空的。
        XCTAssertEqual(menus.insert.map(\.aliases), [["todo", "チェック"], []])
        XCTAssertEqual(menus.insertGroups(matching: "TODO").flatMap(\.items).map(\.key), ["check_list"])
        XCTAssertEqual(menus.insertGroups(matching: "equation").flatMap(\.items).map(\.key), ["math_block"])
    }

    // ---- 操作 ----

    func testCommandsEncodeToTheShapesTheWebParses() {
        XCTAssertEqual(EditBarCommand.mark(.strike).json, #"{"action":"mark","mark":"strike"}"#)
        XCTAssertEqual(EditBarCommand.turnInto(key: "heading_2").json, #"{"action":"turnInto","key":"heading_2"}"#)
        XCTAssertEqual(EditBarCommand.insert(key: "check_list").json, #"{"action":"insert","key":"check_list"}"#)
        XCTAssertEqual(EditBarCommand.indent.json, #"{"action":"indent"}"#)
        XCTAssertEqual(EditBarCommand.outdent.json, #"{"action":"outdent"}"#)
        XCTAssertEqual(EditBarCommand.undo.json, #"{"action":"undo"}"#)
        XCTAssertEqual(EditBarCommand.redo.json, #"{"action":"redo"}"#)
        XCTAssertEqual(EditBarCommand.menus.json, #"{"action":"menus"}"#)
        XCTAssertEqual(EditBarCommand.math.json, #"{"action":"math"}"#)
        XCTAssertEqual(EditBarCommand.askAi.json, #"{"action":"askAi"}"#)
        XCTAssertEqual(EditBarCommand.selectBlock.json, #"{"action":"selectBlock"}"#)
        XCTAssertEqual(EditBarCommand.blur.json, #"{"action":"blur"}"#)
        XCTAssertEqual(EditBarCommand.blocks(.moveUp).json, #"{"action":"blocks","op":"moveUp"}"#)
        XCTAssertEqual(EditBarCommand.blocks(.clear).json, #"{"action":"blocks","op":"clear"}"#)
        XCTAssertEqual(
            EditBarCommand.color(kind: .background, color: .default).json,
            #"{"action":"color","kind":"background","color":"default"}"#
        )
        XCTAssertEqual(EditBarCommand.link(url: "  example.com/a\"b ").json, #"{"action":"link","url":"example.com/a\"b"}"#)
        XCTAssertEqual(EditBarCommand.link(url: "").json, #"{"action":"link","url":""}"#)
    }

    func testCommandsTheWebWouldRejectAreNotSent() {
        XCTAssertNil(EditBarCommand.insert(key: "").json)
        XCTAssertNil(EditBarCommand.insert(key: "a b").json)
        XCTAssertNil(EditBarCommand.turnInto(key: "标题").json)
        XCTAssertNil(EditBarCommand.turnInto(key: String(repeating: "a", count: 65)).json)
        XCTAssertNotNil(EditBarCommand.turnInto(key: String(repeating: "a", count: 64)).json)
        XCTAssertNotNil(EditBarCommand.link(url: String(repeating: "a", count: 2000)).json)
        XCTAssertNil(EditBarCommand.link(url: String(repeating: "a", count: 2001)).json)
        // 按 UTF-16 单位算（网页是 JS 字符串长度）：一个表情 2 个单位。
        XCTAssertNil(EditBarCommand.link(url: String(repeating: "😀", count: 1001)).json)
        XCTAssertNil(NoteEmbedScripts.edit(.insert(key: "a b")))
    }

    func testScriptsCallTheEmbedApiOnlyWhenItExists() {
        XCTAssertEqual(
            NoteEmbedScripts.edit(.mark(.bold)),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit({"action":"mark","mark":"bold"})===true;return false})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.editBar(height: 60),
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.editBar==='function')e.editBar(60)})()"
        )
        XCTAssertTrue(NoteEmbedScripts.editBar(height: -5).contains("e.editBar(0)"))
        XCTAssertTrue(NoteEmbedScripts.editBar(height: 9000).contains("e.editBar(400)"))
        // 链接里的 </script>、换行不会断开脚本。
        let script = NoteEmbedScripts.edit(.link(url: "a</script>\u{2028}b"))
        XCTAssertEqual(script?.contains("</script>"), false)
        XCTAssertEqual(script?.contains("\u{2028}"), false)
    }

    func testTheBootstrapDeclaresTheEditBar() {
        XCTAssertTrue(NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en").contains("canShowEditBar:function(){return true}"))
    }

    // ---- 编辑栏上放什么（docs/architecture/notes-flow.md 的表） ----

    func testNoBarWithoutACursorOrSelection() {
        XCTAssertNil(EditBarLayout.make(.none, menus: menus))
        XCTAssertEqual(EditBarMetrics.coveredHeight(shown: false), 0)
        XCTAssertEqual(EditBarMetrics.coveredHeight(shown: true), 60)
    }

    func testTitleHasAiAndHideKeyboard() {
        var state = EditBarState()
        state.context = .title
        let layout = EditBarLayout.make(state, menus: menus)
        XCTAssertEqual(actions(layout), [[.askAi]])
        XCTAssertEqual(item(layout, .askAi)?.showsTitle, true)
        XCTAssertEqual(layout?.trailing.action, .hideKeyboard)
    }

    func testCaretLayout() {
        var state = EditBarState()
        state.context = .caret
        state.marks = [.bold, .underline]
        state.canIndent = true
        state.canUndo = true
        let layout = EditBarLayout.make(state, menus: menus)
        XCTAssertEqual(actions(layout), [
            // 光标下没有“类型”按钮：转换类型在“＋”面板的“转换”一栏里。
            [.insert, .askAi],
            [.mark(.bold), .mark(.italic), .mark(.underline), .mark(.strike), .mark(.code)],
            [.link, .color, .math],
            [.outdent, .indent],
            [.selectBlock],
            [.undo, .redo],
        ])
        XCTAssertEqual(layout?.groups.map(\.id), [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(layout?.trailing.action, .hideKeyboard)
        XCTAssertEqual(item(layout, .mark(.bold))?.active, true)
        XCTAssertEqual(item(layout, .mark(.italic))?.active, false)
        XCTAssertEqual(item(layout, .mark(.underline))?.active, true)
        XCTAssertEqual(item(layout, .indent)?.enabled, true)
        XCTAssertEqual(item(layout, .outdent)?.enabled, false)
        XCTAssertEqual(item(layout, .undo)?.enabled, true)
        XCTAssertEqual(item(layout, .redo)?.enabled, false)
        XCTAssertEqual(item(layout, .askAi)?.showsTitle, false)
        XCTAssertEqual(item(layout, .link)?.active, false)
        XCTAssertEqual(item(layout, .color)?.active, false)
        // 光标下不看 canColor。
        XCTAssertNil(item(layout, .turnInto))
        XCTAssertEqual(item(layout, .color)?.enabled, true)
        XCTAssertEqual(item(layout, .insert)?.enabled, true)
    }

    func testTextLayout() {
        var state = EditBarState()
        state.context = .text
        state.link = "https://example.com"
        state.backgroundColor = .yellow
        state.canTurnInto = true
        let layout = EditBarLayout.make(state, menus: menus)
        XCTAssertEqual(actions(layout), [
            [.askAi],
            [.mark(.bold), .mark(.italic), .mark(.underline), .mark(.strike), .mark(.code)],
            [.link, .color, .math],
            [.turnInto],
            [.undo, .redo],
        ])
        XCTAssertEqual(layout?.trailing.action, .hideKeyboard)
        XCTAssertEqual(item(layout, .askAi)?.showsTitle, true)
        XCTAssertEqual(item(layout, .link)?.active, true)
        XCTAssertEqual(item(layout, .color)?.active, true)
        XCTAssertEqual(item(layout, .turnInto)?.enabled, true)
        // 表格单元格里不能换类型。
        state.canTurnInto = false
        XCTAssertEqual(item(EditBarLayout.make(state, menus: menus), .turnInto)?.enabled, false)
    }

    func testBlocksLayout() {
        var state = EditBarState()
        state.context = .blocks
        state.count = 2
        state.canTurnInto = false
        state.canColor = true
        state.canRedo = true
        let layout = EditBarLayout.make(state, menus: menus)
        XCTAssertEqual(actions(layout), [
            [.askAi],
            [.moveUp, .moveDown],
            [.turnInto, .color],
            [.duplicate, .delete],
            [.undo, .redo],
        ])
        XCTAssertEqual(layout?.trailing.action, .done)
        XCTAssertEqual(item(layout, .askAi)?.showsTitle, true)
        XCTAssertEqual(item(layout, .turnInto)?.enabled, false)
        XCTAssertEqual(item(layout, .color)?.enabled, true)
        XCTAssertEqual(item(layout, .moveUp)?.enabled, true)
        XCTAssertEqual(item(layout, .delete)?.enabled, true)
        XCTAssertEqual(item(layout, .undo)?.enabled, false)
        XCTAssertEqual(item(layout, .redo)?.enabled, true)
    }

    func testMediaLayout() {
        var state = EditBarState()
        state.context = .media
        let layout = EditBarLayout.make(state, menus: menus)
        XCTAssertEqual(actions(layout), [[.selectBlock, .askAi], [.undo, .redo]])
        XCTAssertEqual(layout?.trailing.action, .hideKeyboard)
    }

    func testMenuButtonsWaitForTheMenus() {
        var state = EditBarState()
        state.context = .caret
        let waiting = EditBarLayout.make(state, menus: nil)
        XCTAssertEqual(item(waiting, .insert)?.enabled, false)
        XCTAssertEqual(item(waiting, .color)?.enabled, false)
        state.context = .text
        state.canTurnInto = true
        XCTAssertEqual(item(EditBarLayout.make(state, menus: nil), .turnInto)?.enabled, false)
        state.context = .caret
        // 不用菜单内容的照常可用。
        XCTAssertEqual(item(waiting, .mark(.bold))?.enabled, true)
        XCTAssertEqual(item(waiting, .link)?.enabled, true)
        let empty = EditBarLayout.make(state, menus: EditBarMenus())
        XCTAssertEqual(item(empty, .insert)?.enabled, false)
    }

    func testActionsMapToCommands() {
        XCTAssertEqual(EditBarAction.mark(.italic).command, .mark(.italic))
        XCTAssertEqual(EditBarAction.askAi.command, .askAi)
        XCTAssertEqual(EditBarAction.math.command, .math)
        XCTAssertEqual(EditBarAction.indent.command, .indent)
        XCTAssertEqual(EditBarAction.outdent.command, .outdent)
        XCTAssertEqual(EditBarAction.selectBlock.command, .selectBlock)
        XCTAssertEqual(EditBarAction.undo.command, .undo)
        XCTAssertEqual(EditBarAction.redo.command, .redo)
        XCTAssertEqual(EditBarAction.moveUp.command, .blocks(.moveUp))
        XCTAssertEqual(EditBarAction.moveDown.command, .blocks(.moveDown))
        XCTAssertEqual(EditBarAction.duplicate.command, .blocks(.duplicate))
        XCTAssertEqual(EditBarAction.delete.command, .blocks(.delete))
        XCTAssertEqual(EditBarAction.hideKeyboard.command, .blur)
        XCTAssertEqual(EditBarAction.done.command, .blocks(.clear))
        // 先开菜单、列表、对话框的没有直接的操作。
        XCTAssertNil(EditBarAction.insert.command)
        XCTAssertNil(EditBarAction.turnInto.command)
        XCTAssertNil(EditBarAction.link.command)
        XCTAssertNil(EditBarAction.color.command)
    }

    func testItemIdsAreUniqueWithinALayout() {
        for context in [EditBarContext.title, .caret, .text, .blocks, .media] {
            var state = EditBarState()
            state.context = context
            let ids = (EditBarLayout.make(state, menus: menus)?.groups ?? []).flatMap(\.items).map(\.id)
            XCTAssertEqual(Set(ids).count, ids.count, "\(context)")
        }
    }

    /// 编辑栏新加的 lucide 图标里少见的写法（Lucide.swift 在界面层，这里只验路径数据能解析）。
    func testTheNewIconPathsParse() {
        let paths = [
            "M15 4 9 20",
            "M13 6.5a.5.5 0 1 0 1 0a.5.5 0 1 0 -1 0",
            "M12 22a1 1 0 0 1 0-20 10 9 0 0 1 10 9 5 5 0 0 1-5 5h-2.25a1.75 1.75 0 0 0-1.4 2.8l.3.4a1.75 1.75 0 0 1-1.4 2.8z",
            "M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z",
            "M3 12h3.28a1 1 0 0 1 .948.684l2.298 7.934a.5.5 0 0 0 .96-.044L13.82 4.771A1 1 0 0 1 14.792 4H21",
            "M20 9H9.5A5.5 5.5 0 0 0 4 14.5A5.5 5.5 0 0 0 9.5 20H13",
            "M22 6v10.41",
            "M9.69 4H20",
            // “＋”面板的块图标。
            "M17 17.7c.4.2.8.3 1.3.3 1.5 0 2.7-1.1 2.7-2.5S19.8 13 18.3 13H17",
            "M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02",
            "M3 5h.01",
            "M18 7V5a1 1 0 0 0-1-1H6.5a.5.5 0 0 0-.4.8l4.5 6a2 2 0 0 1 0 2.4l-4.5 6a.5.5 0 0 0 .4.8H17a1 1 0 0 0 1-1v-2",
            "m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5",
            "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z",
        ]
        for path in paths {
            XCTAssertTrue(SVGPathData.isValid(path), path)
        }
    }

    // ---- ViewModel ----

    @MainActor
    private func editorVm(sent: NotesTestBox<[EditBarCommand]>) async -> NotesViewModel {
        let backend = NotesTestBackend()
        backend.pages.append(NotePageSummary(id: "w", title: "Board", icon: nil, createdAt: "2026-11-13T00:00:00Z", kind: .whiteboard))
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()
        vm.flushEditor = { FlushResult(true) }
        vm.sendEditCommand = { sent.value.append($0) }
        return vm
    }

    private var caret: EditBarState {
        var state = EditBarState()
        state.context = .caret
        state.marks = [.bold]
        return state
    }

    @MainActor
    func testTheViewModelShowsTheBarAndAsksForTheMenusOnce() async {
        let sent = NotesTestBox<[EditBarCommand]>([])
        let vm = await editorVm(sent: sent)
        vm.openNote("a")
        await notesSettle()
        XCTAssertEqual(vm.state.editBar, EditBarState.none)

        vm.onEditorMessage("a", .editState(caret))
        XCTAssertEqual(vm.state.editBar, caret)
        XCTAssertEqual(sent.value, [.menus])

        // 状态再变不重复要菜单；收起再出现也不要。
        var text = caret
        text.context = .text
        vm.onEditorMessage("a", .editState(text))
        vm.onEditorMessage("a", .editState(.none))
        XCTAssertFalse(vm.state.editBar.isShown)
        vm.onEditorMessage("a", .editState(caret))
        XCTAssertEqual(sent.value, [.menus])

        vm.onEditorMessage("a", .editMenus(menus))
        XCTAssertEqual(vm.state.editMenus, menus)

        // 界面语言换了：界面再要一次，旧的内容留到新的到为止。
        vm.requestEditMenus()
        XCTAssertEqual(sent.value, [.menus, .menus])
        XCTAssertEqual(vm.state.editMenus, menus)

        vm.editCommand(.mark(.italic))
        XCTAssertEqual(sent.value.last, .mark(.italic))
    }

    @MainActor
    func testTheViewModelIgnoresOtherEditorsAndPagesThatAreNotNotes() async {
        let sent = NotesTestBox<[EditBarCommand]>([])
        let vm = await editorVm(sent: sent)
        // 没有开着的编辑器。
        vm.onEditorMessage("a", .editState(caret))
        XCTAssertFalse(vm.state.editBar.isShown)
        vm.editCommand(.undo)
        vm.requestEditMenus()
        XCTAssertEqual(sent.value, [])

        vm.openNote("a")
        await notesSettle()
        // 已经换走的编辑器晚到的消息。
        vm.onEditorMessage("b", .editState(caret))
        vm.onEditorMessage("b", .editMenus(menus))
        XCTAssertFalse(vm.state.editBar.isShown)
        XCTAssertNil(vm.state.editMenus)
        XCTAssertEqual(sent.value, [])

        // 白板没有编辑栏。
        vm.openNote("w")
        await notesSettle()
        XCTAssertEqual(vm.state.open?.id, "w")
        vm.onEditorMessage("w", .editState(caret))
        XCTAssertFalse(vm.state.editBar.isShown)
        vm.requestEditMenus()
        XCTAssertEqual(sent.value, [])
    }

    @MainActor
    func testTheBarResetsWhenTheEditorChangesOrThePageReloads() async {
        let sent = NotesTestBox<[EditBarCommand]>([])
        let vm = await editorVm(sent: sent)
        vm.openNote("a")
        await notesSettle()
        vm.onEditorMessage("a", .editState(caret))
        vm.onEditorMessage("a", .editMenus(menus))
        XCTAssertEqual(sent.value, [.menus])

        // 网页重新读好了页面（重新加载、换成冲突副本）：先收起，新挂上的编辑器再报；菜单内容留着，再出现时重新要。
        vm.onEditorMessage("a", .ready(id: "a", title: "Cell structure", icon: "🧬"))
        XCTAssertFalse(vm.state.editBar.isShown)
        XCTAssertEqual(vm.state.editMenus, menus)
        vm.onEditorMessage("a", .editState(caret))
        XCTAssertEqual(sent.value, [.menus, .menus])

        // 网页进程重启。
        vm.resetEditBar()
        XCTAssertFalse(vm.state.editBar.isShown)

        // 换了一篇：状态和菜单都清掉，编辑栏再出现时重新要菜单。
        vm.onEditorMessage("a", .editState(caret))
        XCTAssertEqual(sent.value, [.menus, .menus, .menus])
        vm.openNote("b")
        await notesSettle()
        XCTAssertEqual(vm.state.open?.id, "b")
        XCTAssertFalse(vm.state.editBar.isShown)
        XCTAssertNil(vm.state.editMenus)
        vm.onEditorMessage("b", .editState(caret))
        XCTAssertEqual(vm.state.editBar, caret)
        XCTAssertEqual(sent.value, [.menus, .menus, .menus, .menus])

        // 关掉编辑器。
        vm.closeNote()
        await notesSettle()
        XCTAssertNil(vm.state.open)
        XCTAssertFalse(vm.state.editBar.isShown)
    }

    @MainActor
    func testTheBridgeForwardsEditCallsToTheEditor() {
        let editor = RecordingEditBarEditor()
        let bridge = NoteEmbedBridge(onMessage: { _ in })
        // 还没挂上编辑器：什么也不做。
        bridge.edit(.undo)
        bridge.attach(editor)
        bridge.edit(.undo)
        bridge.editBar(height: 60)
        bridge.editBar(height: 0)
        XCTAssertEqual(editor.calls, [#"{"action":"undo"}"#, "height:60", "height:0"])
    }
}

/// 只记编辑栏调用的编辑器替身。
@MainActor
private final class RecordingEditBarEditor: NoteEditorBridge {
    var calls: [String] = []

    func flush(requestId: String) async -> Bool { true }
    func openHistory() {}
    func pageUpdated(_ pageJson: String) {}
    func pageSettings(_ pageJson: String) {}
    func appIcon(_ value: String?) {}
    func language(_ code: String) {}
    func theme(_ value: String) {}
    func reveal(_ id: String) {}
    func slides(_ command: String) {}
    func edit(_ command: EditBarCommand) { calls.append(command.json ?? "nil") }
    func editBar(height: Int) { calls.append("height:\(height)") }
}
