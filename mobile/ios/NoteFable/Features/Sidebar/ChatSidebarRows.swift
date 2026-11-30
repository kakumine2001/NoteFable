import SwiftUI

// 侧栏聊天部分的行和小部件（Android ui/ChatSidebar.kt 的 SessionRow / ProjectRow / SectionLabel / ProjectsHeading / RowAction）。

// MARK: - 小标题和说明

/// 分区小标题的字（网页 `.chat-section-label`：高对比 UI 字体 13 / 620）。
private struct SectionLabelText: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.nf(13, weight: 620))
            .nfLineHeight(18, fontSize: 13)
            .foregroundStyle(Sm.sectionTitle)
            .lineLimit(1)
    }
}

/// `.chat-section-label`：徽章 + 高对比标题 + 数量胶囊，整行宽。"Pinned"、"Chats"。
struct ChatSectionLabel: View {
    private let text: String
    private let badgeIcon: [String]
    private let badgeBackground: Color
    private let badgeIconColor: Color
    private let badgeBorder: Color?
    private let count: Int

    init(
        _ text: String,
        badgeIcon: [String],
        badgeBackground: Color,
        badgeIconColor: Color,
        badgeBorder: Color? = nil,
        count: Int = 0
    ) {
        self.text = text
        self.badgeIcon = badgeIcon
        self.badgeBackground = badgeBackground
        self.badgeIconColor = badgeIconColor
        self.badgeBorder = badgeBorder
        self.count = count
    }

    var body: some View {
        HStack(spacing: 6) {
            SidebarSectionBadge(icon: badgeIcon, background: badgeBackground, iconColor: badgeIconColor, border: badgeBorder)
            SectionLabelText(text: text)
            if count > 0 {
                NotesCountPill(count: count)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 6)
        .padding(.bottom, 6)
        .accessibilityAddTraits(.isHeader)
    }
}

/// `.chat-project-heading`：与小标题同款，带文件夹徽章与数量胶囊，右侧“新项目”＋（40 的按钮，图标 15）。
struct ChatProjectsHeading: View {
    private let count: Int
    private let onCreate: () -> Void

    init(count: Int = 0, onCreate: @escaping () -> Void) {
        self.count = count
        self.onCreate = onCreate
    }

    var body: some View {
        HStack(spacing: 6) {
            SidebarSectionBadge(icon: Lucide.folder, background: Sm.countBg, iconColor: Sm.sectionTitle)
            SectionLabelText(text: L("projects"))
                .accessibilityAddTraits(.isHeader)
            if count > 0 {
                NotesCountPill(count: count)
            }
            Spacer(minLength: 0)
            NFIconButton(Lucide.plus, label: L("new_project"), iconSize: 15, color: Sm.tabMuted, action: onCreate)
                .padding(.vertical, -4.8)
        }
        .padding(.leading, 6)
        .padding(.trailing, 2)
        .padding(.bottom, 4)
    }
}

/// 列表里的小字说明（12 / 行高 16，左右 8）：项目读取失败、"No chats"。
struct SidebarSmallNote: View {
    private let text: String
    private let color: Color
    private let vertical: CGFloat

    init(_ text: String, color: Color, vertical: CGFloat = 0) {
        self.text = text
        self.color = color
        self.vertical = vertical
    }

    var body: some View {
        Text(text)
            .font(.nf(12))
            .nfLineHeight(16, fontSize: 12)
            .foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .padding(.vertical, vertical)
    }
}

// MARK: - 聊天行

/// 聊天行（高 44、圆角 6.4）：图标区 40（左距 2，表情或 MessageSquareText 15，点开表情选择器）、标题 14 / 20（右距 8，
/// 点按打开）、“更多” 40（图标 16，右距 3.2）。当前行浅蓝底、字重 550、左侧 3px 蓝条（上下各缩 7.2）。
/// 行上没有单独的置顶按钮，置顶收在“更多”菜单里。
/// 长按整行（系统的做法）：按住不动出系统菜单（和“更多”同一组项目）和聊天的预览；按住后拖动是排序 / 移进项目。
struct ChatSessionRow: View {
    let session: SessionSummary
    let active: Bool
    /// 这一行正在移动：不能拖。
    let moveBusy: Bool
    /// 拖动失败的原因（显示在行下方）。
    let errorText: String?
    let reorder: ReorderDragController
    let onOpen: () -> Void
    let onAction: (ChatAction) -> Void

