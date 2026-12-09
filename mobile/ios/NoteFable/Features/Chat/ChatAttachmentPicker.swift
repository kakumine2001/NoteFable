import Photos
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// 「添加文件或照片」（Android AttachUi.kt 的 rememberFilePicker、copyPastedImage、readLocalFile）。
// iOS 支持两种入口：
// 1. 点按「＋」弹出的原生液态玻璃菜单顶部一键直达：照片图库、拍照、选取文件（不再多弹一层确认表）；
// 2. 长按「＋」在输入栏上方弹出最近相册照片快速选择条（PHPhotoLibrary），轻点照片立即附上，点「照片图库」打开完整系统选择器。
// 选好的东西都先拷进 App 的缓存目录（`Caches/attachments/<UUID>/<文件名>`）：原地址的读取权限是临时的，剪贴板也会变。
// 拷贝在后台线程做，期间 `ChatViewModel.importFiles` 不让发送。

/// 直接唤起的系统附件来源（照片图库 / 相机 / 文件 App）。
enum ChatAttachmentPickerSource: Equatable, Identifiable {
    case photos
    case camera
    case files

    var id: Self { self }
}

// MARK: - 缓存目录里的附件副本

enum ChatAttachmentFiles {
    private static let directoryName = "attachments"
    /// 一天以前的旧副本顺手删掉。
    private static let maxAge: TimeInterval = 24 * 60 * 60

    /// 文件选择器里能选的类型（网页 ATTACHMENT_ACCEPT：PNG / JPEG / WEBP、PDF、text/*、JSON；Markdown、CSV、TSV 都属于文本）。
    static let pickerTypes: [UTType] = [.png, .jpeg, .webP, .pdf, .text, .json]

    /// 粘贴进输入框的图片或文件（图片默认 image.png，文档保留原名；在后台线程做大小限制检查与拷贝）。
    static func savePasted(_ items: [ChatPastedItem]) async -> [LocalFile] {
        await Task.detached(priority: .userInitiated) { () -> [LocalFile] in
            var saved: [LocalFile] = []
            var totalBytes = 0
            for item in items {
                switch item {
                case .oversized(let name, let mimeType, let size):
                    saved.append(LocalFile(uri: "", name: name, mimeType: mimeType, size: size))
                case .data(let data, let name, let mimeType):
                    if saved.count >= MAX_UPLOAD_FILES || data.count > MAX_UPLOAD_FILE_BYTES || totalBytes + data.count > MAX_UPLOAD_TOTAL_BYTES {
                        saved.append(LocalFile(uri: "", name: name, mimeType: mimeType, size: data.count))
                    } else if let file = write(data, name: name, mimeType: mimeType) {
                        totalBytes += file.size
                        saved.append(file)
                    }
                case .fileURL(let url, let name, let mimeType):
                    if saved.count >= MAX_UPLOAD_FILES {
                        saved.append(LocalFile(uri: "", name: name, mimeType: mimeType, size: 1))
                        continue
                    }
                    if let file = copyPastedFileURL(url, name: name, mimeType: mimeType, remainingBudget: MAX_UPLOAD_TOTAL_BYTES - totalBytes) {
                        totalBytes += file.size
                        saved.append(file)
                    }
                }
            }
            return saved
        }.value
    }

