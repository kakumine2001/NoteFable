import SwiftUI
import UIKit

// 联网搜索回答的出典入口与原生列表弹层（Option A）：
// - 回答操作行行尾常驻单枚紧凑按钮：最多 3 个不同站点的重叠圆形真 favicon（仅发送经校验的公网 DNS 主机名、不带 Cookie，
//   失败或非公网主机时退回本地首字母/地球圆标）+ 本地化 `chat_sources` + 条数 + 尖括号；
// - 点击弹出原生 `.nfSheet`（iOS 26+ Liquid Glass、iOS 17–18 系统毛玻璃、“降低透明度”时实色），展示按 URL 去重后的标题与主机名，
//   点按经安全 `http(s)` 校验后在系统浏览器打开，完整适配深色外观、RTL 与系统大字号（Dynamic Type）。

// MARK: - 环境入口

/// 由 `ChatWorkspace` 注入，避免在 `LazyVStack` 单元格内部挂 `.sheet`。
struct OpenAnswerSourcesAction {
    let perform: @MainActor ([WebCitation]) -> Void

    @MainActor
    func callAsFunction(_ citations: [WebCitation]) {
        perform(citations)
    }
}

private struct OpenAnswerSourcesKey: EnvironmentKey {
    static let defaultValue: OpenAnswerSourcesAction? = nil
}

extension EnvironmentValues {
    var openAnswerSources: OpenAnswerSourcesAction? {
        get { self[OpenAnswerSourcesKey.self] }
        set { self[OpenAnswerSourcesKey.self] = newValue }
    }
}

// MARK: - 操作行出典按钮

/// Option A：紧贴回答操作行行尾的紧凑出典按钮，与复制、“…”同行。
struct AnswerSourcesButton: View {
    let citations: [WebCitation]
    let action: () -> Void

    @ScaledMetric(relativeTo: .footnote) private var scaledIconSize: CGFloat = 22

    private var iconSize: CGFloat {
        min(max(scaledIconSize, 20), 28)
    }

    private var overlapSpacing: CGFloat {
        -(iconSize * 0.27).rounded()
    }

    var body: some View {
        let siteIcons = WebCitations.distinctSiteSources(citations, limit: 3)
        let title = L("chat_sources")
        Button {
            Haptics.light()
            action()
        } label: {
            HStack(spacing: 6) {
                HStack(spacing: overlapSpacing) {
                    ForEach(Array(siteIcons.enumerated()), id: \.element.siteKey) { index, citation in
                        SourceFaviconView(citation: citation, size: iconSize, circular: true)
                            .overlay {
                                Circle().strokeBorder(Sm.borderStrong, lineWidth: 0.75)
                            }
                            .padding(1.5)
                            .background(Sm.background, in: Circle())
                            .zIndex(Double(siteIcons.count - index))
                    }
                }
                .accessibilityHidden(true)

                Text("\(title) \(citations.count)")
                    .font(.footnote.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(Sm.muted)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                LucideIcon(Lucide.chevronRight, size: 13.5, strokeWidth: 2.1, color: Sm.faint)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 8)
            .frame(minHeight: 36)
        }
        .buttonStyle(.pressable(cornerRadius: 18, scale: 0.97))
        .padding(.trailing, -6)
        .accessibilityLabel("\(title), \(citations.count)")
    }
}

// MARK: - 原生出典列表弹层

/// 放在 `.nfSheet` 里的出典列表内容：固定顶栏（标题 + 计数徽标 + 关闭圆钮）+ 可滚动出典行。
struct AnswerSourcesSheet: View {
    // The sheet may be constructed before presentation. Read the selected answer's live items.
    @Binding var citations: [WebCitation]

    @Environment(\.nfDismiss) private var dismiss
    @Environment(\.nfChromePath) private var chromePath
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .subheadline) private var scaledRowIcon: CGFloat = 32

    private var rowIconSize: CGFloat {
        min(max(scaledRowIcon, 30), 40)
    }

    private var dividerLeading: CGFloat {
        18 + rowIconSize + 12
    }