    @Environment(AppEnvironment.self) private var app
    @State private var pickerOpen = false

    var body: some View {
        let line = reorder.dropLine(session.id)
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        HStack(spacing: 0) {
            iconButton
            titleButton
            moreButton
        }
        .padding(.leading, 4)
        .frame(height: 42)
        .overlay(alignment: .top) {
            if line.before { ReorderDropLine() }
        }
        .overlay(alignment: .bottom) {
            if line.after { ReorderDropLine() }
        }
        .clipShape(shape)
        .sidebarActiveRow(active: active, accent: Sm.blue, cornerRadius: 12)
        .contentShape(.contextMenuPreview, shape)
        .contentShape(.dragPreview, shape)
        .modifier(ChatRowContextMenu(session: session, app: app, onAction: onAction, loadPreview: loadPreview))
        .reorderSystemDrag(session.id, in: reorder, locked: moveBusy) {
            dragPreview
        }
        .reorderRow(session.id, in: reorder, showsDropLine: false)
        .reorderError(errorText) { app.sidebar.dismissReorderError() }
    }

    /// 预览里的历史：读不到（离线、聊天刚被删）时只显示标题。
    private var loadPreview: @MainActor (String) async -> [MessageDto]? {
        let api = app.api
        return { id in try? await api.messages(sessionId: id) }
    }

    /// 拖动时跟着手指走的那一块：图标 + 标题，和行一样高。
    private var dragPreview: some View {
        HStack(spacing: 0) {
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 40, glyph: 15)
            Text(session.title)
                .font(.nf(14, weight: 600))
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
                .padding(.trailing, 16)
        }
        .padding(.leading, 6)
        .frame(height: 42)
        .frame(maxWidth: 280, alignment: .leading)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    /// 图标按钮 40×40（左距 2、圆角 8）：表情 15 或 MessageSquareText 15 灰，点开表情选择器。
    private var iconButton: some View {
        Button {
            pickerOpen.toggle()
        } label: {
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 40, glyph: 15)
        }
        .buttonStyle(.pressable(background: pickerOpen ? Sm.hover : Color.clear, cornerRadius: 8))
        .accessibilityLabel(L("em_change_icon_of", session.title))
        .emojiPicker(isPresented: $pickerOpen, current: session.icon) { icon in
            app.chat.changeSessionIcon(session.id, icon)
        }
        .padding(.leading, 2)
    }

    /// 标题区：点按打开。拖完那一下到的点按不算数（网页 suppressClick）。
    private var titleButton: some View {
        Button {
            if !reorder.swallowsTap() { onOpen() }
        } label: {
            Text(session.title)
                .font(.nf(14, weight: active ? 600 : 400))
                .foregroundStyle(active ? Sm.ink : Sm.text)
                .lineLimit(1)
                .padding(.trailing, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 42)
                .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 0))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("sidebar.chatRow.\(session.id)")
    }

    private var moreButton: some View {
        let label = L("sb_actions_for_title", session.title)
        return Menu {
            ChatSessionMenuItems(session: session, onAction: onAction)
        } label: {
            LucideIcon(Lucide.moreHorizontal, size: 16, strokeWidth: 2, color: Sm.muted)
                .frame(width: 40, height: 40)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(label)
        .padding(.trailing, 3.2)
    }
}

/// 聊天行的长按菜单。菜单和预览由系统单独托管：环境对象显式传进去。
private struct ChatRowContextMenu: ViewModifier {
    let session: SessionSummary
    let app: AppEnvironment
    let onAction: (ChatAction) -> Void
    let loadPreview: @MainActor (String) async -> [MessageDto]?

    func body(content: Content) -> some View {
        #if DEBUG
        // TEMP（诊断用，合并前删）：不带自定义预览的菜单。
        if UserDefaults.standard.bool(forKey: "NFChatRowPlainMenu") {
            content.contextMenu {
                ChatSessionMenuItems(session: session, onAction: onAction)
                    .environment(app)
            }
        } else {
            full(content)
        }
        #else
        full(content)
        #endif
    }

