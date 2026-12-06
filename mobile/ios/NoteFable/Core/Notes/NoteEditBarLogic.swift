import Foundation

// 原生编辑栏（键盘上方的 Liquid Glass 胶囊）和网页笔记编辑器之间的约定，对应网页的 src/lib/note-edit-bridge.ts，
// 说明在 docs/architecture/notes-flow.md 的“原生编辑栏”。这里只有数据和规则（Foundation），界面在 Features/Notes/NoteEditBar.swift：
// - 网页 → App：`editState`（现在的编辑状态，[EditBarState]）、`editMenus`（菜单内容，[EditBarMenus]）。
// - App → 网页：`window.notefableEmbed.edit(command)`（[EditBarCommand]）、`editBar(height)`。
// - 编辑栏上放什么（[EditBarLayout]）：按 `context` 排好的几组按钮和行尾固定的一个。

/// 编辑器里现在在编辑什么。none：没有光标也没有选区（不显示编辑栏）。title：标题。caret：正文里只有光标。
/// text：选中了文字。blocks：选中了块（键盘不在）。media：选中了图片 / 文件块。
enum EditBarContext: String, Equatable, Sendable {
    case none, title, caret, text, blocks, media
}

/// 行内格式（网页 EDIT_MARKS）。
enum EditBarMark: String, CaseIterable, Equatable, Hashable, Sendable {
    case bold, italic, underline, strike, code
}

/// BlockNote 的颜色名（文字色和背景色共用，网页 EDIT_COLORS）。
enum EditBarColor: String, CaseIterable, Equatable, Hashable, Sendable {
    case `default`, gray, brown, orange, yellow, green, blue, purple, pink, red
}

/// 网页发来的编辑状态（`editState`）。不认识的 `context` 当作 none，不认识的格式丢掉，不认识的颜色当作 default。
struct EditBarState: Equatable, Sendable {
    var context: EditBarContext = .none
    /// 光标处生效的格式。
    var marks: Set<EditBarMark> = []
    /// 第一个块的类型（`turnInto` 菜单的 key）；表格、图片等没有对应类型时是 nil。
    var block: String? = nil
    var canIndent = false
    var canOutdent = false
    var canUndo = false
    var canRedo = false
    /// 选区里链接的地址。
    var link: String? = nil
    var textColor: EditBarColor = .default
    var backgroundColor: EditBarColor = .default
    /// 选中的块数；`canColor`：选中的块里有没有能上色的（只在 blocks 下有意义）。`canTurnInto`：选中的块 / 光标所在的块里有没有能转换类型的（表格单元格里是 false）。
    var count = 0
    var canTurnInto = false
    var canColor = false
    /// 焦点在正文、标题以外的输入框（AI 面板、公式或表情的搜索等；`context` 是 none）：这时用系统的表单辅助栏（∧ ∨ ✓）。
    var focusedInput = false

    /// 没有编辑栏。
    static let none = EditBarState()

    /// 是否显示编辑栏。
    var isShown: Bool { context != .none }

    /// 从 `editState` 消息的字段读。字段缺了、类型不对都按默认值，不会失败。
    static func parse(_ fields: [String: JSONValue]) -> EditBarState {
        let context = fields["context"]?.stringValue.flatMap(EditBarContext.init(rawValue:)) ?? .none
        if context == .none {
            var state = EditBarState()
            state.focusedInput = fields["focusedInput"]?.boolValue ?? false
            return state
        }
        var state = EditBarState()
        state.context = context
        state.marks = Set((fields["marks"]?.arrayValue ?? []).compactMap { $0.stringValue.flatMap(EditBarMark.init(rawValue:)) })
        state.block = fields["block"]?.stringValue.flatMap { EditBarCommand.isValidKey($0) ? $0 : nil }
        state.canIndent = fields["canIndent"]?.boolValue ?? false
        state.canOutdent = fields["canOutdent"]?.boolValue ?? false
        state.canUndo = fields["canUndo"]?.boolValue ?? false
        state.canRedo = fields["canRedo"]?.boolValue ?? false
        state.link = fields["link"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        state.textColor = fields["textColor"]?.stringValue.flatMap(EditBarColor.init(rawValue:)) ?? .default
        state.backgroundColor = fields["backgroundColor"]?.stringValue.flatMap(EditBarColor.init(rawValue:)) ?? .default
        state.count = max(0, fields["count"]?.intValue ?? 0)
        state.canTurnInto = fields["canTurnInto"]?.boolValue ?? false
        state.canColor = fields["canColor"]?.boolValue ?? false
        return state
    }
}

/// 编辑栏各菜单的内容（`editMenus`，标题是网页当前显示语言的）。
struct EditBarMenus: Equatable, Sendable {
    /// “＋”能插入的一项（和网页的斜杠菜单同一份）。
    struct InsertItem: Equatable, Sendable, Identifiable {
        var key: String
        var title: String
        var group: String
        /// 网页斜杠菜单的检索词（“todo”“toc”等），搜索时和标题一起看。
        var aliases: [String] = []
        var id: String { key }
    }

