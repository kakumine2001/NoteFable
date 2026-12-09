import Photos
import SwiftUI
import UIKit

// 长按输入栏「＋」弹出的最近相册照片快速选择条（对齐 Claude / Gemini / ChatGPT iOS 体验）：
// - 浮在输入卡片正上方，采用与输入卡一致的 Liquid Glass / 毛玻璃 / 实色路径与 22pt 连续圆角；
// - 横向滚动展示最近 24 张照片，左上角叠加「照片图库」胶囊按钮直达系统多选 PhotosPicker；
// - 轻点任一照片即触发触感反馈、立即附上并收起选择条；
// - 无相册读权限或空相册时展示紧凑单行回退条（直达免权限系统 PhotosPicker，被拒绝时附「设置」快捷入口）。

@MainActor
@Observable
final class RecentPhotosLoader {
    struct PhotoItem: Identifiable {
        let id: String
        let asset: PHAsset?
        let previewImage: UIImage?
    }

    private(set) var access: RecentPhotosTrayPolicy.AccessState = .loading
    private(set) var items: [PhotoItem] = []

    private let imageManager = PHCachingImageManager()
    private var loadedOnce = false

    func load() async {
        #if DEBUG
        if ScreenshotHooks.isActive {
            items = Self.fixturePreviewItems()
            access = .authorized
            loadedOnce = true
            return
        }
        #endif

        let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        let resolved: PHAuthorizationStatus
        if current == .notDetermined {
            access = .loading
            resolved = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        } else {
            resolved = current
        }

        switch resolved {
        case .authorized:
            access = .authorized
            fetchRecentAssets()
        case .limited:
            access = .limited
            fetchRecentAssets()
        case .denied, .restricted:
            items = []
            access = .denied
        case .notDetermined:
            items = []
            access = .denied
        @unknown default:
            items = []
            access = .denied
        }
        loadedOnce = true
    }

    func refreshIfNeeded() async {
        #if DEBUG
        if ScreenshotHooks.isActive {
            if items.isEmpty { items = Self.fixturePreviewItems() }
            access = .authorized
            loadedOnce = true
            return
        }
        #endif
        if !loadedOnce {
            await load()
        } else {
            let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            if status == .authorized || status == .limited {
                access = status == .authorized ? .authorized : .limited
                fetchRecentAssets()
            } else if status == .denied || status == .restricted {
                items = []
                access = .denied
            }
        }
    }

    func requestThumbnail(
        for asset: PHAsset,
        targetSize: CGSize,
        resultHandler: @escaping @MainActor (UIImage?, Bool) -> Void
    ) -> PHImageRequestID {
        let options = PHImageRequestOptions()
        options.deliveryMode = .opportunistic
        options.resizeMode = .fast
        options.isNetworkAccessAllowed = true
        return imageManager.requestImage(
            for: asset,
            targetSize: targetSize,
            contentMode: .aspectFill,
            options: options
        ) { image, info in
            let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
            Task { @MainActor in
                resultHandler(image, isDegraded)
            }
        }
    }

    func cancelRequest(_ requestID: PHImageRequestID) {
        if requestID != PHInvalidImageRequestID {
            imageManager.cancelImageRequest(requestID)
        }
    }

    private func fetchRecentAssets() {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = RecentPhotosTrayPolicy.maxRecentPhotos
        let result = PHAsset.fetchAssets(with: .image, options: options)
        var fetched: [PhotoItem] = []
        fetched.reserveCapacity(result.count)
        result.enumerateObjects { asset, _, _ in
            fetched.append(PhotoItem(id: asset.localIdentifier, asset: asset, previewImage: nil))
        }
        items = fetched
    }

