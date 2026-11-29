import SwiftUI
import UIKit

// 笔记顶栏的“…”（网页 note-page-menu.tsx；Android ui/NotePageMenu.kt）：系统原生 Liquid Glass `Menu`，项目和网页相同。
// 第一项是“在页面中查找”（顶栏换成查找栏，NotePageFindBar）；“Style”一段（三种字体，当前的打勾）；Small text / Full width / Lock page 三个开关（开着的打勾）；放映和幻灯片导出；
// 收藏、复制、添加子页面、画成图（Workflow，只给笔记）、生成幻灯片、导入 PowerPoint、复习和测验、移动到、导出 Markdown、
// 报告 AI 内容；移到回收站（红字）。
// 项目按页面类型出（`PageKindFeatures`，网页 PAGE_KIND_FEATURES）：白板、幻灯片没有 Style 到 Full width 这一段和导出 Markdown，
// 从 Lock page 开始（服务端也拒绝这些操作）。"报告 AI 内容"（Flag）只给 AI 写过的页面（`aiUpdatedAt`，`notePageReportable`），
// 打开和回答同一个报告窗口（`reportDialog`，对象是这个页面）。
// 字体和开关点了以后菜单不收起（`menuActionDismissBehavior(.disabled)`，和网页一样留在菜单里）；其他项系统先收起菜单再执行。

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
        if let error = app.notes.state.groupError {
            Section {
                Button {} label: {
                    NFMenuLabel(title: notesErrorText(error, app.systemText), icon: Lucide.info)
                }
                .disabled(true)
            }
        }
        Section {
            // 查找不改页面，别的操作正在保存（busy）时也能用。
            Button(action: run(actions.onFind)) {
                NFMenuLabel(title: L("find_in_page"), icon: Lucide.search)
            }
        }
        if page.kind.features.typography {
            Section(L("pg_style")) {
                Picker(L("pg_style"), selection: fontSelection) {
                    ForEach(NotePageFontOption.all, id: \.key) { option in
                        Text(L(option.label)).tag(option.key)
                    }
                }
                .pickerStyle(.inline)
                .labelsHidden()
                .menuActionDismissBehavior(.disabled)
                .disabled(busy)
            }
        }
        Section {
            ForEach(NotePageToggle.visible(for: page.kind), id: \.self) { toggle in
                Toggle(isOn: toggleBinding(toggle)) {
                    if toggle == .locked {
                        NFMenuLabel(title: L(toggle.label), icon: Lucide.lock)
                    } else {
                        Text(L(toggle.label))
                    }
                }
                .menuActionDismissBehavior(.disabled)
                .disabled(busy)
            }
        }
        if notePageSupportsPresentation(page.kind), let onSlides = actions.onSlides {
            Section {
                item("slides_present", Lucide.presentation) { onSlides(#"{"action":"present"}"#) }
                if page.kind == .slides {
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
                }
            }
        }
        Section {
            let favorite = page.favoritedAt != nil
            let onFavorite = actions.onFavorite
            item(notePageFavoriteLabel(page), favorite ? Lucide.starOff : Lucide.star) { onFavorite(!favorite) }
            item("pg_duplicate", Lucide.copy, actions.onDuplicate)
            item("pg_add_page_inside", Lucide.filePlus2, actions.onAddInside)
            if notePageDrawable(page), let onDrawDiagram = actions.onDrawDiagram {
                item(actions.drawingDiagram ? "diagram_working" : "diagram_draw", Lucide.workflow, onDrawDiagram)
                    .disabled(actions.drawingDiagram)
            }
            if notePageDrawable(page), let onGenerateSlides = actions.onGenerateSlides {
                item(actions.generatingSlides ? "slides_generating" : "slides_generate", Lucide.presentation, onGenerateSlides)
                    .disabled(actions.generatingSlides)
            }
            if page.kind == .slides, let onImportPptx = actions.onImportPptx {
                item("slides_import_pptx", Lucide.upload, onImportPptx)
            }
            if notePageSupportsQuiz(page.kind), let onReviewQuiz = actions.onReviewQuiz {
                item("pg_review_quiz", Lucide.bookOpenCheck, onReviewQuiz)
            }
            item("pg_move_to", Lucide.folderInput, actions.onMove)
            if page.kind.features.markdownExport {
                item("export_markdown", Lucide.download, actions.onExport)
            }
            if notePageReportable(page) {
                item("report_ai_content", Lucide.flag, report)
            }
        }
        Section {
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