    /// 能转换成的一种类型。
    struct TurnIntoItem: Equatable, Sendable, Identifiable {
        var key: String
        var title: String
        var id: String { key }
    }

    /// 一种颜色的名字。
    struct ColorItem: Equatable, Sendable, Identifiable {
        var color: EditBarColor
        var title: String
        var id: String { color.rawValue }
    }

    /// “＋”列表里的一组（按 `group`，顺序是各组第一次出现的顺序）。
    struct InsertGroup: Equatable, Sendable, Identifiable {
        var title: String
        var items: [InsertItem]
        var id: String { title }
    }

    var insert: [InsertItem] = []
    var turnInto: [TurnIntoItem] = []
    var colors: [ColorItem] = []

    /// 从 `editMenus` 消息的字段读。key 不合网页 `parseEditCommand` 的规则、标题是空的、颜色不认识、key 重复的项都丢掉。
    static func parse(_ fields: [String: JSONValue]) -> EditBarMenus {
        var menus = EditBarMenus()
        var seen: Set<String> = []
        for item in fields["insert"]?.arrayValue ?? [] {
            guard let key = item["key"]?.stringValue, EditBarCommand.isValidKey(key),
                  let title = item["title"]?.stringValue, !title.isEmpty, seen.insert(key).inserted else { continue }
            let aliases = (item["aliases"]?.arrayValue ?? []).compactMap(\.stringValue)
            menus.insert.append(InsertItem(key: key, title: title, group: item["group"]?.stringValue ?? "", aliases: aliases))
        }
        seen = []
        for item in fields["turnInto"]?.arrayValue ?? [] {
            guard let key = item["key"]?.stringValue, EditBarCommand.isValidKey(key),
                  let title = item["title"]?.stringValue, !title.isEmpty, seen.insert(key).inserted else { continue }
            menus.turnInto.append(TurnIntoItem(key: key, title: title))
        }
        seen = []
        for item in fields["colors"]?.arrayValue ?? [] {
            guard let color = item["key"]?.stringValue.flatMap(EditBarColor.init(rawValue:)),
                  let title = item["title"]?.stringValue, !title.isEmpty, seen.insert(color.rawValue).inserted else { continue }
            menus.colors.append(ColorItem(color: color, title: title))
        }
        return menus
    }

    /// “＋”列表：按 `group` 分组；[query] 不是空白时只留标题、组名或检索词里有它的项（不分大小写和音调符号），没有项的组不出现。
    func insertGroups(matching query: String = "") -> [InsertGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var groups: [InsertGroup] = []
        for item in insert {
            if !needle.isEmpty, !Self.contains(item.title, needle), !Self.contains(item.group, needle),
               !item.aliases.contains(where: { Self.contains($0, needle) }) { continue }
            if let index = groups.firstIndex(where: { $0.title == item.group }) {
                groups[index].items.append(item)
            } else {
                groups.append(InsertGroup(title: item.group, items: [item]))
            }
        }
        return groups
    }

