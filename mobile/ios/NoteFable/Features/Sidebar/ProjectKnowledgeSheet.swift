import SwiftUI
import UniformTypeIdentifiers

let projectKnowledgeAllowedTypes: [UTType] = [
    .pdf, .plainText, .utf8PlainText, .json, .xml, .sourceCode, .commaSeparatedText, .image,
]

/// 从工作区关联页面弹窗（始终优先包含的页面选择器）。
@MainActor
struct ProjectKnowledgeSheet: View {
    let project: ChatProjectSummary
    let detail: ChatProjectDetail
    let detailVerified: Bool
    let onClose: () -> Void
    let onDetailUpdated: ((ChatProjectDetail) -> ChatProjectDetail) -> Void

    @Environment(AppEnvironment.self) private var app
    @State private var selectedNotes: [ChatProjectNote]
    @State private var allPages: [ChatProjectNote]? = nil
    @State private var pagesVerified = false
    @State private var pagesLoading = false
    @State private var filter = ""
    @State private var savingNotes = false
    @State private var errorMessage: String? = nil

    init(
        project: ChatProjectSummary,
        detail: ChatProjectDetail,
        detailVerified: Bool = true,
        onClose: @escaping () -> Void,
        onDetailUpdated: @escaping ((ChatProjectDetail) -> ChatProjectDetail) -> Void
    ) {
        self.project = project
        self.detail = detail
        self.detailVerified = detailVerified
        self.onClose = onClose
        self.onDetailUpdated = onDetailUpdated
        self._selectedNotes = State(initialValue: detail.notes)
    }

    var body: some View {
        let untitled = L("sb_untitled")
        let projectPages = detail.pages
        let inProjectIds = Set(projectPages.map(\.id))
        let selectedIds = Set(selectedNotes.map(\.id))
        let full = selectedNotes.count >= MAX_PROJECT_NOTES
        let listed = filterProjectNotes(allPages ?? [], filter, untitled)

        NavigationStack {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 8) {
                        Text("\(project.name) · \(L("sb_always_included"))")
                            .font(.nf(13, weight: 520))
                            .foregroundStyle(Sm.muted)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text("\(selectedNotes.count)/\(MAX_PROJECT_NOTES)")
                            .font(.nf(12, weight: 620).monospacedDigit())
                            .foregroundStyle(full ? Color(light: 0xFFB45309, dark: 0xFFFBBF24) : Sm.muted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                full ? Color(light: 0x24D97706, dark: 0x29FBBF24) : Sm.hover,
                                in: Capsule()
                            )
                    }

                    Text(L("sb_knowledge_picker_hint", MAX_PROJECT_NOTES))
                        .font(.nf(12.5))
                        .nfLineHeight(17.5, fontSize: 12.5)
                        .foregroundStyle(Sm.muted)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: 8) {
                        LucideIcon(Lucide.search, size: 14, color: Sm.muted)
                        TextField(L("sb_filter_notes"), text: $filter)
                            .font(.nf(14))
                            .textInputAutocapitalization(.never)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 9)
                    .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.nf(13))
                            .foregroundStyle(Sm.danger)
                    }

                    if pagesLoading {
                        HStack(spacing: 6) {
                            Spinner(size: 14)
                            Text(L("sb_loading")).font(.nf(13)).foregroundStyle(Sm.muted)
                        }
                        .padding(.vertical, 8)
                    } else if let allPages {
                        if listed.isEmpty {
                            Text(L(allPages.isEmpty ? "sb_no_notes_yet" : "sb_no_notes_match"))
                                .font(.nf(13))
                                .foregroundStyle(Sm.muted)
                                .frame(maxWidth: .infinity, alignment: .center)
                                .padding(.vertical, 16)
                        } else {
                            VStack(spacing: 2) {
                                ForEach(listed.prefix(100)) { page in
                                    let checked = selectedIds.contains(page.id)
                                    let blocked = !checked && full
                                    let isInProject = page.inProject || page.projectId == project.id || inProjectIds.contains(page.id)
                                    let kindLabel = L(pageKindLabel(page.kind))
                                    let ago = formatShortRelativeTime(page.updatedAt)
                                    Button {
                                        toggleNote(page, inProjectIds: inProjectIds)
                                    } label: {
                                        HStack(spacing: 9) {
                                            ZStack {
                                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                    .fill(checked ? Sm.blue : Color.clear)
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                            .strokeBorder(checked ? Sm.blue : Sm.borderStrong, lineWidth: 1.5)
                                                    )
                                                if checked {
                                                    LucideIcon(Lucide.check, size: 12, strokeWidth: 2.5, color: .white)
                                                }
                                            }
                                            .frame(width: 18, height: 18)

                                            if let icon = page.icon, !icon.isEmpty {
                                                Text(icon).font(.system(size: 14))
                                            } else {
                                                LucideIcon(pageKindIcon(page.kind), size: 14, color: Sm.muted)
                                            }

                                            VStack(alignment: .leading, spacing: 1) {
                                                Text(displayPageTitle(page.title, kind: page.kind))
                                                    .font(.nf(14, weight: 500))
                                                    .foregroundStyle(blocked ? Sm.faint : (isUntitledPageTitle(page.title) ? Sm.muted : Sm.ink))
                                                    .lineLimit(1)
                                                Text(ago.isEmpty ? kindLabel : "\(kindLabel) · \(ago)")
                                                    .font(.nf(11.5))
                                                    .foregroundStyle(Sm.muted)
                                                    .lineLimit(1)
                                            }
                                            Spacer(minLength: 4)
                                            if isInProject {
                                                Text(L("sb_in_this_project"))
                                                    .font(.nf(11, weight: 520))
                                                    .foregroundStyle(Sm.muted)
                                                    .lineLimit(1)
                                                    .padding(.horizontal, 7)
                                                    .padding(.vertical, 2.5)
                                                    .background(Sm.hover, in: Capsule())
                                                    .layoutPriority(1)
                                            }
                                        }
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 8)
                                        .background(checked ? Sm.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!detailVerified || !pagesVerified || savingNotes || blocked)
                                }
                            }
                        }
                    }

                    if !pagesLoading && full {
                        Text(L("sb_notes_limit", MAX_PROJECT_NOTES))
                            .font(.nf(12))
                            .foregroundStyle(Color(light: 0xFFB45309, dark: 0xFFFBBF24))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(18)
            }
            .background(Sm.surface)
            .navigationTitle(L("sb_add_from_workspace"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("close")) {
                        if !savingNotes { onClose() }
                    }
                    .disabled(savingNotes)
                }
            }
        }
        .interactiveDismissDisabled(savingNotes)
        .onChange(of: detailVerified) { _, _ in
            selectedNotes = detail.notes
        }
        .onChange(of: detail.id) { _, _ in
            selectedNotes = detail.notes
        }
        .onChange(of: detail.notes) { _, next in
            if !savingNotes { selectedNotes = next }
        }
        .task(id: project.id) {
            guard !pagesVerified else { return }
            if allPages == nil, let cached = app.sidebar.cachedPickerPages() {
                allPages = cached
            }
            if allPages == nil { pagesLoading = true }
            switch await app.sidebar.loadNotesForPicker() {
            case .success(let pages):
                allPages = pages
                pagesVerified = true
            case .failure:
                allPages = nil
                pagesVerified = false
                errorMessage = L("sb_err_load_your_notes")
            }
            pagesLoading = false
        }
        .task(id: "\(ScreenshotHooks.sceneTick)-\(pagesVerified)") {
            guard ScreenshotHooks.isActive, ScreenshotHooks.scene == .projectKnowledge else { return }
            if pagesVerified {
                ScreenshotHooks.markReady(.projectKnowledge)
            }
        }
    }

    private func toggleNote(_ note: ChatProjectNote, inProjectIds: Set<String>) {
        guard detailVerified, pagesVerified, !savingNotes else { return }
        let exists = selectedNotes.contains { $0.id == note.id }
        if !exists && selectedNotes.count >= MAX_PROJECT_NOTES { return }
        let prev = selectedNotes
        var normalized = note
        if note.projectId == project.id || inProjectIds.contains(note.id) {
            normalized.inProject = true
        }
        let next = exists ? selectedNotes.filter { $0.id != note.id } : selectedNotes + [normalized]
        selectedNotes = next
        savingNotes = true
        errorMessage = nil
        Task {
            let err = await app.sidebar.saveProjectSettings(
                project.id,
                ProjectSettingsChanges(instructions: nil, noteIds: next.map(\.id))
            )
            savingNotes = false
            if let err {
                selectedNotes = prev
                errorMessage = sidebarErrorText(err, app.systemText)
            } else {
                onDetailUpdated { current in
                    var updated = current
                    updated.notes = next
                    return updated
                }
            }
        }
    }
}

