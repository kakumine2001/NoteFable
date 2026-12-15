import ImageIO
import SwiftUI
import UIKit

// 附件与「生成图片」模式的界面（Android ui/AttachUi.kt 里画界面的部分）。
// 数值来自网页（src/app/[locale]/app/page.tsx 的输入栏、attach-sheet.tsx、globals.css）。

// MARK: - 缩略图

/// 附件的缩略图：占满 `side` 见方的格子，多出来的裁掉。
/// `source` 可以是本机文件地址（刚选好、刚发出去的附件）、`data:` 地址，或本站的 `/api/attachments/…/image`（带 Cookie 读）。
struct ChatAttachmentThumbnail: View {
    let source: String
    let side: CGFloat
    let cornerRadius: CGFloat

    var body: some View {
        Color.clear
            .frame(width: side, height: side)
            .overlay { picture }
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }

    @ViewBuilder
    private var picture: some View {
        if let url = URL(string: source), url.isFileURL {
            ChatLocalImage(url: url, side: side)
        } else {
            RemoteImage(path: source, contentMode: .fill, opaqueWhiteBacking: true)
        }
    }
}

/// 本机文件里的图片：在后台线程按显示尺寸解一张小图（原图可能有几千像素宽）。
private struct ChatLocalImage: View {
    let url: URL
    let side: CGFloat
    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            Sm.hover
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .background { Color.white.padding(0.5) }
            }
        }
        .frame(width: side, height: side)
        .clipped()
        .accessibilityHidden(true)
        .task(id: url) {
            let pixels = Int((side * max(1, displayScale)).rounded(.up))
            let loaded = await ChatLocalImageLoader.thumbnail(url, maxPixel: pixels)
            if !Task.isCancelled { image = loaded }
        }
    }
}

enum ChatLocalImageLoader {
    /// 读不出来（文件没了、不是图片）返回 nil。短边至少有 `maxPixel` 像素。
    static func thumbnail(_ url: URL, maxPixel: Int) async -> UIImage? {
        await Task.detached(priority: .userInitiated) { () -> UIImage? in
            let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
            guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions as CFDictionary) else { return nil }
            // 缩略图按长边算，格子是按短边铺满的：给两倍的余量，细长的图也不会糊。
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: max(1, maxPixel) * 2,
            ]
            guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            return UIImage(cgImage: thumbnail)
        }.value
    }
}

// MARK: - 输入卡片

/// 输入卡片顶部的提示（.notion-error）：浅红底、圆角 12、内边距 8.8×10.4、字 12.8 / 行高 19.2，下距 12。
struct ComposerError: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.nf(12.8))
            .nfLineHeight(19.2, fontSize: 12.8)
            .foregroundStyle(Sm.errorText)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10.4)
            .padding(.vertical, 8.8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Sm.errorBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .padding(.bottom, 12)
    }
}

/// 输入栏上方的引用（网页 .chat-quote，Android ComposerQuote）：左边 2 的竖线、13 灰字、最多 3 行，右边 24 的 ✕；下距 12。
/// 上传附件时（发出的内容已定）不能移除，和附件标签一样。
struct ChatComposerQuote: View {
    let quote: String
    let enabled: Bool
    let onRemove: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            ChatQuoteText(quote: quote, lineLimit: 3)
                .frame(maxWidth: .infinity, alignment: .leading)
            NFIconButton(
                Lucide.x, label: L("remove_quote"), size: 24, iconSize: 14, disabledColor: Sm.muted,
                cornerRadius: 5.6, action: onRemove
            )
            .disabled(!enabled)
        }
        .padding(.bottom, 12)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("quote"))
    }
}

/// 引用的正文：左边竖线（--notion-border，宽 2）+ 13 / 行高 23.2 的灰字，字离竖线 10.4。
/// 输入栏上方最多 3 行；发言里显示全文（网页 .chat-quote.is-sent）。
struct ChatQuoteText: View {
    let quote: String
    let lineLimit: Int?
    /// 聊天内查找涂色的地方（提问里的引用；输入栏上方的引用没有）。
    var find: [ChatFindSpan] = []

