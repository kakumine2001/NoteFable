import SwiftUI
import UIKit
import WebKit

/// 画布提案（白板 / 幻灯片）的改前・改后可视化预览弹层（`/note-embed?proposal=<id>&lang=…&theme=…`）。
/// 以系统 `.sheet` 呈现，在 iPhone、iPad（竖屏 / 横屏 / 多任务缩放）与 iPhone Duo（双屏 / 折展 / Split View）下均按当前窗口尺寸自适应；
/// 使用独立 `WKWebView` 与独立的 `.nonPersistent()` 数据存储，避免与常驻笔记编辑器的 Cookie 同步和后台请求互相干扰；
/// 首次打开跳过空存储的 `removeData` 并并发写入 Cookie 以降低首开延迟。
@MainActor
struct ProposalPreviewSheet: View {
    let proposal: Proposal

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(\.colorScheme) private var colorScheme
    @State private var loaded = false

    private var resolvedTheme: String {
        (colorScheme == .dark ? ResolvedTheme.dark : ResolvedTheme.light).rawValue
    }

    private var previewUrl: URL? {
        let raw = app.api.proposalPreviewUrl(
            proposalId: proposal.id,
            lang: app.language.uiLocale,
            theme: resolvedTheme
        )
        return URL(string: raw)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                LucideIcon(pageKindIcon(proposal.pageKind), size: 16, strokeWidth: 2, color: Sm.text)
                Text(ProposalCopy.title(proposal))
                    .font(.nf(15, weight: 600))
                    .nfLineHeight(20, fontSize: 15)
                    .foregroundStyle(Sm.text)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)
                NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                    NFGlassIconButton(Lucide.x, label: L("close"), size: 36, iconSize: 16) {
                        router.closeProposalPreview()
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Sm.background)
            .overlay(alignment: .bottom) { NFDivider() }

            ZStack {
                if let url = previewUrl {
                    ProposalPreviewWebView(
                        app: app,
                        url: url,
                        loaded: $loaded
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                if !loaded {
                    ZStack {
                        Sm.background
                        HStack(spacing: 8) {
                            Spinner(size: 16, color: Sm.muted)
                            Text(L("sb_loading"))
                                .font(.nf(14))
                                .nfLineHeight(20, fontSize: 14)
                                .foregroundStyle(Sm.muted)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .onChange(of: previewUrl) { _, _ in
                loaded = false
            }
        }
        .background(Sm.background.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }
}

@MainActor
private struct ProposalPreviewWebView: UIViewRepresentable {
    let app: AppEnvironment
    let url: URL
    @Binding var loaded: Bool

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        let app: AppEnvironment
        let allowedHost: String?
        var currentUrl: URL?
        var loadRun = 0
        var loadTask: Task<Void, Never>?
        /// 新建 `.nonPersistent()` 存储首次加载时为空，跳过 `removeData`；同实例切地址或进程重启后再清空重写。
        var needsCookieReset = false
        var onFinished: () -> Void
        var onStartLoading: () -> Void

        init(
            app: AppEnvironment,
            allowedHost: String?,
            onFinished: @escaping () -> Void,
            onStartLoading: @escaping () -> Void
        ) {
            self.app = app
            self.allowedHost = allowedHost
            self.onFinished = onFinished
            self.onStartLoading = onStartLoading
        }

        func load(_ url: URL, into webView: WKWebView, forceResetCookies: Bool = false) {
            loadTask?.cancel()
            loadTask = nil
            loadRun += 1
            let current = loadRun
            currentUrl = url
            let shouldResetCookies = forceResetCookies || needsCookieReset
            needsCookieReset = true

            let cookies = previewCookies(for: url)
            loadTask = Task { @MainActor [weak self, weak webView] in
                guard let webView else { return }
                let store = webView.configuration.websiteDataStore
                if shouldResetCookies {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        store.removeData(ofTypes: [WKWebsiteDataTypeCookies], modifiedSince: Date.distantPast) {
                            done.resume()
                        }
                    }
                }
                await Self.setCookies(cookies, in: store.httpCookieStore)
                guard let self, !Task.isCancelled, self.loadRun == current else { return }
                webView.load(URLRequest(url: url))
            }
        }

        private func previewCookies(for url: URL) -> [HTTPCookie] {
            var cookies = app.cookies(for: url)
            if !app.aiConsent.granted, let denied = AiConsentCookie.denied(for: url) {
                cookies.append(denied)
            }
            return cookies
        }

        private static func setCookies(_ cookies: [HTTPCookie], in cookieStore: WKHTTPCookieStore) async {
            guard !cookies.isEmpty else { return }
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                let group = DispatchGroup()
                for cookie in cookies {
                    group.enter()
                    cookieStore.setCookie(cookie) {
                        group.leave()
                    }
                }
                group.notify(queue: .main) {
                    done.resume()
                }
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let target = navigationAction.request.url else { return .cancel }
            if target.scheme == "about" { return .allow }
            guard let scheme = target.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return .cancel }
            if let allowedHost, target.host != allowedHost { return .cancel }
            let path = target.path
            guard path == "/note-embed" || path.hasSuffix("/note-embed") else { return .cancel }
            return .allow
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onFinished()
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code == NSURLErrorCancelled { return }
            onFinished()
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code == NSURLErrorCancelled { return }
            onFinished()
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard let url = currentUrl else { return }
            onStartLoading()
            load(url, into: webView, forceResetCookies: true)
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            app: app,
            allowedHost: url.host,
            onFinished: { loaded = true },
            onStartLoading: { loaded = false }
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.underPageBackgroundColor = SmUI.background
        webView.allowsLinkPreview = false
        webView.navigationDelegate = context.coordinator
        context.coordinator.load(url, into: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onFinished = { loaded = true }
        context.coordinator.onStartLoading = { loaded = false }
        if context.coordinator.currentUrl != url {
            context.coordinator.load(url, into: webView)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.loadRun += 1
        coordinator.loadTask?.cancel()
        coordinator.loadTask = nil
        webView.stopLoading()
        webView.navigationDelegate = nil
    }
}