func projectFileKindBadge(_ file: ChatProjectFileSummary) -> some View {
    FileTypeBadge(
        info: fileBadgeInfo(filename: file.filename, mimeType: file.mimeType, isImage: file.isImage),
        size: 32,
        cornerRadius: 8,
        fontSize: 9.5,
        accessibilityHidden: false
    )
}

@ViewBuilder
func projectPageKindBadge(_ kind: PageKind, icon: String? = nil) -> some View {
    ZStack {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(pageKindSoft(kind))
        if let icon, !icon.isEmpty {
            Text(icon).font(.system(size: 15))
        } else {
            LucideIcon(pageKindIcon(kind), size: 15, color: pageKindColor(kind))
        }
    }
    .frame(width: 32, height: 32)
}

func formatBytesCompact(_ bytes: Int) -> String {
    if bytes >= 1024 * 1024 {
        return String(format: "%.1f MB", Double(bytes) / (1024.0 * 1024.0))
    }
    if bytes >= 1024 {
        return "\((bytes + 512) / 1024) KB"
    }
    return "\(bytes) B"
}

func formatShortRelativeTime(_ iso: String?) -> String {
    guard let iso, !iso.isEmpty else { return "" }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    guard let date = fractional.date(from: iso) ?? plain.date(from: iso) else { return "" }
    let locale = Locale(identifier: L10n.shared.locale)
    let diffSec = Date().timeIntervalSince(date)
    if diffSec < 30 * 24 * 3600 {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .abbreviated
        formatter.dateTimeStyle = .named
        return formatter.localizedString(for: date, relativeTo: Date())
    }
    let df = DateFormatter()
    df.locale = locale
    df.dateStyle = .short
    df.timeStyle = .none
    return df.string(from: date)
}