    #if DEBUG
    private static func fixturePreviewItems() -> [PhotoItem] {
        let palettes: [(UIColor, UIColor, UIColor)] = [
            (UIColor(red: 0.95, green: 0.56, blue: 0.42, alpha: 1), UIColor(red: 0.30, green: 0.44, blue: 0.72, alpha: 1), UIColor(white: 1, alpha: 0.28)),
            (UIColor(red: 0.25, green: 0.62, blue: 0.52, alpha: 1), UIColor(red: 0.14, green: 0.32, blue: 0.42, alpha: 1), UIColor(red: 0.98, green: 0.88, blue: 0.64, alpha: 0.32)),
            (UIColor(red: 0.48, green: 0.42, blue: 0.84, alpha: 1), UIColor(red: 0.88, green: 0.46, blue: 0.62, alpha: 1), UIColor(white: 1, alpha: 0.24)),
            (UIColor(red: 0.86, green: 0.72, blue: 0.52, alpha: 1), UIColor(red: 0.38, green: 0.30, blue: 0.24, alpha: 1), UIColor(white: 1, alpha: 0.22)),
            (UIColor(red: 0.22, green: 0.50, blue: 0.78, alpha: 1), UIColor(red: 0.56, green: 0.78, blue: 0.92, alpha: 1), UIColor(white: 1, alpha: 0.30)),
        ]
        return palettes.enumerated().map { index, colors in
            let size = CGSize(width: 172, height: 212)
            let renderer = UIGraphicsImageRenderer(size: size)
            let image = renderer.image { context in
                let cg = context.cgContext
                let space = CGColorSpaceCreateDeviceRGB()
                if let gradient = CGGradient(colorsSpace: space, colors: [colors.0.cgColor, colors.1.cgColor] as CFArray, locations: [0, 1]) {
                    cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
                }
                colors.2.setFill()
                UIBezierPath(ovalIn: CGRect(x: 92 - CGFloat(index * 10), y: 26 + CGFloat(index * 8), width: 64, height: 64)).fill()
                UIColor(white: 0, alpha: 0.18).setFill()
                let hill = UIBezierPath()
                hill.move(to: CGPoint(x: 0, y: size.height))
                hill.addLine(to: CGPoint(x: 0, y: size.height * 0.68))
                hill.addQuadCurve(
                    to: CGPoint(x: size.width, y: size.height * 0.64),
                    controlPoint: CGPoint(x: size.width * 0.48, y: size.height * (0.48 + CGFloat(index % 3) * 0.05))
                )
                hill.addLine(to: CGPoint(x: size.width, y: size.height))
                hill.close()
                hill.fill()
            }
            return PhotoItem(id: "fx-recent-photo-\(index)", asset: nil, previewImage: image)
        }
    }
    #endif
}

/// 浮在输入栏上方的最近照片快速选择条。
@MainActor
struct ChatRecentPhotosTray: View {
    let loader: RecentPhotosLoader
    let onSelectAsset: (PHAsset) -> Void
    let onOpenPhotoLibrary: () -> Void
    let onDismiss: () -> Void

    @Environment(\.nfChromePath) private var chromePath

    private let trayShape = RoundedRectangle(cornerRadius: 22, style: .continuous)

