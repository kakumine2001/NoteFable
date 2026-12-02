import SwiftUI

/// 创建 / 编辑项目对话框（名称、简介、语义色与精选图标，与 Web / Android 对齐）。
@MainActor
struct ProjectEditorDialog: View {
    let project: ChatProjectSummary?
    let onClose: () -> Void
    let onSave: @MainActor (String, String?, String, String) async -> SidebarError?

    @Environment(AppEnvironment.self) private var app
    @State private var name: String
    @State private var description: String
    @State private var icon: String
    @State private var color: String
    @State private var busy = false
    @State private var error: SidebarError? = nil

    init(
        project: ChatProjectSummary? = nil,
        onClose: @escaping () -> Void,
        onSave: @escaping @MainActor (String, String?, String, String) async -> SidebarError?
    ) {
        self.project = project
        self.onClose = onClose
        self.onSave = onSave
        self._name = State(initialValue: project?.name ?? "")
        self._description = State(initialValue: project?.description ?? "")
        let initialIcon = project?.icon.flatMap { projectIconKeys.contains($0) ? $0 : nil } ?? "folder"
        let initialColor = project?.color.flatMap { projectColorKeys.contains($0) ? $0 : nil } ?? "blue"
        self._icon = State(initialValue: initialIcon)
        self._color = State(initialValue: initialColor)
    }

    var body: some View {
        let isEdit = project != nil
        NavigationStack {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 18) {
                    HStack(spacing: 12) {
                        ProjectBadge(icon: icon, color: color, size: .lg)
                        Text(L(isEdit ? "sb_edit_project" : "new_project"))
                            .font(.nf(18, weight: 650))
                            .foregroundStyle(Sm.ink)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text(L("project_name"))
                            .font(.nf(13, weight: 600))
                            .foregroundStyle(Sm.ink)
                        TextField(L("sb_project_name_placeholder"), text: $name)
                            .font(.nf(15))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(Sm.border, lineWidth: 1)
                            )
                            .disabled(busy)
                            .onChange(of: name) { _, newValue in
                                if newValue.count > MAX_PROJECT_NAME { name = String(newValue.prefix(MAX_PROJECT_NAME)) }
                            }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(L("sb_description_optional"))
                                .font(.nf(13, weight: 600))
                                .foregroundStyle(Sm.ink)
                            Spacer()
                            Text("\(description.count)/\(MAX_PROJECT_DESCRIPTION)")
                                .font(.nf(11.5))
                                .foregroundStyle(Sm.faint)
                        }
                        TextField(L("sb_description_placeholder"), text: $description, axis: .vertical)
                            .lineLimit(2...4)
                            .font(.nf(14.5))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(Sm.border, lineWidth: 1)
                            )
                            .disabled(busy)
                            .onChange(of: description) { _, newValue in
                                if newValue.count > MAX_PROJECT_DESCRIPTION {
                                    description = String(newValue.prefix(MAX_PROJECT_DESCRIPTION))
                                }
                            }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(L("sb_color"))
                            .font(.nf(13, weight: 600))
                            .foregroundStyle(Sm.ink)
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 8), spacing: 10) {
                            ForEach(projectColorKeys, id: \.self) { key in
                                let active = key == color
                                let fg = projectColorForeground(key)
                                Button {
                                    color = key
                                } label: {
                                    ZStack {
                                        Circle()
                                            .fill(fg)
                                            .frame(width: 26, height: 26)
                                        if active {
                                            Circle()
                                                .strokeBorder(fg, lineWidth: 2)
                                                .frame(width: 34, height: 34)
                                        }
                                    }
                                    .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.plain)
                                .disabled(busy)
                                .accessibilityLabel(key)
                                .accessibilityAddTraits(active ? .isSelected : [])
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(L("sb_icon"))
                            .font(.nf(13, weight: 600))
                            .foregroundStyle(Sm.ink)
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 6), spacing: 8) {
                            ForEach(projectIconKeys, id: \.self) { key in
                                let active = key == icon
                                let fg = active ? projectColorForeground(color) : Sm.muted
                                let bg = active ? projectColorBackground(color) : Sm.sidebar
                                Button {
                                    icon = key
                                } label: {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .fill(bg)
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .strokeBorder(active ? fg.opacity(0.45) : Sm.border, lineWidth: 1)
                                        LucideIcon(projectIconPaths(key), size: 18, strokeWidth: 1.9, color: fg)
                                    }
                                    .frame(height: 44)
                                }
                                .buttonStyle(.plain)
                                .disabled(busy)
                                .accessibilityLabel(key)
                                .accessibilityAddTraits(active ? .isSelected : [])
                            }
                        }
                    }

                    if let error {
                        Text(sidebarErrorText(error, app.systemText))
                            .font(.nf(13.5))
                            .foregroundStyle(Sm.danger)
                    }
                }
                .padding(20)
            }
            .background(Sm.surface)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("cancel")) {
                        if !busy { onClose() }
                    }
                    .disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L(busy ? "sb_saving" : (isEdit ? "save" : "create"))) {
                        submit()
                    }
                    .fontWeight(.semibold)
                    .disabled(busy || ApiText.isBlank(name))
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }

    private func submit() {
        let trimmed = ApiText.trim(name)
        guard !busy, !trimmed.isEmpty else { return }
        busy = true
        error = nil
        let desc = ApiText.trim(description)
        let descVal: String? = desc.isEmpty ? nil : desc
        let selectedIcon = icon
        let selectedColor = color
        Task { @MainActor in
            let failure = await onSave(trimmed, descVal, selectedIcon, selectedColor)
            busy = false
            if let failure {
                error = failure
            } else {
                onClose()
            }
        }
    }
}
