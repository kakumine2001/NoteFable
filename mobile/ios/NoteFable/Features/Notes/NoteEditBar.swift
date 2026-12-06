import SwiftUI

// 笔记编辑器的原生编辑栏（docs/architecture/notes-flow.md 的“原生编辑栏”；Android 是键盘上方的 Material 3 工具栏）。
// 键盘上方浮着一条 Liquid Glass 胶囊：一行横向滚动的图标按钮（书写格式、插入块、块操作），行尾是不随着滚动的一个玻璃键
// （收起键盘；选中块时是“完成”）。没有键盘时（选中了块）贴着底部安全区。
// - 放什么、哪些置灰 / 高亮由 Core 的 `EditBarLayout.make` 决定（和网页约定的那张表相同），这里只照着画。
// - “类型”“颜色”是系统原生 `Menu`（`NFMenu`，当前项打勾）；胶囊不放进 `NFGlassContainer`（系统 `Menu` 在
//   `GlassEffectContainer` 里收起时会闪）。“＋”是带搜索的 `.nfSheet`（块面板：插入 / 转换两栏，带图标的两列网格），
//   “链接”是 `nfDialog`。光标状态下没有“类型”按钮，转换类型在“＋”面板的“转换”一栏里。
// - 状态来自网页的 `editState`（`NotesUiState.editBar`），操作经 `NotesViewModel.editCommand` 回到网页。
// - 点编辑栏不抢第一响应者：键盘留着，网页里的光标 / 选区不变。

/// 编辑栏的尺寸。
private enum NoteEditBarMetrics {
    /// 宽窗口（iPad、展开的 iPhone Duo）里编辑栏最宽这么多，在编辑区正中。
    static let maxWidth: CGFloat = 560
    /// 组与组之间分隔线的高度。
    static let separatorHeight: CGFloat = 20
    /// 栏后面的渐变比栏挡住的高度再往上多出这么多。
    static let backdropExtra: CGFloat = 20
    /// 放不下而横向滚动时，行尾渐隐的宽度（提示后面还有按钮）。
    static let trailingFade: CGFloat = 24
}

/// 编辑栏后面的渐变：上面透明，到栏的位置接近页面底色。
private struct NoteEditBarBackdrop: View {
    var body: some View {
        LinearGradient(
            stops: [
                .init(color: Sm.background.opacity(0), location: 0),
                .init(color: Sm.background.opacity(0.78), location: 0.38),
                .init(color: Sm.background.opacity(0.94), location: 1),
            ],
            startPoint: .top,
            endPoint: .bottom
        )
    }
}

/// 盖在网页编辑器上的一层：编辑栏本身（`state.context` 不是 none 时），以及“＋”的列表和“链接”的对话框。
/// 这一层一直挂着：列表 / 对话框打开时网页失焦、编辑栏消失，它们不能跟着没了。
/// [state] 是已经按“放映中、盖着向导、不是笔记”处理过的状态（那些时候是 none）。
@MainActor
struct NoteEditBarHost: View {
    private let state: EditBarState
    private let menus: EditBarMenus?
    /// 界面语言：变了以后重新向网页要菜单内容。
    private let language: String

    @Environment(AppEnvironment.self) private var app
    @Environment(NoteEditorPool.self) private var editorPool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var insertOpen = false
    @State private var insertQuery = ""
    /// “＋”面板现在是哪一栏（插入 / 转换）；每次打开从“插入”开始。
    @State private var blockMode: EditBarBlockMode = .insert
    /// 打开“＋”面板时光标所在块的类型（面板开着时网页失焦、状态是 none，所以先记下来）。
    @State private var pickerBlock: String? = nil
    /// 打开“＋”面板时光标所在的块能不能换类型。这两个只在面板里读，所以用 Binding 交给面板：
    /// 按值传的话，和 `insertOpen` 同时改时这一层不会重算，面板第一次打开拿到的是旧值。
    @State private var pickerConvertible = false
    /// 在“＋”面板里选中的一项：等面板收起、第一响应者回到 WebView 再发给网页。
    @State private var pendingBlock: EditBarCommand? = nil
    @State private var linkOpen = false
    @State private var linkText = ""
    /// 打开链接对话框时选区里已经有链接（显示“Remove link”）。
    @State private var linkExisting = false
    /// 上一次要菜单内容时的界面语言。
    @State private var menusLanguage: String? = nil