    var body: some View {
        Text(ChatFindPaint.attributed(quote, find))
            .font(.nf(13))
            .nfLineHeight(23.2, fontSize: 13)
            .foregroundStyle(Sm.muted)
            .lineLimit(lineLimit)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 12.4)
            // 深色（:root[data-theme="dark"] .chat-quote）：--notion-sidebar 的底、竖线换成 --notion-border-strong。
            .background(Color(light: 0x00FFFFFF, dark: 0xFF202020))
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Color(light: 0x1737352F, dark: 0x2EFFFFFF))
                    .frame(width: 2)
                    .accessibilityHidden(true)
            }
    }
}

/// 输入栏上方已添加的笔记（网页 page.tsx 的 Attached pages 列表，在附件上面）：间距 8、下距 12，每篇是可点掉的标签。
struct PendingPages: View {
    let pages: [ChatProjectNote]
    let enabled: Bool
    let onRemove: (String) -> Void

    var body: some View {
        ChatFlowLayout(spacing: 8, lineSpacing: 8) {
            ForEach(pages) { page in
                PageChip(page: page, removable: true) { onRemove(page.id) }
                    .disabled(!enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.bottom, 12)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("attached_pages"))
    }
}

/// 笔记标签（输入栏内为胶囊，发言下方为 8pt 圆角卡片）。
struct PageChip: View {
    let page: ChatProjectNote
    let removable: Bool
    let action: () -> Void

    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let title = displayPageTitle(page.title, kind: page.kind)
        let radius: CGFloat = removable ? 999 : 8
        let bg: Color = (removable && chromePath == .native) ? Color.primary.opacity(0.065) : Sm.sidebar
        let border: Color = (removable && chromePath != .solid) ? .clear : Sm.border
        Button(action: action) {
            HStack(spacing: removable ? 8 : 4) {
                NoteIconGlyph(page.icon, emojiSize: 12, iconSize: removable ? 13 : 12, kind: page.kind)
                Text(title)
                    .font(.nf(12))
                    .foregroundStyle(isUntitledPageTitle(page.title) ? Sm.faint : Sm.muted)
                    .lineLimit(1)
                if removable { LucideIcon(Lucide.x, size: 13, color: Sm.muted) }
            }
            .frame(minHeight: 16)
            .padding(.horizontal, removable ? 11 : 8)
            .padding(.vertical, removable ? 6 : 4)
            .overlay { RoundedRectangle(cornerRadius: radius, style: .continuous).strokeBorder(border, lineWidth: 1) }
        }
        .buttonStyle(.pressable(background: bg, cornerRadius: radius))
        .accessibilityLabel(removable ? L("sb_remove_title", title) : title)
    }
}

/// 语义文件类型徽章（与网页 globals.css / 项目知识库、Android FileTypeBadge 共享红、绿、琥珀、蓝四色体系）。
struct FileTypeBadge: View {
    let info: FileBadgeInfo
    let size: CGFloat
    let cornerRadius: CGFloat
    let fontSize: CGFloat
    var accessibilityHidden: Bool = true

    private var foreground: Color {
        switch info.kind {
        case .pdf: Color(light: 0xFFDC2626, dark: 0xFFF87171)
        case .image, .spreadsheet: Color(light: 0xFF059669, dark: 0xFF34D399)
        case .code: Color(light: 0xFFD97706, dark: 0xFFFBBF24)
        case .text: Color(light: 0xFF2563EB, dark: 0xFF60A5FA)
        }
    }

    private var background: Color {
        switch info.kind {
        case .pdf: Color(light: 0x21EF4444, dark: 0x2EF87171)
        case .image, .spreadsheet: Color(light: 0x2410B981, dark: 0x2E34D399)
        case .code: Color(light: 0x21D97706, dark: 0x2EFBBF24)
        case .text: Color(light: 0x1F2563EB, dark: 0x2E60A5FA)
        }
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .fill(background)
            if info.kind == .image {
                LucideIcon(Lucide.image, size: 15, color: foreground)
            } else {
                Text(info.label)
                    .font(.nf(fontSize, weight: 700))
                    .tracking(-0.2)
                    .foregroundStyle(foreground)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
            }
        }
        .frame(width: size, height: size)
        .dynamicTypeSize(.medium)
        .accessibilityHidden(accessibilityHidden)
    }
}

