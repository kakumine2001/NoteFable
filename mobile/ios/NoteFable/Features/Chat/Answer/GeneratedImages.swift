import Photos
import SwiftUI
import UIKit

// 回答里生成的图片和"生成中"的占位卡片（网页 chat-message.tsx 的 .generated-image-*，Android `AssistantTurn.kt` 的 GeneratedImage、
// `PaperArtist.kt` 的 GeneratingImagePreview）。

// MARK: - 生成的图片

/// .generated-image-grid：最宽 576、间距 12、下距 13.6。
struct GeneratedImageGrid: View {
    let images: [GeneratedImageDto]
    let postcardStart: Date?
    let freshDeliveryID: String?
    @Environment(AppEnvironment.self) private var app

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(images) { image in
                GeneratedImageView(image: image, postcardStart: image.id == freshDeliveryID ? postcardStart : nil)
                    .id(app.identityGeneration)
            }
        }
        .frame(maxWidth: 576, alignment: .leading)
        .padding(.bottom, 13.6)
    }
}

/// .generated-image-shell + .generated-image-download：圆角 16、淡色内细线（浅色 .06 / 深色 .10）、#fcfcfc 浅色加载底；
/// 整图可点打开全屏查看器；右下角 36 圆形下载键（44 触控区、视觉端距底与末端 12，走 App 的玻璃/材质规范与对应图标色）。
@MainActor
private struct GeneratedImageView: View {
    let image: GeneratedImageDto
    let postcardStart: Date?

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.nfChromePath) private var chromePath
    // 对账后同一张图的地址会变成附件地址。保留本次拿到的原图，打开与下载也不依赖再次联网。
    @State private var source: GeneratedImageDto
    @State private var loaded: UIImage?
    @State private var failed = false
    @State private var attempt = 0

    init(image: GeneratedImageDto, postcardStart: Date?) {
        self.image = image
        self.postcardStart = postcardStart
        _source = State(initialValue: image)
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let effectiveSource = source.readSource(attempt: attempt, baseURL: app.config.baseURL)
        let fresh = attempt <= 2 ? postcardStart : nil
        Group {
            if let shown = loaded ?? RemoteImageLoader.cachedImage(effectiveSource.dataUrl, app: app) {
                VStack(alignment: .leading, spacing: 6) {
                    picture(shown, source: effectiveSource, shape: shape)
                        .overlay {
                            if let fresh { PaperReveal(startedAt: fresh).clipShape(shape).allowsHitTesting(false) }
                        }
                    if let label = image.modelLabel ?? source.modelLabel {
                        Text(L("generated_by_model", label))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } else if failed {
                Button {
                    failed = false
                    source = image
                    attempt += 1
                } label: {
                    Text(L("retry"))
                        .frame(maxWidth: .infinity, minHeight: 144)
                        .background(Sm.sidebar, in: shape)
                }
                .buttonStyle(.plain)
            } else if let fresh {
                GeneratingImagePreview(startedAt: fresh)
            } else {
                Color(light: 0xFFFCFCFC, dark: 0xFF202020)
                    .aspectRatio(1, contentMode: .fit)
                    .clipShape(shape)
            }
        }
        .task(id: attempt) {
            guard loaded == nil, !failed else { return }
            let result = await RemoteImageLoader.image(effectiveSource.dataUrl, app: app)
            guard !Task.isCancelled else { return }
            if let result {
                loaded = result
            } else if attempt < 2, source.readSource(attempt: 1, baseURL: app.config.baseURL).dataUrl != source.dataUrl {
                try? await Task.sleep(for: .milliseconds(attempt == 0 ? 500 : 800))
                guard !Task.isCancelled else { return }
                attempt += 1
            } else {
                failed = true
            }
        }
    }

    private func picture(_ shown: UIImage, source: GeneratedImageDto, shape: RoundedRectangle) -> some View {
        ZStack(alignment: .bottomTrailing) {
            Button {
                router.openImageViewer(
                    ViewerImage(
                        id: image.id,
                        dataUrl: source.dataUrl,
                        mimeType: source.mimeType,
                        alt: L("generated_image")
                    )
                )
            } label: {
                Image(uiImage: shown)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .background { Color.white.padding(0.5) }
                    .accessibilityLabel(L("generated_image"))
                    .frame(maxWidth: .infinity)
                    .background(Color(light: 0xFFFCFCFC, dark: 0xFF202020))
                    .clipShape(shape)
                    .imageViewerSource(id: image.id, cornerRadius: 16)
                    .overlay {
                        shape
                            .strokeBorder(Color(light: 0x0F0F172A, dark: 0x1AFFFFFF), lineWidth: 1)
                            .allowsHitTesting(false)
                    }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("image_open"))
            .accessibilityIdentifier("generated-image.open.\(image.id)")

            // 44pt 触控区居中包着 36pt 玻璃圆按钮，视觉边缘距底与行尾各 12pt。
            Button {
                GeneratedImageSaver.save(source, app: app)
            } label: {
                LucideIcon(Lucide.download, size: 20, color: chromePath.primaryInk)
                    .frame(width: 36, height: 36)
                    .nfGlassBackground(.interactive, in: Circle(), solidFill: Sm.surface, stroke: Sm.borderStrong)
                    .frame(width: 44, height: 44)
                    .contentShape(Circle())
            }
            .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: 22, scale: chromePath == .native ? 1 : 0.96))
            .padding(.trailing, 8)
            .padding(.bottom, 8)
            .accessibilityLabel(L("image_download"))
            .accessibilityIdentifier("generated-image.download.\(image.id)")
        }
    }
}

