import SwiftUI
import UIKit
import WebKit

/// 画布提案（白板 / 幻灯片）的改前・改后可视化预览弹层。
/// 以系统 `.sheet` 呈现，在 iPhone、iPad（竖屏 / 横屏 / 多任务缩放）与 iPhone Duo（双屏 / 折展 / Split View）下均按当前窗口尺寸自适应。
///
/// 常驻笔记 WKWebView 停着（没有编辑页、向导、导入、AI 生成在用；工作区标签里开着的编辑页也算在用）、加载好、身份一致时就地借用它（#310）：
/// 网页在空白的停靠画面上叠一层同样的预览（`notefableEmbed.proposalPreview`），不用从头加载网页；关掉时网页收起预览，WebView 回到停靠。
/// 借用绝不重新加载或切走它，所以编辑中的页面、网页缓存和后台任务都不受影响（以前用独立 WebView 就是为了这个）。
/// 借不了（旧服务端、网页不肯、网页进程没了）时用独立的 `WKWebView` 与 `.nonPersistent()` 临时 Cookie 存储（`/note-embed?proposal=<id>&lang=…&theme=…`）。
@MainActor
struct ProposalPreviewSheet: View {
    let proposal: Proposal

    private enum Mode {
        /// 刚出现，还没决定。
        case undecided
        /// 借用常驻 WKWebView。
        case inPlace
        /// 独立的 WKWebView。
        case separate
    }

    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(NoteEditorPool.self) private var editorPool
    @Environment(\.colorScheme) private var colorScheme
    @State private var mode: Mode = .undecided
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

    private func previewCookies(for url: URL) -> [HTTPCookie] {
        var cookies = app.cookies(for: url)
        if !app.aiConsent.granted, let denied = AiConsentCookie.denied(for: url) {
            cookies.append(denied)
        }
        return cookies
    }

    private func fallBackToSeparate() {
        guard mode != .separate else { return }
        loaded = false
        mode = .separate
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
                switch mode {
                case .undecided:
                    EmptyView()
                case .inPlace:
                    BorrowedProposalWebView(
                        pool: editorPool,
                        app: app,
                        router: router,
                        proposalId: proposal.id,
                        language: app.language.uiLocale,
                        theme: resolvedTheme,
                        onResult: { shown in
                            if shown { loaded = true } else { fallBackToSeparate() }
                        }
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                case .separate:
                    if let url = previewUrl {
                        ProposalPreviewWebView(
                            url: url,
                            cookies: previewCookies(for: url),
                            loaded: $loaded
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }

                if !loaded {
                    ZStack {
                        Sm.background
                        WebLoadingLabel()
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .background(Sm.background.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .onAppear {
            // 出现时决定一次：借常驻 WKWebView，还是用独立的。借用中途失败改成独立的，不再借。
            if mode == .undecided { mode = editorPool.canBorrowForProposalPreview() ? .inPlace : .separate }
        }
        // 借用期间网页进程没了或池换了 WebView（显示出来之后也算）：改用独立的。
        .onChange(of: editorPool.generation) { _, _ in
            if mode == .inPlace { fallBackToSeparate() }
        }
    }
}

/// 借用常驻笔记 WKWebView 显示提案：挂上后让网页就地显示（[NoteEditorPool.openProposalPreview]），拆下时收起并停回去。
@MainActor
private struct BorrowedProposalWebView: UIViewRepresentable {
    let pool: NoteEditorPool
    let app: AppEnvironment
    let router: AppRouter
    let proposalId: String
    let language: String
    let theme: String
    let onResult: @MainActor (Bool) -> Void

    final class Coordinator {
        let pool: NoteEditorPool
        var mountToken = 0
        var openTask: Task<Void, Never>?

        init(pool: NoteEditorPool) {
            self.pool = pool
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(pool: pool)
    }

    func makeUIView(context: Context) -> WKWebView {
        let (controller, token) = pool.obtainController(app: app, router: router)
        context.coordinator.mountToken = token
        let webView = controller.attachProposalPreviewView(language: language, theme: theme)
        let pool = pool
        let proposalId = proposalId
        let onResult = onResult
        // 挂上之后才问网页（先问的话网页还不在预览状态）。
        context.coordinator.openTask = Task { @MainActor in
            let shown = await pool.openProposalPreview(id: proposalId)
            if Task.isCancelled { return }
            onResult(shown)
        }
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        pool.controller?.syncProposalPreview(language: language, theme: theme)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.openTask?.cancel()
        coordinator.openTask = nil
        if coordinator.pool.park(ifTokenMatches: coordinator.mountToken) {
            webView.removeFromSuperview()
        }
    }
}

@MainActor
private struct ProposalPreviewWebView: UIViewRepresentable {
    let url: URL
    let cookies: [HTTPCookie]
    @Binding var loaded: Bool

    final class Coordinator: NSObject, WKNavigationDelegate {
        let allowedHost: String?
        var currentUrl: URL?
        var onFinished: () -> Void

        init(allowedHost: String?, onFinished: @escaping () -> Void) {
            self.allowedHost = allowedHost
            self.onFinished = onFinished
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
            onFinished()
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            onFinished()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(allowedHost: url.host) {
            loaded = true
        }
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        // 独立临时存储，避免清理共享 WKWebsiteDataStore 时把编辑器的 AI 拒绝 Cookie 或会话清掉。
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.navigationDelegate = context.coordinator
        context.coordinator.currentUrl = url
        loadWithCookies(into: webView, url: url, cookies: cookies)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onFinished = { loaded = true }
        if context.coordinator.currentUrl != url {
            context.coordinator.currentUrl = url
            loaded = false
            loadWithCookies(into: webView, url: url, cookies: cookies)
        }
    }

    private func loadWithCookies(into webView: WKWebView, url: URL, cookies: [HTTPCookie]) {
        Task { @MainActor in
            let store = webView.configuration.websiteDataStore
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                store.removeData(ofTypes: [WKWebsiteDataTypeCookies], modifiedSince: Date.distantPast) {
                    done.resume()
                }
            }
            let cookieStore = store.httpCookieStore
            for cookie in cookies {
                await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                    cookieStore.setCookie(cookie) {
                        done.resume()
                    }
                }
            }
            webView.load(URLRequest(url: url))
        }
    }
}
