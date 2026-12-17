import SwiftUI
import UIKit

// 笔记顶栏的“…”（网页 note-page-menu.tsx；Android ui/NotePageMenu.kt）：系统原生 Liquid Glass `Menu`，分组与网页一致。
// 1. 快捷状态与样式：收藏、锁定页面（开关）、样式子菜单（三种字体 + 小号字体 / 全宽，仅笔记，点选不收起菜单）；
// 2. 放映与分享：放映（笔记 / 幻灯片）、分享（公开链接，可公开类型）；
// 3. 历史与管理：版本历史、复制、添加子页面、移动到；
// 4. AI 工具（仅笔记）：画成图、生成幻灯片；
// 5. 导入与导出：导出 Markdown（笔记）、导入 PowerPoint / 导出子菜单（幻灯片）；
// 6. 报告 AI 内容（仅 AI 写过的页面）与移到回收站（红字）。
// 项目按页面类型出（`PageKindFeatures`，网页 PAGE_KIND_FEATURES）。

/// 顶栏最右边的“…”按钮和它的菜单。`actions` 是各项的动作（Core 的 `NotePageMenuActions`）。
/// 自己带玻璃圆底，要放在 `NFGlassContainer` 外面（系统 `Menu` 放在 `GlassEffectContainer` 里收起时会闪，FORUM 826863）。
@MainActor
struct NotePageMenuButton: View {
    private let pageId: String
    private let actions: NotePageMenuActions
    /// "报告 AI 内容"的窗口（网页 NotePageMenu 的 reporting）。
    @State private var reporting = false
    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath

    init(pageId: String, actions: NotePageMenuActions) {
        self.pageId = pageId
        self.actions = actions
    }

    var body: some View {
        let page = app.notes.state.pages.first(where: { $0.id == pageId })
        Menu {
            if let page {
                NotePageMenuItems(page: page, actions: actions, report: { reporting = true })
            } else if let onHistory = actions.onHistory {
                Section {
                    Button {
                        _ = Task { @MainActor in onHistory() }
                    } label: {
                        NFMenuLabel(title: L("version_history"), icon: Lucide.history)
                    }
                    .disabled(actions.busy)
                }
            }
        } label: {
            LucideIcon(Lucide.ellipsis, size: 20, strokeWidth: 2, color: chromePath.primaryInk)
                .frame(width: NFChromeMetrics.control, height: NFChromeMetrics.control)
                .nfGlassBackground(.interactive, in: Circle(), solidFill: Sm.surface, stroke: Sm.borderStrong)
                .nfChromeShadow(NFChromeMetrics.controlShadow, radius: 6, y: 2)
                .contentShape(Circle())
        }
        .accessibilityLabel(L("pg_page_options"))
        .reportDialog(.page(pageId: pageId), isPresented: $reporting)
    }
}

/// 菜单的内容。页面的设置直接从笔记列表里读，开关点了以后跟着服务端的结果变。
@MainActor
private struct NotePageMenuItems: View {
    let page: NotePageSummary
    let actions: NotePageMenuActions
    /// 打开"报告 AI 内容"的窗口。
    let report: () -> Void
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        let busy = actions.busy
        let canPresent = notePageSupportsPresentation(page.kind) && actions.onSlides != nil
        let canShare = page.kind.features.publicShare && actions.onShare != nil
        let canAiConvert = notePageDrawable(page) && (actions.onDrawDiagram != nil || actions.onGenerateSlides != nil)
        let canImportPptx = page.kind == .slides && actions.onImportPptx != nil
        let canSlidesExport = page.kind == .slides && actions.onSlides != nil
        let canImportOrExport = page.kind.features.markdownExport || canImportPptx || canSlidesExport