    init(state: EditBarState, menus: EditBarMenus?, language: String) {
        self.state = state
        self.menus = menus
        self.language = language
    }

    var body: some View {
        let layout = EditBarLayout.make(state, menus: menus)
        let shown = layout != nil
        // 在这里读一次，输入变了这一层会重算，对话框里的“应用”跟着可用 / 不可用。
        let linkEmpty = linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        GeometryReader { proxy in
            // 一般系统已经把编辑区让到键盘上面（差是 0）；没让的时候（WebView 伸到键盘下面）自己躲开键盘。
            let keyboard = KeyboardObserver.shared.inset(below: proxy.frame(in: .global).maxY)
            if let layout {
                // 栏后面从透明渐变到页面底色（iOS 26 系统栏的“滚动边缘效果”那样）：正文滚到栏下面时字不和按钮叠在一起。
                // 只是一层颜色，不接收触摸。
                NoteEditBarBackdrop()
                    .frame(height: CGFloat(EditBarMetrics.coveredHeight(shown: true)) + NoteEditBarMetrics.backdropExtra)
                    .padding(.bottom, keyboard)
                    .frame(width: proxy.size.width, height: proxy.size.height, alignment: .bottom)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                    .transition(.opacity)
                NoteEditBar(
                    layout: layout,
                    state: state,
                    menus: menus,
                    onAction: { perform($0) },
                    onCommand: { app.notes.editCommand($0) }
                )
                .nfExcludeFromHorizontalSwipe()
                .padding(.bottom, CGFloat(EditBarMetrics.gap) + keyboard)
                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .bottom)
                .transition(.opacity)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: shown)
        // 编辑栏挡住正文的高度告诉网页（显示 / 隐藏时），网页在正文下面留白，光标不藏在栏下面。
        .onChange(of: EditBarMetrics.coveredHeight(shown: shown), initial: true) { _, height in
            app.editorBridge?.editBar(height: height)
        }
        // 编辑栏每次重新出现都再要一次菜单内容：换过界面语言、网页的字典晚到时，靠这次跟上。
        .onChange(of: shown) { _, now in
            if now { app.notes.requestEditMenus() }
        }
        // 换了界面语言：等网页换好字典再要一次菜单内容（旧的先留着用）。
        .task(id: language) {
            let previous = menusLanguage
            menusLanguage = language
            guard let previous, previous != language else { return }
            try? await Task.sleep(for: .milliseconds(1200))
            if Task.isCancelled { return }
            app.notes.requestEditMenus()
        }
        .nfSheet(
            isPresented: $insertOpen,
            detents: .mediumAndLarge,
            showsDragIndicator: true,
            contentInsets: EdgeInsets(),
            onDismiss: { finishInsert() }
        ) {
            NoteEditBlockPicker(mode: $blockMode, query: $insertQuery, current: $pickerBlock, convertible: $pickerConvertible) { mode, key in
                // 面板收起的途中再点到别的格子不算（只认第一下，和 Android 一样）。
                guard pendingBlock == nil else { return }
                pendingBlock = mode.command(key: key)
                insertOpen = false
            }
        }
        // CI 截图：editor-insert / editor-turninto 打开“＋”面板（编辑栏和菜单内容都到了以后，后者再切到“转换”一栏）；换场景时收起。
        .task(id: "\(ScreenshotHooks.sceneTick)-\(shown)-\(menus != nil)") {
            guard ScreenshotHooks.isActive, let scene = ScreenshotHooks.scene, scene == .editorInsert || scene == .editorTurnInto,
                  shown, menus != nil else { return }
            if ScreenshotHooks.consume(scene) {
                perform(.insert)
                if scene == .editorTurnInto { blockMode = .turnInto }
            }
        }
        .onChange(of: ScreenshotHooks.dismissTick) { _, _ in
            insertOpen = false
        }
        // 链接对话框关掉（取消、点外面）后同样把第一响应者还给 WebView。
        .onChange(of: linkOpen) { wasOpen, isOpen in
            if wasOpen, !isOpen { editorPool.controller?.focusWebView() }
        }
        .nfDialog(isPresented: $linkOpen) {
            NFDialogTitle(L("edit_bar_link"))
            NFDialogTextField(
                text: $linkText, label: L("edit_bar_link"), placeholder: "https://", maxLength: EditBarCommand.linkMax
            ) {
                applyLink()
            }
            .keyboardType(.URL)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            NFDialogButtons {
                if linkExisting {
                    NotionButton(L("edit_bar_remove_link"), kind: .danger) { sendLink("") }
                }
                NotionButton(L("cancel")) { linkOpen = false }
                NotionButton(L("edit_bar_apply"), kind: .primary) { applyLink() }
                    .disabled(linkEmpty)
            }
        }
    }