// MARK: - 存进相册

/// 生成图片的"下载"：存进系统相册（Android 是 Pictures 目录）。只申请"添加照片"的权限，不读相册。
/// 文件名和网页的下载名同一个规则：`notefable-<id>.<扩展名>`，扩展名按图片的类型（jpg / webp / gif，默认 png），
/// id 里不安全的字符换成 `_`。保存在 App 级的任务里跑：这一回合滚出屏幕、对账换了消息 ID 也不中断。
enum GeneratedImageSaver {
    static func fileName(id: String, mimeType: String) -> String {
        var safe = ""
        for scalar in id.unicodeScalars {
            if ChatText.isASCIIAlphanumeric(scalar) || scalar == "." || scalar == "_" || scalar == "-" {
                safe.unicodeScalars.append(scalar)
            } else {
                safe.append("_")
            }
        }
        while safe.hasPrefix(".") { safe.removeFirst() }
        while safe.hasSuffix(".") { safe.removeLast() }
        if safe.isEmpty { safe = "image" }
        return "notefable-\(safe).\(fileExtension(mimeType))"
    }

    static func fileExtension(_ mimeType: String) -> String {
        let type = mimeType.lowercased().prefix { $0 != ";" }.trimmingCharacters(in: .whitespaces)
        switch type {
        case "image/jpeg", "image/jpg": return "jpg"
        case "image/webp": return "webp"
        case "image/gif": return "gif"
        default: return "png"
        }
    }

    /// 按文件头认图片的类型；认不出来返回 nil（用服务端给的类型）。
    static func sniffMimeType(_ data: Data) -> String? {
        let head = [UInt8](data.prefix(12))
        if head.count >= 3, head[0] == 0xFF, head[1] == 0xD8, head[2] == 0xFF { return "image/jpeg" }
        if head.count >= 4, head[0] == 0x89, head[1] == 0x50, head[2] == 0x4E, head[3] == 0x47 { return "image/png" }
        if head.count >= 4, head[0] == 0x47, head[1] == 0x49, head[2] == 0x46, head[3] == 0x38 { return "image/gif" }
        if head.count >= 12, head[0] == 0x52, head[1] == 0x49, head[2] == 0x46, head[3] == 0x46,
           head[8] == 0x57, head[9] == 0x45, head[10] == 0x42, head[11] == 0x50 { return "image/webp" }
        return nil
    }

    /// 读出原图字节（不重新编码）、识别 MIME 类型并按统一规则生成文件名（支持 data:、本机 file:// 和本站 /api/…）。
    @MainActor
    static func loadOriginalData(_ image: GeneratedImageDto, app: AppEnvironment) async throws -> (data: Data, mimeType: String, fileName: String) {
        let data: Data
        if let bytes = dataUrlBytes(image.dataUrl) {
            data = bytes
        } else if let url = URL(string: image.dataUrl), url.isFileURL {
            data = try await Task.detached(priority: .userInitiated) {
                try Data(contentsOf: url)
            }.value
        } else {
            data = try await app.fetchData(image.dataUrl)
        }
        let mimeType = sniffMimeType(data) ?? image.mimeType
        let name = fileName(id: image.id, mimeType: mimeType)
        return (data, mimeType, name)
    }

    /// 开始保存并用提示条说明进度和结果（开始时是网页已有的"正在下载…"）。
    @MainActor
    static func save(_ image: GeneratedImageDto, app: AppEnvironment) {
        Toast.show(L("downloading"))
        Task { @MainActor in
            do {
                let loaded = try await loadOriginalData(image, app: app)
                try await addToPhotos(loaded.data, fileName: loaded.fileName)
                Toast.show(L("save_saved"))
            } catch GeneratedImageSaveError.photosDenied {
                Toast.show(L("photos_access_denied"), long: true)
            } catch {
                Toast.show(L("request_failed", app.systemText.localize(chatFailureDetail(error))), long: true)
            }
        }
    }

    private static func addToPhotos(_ data: Data, fileName: String) async throws {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard status == .authorized || status == .limited else { throw GeneratedImageSaveError.photosDenied }
        try await PHPhotoLibrary.shared().performChanges {
            let request = PHAssetCreationRequest.forAsset()
            let options = PHAssetResourceCreationOptions()
            options.originalFilename = fileName
            // 原样写入字节（不重新编码），类型和文件名都保留。
            request.addResource(with: .photo, data: data, options: options)
        }
    }
}

enum GeneratedImageSaveError: Error {
    /// 用户没有允许往相册里添加照片。
    case photosDenied
}
