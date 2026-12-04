import SwiftUI
import UniformTypeIdentifiers

/// 项目知识库弹窗：支持上传本地文件（PDF、文本、代码、图片）与关联工作区页面（含类型与更新时间）。
@MainActor
struct ProjectKnowledgeSheet: View {
    let project: ChatProjectSummary
    let detail: ChatProjectDetail
    let detailVerified: Bool
    let onClose: () -> Void
    let onDetailUpdated: ((ChatProjectDetail) -> ChatProjectDetail) -> Void
    let onOpenNote: (String) -> Void

    @Environment(AppEnvironment.self) private var app
    @State private var files: [ChatProjectFileSummary]
    @State private var selectedNotes: [ChatProjectNote]
    @State private var allPages: [ChatProjectNote]? = nil
    @State private var pagesVerified = false
    @State private var pagesLoading = false
    @State private var showPicker = false
    @State private var filter = ""
    @State private var fileImporterOpen = false
    @State private var uploading = false
    @State private var deletingFileId: String? = nil
    @State private var savingNotes = false
    @State private var errorMessage: String? = nil

    init(
        project: ChatProjectSummary,
        detail: ChatProjectDetail,
        detailVerified: Bool = true,
        onClose: @escaping () -> Void,
        onDetailUpdated: @escaping ((ChatProjectDetail) -> ChatProjectDetail) -> Void,
        onOpenNote: @escaping (String) -> Void
    ) {
        self.project = project
        self.detail = detail
        self.detailVerified = detailVerified
        self.onClose = onClose
        self.onDetailUpdated = onDetailUpdated
        self.onOpenNote = onOpenNote
        self._files = State(initialValue: detail.files)
        self._selectedNotes = State(initialValue: detail.notes)
    }

    private static let allowedTypes: [UTType] = [
        .pdf, .plainText, .utf8PlainText, .json, .xml, .sourceCode, .commaSeparatedText, .image,
    ]

    var body: some View {
        let untitled = L("sb_untitled")
        let projectPages = detail.pages
        let inProjectIds = Set(projectPages.map(\.id))
        let selectedIds = Set(selectedNotes.map(\.id))
        let externalSelected = selectedNotes.filter { !$0.inProject && !inProjectIds.contains($0.id) }
        let total = files.count + projectPages.count + externalSelected.count
        let listed = filterProjectNotes(allPages ?? [], filter, untitled)

        NavigationStack {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 14) {
                    // 顶部双快捷添加卡片
                    HStack(alignment: .top, spacing: 10) {
                        addSourceCard(
                            icon: uploading ? Lucide.loaderCircle : Lucide.upload,
                            spinning: uploading,
                            fg: Color(light: 0xFF2563EB, dark: 0xFF60A5FA),
                            bg: Color(light: 0x1F2563EB, dark: 0x2E3B82F6),
                            title: L(uploading ? "sb_uploading" : "sb_upload_file"),
                            subtitle: L("sb_upload_file_sub"),
                            active: false,
                            disabled: !detailVerified || uploading || files.count >= MAX_PROJECT_FILES
                        ) {
                            if detailVerified { fileImporterOpen = true }
                        }
                        addSourceCard(
                            icon: Lucide.fileText,
                            spinning: false,
                            fg: Color(light: 0xFF7C3AED, dark: 0xFFA78BFA),
                            bg: Color(light: 0x1F7C3AED, dark: 0x2E8B5CF6),
                            title: L("sb_add_from_workspace"),
                            subtitle: L("sb_workspace_pages_sub"),
                            active: showPicker,
                            disabled: savingNotes
                        ) {
                            showPicker.toggle()
                        }
                    }
                    .fixedSize(horizontal: false, vertical: true)

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.nf(13))
                            .foregroundStyle(Sm.danger)
                    }

                    if showPicker {
                        pagePickerBox(listed: listed, selectedIds: selectedIds, inProjectIds: inProjectIds, untitled: untitled)
                    }