    private func perform(_ action: EditBarAction) {
        switch action {
        case .insert:
            // 能插入什么随光标位置变（分栏里不能再分栏），每次打开都重新要一份。
            app.notes.requestEditMenus()
            insertQuery = ""
            blockMode = .insert
            pickerBlock = state.block
            pickerConvertible = state.canTurnInto
            pendingBlock = nil
            insertOpen = true
        case .link:
            linkText = state.link ?? ""
            linkExisting = state.link != nil
            linkOpen = true
        case .turnInto, .color:
            // 系统菜单自己打开。
            break
        case .hideKeyboard:
            app.notes.editCommand(.blur)
            editorPool.controller?.hideKeyboard()
        default:
            if let command = action.command { app.notes.editCommand(command) }
        }
    }

    /// “＋”面板收起了：选了一项就发给网页（插入：在光标所在的位置插入，和斜杠菜单选中它一样；转换：换掉光标所在块的类型）。
    private func finishInsert() {
        insertQuery = ""
        // 没选就关掉（划走、点外面）也把第一响应者还给 WebView：光标和键盘回到原来的地方，接着打字。
        editorPool.controller?.focusWebView()
        guard let command = pendingBlock else { return }
        pendingBlock = nil
        app.notes.editCommand(command)
    }

    private func applyLink() {
        let url = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !url.isEmpty else { return }
        sendLink(url)
    }

    /// 给选中的文字加链接；地址为空是去掉链接。
    private func sendLink(_ url: String) {
        linkOpen = false
        editorPool.controller?.focusWebView()
        app.notes.editCommand(.link(url: url))
    }
}

// MARK: - 编辑栏

/// 编辑栏本身：滚动的玻璃胶囊 + 行尾固定的玻璃键。
@MainActor
private struct NoteEditBar: View {
    let layout: EditBarLayout
    let state: EditBarState
    let menus: EditBarMenus?
    let onAction: (EditBarAction) -> Void
    let onCommand: (EditBarCommand) -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        HStack(spacing: NFChromeMetrics.gap) {
            if layout.groups.isEmpty {
                // 标题里只有“收起键盘”。
                Spacer(minLength: 0)
            } else {
                scroller
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            trailing
        }
        .frame(maxWidth: NoteEditBarMetrics.maxWidth)
        .padding(.horizontal, NFChromeMetrics.sideInset)
        .frame(maxWidth: .infinity)
    }

    /// 放得下时胶囊和内容一样宽；放不下时铺满并横向滚动。
    private var scroller: some View {
        ViewThatFits(in: .horizontal) {
            row
            ScrollView(.horizontal, showsIndicators: false) {
                // 行尾多留一点，滚到底时最后一个按钮不落在渐隐里。
                row.padding(.trailing, NoteEditBarMetrics.trailingFade - 4)
            }
            .mask(trailingFadeMask)
        }
        .frame(height: NFChromeMetrics.control)
        .clipShape(Capsule())
        .nfGlassBackground(.regular, in: Capsule(), solidFill: Sm.surface, stroke: Sm.borderStrong)
        .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
    }