    private static func copyPastedFileURL(_ source: URL, name: String, mimeType: String, remainingBudget: Int) -> LocalFile? {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        var knownSize: Int?
        var coordinationError: NSError?
        var copiedFile: LocalFile?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { readable in
            let size = (try? readable.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
            knownSize = size
            if let size, size > MAX_UPLOAD_FILE_BYTES || size > remainingBudget {
                copiedFile = LocalFile(uri: "", name: name, mimeType: mimeType, size: size)
                return
            }
            guard let target = try? newCacheURL(name: name) else { return }
            if (try? FileManager.default.copyItem(at: readable, to: target)) != nil {
                let finalSize = (try? target.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? size ?? 0
                if finalSize > MAX_UPLOAD_FILE_BYTES || finalSize > remainingBudget {
                    try? FileManager.default.removeItem(at: target)
                    copiedFile = LocalFile(uri: "", name: name, mimeType: mimeType, size: finalSize)
                } else {
                    copiedFile = LocalFile(uri: target.absoluteString, name: name, mimeType: mimeType, size: finalSize)
                }
            }
        }
        if let copiedFile { return copiedFile }
        if let knownSize, knownSize > MAX_UPLOAD_FILE_BYTES {
            return LocalFile(uri: "", name: name, mimeType: mimeType, size: knownSize)
        }
        return nil
    }

    /// 相机拍的照片：存成 JPEG，文件名 IMG_日期_时间.jpg。
    static func saveCamera(_ image: UIImage) async -> [LocalFile] {
        await Task.detached(priority: .userInitiated) { () -> [LocalFile] in
            guard let data = image.jpegData(compressionQuality: 0.9) else { return [] }
            return [write(data, name: photoName(index: 0, fileExtension: "jpg"), mimeType: "image/jpeg")].compactMap { $0 }
        }.value
    }

    /// 照片图库里选的：系统给的是 JPEG / PNG 等原始字节；模型读不了的格式（HEIC、GIF…）转成 JPEG。
    static func loadPhotos(_ items: [PhotosPickerItem]) async -> [LocalFile] {
        var files: [LocalFile] = []
        for (index, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self) else { continue }
            let saved = await Task.detached(priority: .userInitiated) { () -> LocalFile? in
                savePhoto(data, index: index)
            }.value
            if let saved { files.append(saved) }
        }
        return files
    }

    /// 从长按「＋」最近照片条点选的一张系统相册资源（支持 iCloud 照片下载与 HEIC 自动转 JPEG）。
    static func loadAsset(_ asset: PHAsset) async -> [LocalFile] {
        let data: Data? = await withCheckedContinuation { continuation in
            let lock = NSLock()
            var resumed = false
            let options = PHImageRequestOptions()
            options.isNetworkAccessAllowed = true
            options.deliveryMode = .highQualityFormat
            options.version = .current
            PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { imageData, _, _, _ in
                lock.lock()
                defer { lock.unlock() }
                guard !resumed else { return }
                resumed = true
                continuation.resume(returning: imageData)
            }
        }
        guard let data else { return [] }
        let saved = await Task.detached(priority: .userInitiated) { () -> LocalFile? in
            savePhoto(data, index: 0)
        }.value
        return saved.map { [$0] } ?? []
    }

    /// 文件选择器里选的：拷进缓存，读出文件名、类型和大小。
    static func copyPicked(_ urls: [URL]) async -> [LocalFile] {
        await Task.detached(priority: .userInitiated) { () -> [LocalFile] in
            urls.compactMap { copy($0) }
        }.value
    }

    // ---- 内部 ----

    private static func savePhoto(_ data: Data, index: Int) -> LocalFile? {
        if let known = imageType(of: data) {
            return write(data, name: photoName(index: index, fileExtension: known.fileExtension), mimeType: known.mimeType)
        }
        guard let image = UIImage(data: data), let jpeg = image.jpegData(compressionQuality: 0.9) else { return nil }
        return write(jpeg, name: photoName(index: index, fileExtension: "jpg"), mimeType: "image/jpeg")
    }

    private static func copy(_ source: URL) -> LocalFile? {
        // 文件 App 里的文件要先申请访问；iCloud 里还没下载的由 NSFileCoordinator 等它下载好。
        let scoped = source.startAccessingSecurityScopedResource()
        defer {
            if scoped { source.stopAccessingSecurityScopedResource() }
        }
        let name = source.lastPathComponent
        guard let target = try? newCacheURL(name: name) else { return nil }
        var copied = false
        var coordinationError: NSError?
        NSFileCoordinator().coordinate(readingItemAt: source, options: [], error: &coordinationError) { readable in
            copied = (try? FileManager.default.copyItem(at: readable, to: target)) != nil
        }
        guard copied, coordinationError == nil else { return nil }
        let size = (try? target.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        return LocalFile(uri: target.absoluteString, name: name, mimeType: mimeType(of: source), size: size)
    }

    private static func write(_ data: Data, name: String, mimeType: String) -> LocalFile? {
        guard let target = try? newCacheURL(name: name), (try? data.write(to: target, options: .atomic)) != nil else { return nil }
        return LocalFile(uri: target.absoluteString, name: name, mimeType: mimeType, size: data.count)
    }

    /// 新副本的位置。每个文件单独一层目录，文件名就能保留原名。
    private static func newCacheURL(name: String) throws -> URL {
        let manager = FileManager.default
        let caches = manager.urls(for: .cachesDirectory, in: .userDomainMask).first ?? manager.temporaryDirectory
        let root = caches.appendingPathComponent(directoryName, isDirectory: true)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        let now = Date()
        let existing = (try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for old in existing {
            let modified = (try? old.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            if let modified, now.timeIntervalSince(modified) > maxAge { try? manager.removeItem(at: old) }
        }
        let slot = root.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: slot, withIntermediateDirectories: true)
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let safe = trimmed.isEmpty || trimmed.contains("/") ? "file" : trimmed
        return slot.appendingPathComponent(safe, isDirectory: false)
    }

    private static func photoName(index: Int, fileExtension: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd_HHmmss"
        let suffix = index > 0 ? "_\(index + 1)" : ""
        return "IMG_\(formatter.string(from: Date()))\(suffix).\(fileExtension)"
    }

    /// 按开头的字节认出 PNG / JPEG / WEBP（附件只收这三种图片）。
    private static func imageType(of data: Data) -> (mimeType: String, fileExtension: String)? {
        let head = [UInt8](data.prefix(12))
        if head.count >= 4, Array(head[0..<4]) == [0x89, 0x50, 0x4E, 0x47] { return ("image/png", "png") }
        if head.count >= 3, Array(head[0..<3]) == [0xFF, 0xD8, 0xFF] { return ("image/jpeg", "jpg") }
        if head.count >= 12, Array(head[0..<4]) == [0x52, 0x49, 0x46, 0x46], Array(head[8..<12]) == [0x57, 0x45, 0x42, 0x50] {
            return ("image/webp", "webp")
        }
        return nil
    }

    private static func mimeType(of url: URL) -> String {
        if let type = (try? url.resourceValues(forKeys: [.contentTypeKey]))?.contentType, let mime = type.preferredMIMEType {
            return mime
        }
        if let mime = UTType(filenameExtension: url.pathExtension.lowercased())?.preferredMIMEType { return mime }
        return "application/octet-stream"
    }
}

// MARK: - 选择器

extension View {
    /// 「添加文件或照片」的几个系统界面：把 `source` 设成 `.photos` / `.camera` / `.files` 直接打开对应的系统选择器。
    func chatAttachmentPicker(source: Binding<ChatAttachmentPickerSource?>) -> some View {
        modifier(ChatAttachmentPickerModifier(source: source))
    }
}

private struct ChatAttachmentPickerModifier: ViewModifier {
    @Binding var source: ChatAttachmentPickerSource?

    @Environment(AppEnvironment.self) private var app
    @State private var photosOpen = false
    @State private var filesOpen = false
    @State private var cameraOpen = false
    @State private var photoItems: [PhotosPickerItem] = []

    func body(content: Content) -> some View {
        content
            .onChange(of: source) { _, next in
                guard let next else { return }
                source = nil
                switch next {
                case .photos:
                    photosOpen = true
                case .camera:
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        cameraOpen = true
                    }
                case .files:
                    filesOpen = true
                }
            }
            // 三个系统界面各挂在自己的视图上，互不影响。
            .background {
                Color.clear.photosPicker(
                    isPresented: $photosOpen,
                    selection: $photoItems,
                    maxSelectionCount: MAX_UPLOAD_FILES,
                    matching: .images,
                    preferredItemEncoding: .compatible
                )
            }
            .background {
                Color.clear.fileImporter(
                    isPresented: $filesOpen,
                    allowedContentTypes: ChatAttachmentFiles.pickerTypes,
                    allowsMultipleSelection: true
                ) { result in
                    guard case .success(let urls) = result, !urls.isEmpty else { return }
                    app.chat.importFiles { await ChatAttachmentFiles.copyPicked(urls) }
                }
            }
            .background {
                Color.clear.fullScreenCover(isPresented: $cameraOpen) {
                    ChatCameraPicker { image in
                        cameraOpen = false
                        guard let image else { return }
                        app.chat.importFiles { await ChatAttachmentFiles.saveCamera(image) }
                    }
                    .ignoresSafeArea()
                }
            }
            .onChange(of: photoItems) { _, items in
                guard !items.isEmpty else { return }
                photoItems = []
                app.chat.importFiles { await ChatAttachmentFiles.loadPhotos(items) }
            }
    }
}

/// 系统相机（UIImagePickerController）。拍好给出照片，取消给 nil；关掉由外面负责。
private struct ChatCameraPicker: UIViewControllerRepresentable {
    let onFinish: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onFinish: onFinish)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let onFinish: (UIImage?) -> Void

        init(onFinish: @escaping (UIImage?) -> Void) {
            self.onFinish = onFinish
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            onFinish(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onFinish(nil)
        }
    }
}
