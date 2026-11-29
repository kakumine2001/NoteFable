import SwiftUI

// 操作菜单的统一写法：把菜单写成一组数据（`NFMenuSection` / `NFMenuItem`），交给 `NFMenu` / `NFIconMenu` 显示。
// 外观全部由系统的 `Menu` 负责：iOS 26+ 是 Liquid Glass，iOS 17–18 是系统菜单，“降低透明度”等辅助功能也跟着系统走。
// 新加菜单或菜单项只写数据，不要自己画弹出框、行和底色。
//
// ```swift
// NFIconMenu(Lucide.ellipsis, label: L("answer_more_options")) {
//     NFMenuSection {
//         NFMenuItem(L("regenerate"), icon: Lucide.refreshCw) { regenerate() }
//         if saved { NFMenuItem(L("answer_open_saved_page"), icon: Lucide.arrowUpRight) { open() } }
//         NFMenuItem(L("create_image"), subtitle: L("create_image_desc"), icon: Lucide.imagePlus, isOn: imageMode) { toggle() }
//     }
//     NFMenuSection {
//         NFMenuItem(L("sb_delete_"), icon: Lucide.trash2, role: .destructive) { delete() }
//     }
// }
// ```

/// 菜单的一项。`isOn` 不是 nil 时是开关（开着的打勾）；`subtitle` 是标题下面的灰色小字。
/// 动作在系统菜单收起的那一轮之后执行，所以里面可以直接弹对话框、`.fileExporter` 或换页。
struct NFMenuItem: Identifiable {
    enum Role {
        case normal
        /// 红字（删除、移到回收站）。
        case destructive
    }

    let id: String
    let title: String
    let subtitle: String?
    let icon: [String]?
    let role: Role
    let isOn: Bool?
    let isEnabled: Bool
    /// 点了以后菜单不收起（连续切换的开关）。
    let keepsMenuOpen: Bool
    let action: @MainActor () -> Void

    /// `id` 不给时用标题（同一个菜单里标题不会重复）；标题会变的项（“保存中…”）给一个固定的 `id`。
    init(
        _ title: String,
        id: String? = nil,
        subtitle: String? = nil,
        icon: [String]? = nil,
        role: Role = .normal,
        isOn: Bool? = nil,
        isEnabled: Bool = true,
        keepsMenuOpen: Bool = false,
        action: @escaping @MainActor () -> Void
    ) {
        self.id = id ?? title
        self.title = title
        self.subtitle = subtitle
        self.icon = icon
        self.role = role
        self.isOn = isOn
        self.isEnabled = isEnabled
        self.keepsMenuOpen = keepsMenuOpen
        self.action = action
    }
}

/// 菜单的一段：段与段之间系统自己画分隔；`title` 是段上方的小标题。
struct NFMenuSection: Identifiable {
    let id: Int
    let title: String?
    let items: [NFMenuItem]

    init(_ title: String? = nil, @NFMenuBuilder<NFMenuItem> items: () -> [NFMenuItem]) {
        self.id = 0
        self.title = title
        self.items = items()
    }

    fileprivate init(id: Int, title: String?, items: [NFMenuItem]) {
        self.id = id
        self.title = title
        self.items = items
    }
}

/// 让菜单的数据能用 `if` / `if let` / `for` 来写。
@resultBuilder
enum NFMenuBuilder<Element> {
    static func buildExpression(_ element: Element) -> [Element] { [element] }
    static func buildExpression(_ elements: [Element]) -> [Element] { elements }
    static func buildBlock(_ parts: [Element]...) -> [Element] { parts.flatMap { $0 } }
    static func buildOptional(_ part: [Element]?) -> [Element] { part ?? [] }
    static func buildEither(first part: [Element]) -> [Element] { part }
    static func buildEither(second part: [Element]) -> [Element] { part }
    static func buildArray(_ parts: [[Element]]) -> [Element] { parts.flatMap { $0 } }
}

/// 系统菜单里的内容。一般用 `NFMenu` / `NFIconMenu`；要和别的原生菜单内容（`Picker` 等）混排时直接放进 `Menu { }`。
/// 菜单的数据在这个视图自己的 `body` 里才算：数据读到的状态变了只重画菜单内容，不重画放按钮的那个视图。
@MainActor
struct NFMenuItems: View {
    private let build: () -> [NFMenuSection]