    /// 行尾渐隐（从右到左的界面里在左边）。遮罩里按屏幕上的左右摆（固定从左到右排），哪边渐隐自己选。
    private var trailingFadeMask: some View {
        let rtl = layoutDirection == .rightToLeft
        let fade = LinearGradient(
            colors: [.black, .black.opacity(0)],
            startPoint: rtl ? .trailing : .leading,
            endPoint: rtl ? .leading : .trailing
        )
        .frame(width: NoteEditBarMetrics.trailingFade)
        return HStack(spacing: 0) {
            if rtl { fade }
            Rectangle()
            if !rtl { fade }
        }
        .environment(\.layoutDirection, .leftToRight)
    }

    private var row: some View {
        HStack(spacing: 0) {
            ForEach(layout.groups) { group in
                if group.id > 0 {
                    separator
                }
                ForEach(group.items) { item in
                    button(item)
                }
            }
        }
        .padding(.horizontal, 4)
        .frame(height: NFChromeMetrics.control)
    }

    private var separator: some View {
        Rectangle()
            .fill(chromePath == .native ? Color.primary.opacity(0.16) : Sm.borderStrong)
            .frame(width: 1, height: NoteEditBarMetrics.separatorHeight)
            .padding(.horizontal, 4)
            .accessibilityHidden(true)
    }

    @ViewBuilder
    private func button(_ item: EditBarItem) -> some View {
        switch item.action {
        case .turnInto:
            turnIntoMenu(item)
        case .color:
            colorMenu(item)
        case .askAi:
            askAiButton(item)
        default:
            NoteEditBarButton(
                icon: noteEditBarIcon(item.action),
                label: noteEditBarLabel(item.action, linked: state.link != nil),
                active: item.active,
                mirrored: noteEditBarMirrors(item.action)
            ) {
                onAction(item.action)
            }
            .disabled(!item.enabled)
        }
    }

