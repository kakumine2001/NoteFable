import SwiftUI

// 笔记编辑器的原生编辑栏（docs/architecture/notes-flow.md 的“原生编辑栏”；Android 是键盘上方的 Material 3 工具栏）。
// 键盘上方浮着一条 Liquid Glass 胶囊：一行横向滚动的图标按钮（书写格式、插入块、块操作），行尾是不随着滚动的一个玻璃键
// （收起键盘；选中块时是“完成”）。没有键盘时（选中了块）贴着底部安全区。
// - 放什么、哪些置灰 / 高亮由 Core 的 `EditBarLayout.make` 决定（和网页约定的那张表相同），这里只照着画。
// - “类型”“颜色”是系统原生 `Menu`（`NFMenu`，当前项打勾）；胶囊不放进 `NFGlassContainer`（系统 `Menu` 在
//   `GlassEffectContainer` 里收起时会闪）。“＋”是带搜索的 `.nfSheet`，“链接”是 `nfDialog`。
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
    /// 在“＋”的列表里选中的一项：等列表收起、第一响应者回到 WebView 再插入。
    @State private var pendingInsert: String? = nil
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
            NoteEditInsertPicker(query: $insertQuery) { key in
                pendingInsert = key
                insertOpen = false
            }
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
            pendingInsert = nil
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

    /// “＋”的列表收起了：选了一项就插入（网页在光标所在的位置插入，和斜杠菜单选中它一样）。
    private func finishInsert() {
        insertQuery = ""
        // 没选就关掉（划走、点外面）也把第一响应者还给 WebView：光标和键盘回到原来的地方，接着打字。
        editorPool.controller?.focusWebView()
        guard let key = pendingInsert else { return }
        pendingInsert = nil
        app.notes.editCommand(.insert(key: key))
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

// MARK: - “＋”的列表

/// “＋”打开的列表（网页斜杠菜单的同一份项目，`EditBarMenus.insert`）：上面是搜索框，下面按 `group` 分组；选一项就收起并插入。
@MainActor
private struct NoteEditInsertPicker: View {
    @Binding var query: String
    let onPick: (String) -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath
    @FocusState private var searching: Bool

    var body: some View {
        let groups = (app.notes.state.editMenus ?? EditBarMenus()).insertGroups(matching: query)
        VStack(alignment: .leading, spacing: 10) {
            Text(L("edit_bar_insert"))
                .font(.nf(17, weight: 650))
                .foregroundStyle(Sm.text)
                .lineLimit(1)
                .padding(.horizontal, 6)
                .accessibilityAddTraits(.isHeader)
            searchField
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(groups) { group in
                        if !group.title.isEmpty {
                            Text(group.title)
                                .font(.nf(12, weight: 600))
                                .foregroundStyle(Sm.muted)
                                .lineLimit(1)
                                .padding(.horizontal, 12)
                                .padding(.top, 10)
                                .padding(.bottom, 4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .accessibilityAddTraits(.isHeader)
                        }
                        ForEach(group.items) { item in
                            row(item)
                        }
                    }
                    if groups.isEmpty {
                        Text(L("edit_bar_no_results"))
                            .font(.nf(13))
                            .foregroundStyle(Sm.muted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.bottom, 16)
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .padding(.top, 22)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func row(_ item: EditBarMenus.InsertItem) -> some View {
        let ink = chromePath == .native ? chromePath.primaryInk : Sm.text
        return Button {
            onPick(item.key)
        } label: {
            Text(item.title)
                .font(.nf(15))
                .nfLineHeight(21, fontSize: 15)
                .foregroundStyle(ink)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 9.6)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 12))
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