    private func full(_ content: Content) -> some View {
        content.contextMenu {
            ChatSessionMenuItems(session: session, onAction: onAction)
                .environment(app)
        } preview: {
            ChatSessionPreview(session: session, load: loadPreview)
        }
    }
}

/// 聊天行的“更多”菜单与聊天顶栏“…”共用的系统原生 Liquid Glass 菜单项。
@MainActor
struct ChatSessionMenuItems: View {
    let session: SessionSummary
    var onChangeIcon: (() -> Void)? = nil
    let onAction: (ChatAction) -> Void

    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let pinned = session.pinned
        let pinBusy = app.sidebar.state.pinBusy.contains(session.id)
        if let onChangeIcon {
            Button(action: onChangeIcon) {
                NFMenuLabel(title: L("em_change_chat_icon"), icon: Lucide.smile)
            }
            Divider()
        }
        Button {
            let sidebar = app.sidebar
            let systemText = app.systemText
            let id = session.id
            Task { @MainActor in
                if let error = await sidebar.setPinned(id, !pinned) {
                    Toast.show(sidebarErrorText(error, systemText), long: true)
                }
            }
        } label: {
            NFMenuLabel(title: L(pinned ? "sb_unpin" : "sb_pin"), icon: pinned ? Lucide.pinOff : Lucide.pin)
        }
        .disabled(pinBusy)
        Button {
            onAction(.rename(session))
        } label: {
            NFMenuLabel(title: L("sb_rename"), icon: Lucide.pencil)
        }
        Button {
            onAction(.move(session))
        } label: {
            NFMenuLabel(title: L("move_to_project"), icon: Lucide.folderInput)
        }
        Divider()
        Button(role: .destructive) {
            onAction(.delete(session))
        } label: {
            NFMenuLabel(title: L("sb_delete_"), icon: Lucide.trash2)
        }
    }
}

// MARK: - 项目行

/// 项目行（高 44、圆角 10）：折叠箭头 13 + 文件夹 15 + 名称 14（间距 6.4，左右 3.2），有共通指示 / 参考笔记时名称后加 ScrollText 12 浅灰；
/// 右侧“在项目里新建聊天”＋ 和系统原生菜单“更多”。整行是投放区：把聊天拖到上面就移进这个项目。
struct ChatProjectRow: View {
    let project: ChatProjectSummary
    let collapsed: Bool
    let reorder: ReorderDragController
    let onToggle: () -> Void
    let onNewChat: () -> Void
    let onAction: (ChatAction) -> Void

    var body: some View {
        let hint = projectHint(project)
        HStack(spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: 6.4) {
                    LucideIcon(collapsed ? Lucide.chevronRight : Lucide.chevronDown, size: 13, color: Sm.text)
                    LucideIcon(Lucide.folder, size: 15, color: Sm.text)
                    Text(project.name)
                        .font(.nf(14))
                        .foregroundStyle(Sm.text)
                        .lineLimit(1)
                    if !hint.isEmpty {
                        LucideIcon(Lucide.scrollText, size: 12, color: Sm.faint)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 3.2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .accessibilityLabel(hint.isEmpty ? project.name : "\(project.name) (\(hint))")

            NFIconButton(Lucide.plus, label: L("sb_new_chat_in_name", project.name), iconSize: 16, cornerRadius: 8, action: onNewChat)
                .padding(.trailing, 3.2)

            Menu {
                Button {
                    onAction(.projectSettings(project))
                } label: {
                    NFMenuLabel(title: L("sb_project_settings"), icon: Lucide.settings2)
                }
                Button {
                    onAction(.renameProject(project))
                } label: {
                    NFMenuLabel(title: L("rename_project"), icon: Lucide.pencil)
                }
                Divider()
                Button(role: .destructive) {
                    onAction(.deleteProject(project))
                } label: {
                    NFMenuLabel(title: L("delete_project"), icon: Lucide.trash2)
                }
            } label: {
                LucideIcon(Lucide.moreHorizontal, size: 16, strokeWidth: 2, color: Sm.muted)
                    .frame(width: 40, height: 40)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L("sb_actions_for_project", project.name))
            .padding(.trailing, 3.2)
        }
        .frame(height: 44)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .reorderDropZone(project.id, in: reorder)
    }
}
