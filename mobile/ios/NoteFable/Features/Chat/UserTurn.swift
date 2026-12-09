import SwiftUI
import UIKit

/// 一条提问（Android ChatScreen.kt 的 `UserTurn`，网页 chat-message.tsx 的用户消息）。提问上方没有标签。
/// - 整体靠行尾对齐（ChatGPT / Gemini / Claude 风格），与左对齐整宽的回答清晰区分。
/// - 图片附件完全独立于文字气泡之外，位于上方：
///   - 单张图按自然宽高比呈现为大圆角独立卡片（18pt 连续圆角、1pt 淡色内细线）；
///   - 两张图并排双列（16pt 圆角）；三张及以上为紧凑行尾对齐网格（14pt 圆角）。
/// - 非图片附件与已附页面同样靠行尾排在文字气泡上方；无文字时不画空的文字气泡。
/// - 文字气泡按内容自适应宽度（上限列宽 82% / 560pt），20pt 连续圆角、内边距 10×16、字 15 / 行高 28，气泡内文字靠行首排布；
///   进入改写编辑态时展开至整列宽方便修改。
/// - 已经保存到服务端的提问下面靠行尾显示版本切换、复制、编辑。
struct UserTurn: View {
    let message: UiMessage
    /// 生成图片的提问不能编辑。
    let canEdit: Bool
    /// 被拒绝的改写（上限、断网）：编辑框带着这段文字重新打开（网页 rejectedEdit）。
    let editDraft: String?
    let busy: Bool
    let maxEditorHeight: CGFloat

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var editing: Bool
    @State private var columnWidth: CGFloat = 345

    init(message: UiMessage, canEdit: Bool, editDraft: String?, busy: Bool, maxEditorHeight: CGFloat) {
        self.message = message
        self.canEdit = canEdit
        self.editDraft = editDraft
        self.busy = busy
        self.maxEditorHeight = maxEditorHeight
        _editing = State(initialValue: editDraft != nil)
    }

    var body: some View {
        let images = message.attachments.filter { Self.isImage($0) }
        let files = message.attachments.filter { !Self.isImage($0) }
        let bubbleMax = CGFloat(UserAttachmentLayout.bubbleMaxWidth(for: Double(columnWidth)))

        VStack(alignment: .trailing, spacing: 8) {
            if !images.isEmpty {
                userImagesSection(images)
            }
            if !files.isEmpty {
                ChatFlowLayout(spacing: 6, lineSpacing: 6, alignment: .trailing) {
                    ForEach(files) { file in
                        ChatFileChip(attachment: file)
                    }
                }
                .frame(maxWidth: min(columnWidth * 0.88, 560), alignment: .trailing)
            }
            if !message.pages.isEmpty {
                ChatFlowLayout(spacing: 6, lineSpacing: 6, alignment: .trailing) {
                    ForEach(message.pages) { page in
                        PageChip(page: page, removable: false) { router.openNote(page.id) }
                    }
                }
                .frame(maxWidth: min(columnWidth * 0.88, 560), alignment: .trailing)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(L("attached_pages"))
            }
            if editing {
                let editShape = RoundedRectangle(cornerRadius: 18, style: .continuous)
                UserMessageEditor(
                    initial: editDraft ?? message.content,
                    busy: busy,
                    maxHeight: maxEditorHeight,
                    onCancel: {
                        editing = false
                        if editDraft != nil { app.chat.dismissRejectedEdit() }
                    },
                    onSubmit: { text in
                        app.aiConsent.require {
                            editing = false
                            app.chat.editMessage(message.id, text: text)
                        }
                    }
                )
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Sm.userBubble, in: editShape)
            } else if !message.content.isEmpty {
                let bubbleShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
                UserTurnText(content: message.content)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(Sm.userBubble, in: bubbleShape)
                    .frame(maxWidth: bubbleMax, alignment: .trailing)
            }
            // 复制、编辑、版本切换：已经保存到服务端的提问才有（网页 isSavedMessageId），靠行尾紧贴气泡下方。
            if !editing, !message.id.hasPrefix(ChatViewModel.LOCAL_ID_PREFIX) {
                UserTurnActions(message: message, busy: busy, canEdit: canEdit) { editing = true }
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            if width > 0, abs(width - columnWidth) > 1 {
                columnWidth = width
            }
        }
        // 被拒的改写回来时重新打开编辑框；它被清掉（取消、换了聊天）时关上。
        .onChange(of: editDraft) { _, draft in
            editing = draft != nil
        }
    }