    /// AI 的入口：App 的角色图标；选中了文字 / 块时后面带“Ask NoteFable”。
    private func askAiButton(_ item: EditBarItem) -> some View {
        Button {
            onAction(.askAi)
        } label: {
            HStack(spacing: 6) {
                AppIconView(icon: app.appIcon.icon, size: 22)
                if item.showsTitle {
                    Text(L("ask_notefable"))
                        .font(.nf(14, weight: 560))
                        .foregroundStyle(chromePath.primaryInk)
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            .padding(.horizontal, item.showsTitle ? 10 : 0)
            .frame(minWidth: NFChromeMetrics.groupItemWidth)
            .frame(height: NFChromeMetrics.control)
            .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(
            pressedBackground: Sm.active,
            cornerRadius: NFChromeMetrics.control / 2,
            scale: 1,
            disabledOpacity: 0.6
        ))
        .disabled(!item.enabled)
        .accessibilityLabel(L("ask_notefable"))
    }

    /// “类型”（Turn into）：系统菜单，现在的类型打勾。
    private func turnIntoMenu(_ item: EditBarItem) -> some View {
        let options = menus?.turnInto ?? []
        let current = state.block
        let send = onCommand
        return NFMenu(L("edit_bar_turn_into")) {
            NFMenuSection {
                for option in options {
                    NFMenuItem(option.title, id: option.key, isOn: option.key == current) {
                        send(.turnInto(key: option.key))
                    }
                }
            }
        } label: {
            menuLabel(Lucide.type, active: false)
        }
        .disabled(!item.enabled)
    }

    /// “颜色”：系统菜单，文字色和背景色两段，现在的颜色打勾。
    private func colorMenu(_ item: EditBarItem) -> some View {
        let colors = menus?.colors ?? []
        let text = state.textColor
        let background = state.backgroundColor
        let send = onCommand
        return NFMenu(L("edit_bar_color")) {
            NFMenuSection(L("edit_bar_text_color")) {
                for option in colors {
                    NFMenuItem(option.title, id: "text-\(option.id)", isOn: option.color == text) {
                        send(.color(kind: .text, color: option.color))
                    }
                }
            }
            NFMenuSection(L("edit_bar_background_color")) {
                for option in colors {
                    NFMenuItem(option.title, id: "background-\(option.id)", isOn: option.color == background) {
                        send(.color(kind: .background, color: option.color))
                    }
                }
            }
        } label: {
            menuLabel(Lucide.palette, active: item.active)
        }
        .disabled(!item.enabled)
    }

    /// 菜单按钮的样子：和旁边的图标按钮一样。
    private func menuLabel(_ icon: [String], active: Bool) -> some View {
        NFIconButtonLabel(
            icon: icon, iconSize: 20, strokeWidth: 2,
            color: active ? Sm.blue : chromePath.primaryInk, disabledColor: Sm.faint
        )
        .frame(width: NFChromeMetrics.groupItemWidth, height: NFChromeMetrics.control)
        .background {
            if active {
                Circle()
                    .fill(Sm.accentSoft)
                    .frame(width: 32, height: 32)
            }
        }
        .contentShape(Rectangle())
    }

    /// 行尾固定的一个：收起键盘（玻璃圆），或选中块时的“完成”（玻璃胶囊）。
    @ViewBuilder
    private var trailing: some View {
        if layout.trailing.action == .done {
            Button {
                onAction(.done)
            } label: {
                Text(L("done"))
                    .font(.nf(15, weight: 600))
                    .foregroundStyle(chromePath.primaryInk)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 16)
                    .frame(height: NFChromeMetrics.control)
                    .nfGlassBackground(.interactive, in: Capsule(), solidFill: Sm.surface, stroke: Sm.borderStrong)
            }
            .buttonStyle(.pressable(
                pressedBackground: nil,
                cornerRadius: NFChromeMetrics.control / 2,
                scale: chromePath == .native ? 1 : 0.96,
                disabledOpacity: 0.6
            ))
            .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
        } else {
            NFGlassIconButton(
                Lucide.keyboardOff, label: L("edit_bar_hide_keyboard"), size: NFChromeMetrics.control, iconSize: 20
            ) {
                onAction(.hideKeyboard)
            }
        }
    }
}

/// 胶囊里的一个图标按钮（自己不带玻璃）。生效的格式是蓝图标加浅色圆底（和 `NFGlassBarButton` 的“开着”一样），不可用时变淡。
/// 有方向的图标（缩进、撤销 / 重做）在从右到左的界面里镜像。
private struct NoteEditBarButton: View {
    let icon: [String]
    let label: String
    let active: Bool
    let mirrored: Bool
    let action: () -> Void

