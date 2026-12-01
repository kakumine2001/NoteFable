import SwiftUI

// 侧栏聊天部分的行和小部件（#287 极简纯文字聊天行 + 单一安静项目菜单）。

// MARK: - 小字说明

/// 列表里的小字说明（12 / 行高 16，左右 12）：项目读取失败、"No chats"。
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
            .padding(.horizontal, 12)
            .padding(.vertical, vertical)
    }
}

// MARK: - 聊天行

/// 聊天行（高 44、圆角 10）：图标按钮（自动 / 手动 Emoji 或单色气泡，点开表情选择器）+ 15pt 标题，无行尾常驻 "..."。
/// 当前行柔和无边框圆角底色；长按弹出系统原生 Liquid Glass 菜单与实时预览，按住拖动排序 / 移入项目。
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
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        HStack(spacing: 0) {
            iconButton
            titleButton
        }
        .overlay(alignment: .top) {
            if line.before { ReorderDropLine() }
        }
        .overlay(alignment: .bottom) {
            if line.after { ReorderDropLine() }
        }
        .clipShape(shape)
        .sidebarActiveRow(active: active, cornerRadius: 10)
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
        HStack(spacing: 4) {
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 28, glyph: 15, color: Sm.muted)
            Text(session.title)
                .font(.nf(15, weight: 560))
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .frame(height: 44)
        .frame(maxWidth: 280, alignment: .leading)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    /// 图标按钮（左距 4、34×36）：显示会话 Emoji 或单色气泡，点开表情选择器。
    private var iconButton: some View {
        Button {
            pickerOpen.toggle()
        } label: {
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 34, glyph: 15, color: active ? Sm.ink : Sm.muted)
        }
        .buttonStyle(.pressable(background: pickerOpen ? Sm.hover : Color.clear, cornerRadius: 8))
        .accessibilityLabel(L("em_change_icon_of", session.title))
        .emojiPicker(isPresented: $pickerOpen, current: session.icon) { icon in
            app.chat.changeSessionIcon(session.id, icon)
        }
        .padding(.leading, 4)
    }

    /// 标题区：点按打开，VoiceOver 提供全部行操作。
    private var titleButton: some View {
        let pinned = session.pinned
        return Button {
            if !reorder.swallowsTap() { onOpen() }
        } label: {
            Text(session.title)
                .font(.nf(15, weight: active ? 560 : 420))
                .foregroundStyle(active ? Sm.ink : Sm.text)
                .lineLimit(1)
                .padding(.leading, 4)
                .padding(.trailing, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.pressable(cornerRadius: 0))
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("sidebar.chatRow.\(session.id)")
        .accessibilityActions {
            Button(L(pinned ? "sb_unpin" : "sb_pin")) {
                let sidebar = app.sidebar
                let systemText = app.systemText
                let id = session.id
                Task { @MainActor in
                    if let error = await sidebar.setPinned(id, !pinned) {
                        Toast.show(sidebarErrorText(error, systemText), long: true)
                    }
                }
            }
            Button(L("sb_rename")) { onAction(.rename(session)) }
            Button(L("move_to_project")) { onAction(.move(session)) }
            Button(L("sb_delete_")) { onAction(.delete(session)) }
        }
    }
}

/// 聊天行的长按菜单。菜单和预览由系统单独托管：环境对象显式传进去。
private struct ChatRowContextMenu: ViewModifier {
    let session: SessionSummary
    let app: AppEnvironment
    let onAction: (ChatAction) -> Void
    let loadPreview: @MainActor (String) async -> [MessageDto]?

    func body(content: Content) -> some View {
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

/// 项目行（高 44、圆角 10）：折叠箭头 + 文件夹 + 名称 15/500，右侧收进单个安静系统菜单（含新聊天 / 项目设置 / 重命名 / 删除），
/// 同样支持长按菜单。整行是投放区：把聊天拖到上面就移进这个项目。
struct ChatProjectRow: View {
    let project: ChatProjectSummary
    let collapsed: Bool
    let reorder: ReorderDragController
    let onToggle: () -> Void
    let onNewChat: () -> Void
    let onAction: (ChatAction) -> Void

    var body: some View {
        let hint = projectHint(project)
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        HStack(spacing: 0) {
            Button(action: onToggle) {
                HStack(spacing: 7) {
                    LucideIcon(collapsed ? Lucide.chevronRight : Lucide.chevronDown, size: 13, color: Sm.faint)
                    LucideIcon(Lucide.folder, size: 15, color: Sm.muted)
                    Text(project.name)
                        .font(.nf(15, weight: 500))
                        .foregroundStyle(Sm.text)
                        .lineLimit(1)
                    if !hint.isEmpty {
                        LucideIcon(Lucide.scrollText, size: 12, color: Sm.faint)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, 10)
                .padding(.trailing, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .accessibilityLabel(hint.isEmpty ? project.name : "\(project.name) (\(hint))")

            Menu {
                projectMenuItems
            } label: {
                LucideIcon(Lucide.moreHorizontal, size: 16, strokeWidth: 2, color: Sm.faint)
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L("sb_actions_for_project", project.name))
            .padding(.trailing, 2)
        }
        .frame(height: 44)
        .clipShape(shape)
        .contentShape(.contextMenuPreview, shape)
        .contextMenu { projectMenuItems }
        .reorderDropZone(project.id, in: reorder)
    }

    @ViewBuilder
    private var projectMenuItems: some View {
        Button(action: onNewChat) {
            NFMenuLabel(title: L("new_chat"), icon: Lucide.penLine)
        }
        Divider()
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
    }
}
