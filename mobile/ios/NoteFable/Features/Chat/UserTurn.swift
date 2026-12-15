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
    let editDraft: RejectedEdit?
    let busy: Bool
    let maxEditorHeight: CGFloat
    var onEditingChange: (Bool) -> Void = { _ in }

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @State private var editing: Bool
    @State private var columnWidth: CGFloat = 345

    init(
        message: UiMessage,
        canEdit: Bool,
        editDraft: RejectedEdit?,
        busy: Bool,
        maxEditorHeight: CGFloat,
        onEditingChange: @escaping (Bool) -> Void = { _ in }
    ) {
        self.message = message
        self.canEdit = canEdit
        self.editDraft = editDraft
        self.busy = busy
        self.maxEditorHeight = maxEditorHeight
        self.onEditingChange = onEditingChange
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
                    initial: editDraft?.text ?? message.content,
                    busy: busy,
                    maxHeight: maxEditorHeight,
                    onCancel: {
                        editing = false
                        if editDraft != nil { app.chat.dismissRejectedEdit() }
                    },
                    onSubmit: { text in
                        app.aiConsent.require {
                            if app.chat.editMessage(message.id, text: text) { editing = false }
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
        .onChange(of: editDraft?.token) { _, token in
            editing = token != nil
        }
        .onChange(of: editing, initial: true) { _, now in
            onEditingChange(now)
        }
        .onDisappear {
            if editing { onEditingChange(false) }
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
                            .imageViewerSource(id: image.id, cornerRadius: cornerRadius)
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

/// 本机单图缩略图内存缓存（按身份代际 + 地址），避免滚动复用或刚发完的本机图片回退成占位方框。
@MainActor
private enum UserSingleImageCache {
    private static let cache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 48
        return cache
    }()

    static func get(key: String, generation: Int) -> UIImage? {
        cache.object(forKey: "\(generation)|\(key)" as NSString)
    }

    static func set(_ image: UIImage, key: String, generation: Int) {
        cache.setObject(image, forKey: "\(generation)|\(key)" as NSString)
    }
}

/// 单张用户图片独立卡片：保留原图宽高比并限宽限高，未加载完成时以柔和占位撑开，点击打开全屏查看器。
/// 同一身份下刚发送的本机 file:// 切换到服务端 /api/attachments/… 地址时，保留旧图直到新地址解码完成，避免闪白或高度跳动。
@MainActor
private struct UserSingleImageCard: View {
    let image: AttachmentDto
    let columnWidth: CGFloat
    let cornerRadius: CGFloat
    let onOpen: () -> Void

    @Environment(AppEnvironment.self) private var app
    @Environment(\.displayScale) private var displayScale
    @State private var loaded: (image: UIImage, generation: Int)?

    private var source: String { image.dataUrl ?? "" }

    private var currentImage: UIImage? {
        if !isLocalFile, let remote = RemoteImageLoader.cachedImage(source, app: app) {
            return remote
        }
        if let cached = UserSingleImageCache.get(key: source, generation: app.identityGeneration)
            ?? UserSingleImageCache.get(key: image.id, generation: app.identityGeneration)
        {
            return cached
        }
        if let loaded, loaded.generation == app.identityGeneration {
            return loaded.image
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
                        .background { Color.white.padding(0.5) }
                }
            }
            .frame(width: CGFloat(cardSize.width), height: CGFloat(cardSize.height))
            .clipShape(shape)
            .imageViewerSource(id: image.id, cornerRadius: cornerRadius)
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
            let generation = app.identityGeneration
            let result: UIImage?
            if let url = URL(string: source), url.isFileURL {
                let pixels = Int((260 * max(1, displayScale)).rounded(.up))
                result = await ChatLocalImageLoader.thumbnail(url, maxPixel: pixels)
            } else {
                result = await RemoteImageLoader.image(source, app: app)
            }
            if !Task.isCancelled, let result, app.identityGeneration == generation {
                UserSingleImageCache.set(result, key: source, generation: generation)
                UserSingleImageCache.set(result, key: image.id, generation: generation)
                loaded = (result, generation)
            }
        }
    }
}

/// 提问的文字：回答里引用来问的，开头的引用和提问分开显示（`ChatQuote.split`）。
private struct UserTurnText: View {
    let content: String

    @Environment(\.chatFindHighlight) private var findHighlight
    @Environment(\.chatFindMessageKey) private var findMessageKey

    var body: some View {
        let parts = ChatQuote.split(content)
        let bodySpans = spans(ChatFind.userBodyKey, parts.body)
        VStack(alignment: .leading, spacing: 0) {
            if let quote = parts.quote {
                let quoteSpans = spans(ChatFind.userQuoteKey, quote)
                ChatQuoteText(quote: quote, lineLimit: nil, find: quoteSpans)
                    // 聊天内查找的滚动方块：引用的文字左边让出竖线和 12.4 的内边距。
                    .chatFindMarker(currentMatch(ChatFind.userQuoteKey, quoteSpans)) { size in
                        markerRect(quoteSpans, in: quote, fontSize: 13, lineHeight: 23.2, inset: 12.4, width: size.width)
                    }
                    .padding(.bottom, 8)
            }
            Text(ChatFindPaint.attributed(parts.body, bodySpans))
                .font(.nf(15))
                .nfLineHeight(28, fontSize: 15)
                .foregroundStyle(Sm.text)
                .fixedSize(horizontal: false, vertical: true)
                // 聊天内查找：较长的提问里，现在那处所在的那一行。
                .chatFindMarker(currentMatch(ChatFind.userBodyKey, bodySpans)) { size in
                    markerRect(bodySpans, in: parts.body, fontSize: 15, lineHeight: 28, inset: 0, width: size.width)
                }
        }
        .textSelection(.enabled)
    }

    /// 现在那处在单元 `unit` 里时是它，否则 nil。
    private func currentMatch(_ unit: String, _ spans: [ChatFindSpan]) -> ChatFindMatch? {
        guard spans.contains(where: \.current), let match = findHighlight?.current else { return nil }
        guard match.messageKey == findMessageKey, match.unit == unit else { return nil }
        return match
    }

    private func markerRect(
        _ spans: [ChatFindSpan], in text: String, fontSize: CGFloat, lineHeight: CGFloat, inset: CGFloat, width: CGFloat
    ) -> CGRect? {
        guard let span = spans.first(where: \.current) else { return nil }
        let rect = ChatFindGeometry.rect(of: span, in: text, fontSize: fontSize, lineHeight: lineHeight, width: width - inset)
        return rect?.offsetBy(dx: inset, dy: 0)
    }

    /// 聊天内查找要涂色的地方（单元同 `ChatFind.userUnits`）。
    private func spans(_ unit: String, _ text: String) -> [ChatFindSpan] {
        guard let findHighlight, let findMessageKey else { return [] }
        return findHighlight.spans(messageKey: findMessageKey, unit: unit, text: text)
    }
}