                    if !files.isEmpty || !projectPages.isEmpty || !externalSelected.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            if !files.isEmpty {
                                Text(L("sb_uploaded_files"))
                                    .font(.nf(12.5, weight: 620))
                                    .foregroundStyle(Sm.muted)
                                    .padding(.horizontal, 2)
                                VStack(spacing: 8) {
                                    ForEach(files) { file in
                                        fileRow(file)
                                    }
                                }
                            }
                            if !projectPages.isEmpty {
                                HStack(spacing: 6) {
                                    Text(L("sb_pages_in_project"))
                                        .font(.nf(12.5, weight: 620))
                                        .foregroundStyle(Sm.muted)
                                    Text("· \(L("sb_included_automatically"))")
                                        .font(.nf(11.5))
                                        .foregroundStyle(Sm.faint)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 2)
                                VStack(spacing: 8) {
                                    ForEach(projectPages) { page in
                                        inProjectPageRow(page, alwaysIncluded: selectedIds.contains(page.id), untitled: untitled)
                                    }
                                }
                            }
                            if !externalSelected.isEmpty {
                                HStack(spacing: 6) {
                                    Text(L("sb_linked_from_workspace"))
                                        .font(.nf(12.5, weight: 620))
                                        .foregroundStyle(Sm.muted)
                                    Text("· \(L("sb_always_included"))")
                                        .font(.nf(11.5))
                                        .foregroundStyle(Sm.faint)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 2)
                                VStack(spacing: 8) {
                                    ForEach(externalSelected) { note in
                                        linkedNoteRow(note, untitled: untitled)
                                    }
                                }
                            }
                        }
                    } else {
                        Text(L("sb_knowledge_empty_hint"))
                            .font(.nf(13.5))
                            .foregroundStyle(Sm.muted)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .multilineTextAlignment(.center)
                            .padding(.vertical, 16)
                    }
                }
                .padding(18)
            }
            .background(Sm.surface)
            .navigationTitle("\(L("sb_project_knowledge")) (\(total))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("close")) {
                        if !uploading && !savingNotes { onClose() }
                    }
                    .disabled(uploading || savingNotes)
                }
            }
        }
        .interactiveDismissDisabled(uploading || savingNotes)
        .onChange(of: detailVerified) { _, _ in
            files = detail.files
            selectedNotes = detail.notes
        }
        .onChange(of: detail.id) { _, _ in
            files = detail.files
            selectedNotes = detail.notes
        }
        .task(id: showPicker) {
            guard showPicker, !pagesVerified else { return }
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
            if !showPicker {
                showPicker = true
                return
            }
            if pagesVerified {
                ScreenshotHooks.markReady(.projectKnowledge)
            }
        }
        .fileImporter(isPresented: $fileImporterOpen, allowedContentTypes: Self.allowedTypes, allowsMultipleSelection: false) { result in
            handlePickedFile(result)
        }
    }

    private func addSourceCard(
        icon: [String],
        spinning: Bool,
        fg: Color,
        bg: Color,
        title: String,
        subtitle: String,
        active: Bool,
        disabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return Button(action: action) {
            VStack(alignment: .leading, spacing: 5) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(bg)
                    if spinning {
                        Spinner(size: 16)
                    } else {
                        LucideIcon(icon, size: 16, strokeWidth: 1.9, color: fg)
                    }
                }
                .frame(width: 32, height: 32)
                Text(title)
                    .font(.nf(13.5, weight: 600))
                    .foregroundStyle(disabled ? Sm.faint : Sm.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.nf(11.5))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .padding(12)
            .background(active ? Sm.accentSoft : Sm.sidebar, in: shape)
            .overlay(shape.strokeBorder(active ? Sm.blue.opacity(0.45) : Sm.border, lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
    }

    private func pagePickerBox(
        listed: [ChatProjectNote],
        selectedIds: Set<String>,
        inProjectIds: Set<String>,
        untitled: String
    ) -> some View {
        let full = selectedNotes.count >= MAX_PROJECT_NOTES
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(L("sb_always_included"))
                    .font(.nf(13, weight: 620))
                    .foregroundStyle(Sm.ink)
                Spacer(minLength: 4)
                Text("\(selectedNotes.count)/\(MAX_PROJECT_NOTES)")
                    .font(.nf(12, weight: 600).monospacedDigit())
                    .foregroundStyle(full ? Color(argb: 0xFFB45309) : Sm.muted)
            }
            Text(L("sb_knowledge_picker_hint", MAX_PROJECT_NOTES))
                .font(.nf(12))
                .nfLineHeight(17, fontSize: 12)
                .foregroundStyle(Sm.muted)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                LucideIcon(Lucide.search, size: 14, color: Sm.muted)
                TextField(L("sb_filter_notes"), text: $filter)
                    .font(.nf(14))
                    .textInputAutocapitalization(.never)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(Sm.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))

            if pagesLoading {
                HStack(spacing: 6) {
                    Spinner(size: 14)
                    Text(L("sb_loading")).font(.nf(12.5)).foregroundStyle(Sm.muted)
                }
                .padding(.vertical, 6)
            } else if listed.isEmpty {
                Text(L((allPages ?? []).isEmpty ? "sb_no_notes_yet" : "sb_no_notes_match"))
                    .font(.nf(12.5))
                    .foregroundStyle(Sm.muted)
                    .padding(.vertical, 4)
            } else {
                VStack(spacing: 2) {
                    ForEach(listed.prefix(100)) { page in
                        let checked = selectedIds.contains(page.id)
                        let blocked = !checked && full
                        let isInProject = page.projectId == project.id || inProjectIds.contains(page.id)
                        let kindLabel = L(pageKindLabel(page.kind))
                        let ago = formatShortRelativeTime(page.updatedAt)
                        Button {
                            toggleNote(page, requirePagesVerified: true)
                        } label: {
                            HStack(spacing: 8) {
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
                                    Text(page.title.isEmpty ? untitled : page.title)
                                        .font(.nf(13.5, weight: 500))
                                        .foregroundStyle(blocked ? Sm.faint : Sm.ink)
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
                                        .background(Sm.surface, in: Capsule())
                                        .overlay(Capsule().strokeBorder(Sm.border, lineWidth: 1))
                                        .layoutPriority(1)
                                }
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 7)
                            .background(checked ? Sm.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .disabled(!detailVerified || !pagesVerified || savingNotes || blocked)
                    }
                }
            }
            if full {
                Text(L("sb_notes_limit", MAX_PROJECT_NOTES))
                    .font(.nf(12))
                    .foregroundStyle(Color(argb: 0xFFB45309))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(10)
        .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
    }

    private func fileRow(_ file: ChatProjectFileSummary) -> some View {
        let downloadUrl = "/api/chat-projects/\(ApiUrl.encode(project.id))/files/\(ApiUrl.encode(file.id))?name=\(ApiUrl.encode(file.filename))"
        return HStack(spacing: 10) {
            Button {
                NoteFileDownloader.download(downloadUrl, app: app, anchor: nil)
            } label: {
                HStack(spacing: 10) {
                    projectFileKindBadge(file)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(file.filename)
                            .font(.nf(14, weight: 500))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(1)
                        let sizeText = formatBytesCompact(file.size)
                        Text(file.isImage ? "\(sizeText) · \(L("sb_image_label"))" : sizeText)
                            .font(.nf(12))
                            .foregroundStyle(Sm.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(deletingFileId != nil)
            .accessibilityLabel(L("sb_download_name", file.filename))

            Button {
                NoteFileDownloader.download(downloadUrl, app: app, anchor: nil)
            } label: {
                LucideIcon(Lucide.download, size: 15, color: Sm.muted)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .disabled(deletingFileId != nil)
            .accessibilityLabel(L("sb_download_name", file.filename))

            Button {
                removeFile(file.id)
            } label: {
                Group {
                    if deletingFileId == file.id {
                        Spinner(size: 14)
                    } else {
                        LucideIcon(Lucide.trash2, size: 15, color: detailVerified ? Sm.muted : Sm.faint)
                    }
                }
                .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .disabled(!detailVerified || deletingFileId != nil)
            .accessibilityLabel(L("sb_remove_title", file.filename))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
    }

    private func inProjectPageRow(_ page: ChatProjectNote, alwaysIncluded: Bool, untitled: String) -> some View {
        let kindLabel = L(pageKindLabel(page.kind))
        let ago = formatShortRelativeTime(page.updatedAt)
        return HStack(spacing: 10) {
            Button {
                onClose()
                onOpenNote(page.id)
            } label: {
                HStack(spacing: 10) {
                    projectPageKindBadge(page.kind, icon: page.icon)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(page.title.isEmpty ? untitled : page.title)
                            .font(.nf(14, weight: 500))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(1)
                        Text(ago.isEmpty ? kindLabel : "\(kindLabel) · \(ago)")
                            .font(.nf(12))
                            .foregroundStyle(Sm.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if alwaysIncluded {
                        Text(L("sb_always_included"))
                            .font(.nf(11, weight: 550))
                            .foregroundStyle(Sm.blue)
                            .lineLimit(1)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Sm.accentSoft, in: Capsule())
                            .layoutPriority(1)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if alwaysIncluded {
                Button {
                    toggleNote(page)
                } label: {
                    LucideIcon(Lucide.x, size: 14, color: detailVerified ? Sm.muted : Sm.faint)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .disabled(!detailVerified || savingNotes)
                .accessibilityLabel(L("sb_remove_title", page.title.isEmpty ? untitled : page.title))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
    }

    private func linkedNoteRow(_ note: ChatProjectNote, untitled: String) -> some View {
        let kindLabel = L(pageKindLabel(note.kind))
        let ago = formatShortRelativeTime(note.updatedAt)
        return HStack(spacing: 10) {
            Button {
                onClose()
                onOpenNote(note.id)
            } label: {
                HStack(spacing: 10) {
                    projectPageKindBadge(note.kind, icon: note.icon)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(note.title.isEmpty ? untitled : note.title)
                            .font(.nf(14, weight: 500))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(1)
                        Text(ago.isEmpty ? kindLabel : "\(kindLabel) · \(ago)")
                            .font(.nf(12))
                            .foregroundStyle(Sm.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                toggleNote(note)
            } label: {
                LucideIcon(Lucide.x, size: 14, color: detailVerified ? Sm.muted : Sm.faint)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .disabled(!detailVerified || savingNotes)
            .accessibilityLabel(L("sb_remove_title", note.title.isEmpty ? untitled : note.title))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
    }

    private func handlePickedFile(_ result: Result<[URL], Error>) {
        guard detailVerified, case .success(let urls) = result, let url = urls.first else { return }
        if files.count >= MAX_PROJECT_FILES {
            errorMessage = L("sb_project_files_limit", MAX_PROJECT_FILES)
            return
        }
        uploading = true
        errorMessage = nil
        Task {
            let loaded: (name: String, mime: String, data: Data)? = await Task.detached(priority: .userInitiated) {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url) else { return nil }
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                return (url.lastPathComponent, mime, data)
            }.value
            guard let loaded else {
                uploading = false
                errorMessage = L("sb_err_upload_project_file")
                return
            }
            if loaded.data.count > MAX_PROJECT_FILE_BYTES {
                uploading = false
                errorMessage = L("sb_file_too_large")
                return
            }
            let uploaded = await app.sidebar.uploadProjectFile(
                projectId: project.id,
                filename: loaded.name,
                mimeType: loaded.mime,
                data: loaded.data
            )
            uploading = false
            if let file = uploaded.file {
                files.append(file)
                onDetailUpdated { current in
                    var next = current
                    next.files = current.files.filter { $0.id != file.id } + [file]
                    return next
                }
            } else if let err = uploaded.error {
                errorMessage = sidebarErrorText(err, app.systemText)
            }
        }
    }

    private func removeFile(_ fileId: String) {
        guard detailVerified, deletingFileId == nil else { return }
        deletingFileId = fileId
        errorMessage = nil
        Task {
            let err = await app.sidebar.deleteProjectFile(projectId: project.id, fileId: fileId)
            deletingFileId = nil
            if let err {
                errorMessage = sidebarErrorText(err, app.systemText)
            } else {
                files.removeAll { $0.id == fileId }
                onDetailUpdated { current in
                    var next = current
                    next.files = current.files.filter { $0.id != fileId }
                    return next
                }
            }
        }
    }

    private func toggleNote(_ note: ChatProjectNote, requirePagesVerified: Bool = false) {
        guard detailVerified, !savingNotes, !requirePagesVerified || pagesVerified else { return }
        let exists = selectedNotes.contains { $0.id == note.id }
        if !exists && selectedNotes.count >= MAX_PROJECT_NOTES { return }
        let prev = selectedNotes
        let next = exists ? selectedNotes.filter { $0.id != note.id } : selectedNotes + [note]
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
    let isPdf = file.mimeType == "application/pdf" || file.filename.lowercased().hasSuffix(".pdf")
    let tagColor: Color = file.isImage
        ? Color(light: 0xFF059669, dark: 0xFF34D399)
        : isPdf ? Color(light: 0xFFDC2626, dark: 0xFFF87171) : Color(light: 0xFF2563EB, dark: 0xFF60A5FA)
    return ZStack {
        RoundedRectangle(cornerRadius: 8, style: .continuous)
            .fill(tagColor.opacity(0.14))
        if file.isImage {
            LucideIcon(Lucide.image, size: 15, color: tagColor)
        } else {
            Text(isPdf ? "PDF" : "TXT")
                .font(.nf(10, weight: 700))
                .foregroundStyle(tagColor)
        }
    }
    .frame(width: 32, height: 32)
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