    @ViewBuilder
    private func userImagesSection(_ images: [AttachmentDto]) -> some View {
        let count = images.count
        let cornerRadius = CGFloat(UserAttachmentLayout.imageCornerRadius(for: count))
        if count == 1, let image = images.first {
            UserSingleImageCard(
                image: image,
                columnWidth: columnWidth,
                cornerRadius: cornerRadius
            ) {
                openViewer(for: image)
            }
        } else {
            let side = CGFloat(UserAttachmentLayout.multiImageSide(count: count, columnWidth: Double(columnWidth)))
            let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            ChatFlowLayout(spacing: 6, lineSpacing: 6, alignment: .trailing) {
                ForEach(images) { image in
                    Button {
                        openViewer(for: image)
                    } label: {
                        ChatAttachmentThumbnail(source: image.dataUrl ?? "", side: side, cornerRadius: cornerRadius)
                            .overlay {
                                shape
                                    .strokeBorder(Color(light: 0x0F0F172A, dark: 0x1AFFFFFF), lineWidth: 1)
                                    .allowsHitTesting(false)
                            }
                    }
                    .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: cornerRadius, scale: 0.97))
                    .accessibilityLabel(L("image_open"))
                    .accessibilityIdentifier("user-image.open.\(image.id)")
                }
            }
            .frame(maxWidth: min(columnWidth * 0.88, 560), alignment: .trailing)
        }
    }

    private func openViewer(for image: AttachmentDto) {
        router.openImageViewer(
            ViewerImage(
                id: image.id,
                dataUrl: image.dataUrl ?? "",
                mimeType: image.mimeType,
                // 没有文件名的图片读成"图片"（不是"生成的图片"：这是用户自己附的）。
                alt: image.filename.isEmpty ? L("sb_image_label") : image.filename
            )
        )
    }

    private static func isImage(_ attachment: AttachmentDto) -> Bool {
        attachment.dataUrl != nil && attachment.mimeType.hasPrefix("image/")
    }
}

/// 单张用户图片独立卡片：保留原图宽高比并限宽限高，未加载完成时以柔和占位撑开，点击打开全屏查看器。
@MainActor
private struct UserSingleImageCard: View {
    let image: AttachmentDto
    let columnWidth: CGFloat
    let cornerRadius: CGFloat
    let onOpen: () -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.displayScale) private var displayScale
    @State private var loaded: (source: String, generation: Int, image: UIImage)?

    private var source: String { image.dataUrl ?? "" }

    private var currentImage: UIImage? {
        if let loaded, loaded.source == source, loaded.generation == app.identityGeneration {
            return loaded.image
        }
        if !isLocalFile {
            return RemoteImageLoader.cachedImage(source, app: app)
        }
        return nil
    }

    private var isLocalFile: Bool {
        URL(string: source)?.isFileURL == true
    }

    var body: some View {
        let shown = currentImage
        let cardSize = UserAttachmentLayout.singleImageSize(
            naturalWidth: shown.map { Double($0.size.width) },
            naturalHeight: shown.map { Double($0.size.height) },
            columnWidth: Double(columnWidth)
        )
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)

        Button(action: onOpen) {
            ZStack {
                Color(light: 0xFFFCFCFC, dark: 0xFF202020)
                if let shown {
                    Image(uiImage: shown)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                }
            }
            .frame(width: CGFloat(cardSize.width), height: CGFloat(cardSize.height))
            .clipShape(shape)
            .overlay {
                shape
                    .strokeBorder(Color(light: 0x0F0F172A, dark: 0x1AFFFFFF), lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: cornerRadius, scale: 0.98))
        .accessibilityLabel(L("image_open"))
        .accessibilityIdentifier("user-image.open.\(image.id)")
        .task(id: RemoteImageRequest(path: source, generation: app.identityGeneration)) {
            guard !source.isEmpty else { return }
            let result: UIImage?
            if let url = URL(string: source), url.isFileURL {
                let pixels = Int((260 * max(1, displayScale)).rounded(.up))
                result = await ChatLocalImageLoader.thumbnail(url, maxPixel: pixels)
            } else {
                result = await RemoteImageLoader.image(source, app: app)
            }
            if !Task.isCancelled, let result {
                loaded = (source, app.identityGeneration, result)
            }
        }
    }
}

/// 提问的文字：回答里引用来问的，开头的引用和提问分开显示（`ChatQuote.split`）。
private struct UserTurnText: View {
    let content: String

    var body: some View {
        let parts = ChatQuote.split(content)
        VStack(alignment: .leading, spacing: 0) {
            if let quote = parts.quote {
                ChatQuoteText(quote: quote, lineLimit: nil)
                    .padding(.bottom, 8)
            }
            Text(parts.body)
                .font(.nf(15))
                .nfLineHeight(28, fontSize: 15)
                .foregroundStyle(Sm.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .textSelection(.enabled)
    }
}