/// 选好的附件：图片与非图片文件均采用等宽等高的 96×96 正方形瓷砖（连续圆角 14、右上角圆形移除键）；
/// 非图片卡片左上放 26pt 语义徽章，底部最多两行文件名与紧凑体积。
/// 加进来就在后台上传（`EagerUploads`）：上传中盖一层半透明并显示进度环，失败时整块泛红、中间是重试键；
/// 右上角的 ✕ 一直可点（上传中的会停掉）。
struct PendingFiles: View {
    let files: [LocalFile]
    let uploads: [String: FileUpload]
    let onRemove: (String) -> Void
    let onRetry: (String) -> Void

    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        ChatFlowLayout(spacing: 8, lineSpacing: 8) {
            ForEach(files, id: \.uri) { file in
                if file.isImage {
                    imageTile(file)
                } else {
                    fileCard(file)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.bottom, 12)
    }

    private func imageTile(_ file: LocalFile) -> some View {
        ChatAttachmentThumbnail(source: file.uri, side: 96, cornerRadius: 14)
            .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(tileBorder(file), lineWidth: 1) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(file.name)
            .accessibilityAddTraits(.isImage)
            .overlay { UploadTileStatus(upload: uploads[file.uri], filename: file.name) { onRetry(file.uri) } }
            .overlay(alignment: .topTrailing) {
                Button {
                    onRemove(file.uri)
                } label: {
                    LucideIcon(Lucide.x, size: 14, color: .white)
                        .frame(width: 24, height: 24)
                        .background(Color(argb: 0x99000000), in: Circle())
                        .frame(width: 36, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.pressable(background: .clear, pressedBackground: nil, cornerRadius: 18, scale: 0.94))
                .accessibilityLabel(L("remove_image"))
            }
    }

    private func tileBorder(_ file: LocalFile) -> Color {
        uploads[file.uri]?.isFailed == true ? Color(light: 0x80DC2626, dark: 0x99F87171) : Sm.border
    }

    /// 非图片文件卡片：与图片缩略图等宽等高（96×96pt）、同 14pt 连续圆角、右上独立圆形移除键。
    private func fileCard(_ file: LocalFile) -> some View {
        let badge = fileBadgeInfo(filename: file.name, mimeType: file.mimeType)
        let sizeText = file.size > 0 ? formatUploadSize(file.size) : ""
        let cardBg: Color = chromePath == .native ? Color.primary.opacity(0.055) : Sm.codeBackground
        let removeBg: Color = chromePath == .native
            ? Color.primary.opacity(0.09)
            : Color(light: 0x14141417, dark: 0x24F5F5F7)

        return VStack(alignment: .leading, spacing: 0) {
            FileTypeBadge(info: badge, size: 26, cornerRadius: 7, fontSize: 8)
            Spacer(minLength: 4)
            VStack(alignment: .leading, spacing: 2) {
                Text(file.name)
                    .font(.nf(11.5, weight: 600))
                    .foregroundStyle(Sm.ink)
                    .lineLimit(2)
                if !sizeText.isEmpty {
                    Text(sizeText)
                        .font(.nf(10))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                }
            }
        }
        .padding(8)
        .frame(width: 96, height: 96, alignment: .topLeading)
        .dynamicTypeSize(...DynamicTypeSize.large)
        .background(cardBg, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(tileBorder(file), lineWidth: 1)
        }
        .overlay { UploadTileStatus(upload: uploads[file.uri], filename: file.name) { onRetry(file.uri) } }
        .overlay(alignment: .topTrailing) {
            Button {
                onRemove(file.uri)
            } label: {
                LucideIcon(Lucide.x, size: 13, color: Sm.muted)
                    .frame(width: 24, height: 24)
                    .background(removeBg, in: Circle())
                    .frame(width: 36, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.pressable(background: .clear, pressedBackground: nil, cornerRadius: 18, scale: 0.94))
            .accessibilityLabel(L("sb_remove_title", file.name))
        }
    }
}

/// 附件瓷砖上的上传状态（网页 UploadTileStatus，Android UploadTileOverlay）：上传中是半透明遮罩 + 进度环，
/// 失败是泛红 + 重试键，传好了什么都不盖。
struct UploadTileStatus: View {
    let upload: FileUpload?
    let filename: String
    let onRetry: () -> Void

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        switch upload {
        case let .uploading(progress):
            let status = progress.map { "\(L("upload_uploading")) \($0)%" } ?? L("upload_uploading")
            let label: String = "\(filename), \(status)"
            shape
                .fill(Color(light: 0x94FFFFFF, dark: 0x7A000000))
                .overlay { UploadProgressRing(progress: progress) }
                .allowsHitTesting(false)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(label)
        case .failed:
            let retryLabel: String = "\(L("upload_retry")): \(filename)"
            shape
                .fill(Color(light: 0x14DC2626, dark: 0x1FF87171))
                .overlay { shape.strokeBorder(Color(light: 0x8CDC2626, dark: 0x99F87171), lineWidth: 1.5) }
                .overlay {
                    Button(action: onRetry) {
                        LucideIcon(Lucide.rotateCw, size: 16, color: .white)
                            .frame(width: 34, height: 34)
                            .background(Color(argb: 0xAD111111), in: Circle())
                            .shadow(color: Color(argb: 0x2E000000), radius: 2, y: 1)
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.pressable(background: .clear, pressedBackground: nil, cornerRadius: 22, scale: 0.94))
                    .accessibilityLabel(retryLabel)
                    .accessibilityHint(L("upload_tile_failed"))
                }
        case .ready, nil:
            EmptyView()
        }
    }
}

/// 上传进度环（网页 UploadProgressRing）：灰色底圈 + 墨色弧。知道进度时按百分比画（至少 4%），
/// 不知道时画 28% 的弧转圈；系统打开了「减少动态效果」时不转。
struct UploadProgressRing: View {
    let progress: Int?
    var size: CGFloat = 30

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var spinning = false

    var body: some View {
        let line = size * 0.1
        let sweep: CGFloat = progress.map { max(0.04, CGFloat(min(100, max(0, $0))) / 100) } ?? 0.28
        let indeterminate = progress == nil && !reduceMotion
        ZStack {
            Circle().stroke(Sm.ink.opacity(0.16), lineWidth: line)
            Circle()
                .trim(from: 0, to: sweep)
                .stroke(Sm.ink, style: StrokeStyle(lineWidth: line, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: sweep)
        }
        .padding(line / 2)
        .frame(width: size, height: size)
        .rotationEffect(.degrees(indeterminate && spinning ? 360 : 0))
        .animation(indeterminate ? .linear(duration: 0.9).repeatForever(autoreverses: false) : nil, value: spinning)
        .onAppear { spinning = true }
        .accessibilityHidden(true)
    }
}

/// 限制子视图最大宽度而不强行撑宽短内容（配合 ChatFlowLayout 让已发送文件卡片随文字自适应，最长 240pt）。
private struct MaxWidthCapLayout: Layout {
    let maxWidth: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let width = min(proposal.width ?? maxWidth, maxWidth)
        return subview.sizeThatFits(ProposedViewSize(width: width, height: proposal.height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let subview = subviews.first else { return }
        subview.place(
            at: bounds.origin,
            anchor: .topLeading,
            proposal: ProposedViewSize(width: bounds.width, height: bounds.height)
        )
    }
}

/// 发言下面的非图片文件卡片（与网页 SentFileCard / Android SentFileCard 对齐）：28pt 语义徽章 + 文件名与类型/大小。
struct ChatFileChip: View {
    let attachment: AttachmentDto

    var body: some View {
        let badge = fileBadgeInfo(filename: attachment.filename, mimeType: attachment.mimeType)
        let meta = formatFileMeta(label: badge.label, size: attachment.size)
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)

        MaxWidthCapLayout(maxWidth: 240) {
            HStack(spacing: 8) {
                FileTypeBadge(info: badge, size: 28, cornerRadius: 6, fontSize: 8.5)
                VStack(alignment: .leading, spacing: 1) {
                    Text(attachment.filename)
                        .font(.nf(12, weight: 550))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                    Text(meta)
                        .font(.nf(10.5))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                }
            }
            .padding(.leading, 7)
            .padding(.trailing, 10)
            .padding(.vertical, 6)
            .background(Sm.surface, in: shape)
            .overlay { shape.strokeBorder(Sm.border, lineWidth: 1) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// 输入卡片控件下方的小字（上距 8、左右 4、12 灰 / 行高 16）：发送前重传快过期附件时的 "Preparing attachments…"。
struct ComposerStatus: View {
    let upload: ChatUploadProgress?

    var body: some View {
        if let line = statusLine {
            Text(line)
                .font(.nf(12))
                .nfLineHeight(16, fontSize: 12)
                .foregroundStyle(Sm.muted)
                .padding(.top, 8)
                .padding(.horizontal, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var statusLine: String? {
        switch upload {
        case .preparing:
            return L("upload_preparing")
        case nil:
            return nil
        }
    }
}

/// 「生成图片」模式打开时，输入框上方的可点掉的标记（.image-mode-chip）：高 32、全圆角、浅蓝底 rgba(35,131,226,.12)、
/// 蓝字 14 / 500，图标 ImagePlus 16、✕ 14，间距 6.4、左右 11.2，离行首 4。
struct ImageModeChip: View {
    let action: () -> Void

    var body: some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            HStack(spacing: 6.4) {
                LucideIcon(Lucide.imagePlus, size: 16, color: Sm.blue)
                Text(L("create_image"))
                    .font(.nf(14, weight: 500))
                    .foregroundStyle(Sm.blue)
                    .lineLimit(1)
                LucideIcon(Lucide.x, size: 14, color: Sm.blue)
            }
            .padding(.horizontal, 11.2)
            .frame(height: 32)
        }
        .buttonStyle(.pressable(background: Color(argb: 0x1F2383E2), cornerRadius: 16, scale: 0.97))
        .accessibilityLabel(L("image_mode_off"))
        .padding(.leading, 4)
    }
}

// MARK: - 「＋」按钮与原生液态玻璃菜单

/// 输入栏的「＋」按钮：
/// - 轻点：打开锚定在「＋」上的系统原生 Liquid Glass `.nfPopover`（顶部一键直达照片图库 / 拍照 / 选取文件，下方为附加页面、生成图片、整理成笔记、生成幻灯片）；
/// - 长按（0.35s）：触发触感反馈并在输入栏上方弹出最近相册照片快速选择条；
/// - 快速相册条打开期间：「＋」平滑旋转 45° 变为「×」，轻点即收起。
@MainActor
struct ChatAttachButton: View {
    let enabled: Bool
    @Binding var recentPhotosOpen: Bool
    /// 要弹出选择器或窗口的项在动作前调用（收起键盘）；切换「生成图片」不调用，可以接着打字。
    let onWillPresent: () -> Void
    let onPickSource: (ChatAttachmentPickerSource) -> Void
    let onAttachPages: () -> Void
    let onToggleRecentPhotos: () -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.nfChromePath) private var chromePath
    @State private var menuOpen = false
    @State private var pressing = false
    @State private var longPressHandled = false
    @State private var pendingAfterDismiss: (() -> Void)? = nil

    var body: some View {
        let iconColor: Color = {
            if !enabled { return Sm.faint }
            if recentPhotosOpen { return chromePath == .native ? chromePath.primaryInk : Sm.ink }
            return chromePath == .native ? chromePath.secondaryInk : Sm.muted
        }()
        let activeFill: Color = {
            if recentPhotosOpen {
                return chromePath == .native ? Color.primary.opacity(0.09) : Sm.active
            }
            return pressing ? Sm.hover : .clear
        }()

        LucideIcon(Lucide.plus, size: 18, strokeWidth: recentPhotosOpen ? 2 : 1.8, color: iconColor)
            .rotationEffect(.degrees(recentPhotosOpen ? 45 : 0))
            .animation(NFMotion.unlessReduced(NFMotion.spring(0.28), reduceMotion), value: recentPhotosOpen)
            .frame(width: 40, height: 40)
            .background(activeFill, in: Circle())
            .scaleEffect(pressing && !reduceMotion ? 0.92 : 1)
            .animation(NFMotion.unlessReduced(NFMotion.cssEase(0.12), reduceMotion), value: pressing)
            .contentShape(Circle())
            .allowsHitTesting(enabled)
            .onLongPressGesture(
                minimumDuration: RecentPhotosTrayPolicy.longPressDuration,
                maximumDistance: 16,
                pressing: { isPressing in
                    pressing = enabled && isPressing
                    if isPressing {
                        longPressHandled = false
                    }
                },
                perform: {
                    guard enabled else { return }
                    longPressHandled = true
                    pressing = false
                    menuOpen = false
                    Haptics.dragStart()
                    onToggleRecentPhotos()
                }
            )
            .onTapGesture {
                guard enabled else { return }
                if longPressHandled {
                    longPressHandled = false
                    return
                }
                Haptics.light()
                if recentPhotosOpen {
                    onToggleRecentPhotos()
                } else {
                    menuOpen = true
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(L(recentPhotosOpen ? "close" : "attach_add"))
            .accessibilityIdentifier("composer.attach")
            .accessibilityActions {
                Button(L("attach_source_photos")) {
                    guard enabled else { return }
                    if recentPhotosOpen {
                        recentPhotosOpen = false
                        onWillPresent()
                        onPickSource(.photos)
                    } else {
                        onToggleRecentPhotos()
                    }
                }
            }
            .nfPopover(
                isPresented: $menuOpen,
                width: 296,
                adaptCompactToSheet: false,
                contentInsets: EdgeInsets(top: 10, leading: 10, bottom: 10, trailing: 10),
                onDismiss: {
                    if let action = pendingAfterDismiss {
                        pendingAfterDismiss = nil
                        action()
                    }
                }
            ) {
                ChatAttachPopoverContent(
                    onPickSource: { source in
                        scheduleAfterDismiss {
                            onWillPresent()
                            onPickSource(source)
                        }
                    },
                    onAttachPages: {
                        scheduleAfterDismiss {
                            onWillPresent()
                            onAttachPages()
                        }
                    },
                    onToggleImageMode: {
                        Haptics.selection()
                        app.chat.setImageMode(!app.chat.state.imageMode)
                        menuOpen = false
                    },
                    onCreatePage: { sessionId in
                        scheduleAfterDismiss {
                            onWillPresent()
                            router.createPageSessionId = sessionId
                        }
                    },
                    onGenerateSlides: { sessionId in
                        scheduleAfterDismiss {
                            onWillPresent()
                            router.openSlidesWizard(.chat(sessionId: sessionId))
                        }
                    }
                )
            }
            .onChange(of: enabled) { _, nowEnabled in
                if !nowEnabled { menuOpen = false }
            }
            .onChange(of: ScreenshotHooks.dismissTick) { _, _ in
                menuOpen = false
            }
    }

    private func scheduleAfterDismiss(_ action: @escaping () -> Void) {
        pendingAfterDismiss = action
        menuOpen = false
    }
}

/// 点按「＋」展开的原生液态玻璃弹出菜单：顶部一键直达照片 / 相机 / 文件，下方为页面、图片生成与聊天整理操作。
@MainActor
private struct ChatAttachPopoverContent: View {
    let onPickSource: (ChatAttachmentPickerSource) -> Void
    let onAttachPages: () -> Void
    let onToggleImageMode: () -> Void
    let onCreatePage: (String) -> Void
    let onGenerateSlides: (String) -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath

    var body: some View {
        let state = app.chat.state
        let imageMode = state.imageMode
        // 「整理成笔记」「生成幻灯片」：有消息的已保存聊天才有（读历史中 / 失败时也算有，和 Android 的 isEmptyChat 一样）。
        let isEmptyChat = state.messages.isEmpty && !state.messagesLoading && !state.messagesFailed
        let sessionId = isEmptyChat ? nil : state.activeSessionId
        let createPageEnabled = !state.sending && state.upload == nil
        let hasCamera = UIImagePickerController.isSourceTypeAvailable(.camera)

        VStack(alignment: .leading, spacing: 6) {
            // 顶部快捷瓷砖行（对齐 ChatGPT / Claude / Gemini iOS）：一键直达照片图库、拍照、选取文件。
            HStack(spacing: 6) {
                quickTile(icon: Lucide.image, title: L("attach_source_photos")) {
                    onPickSource(.photos)
                }
                if hasCamera {
                    quickTile(icon: Lucide.camera, title: L("attach_source_camera")) {
                        onPickSource(.camera)
                    }
                }
                quickTile(icon: Lucide.paperclip, title: L("attach_source_files")) {
                    onPickSource(.files)
                }
            }

            NFDivider()
                .padding(.vertical, 2)

            actionRow(
                icon: Lucide.fileText,
                title: L("attach_pages"),
                subtitle: L("attach_pages_desc"),
                action: onAttachPages
            )

            actionRow(
                icon: Lucide.imagePlus,
                title: L("create_image"),
                subtitle: L(imageMode ? "create_image_on" : "create_image_desc"),
                checked: imageMode,
                action: onToggleImageMode
            )

            if let sessionId {
                NFDivider()
                    .padding(.vertical, 2)

                actionRow(
                    icon: Lucide.filePlus,
                    title: L("create_page"),
                    subtitle: L("create_page_title"),
                    enabled: createPageEnabled
                ) {
                    onCreatePage(sessionId)
                }

                actionRow(
                    icon: Lucide.presentation,
                    title: L("slides_generate"),
                    subtitle: L("slides_generate_from_chat"),
                    enabled: createPageEnabled
                ) {
                    onGenerateSlides(sessionId)
                }
            }
        }
    }

    private func quickTile(icon: [String], title: String, action: @escaping () -> Void) -> some View {
        let tileBg: Color = chromePath == .native ? Color.primary.opacity(0.06) : Sm.hover
        return Button {
            Haptics.light()
            action()
        } label: {
            VStack(spacing: 6) {
                LucideIcon(icon, size: 20, strokeWidth: 1.85, color: Sm.ink)
                Text(title)
                    .font(.nf(11.5, weight: 550))
                    .foregroundStyle(Sm.text)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                    .minimumScaleFactor(0.82)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, minHeight: 58)
            .padding(.horizontal, 6)
            .padding(.vertical, 10)
        }
        .buttonStyle(.pressable(background: tileBg, pressedBackground: Sm.active, cornerRadius: 14, scale: 0.97))
    }

    private func actionRow(
        icon: [String],
        title: String,
        subtitle: String?,
        checked: Bool = false,
        enabled: Bool = true,
        action: @escaping () -> Void
    ) -> some View {
        let rowBg: Color = checked
            ? (chromePath == .native ? Color.primary.opacity(0.065) : Sm.hover)
            : .clear
        return Button {
            Haptics.light()
            action()
        } label: {
            HStack(spacing: 12) {
                LucideIcon(icon, size: 18, strokeWidth: 1.85, color: enabled ? (checked ? Sm.blue : Sm.ink) : Sm.faint)
                    .frame(width: 24, height: 24)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.nf(14.5, weight: 550))
                        .foregroundStyle(enabled ? Sm.ink : Sm.faint)
                        .lineLimit(1)
                    if let subtitle {
                        Text(subtitle)
                            .font(.nf(12))
                            .foregroundStyle(enabled ? Sm.muted : Sm.faint)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 4)
                if checked {
                    LucideIcon(Lucide.check, size: 16, strokeWidth: 2.2, color: Sm.blue)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(.pressable(background: rowBg, pressedBackground: Sm.hover, cornerRadius: 12, scale: 0.98))
        .disabled(!enabled)
    }
}
