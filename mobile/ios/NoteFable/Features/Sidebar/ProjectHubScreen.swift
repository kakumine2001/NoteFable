import SwiftUI
import UniformTypeIdentifiers

private enum HubTab: Equatable {
    case chats
    case knowledge
}

private enum HubSheet: Identifiable, Equatable {
    case instructions
    case knowledge
    case edit

    var id: String {
        switch self {
        case .instructions: return "instructions"
        case .knowledge: return "knowledge"
        case .edit: return "edit"
        }
    }
}

/// 独立项目主页（英雄头 + 长期指令卡 + Chats / 知识库标签页）。
@MainActor
struct ProjectHubView: View {
    let project: ChatProjectSummary

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var detail: ChatProjectDetail? = nil
    @State private var detailVerified = false
    @State private var loadedProjectId: String? = nil
    @State private var loading = true
    @State private var loadError: SidebarError? = nil
    @State private var tab: HubTab = .chats
    @State private var sheet: HubSheet? = nil
    @State private var confirmDelete = false
    @State private var pinBusy = false
    @State private var fileImporterOpen = false
    @State private var uploading = false
    @State private var deletingFileId: String? = nil
    @State private var savingNotes = false
    @State private var knowledgeError: String? = nil

    var body: some View {
        let untitled = L("sb_untitled")
        let projectSessions = orderedSessions(app.chat.state.sessions.filter { $0.projectId == project.id })
        let files = detail?.files ?? []
        let projectPages = detail?.pages ?? []
        let linkedIds = detail?.linkedNoteIds ?? []
        let externalNotes = detail?.externalNotes ?? []
        let knowledgeCount = detail?.knowledgeCount ?? project.resolvedKnowledgeCount
        let kinds = app.notes.state.kinds
        let notesBusy = app.notes.state.busy || app.notes.state.loading

        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 16) {
                // Hero header
                HStack(alignment: .top, spacing: 12) {
                    ProjectBadge(icon: project.icon, color: project.color, size: .lg)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(project.name)
                            .font(.nf(22, weight: 740))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(2)
                            .accessibilityAddTraits(.isHeader)
                        if let desc = project.description, !desc.isEmpty {
                            Button {
                                sheet = .edit
                            } label: {
                                Text(desc)
                                    .font(.nf(13.5))
                                    .foregroundStyle(Sm.muted)
                                    .multilineTextAlignment(.leading)
                            }
                            .buttonStyle(.plain)
                        } else {
                            Button {
                                sheet = .edit
                            } label: {
                                Text(L("sb_add_description"))
                                    .font(.nf(13))
                                    .foregroundStyle(Sm.faint)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    Spacer(minLength: 8)
                    HStack(spacing: 6) {
                        let pinTint = project.pinned ? Color(light: 0xFFD97706, dark: 0xFFFBBF24) : Sm.muted
                        Button {
                            guard !pinBusy else { return }
                            pinBusy = true
                            Task {
                                _ = await app.sidebar.toggleProjectPin(project)
                                pinBusy = false
                            }
                        } label: {
                            LucideIcon(project.pinned ? Lucide.pinOff : Lucide.pin, size: 16, color: pinTint)
                                .frame(width: 36, height: 36)
                                .background(Sm.surface, in: Circle())
                                .overlay(Circle().strokeBorder(project.pinned ? pinTint.opacity(0.4) : Sm.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(pinBusy)
                        .accessibilityLabel(L(project.pinned ? "sb_unpin" : "sb_pin"))

                        Menu {
                            Button {
                                _ = Task { @MainActor in sheet = .edit }
                            } label: {
                                NFMenuLabel(title: L("sb_edit_project"), icon: Lucide.pencil)
                            }
                            Divider()
                            Button(role: .destructive) {
                                _ = Task { @MainActor in confirmDelete = true }
                            } label: {
                                NFMenuLabel(title: L("delete_project"), icon: Lucide.trash2)
                            }
                        } label: {
                            LucideIcon(Lucide.moreHorizontal, size: 16, color: Sm.muted)
                                .frame(width: 36, height: 36)
                                .background(Sm.surface, in: Circle())
                                .overlay(Circle().strokeBorder(Sm.border, lineWidth: 1))
                        }
                        .menuOrder(.fixed)
                        .accessibilityLabel(L("sb_actions_for_project", project.name))
                    }
                }

                // Full-width Instructions card
                instructionsCard(
                    preview: (loading && detail == nil)
                        ? L("sb_loading")
                        : ((detail?.instructions).flatMap { $0.isEmpty ? nil : $0 } ?? L("sb_instructions_empty")),
                    enabled: detail != nil
                ) {
                    if detail != nil { sheet = .instructions }
                }

                if let loadError {
                    Text(sidebarErrorText(loadError, app.systemText))
                        .font(.nf(13))
                        .foregroundStyle(Sm.danger)
                }

                // Segmented Tabs
                VStack(spacing: 8) {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) {
                            tabPill(title: L("chats"), count: projectSessions.count, active: tab == .chats) {
                                tab = .chats
                            }
                            tabPill(title: L("sb_knowledge"), count: knowledgeCount, active: tab == .knowledge) {
                                tab = .knowledge
                            }
                            Spacer(minLength: 6)
                            if tab == .knowledge {
                                knowledgeAddMenu(kinds: kinds, notesBusy: notesBusy, filesCount: files.count)
                            }
                        }
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 6) {
                                tabPill(title: L("chats"), count: projectSessions.count, active: tab == .chats) {
                                    tab = .chats
                                }
                                tabPill(title: L("sb_knowledge"), count: knowledgeCount, active: tab == .knowledge) {
                                    tab = .knowledge
                                }
                                Spacer(minLength: 0)
                            }
                            if tab == .knowledge {
                                HStack {
                                    Spacer(minLength: 0)
                                    knowledgeAddMenu(kinds: kinds, notesBusy: notesBusy, filesCount: files.count)
                                }
                            }
                        }
                    }
                    Divider()
                }

                if tab == .chats {
                    if projectSessions.isEmpty {
                        Text(L("sb_no_project_chats"))
                            .font(.nf(14))
                            .foregroundStyle(Sm.muted)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .multilineTextAlignment(.center)
                            .padding(.vertical, 24)
                    } else {
                        VStack(spacing: 2) {
                            ForEach(projectSessions) { session in
                                Button {
                                    router.openChat(session.id)
                                } label: {
                                    HStack(spacing: 10) {
                                        ZStack {
                                            if let emoji = session.icon, !emoji.isEmpty {
                                                Text(emoji).font(.system(size: 17))
                                            } else {
                                                LucideIcon(Lucide.messageSquareText, size: 16, color: Sm.muted)
                                            }
                                        }
                                        .frame(width: 26, height: 26)

                                        Text(session.title)
                                            .font(.nf(15, weight: 500))
                                            .foregroundStyle(Sm.ink)
                                            .lineLimit(1)
                                            .frame(maxWidth: .infinity, alignment: .leading)

                                        if session.pinned {
                                            LucideIcon(Lucide.pin, size: 12, color: Sm.faint)
                                        }
                                        let ago = formatShortRelativeTime(session.updatedAt)
                                        if !ago.isEmpty {
                                            Text(ago)
                                                .font(.nf(12))
                                                .foregroundStyle(Sm.faint)
                                        }
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 11)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.pressable(cornerRadius: 11))
                            }
                        }
                    }
                } else {
                    if let knowledgeError {
                        Text(knowledgeError)
                            .font(.nf(13))
                            .foregroundStyle(Sm.danger)
                    }
                    if loading && detail == nil {
                        Spinner(size: 18)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else if detail == nil {
                        EmptyView()
                    } else if files.isEmpty && projectPages.isEmpty && externalNotes.isEmpty {
                        Text(L("sb_knowledge_empty_hint"))
                            .font(.nf(14))
                            .foregroundStyle(Sm.muted)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .multilineTextAlignment(.center)
                            .padding(.vertical, 24)
                    } else {
                        VStack(alignment: .leading, spacing: 14) {
                            if !files.isEmpty {
                                knowledgeSectionHeader(
                                    title: L("sb_uploaded_files"),
                                    subtitle: "\(files.count)/\(MAX_PROJECT_FILES)"
                                )
                                VStack(spacing: 2) {
                                    ForEach(files) { file in
                                        let sizeText = formatBytesCompact(file.size)
                                        let downloadUrl = "/api/chat-projects/\(ApiUrl.encode(project.id))/files/\(ApiUrl.encode(file.id))?name=\(ApiUrl.encode(file.filename))"
                                        let deleting = deletingFileId == file.id
                                        HStack(spacing: 4) {
                                            Button {
                                                NoteFileDownloader.download(downloadUrl, app: app, anchor: nil)
                                            } label: {
                                                HStack(spacing: 10) {
                                                    projectFileKindBadge(file)
                                                    VStack(alignment: .leading, spacing: 1) {
                                                        Text(file.filename)
                                                            .font(.nf(15, weight: 500))
                                                            .foregroundStyle(Sm.ink)
                                                            .lineLimit(1)
                                                        Text(file.isImage ? "\(sizeText) · \(L("sb_image_label"))" : sizeText)
                                                            .font(.nf(12))
                                                            .foregroundStyle(Sm.muted)
                                                            .lineLimit(1)
                                                    }
                                                    Spacer(minLength: 0)
                                                    LucideIcon(Lucide.download, size: 14, color: Sm.faint)
                                                }
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 10)
                                                .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.pressable(cornerRadius: 11))
                                            .disabled(deletingFileId != nil)
                                            .accessibilityLabel(L("sb_download_name", file.filename))

                                            Button {
                                                removeFile(file.id)
                                            } label: {
                                                Group {
                                                    if deleting {
                                                        Spinner(size: 14)
                                                    } else {
                                                        LucideIcon(Lucide.trash2, size: 15, color: detailVerified ? Sm.faint : Sm.faint.opacity(0.45))
                                                    }
                                                }
                                                .frame(width: 34, height: 34)
                                                .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.pressable(cornerRadius: 9))
                                            .disabled(!detailVerified || deletingFileId != nil)
                                            .accessibilityLabel(L("sb_remove_title", file.filename))
                                        }
                                    }
                                }
                            }

                            if !projectPages.isEmpty {
                                knowledgeSectionHeader(title: L("sb_pages_in_project"), subtitle: L("sb_included_automatically"))
                                VStack(spacing: 2) {
                                    ForEach(projectPages) { page in
                                        let alwaysIncluded = linkedIds.contains(page.id)
                                        hubKnowledgePageRow(
                                            page,
                                            untitled: untitled,
                                            showAlwaysIncludedPill: alwaysIncluded,
                                            onRemove: alwaysIncluded ? { removeLinkedNote(page.id) } : nil
                                        )
                                    }
                                }
                            }

                            if !externalNotes.isEmpty {
                                knowledgeSectionHeader(title: L("sb_linked_from_workspace"), subtitle: L("sb_always_included"))
                                VStack(spacing: 2) {
                                    ForEach(externalNotes) { note in
                                        hubKnowledgePageRow(
                                            note,
                                            untitled: untitled,
                                            showAlwaysIncludedPill: false,
                                            onRemove: { removeLinkedNote(note.id) }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .frame(maxWidth: 760, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 24)
            .frame(maxWidth: .infinity)
        }
        .task(id: "\(project.id)-\(app.sidebar.state.detailRevision)") {
            let switchedProject = loadedProjectId != project.id
            loadedProjectId = project.id
            let cached = app.sidebar.cachedProjectDetail(project.id)
            if switchedProject {
                detail = cached
                detailVerified = false
                tab = .chats
                sheet = nil
                confirmDelete = false
                fileImporterOpen = false
                uploading = false
                deletingFileId = nil
                savingNotes = false
                knowledgeError = nil
                loading = cached == nil
                loadError = nil
            } else if detail == nil {
                detail = cached
                loading = cached == nil
            }
            let result = await app.sidebar.loadProjectDetail(project.id)
            guard !Task.isCancelled else { return }
            switch result {
            case .success(let loaded):
                detail = loaded
                detailVerified = true
                loadError = nil
            case .failure(let error):
                if switchedProject || detail == nil {
                    detail = nil
                    detailVerified = false
                    if sheet == .instructions || sheet == .knowledge {
                        sheet = nil
                    }
                    loadError = SidebarError.of(error, "sb_err_load_project_settings")
                }
            }
            loading = false
        }
        .task(id: "\(ScreenshotHooks.sceneTick)-\(project.id)-\(loading)-\(detailVerified)") {
            guard ScreenshotHooks.isActive, !loading else { return }
            if ScreenshotHooks.consume(.projectHub) {
                tab = .knowledge
                ScreenshotHooks.markReady(.projectHub)
            } else if detail != nil, detailVerified, ScreenshotHooks.consume(.projectKnowledge) {
                tab = .knowledge
                sheet = .knowledge
            }
        }
        .onChange(of: ScreenshotHooks.dismissTick) { _, _ in
            if sheet != nil { sheet = nil }
        }
        .sheet(item: $sheet) { active in
            switch active {
            case .instructions:
                if let current = detail {
                    ProjectInstructionsSheet(
                        project: project,
                        initial: current.instructions ?? "",
                        detailVerified: detailVerified,
                        onClose: { sheet = nil },
                        onSave: { nextText in
                            let err = await app.sidebar.saveProjectSettings(
                                project.id,
                                ProjectSettingsChanges(instructions: nextText, noteIds: nil)
                            )
                            if err == nil {
                                var updated = detail ?? current
                                let trimmed = ApiText.trim(nextText)
                                updated.instructions = trimmed.isEmpty ? nil : trimmed
                                detail = updated
                                app.sidebar.cacheProjectDetail(updated)
                            }
                            return err
                        }
                    )
                    .id(detailVerified)
                }
            case .knowledge:
                if let current = detail {
                    ProjectKnowledgeSheet(
                        project: project,
                        detail: current,
                        detailVerified: detailVerified,
                        onClose: { sheet = nil },
                        onDetailUpdated: { transform in
                            let updated = transform(detail ?? current)
                            detail = updated
                            app.sidebar.cacheProjectDetail(updated)
                        }
                    )
                }
            case .edit:
                ProjectEditorDialog(
                    project: project,
                    onClose: { sheet = nil },
                    onSave: { name, desc, iconKey, colorKey in
                        let res = await app.sidebar.updateProject(
                            project.id,
                            name: name,
                            description: desc,
                            clearDescription: desc == nil,
                            icon: iconKey,
                            color: colorKey
                        )
                        if let saved = res.project, var current = detail {
                            current.name = saved.name
                            current.description = saved.description
                            current.icon = saved.icon
                            current.color = saved.color
                            detail = current
                            app.sidebar.cacheProjectDetail(current)
                        }
                        return res.error
                    }
                )
            }
        }
        .confirmationDialog(
            L("sb_delete_name_q", project.name),
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button(L("sb_delete_"), role: .destructive) {
                Task {
                    if let err = await app.sidebar.deleteProject(project.id) {
                        Toast.show(sidebarErrorText(err, app.systemText), long: true)
                    }
                }
            }
            Button(L("cancel"), role: .cancel) {}
        } message: {
            Text(L("sb_project_delete_body", project.name))
        }
        .background {
            Color.clear.fileImporter(
                isPresented: $fileImporterOpen,
                allowedContentTypes: projectKnowledgeAllowedTypes,
                allowsMultipleSelection: false
            ) { result in
                handlePickedFile(result)
            }
        }
    }

    private func knowledgeAddMenu(kinds: [PageKind], notesBusy: Bool, filesCount: Int) -> some View {
        let showImportPptx = kinds.contains(.slides)
        let filesFull = filesCount >= MAX_PROJECT_FILES
        return Menu {
            ForEach(kinds, id: \.self) { kind in
                Button {
                    _ = Task { @MainActor in router.createNote(kind: kind, groupId: project.id) }
                } label: {
                    NFMenuLabel(title: L(kinds.count > 1 ? pageKindLabel(kind) : pageKindNewLabel(kind)), icon: pageKindIcon(kind))
                }
                .disabled(notesBusy)
            }
            Divider()
            Button {
                _ = Task { @MainActor in router.openAiGenerate(AiGenerateTarget(groupId: project.id)) }
            } label: {
                NFMascotMenuLabel(title: L("slides_generate_with_ai"), icon: app.appIcon.icon)
            }
            .disabled(notesBusy)
            if showImportPptx {
                Button {
                    _ = Task { @MainActor in router.openPptxImport(PptxImportTarget(groupId: project.id)) }
                } label: {
                    NFMenuLabel(title: L("slides_import_pptx"), icon: Lucide.upload)
                }
                .disabled(notesBusy)
            }
            if detail != nil {
                Divider()
                Button {
                    if detailVerified {
                        _ = Task { @MainActor in fileImporterOpen = true }
                    }
                } label: {
                    NFMenuLabel(title: L("sb_upload_file"), icon: Lucide.paperclip)
                }
                .disabled(!detailVerified || uploading || filesFull)
                Button {
                    _ = Task { @MainActor in sheet = .knowledge }
                } label: {
                    NFMenuLabel(title: L("sb_add_from_workspace"), icon: Lucide.link)
                }
            }
        } label: {
            HStack(spacing: 5) {
                if uploading {
                    Spinner(size: 13)
                } else {
                    LucideIcon(Lucide.plus, size: 14, strokeWidth: 2.1, color: Sm.ink)
                }
                Text(L(uploading ? "sb_uploading" : "attach_add"))
                    .font(.nf(13, weight: 600))
                    .foregroundStyle(Sm.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Sm.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(Sm.border, lineWidth: 1))
            .fixedSize(horizontal: true, vertical: false)
        }
        .menuOrder(.fixed)
        .disabled(uploading)
        .accessibilityLabel(L(uploading ? "sb_uploading" : "attach_add"))
    }

    private func handlePickedFile(_ result: Result<[URL], Error>) {
        guard detailVerified, case .success(let urls) = result, let url = urls.first else { return }
        let targetProjectId = project.id
        if (detail?.files.count ?? 0) >= MAX_PROJECT_FILES {
            knowledgeError = L("sb_project_files_limit", MAX_PROJECT_FILES)
            return
        }
        uploading = true
        knowledgeError = nil
        Task {
            let loaded: (name: String, mime: String, data: Data)? = await Task.detached(priority: .userInitiated) {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                guard let data = try? Data(contentsOf: url) else { return nil }
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
                return (url.lastPathComponent, mime, data)
            }.value
            guard project.id == targetProjectId else { return }
            guard let loaded else {
                uploading = false
                knowledgeError = L("sb_err_upload_project_file")
                return
            }
            if loaded.data.count > MAX_PROJECT_FILE_BYTES {
                uploading = false
                knowledgeError = L("sb_file_too_large")
                return
            }
            let uploaded = await app.sidebar.uploadProjectFile(
                projectId: targetProjectId,
                filename: loaded.name,
                mimeType: loaded.mime,
                data: loaded.data
            )
            guard project.id == targetProjectId else { return }
            uploading = false
            if let file = uploaded.file {
                if var current = detail {
                    current.files = current.files.filter { $0.id != file.id } + [file]
                    detail = current
                    app.sidebar.cacheProjectDetail(current)
                }
            } else if let err = uploaded.error {
                knowledgeError = sidebarErrorText(err, app.systemText)
            }
        }
    }

    private func removeFile(_ fileId: String) {
        guard detailVerified, deletingFileId == nil else { return }
        let targetProjectId = project.id
        deletingFileId = fileId
        knowledgeError = nil
        Task {
            let err = await app.sidebar.deleteProjectFile(projectId: targetProjectId, fileId: fileId)
            guard project.id == targetProjectId else { return }
            deletingFileId = nil
            if let err {
                knowledgeError = sidebarErrorText(err, app.systemText)
            } else if var current = detail {
                current.files = current.files.filter { $0.id != fileId }
                detail = current
                app.sidebar.cacheProjectDetail(current)
            }
        }
    }

    private func removeLinkedNote(_ noteId: String) {
        guard detailVerified, !savingNotes, let current = detail else { return }
        let targetProjectId = project.id
        let nextNotes = current.notes.filter { $0.id != noteId }
        savingNotes = true
        knowledgeError = nil
        Task {
            let err = await app.sidebar.saveProjectSettings(
                targetProjectId,
                ProjectSettingsChanges(instructions: nil, noteIds: nextNotes.map(\.id))
            )
            guard project.id == targetProjectId else { return }
            savingNotes = false
            if let err {
                knowledgeError = sidebarErrorText(err, app.systemText)
            } else if var latest = detail {
                latest.notes = nextNotes
                detail = latest
                app.sidebar.cacheProjectDetail(latest)
            }
        }
    }

    private func knowledgeSectionHeader(title: String, subtitle: String?) -> some View {
        HStack(spacing: 8) {
            Text(title)
                .font(.nf(12.5, weight: 620))
                .foregroundStyle(Sm.muted)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.nf(12).monospacedDigit())
                    .foregroundStyle(Sm.faint)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)
    }

    private func hubKnowledgePageRow(
        _ page: ChatProjectNote,
        untitled: String,
        showAlwaysIncludedPill: Bool,
        onRemove: (() -> Void)?
    ) -> some View {
        let kindLabel = L(pageKindLabel(page.kind))
        let ago = formatShortRelativeTime(page.updatedAt)
        let titleText = page.title.isEmpty ? untitled : page.title
        return HStack(spacing: 4) {
            Button {
                router.openNote(page.id, title: page.title, icon: page.icon, kind: page.kind)
            } label: {
                HStack(spacing: 10) {
                    projectPageKindBadge(page.kind, icon: page.icon)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(titleText)
                            .font(.nf(15, weight: 500))
                            .foregroundStyle(Sm.ink)
                            .lineLimit(1)
                        Text(ago.isEmpty ? kindLabel : "\(kindLabel) · \(ago)")
                            .font(.nf(12))
                            .foregroundStyle(Sm.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(cornerRadius: 11))

            if showAlwaysIncludedPill, let onRemove {
                let alwaysLabel = L("sb_always_included")
                Button(action: onRemove) {
                    HStack(spacing: 4) {
                        Text(alwaysLabel)
                            .font(.nf(11, weight: 550))
                            .lineLimit(1)
                        LucideIcon(Lucide.x, size: 10.5, strokeWidth: 2.4, color: Sm.blue)
                    }
                    .foregroundStyle(Sm.blue)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(Sm.accentSoft, in: Capsule())
                    .opacity((detailVerified && !savingNotes) ? 1 : 0.5)
                    .padding(.vertical, 7)
                    .contentShape(Rectangle())
                    .layoutPriority(1)
                }
                .buttonStyle(.plain)
                .padding(.trailing, 8)
                .disabled(!detailVerified || savingNotes)
                .accessibilityLabel(L("sb_remove_title", alwaysLabel))
            } else if let onRemove {
                Button(action: onRemove) {
                    LucideIcon(Lucide.x, size: 14, color: (detailVerified && !savingNotes) ? Sm.faint : Sm.faint.opacity(0.45))
                        .frame(width: 34, height: 34)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.pressable(cornerRadius: 9))
                .disabled(!detailVerified || savingNotes)
                .accessibilityLabel(L("sb_remove_title", titleText))
            }
        }
    }

    private func instructionsCard(preview: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    LucideIcon(Lucide.slidersHorizontal, size: 14, strokeWidth: 2, color: Sm.ink)
                    Text(L("sb_instructions"))
                        .font(.nf(13.5, weight: 650))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    LucideIcon(Lucide.chevronRight, size: 14, color: Sm.faint)
                }
                Text(preview)
                    .font(.nf(12.5))
                    .foregroundStyle(Sm.muted)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Sm.sidebar, in: shape)
            .overlay(shape.strokeBorder(Sm.border, lineWidth: 1))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }

    private func tabPill(title: String, count: Int, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(title)
                    .font(.nf(14, weight: 600))
                    .foregroundStyle(active ? Sm.ink : Sm.muted)
                    .lineLimit(1)
                Text(String(count))
                    .font(.nf(12, weight: 500))
                    .foregroundStyle(active ? Sm.ink.opacity(0.72) : Sm.faint)
                    .lineLimit(1)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 7)
            .background(active ? Sm.activeRow : Color.clear, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .fixedSize(horizontal: true, vertical: false)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }
}

/// 全部项目总览页（搜索、新建项目、置顶在前、卡片点击进 Hub、右侧 ✎ 直达在该项目开聊）。
@MainActor
struct ProjectsOverviewView: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var query = ""
    @State private var creating = false

    var body: some View {
        let side = app.sidebar.state
        let projects = side.projects
        let sessions = app.chat.state.sessions
        let counts = Dictionary(grouping: sessions.compactMap(\.projectId), by: { $0 }).mapValues(\.count)
        let sorted = orderedProjects(projects)
        let trimmedQuery = ApiText.trim(query).lowercased()
        let filtered = trimmedQuery.isEmpty ? sorted : sorted.filter {
            $0.name.lowercased().contains(trimmedQuery) || ($0.description ?? "").lowercased().contains(trimmedQuery)
        }
        // 没有项目时不出搜索框（新建只留标题旁一个）；搜索框里还有字时留着，免得藏住旧的检索词。
        // 还没读到列表（读取中、失败）时也不出：空白和"没有项目"要分得开。
        let showSearch = !projects.isEmpty || (side.projectsLoaded && !query.isEmpty)

        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(L("projects"))
                            .font(.nf(24, weight: 750))
                            .foregroundStyle(Sm.ink)
                            .accessibilityAddTraits(.isHeader)
                        Text(L("sb_projects_subtitle"))
                            .font(.nf(13.5))
                            .foregroundStyle(Sm.muted)
                    }
                    Spacer(minLength: 8)
                    NotionButton(L("new_project"), kind: .primary) {
                        creating = true
                    }
                }

                // 读失败：已有列表照常显示，上面一条错误和重试（点了就消失，只重新请求一次）。
                if side.projectsFailed {
                    NotesErrorBar(L("sb_err_load_projects"), onRetry: { app.sidebar.refreshProjectsIfNeeded() })
                } else if !side.projectsLoaded && projects.isEmpty {
                    Text(L("sb_loading"))
                        .font(.nf(14))
                        .foregroundStyle(Sm.muted)
                }

                if showSearch {
                    HStack(spacing: 8) {
                        LucideIcon(Lucide.search, size: 15, color: Sm.muted)
                        TextField(L("sb_search_projects"), text: $query)
                            .font(.nf(14.5))
                            .textInputAutocapitalization(.never)
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 44)
                    .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
                }

                if filtered.isEmpty {
                    if showSearch {
                        VStack(spacing: 10) {
                            Text(L("sb_no_matching_projects"))
                                .font(.nf(14))
                                .foregroundStyle(Sm.muted)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    }
                } else {
                    VStack(spacing: 10) {
                        ForEach(filtered) { project in
                            let chatsCount = counts[project.id] ?? 0
                            let knowledgeCount = project.resolvedKnowledgeCount
                            let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
                            HStack(spacing: 12) {
                                Button {
                                    router.openProjectHub(project.id)
                                } label: {
                                    HStack(spacing: 12) {
                                        ProjectBadge(icon: project.icon, color: project.color, size: .md)
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 5) {
                                                Text(project.name)
                                                    .font(.nf(15.5, weight: 620))
                                                    .foregroundStyle(Sm.ink)
                                                    .lineLimit(1)
                                                if project.pinned {
                                                    LucideIcon(Lucide.pin, size: 12, color: Sm.faint)
                                                }
                                            }
                                            if let desc = project.description, !desc.isEmpty {
                                                Text(desc)
                                                    .font(.nf(12.5))
                                                    .foregroundStyle(Sm.muted)
                                                    .lineLimit(1)
                                            }
                                            Text(L("sb_chats_and_knowledge", chatsCount, knowledgeCount))
                                                .font(.nf(12))
                                                .foregroundStyle(Sm.faint)
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button {
                                    router.openProjectHub(project.id, focusComposer: true)
                                } label: {
                                    LucideIcon(Lucide.penLine, size: 16, strokeWidth: 1.9, color: Sm.muted)
                                        .frame(width: 36, height: 36)
                                }
                                .buttonStyle(.pressable(cornerRadius: 9))
                                .accessibilityLabel(L("sb_new_chat_in_name", project.name))
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .background(Sm.sidebar, in: shape)
                            .overlay(shape.strokeBorder(Sm.border, lineWidth: 1))
                        }
                    }
                }
            }
            .frame(maxWidth: 760, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity)
        }
        .sheet(isPresented: $creating) {
            ProjectEditorDialog(
                onClose: { creating = false },
                onSave: { name, desc, iconKey, colorKey in
                    let res = await app.sidebar.createProject(name, description: desc, icon: iconKey, color: colorKey)
                    if let created = res.project {
                        router.openProjectHub(created.id)
                    }
                    return res.error
                }
            )
        }
    }
}

@MainActor
private struct ProjectInstructionsSheet: View {
    let project: ChatProjectSummary
    let initial: String
    let detailVerified: Bool
    let onClose: () -> Void
    let onSave: @MainActor (String) async -> SidebarError?

    @Environment(AppEnvironment.self) private var app
    @State private var text: String
    @State private var busy = false
    @State private var error: SidebarError? = nil

    init(
        project: ChatProjectSummary,
        initial: String,
        detailVerified: Bool = true,
        onClose: @escaping () -> Void,
        onSave: @escaping @MainActor (String) async -> SidebarError?
    ) {
        self.project = project
        self.initial = initial
        self.detailVerified = detailVerified
        self.onClose = onClose
        self.onSave = onSave
        self._text = State(initialValue: initial)
    }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(project.name)
                        .font(.nf(13.5))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                    Spacer()
                    Text("\(text.count)/\(MAX_PROJECT_INSTRUCTIONS)")
                        .font(.nf(12))
                        .foregroundStyle(Sm.faint)
                }
                TextEditor(text: $text)
                    .font(.nf(14.5))
                    .scrollContentBackground(.hidden)
                    .padding(10)
                    .background(Sm.sidebar, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Sm.border, lineWidth: 1))
                    .frame(minHeight: 180)
                    .disabled(busy || !detailVerified)
                    .onChange(of: text) { _, value in
                        if value.count > MAX_PROJECT_INSTRUCTIONS {
                            text = String(value.prefix(MAX_PROJECT_INSTRUCTIONS))
                        }
                    }
                if let error {
                    Text(sidebarErrorText(error, app.systemText))
                        .font(.nf(13))
                        .foregroundStyle(Sm.danger)
                }
                Spacer(minLength: 0)
            }
            .padding(18)
            .background(Sm.surface)
            .navigationTitle(L("sb_instructions"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L("cancel")) { if !busy { onClose() } }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L(busy ? "sb_saving" : "save")) {
                        guard !busy, detailVerified else { return }
                        busy = true
                        error = nil
                        let payload = text
                        Task { @MainActor in
                            let err = await onSave(payload)
                            busy = false
                            if let err { error = err } else { onClose() }
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(busy || !detailVerified)
                }
            }
        }
        .interactiveDismissDisabled(busy)
    }
}