    var body: some View {
        let title = L("chat_sources")
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                Text(title)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Sm.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                    .accessibilityAddTraits(.isHeader)

                Text("\(citations.count)")
                    .font(.caption.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(Sm.countText)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Sm.countBg, in: Capsule())
                    .accessibilityHidden(true)

                Spacer(minLength: 8)

                NFGlassContainer {
                    NFGlassIconButton(Lucide.x, label: L("close"), size: 36, iconSize: 16) {
                        dismiss()
                    }
                }
            }
            .padding(.leading, 18)
            .padding(.trailing, 14)
            .padding(.top, 18)
            .padding(.bottom, 10)
            .overlay(alignment: .bottom) {
                if chromePath != .native { NFDivider() }
            }

            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(citations.enumerated()), id: \.element.id) { index, citation in
                        if index > 0 {
                            NFDivider()
                                .padding(.leading, dividerLeading)
                                .padding(.trailing, 18)
                        }
                        AnswerSourceRow(
                            citation: citation,
                            iconSize: rowIconSize,
                            isAccessibilitySize: dynamicTypeSize.isAccessibilitySize
                        ) {
                            open(citation)
                        }
                        .onAppear {
                            if index == 0, ScreenshotHooks.scene == .chatSourcesSheet {
                                ScreenshotHooks.markReady(.chatSourcesSheet)
                            }
                        }
                    }
                }
                .padding(.vertical, 4)
                .padding(.bottom, 16)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(title), \(citations.count)")
    }

    private func open(_ citation: WebCitation) {
        guard let url = WebCitations.safeOpenURL(citation.url) else { return }
        Haptics.light()
        UIApplication.shared.open(url)
    }
}

private struct AnswerSourceRow: View {
    let citation: WebCitation
    let iconSize: CGFloat
    let isAccessibilitySize: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: isAccessibilitySize ? .top : .center, spacing: 12) {
                SourceFaviconView(citation: citation, size: iconSize, circular: false)
                    .overlay {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(Sm.border, lineWidth: 1)
                    }
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 3) {
                    Text(citation.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Sm.text)
                        .multilineTextAlignment(.leading)
                        .lineLimit(isAccessibilitySize ? 4 : 2)
                        .fixedSize(horizontal: false, vertical: true)

                    if citation.hasDistinctTitle {
                        Text(citation.displayHost)
                            .font(.caption)
                            .foregroundStyle(Sm.muted)
                            .lineLimit(isAccessibilitySize ? 2 : 1)
                            .truncationMode(.middle)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                LucideIcon(Lucide.arrowUpRight, size: 15, strokeWidth: 1.9, color: Sm.faint)
                    .padding(.top, isAccessibilitySize ? 3 : 0)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 11)
            .frame(minHeight: 58, alignment: .leading)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(.pressable(cornerRadius: 12))
        .padding(.horizontal, 8)
        .accessibilityLabel(citation.hasDistinctTitle ? "\(citation.title), \(citation.displayHost)" : citation.title)
        .accessibilityAddTraits(.isLink)
    }
}

// MARK: - 站点图标与无 Cookie 加载器

/// 站点真 favicon 视图：加载到图时垫实色白底保证深色模式透明黑标清晰，加载前/失败/非公网主机退回本地字母或地球标。
private struct SourceFaviconView: View {
    let citation: WebCitation
    let size: CGFloat
    let circular: Bool

    @State private var loadedImage: UIImage? = nil
    @State private var loadedHost: String? = nil

    private static let fallbackTones: [(background: Color, foreground: Color)] = [
        (Color(light: 0xFFEFF4FF, dark: 0xFF1F2B42), Color(light: 0xFF2563EB, dark: 0xFF93C5FD)),
        (Color(light: 0xFFECFDF5, dark: 0xFF1A332B), Color(light: 0xFF047857, dark: 0xFF6EE7B7)),
        (Color(light: 0xFFFEF3C7, dark: 0xFF362B1A), Color(light: 0xFFB45309, dark: 0xFFFCD34D)),
        (Color(light: 0xFFF3E8FF, dark: 0xFF2E223D), Color(light: 0xFF7C3AED, dark: 0xFFC4B5FD)),
        (Color(light: 0xFFFFE4E6, dark: 0xFF3A2026), Color(light: 0xFFBE123C, dark: 0xFFFDA4AF)),
        (Color(light: 0xFFF1F5F9, dark: 0xFF262932), Color(light: 0xFF475569, dark: 0xFFCBD5E1)),
    ]

