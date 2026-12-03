import SwiftUI

// 笔记界面里几处共用的小部件（Android ui/NotesUi.kt 里的 RowAction、InkButton、ErrorBar、NoteIcon 和侧栏的小标题）。
// 数值来自网页在 412×915 手机视口下的实测，对照表见 docs/architecture/android-native.md。

/// 拖动排序是从哪个列表开始的（侧栏或首页）。
enum NoteListSurface {
    case drawer
    case home
}

/// 最近一次拖动是从哪个列表开始的。抽屉盖在首页上时两个列表同时在界面里，
/// 失败提示只显示在发起拖动的那个列表里（Android NoteReorder.surface）。
@MainActor
@Observable
final class NoteReorderOrigin {
    static let shared = NoteReorderOrigin()

    var surface: NoteListSurface?

    init() {}
}

/// 侧栏分区小标题（大号清晰层级：14pt/680；支持折叠或跳转至总览页）。
@MainActor
struct SidebarSectionHeading<Trailing: View>: View {
    private let title: String
    private let isOpen: Bool
    private let isFirst: Bool
    private let asNavigationLink: Bool
    private let active: Bool
    private let onToggle: () -> Void
    private let trailing: Trailing

    init(
        title: String,
        isOpen: Bool,
        isFirst: Bool = false,
        asNavigationLink: Bool = false,
        active: Bool = false,
        onToggle: @escaping () -> Void,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.isOpen = isOpen
        self.isFirst = isFirst
        self.asNavigationLink = asNavigationLink
        self.active = active
        self.onToggle = onToggle
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 5) {
                    Text(title)
                        .font(.nf(14, weight: 680))
                        .nfLineHeight(18, fontSize: 14)
                        .foregroundStyle(active ? Sm.ink : Sm.ink.opacity(0.80))
                        .lineLimit(1)
                    LucideIcon(
                        asNavigationLink ? Lucide.chevronRight : (isOpen ? Lucide.chevronDown : Lucide.chevronRight),
                        size: 13,
                        strokeWidth: 2.1,
                        color: active ? Sm.ink : Sm.muted
                    )
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
                .background(active ? Sm.activeRow : Color.clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 8))
            .accessibilityAddTraits(active ? [.isHeader, .isSelected] : .isHeader)
            .accessibilityLabel(asNavigationLink ? title : (isOpen ? L("pg_collapse_title", title) : L("pg_expand_title", title)))
            trailing
        }
        .padding(.top, isFirst ? 10 : 18)
        .padding(.bottom, 4)
        .padding(.leading, 4)
        .padding(.trailing, 2)
    }
}

extension SidebarSectionHeading where Trailing == EmptyView {
    init(
        title: String,
        isOpen: Bool,
        isFirst: Bool = false,
        asNavigationLink: Bool = false,
        active: Bool = false,
        onToggle: @escaping () -> Void
    ) {
        self.init(
            title: title,
            isOpen: isOpen,
            isFirst: isFirst,
            asNavigationLink: asNavigationLink,
            active: active,
            onToggle: onToggle
        ) {
            EmptyView()
        }
    }
}

/// 数量胶囊（工作区首页分组标题使用）。
struct NotesCountPill: View {
    let count: Int

    var body: some View {
        Text(String(count))
            .font(.nf(11, weight: 620).monospacedDigit())
            .nfLineHeight(14, fontSize: 11)
            .foregroundStyle(Sm.countText)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .frame(minWidth: 20, minHeight: 18)
            .background(Sm.countBg, in: Capsule())
            .layoutPriority(1)
    }
}

/// 行右侧的小按钮（网页 .chat-row-action）：25.6 见方、圆角 4、灰色图标，右距 3.2。触屏上常显。
/// 新建按钮外面的一层（网页 NewPageButton，Android `NewPageMenuAnchor`，#168）：能新建的类型（[kinds]）只有一种且无附加项时
/// 点击直接建它，否则使用系统原生 Liquid Glass 菜单（笔记 / 白板 / 幻灯片 / 用 AI 生成 / 导入 PowerPoint）。
@MainActor
struct NewPageMenuAnchor<LabelContent: View>: View {
    private let kinds: [PageKind]
    private let label: String
    private let onCreate: (PageKind) -> Void
    private let onGenerate: (() -> Void)?
    private let onImportPptx: (() -> Void)?
    private let labelContent: () -> LabelContent
    @Environment(AppEnvironment.self) private var app