        if let error = app.notes.state.groupError {
            Section {
                Button {} label: {
                    NFMenuLabel(title: notesErrorText(error, app.systemText), icon: Lucide.info)
                }
                .disabled(true)
            }
        }
        Section {
            let favorite = page.favoritedAt != nil
            let onFavorite = actions.onFavorite
            item(notePageFavoriteLabel(page), favorite ? Lucide.starOff : Lucide.star) { onFavorite(!favorite) }
            Toggle(isOn: toggleBinding(.locked)) {
                NFMenuLabel(title: L(NotePageToggle.locked.label), icon: Lucide.lock)
            }
            .menuActionDismissBehavior(.disabled)
            .disabled(busy)
            if page.kind.features.typography {
                Menu {
                    Section {
                        Picker(L("pg_style"), selection: fontSelection) {
                            ForEach(NotePageFontOption.all, id: \.key) { option in
                                Text(L(option.label)).tag(option.key)
                            }
                        }
                        .pickerStyle(.inline)
                        .labelsHidden()
                        .menuActionDismissBehavior(.disabled)
                    }
                    Section {
                        ForEach(NotePageToggle.typography, id: \.self) { toggle in
                            Toggle(isOn: toggleBinding(toggle)) {
                                Text(L(toggle.label))
                            }
                            .menuActionDismissBehavior(.disabled)
                        }
                    }
                } label: {
                    NFMenuLabel(title: L("pg_style"), icon: Lucide.type)
                }
                .disabled(busy)
            }
        }
        if canPresent || canShare {
            Section {
                if canPresent, let onSlides = actions.onSlides {
                    item("slides_present", Lucide.presentation) { onSlides(#"{"action":"present"}"#) }
                }
                if canShare, let onShare = actions.onShare {
                    item("share_action", Lucide.globe, onShare)
                }
            }
        }
        Section {
            if let onHistory = actions.onHistory {
                item("version_history", Lucide.history, onHistory)
            }
            item("pg_duplicate", Lucide.copy, actions.onDuplicate)
            item("pg_add_page_inside", Lucide.filePlus2, actions.onAddInside)
            item("pg_move_to", Lucide.folderInput, actions.onMove)
        }
        if canAiConvert {
            Section {
                if let onDrawDiagram = actions.onDrawDiagram {
                    item(actions.drawingDiagram ? "diagram_working" : "diagram_draw", Lucide.workflow, onDrawDiagram)
                        .disabled(actions.drawingDiagram)
                }
                if let onGenerateSlides = actions.onGenerateSlides {
                    item(actions.generatingSlides ? "slides_generating" : "slides_generate", Lucide.presentation, onGenerateSlides)
                        .disabled(actions.generatingSlides)
                }
            }
        }
        if canImportOrExport {
            Section {
                if canImportPptx, let onImportPptx = actions.onImportPptx {
                    item("slides_import_pptx", Lucide.upload, onImportPptx)
                }
                if canSlidesExport, let onSlides = actions.onSlides {
                    Menu {
                        item("slides_export_pdf", Lucide.download) { onSlides(#"{"action":"export","format":"pdf"}"#) }
                        item("slides_export_pdf_notes", Lucide.download) { onSlides(#"{"action":"export","format":"pdf-notes"}"#) }
                        item("slides_export_png", Lucide.download) { onSlides(#"{"action":"export","format":"png"}"#) }
                        Button(action: run { onSlides(#"{"action":"export","format":"pptx"}"#) }) {
                            Label {
                                Text(L("slides_export_pptx"))
                                Text(L("slides_export_pptx_transition_note"))
                            } icon: {
                                Image(uiImage: NFMenuIcons.template(Lucide.download))
                            }
                        }
                        .disabled(busy)
                    } label: {
                        NFMenuLabel(title: L("slides_export"), icon: Lucide.download)
                    }
                    .disabled(busy)
                }
                if page.kind.features.markdownExport {
                    if let onCopyMarkdown = actions.onCopyMarkdown {
                        item("copy_as_markdown", Lucide.copy, onCopyMarkdown)
                    }
                    item("export_markdown", Lucide.download, actions.onExport)
                }
            }
        }
        Section {
            if notePageReportable(page) {
                item("report_ai_content", Lucide.flag, report)
            }
            Button(role: .destructive, action: run(actions.onTrash)) {
                NFMenuLabel(title: L("move_to_trash"), icon: Lucide.trash2)
            }
            .disabled(busy)
        }
    }

    private var fontSelection: Binding<String> {
        let page = self.page
        let onSettings = actions.onSettings
        return Binding(
            get: { NotePageFontOption.all.contains(where: { $0.key == page.font }) ? page.font : "default" },
            set: { next in
                guard next != page.font else { return }
                Haptics.selection()
                onSettings(NotePageSettings(font: next))
            }
        )
    }

    private func toggleBinding(_ toggle: NotePageToggle) -> Binding<Bool> {
        let page = self.page
        let onSettings = actions.onSettings
        return Binding(
            get: { toggle.isOn(page) },
            set: { next in
                guard next != toggle.isOn(page) else { return }
                onSettings(toggle.toggled(page))
            }
        )
    }

    private func item(_ label: String, _ icon: [String], _ action: @escaping () -> Void) -> some View {
        Button(action: run(action)) {
            NFMenuLabel(title: L(label), icon: icon)
        }
        .disabled(actions.busy)
    }

    /// 等系统菜单收起的那一轮过去再执行（后面可能接着弹对话框、`.fileExporter` 或换页）。
    private func run(_ action: @escaping () -> Void) -> () -> Void {
        return {
            _ = Task { @MainActor in action() }
        }
    }
}
