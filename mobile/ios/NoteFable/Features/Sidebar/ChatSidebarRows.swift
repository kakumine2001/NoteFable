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

/// 聊天行（高 44、圆角 10）：图标（自动 / 手动 Emoji 或单色气泡）+ 15pt 标题，整行一个按钮，点图标和点标题一样打开聊天（不误开表情选择器）；
/// 无行尾常驻 "..."。换图标在长按的系统菜单（第一项）和读屏的操作里。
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
        rowButton
        // 表情选择器挂在图标的位置（iPad 的弹出框箭头指着图标；iPhone 是底部的面板）。
        .overlay(alignment: .leading) {
            Color.clear
                .frame(width: 38, height: 36)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                .emojiPicker(isPresented: $pickerOpen, current: session.icon) { icon in
                    app.chat.changeSessionIcon(session.id, icon)
                }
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
        .modifier(ChatRowContextMenu(session: session, app: app, onChangeIcon: changeIconAction, onAction: onAction, loadPreview: loadPreview))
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
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 28, glyph: 16, color: Sm.muted)
            Text(session.title)
                .font(.nf(15.5, weight: 580))
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .frame(height: 44)
        .frame(maxWidth: 280, alignment: .leading)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    /// 长按菜单 / 读屏的「更换聊天图标」：等菜单收起后再打开选择器（菜单还在退场时弹不出来）。
    private var changeIconAction: () -> Void {
        let pickerOpen = $pickerOpen
        let action: () -> Void = {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(350))
                pickerOpen.wrappedValue = true
            }
        }
        return action
    }

    /// 整行：图标（左距 4、34×36）+ 标题，点按打开（图标也一样，不再点开表情选择器）。VoiceOver 提供全部行操作。
    private var rowButton: some View {
        let pinned = session.pinned
        return Button {
            if !reorder.swallowsTap() { onOpen() }
        } label: {
            HStack(spacing: 0) {
                NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 34, glyph: 16, color: active ? Sm.ink : Sm.muted)
                    .frame(width: 34, height: 36)
                    .padding(.leading, 4)
                    .accessibilityHidden(true)
                Text(session.title)
                    .font(.nf(15.5, weight: active ? 600 : 460))
                    .foregroundStyle(active ? Sm.ink : Sm.ink.opacity(0.92))
                    .lineLimit(1)
                    .padding(.leading, 4)
                    .padding(.trailing, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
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
            Button(L("em_change_chat_icon")) { pickerOpen = true }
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
    let onChangeIcon: () -> Void
    let onAction: (ChatAction) -> Void
    let loadPreview: @MainActor (String) async -> [MessageDto]?

    func body(content: Content) -> some View {
        content.contextMenu {
            ChatSessionMenuItems(session: session, onChangeIcon: onChangeIcon, onAction: onAction)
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

/// 项目行（高 44、圆角 10）：彩色自定义图标徽章 + 名称 15.5pt，点按直达项目主页；
/// 右侧常驻快捷新聊天按钮（✎）与安静系统菜单（新聊天 / 置顶 / 编辑项目 / 项目设置 / 删除），
/// 同样支持长按菜单与按住拖动排序。整行同时是投放区：把聊天拖到上面就移进这个项目。
struct ChatProjectRow: View {
    let project: ChatProjectSummary
    let active: Bool
    var moveBusy: Bool = false
    var errorText: String? = nil
    let reorder: ReorderDragController
    let onOpen: () -> Void
    let onQuickChat: () -> Void
    let onTogglePin: () -> Void
    var onDismissError: () -> Void = {}
    let onAction: (ChatAction) -> Void

    var body: some View {
        let dragId = projectDragId(project.id)
        let line = reorder.dropLine(dragId)
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        HStack(spacing: 0) {
            Button {
                if !reorder.swallowsTap() { onOpen() }
            } label: {
                HStack(spacing: 10) {
                    ProjectBadge(icon: project.icon, color: project.color, size: .sm)
                    Text(project.name)
                        .font(.nf(15.5, weight: active ? 620 : 520))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .padding(.leading, 8)
                .padding(.trailing, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 0))
            .accessibilityLabel(project.description.flatMap { $0.isEmpty ? nil : "\(project.name), \($0)" } ?? project.name)
            .accessibilityAddTraits(active ? .isSelected : [])
            .accessibilityIdentifier("sidebar.projectRow.\(project.id)")

            Button(action: onQuickChat) {
                LucideIcon(Lucide.penLine, size: 15, strokeWidth: 1.9, color: Sm.muted)
                    .frame(width: 34, height: 34)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 8))
            .accessibilityLabel(L("sb_new_chat_in_name", project.name))

            Menu {
                projectMenuItems
            } label: {
                LucideIcon(Lucide.moreHorizontal, size: 16, strokeWidth: 2, color: Sm.faint)
                    .frame(width: 30, height: 34)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(L("sb_actions_for_project", project.name))
            .padding(.trailing, 2)
        }
        .frame(height: 44)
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
        .contextMenu { projectMenuItems }
        .reorderSystemDrag(dragId, in: reorder, locked: moveBusy) {
            projectDragPreview
        }
        .reorderRow(dragId, in: reorder, showsDropLine: false)
        .reorderDropZone(project.id, in: reorder)
        .reorderError(errorText, onDismiss: onDismissError)
    }

    private var projectDragPreview: some View {
        HStack(spacing: 10) {
            ProjectBadge(icon: project.icon, color: project.color, size: .sm)
            Text(project.name)
                .font(.nf(15.5, weight: 580))
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .frame(height: 44)
        .frame(maxWidth: 280, alignment: .leading)
        .background(Sm.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    @ViewBuilder
    private var projectMenuItems: some View {
        Button(action: onQuickChat) {
            NFMenuLabel(title: L("new_chat"), icon: Lucide.penLine)
        }
        Button(action: onTogglePin) {
            NFMenuLabel(title: L(project.pinned ? "sb_unpin" : "sb_pin"), icon: project.pinned ? Lucide.pinOff : Lucide.pin)
        }
        Divider()
        Button {
            onAction(.editProject(project))
        } label: {
            NFMenuLabel(title: L("sb_edit_project"), icon: Lucide.pencil)
        }
        Button {
            onAction(.projectSettings(project))
        } label: {
            NFMenuLabel(title: L("sb_project_settings"), icon: Lucide.settings2)
        }
        Divider()
        Button(role: .destructive) {
            onAction(.deleteProject(project))
        } label: {
            NFMenuLabel(title: L("delete_project"), icon: Lucide.trash2)
        }
    }
}