    /// “＋”面板“转换”一栏的内容：能转换成的类型，不分组（一组，组名是空的）。[query] 不是空白时只留标题或检索词里有它的
    /// （检索词借“＋”列表里同一个 key 的那一项的）。一项都没有时是空数组。
    func turnIntoGroups(matching query: String = "") -> [InsertGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let items: [InsertItem] = turnInto.compactMap { target in
            let aliases = insert.first(where: { $0.key == target.key })?.aliases ?? []
            if !needle.isEmpty, !Self.contains(target.title, needle), !aliases.contains(where: { Self.contains($0, needle) }) { return nil }
            return InsertItem(key: target.key, title: target.title, group: "", aliases: aliases)
        }
        return items.isEmpty ? [] : [InsertGroup(title: "", items: items)]
    }

    /// “＋”面板里 [mode] 一栏的内容。
    func blockGroups(_ mode: EditBarBlockMode, matching query: String = "") -> [InsertGroup] {
        switch mode {
        case .insert: return insertGroups(matching: query)
        case .turnInto: return turnIntoGroups(matching: query)
        }
    }

    private static func contains(_ text: String, _ needle: String) -> Bool {
        text.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
    }
}

/// “＋”面板的两栏：插入一个新块，或把光标所在的块转换成别的类型。
enum EditBarBlockMode: String, CaseIterable, Equatable, Hashable, Sendable {
    case insert, turnInto

    /// 选中 [key] 时交给网页的操作。
    func command(key: String) -> EditBarCommand {
        switch self {
        case .insert: return .insert(key: key)
        case .turnInto: return .turnInto(key: key)
        }
    }
}

/// `color` 操作上色的对象。
enum EditBarColorKind: String, Equatable, Sendable {
    case text, background
}

/// `blocks` 操作：对选中的块上移 / 下移 / 复制 / 删除 / 取消选择。
enum EditBarBlockOp: String, Equatable, Sendable {
    case moveUp, moveDown, duplicate, delete, clear
}

/// 交给网页的操作（`window.notefableEmbed.edit`，网页 `parseEditCommand` 认的形状）。
enum EditBarCommand: Equatable, Sendable {
    case mark(EditBarMark)
    case turnInto(key: String)
    case indent
    case outdent
    case undo
    case redo
    /// 要菜单内容，网页回复 `editMenus`。
    case menus
    case insert(key: String)
    /// 地址为空是去掉链接。
    case link(url: String)
    case color(kind: EditBarColorKind, color: EditBarColor)
    case math
    case askAi
    case selectBlock
    case blocks(EditBarBlockOp)
    /// 让网页里聚焦的元素失焦（收起键盘）。
    case blur

    /// 链接最长这么多 UTF-16 单位（网页 EDIT_LINK_MAX，按 JS 字符串长度算）。
    static let linkMax = 2000

    /// 网页的 `KEY`：`^[A-Za-z0-9_-]{1,64}$`。
    static func isValidKey(_ key: String) -> Bool {
        let scalars = key.unicodeScalars
        guard !scalars.isEmpty, scalars.count <= 64 else { return false }
        return scalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x41 && scalar.value <= 0x5A)
                || (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || scalar == "_" || scalar == "-"
        }
    }

    /// 网页认的 JSON；网页会拒绝的（key 不合规则、链接太长）返回 nil，不发。
    var json: String? {
        func object(_ action: String, _ extra: [(String, String)] = []) -> String {
            let fields = [("action", action)] + extra
            return "{" + fields.map { "\(NoteEmbedScripts.quote($0.0)):\(NoteEmbedScripts.quote($0.1))" }.joined(separator: ",") + "}"
        }
        switch self {
        case .mark(let mark): return object("mark", [("mark", mark.rawValue)])
        case .turnInto(let key): return Self.isValidKey(key) ? object("turnInto", [("key", key)]) : nil
        case .indent: return object("indent")
        case .outdent: return object("outdent")
        case .undo: return object("undo")
        case .redo: return object("redo")
        case .menus: return object("menus")
        case .insert(let key): return Self.isValidKey(key) ? object("insert", [("key", key)]) : nil
        case .link(let url):
            let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.utf16.count <= Self.linkMax ? object("link", [("url", trimmed)]) : nil
        case .color(let kind, let color): return object("color", [("kind", kind.rawValue), ("color", color.rawValue)])
        case .math: return object("math")
        case .askAi: return object("askAi")
        case .selectBlock: return object("selectBlock")
        case .blocks(let op): return object("blocks", [("op", op.rawValue)])
        case .blur: return object("blur")
        }
    }
}