    @Environment(\.nfChromePath) private var chromePath
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let ink = active ? Sm.blue : chromePath.primaryInk
        Button(action: action) {
            LucideIcon(icon, size: 20, strokeWidth: 2, color: isEnabled ? ink : Sm.faint, mirrorInRTL: mirrored ? true : nil)
                .frame(width: NFChromeMetrics.groupItemWidth, height: NFChromeMetrics.control)
                .background {
                    if active {
                        Circle()
                            .fill(Sm.accentSoft)
                            .frame(width: 32, height: 32)
                    }
                }
        }
        .buttonStyle(.pressable(
            pressedBackground: Sm.active,
            cornerRadius: NFChromeMetrics.groupItemWidth / 2,
            scale: 1,
            disabledOpacity: 0.6
        ))
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// 按钮的图标（网页同名的 lucide 图标）。菜单（类型、颜色）、AI、行尾的两个不走这里，给一个不会用到的默认值。
private func noteEditBarIcon(_ action: EditBarAction) -> [String] {
    switch action {
    case .insert: return Lucide.plus
    case .turnInto: return Lucide.type
    case .askAi: return Lucide.sparkles
    case .mark(let mark):
        switch mark {
        case .bold: return Lucide.bold
        case .italic: return Lucide.italic
        case .underline: return Lucide.underline
        case .strike: return Lucide.strikethrough
        case .code: return Lucide.code
        }
    case .link: return Lucide.link
    case .color: return Lucide.palette
    case .math: return Lucide.radical
    case .outdent: return Lucide.listIndentDecrease
    case .indent: return Lucide.listIndentIncrease
    case .selectBlock: return Lucide.squareDashedMousePointer
    case .undo: return Lucide.undo2
    case .redo: return Lucide.redo2
    case .moveUp: return Lucide.arrowUp
    case .moveDown: return Lucide.arrowDown
    case .duplicate: return Lucide.copy
    case .delete: return Lucide.trash2
    case .hideKeyboard: return Lucide.keyboardOff
    case .done: return Lucide.check
    }
}

/// 读屏念的名字。
private func noteEditBarLabel(_ action: EditBarAction, linked: Bool) -> String {
    switch action {
    case .insert: return L("edit_bar_insert")
    case .turnInto: return L("edit_bar_turn_into")
    case .askAi: return L("ask_notefable")
    case .mark(let mark):
        switch mark {
        case .bold: return L("edit_bar_bold")
        case .italic: return L("edit_bar_italic")
        case .underline: return L("edit_bar_underline")
        case .strike: return L("edit_bar_strike")
        case .code: return L("edit_bar_code")
        }
    case .link: return L("edit_bar_link")
    case .color: return L("edit_bar_color")
    case .math: return L("edit_bar_math")
    case .outdent: return L("edit_bar_outdent")
    case .indent: return L("edit_bar_indent")
    case .selectBlock: return L("edit_bar_select_block")
    case .undo: return L("edit_bar_undo")
    case .redo: return L("edit_bar_redo")
    case .moveUp: return L("edit_bar_move_up")
    case .moveDown: return L("edit_bar_move_down")
    case .duplicate: return L("edit_bar_duplicate")
    case .delete: return L("edit_bar_delete")
    case .hideKeyboard: return L("edit_bar_hide_keyboard")
    case .done: return L("done")
    }
}

/// 从右到左的界面里要镜像的图标：缩进 / 减少缩进、撤销 / 重做。
private func noteEditBarMirrors(_ action: EditBarAction) -> Bool {
    switch action {
    case .outdent, .indent, .undo, .redo: return true
    default: return false
    }
}

// MARK: - “＋”的块面板

/// 面板里一种块的图标（lucide）。不认识的 key（网页先加了新的块）用加号。Android `blockIcon` 同一张表。
private func noteBlockIcon(_ key: String) -> [String] {
    switch key {
    case "paragraph": return Lucide.type
    case "heading", "toggle_heading": return Lucide.heading1
    case "heading_2", "toggle_heading_2": return Lucide.heading2
    case "heading_3", "toggle_heading_3": return Lucide.heading3
    case "heading_4": return Lucide.heading4
    case "heading_5": return Lucide.heading5
    case "heading_6": return Lucide.heading6
    case "check_list": return Lucide.listTodo
    case "bullet_list": return Lucide.list
    case "numbered_list": return Lucide.listOrdered
    case "toggle_list": return Lucide.listCollapse
    case "code_block": return Lucide.code
    case "quote": return Lucide.textQuote
    case "callout": return Lucide.lightbulb
    case "table_of_contents": return Lucide.tableOfContents
    case "math_block": return Lucide.sigma
    case "math_inline": return Lucide.radical
    case "columns_2": return Lucide.columns2
    case "columns_3": return Lucide.columns3
    case "columns_4": return Lucide.columns4
    case "divider": return Lucide.minus
    case "table": return Lucide.table
    case "image": return Lucide.image
    case "generate_image": return Lucide.imagePlus
    case "video": return Lucide.video
    case "audio": return Lucide.volume2
    case "file": return Lucide.paperclip
    case "whiteboard": return Lucide.shapes
    default: return Lucide.plus
    }
}

/// 从右到左的界面里要镜像的块图标：行首有项目符号 / 箭头 / 引用线的那几个（带数字、对勾的不镜像）。
private func noteBlockIconMirrors(_ key: String) -> Bool {
    switch key {
    case "bullet_list", "toggle_list", "quote", "table_of_contents": return true
    default: return false
    }
}

/// “＋”打开的块面板：最上面在“插入 / 转换”两栏之间切换，下面是搜索框和带图标的网格（手机上两列）。
/// - 插入：网页斜杠菜单的同一份项目（`EditBarMenus.insert`），按 `group` 分组。
/// - 转换：能转换成的类型（`EditBarMenus.turnInto`），光标所在块现在的类型标出来。
/// 选一项就收起，由 `NoteEditBarHost` 发给网页。
@MainActor
private struct NoteEditBlockPicker: View {
    @Binding var mode: EditBarBlockMode
    @Binding var query: String
    /// 打开面板时光标所在块的类型（表格、图片等没有对应类型时是 nil）。
    @Binding var current: String?
    /// 打开面板时光标所在的块能不能换类型（表格单元格里不能）。
    @Binding var convertible: Bool
    let onPick: (EditBarBlockMode, String) -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath
    @FocusState private var searching: Bool