    var body: some View {
        Group {
            if loader.access == .loading {
                loadingStrip
            } else if RecentPhotosTrayPolicy.showsPhotoStrip(access: loader.access, photoCount: loader.items.count) {
                photoStrip
            } else {
                fallbackStrip
            }
        }
        .clipShape(trayShape)
        .nfGlassBackground(.regular, in: trayShape, solidFill: Sm.surface, stroke: Sm.borderStrong)
        .nfChromeShadow(Sm.composerShadow, radius: 14, y: 6)
        .nfChromeShadow(Color(argb: 0x0A0C1730), radius: 1, y: 1)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("attach_source_photos"))
        .task {
            await loader.refreshIfNeeded()
        }
    }

    private var loadingStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(0..<4, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 15, style: .continuous)
                        .fill(Sm.hover)
                        .frame(width: 86, height: 106)
                }
            }
            .padding(8)
        }
        .frame(height: 122)
    }

    private var photoStrip: some View {
        ZStack(alignment: .topLeading) {
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 6) {
                    ForEach(loader.items) { item in
                        RecentPhotoTile(item: item, loader: loader) {
                            Haptics.light()
                            if let asset = item.asset {
                                onSelectAsset(asset)
                            } else {
                                onDismiss()
                            }
                        }
                    }
                }
                .padding(8)
            }
            .frame(height: 122)

            // 浮在首张卡片左上角的紧凑「照片」胶囊（对齐 Claude iOS）：随时进入完整多选系统相册，读屏读出「照片图库」。
            Button {
                Haptics.light()
                onOpenPhotoLibrary()
            } label: {
                HStack(spacing: 5) {
                    LucideIcon(Lucide.image, size: 13.5, strokeWidth: 2, color: Sm.blue)
                    Text(L("acct_photo"))
                        .font(.nf(12.5, weight: 600))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                    chromePath == .solid
                        ? AnyShapeStyle(Sm.surface)
                        : AnyShapeStyle(.regularMaterial),
                    in: Capsule()
                )
                .overlay {
                    Capsule()
                        .strokeBorder(Color(light: 0x1A0F172A, dark: 0x26FFFFFF), lineWidth: 1)
                        .allowsHitTesting(false)
                }
                .shadow(color: Color.black.opacity(0.14), radius: 6, y: 2)
            }
            .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: 15, scale: 0.96))
            .padding(14)
            .accessibilityLabel(L("attach_source_photos"))
            .accessibilityIdentifier("quick-photos.open-library")
        }
    }

    private var fallbackStrip: some View {
        HStack(spacing: 10) {
            Button {
                Haptics.light()
                onOpenPhotoLibrary()
            } label: {
                HStack(spacing: 8) {
                    LucideIcon(Lucide.image, size: 17, strokeWidth: 1.9, color: Sm.blue)
                    Text(L("attach_source_photos"))
                        .font(.nf(14, weight: 600))
                        .foregroundStyle(Sm.ink)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .frame(height: 40)
            }
            .buttonStyle(.pressable(
                background: chromePath == .native ? Color.primary.opacity(0.065) : Sm.hover,
                pressedBackground: Sm.active,
                cornerRadius: 20,
                scale: 0.97
            ))

            Spacer(minLength: 4)

            if RecentPhotosTrayPolicy.showsOpenSettings(access: loader.access) {
                Button {
                    Haptics.light()
                    onDismiss()
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                } label: {
                    Text(L("acct_settings"))
                        .font(.nf(13.5, weight: 500))
                        .foregroundStyle(Sm.muted)
                        .lineLimit(1)
                        .padding(.horizontal, 12)
                        .frame(height: 36)
                }
                .buttonStyle(.pressable(
                    background: chromePath == .native ? Color.primary.opacity(0.05) : Sm.hover,
                    pressedBackground: Sm.active,
                    cornerRadius: 18,
                    scale: 0.97
                ))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
    }
}

@MainActor
private struct RecentPhotoTile: View {
    let item: RecentPhotosLoader.PhotoItem
    let loader: RecentPhotosLoader
    let action: () -> Void

    @Environment(\.displayScale) private var displayScale
    @State private var image: UIImage?
    @State private var hasFinalImage = false
    @State private var requestID: PHImageRequestID = PHInvalidImageRequestID

    private let tileShape = RoundedRectangle(cornerRadius: 15, style: .continuous)

    var body: some View {
        Button(action: action) {
            ZStack {
                Color(light: 0xFFF3F4F6, dark: 0xFF232329)
                if let shown = item.previewImage ?? image {
                    Image(uiImage: shown)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                }
            }
            .frame(width: 86, height: 106)
            .clipShape(tileShape)
            .overlay {
                tileShape
                    .strokeBorder(Color(light: 0x0F0F172A, dark: 0x1AFFFFFF), lineWidth: 1)
                    .allowsHitTesting(false)
            }
        }
        .buttonStyle(.pressable(pressedBackground: nil, cornerRadius: 15, scale: 0.96))
        .accessibilityLabel(L("sb_image_label"))
        .onAppear {
            guard item.previewImage == nil, !hasFinalImage, let asset = item.asset else { return }
            let target = CGSize(width: 86 * max(1, displayScale) * 1.5, height: 106 * max(1, displayScale) * 1.5)
            requestID = loader.requestThumbnail(for: asset, targetSize: target) { loaded, isDegraded in
                guard let loaded else { return }
                // 避免并发回传乱序导致低清预览覆盖已完成的高清缩略图。
                if isDegraded && hasFinalImage { return }
                image = loaded
                if !isDegraded { hasFinalImage = true }
            }
        }
        .onDisappear {
            loader.cancelRequest(requestID)
            requestID = PHInvalidImageRequestID
        }
    }
}