extension NoteEmbedScripts {
    /// 编辑栏的操作（`window.notefableEmbed.edit`）。旧版网页没有这个函数时什么都不做；网页会拒绝的操作返回 nil。
    static func edit(_ command: EditBarCommand) -> String? {
        guard let json = command.json else { return nil }
        return "(function(){var e=window.notefableEmbed;if(e&&typeof e.edit==='function')return e.edit(\(json))===true;return false})()"
    }

    /// 网页 EDIT_BAR_INSET_MAX。
    static let editBarInsetMax = 400

    /// 编辑栏挡住正文的高度（CSS 像素 = pt，没显示时是 0；`window.notefableEmbed.editBar`）。
    static func editBar(height: Int) -> String {
        let clamped = min(editBarInsetMax, max(0, height))
        return "(function(){var e=window.notefableEmbed;if(e&&typeof e.editBar==='function')e.editBar(\(clamped))})()"
    }
}

// MARK: - 编辑栏上放什么

/// 编辑栏上的一个按钮是做什么的。图标和读屏的名字在界面层按它取。
enum EditBarAction: Equatable, Hashable, Sendable {
    /// “＋”：打开带搜索的块面板（插入 / 转换两栏）。
    case insert
    /// “类型”菜单（Turn into）。光标状态下没有这个按钮（在“＋”面板的“转换”一栏里）。
    case turnInto
    case askAi
    case mark(EditBarMark)
    /// 输入地址的对话框。
    case link
    /// “颜色”菜单（文字色 / 背景色）。
    case color
    case math
    case outdent
    case indent
    case selectBlock
    case undo
    case redo
    case moveUp
    case moveDown
    case duplicate
    case delete
    /// 行尾固定：收起键盘。
    case hideKeyboard
    /// 行尾固定（blocks）：取消选择。
    case done

    /// 点一下就直接发给网页的操作；要先开菜单、列表、对话框的（insert / turnInto / link / color）是 nil。
    var command: EditBarCommand? {
        switch self {
        case .insert, .turnInto, .link, .color: return nil
        case .askAi: return .askAi
        case .mark(let mark): return .mark(mark)
        case .math: return .math
        case .outdent: return .outdent
        case .indent: return .indent
        case .selectBlock: return .selectBlock
        case .undo: return .undo
        case .redo: return .redo
        case .moveUp: return .blocks(.moveUp)
        case .moveDown: return .blocks(.moveDown)
        case .duplicate: return .blocks(.duplicate)
        case .delete: return .blocks(.delete)
        case .hideKeyboard: return .blur
        case .done: return .blocks(.clear)
        }
    }

    /// `ForEach` 用的稳定标识。
    var key: String {
        switch self {
        case .insert: return "insert"
        case .turnInto: return "turnInto"
        case .askAi: return "askAi"
        case .mark(let mark): return "mark-\(mark.rawValue)"
        case .link: return "link"
        case .color: return "color"
        case .math: return "math"
        case .outdent: return "outdent"
        case .indent: return "indent"
        case .selectBlock: return "selectBlock"
        case .undo: return "undo"
        case .redo: return "redo"
        case .moveUp: return "moveUp"
        case .moveDown: return "moveDown"
        case .duplicate: return "duplicate"
        case .delete: return "delete"
        case .hideKeyboard: return "hideKeyboard"
        case .done: return "done"
        }
    }
}

/// 编辑栏上的一个按钮。
struct EditBarItem: Equatable, Sendable, Identifiable {
    var action: EditBarAction
    /// 做不了时置灰（`canIndent` 为 false、菜单内容还没到等）。
    var enabled = true
    /// 生效的格式、有链接、上了颜色：高亮。
    var active = false
    /// 图标后面带文字（text / blocks 下的 Ask NoteFable）。
    var showsTitle = false

    var id: String { action.key }
}