    private var displayedImage: UIImage? {
        guard let host = citation.faviconHost else { return nil }
        if loadedHost == host, let loadedImage { return loadedImage }
        return SourceFaviconLoader.cachedImage(for: host)
    }

    var body: some View {
        let tone = Self.fallbackTones[citation.fallbackToneIndex % Self.fallbackTones.count]
        Group {
            if let image = displayedImage {
                ZStack {
                    Color.white
                    Image(uiImage: image)
                        .resizable()
                        .interpolation(.high)
                        .aspectRatio(contentMode: .fit)
                        .padding(circular ? max(2, size * 0.1) : max(4, size * 0.14))
                }
            } else if let monogram = citation.fallbackMonogram {
                ZStack {
                    tone.background
                    Text(monogram)
                        .font(.system(size: max(10, size * 0.48), weight: .semibold, design: .rounded))
                        .foregroundStyle(tone.foreground)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
            } else {
                ZStack {
                    Sm.modelPill
                    LucideIcon(Lucide.globe, size: max(11, size * 0.5), strokeWidth: 2, color: Sm.muted)
                }
            }
        }
        .frame(width: size, height: size)
        .modifier(SourceIconClip(circular: circular))
        .task(id: citation.faviconHost) {
            guard let host = citation.faviconHost else {
                loadedImage = nil
                loadedHost = nil
                return
            }
            if let cached = SourceFaviconLoader.cachedImage(for: host) {
                loadedImage = cached
                loadedHost = host
                return
            }
            let image = await SourceFaviconLoader.image(for: host)
            guard !Task.isCancelled else { return }
            loadedImage = image
            loadedHost = host
        }
    }
}

private struct SourceIconClip: ViewModifier {
    let circular: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if circular {
            content.clipShape(Circle())
        } else {
            content.clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }
}

/// 专用于拉取公网站点 favicon：不读不写 Cookie、不落盘、离线截图模式不发请求、合并同主机并发请求并做短时失败缓存。
@MainActor
private enum SourceFaviconLoader {
    private static let maxBytes = 262_144
    private static let failureTTL: TimeInterval = 600

    private static let cache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 128
        cache.totalCostLimit = 8 * 1024 * 1024
        return cache
    }()

    private static var failedAt: [String: Date] = [:]
    private static var inFlight: [String: Task<UIImage?, Never>] = [:]

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 8
        return URLSession(configuration: configuration)
    }()

    static func cachedImage(for faviconHost: String) -> UIImage? {
        guard let address = WebCitations.faviconURL(forPublicHost: faviconHost) else { return nil }
        return cache.object(forKey: address as NSString)
    }

    static func image(for faviconHost: String) async -> UIImage? {
        if ScreenshotHooks.isActive { return nil }
        guard let address = WebCitations.faviconURL(forPublicHost: faviconHost),
              address.hasPrefix(WebCitations.faviconBasePrefix),
              let url = URL(string: address) else {
            return nil
        }

        let key = address as NSString
        if let cached = cache.object(forKey: key) { return cached }
        if let failed = failedAt[address], Date().timeIntervalSince(failed) < failureTTL {
            return nil
        }
        if let existing = inFlight[address] {
            return await existing.value
        }

        let task = Task<UIImage?, Never> {
            let decoded = await fetchAndDecode(url)
            if let decoded {
                let pixels = decoded.size.width * decoded.scale * decoded.size.height * decoded.scale
                cache.setObject(decoded, forKey: key, cost: max(1, Int(pixels) * 4))
                failedAt.removeValue(forKey: address)
            } else {
                if failedAt.count >= 256 { failedAt.removeAll() }
                failedAt[address] = Date()
            }
            inFlight.removeValue(forKey: address)
            return decoded
        }
        inFlight[address] = task
        return await task.value
    }

    private static func fetchAndDecode(_ url: URL) async -> UIImage? {
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              !data.isEmpty, data.count <= maxBytes else {
            return nil
        }
        return await Task.detached(priority: .utility) { () -> UIImage? in
            guard let image = UIImage(data: data), image.size.width > 1, image.size.height > 1 else {
                return nil
            }
            return image.preparingForDisplay() ?? image
        }.value
    }
}