    /// 一格最窄 136：手机上两列，宽的面板（iPad、横屏）里列数跟着变多。
    private static let columns = [GridItem(.adaptive(minimum: 136), spacing: 8, alignment: .top)]

    var body: some View {
        let menus = app.notes.state.editMenus ?? EditBarMenus()
        // 没有能转换的类型（菜单内容还没到）时只有“插入”，不显示切换。
        let canTurnInto = convertible && !menus.turnInto.isEmpty
        let shownMode: EditBarBlockMode = canTurnInto ? mode : .insert
        let groups = menus.blockGroups(shownMode, matching: query)
        VStack(alignment: .leading, spacing: 10) {
            if canTurnInto {
                modeSwitch(shownMode)
            } else {
                Text(L("edit_bar_insert"))
                    .font(.nf(17, weight: 650))
                    .foregroundStyle(Sm.text)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .accessibilityAddTraits(.isHeader)
            }
            searchField
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(groups) { group in
                        if !group.title.isEmpty {
                            Text(group.title)
                                .font(.nf(12, weight: 600))
                                .foregroundStyle(Sm.muted)
                                .lineLimit(1)
                                .padding(.horizontal, 6)
                                .padding(.top, 14)
                                .padding(.bottom, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityAddTraits(.isHeader)
                        }
                        LazyVGrid(columns: Self.columns, alignment: .leading, spacing: 8) {
                            ForEach(group.items) { item in
                                tile(item, mode: shownMode, selected: shownMode == .turnInto && item.key == current)
                            }
                        }
                    }
                    if groups.isEmpty {
                        Text(L("edit_bar_no_results"))
                            .font(.nf(13))
                            .foregroundStyle(Sm.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, 2)
                .padding(.top, 2)
                .padding(.bottom, 16)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            // 换一栏就从最上面开始（不然“转换”一栏可能停在上一栏滚到的位置，看不到现在的类型）。
            .id(shownMode)
        }
        .padding(.top, 22)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        // CI 截图：editor-insert / editor-turninto 等面板进场、网格排好（后者要已经在“转换”一栏）再报就绪。
        .task(id: "\(ScreenshotHooks.sceneTick)-\(groups.isEmpty)-\(shownMode.rawValue)") {
            guard ScreenshotHooks.isActive, let scene = ScreenshotHooks.scene, !groups.isEmpty,
                  scene == .editorInsert || (scene == .editorTurnInto && shownMode == .turnInto) else { return }
            try? await Task.sleep(for: .milliseconds(450))
            if !Task.isCancelled { ScreenshotHooks.markReady(scene) }
        }
    }

    /// “插入 / 转换”的切换：和设置里外观的分段一样的胶囊轨道和滑块，两栏各占一半。只认点按（横向拖动留给面板自己）。
    private func modeSwitch(_ selected: EditBarBlockMode) -> some View {
        let shape = Capsule()
        let trackFill = chromePath == .solid ? Sm.sidebar : Sm.hover
        let nativeThumb = Color(light: 0xD8FFFFFF, dark: 0x29FFFFFF)
        return NFSegmentedControl(
            items: Array(EditBarBlockMode.allCases),
            selection: selected,
            spacing: 2,
            padding: 3,
            thumbShape: shape,
            pressCornerRadius: 18,
            pressScale: 0.97,
            slideEnabled: false,
            onSelect: { option in
                mode = option
            }
        ) { _, _ in
            if chromePath == .native {
                shape.fill(nativeThumb)
            } else {
                shape.fill(Sm.surface)
                    .shadow(color: Color(argb: 0x14000000), radius: 1, x: 0, y: 1)
                    .overlay {
                        shape.stroke(Sm.border, lineWidth: 1)
                            .padding(-0.5)
                    }
            }
        } label: { option, isSelected in
            Text(option == .insert ? L("edit_bar_tab_insert") : L("edit_bar_turn_into"))
                .font(.nf(14, weight: isSelected ? 600 : 500))
                .foregroundStyle(isSelected ? Sm.ink : Sm.muted)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .padding(.horizontal, 10)
                .frame(maxWidth: .infinity, minHeight: 36)
                .contentShape(Rectangle())
        }
        .background(trackFill, in: shape)
        .overlay {
            if chromePath == .solid {
                shape.strokeBorder(Sm.border, lineWidth: 1)
            }
        }
        .padding(.horizontal, 2)
        .accessibilityElement(children: .contain)
    }

    /// 网格里的一格：图标 + 名字，浅色圆角底。“转换”一栏里现在的类型是蓝字、浅蓝底，行尾打勾。
    private func tile(_ item: EditBarMenus.InsertItem, mode: EditBarBlockMode, selected: Bool) -> some View {
        let ink = chromePath == .native ? chromePath.primaryInk : Sm.text
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let fill = selected ? Sm.accentSoft : (chromePath == .native ? Color.primary.opacity(0.055) : Sm.hover)
        return Button {
            onPick(mode, item.key)
        } label: {
            HStack(spacing: 10) {
                LucideIcon(
                    noteBlockIcon(item.key), size: 20, strokeWidth: 2,
                    color: selected ? Sm.blue : Sm.muted, mirrorInRTL: noteBlockIconMirrors(item.key)
                )
                Text(item.title)
                    .font(.nf(15, weight: selected ? 600 : 500))
                    .nfLineHeight(20, fontSize: 15)
                    .foregroundStyle(selected ? Sm.blue : ink)
                    .lineLimit(2)
                    .minimumScaleFactor(0.85)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if selected {
                    LucideIcon(Lucide.check, size: 16, strokeWidth: 2.25, color: Sm.blue)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .background(fill, in: shape)
            .contentShape(shape)
        }
        .buttonStyle(.pressable(cornerRadius: 12))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    /// 胶囊搜索框（和语言菜单的一样）：放大镜 + 输入框 + 清除键。
    private var searchField: some View {
        let shape = Capsule()
        let fill = chromePath == .native ? Color.primary.opacity(0.065) : Sm.surface
        let stroke = searching ? Sm.blue : (chromePath == .solid ? Sm.borderStrong : .clear)
        return HStack(spacing: 8) {
            LucideIcon(Lucide.search, size: 15, color: Sm.muted)
                .allowsHitTesting(false)
            TextField("", text: $query, prompt: Text(L("search")).foregroundStyle(Sm.muted))
                .textFieldStyle(.plain)
                .font(.nf(15))
                .foregroundStyle(Sm.text)
                .tint(Sm.text)
                .lineLimit(1)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.search)
                .focused($searching)
            if !query.isEmpty {
                NFIconButton(Lucide.x, label: L("em_clear_search"), size: 28, iconSize: 14, color: Sm.muted, cornerRadius: 14) {
                    query = ""
                }
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 8)
        .frame(minHeight: 40)
        .background(fill, in: shape)
        .overlay { shape.strokeBorder(stroke, lineWidth: searching ? 2 : 1) }
        .contentShape(shape)
        .onTapGesture { searching = true }
        .padding(2)
        .accessibilityLabel(L("search"))
    }
}