/// 滚动区里的一组按钮（组与组之间有分隔线）。
struct EditBarGroup: Equatable, Sendable, Identifiable {
    var id: Int
    var items: [EditBarItem]
}

/// 一种编辑状态下编辑栏的内容：滚动区的几组（从行首起）和行尾固定、不随着滚动的一个。
/// 和 docs/architecture/notes-flow.md “编辑栏的内容”那张表逐项相同（Android 同一张表）。
struct EditBarLayout: Equatable, Sendable {
    var groups: [EditBarGroup]
    var trailing: EditBarItem

    /// `context` 是 none 时没有编辑栏（nil）。[menus] 还没到时，要用菜单内容的三项（＋、类型、颜色）置灰。
    static func make(_ state: EditBarState, menus: EditBarMenus?) -> EditBarLayout? {
        let blocks = state.context == .blocks
        let insert = EditBarItem(action: .insert, enabled: menus?.insert.isEmpty == false)
        let turnInto = EditBarItem(action: .turnInto, enabled: menus?.turnInto.isEmpty == false && state.canTurnInto)
        let colored = state.textColor != .default || state.backgroundColor != .default
        let color = EditBarItem(action: .color, enabled: menus?.colors.isEmpty == false && (!blocks || state.canColor), active: colored)
        let marks = EditBarMark.allCases.map { EditBarItem(action: .mark($0), active: state.marks.contains($0)) }
        let inline = [EditBarItem(action: .link, active: state.link != nil), color, EditBarItem(action: .math)]
        let history = [
            EditBarItem(action: .undo, enabled: state.canUndo),
            EditBarItem(action: .redo, enabled: state.canRedo),
        ]
        let selectBlock = EditBarItem(action: .selectBlock)
        let hideKeyboard = EditBarItem(action: .hideKeyboard)

        let groups: [[EditBarItem]]
        let trailing: EditBarItem
        switch state.context {
        case .none:
            return nil
        case .title:
            // 标题、图片时编辑栏也有 AI 入口：网页右下角的 AI 按钮在编辑栏显示着时总是藏起来。
            groups = [[EditBarItem(action: .askAi, showsTitle: true)]]
            trailing = hideKeyboard
        case .caret:
            groups = [
                [insert, EditBarItem(action: .askAi)],
                marks,
                inline,
                [EditBarItem(action: .outdent, enabled: state.canOutdent), EditBarItem(action: .indent, enabled: state.canIndent)],
                [selectBlock],
                history,
            ]
            trailing = hideKeyboard
        case .text:
            groups = [[EditBarItem(action: .askAi, showsTitle: true)], marks, inline, [turnInto], history]
            trailing = hideKeyboard
        case .blocks:
            let selected = state.count > 0
            groups = [
                [EditBarItem(action: .askAi, showsTitle: true)],
                [EditBarItem(action: .moveUp, enabled: selected), EditBarItem(action: .moveDown, enabled: selected)],
                [turnInto, color],
                [EditBarItem(action: .duplicate, enabled: selected), EditBarItem(action: .delete, enabled: selected)],
                history,
            ]
            trailing = EditBarItem(action: .done)
        case .media:
            groups = [[selectBlock, EditBarItem(action: .askAi)], history]
            trailing = hideKeyboard
        }
        return EditBarLayout(
            groups: groups.enumerated().map { EditBarGroup(id: $0.offset, items: $0.element) },
            trailing: trailing
        )
    }
}

/// 编辑栏的尺寸和它挡住正文的高度（`editBar(height)`）。
enum EditBarMetrics {
    /// 编辑栏和键盘顶边（没有键盘时是底部安全区）之间留的空：iOS 26 的键盘是圆角的，上面带一段边距。
    static let gap = 8
    /// 玻璃控件的高度（`NFChromeMetrics.control`）。
    static let control = 44

    /// 编辑栏在 WebView 底部挡住的高度（pt = CSS 像素）：下面的空 + 控件 + 上面再留一样的空，光标不贴着栏；没显示时是 0。
    static func coveredHeight(shown: Bool) -> Int {
        shown ? gap + control + gap : 0
    }
}