    init(
        kinds: [PageKind],
        label: String,
        onCreate: @escaping (PageKind) -> Void,
        onGenerate: (() -> Void)? = nil,
        onImportPptx: (() -> Void)? = nil,
        @ViewBuilder labelContent: @escaping () -> LabelContent
    ) {
        self.kinds = kinds
        self.label = label
        self.onCreate = onCreate
        self.onGenerate = onGenerate
        self.onImportPptx = onImportPptx
        self.labelContent = labelContent
    }

    var body: some View {
        let showGenerate = onGenerate != nil
        let showImportPptx = onImportPptx != nil && kinds.contains(.slides)
        if kinds.count > 1 || showGenerate || showImportPptx {
            Menu {
                ForEach(kinds, id: \.self) { kind in
                    Button {
                        onCreate(kind)
                    } label: {
                        NFMenuLabel(title: L(kinds.count > 1 ? pageKindLabel(kind) : pageKindNewLabel(kind)), icon: pageKindIcon(kind))
                    }
                }
                if showGenerate || showImportPptx {
                    Divider()
                }
                if let onGenerate {
                    Button(action: onGenerate) {
                        NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
                    }
                }
                if showImportPptx, let onImportPptx {
                    Button(action: onImportPptx) {
                        NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                    }
                }
            } label: {
                labelContent()
            }
            .accessibilityLabel(label)
        } else {
            Button {
                onCreate(kinds.first ?? .note)
            } label: {
                labelContent()
            }
            .buttonStyle(.pressable(cornerRadius: 4, scale: 0.97))
            .accessibilityLabel(label)
        }
    }
}

/// 侧栏的页面类型分区标题（Notes / Whiteboards / Slides）：静谧可折叠小标题 + 右侧轻量 "+"。
@MainActor
struct NotesSectionHeading: View {
    let kind: PageKind
    let isOpen: Bool
    let busy: Bool
    let onToggle: () -> Void
    let onCreate: () -> Void
    var onGenerate: (() -> Void)? = nil
    var onImportPptx: (() -> Void)? = nil
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let name = L(pageKindSectionLabel(kind))
        let showImportPptx = kind == .slides && onImportPptx != nil
        SidebarSectionHeading(title: name, isOpen: isOpen, isFirst: false, onToggle: onToggle) {
            if onGenerate != nil || showImportPptx {
                let label = L(pageKindNewLabel(kind))
                Menu {
                    Button(action: onCreate) {
                        NFMenuLabel(title: label, icon: pageKindIcon(kind))
                    }
                    Divider()
                    if let onGenerate {
                        Button(action: onGenerate) {
                            NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
                        }
                    }
                    if showImportPptx, let onImportPptx {
                        Button(action: onImportPptx) {
                            NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                        }
                    }
                } label: {
                    LucideIcon(Lucide.plus, size: 15, strokeWidth: 2, color: Sm.muted)
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .disabled(busy)
                .accessibilityLabel(label)
            } else {
                NFIconButton(Lucide.plus, label: L(pageKindNewLabel(kind)), size: 36, iconSize: 15, color: Sm.muted, cornerRadius: 8, action: onCreate)
                    .disabled(busy)
            }
        }
    }
}

struct NoteRowActionLabel: View {
    let icon: [String]
    let iconSize: CGFloat

    var body: some View {
        LucideIcon(icon, size: iconSize, strokeWidth: 2, color: Sm.muted)
            .frame(width: 25.6, height: 25.6)
            .contentShape(Rectangle())
            .padding(.trailing, 3.2)
    }
}

struct NoteRowAction: View {
    private let icon: [String]
    private let iconSize: CGFloat
    private let label: String
    private let action: () -> Void

    init(icon: [String], iconSize: CGFloat, label: String, action: @escaping () -> Void) {
        self.icon = icon
        self.iconSize = iconSize
        self.label = label
        self.action = action
    }

    var body: some View {
        NFIconButton(icon, label: label, size: 25.6, iconSize: iconSize, cornerRadius: 4, action: action)
            .padding(.trailing, 3.2)
    }
}

/// `.notion-sidebar-action.is-subtle`（手机）：侧栏最下面工具区的导入 Markdown / 回收站行。
/// 高 40、圆角 8、左右内边距 10、图标 15 + 间距 8.8 + 14 / 500 灰字。
struct NotesSidebarActionRow: View {
    private let icon: [String]
    private let title: String
    private let action: () -> Void