    init(@NFMenuBuilder<NFMenuSection> _ sections: @escaping () -> [NFMenuSection]) {
        self.build = sections
    }

    var body: some View {
        // 空的段不显示；按位置重新编号，保证 `ForEach` 的标识不重复。
        let sections = build().filter { !$0.items.isEmpty }.enumerated().map { index, section in
            NFMenuSection(id: index, title: section.title, items: section.items)
        }
        ForEach(sections) { section in
            if let title = section.title {
                Section(title) { rows(section.items) }
            } else {
                Section { rows(section.items) }
            }
        }
    }

    private func rows(_ items: [NFMenuItem]) -> some View {
        ForEach(items) { item in
            NFMenuRow(item: item)
        }
    }
}

@MainActor
private struct NFMenuRow: View {
    let item: NFMenuItem

    var body: some View {
        Group {
            if let isOn = item.isOn {
                Toggle(isOn: Binding(get: { isOn }, set: { _ in run() })) { label }
            } else {
                Button(role: item.role == .destructive ? .destructive : nil) { run() } label: { label }
            }
        }
        .menuActionDismissBehavior(item.keepsMenuOpen ? .disabled : .automatic)
        .disabled(!item.isEnabled)
    }

    @ViewBuilder
    private var label: some View {
        if let icon = item.icon {
            Label {
                texts
            } icon: {
                Image(uiImage: NFMenuIcons.template(icon))
            }
        } else {
            texts
        }
    }

    /// 系统菜单把第二个 `Text` 当作副标题。
    @ViewBuilder
    private var texts: some View {
        Text(item.title)
        if let subtitle = item.subtitle {
            Text(subtitle)
        }
    }

    private func run() {
        let action = item.action
        if item.keepsMenuOpen {
            action()
        } else {
            // 等系统菜单收起的那一轮过去再执行。
            _ = Task { @MainActor in action() }
        }
    }
}

/// 系统原生菜单（iOS 26+ Liquid Glass）。`label` 是点开它的按钮的样子；项目按写的顺序排，不因为往上弹而倒过来。
/// 要放在 `NFGlassContainer` 外面（系统 `Menu` 放在 `GlassEffectContainer` 里收起时会闪，FORUM 826863）；
/// 按钮在玻璃卡里面时，在卡里占位、把菜单叠在容器外面（`ChatComposer` 的「＋」）。
@MainActor
struct NFMenu<MenuLabel: View>: View {
    private let accessibilityLabel: String
    private let sections: () -> [NFMenuSection]
    private let label: MenuLabel

    init(
        _ accessibilityLabel: String,
        @NFMenuBuilder<NFMenuSection> sections: @escaping () -> [NFMenuSection],
        @ViewBuilder label: () -> MenuLabel
    ) {
        self.accessibilityLabel = accessibilityLabel
        self.sections = sections
        self.label = label()
    }

    var body: some View {
        Menu {
            NFMenuItems(sections)
        } label: {
            label
        }
        .menuOrder(.fixed)
        .accessibilityLabel(accessibilityLabel)
    }
}

/// 图标按钮点开的菜单：按钮和 `NFIconButton` 同样的尺寸参数（透明底、Muted 色的 Lucide 图标），不可用时图标变淡。
@MainActor
struct NFIconMenu: View {
    private let icon: [String]
    private let label: String
    private let size: CGFloat
    private let iconSize: CGFloat
    private let strokeWidth: CGFloat
    private let color: Color
    private let disabledColor: Color
    private let sections: () -> [NFMenuSection]

    init(
        _ icon: [String],
        label: String,
        size: CGFloat = 40,
        iconSize: CGFloat = 20,
        strokeWidth: CGFloat = 2,
        color: Color = Sm.muted,
        disabledColor: Color = Sm.faint,
        @NFMenuBuilder<NFMenuSection> sections: @escaping () -> [NFMenuSection]
    ) {
        self.icon = icon
        self.label = label
        self.size = size
        self.iconSize = iconSize
        self.strokeWidth = strokeWidth
        self.color = color
        self.disabledColor = disabledColor
        self.sections = sections
    }

    var body: some View {
        NFMenu(label, sections: sections) {
            NFIconButtonLabel(icon: icon, iconSize: iconSize, strokeWidth: strokeWidth, color: color, disabledColor: disabledColor)
                .frame(width: size, height: size)
                .contentShape(Rectangle())
        }
    }
}