    init(icon: [String], title: String, action: @escaping () -> Void) {
        self.icon = icon
        self.title = title
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                LucideIcon(icon, size: 15, color: Sm.muted)
                Text(title)
                    .font(.nf(14, weight: 480))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity)
            .frame(height: 40)
        }
        .buttonStyle(.pressable(cornerRadius: 10, scale: 0.98))
    }
}

/// `.notes-empty-new`：圆角 8、墨色底、左右 12、图标 16 + 间距 6、14 / 550 白字。首页的“新笔记”高 40，空状态里高 32。
struct NotesInkButton: View {
    private let title: String
    private let height: CGFloat
    private let icon: [String]
    private let action: () -> Void

    init(_ title: String, height: CGFloat, icon: [String] = Lucide.plus, action: @escaping () -> Void) {
        self.title = title
        self.height = height
        self.icon = icon
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                LucideIcon(icon, size: 16, color: Sm.onInk)
                Text(title)
                    .font(.nf(14, weight: 550))
                    .foregroundStyle(Sm.onInk)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .frame(height: height)
        }
        .buttonStyle(.pressable(background: Sm.ink, pressedBackground: Sm.inkHover, cornerRadius: 8, scale: 0.97))
    }
}

/// `.notion-error`：浅红底、#933b34、圆角 4.8、内边距 8.8×10.4、12.8 的字；`onRetry` 不为 nil 时右边有“重试”。
struct NotesErrorBar: View {
    private let text: String
    private let onRetry: (() -> Void)?

    init(_ text: String, onRetry: (() -> Void)? = nil) {
        self.text = text
        self.onRetry = onRetry
    }

    var body: some View {
        HStack(spacing: 12) {
            Text(text)
                .font(.nf(12.8))
                .foregroundStyle(Sm.errorText)
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let onRetry {
                NotionButton(L("retry"), action: onRetry)
            }
        }
        .padding(.horizontal, 10.4)
        .padding(.vertical, 8.8)
        .background(Sm.errorBackground, in: RoundedRectangle(cornerRadius: 4.8))
    }
}

/// 笔记图标：设置了表情 / 上传的图片就显示它，否则是页面类型的图标（`pageKindIcon`：笔记 FileText、白板 Shapes、幻灯片 Presentation，
/// 网页 NoteIcon 的 fallback = PageKindIcon）。表情和图标的大小分开给（回收站里是 17 / 16）。
struct NoteIconGlyph: View {
    private let icon: String?
    private let emojiSize: CGFloat
    private let iconSize: CGFloat
    private let color: Color
    private let kind: PageKind

    init(_ icon: String?, emojiSize: CGFloat, iconSize: CGFloat, color: Color = Sm.muted, kind: PageKind = .note) {
        self.icon = icon
        self.emojiSize = emojiSize
        self.iconSize = iconSize
        self.color = color
        self.kind = kind
    }

    var body: some View {
        Group {
            if let image = NoteIcons.imagePath(icon) {
                RemoteImage(path: image)
                    .frame(width: emojiSize, height: emojiSize)
                    .clipShape(RoundedRectangle(cornerRadius: 3))
            } else if let icon, !icon.isEmpty {
                Text(icon)
                    .font(.system(size: emojiSize))
                    .lineLimit(1)
                    .fixedSize()
            } else {
                LucideIcon(pageKindIcon(kind), size: iconSize, color: color)
            }
        }
        .accessibilityHidden(true)
    }
}

extension View {
    /// 侧栏选中行的柔和无边框圆角高亮（#287：移除描边、投影与 3pt 竖条）。
    func sidebarActiveRow(active: Bool, cornerRadius: CGFloat = 10) -> some View {
        modifier(SidebarActiveRowModifier(active: active, cornerRadius: cornerRadius))
    }

    /// `.notes-group-members` / `.notes-subpages`：项目里的笔记、展开的子页面。左距 12、1px 竖线、内左距 4。
    func notesIndentedMembers() -> some View {
        self
            .padding(.leading, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Sm.border)
                    .frame(width: 1)
                    .accessibilityHidden(true)
            }
            .padding(.leading, 12)
    }
}

private struct SidebarActiveRowModifier: ViewModifier {
    let active: Bool
    let cornerRadius: CGFloat

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        content
            .background {
                if active {
                    shape.fill(Sm.activeRow)
                }
            }
    }
}
