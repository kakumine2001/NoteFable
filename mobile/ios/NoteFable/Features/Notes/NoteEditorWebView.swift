import Observation
import os
import SwiftUI
import UIKit
import WebKit

// 笔记编辑页里的网页编辑器（Android ui/NoteEditor.kt 的 WebView 部分）：WKWebView 打开 `<baseUrl>/note-embed?page=…&lang=…&model=…&reasoning=…&theme=…`
// （从检索结果打开时第一次加载还带 `&reveal=<命中的块 / 元素>`；已经开着的页面改用 `notefableEmbed.reveal(id)` 就地定位），
// 白板、幻灯片也是同一个页面。
// 和原生之间走 JS 桥（Core 的 NoteEmbedBridge / NoteEmbedScripts，约定见 src/lib/native-bridge.ts）。规则见 docs/architecture/ios-native.md：
// - 整个工作区复用单个常驻 WKWebView（[NoteEditorPool]）：列表读到后在后台提前建好并加载空白的 `/note-embed?warm=1`（预热，
//   `prewarm`），切页优先走 `notefableEmbed.openPage` 就地切换（保留网页壳和最多 8 篇缓存），旧版服务端或尚未挂好时自动回退到
//   Cookie 同步 + 整页加载；离开笔记时调 `close()` 卸载编辑器 DOM。工作区首页显示着时把最近的几篇交给网页先读好（`prefetch`）。
// - 退到后台且停留在列表 / 聊天时保留约 5 分钟宽限期（超时、回前台对账超期或收到系统内存警告才释放，宽限期内回前台直接复用并探活）；
//   换身份、网页进程在停靠期间终止（带 5 分钟防崩溃循环保护）或根视图销毁时彻底释放 WKWebView；前台停靠超过 30 分钟换一个新的（网页发了新版本后不一直用旧的壳）。
// - 加载前先清空 WebView 的 Cookie，再把 App 的 Cookie 拷进去：身份和 API 相同，退出登录后网页也不会沿用旧会话。
// - 只有本站的 /note-embed 在 WebView 里打开；本站的聊天链接在 App 里打开；笔记文件由 App 带着 Cookie 下载；其它链接交给系统浏览器。
// - 图片 / 文件块的“上传”（<input type="file">）WKWebView 自己会弹系统的选择器，不用另接。
// - 外观：把 App 现在显示的外观（light / dark，已经按“跟随系统”算好）经地址的 theme=、`NoteFableNative.theme()` 交给网页，
//   开着的时候变了再用 `notefableEmbed.theme(value)` 推一次。WebView 自己不画底（透明），深色下不会先白一下。

/// 调试版的计时日志（Console.app 或 `log stream --predicate 'category == "NoteEmbedWarmup"'`，同 Android 的 logcat 标签）：
/// 用日志自带的时间戳量启动到编辑器预热好、打开面板和提案预览要多久（#310）。发布版不记。
@inline(__always)
func noteEmbedWarmupLog(_ message: @autoclosure () -> String) {
    #if DEBUG
    let text = message()
    Logger(subsystem: Bundle.main.bundleIdentifier ?? "NoteFable", category: "NoteEmbedWarmup").debug("\(text, privacy: .public)")
    #endif
}

/// 整个笔记工作区共用的常驻 WKWebView 池（Android 的 `NoteEmbedHost`）：
/// 存着服务端确认过的身份时启动就、否则列表读到后提前建好（预热），离开笔记时卸载编辑器 DOM 并保留轻量缓存，退到后台保留约 5 分钟宽限期，
/// 按身份变化 / 宽限期到期 / 内存警告释放，前台停靠 30 分钟换新。
@MainActor
@Observable
final class NoteEditorPool {
    /// 每次新建或崩溃重建 WKWebView 加一，让等待打开向导的 `.task` 重新触发。
    private(set) var generation = 0

    /// 边缘返回手势跟手的位移（pt，往行尾为正）；没在拖是 nil。`NotesWorkspace` 按它摆编辑页和下面的列表。
    private(set) var backDrag: CGFloat?
    /// 边缘返回松手、决定返回了：编辑页滑到屏幕外，等保存完关掉页面。
    private(set) var backLeaving = false
    @ObservationIgnored private var backDragTask: Task<Void, Never>?

    @ObservationIgnored private(set) var controller: NoteEditorController?
    @ObservationIgnored private var idleTask: Task<Void, Never>?
    @ObservationIgnored private var livenessTask: Task<Void, Never>?
    @ObservationIgnored private var mountToken = 0
    @ObservationIgnored private weak var boundApp: AppEnvironment?
    @ObservationIgnored private let clockOrigin = ContinuousClock.now
    @ObservationIgnored private var policy = NoteEditorPoolPolicy()
    /// 停着太久被换掉、回前台超期销毁或停靠进程终止后调用：根视图据此再预热一个新的。
    @ObservationIgnored var onIdleDestroyed: (@MainActor () -> Void)?

    init() {}

    private func nowMs() -> Int64 {
        let elapsed = clockOrigin.duration(to: ContinuousClock.now)
        let components = elapsed.components
        return components.seconds * 1_000 + components.attoseconds / 1_000_000_000_000_000
    }

    /// 绑定到 AppEnvironment，确保停在列表或聊天里时也能收到聊天提案更新和回收站清理事件。
    func bind(app: AppEnvironment) {
        if boundApp === app { return }
        boundApp = app
        app.warmPageUpdated = { [weak self] pageJson in
            self?.pageUpdated(pageJson)
        }
        app.notes.notifyPagesTrashed = { [weak self] ids in
            self?.pageTrashed(ids)
        }
        app.notes.notifyPageUpdated = { [weak self] pageId, pageJson in
            self?.pageUpdated(pageJson, pageId: pageId)
        }
        app.notes.notifyPageSettings = { [weak self] page in
            self?.pageSettings(NoteFableJson.encodeToString(page))
        }
        app.aiConsent.onChange = { [weak self] granted in
            self?.controller?.syncAiConsent(granted)
        }
        app.onDataCacheScopeChanged = { [weak self] in
            guard let controller = self?.controller else { return }
            Task { @MainActor in await controller.syncCacheScope() }
        }
        app.notes.pushOpenPageIcon = { [weak self] pageId, icon in
            guard let controller = self?.controller, controller.isLoaded else { return false }
            return await controller.pageIcon(icon, pageId: pageId)
        }
    }

    func obtainController(app: AppEnvironment, router: AppRouter) -> (controller: NoteEditorController, token: Int) {
        bind(app: app)
        idleTask?.cancel()
        idleTask = nil
        livenessTask?.cancel()
        livenessTask = nil
        policy.onActivated()
        mountToken += 1
        let active: NoteEditorController
        if let existing = controller {
            existing.updateRouter(router)
            active = existing
        } else {
            active = makeController(app: app, router: router)
        }
        return (active, mountToken)
    }

    private func makeController(app: AppEnvironment, router: AppRouter) -> NoteEditorController {
        let created = NoteEditorController(
            app: app,
            router: router,
            onLoadFailedWhileParked: { [weak self] in self?.destroy() },
            onParkedProcessTerminated: { [weak self] in self?.handleParkedProcessTerminated(fromLivenessProbe: false) },
            onProcessRestarted: { [weak self] in self?.generation += 1 },
            onWizardBusyChanged: { [weak self] in self?.rescheduleIdleIfParked() },
            onBackDrag: { [weak self] event in self?.handleBackDrag(event) }
        )
        controller = created
        return created
    }

    private func handleParkedProcessTerminated(fromLivenessProbe: Bool) {
        let shouldRewarm = policy.onParkedProcessTerminated(nowMs: nowMs(), fromLivenessProbe: fromLivenessProbe)
        destroy()
        if shouldRewarm { onIdleDestroyed?() }
    }

    /// 预热：还没有 WKWebView 时提前建一个，在后台加载空白的 `/note-embed?warm=1`（网页壳、JS 和笔记编辑器先到位），
    /// 之后第一次打开页面直接走 `openPage`，不用从头加载。
    /// 身份还没确定、或还没有设备 Cookie 时不做（WebView 会被发一个别的匿名身份，[NoteEmbedIdentity.canPrewarm]）。
    func prewarm(app: AppEnvironment, router: AppRouter, appIcon: String?, language: String, theme: String) {
        guard controller == nil else { return }
        let now = nowMs()
        guard policy.canPrewarm(at: now) else { return }
        guard URL(string: app.config.baseURL) != nil, NoteEmbedIdentity.canPrewarm(app.api.identityGate.webIdentity()) else { return }
        bind(app: app)
        noteEmbedWarmupLog("prewarm start")
        policy.onParked(nowMs: now)
        makeController(app: app, router: router).prewarm(appIcon: appIcon, language: language, theme: theme)
        scheduleParkedCleanup()
    }

    /// 把接下来可能打开的页面交给停着的网页先读好（最多 8 篇）。预热还没加载完、编辑页还没摘下来时由 controller 等一等再问。
    func prefetch(_ pages: [(id: String, kind: PageKind)]) {
        controller?.prefetch(pages)
    }

    /// App 退到后台（`scenePhase == .background`）：不立即销毁停靠中的热 WKWebView，改按约 5 分钟宽限期回收；
    /// 打开着编辑页或后台 AI 生成进行中时不销毁。
    func onBackground() {
        livenessTask?.cancel()
        livenessTask = nil
        policy.onBackground(nowMs: nowMs())
        if let controller, controller.isParked {
            scheduleParkedCleanup()
        }
    }

    /// App 回到前台（`scenePhase == .active`）：取消后台宽限倒计时；若在后台已超过宽限期或停靠累计超 30 分钟（含挂起期间），
    /// 立即释放并触发重新预热；仍在宽限期内则保留热壳、重设前台空闲定时器，并对已加载的停靠壳做一次轻量探活。
    /// 可从 `scenePhase` 与 `warmWorkspace` 按任意顺序幂等调用。
    func onForeground() {
        let wasInBackground = policy.inBackground
        if wasInBackground {
            idleTask?.cancel()
            idleTask = nil
            livenessTask?.cancel()
            livenessTask = nil
        }
        switch policy.onForeground(
            nowMs: nowMs(),
            isParked: controller?.isParked == true,
            hasWebView: controller != nil,
            anyAiBusy: controller?.anyAiBusy == true
        ) {
        case .destroyAndRewarm:
            destroy()
            onIdleDestroyed?()
            return
        case .destroyWithoutRewarm:
            destroy()
            return
        case .keep:
            break
        }
        guard let controller, controller.isParked else { return }
        if wasInBackground || idleTask == nil {
            scheduleParkedCleanup()
        }
        if wasInBackground, controller.isLoaded {
            let probed = controller
            livenessTask = Task { @MainActor [weak self] in
                let alive = await probed.probeLivenessIfParked()
                guard !Task.isCancelled, !alive, let self, self.controller === probed, probed.isParked else { return }
                self.handleParkedProcessTerminated(fromLivenessProbe: true)
            }
        }
    }

    /// 系统内存紧张：停着的 WKWebView 立刻释放（有后台 AI 生成时等结束后立刻释放），并且这之后的一段时间不再预热（要用时照旧按需创建）。
    func releaseForMemoryPressure() {
        if policy.onMemoryPressure(
            nowMs: nowMs(),
            isParked: controller?.isParked == true,
            hasWebView: controller != nil,
            anyAiBusy: controller?.anyAiBusy == true
        ) {
            destroy()
        }
    }

    // MARK: 边缘返回的跟手拖动

    /// 当前右滑返回是否会直接离开页面（走跟手推移列表动画），还是先收起查找栏 / 网页向导 / 放映 / 网页历史。
    var canInteractiveBackLeave: Bool {
        controller?.backLeavesPage ?? false
    }

    func updateBackDrag(_ distance: CGFloat) {
        handleBackDrag(.changed(distance))
    }

    func commitBackDrag() {
        handleBackDrag(.committed)
    }

    func performBack() {
        if let controller {
            controller.goBack()
        } else {
            boundApp?.notes.closeNote()
        }
    }

    private func handleBackDrag(_ event: NoteEditorBackDrag) {
        switch event {
        case .changed(let distance):
            if backLeaving { return }
            backDragTask?.cancel()
            backDragTask = nil
            backDrag = distance
        case .cancelled:
            backDragCancelled()
        case .committed:
            backDragTask?.cancel()
            withAnimation(NotePagePush.animation) {
                backLeaving = true
                backDrag = nil
            }
            // 页面一直没关掉（网页没回应等）：把编辑页放回来，不把人留在点不动的列表上。
            // 比保存的等待上限（15 秒）长，保存慢的时候不会先弹回来又滑走。
            backDragTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(20))
                if Task.isCancelled { return }
                self?.backDragCancelled()
            }
        }
    }

    /// 松手没到返回的程度，或者返回没成（关掉的是网页的面板、保存失败）：编辑页滑回原位。
    func backDragCancelled() {
        backDragTask?.cancel()
        backDragTask = nil
        guard backDrag != nil || backLeaving else { return }
        withAnimation(NotePagePush.animation) {
            backDrag = nil
            backLeaving = false
        }
    }

    /// 页面关掉或打开了：拖动的状态清掉（不做动画。拖出去的编辑页是在屏幕外直接摘掉的）。
    func backDragReset() {
        backDragTask?.cancel()
        backDragTask = nil
        if backDrag != nil { backDrag = nil }
        if backLeaving { backLeaving = false }
    }

    /// 离开编辑页或全屏向导但保留热缓存：卸载编辑器 DOM，开始 30 分钟空闲倒计时，到期未重开则换一个新的。
    /// 已经有更新的编辑页挂上了同一个 WebView（token 不对）时什么都不做，返回 false。
    @discardableResult
    func park(ifTokenMatches token: Int) -> Bool {
        guard token == mountToken else { return false }
        idleTask?.cancel()
        idleTask = nil
        livenessTask?.cancel()
        livenessTask = nil
        guard let controller else { return true }
        controller.park()
        if controller.isLoaded, !controller.loadFailed {
            policy.onParked(nowMs: nowMs())
            scheduleParkedCleanup()
        } else {
            destroy()
        }
        return true
    }

    /// 全屏向导打不开（页面没加载成、旧服务端）：丢掉这个 WebView，下次重新加载。
    func discardWizard() {
        if controller?.isWizardActive == true { destroy() }
    }

    /// 网页还没出现向导就被用户关闭：如果这个 WebView 从未成功打开过页面或向导（比如离线加载失败），直接丢掉避免停靠坏页面。
    func discardWizardIfUnready() {
        if let controller, controller.isWizardActive, !controller.hasEverResponded { destroy() }
    }

    /// 全屏 PowerPoint 导入打不开（页面没加载成、旧服务端）：丢掉这个 WebView，下次重新加载。
    func discardPptxImport() {
        if controller?.isPptxImportActive == true { destroy() }
    }

    /// 网页还没出现 PowerPoint 导入就被用户关闭：如果从未成功响应过，直接丢掉避免停靠坏页面。
    func discardPptxImportIfUnready() {
        if let controller, controller.isPptxImportActive, !controller.hasEverResponded { destroy() }
    }

    /// 全屏统一 AI 生成打不开：丢掉这个 WebView，下次重新加载。
    func discardAiGenerate() {
        if controller?.isAiGenerateActive == true { destroy() }
    }

    /// 网页还没出现统一 AI 生成就被用户关闭：从未成功响应过时直接丢掉避免停靠坏页面。
    func discardAiGenerateIfUnready() {
        if let controller, controller.isAiGenerateActive, !controller.hasEverResponded { destroy() }
    }

    /// 用 `NoteEmbedScripts.slidesWizardOpen` 打开向导：冷启动时 `.task` 可能先于 `makeUIView` 执行，
    /// 在池上一起等 `controller` 与 `webView` 就绪（每 50ms 轮询，预热的网页壳一挂好就接上，最多 20 秒），避免 `controller == nil` 时提前退出一直停在加载中。
    func openSlidesWizard(script: String) async -> Bool {
        let started = ContinuousClock.now
        let deadline = started + NoteEditorController.wizardOpenTimeout
        while !Task.isCancelled && ContinuousClock.now < deadline {
            if let controller, let answer = await controller.tryOpenSlidesWizard(script: script) {
                noteEmbedWarmupLog("openSlidesWizard opened=\(answer) after \((ContinuousClock.now - started))")
                return answer
            }
            do {
                try await Task.sleep(for: NoteEditorController.wizardPollInterval)
            } catch {
                return false
            }
        }
        return false
    }

    /// 用 `NoteEmbedScripts.pptxImportOpen` 打开 PowerPoint 导入窗口（同 `openSlidesWizard`）。
    func openPptxImport(script: String) async -> Bool {
        let started = ContinuousClock.now
        let deadline = started + NoteEditorController.wizardOpenTimeout
        while !Task.isCancelled && ContinuousClock.now < deadline {
            if let controller, let answer = await controller.tryOpenPptxImport(script: script) {
                noteEmbedWarmupLog("openPptxImport opened=\(answer) after \((ContinuousClock.now - started))")
                return answer
            }
            do {
                try await Task.sleep(for: NoteEditorController.wizardPollInterval)
            } catch {
                return false
            }
        }
        return false
    }

    /// 等 WebView 和生成面板挂载。在轮询期间不持有可重发的生成脚本。
    func openAiGenerate(request: Int, generation: Int, model: String?, reasoning: String?) async -> Bool {
        let started = ContinuousClock.now
        let deadline = started + NoteEditorController.wizardOpenTimeout
        while !Task.isCancelled && self.generation == generation && ContinuousClock.now < deadline {
            if let controller, let answer = await controller.tryOpenAiGenerate(request: request, model: model, reasoning: reasoning) {
                noteEmbedWarmupLog("openAiGenerate opened=\(answer) after \((ContinuousClock.now - started))")
                return answer
            }
            do {
                try await Task.sleep(for: NoteEditorController.wizardPollInterval)
            } catch {
                return false
            }
        }
        return false
    }

    /// 画布提案的改前・改后预览能不能就地借用常驻 WKWebView（#310，[NoteEditorController.canBorrowForProposalPreview]）。
    func canBorrowForProposalPreview() -> Bool {
        controller?.canBorrowForProposalPreview() == true
    }

    /// 让借来的常驻 WKWebView 就地显示提案 [id]：预热的网页壳还在加载时每 50ms 再问一次（最多 20 秒）。
    /// 显示了返回 true；旧服务端、网页不肯、加载失败、WebView 换掉或超时返回 false（预览改用独立的 WebView）。
    func openProposalPreview(id: String) async -> Bool {
        let started = ContinuousClock.now
        let deadline = started + NoteEditorController.wizardOpenTimeout
        while !Task.isCancelled && ContinuousClock.now < deadline {
            guard let controller else { return false }
            if let answer = await controller.tryOpenProposalPreview(id: id) {
                noteEmbedWarmupLog("proposalPreview in place shown=\(answer) after \((ContinuousClock.now - started))")
                return answer
            }
            do {
                try await Task.sleep(for: NoteEditorController.wizardPollInterval)
            } catch {
                return false
            }
        }
        return false
    }

    private func rescheduleIdleIfParked() {
        guard let controller, controller.isParked else { return }
        scheduleParkedCleanup()
    }

    private func scheduleParkedCleanup() {
        idleTask?.cancel()
        idleTask = nil
        let now = nowMs()
        let isParked = controller?.isParked == true
        let anyAiBusy = controller?.anyAiBusy == true
        switch policy.evaluateParkedTimer(nowMs: now, isParked: isParked, hasWebView: controller != nil, anyAiBusy: anyAiBusy) {
        case .destroyAndRewarm:
            destroy()
            onIdleDestroyed?()
            return
        case .destroyWithoutRewarm:
            destroy()
            return
        case .keep:
            break
        }
        let timeoutMs = policy.nextParkedTimeoutMs(nowMs: now, anyAiBusy: anyAiBusy)
        idleTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(timeoutMs))
            } catch {
                return
            }
            guard let self, let controller = self.controller, controller.isParked else { return }
            let wakeNow = self.nowMs()
            // 逐页配图或页面生成等长时间后台任务仍在进行时续期，避免中途销毁 WebView 导致已扣费的生成丢失。
            switch self.policy.evaluateParkedTimer(
                nowMs: wakeNow,
                isParked: controller.isParked,
                hasWebView: true,
                anyAiBusy: controller.anyAiBusy
            ) {
            case .destroyAndRewarm:
                self.destroy()
                self.onIdleDestroyed?()
            case .destroyWithoutRewarm:
                self.destroy()
            case .keep:
                self.scheduleParkedCleanup()
            }
        }
    }

    /// 彻底销毁常驻 WKWebView（换身份、空闲超时、内存压力、后台宽限期到期、根视图销毁）。
    func destroy() {
        idleTask?.cancel()
        idleTask = nil
        livenessTask?.cancel()
        livenessTask = nil
        policy.onDestroyed()
        mountToken += 1
        generation += 1
        controller?.teardown()
        controller = nil
    }

    /// 知道页面 id 时，这次加载以来没在这个 WebView 里打开过的页面不推（不在网页的缓存里；白板、幻灯片的整页数据很大）。
    func pageUpdated(_ pageJson: String, pageId: String? = nil) {
        guard let controller, controller.isLoaded else { return }
        if let pageId, !controller.hasOpened(pageId) { return }
        controller.pageUpdated(pageJson)
    }

    func pageTrashed(_ ids: [String]) {
        if let controller, controller.isLoaded { controller.pageTrashed(ids) }
    }

    func pageSettings(_ pageJson: String) {
        if let controller, controller.isLoaded { controller.pageSettings(pageJson) }
    }
}

/// 网页编辑器。复用 [NoteEditorPool] 里的单个 WKWebView：直接切页时走 `notefableEmbed.openPage` 不再重建视图；
/// 冲突后“另存为新笔记”只改 `open.id` 不改 `open.editor`，也不会重新切页。
@MainActor
struct NoteEditorWebView: UIViewRepresentable {
    let open: OpenNote
    let pool: NoteEditorPool
    let app: AppEnvironment
    let router: AppRouter
    let appIcon: String?
    let language: String
    let theme: String

    final class Coordinator {
        let pool: NoteEditorPool
        var mountToken = 0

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
        return controller.attachView(open: open, appIcon: appIcon, language: language, theme: theme)
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        pool.controller?.sync(open: open, appIcon: appIcon, language: language, theme: theme)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        // 新的编辑页已经先挂上了同一个 WebView 时不摘：摘了新画面就是空白的。
        if coordinator.pool.park(ifTokenMatches: coordinator.mountToken) { webView.removeFromSuperview() }
    }
}

/// 边缘返回手势跟手拖动的进展（`NoteEditorController` 报给 `NoteEditorPool`）。
enum NoteEditorBackDrag {
    /// 拖到了离边缘这么远（pt，往里为正）。
    case changed(CGFloat)
    /// 松手没到返回的程度，或者返回没成：弹回。
    case cancelled
    /// 松手、决定返回。
    case committed
}

/// 常驻编辑器的 WKWebView 和它的桥。首次打开笔记时建 WebView、`bridge.attach`；切页时复用并登记到 `AppEnvironment.registerEditor`；
/// 离开编辑页时 `park()` 卸载编辑器 DOM 并注销活跃桥；释放池时 `teardown()` 彻底销毁。
@MainActor
final class NoteEditorController: NSObject, NoteEditorBridge {
    /// `window.webkit.messageHandlers.<名字>`：网页的 `window.NoteFableNative.postMessage` 经它转过来。
    private static let handlerName = "notefableNative"
    /// 全屏向导借用常驻 WebView 时的占位编辑器标识（没有打开任何页面）。
    static let slidesWizardEditorId = "__slides_wizard__"
    /// 全屏统一 AI 生成借用常驻 WebView 时的占位编辑器标识（没有打开任何页面）。
    static let aiGenerateEditorId = "__ai_generate__"
    /// 全屏 PowerPoint 导入借用常驻 WebView 时的占位编辑器标识（没有打开任何页面）。
    static let pptxImportEditorId = "__pptx_import__"
    /// 画布提案预览弹层就地借用常驻 WebView 时的占位编辑器标识（#310）：网页的消息都不收。
    static let proposalPreviewEditorId = "__proposal_preview__"
    /// 挂着常驻 WebView 的全屏画面（不是哪个页面的编辑器）。
    static let screenEditorIds: Set<String> = [slidesWizardEditorId, aiGenerateEditorId, pptxImportEditorId, proposalPreviewEditorId]
    static let wizardOpenTimeout: Duration = .seconds(20)
    /// 问网页面板 / 预览出来没有的间隔：预热的网页壳一挂好就接上（以前是 250ms）。
    static let wizardPollInterval: Duration = .milliseconds(50)

    /// 所有编辑器共用 App 的默认（落盘的）数据存储：Cookie 每次加载前换成 App 的；网页的本地草稿（localStorage）
    /// 和 Android 的 WebView 一样跨 App 重启保留，离开笔记再回来、网页进程崩溃、App 被系统杀掉后重新打开都还能恢复。
    private static let dataStore = WKWebsiteDataStore.default()
    /// 所有编辑器的换 Cookie 排成一条链，一次只换一个：旧的加载既不会清掉新加载刚放进去的 Cookie，也不会把上一个身份的 Cookie 放回去。
    private static var cookieChain: Task<Void, Never>?

    private static func isWebContentProcessTerminated(_ error: Error?) -> Bool {
        guard let error = error as NSError? else { return false }
        return error.domain == WKErrorDomain && error.code == WKError.webContentProcessTerminated.rawValue
    }

    private let app: AppEnvironment
    private var router: AppRouter
    private let onLoadFailedWhileParked: @MainActor () -> Void
    private let onParkedProcessTerminated: @MainActor () -> Void
    private let onProcessRestarted: @MainActor () -> Void
    private let onWizardBusyChanged: @MainActor () -> Void
    private let onBackDrag: @MainActor (NoteEditorBackDrag) -> Void
    private var bridge: NoteEmbedBridge!

    private var webView: WKWebView?
    /// 编辑页要不要藏系统的表单辅助栏（[setInputAccessoryHidden]）；WebView 后建好时用。
    private var wantsInputAccessoryHidden = false
    /// 当前活跃的编辑器标识（`OpenNote.editor` 或 [slidesWizardEditorId]）；停留在列表 / 聊天里只保留热缓存时为 nil。
    private(set) var activeEditor: String?
    /// 当前活跃笔记的页面 id（用于渲染进程崩溃后重载）。
    private var currentPageId: String?
    /// 正在切往的目标页面 id：在该页的 ready 到达前，丢弃旧页残留的晚到消息，避免串到新页上。
    private var awaitingPageId: String?
    /// 是否已经为当前身份加载过 `/note-embed`（加载过后切页优先走 `openPage`）。
    private(set) var isLoaded = false
    /// 这次加载前同步进 WebView 的身份指纹：接着用之前和 App 现在的比（[identityCurrent]）。
    private var loadedIdentity: String?
    /// 网页里的 AI 幻灯片向导现在是否可见。
    private(set) var slidesWizardVisible = false
    /// 关掉向导时还有 AI 生成在后台跑。
    private(set) var slidesWizardBusy = false
    /// 网页里的工作区统一 AI 生成面板现在是否可见。
    private var aiGenerateVisible = false
    /// 旧版 open / closed 消息没有 openId，只认当前挂载期间已送出的请求。
    private var aiGenerateDelivery: (request: Int, epoch: Int)?
    private var deliveredAiGenerate: AiGenerateUi? {
        guard let delivery = aiGenerateDelivery, delivery.epoch == showEpoch,
              let panel = app.notes.state.aiGenerate, panel.request == delivery.request,
              activeEditor == (panel.editor ?? Self.aiGenerateEditorId), isLoaded, identityCurrent() else { return nil }
        return panel
    }
    /// 关掉统一 AI 生成面板时还有生成在后台跑。
    private(set) var aiGenerateBusy = false
    /// 网页里的 PowerPoint 导入窗口现在是否可见。
    private(set) var pptxImportVisible = false
    /// 这次加载的网页是否真的回应过（ready / slidesWizard open / openSlidesWizard 成功）：离线或加载失败停在错误页时为 false。
    private(set) var hasEverResponded = false
    /// 当前这次整页加载失败了（没有网络、服务器错误页）。这样的 WebView 离开编辑页时不留作热缓存。
    private(set) var loadFailed = false
    var isParked: Bool { activeEditor == nil }
    var isWizardActive: Bool { activeEditor == Self.slidesWizardEditorId }
    var isAiGenerateActive: Bool { activeEditor == Self.aiGenerateEditorId }
    var isPptxImportActive: Bool { activeEditor == Self.pptxImportEditorId }
    var isProposalPreviewActive: Bool { activeEditor == Self.proposalPreviewEditorId }
    var anyAiBusy: Bool { slidesWizardBusy || aiGenerateBusy }

    /// 每开始一次加载（或销毁）加一：等 Cookie 期间又开始了新的加载时，旧的不再继续。
    private var loadRun = 0
    /// 每次切换或停靠加一：过滤掉异步 `openPage` 返回前的旧回调。
    private var showEpoch = 0
    private var openTask: Task<Void, Never>?
    private var prefetchTask: Task<Void, Never>?
    /// 网页进程崩溃时打开着的编辑器：之后这一篇再经 `show` 打开时不跳到检索命中的位置。只用一次，离开编辑页时清掉。
    private var crashedEditor: String?
    /// 这次加载以来在这个 WebView 里打开过的页面：只有它们可能在网页的缓存里。
    private var openedPageIds: Set<String> = []
    /// 现在这一篇之前的历史项数（旧版服务端回退整页加载时，上一篇留在 backForwardList 里）。边缘返回只在比它多时才 goBack，
    /// 不会在这一篇里退回到上一篇。
    private var historyFloor = 0
    private var pushedIcon: String?
    private var pushedLanguage = ""
    /// 交给网页的外观（light / dark）；重新加载时地址和 `NoteFableNative.theme()` 用它。
    private var pushedTheme = ""
    /// 正在显示的网页提示框（alert / confirm / prompt）和按“取消”回答它的办法：切页或离开编辑页时关掉，网页不会一直等着。
    private var openDialog: (alert: UIAlertController, cancel: () -> Void)?
    #if DEBUG
    /// CI 应用商店截图：FixtureLaunch 在现在这个网页里跑就绪探测（[screenshotProbe]）。
    private(set) static weak var screenshotController: NoteEditorController?
    #endif

    init(
        app: AppEnvironment,
        router: AppRouter,
        onLoadFailedWhileParked: @escaping @MainActor () -> Void,
        onParkedProcessTerminated: @escaping @MainActor () -> Void,
        onProcessRestarted: @escaping @MainActor () -> Void,
        onWizardBusyChanged: @escaping @MainActor () -> Void,
        onBackDrag: @escaping @MainActor (NoteEditorBackDrag) -> Void
    ) {
        self.app = app
        self.router = router
        self.onLoadFailedWhileParked = onLoadFailedWhileParked
        self.onParkedProcessTerminated = onParkedProcessTerminated
        self.onProcessRestarted = onProcessRestarted
        self.onWizardBusyChanged = onWizardBusyChanged
        self.onBackDrag = onBackDrag
        super.init()
        // 消息按当前活跃编辑器转发，不按页面 id：换到副本后由 ViewModel 跟过去。
        self.bridge = NoteEmbedBridge(onMessage: { [weak self] message in
            guard let self else { return }
            if case .pagesChanged = message {
                // 笔记 AI 面板的后台画成图、AI 生成幻灯片可能在离开编辑页（常驻 WKWebView 停靠中）或切页途中完成：只要 WKWebView 还在就刷新列表。
                if self.webView != nil {
                    self.app.notes.onEmbedPagesChanged()
                }
                return
            }
            if case .slidesJobs(let pageIds) = message {
                // 离开编辑页（停靠中）时生成还在跑、做完了也要收到。
                if self.webView != nil { self.app.notes.onSlidesJobs(pageIds) }
                return
            }
            if case .requestAiConsent = message {
                guard self.webView != nil else { return }
                self.app.aiConsent.require(
                    { [weak self] in self?.syncAiConsent(true) },
                    onDecline: { [weak self] in self?.syncAiConsent(false) }
                )
                return
            }
            if case .slidesWizard(let open, let busy) = message {
                guard self.webView != nil else { return }
                self.hasEverResponded = true
                self.slidesWizardVisible = open
                self.slidesWizardBusy = open ? false : busy
                self.onWizardBusyChanged()
                if open {
                    let editorForOpen = self.activeEditor.flatMap { Self.screenEditorIds.contains($0) ? nil : $0 }
                    self.app.notes.onSlidesWizardOpened(editor: editorForOpen)
                } else {
                    self.app.notes.onSlidesWizardClosed()
                }
                return
            }
            if case .aiGenerateReady(let openId) = message {
                guard let panel = self.deliveredAiGenerate else { return }
                self.app.notes.onAiGenerateReady(openId: openId, editor: panel.editor)
                return
            }
            if case .aiGenerate(let open, let busy) = message {
                guard self.webView != nil, self.identityCurrent() else { return }
                let panel = self.deliveredAiGenerate
                if open && panel == nil { return }
                let wasVisible = self.aiGenerateVisible
                self.hasEverResponded = true
                self.aiGenerateVisible = open
                self.aiGenerateBusy = open ? false : busy
                self.onWizardBusyChanged()
                if let panel, open {
                    self.app.notes.onAiGenerateShown(panel.request)
                } else if panel != nil, wasVisible {
                    self.app.notes.onAiGenerateClosed()
                }
                return
            }
            if case .pptxImport(let open) = message {
                guard self.webView != nil else { return }
                self.hasEverResponded = true
                self.pptxImportVisible = open
                if open {
                    let editorForOpen = self.activeEditor.flatMap { Self.screenEditorIds.contains($0) ? nil : $0 }
                    self.app.notes.onPptxImportOpened(editor: editorForOpen)
                } else {
                    self.app.notes.onPptxImportClosed()
                }
                return
            }
            guard let editor = self.activeEditor else {
                // 首次 HTML 还没加载完用户就离开了笔记：立刻让网页卸载编辑器 DOM，不留孤立实例。
                if case .ready = message { self.bridge.close() }
                return
            }
            if editor == Self.slidesWizardEditorId {
                switch message {
                case .openPage(let id):
                    self.slidesWizardVisible = false
                    self.app.notes.dismissSlidesWizard()
                    self.router.openNote(id)
                case .usageLimit(let tier, let kind, _):
                    self.app.notes.onWizardUsageLimit(tier: tier, kind: kind)
                case .storageLimit(let tier, let used, let limit):
                    self.app.notes.onWizardStorageLimit(tier: tier, used: used, limit: limit)
                default:
                    break
                }
                return
            }
            if editor == Self.aiGenerateEditorId {
                guard let panel = self.deliveredAiGenerate else { return }
                switch message {
                case .openPage(let id):
                    self.aiGenerateVisible = false
                    self.app.notes.dismissAiGenerate(panel.request)
                    self.router.openNote(id)
                case .usageLimit(let tier, let kind, _):
                    self.app.notes.onAiGenerateUsageLimit(tier: tier, kind: kind)
                case .storageLimit(let tier, let used, let limit):
                    self.app.notes.onAiGenerateStorageLimit(tier: tier, used: used, limit: limit)
                default:
                    break
                }
                return
            }
            if editor == Self.pptxImportEditorId {
                switch message {
                case .openPage(let id):
                    self.pptxImportVisible = false
                    self.app.notes.dismissPptxImport()
                    self.router.openNote(id)
                case .storageLimit(let tier, let used, let limit):
                    self.app.notes.onPptxImportStorageLimit(tier: tier, used: used, limit: limit)
                default:
                    break
                }
                return
            }
            // 提案预览只读：网页的页面消息都不交给编辑页。
            if editor == Self.proposalPreviewEditorId { return }
            if let expected = self.awaitingPageId {
                switch message {
                case .openPage, .usageLimit(_, _, nil), .storageLimit:
                    // The generation panel has its own delivery handshake. A
                    // failed page read never produces ready, but must not trap
                    // a generated page or its quota prompt behind this gate.
                    guard self.aiGenerateVisible, let panel = self.deliveredAiGenerate,
                          panel.editor == editor, self.app.notes.currentAiGenerate(panel.request) != nil,
                          panel.canOpenOverPage(currentPageId: self.currentPageId, awaitingPageId: expected, documentURL: self.webView?.url)
                    else { return }
                case .ready(let id, _, _, _, _):
                    if id != expected { return }
                    self.hasEverResponded = true
                    self.awaitingPageId = nil
                    self.currentPageId = id
                    self.openedPageIds.insert(id)
                    // 预热 / 加载期间在设置里切换过同意状态时，等编辑器就绪后立即对账。
                    self.syncAiConsent(self.app.aiConsent.granted)
                case .missing(let id):
                    if let id, id != expected { return }
                    self.awaitingPageId = nil
                default:
                    return
                }
            } else {
                switch message {
                case .ready(let id, _, _, _, _):
                    // 冲突后“另存为新笔记”：开着的换成了副本，它也在网页的缓存里。
                    self.currentPageId = id
                    self.openedPageIds.insert(id)
                    // 预热 / 加载期间在设置里切换过同意状态时，等编辑器就绪后立即对账。
                    self.syncAiConsent(self.app.aiConsent.granted)
                case .missing(let id):
                    if let id, let current = self.currentPageId, id != current { return }
                case .usageLimit(_, _, let pageId):
                    if let pageId, let current = self.currentPageId, pageId != current { return }
                default:
                    break
                }
            }
            if case .openChat(let id, let messageId) = message {
                // 笔记下方反向链接里的聊天：和搜索结果一样，先保存笔记、切到聊天，再打开（有发言就滚到那里）。
                self.router.openChat(id, messageId: messageId)
                return
            }
            if case .blockDrag(let dragState) = message {
                if dragState == "start" {
                    Haptics.dragStart()
                } else if dragState == "move" {
                    Haptics.selection()
                }
            }
            self.app.notes.onEditorMessage(editor, message)
        })
    }

    func updateRouter(_ router: AppRouter) {
        self.router = router
    }

    // MARK: - 建立、切页、停靠和销毁

    func attachView(open: OpenNote, appIcon: String?, language: String, theme: String) -> WKWebView {
        let webView = ensureWebView()
        webView.removeFromSuperview()
        NoteEditorInputAccessory.setHidden(wantsInputAccessoryHidden, in: webView)
        // 建 WebView 时内容视图还没找到的话，这里再试一次（做过了就什么也不做；标记照样同步）。
        NoteEditorInputAccessory.suppress(in: webView)
        show(open: open, appIcon: appIcon, language: language, theme: theme)
        return webView
    }

    /// 预热：没人用的时候提前建好 WKWebView 并加载空白的 `/note-embed?warm=1`，停在“只留热缓存”的状态。
    func prewarm(appIcon: String?, language: String, theme: String) {
        guard webView == nil, activeEditor == nil else { return }
        _ = ensureWebView()
        pushedIcon = appIcon
        pushedLanguage = language
        pushedTheme = theme
        loadWarm()
    }

    /// 全屏向导挂上常驻 WKWebView（没有打开任何页面时）。
    func attachWizardView(appIcon: String?, language: String, theme: String) -> WKWebView {
        let webView = ensureWebView()
        wantsInputAccessoryHidden = false
        NoteEditorInputAccessory.setHidden(false, in: webView)
        webView.removeFromSuperview()
        showWizard(appIcon: appIcon, language: language, theme: theme)
        return webView
    }

    /// 全屏统一 AI 生成挂上常驻 WKWebView（没有打开任何页面时）。
    func attachAiGenerateView(appIcon: String?, language: String, theme: String) -> WKWebView {
        let webView = ensureWebView()
        wantsInputAccessoryHidden = false
        NoteEditorInputAccessory.setHidden(false, in: webView)
        webView.removeFromSuperview()
        showAiGenerate(appIcon: appIcon, language: language, theme: theme)
        return webView
    }

    /// 全屏 PowerPoint 导入挂上常驻 WKWebView（没有打开任何页面时）。
    func attachPptxImportView(appIcon: String?, language: String, theme: String) -> WKWebView {
        let webView = ensureWebView()
        wantsInputAccessoryHidden = false
        NoteEditorInputAccessory.setHidden(false, in: webView)
        webView.removeFromSuperview()
        showPptxImport(appIcon: appIcon, language: language, theme: theme)
        return webView
    }

    /// 画布提案预览弹层借用停着的常驻 WKWebView（#310）：标成预览在用（网页的消息都不收），推现在的外观和语言。
    /// 不加载也不切页：显示由 [tryOpenProposalPreview] 让网页在空白的停靠画面上叠一层预览，离开时 `park()` 收起。
    func attachProposalPreviewView(language: String, theme: String) -> WKWebView {
        let webView = ensureWebView()
        wantsInputAccessoryHidden = false
        NoteEditorInputAccessory.setHidden(false, in: webView)
        webView.removeFromSuperview()
        openTask?.cancel()
        openTask = nil
        prefetchTask?.cancel()
        prefetchTask = nil
        showEpoch += 1
        dismissOpenDialog()
        crashedEditor = nil
        activeEditor = Self.proposalPreviewEditorId
        currentPageId = nil
        awaitingPageId = nil
        if app.editorBridge === bridge { app.registerEditor(nil) }
        syncProposalPreview(language: language, theme: theme)
        return webView
    }

    /// 预览开着时外观或语言变了：推给网页。
    func syncProposalPreview(language: String, theme: String) {
        guard isProposalPreviewActive else { return }
        if theme != pushedTheme {
            pushedTheme = theme
            bridge.pushTheme(theme)
        }
        if language != pushedLanguage {
            pushedLanguage = language
            bridge.pushLanguage(language)
        }
    }

    /// 能不能借这个 WKWebView 显示提案预览：停着（没有编辑页、向导、导入、AI 生成挂着或显示着）、加载好没出错、没有后台 AI 生成、
    /// 加载时的身份和现在一致。借用绝不重新加载或切走它，编辑中的页面、网页缓存和后台任务都不受影响。
    func canBorrowForProposalPreview() -> Bool {
        webView != nil && isParked && isLoaded && !loadFailed && !anyAiBusy
            && !slidesWizardVisible && !aiGenerateVisible && !pptxImportVisible && identityCurrent()
    }

    /// 问一次网页能不能就地显示提案 [id]：网页还没挂好返回 nil（外层再问），显示了 true，旧服务端 / 网页不肯 / 不在预览状态 false。
    func tryOpenProposalPreview(id: String) async -> Bool? {
        // 借之前 WebView 被换掉了（新建的还没加载，等不出来）或加载失败：改用独立的 WebView。
        guard let webView, isProposalPreviewActive, isLoaded, !loadFailed, identityCurrent(), let script = NoteEmbedScripts.proposalPreviewOpen(id: id) else { return false }
        // 脚本总是返回字符串：出错就是网页进程没了（后台被 Jetsam 静默回收）或脚本异常，再问也没用，改用独立的 WebView。
        let (raw, failed): (String?, Bool) = await withCheckedContinuation { (done: CheckedContinuation<(String?, Bool), Never>) in
            webView.evaluateJavaScript(script) { result, error in
                done.resume(returning: (result as? String, error != nil))
            }
        }
        guard !failed, self.webView === webView, isProposalPreviewActive else { return false }
        guard let answer = NoteEmbedScripts.proposalPreviewAnswer(raw) else { return nil }
        if answer { hasEverResponded = true }
        return answer
    }

    // MARK: - 身份（#310）

    private func webIdentity() -> WebIdentity {
        app.api.identityGate.webIdentity()
    }

    /// 这个 WKWebView 加载时同步进去的身份和 App 现在的一致，可以接着用（[NoteEmbedIdentity.canReuse]）。
    /// 截图（ScreenshotHooks）用的是替身页和自己的 Cookie，不比。
    func identityCurrent() -> Bool {
        if ScreenshotHooks.isActive { return true }
        return NoteEmbedIdentity.canReuse(loaded: loadedIdentity, now: webIdentity())
    }

    /// 加载时同步进去的身份和 App 现在的不一样：这次加载不再接着用（之后走整页加载、带上现在的 Cookie），旧网页里的状态都作废。
    private func forgetLoadIfIdentityChanged() {
        guard isLoaded, webView != nil, !identityCurrent() else { return }
        noteEmbedWarmupLog("identity changed -> full reload")
        prefetchTask?.cancel()
        prefetchTask = nil
        isLoaded = false
        loadedIdentity = nil
        hasEverResponded = false
        slidesWizardVisible = false
        slidesWizardBusy = false
        aiGenerateVisible = false
        aiGenerateBusy = false
        pptxImportVisible = false
        openedPageIds = []
    }

    /// 冷加载前：身份还没确定（新装还没收到第一个响应、登录 / 退出刚发生）时先等它确定（最多 10 秒，之后照旧加载），
    /// 否则 WKWebView 带着没有身份或旧身份的 Cookie 加载，网页的请求会被服务端发一个别的身份。等的期间被新的加载取代就不再继续。
    private func whenIdentitySettled(run current: Int, _ body: @escaping @MainActor () -> Void) {
        guard !ScreenshotHooks.isActive, NoteEmbedIdentity.mustWaitBeforeLoad(webIdentity()) else {
            body()
            return
        }
        Task { @MainActor [weak self] in
            let started = ContinuousClock.now
            let deadline = started + NoteEmbedIdentity.identityWait
            while ContinuousClock.now < deadline {
                guard let self, self.loadRun == current else { return }
                if !NoteEmbedIdentity.mustWaitBeforeLoad(self.webIdentity()) { break }
                try? await Task.sleep(for: NoteEmbedIdentity.identityPoll)
            }
            guard let self, self.loadRun == current else { return }
            noteEmbedWarmupLog("cold load waited \((ContinuousClock.now - started)) for identity")
            body()
        }
    }

    private func ensureWebView() -> WKWebView {
        if let existing = webView { return existing }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = ScreenshotHooks.isActive ? .nonPersistent() : Self.dataStore
        configuration.allowsInlineMediaPlayback = true
        // WKUserContentController 会强引用消息处理者，中间隔一个弱引用，免得和 WebView 互相拉住。
        configuration.userContentController.add(NoteScriptMessageProxy(self), name: Self.handlerName)

        // 键盘上方不要 WKWebView 自带的表单辅助栏（∧ ∨ ✓）：编辑栏由 App 自己画（NoteEditBar）。
        let webView: WKWebView = NoteEditorWKWebView(frame: .zero, configuration: configuration)
        NoteEditorInputAccessory.suppress(in: webView)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        // 自己不画底：网页画出来之前露出编辑页的底色（--notion-bg，跟着外观变），深色下不会先白一下。
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // 滚到头回弹时露出来的地方也用页面底色。
        webView.underPageBackgroundColor = SmUI.background
        // 长按链接不弹预览：预览里会加载任意网页。
        webView.allowsLinkPreview = false
        #if DEBUG
        // 只有 debug 包能用 Safari 调试 WebView。
        webView.isInspectable = true
        #endif

        self.webView = webView
        bridge.attach(self)
        #if DEBUG
        if ScreenshotHooks.isActive { Self.screenshotController = self }
        #endif
        return webView
    }

    func syncWizard(appIcon: String?, language: String, theme: String) {
        if activeEditor != Self.slidesWizardEditorId {
            showWizard(appIcon: appIcon, language: language, theme: theme)
            return
        }
        if theme != pushedTheme {
            pushedTheme = theme
            bridge.pushTheme(theme)
        }
        if appIcon != pushedIcon {
            pushedIcon = appIcon
            bridge.pushAppIcon(appIcon)
        }
        if language != pushedLanguage {
            pushedLanguage = language
            bridge.pushLanguage(language)
        }
    }

    private func showWizard(appIcon: String?, language: String, theme: String) {
        openTask?.cancel()
        openTask = nil
        showEpoch += 1
        dismissOpenDialog()
        forgetLoadIfIdentityChanged()

        crashedEditor = nil
        activeEditor = Self.slidesWizardEditorId
        currentPageId = nil
        awaitingPageId = nil
        pushedIcon = appIcon
        pushedLanguage = language
        pushedTheme = theme
        bridge.pushTheme(theme)
        if app.editorBridge === bridge { app.registerEditor(nil) }

        if isLoaded, webView != nil {
            bridge.pushLanguage(language)
            bridge.pushAppIcon(appIcon)
        } else {
            loadWizard()
        }
    }

    /// 尝试执行一次 `NoteEmbedScripts.slidesWizardOpen`：网页未就绪或 `webView == nil` 返回 `nil` 供外层继续轮询；
    /// 网页明确接受或拒绝返回 `true` / `false`。
    func tryOpenSlidesWizard(script: String) async -> Bool? {
        guard let webView else { return nil }
        let raw: String? = await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
            webView.evaluateJavaScript(script) { result, _ in
                done.resume(returning: result as? String)
            }
        }
        guard let answer = NoteEmbedScripts.slidesWizardAnswer(raw) else { return nil }
        if answer {
            slidesWizardVisible = true
            hasEverResponded = true
        }
        return answer
    }

    func syncAiGenerate(appIcon: String?, language: String, theme: String) {
        if activeEditor != Self.aiGenerateEditorId {
            showAiGenerate(appIcon: appIcon, language: language, theme: theme)
            return
        }
        if theme != pushedTheme {
            pushedTheme = theme
            bridge.pushTheme(theme)
        }
        if appIcon != pushedIcon {
            pushedIcon = appIcon
            bridge.pushAppIcon(appIcon)
        }
        if language != pushedLanguage {
            pushedLanguage = language
            bridge.pushLanguage(language)
        }
    }

    private func showAiGenerate(appIcon: String?, language: String, theme: String) {
        openTask?.cancel()
        openTask = nil
        showEpoch += 1
        dismissOpenDialog()
        forgetLoadIfIdentityChanged()

        crashedEditor = nil
        activeEditor = Self.aiGenerateEditorId
        currentPageId = nil
        awaitingPageId = nil
        pushedIcon = appIcon
        pushedLanguage = language
        pushedTheme = theme
        bridge.pushTheme(theme)
        if app.editorBridge === bridge { app.registerEditor(nil) }

        if isLoaded, webView != nil {
            bridge.pushLanguage(language)
            bridge.pushAppIcon(appIcon)
        } else {
            loadAiGenerate()
        }
    }

    func tryOpenAiGenerate(request: Int, model: String?, reasoning: String?) async -> Bool? {
        guard let panel = app.notes.currentAiGenerate(request) else { return false }
        guard let webView, !webView.isLoading else { return nil }
        let epoch = showEpoch
        let run = loadRun
        func isCurrent() -> Bool {
            !Task.isCancelled && self.webView === webView && showEpoch == epoch && loadRun == run
                && isLoaded && identityCurrent() && app.notes.state.aiGenerate?.request == request
                && activeEditor == (panel.editor ?? Self.aiGenerateEditorId)
                && panel.canOpenOverPage(currentPageId: currentPageId, awaitingPageId: awaitingPageId, documentURL: webView.url)
        }
        guard isCurrent() else { return nil }
        if aiGenerateVisible, deliveredAiGenerate?.request == request { return true }

        let probe = try? await webView.evaluateJavaScript(NoteEmbedScripts.aiGenerateProbe) as? String
        guard isCurrent(), !webView.isLoading else { return nil }
        if probe == "unsupported" { return false }
        guard probe == "ready" else { return nil }

        guard let script = app.notes.takeAiGenerateOpenScript(
            request: request, editor: panel.editor, model: model, reasoning: reasoning
        ) else { return false }
        aiGenerateDelivery = (request, epoch)
        aiGenerateVisible = false
        let raw = try? await webView.evaluateJavaScript(script) as? String
        guard isCurrent() else { return nil }
        if aiGenerateVisible { return true }
        guard let answer = NoteEmbedScripts.slidesWizardAnswer(raw) else { return nil }
        if answer {
            aiGenerateVisible = true
            hasEverResponded = true
        }
        return answer
    }

    func syncPptxImport(appIcon: String?, language: String, theme: String) {
        if activeEditor != Self.pptxImportEditorId {
            showPptxImport(appIcon: appIcon, language: language, theme: theme)
            return
        }
        if theme != pushedTheme {
            pushedTheme = theme
            bridge.pushTheme(theme)
        }
        if appIcon != pushedIcon {
            pushedIcon = appIcon
            bridge.pushAppIcon(appIcon)
        }
        if language != pushedLanguage {
            pushedLanguage = language
            bridge.pushLanguage(language)
        }
    }

    private func showPptxImport(appIcon: String?, language: String, theme: String) {
        openTask?.cancel()
        openTask = nil
        showEpoch += 1
        dismissOpenDialog()
        forgetLoadIfIdentityChanged()

        crashedEditor = nil
        activeEditor = Self.pptxImportEditorId
        currentPageId = nil
        awaitingPageId = nil
        pushedIcon = appIcon
        pushedLanguage = language
        pushedTheme = theme
        bridge.pushTheme(theme)
        if app.editorBridge === bridge { app.registerEditor(nil) }

        if isLoaded, webView != nil {
            bridge.pushLanguage(language)
            bridge.pushAppIcon(appIcon)
        } else {
            loadPptxImport()
        }
    }

    func tryOpenPptxImport(script: String) async -> Bool? {
        guard let webView else { return nil }
        let raw: String? = await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
            webView.evaluateJavaScript(script) { result, _ in
                done.resume(returning: result as? String)
            }
        }
        guard let answer = NoteEmbedScripts.slidesWizardAnswer(raw) else { return nil }
        if answer {
            pptxImportVisible = true
            hasEverResponded = true
        }
        return answer
    }

    /// 设置里换了图标 / 界面语言 / 外观（或跟随系统时系统切了深浅）：推给网页（就地换，不重新加载笔记）。
    /// 直接从一篇笔记切到另一篇时（`open.editor` 变化）：就地切换页面，不重建 WKWebView。
    func sync(open: OpenNote, appIcon: String?, language: String, theme: String) {
        if open.editor != activeEditor {
            show(open: open, appIcon: appIcon, language: language, theme: theme)
            return
        }
        currentPageId = open.id
        openedPageIds.insert(open.id)
        if theme != pushedTheme {
            pushedTheme = theme
            bridge.pushTheme(theme)
        }
        if appIcon != pushedIcon {
            pushedIcon = appIcon
            bridge.pushAppIcon(appIcon)
        }
        if language != pushedLanguage {
            pushedLanguage = language
            bridge.pushLanguage(language)
        }
    }

    /// 在常驻 WKWebView 里打开或切到 `open`：已加载过同一身份的 `/note-embed` 时优先走 `openPage`，失败再回退整页加载。
    private func show(open: OpenNote, appIcon: String?, language: String, theme: String) {
        openTask?.cancel()
        openTask = nil
        prefetchTask?.cancel()
        prefetchTask = nil
        showEpoch += 1
        let epoch = showEpoch
        dismissOpenDialog()
        forgetLoadIfIdentityChanged()

        // 崩溃后重载的那一次不再跳到检索命中的位置；只用一次，之后再从检索结果打开同一篇照常跳过去。
        let crashed = crashedEditor == open.editor
        crashedEditor = nil
        let useReveal = crashed ? nil : open.reveal

        activeEditor = open.editor
        currentPageId = open.id
        openedPageIds.insert(open.id)
        awaitingPageId = open.id
        pushedIcon = appIcon
        pushedLanguage = language
        pushedTheme = theme
        bridge.pushTheme(theme)
        app.registerEditor(bridge)

        if isLoaded, webView != nil {
            bridge.pushLanguage(language)
            bridge.pushAppIcon(appIcon)
            let chat = app.chat.state
            let model = chat.selectedModel?.id
            let reasoning = chat.selectedReasoning
            openTask = Task { @MainActor [weak self] in
                // 还没轮到执行就已经离开、换了另一篇或网页进程没了：不再发 openPage（否则会在 close 之后把编辑器重新挂上）。
                guard let self, !Task.isCancelled, self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                // 网页先用现在的页面缓存分区（停着的时候换过身份的话，旧身份存的页面不给新身份看）。
                await self.syncCacheScope()
                guard !Task.isCancelled, self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                var handled = await self.bridge.openPage(id: open.id, reveal: useReveal, model: model, reasoning: reasoning)
                // 预热的网页壳还在加载（`window.notefableEmbed` 还没有）：等它挂好再切页（最多 3 秒），不把快加载完的页面丢掉重来。
                // 已经回应过的网页不等：那是旧版服务端没有 openPage。
                var waits = 0
                while !handled, !self.hasEverResponded, waits < 20 {
                    guard !Task.isCancelled, self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                    if await self.embedMounted() {
                        // 询问期间可能已经离开或换了另一篇（这个等待不随任务取消而结束）：再确认一次才切页。
                        guard !Task.isCancelled, self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                        // 刚好在两次询问之间挂好了：再切一次；还是不行就是旧版服务端。
                        handled = await self.bridge.openPage(id: open.id, reveal: useReveal, model: model, reasoning: reasoning)
                        break
                    }
                    waits += 1
                    do {
                        try await Task.sleep(for: .milliseconds(150))
                    } catch {
                        return
                    }
                    guard self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                    handled = await self.bridge.openPage(id: open.id, reveal: useReveal, model: model, reasoning: reasoning)
                }
                guard !Task.isCancelled, self.showEpoch == epoch, self.activeEditor == open.editor else { return }
                if !handled {
                    // 旧版服务端不支持 openPage：整页加载。同站时用 location.replace 换掉当前历史项（不多压一项），
                    // 更早的历史项（上一篇）仍在 backForwardList 里，边缘返回由 historyFloor 挡住。
                    self.loadPage(pageId: open.id, reveal: useReveal, kind: open.kind, replaceHistory: true)
                }
            }
        } else {
            loadPage(pageId: open.id, reveal: useReveal, kind: open.kind)
        }
    }

    /// 离开编辑页但保留热缓存：卸载网页编辑器 DOM、注销当前活跃桥，不销毁 WKWebView。
    func park() {
        restoreInputAccessory()
        openTask?.cancel()
        openTask = nil
        showEpoch += 1
        loadRun += 1
        dismissOpenDialog()
        activeEditor = nil
        currentPageId = nil
        awaitingPageId = nil
        crashedEditor = nil
        if app.editorBridge === bridge { app.registerEditor(nil) }
        if isLoaded, webView != nil {
            bridge.close()
        }
    }

    /// 彻底释放 WKWebView：等着网页回答的保存都算失败，注销桥，停掉网页。
    func teardown() {
        openTask?.cancel()
        openTask = nil
        prefetchTask?.cancel()
        prefetchTask = nil
        showEpoch += 1
        loadRun += 1
        isLoaded = false
        loadedIdentity = nil
        slidesWizardVisible = false
        slidesWizardBusy = false
        aiGenerateVisible = false
        aiGenerateBusy = false
        pptxImportVisible = false
        app.notes.onSlidesJobs([])
        hasEverResponded = false
        loadFailed = false
        activeEditor = nil
        currentPageId = nil
        awaitingPageId = nil
        openedPageIds = []
        dismissOpenDialog()
        bridge.release(self)
        if app.editorBridge === bridge { app.registerEditor(nil) }
        guard let webView else { return }
        self.webView = nil
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        let content = webView.configuration.userContentController
        content.removeScriptMessageHandler(forName: Self.handlerName)
        content.removeAllUserScripts()
        webView.removeFromSuperview()
    }

    private func dismissOpenDialog() {
        if let dialog = openDialog {
            openDialog = nil
            if dialog.alert.presentingViewController != nil { dialog.alert.dismiss(animated: false) }
            dialog.cancel()
        }
    }

    // MARK: - 加载

    /// 现在该打开的地址。model / reasoning 是聊天里选的模型和推理强度，编辑器里的 AI 助手用它们。
    /// 从检索结果打开的，第一次加载带上命中的块 / 元素（`reveal=`），网页读好后定位过去。
    /// [kind] 是 App 已知的页面类型：网页据此在读页面的同时就开始读那种编辑器（白板、幻灯片的编辑器不小）。
    private func embedURL(pageId: String, reveal: String?, kind: PageKind? = nil) -> URL? {
        let chat = app.chat.state
        var address = app.api.noteEmbedUrl(
            pageId: pageId, lang: app.language.uiLocale, model: chat.selectedModel?.id, reasoning: chat.selectedReasoning,
            theme: pushedTheme.isEmpty ? nil : pushedTheme, reveal: reveal
        )
        if let kind { address += "&kind=\(kind.wire)" }
        return URL(string: address)
    }

    private func wizardURL() -> URL? {
        let chat = app.chat.state
        let address = app.api.slidesWizardUrl(
            lang: app.language.uiLocale, model: chat.selectedModel?.id, reasoning: chat.selectedReasoning,
            theme: pushedTheme.isEmpty ? nil : pushedTheme
        )
        return URL(string: address)
    }

    /// 预热用的加载：和 [loadWizard] 一样打开空白的 `/note-embed?warm=1`，但只在还停着（没有页面、没有向导）时进行。
    private func loadWarm() {
        guard let webView, let url = wizardURL() else { return }
        loadRun += 1
        let current = loadRun

        installBootstrap(webView)

        let previous = Self.cookieChain
        Self.cookieChain = Task { @MainActor [weak self] in
            await previous?.value
            guard let self, self.loadRun == current, self.activeEditor == nil, self.webView != nil else { return }
            let identity = self.app.identityGeneration
            // 身份还没确定或没有设备 Cookie 就不预热：留着没加载的 WebView，第一次打开页面时照常带 Cookie 整页加载。
            let synced = self.webIdentity()
            guard NoteEmbedIdentity.canPrewarm(synced) else { return }
            await NoteEditorController.replaceCookies(self.webViewCookies())
            let cacheScope = await self.app.dataCache.webScope()
            guard self.loadRun == current, self.app.identityGeneration == identity, self.activeEditor == nil, let webView = self.webView else { return }
            self.installBootstrap(webView, cacheScope: cacheScope)
            self.isLoaded = true
            self.loadedIdentity = synced.fingerprint
            self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
            webView.load(URLRequest(url: url))
        }
    }

    /// 停着的时候让网页先读好 [pages]：预热的网页还没挂好、编辑页还没摘下来时每 500 毫秒再看一次（最多 30 秒）；
    /// 打开了页面（[show] 会取消）、WKWebView 换了或旧服务端没有先读就停。
    func prefetch(_ pages: [(id: String, kind: PageKind)]) {
        prefetchTask?.cancel()
        prefetchTask = nil
        guard let script = NoteEmbedScripts.prefetch(pages), let target = webView else { return }
        prefetchTask = Task { @MainActor [weak self] in
            for _ in 0..<60 {
                guard let self, !Task.isCancelled, let webView = self.webView, webView === target else { return }
                if self.activeEditor == nil, self.isLoaded {
                    // 加载时同步进去的身份和现在的不一样：不让网页带着旧身份的 Cookie 去读页面。
                    guard self.identityCurrent() else { return }
                    let answer: String? = await withCheckedContinuation { (done: CheckedContinuation<String?, Never>) in
                        webView.evaluateJavaScript(script) { result, _ in
                            done.resume(returning: result as? String)
                        }
                    }
                    if answer == "done" {
                        // 先读好的页面在网页的缓存里：别处改了它（聊天提案、侧栏换图标）也要推过去，让缓存作废。
                        if self.webView === target { for page in pages { self.openedPageIds.insert(page.id) } }
                        return
                    }
                    if answer == "unsupported" { return }
                }
                do {
                    try await Task.sleep(for: .milliseconds(500))
                } catch {
                    return
                }
            }
        }
    }

    /// 网页壳已经挂好（`window.notefableEmbed` 在了）。
    private func embedMounted() async -> Bool {
        guard let webView else { return false }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript("!!window.notefableEmbed") { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    private func loadWizard() {
        guard let webView, let url = wizardURL() else { return }
        loadRun += 1
        let current = loadRun

        installBootstrap(webView)

        whenIdentitySettled(run: current) { [weak self] in
            guard let self else { return }
            let previous = Self.cookieChain
            Self.cookieChain = Task { @MainActor [weak self] in
                await previous?.value
                guard let self, self.loadRun == current, self.activeEditor == Self.slidesWizardEditorId, self.webView != nil else { return }
                let identity = self.app.identityGeneration
                let synced = self.webIdentity().fingerprint
                await NoteEditorController.replaceCookies(self.webViewCookies())
                let cacheScope = await self.app.dataCache.webScope()
                guard self.loadRun == current, self.app.identityGeneration == identity, self.activeEditor == Self.slidesWizardEditorId, let webView = self.webView else { return }
                self.installBootstrap(webView, cacheScope: cacheScope)
                self.isLoaded = true
                self.loadedIdentity = synced
                self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
                webView.load(URLRequest(url: url))
            }
        }
    }

    private func loadAiGenerate() {
        guard let webView, let url = wizardURL() else { return }
        loadRun += 1
        let current = loadRun

        installBootstrap(webView)

        whenIdentitySettled(run: current) { [weak self] in
            guard let self else { return }
            let previous = Self.cookieChain
            Self.cookieChain = Task { @MainActor [weak self] in
                await previous?.value
                guard let self, self.loadRun == current, self.activeEditor == Self.aiGenerateEditorId, self.webView != nil else { return }
                let identity = self.app.identityGeneration
                let synced = self.webIdentity().fingerprint
                await NoteEditorController.replaceCookies(self.webViewCookies())
                let cacheScope = await self.app.dataCache.webScope()
                guard self.loadRun == current, self.app.identityGeneration == identity, self.activeEditor == Self.aiGenerateEditorId, let webView = self.webView else { return }
                self.installBootstrap(webView, cacheScope: cacheScope)
                self.isLoaded = true
                self.loadedIdentity = synced
                self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
                webView.load(URLRequest(url: url))
            }
        }
    }

    private func loadPptxImport() {
        guard let webView, let url = wizardURL() else { return }
        loadRun += 1
        let current = loadRun

        installBootstrap(webView)

        whenIdentitySettled(run: current) { [weak self] in
            guard let self else { return }
            let previous = Self.cookieChain
            Self.cookieChain = Task { @MainActor [weak self] in
                await previous?.value
                guard let self, self.loadRun == current, self.activeEditor == Self.pptxImportEditorId, self.webView != nil else { return }
                let identity = self.app.identityGeneration
                let synced = self.webIdentity().fingerprint
                await NoteEditorController.replaceCookies(self.webViewCookies())
                let cacheScope = await self.app.dataCache.webScope()
                guard self.loadRun == current, self.app.identityGeneration == identity, self.activeEditor == Self.pptxImportEditorId, let webView = self.webView else { return }
                self.installBootstrap(webView, cacheScope: cacheScope)
                self.isLoaded = true
                self.loadedIdentity = synced
                self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
                webView.load(URLRequest(url: url))
            }
        }
    }

    /// 换 Cookie、装好 `window.NoteFableNative`，再打开网页。
    /// `replaceHistory` 为 true（旧版服务端回退整页加载）且当前已在同站页时，用 `location.replace` 替换当前历史项（不多压一项）。
    /// 之前的历史项仍在 backForwardList 里，所以记下 `historyFloor`，边缘返回不会退到上一篇。
    private func loadPage(pageId: String, reveal: String?, kind: PageKind? = nil, replaceHistory: Bool = false) {
        guard let webView, let url = embedURL(pageId: pageId, reveal: reveal, kind: kind) else { return }
        loadRun += 1
        let current = loadRun

        // `NoteFableNative.appIcon()` / `language()` / `theme()` 要同步返回，值写在脚本里：每次加载前用当时的值重新生成。
        installBootstrap(webView)

        #if DEBUG
        if ScreenshotHooks.isActive {
            self.isLoaded = true
            self.historyFloor = 0
            // 应用商店截图：打开本机网页服务上的真实编辑器；平时的截图用下面的离线替身页。
            if let server = ScreenshotHooks.editorServer {
                loadFromEditorServer(url, server: server, run: current)
                return
            }
            let html = FixtureEditorPage.html(
                pageId: pageId,
                theme: self.pushedTheme.isEmpty ? "light" : self.pushedTheme,
                language: self.app.language.uiLocale
            )
            webView.loadHTMLString(html, baseURL: url)
            return
        }
        #endif

        // 排在前面的换 Cookie 做完再轮到这次；轮到时这次已经被新的加载或离开页面取代就什么都不做。
        // App 的 Cookie 在真正换的那一刻读，不用开始加载时的旧值（中间可能登录 / 退出了）。身份还没确定时先等它确定。
        whenIdentitySettled(run: current) { [weak self] in
            guard let self else { return }
            let previous = Self.cookieChain
            Self.cookieChain = Task { @MainActor [weak self] in
                await previous?.value
                guard let self, self.loadRun == current, self.activeEditor != nil, self.webView != nil else { return }
                let identity = self.app.identityGeneration
                let synced = self.webIdentity().fingerprint
                await NoteEditorController.replaceCookies(self.webViewCookies())
                let cacheScope = await self.app.dataCache.webScope()
                // 换 Cookie 的途中换了身份或已离开笔记：不再带着旧 Cookie 去加载。
                guard self.loadRun == current, self.app.identityGeneration == identity, self.activeEditor != nil, let webView = self.webView else { return }
                self.installBootstrap(webView, cacheScope: cacheScope)
                self.isLoaded = true
                self.loadedIdentity = synced
                if replaceHistory, let currentUrl = webView.url, self.isSameSite(currentUrl) {
                    // replace 换掉的是现在这一项，前面的历史项（上一篇）还在：记下来，返回不退到那里。
                    self.historyFloor = webView.backForwardList.backList.count
                    webView.evaluateJavaScript("window.location.replace(\(NoteEmbedScripts.quote(url.absoluteString)))") { [weak self, weak webView] _, error in
                        guard error != nil, let self, self.loadRun == current, let webView else { return }
                        self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
                        webView.load(URLRequest(url: url))
                    }
                } else {
                    self.historyFloor = webView.backForwardList.currentItem == nil ? 0 : webView.backForwardList.backList.count + 1
                    webView.load(URLRequest(url: url))
                }
            }
        }
    }

    #if DEBUG
    /// 同一个编辑器地址换到本机跑着的网页服务（ci-store-server.sh），带上能看到种子页面的匿名设备 Cookie。
    /// 截图的 WebView 用 nonPersistent 数据存储，所以 Cookie 直接写进它自己的存储（replaceCookies 写的是默认存储）。
    private func loadFromEditorServer(_ url: URL, server: URL, run: Int) {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        parts?.scheme = server.scheme
        parts?.host = server.host
        parts?.port = server.port
        guard let webView, let target = parts?.url else { return }
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let cookie = ScreenshotHooks.editorCookie.flatMap { value in
            HTTPCookie(properties: [.name: "notefable_device", .value: value, .domain: server.host ?? "localhost", .path: "/"])
        }
        Task { @MainActor [weak self] in
            if let cookie {
                await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                    store.setCookie(cookie) {
                        done.resume()
                    }
                }
            }
            guard let self, self.loadRun == run, self.activeEditor != nil, let webView = self.webView else { return }
            webView.load(URLRequest(url: target))
        }
    }

    /// 在现在的网页里执行 [script]，结果是 true 才返回 true。
    func screenshotProbe(_ script: String) async -> Bool {
        guard let webView else { return false }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(script) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }
    #endif

    /// 装好 `window.NoteFableNative`（页面开始加载前注入）。[cacheScope] 在换好 Cookie、真正加载前算好再装一次；
    /// 之前先装的空分区只是兜底（空分区时网页不用自己的页面缓存）。
    private func installBootstrap(_ webView: WKWebView, cacheScope: String = "") {
        let content = webView.configuration.userContentController
        content.removeAllUserScripts()
        content.addUserScript(WKUserScript(
            source: NoteEmbedScripts.bootstrap(
                handler: Self.handlerName, appIcon: app.appIcon.icon, language: app.language.uiLocale,
                theme: pushedTheme.isEmpty ? nil : pushedTheme,
                aiConsent: app.aiConsent.granted,
                cacheScope: cacheScope
            ),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
    }

    /// 开着的网页的页面缓存分区换成现在的（换身份、App 清了缓存之后；切页前也对一次）。
    func syncCacheScope() async {
        let scope = await app.dataCache.webScope()
        guard isLoaded, let webView else { return }
        // 脚本按调用顺序执行：之后发的 openPage 一定在换好分区以后。
        webView.evaluateJavaScript(NoteEmbedScripts.cacheScope(scope), completionHandler: nil)
    }

    /// 组装交给 WebView 的 Cookie：在 App 身份 Cookie 之外，未同意第三方 AI 时附带 `notefable_ai_consent=denied`。
    private func webViewCookies() -> [HTTPCookie] {
        guard let base = URL(string: app.config.baseURL) else { return [] }
        var cookies = app.cookies(for: base)
        if !app.aiConsent.granted, let denied = AiConsentCookie.denied(for: base) {
            cookies.append(denied)
        }
        return cookies
    }

    /// 第三方 AI 同意状态变化时（弹层同意 / 拒绝、或设置里切换），先更新 WebView 的 Cookie，再通知网页解冻挂起的 AI 请求。
    func syncAiConsent(_ granted: Bool) {
        let previous = Self.cookieChain
        Self.cookieChain = Task { @MainActor [weak self] in
            await previous?.value
            guard let self else { return }
            let cookieStore = Self.dataStore.httpCookieStore
            if granted {
                let all: [HTTPCookie] = await withCheckedContinuation { done in
                    cookieStore.getAllCookies { done.resume(returning: $0) }
                }
                for cookie in all where cookie.name == AiConsentDefaults.cookieName {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        cookieStore.delete(cookie) { done.resume() }
                    }
                }
            } else if let base = URL(string: self.app.config.baseURL), let denied = AiConsentCookie.denied(for: base) {
                await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                    cookieStore.setCookie(denied) { done.resume() }
                }
            }
            _ = try? await self.webView?.evaluateJavaScript(NoteEmbedScripts.aiConsent(granted))
        }
    }

    /// WebView 的 Cookie 换成 App 的（匿名设备 Cookie、登录会话）：先清掉旧的，避免退出登录后网页还用旧身份。
    private static func replaceCookies(_ cookies: [HTTPCookie]) async {
        let store = dataStore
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
    }

    // MARK: - NoteEditorBridge（对网页执行脚本）

    func flush(requestId: String) async -> Bool {
        guard let webView else { return false }
        let script = NoteEmbedScripts.flush(requestId)
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(script) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    func openPage(id: String, reveal: String?, model: String?, reasoning: String?) async -> Bool {
        guard let webView, let script = NoteEmbedScripts.openPage(id: id, reveal: reveal, model: model, reasoning: reasoning) else {
            return false
        }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(script) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    func close() {
        run(NoteEmbedScripts.close)
    }

    func pageTrashed(_ ids: [String]) {
        guard let script = NoteEmbedScripts.pageTrashed(ids) else { return }
        run(script)
    }

    func openHistory() {
        run(NoteEmbedScripts.openHistory)
    }

    /// 这次加载以来在这个 WebView 里打开过这一篇（可能在网页的缓存里）。
    func hasOpened(_ pageId: String) -> Bool {
        openedPageIds.contains(pageId)
    }

    func pageUpdated(_ pageJson: String) {
        run(NoteEmbedScripts.pageUpdated(pageJson))
    }

    func pageSettings(_ pageJson: String) {
        run(NoteEmbedScripts.pageSettings(pageJson))
    }

    func pageIcon(_ icon: String?, pageId: String? = nil) async -> Bool {
        guard isLoaded, let webView else { return false }
        do {
            let result = try await webView.evaluateJavaScript(NoteEmbedScripts.pageIcon(icon, pageId: pageId))
            return (result as? Bool) == true || (result as? NSNumber)?.boolValue == true
        } catch {
            return false
        }
    }

    func appIcon(_ value: String?) {
        run(NoteEmbedScripts.appIcon(value))
    }

    func language(_ code: String) {
        run(NoteEmbedScripts.language(code))
    }

    func theme(_ value: String) {
        run(NoteEmbedScripts.theme(value))
    }

    func reveal(_ id: String) {
        run(NoteEmbedScripts.reveal(id))
    }

    func slides(_ command: String) {
        run(NoteEmbedScripts.slides(command))
    }

    func find(_ command: NotePageFindCommand) {
        run(NoteEmbedScripts.find(command))
    }

    func refreshBacklinks() {
        run(NoteEmbedScripts.refreshBacklinks)
    }

    func edit(_ command: EditBarCommand) {
        guard let script = NoteEmbedScripts.edit(command) else { return }
        run(script)
    }

    /// 编辑栏的状态清掉了（换了要显示的东西、停靠、网页进程重启）：把系统的表单辅助栏还回来，
    /// 免得常驻 WebView 之后用在白板、向导、AI 生成上时还没有 ✓。
    private func restoreInputAccessory() {
        wantsInputAccessoryHidden = false
        if let webView { NoteEditorInputAccessory.setHidden(false, in: webView) }
    }

    func editBar(height: Int) {
        run(NoteEmbedScripts.editBar(height: height))
    }

    /// 笔记页面上藏不藏系统的表单辅助栏（由编辑页按页面类型和网页报的 `focusedInput` 决定）。
    /// WebView 还没建好时记下来，`attachView` 时再用。
    func setInputAccessoryHidden(_ hidden: Bool) {
        wantsInputAccessoryHidden = hidden
        if let webView { NoteEditorInputAccessory.setHidden(hidden, in: webView) }
    }

    /// 编辑栏的“收起键盘”：让 WebView 里的输入结束（网页那边再由 `edit({action:"blur"})` 失焦）。
    func hideKeyboard() {
        webView?.endEditing(true)
    }

    /// 编辑栏的“＋”列表、链接对话框关掉以后：把第一响应者还给 WebView，接下来的插入 / 加链接落在编辑器里。
    func focusWebView() {
        guard let webView, webView.window != nil else { return }
        webView.becomeFirstResponder()
    }

    func slidesWizardBack() async -> Bool {
        guard let webView else { return false }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(NoteEmbedScripts.slidesWizardBack) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    func aiGenerateBack() async -> Bool {
        guard let webView else { return false }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(NoteEmbedScripts.aiGenerateBack) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    func pptxImportBack() async -> Bool {
        guard let webView else { return false }
        return await withCheckedContinuation { (answer: CheckedContinuation<Bool, Never>) in
            webView.evaluateJavaScript(NoteEmbedScripts.pptxImportBack) { result, _ in
                answer.resume(returning: (result as? Bool) == true)
            }
        }
    }

    private func run(_ script: String) {
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - 返回

    /// Android 的返回键：WebView 能后退就后退（网页里打开的面板会往历史里推一条记录）；有打开的 <dialog>（版本历史等）
    /// 就关最上面一层；都没有才保存并回列表，和顶栏的“<”走同一条路（`NotesViewModel.closeNote`）。
    func goBack() {
        if router.drawerOpen { return }
        let notes = app.notes
        // 放映中：先结束放映（网页收到后发 presentation end，App 恢复竖屏和顶栏），不离开幻灯片。
        if notes.state.presenting {
            slides(#"{"action":"end"}"#)
            // 网页没有回应（加载失败等）时也结束放映，不把人困在横屏全屏里。
            Task { @MainActor [weak notes] in
                try? await Task.sleep(for: .milliseconds(1500))
                if notes?.state.presenting == true { notes?.presentationEnded() }
            }
            return
        }
        // AI 幻灯片向导开着：优先关向导最上面一层（草稿保留），不离开笔记、也不走 WebView 的后退。
        if let wizard = notes.state.slidesWizard {
            if wizard.shown {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if !(await self.slidesWizardBack()) {
                        self.app.notes.dismissSlidesWizard(wizard.request)
                    }
                }
            } else if activeEditor == Self.slidesWizardEditorId {
                notes.dismissSlidesWizard(wizard.request)
            }
            return
        }
        // 统一 AI 生成面板开着：优先关面板最上面一层（草稿保留），不离开笔记。
        if let aiGen = notes.state.aiGenerate {
            if aiGen.shown {
                let epoch = showEpoch
                Task { @MainActor [weak self] in
                    guard let self, self.showEpoch == epoch, self.app.notes.state.aiGenerate?.request == aiGen.request else { return }
                    if !(await self.aiGenerateBack()), self.showEpoch == epoch {
                        self.app.notes.dismissAiGenerate(aiGen.request)
                    }
                }
            } else if activeEditor == Self.aiGenerateEditorId {
                notes.dismissAiGenerate(aiGen.request)
            }
            return
        }
        // PowerPoint 导入窗口开着：优先关导入窗口（导入中时中止并清理），不离开笔记、也不走 WebView 的后退。
        if let pptx = notes.state.pptxImport {
            if pptx.shown {
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if !(await self.pptxImportBack()) {
                        self.app.notes.dismissPptxImport(pptx.request)
                    }
                }
            } else if activeEditor == Self.pptxImportEditorId {
                notes.dismissPptxImport(pptx.request)
            }
            return
        }
        // 页面内查找开着：先关掉查找栏，不直接离开笔记。
        if notes.state.find != nil {
            notes.closeFind()
            return
        }
        guard let webView else {
            notes.closeNote()
            return
        }
        if webView.canGoBack, webView.backForwardList.backList.count > historyFloor {
            webView.goBack()
            return
        }
        let onBackDrag = onBackDrag
        webView.evaluateJavaScript(NoteEmbedScripts.closeTopDialog) { result, _ in
            if (result as? Bool) == true {
                // 关掉的是网页的面板，页面还开着：跟手拖出去的编辑页放回来。
                onBackDrag(.cancelled)
            } else {
                notes.closeNote()
            }
        }
    }

    /// 现在“返回”是不是直接离开页面（`goBack` 走到最后一步）：是的话边缘滑动跟手拖编辑页，
    /// 不是（放映中、向导等窗口开着、页面内查找开着、网页里有可后退的历史）就松手后直接处理。网页的 <dialog> 这里看不出来，松手后由 `goBack` 处理。
    var backLeavesPage: Bool {
        let state = app.notes.state
        if router.drawerOpen || state.presenting || UIAccessibility.isReduceMotionEnabled { return false }
        // 查找栏、向导、AI 生成、导入正要打开或开着：返回先处理它们。别的导航正在进行时“返回列表”会被忽略。
        if state.find != nil || state.slidesWizard != nil || state.aiGenerate != nil || state.pptxImport != nil { return false }
        if app.notes.isNavigating { return false }
        guard let webView, activeEditor != nil else { return false }
        return !(webView.canGoBack && webView.backForwardList.backList.count > historyFloor)
    }

    // MARK: - 链接

    private func isSameSite(_ url: URL) -> Bool {
        Self.sameOrigin(url, URL(string: app.config.baseURL))
    }

    private static func sameOrigin(_ url: URL, _ base: URL?) -> Bool {
        guard let base else { return false }
        return url.scheme?.lowercased() == base.scheme?.lowercased()
            && url.host?.lowercased() == base.host?.lowercased()
            && url.port == base.port
    }

    /// 主框架要去 `url`：留在 WebView 里（true），还是已经交给别处处理（false）。
    private func staysInWebView(_ url: URL) -> Bool {
        let target = url.absoluteString
        let baseUrl = app.config.baseURL
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "about" { return true }
        if ScreenshotHooks.isActive {
            // 应用商店截图时编辑器来自本机的网页服务。
            return (scheme == "http" || scheme == "https")
                && (isSameSite(url) || Self.sameOrigin(url, ScreenshotHooks.editorServer))
                && url.path.contains("/note-embed")
        }
        guard scheme == "http" || scheme == "https" else {
            // mailto:、tel: 之类交给系统；blob:、data:、javascript: 系统打不开，也不让它换掉编辑器。
            if !["blob", "data", "javascript", "file"].contains(scheme) { openExternally(url) }
            return false
        }
        // 本站的笔记文件由 App 带着 Cookie 下载（系统浏览器没有 App 的 Cookie，只会拿到 404）。
        if NoteFileLinks.isNoteFile(target, baseUrl: baseUrl) {
            NoteFileDownloader.download(target, app: app, anchor: webView)
            return false
        }
        if isSameSite(url), url.path.contains("/note-embed") { return true }
        // 本站的聊天链接（保存的回答里写的 /c/…?message=…）：在 App 里打开，不交给浏览器。
        if let link = ChatLink.parse(target, baseUrl: baseUrl) {
            router.openLink(link)
            return false
        }
        openExternally(url)
        return false
    }

    /// 交给系统（浏览器、邮件、电话…）。单独一个同步函数：在 async 的代理方法里直接调 `open` 会选到它的 async 版本。
    private func openExternally(_ url: URL) {
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    /// 弹出网页的提示框。弹不出来（没有窗口、最上面的画面正在关 / 正在弹出）时马上按 `cancel` 回答；
    /// 弹出来了就记下来，离开编辑页时由 `teardown` 关掉并按 `cancel` 回答。
    private func show(_ alert: UIAlertController, cancel: @escaping () -> Void) {
        guard let presenter = NoteFileDownloader.topViewController(webView),
              presenter.viewIfLoaded?.window != nil,
              !presenter.isBeingDismissed, !presenter.isBeingPresented,
              self.webView != nil
        else {
            cancel()
            return
        }
        openDialog = (alert, cancel)
        presenter.present(alert, animated: true)
    }
}

/// 网页提示框的回答只给一次：按钮和 `teardown` 都可能来回答，后到的不再动续体。都在主线程上调用。
private final class DialogAnswer<Value> {
    private var continuation: CheckedContinuation<Value, Never>?

    init(_ continuation: CheckedContinuation<Value, Never>) {
        self.continuation = continuation
    }

    func resume(_ value: Value) {
        continuation?.resume(returning: value)
        continuation = nil
    }
}

/// `WKUserContentController` 强引用它，它弱引用真正的处理者。
@MainActor
private final class NoteScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: NoteEditorController?

    init(_ target: NoteEditorController) {
        self.target = target
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.receive(message)
    }
}

extension NoteEditorController {
    /// 网页发来的 JSON（`window.NoteFableNative.postMessage`）。只收主框架的。
    fileprivate func receive(_ message: WKScriptMessage) {
        guard message.name == Self.handlerName, message.frameInfo.isMainFrame, let json = message.body as? String else { return }
        bridge.postMessage(json)
    }
}

// MARK: - WKNavigationDelegate

extension NoteEditorController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        // 页面里的子框架（嵌入的视频等）照常加载。
        if let frame = navigationAction.targetFrame, !frame.isMainFrame { return .allow }
        guard let url = navigationAction.request.url else { return .cancel }
        return staysInWebView(url) ? .allow : .cancel
    }

    /// 网页按下载处理的响应（Content-Disposition: attachment，或 WebView 显示不了的类型）：本站的笔记文件由 App 下载，其它交给系统。
    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard navigationResponse.isForMainFrame, let url = navigationResponse.response.url else { return .allow }
        // 服务器回了错误页（5xx 等）：和加载失败一样处理（错误页照常显示）。
        if let status = (navigationResponse.response as? HTTPURLResponse)?.statusCode, status >= 400 {
            Task { @MainActor [weak self] in self?.mainFrameLoadFailed() }
        }
        let disposition = (navigationResponse.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition") ?? ""
        let attachment = disposition.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("attachment")
        guard attachment || !navigationResponse.canShowMIMEType else { return .allow }
        if NoteFileLinks.isNoteFile(url.absoluteString, baseUrl: app.config.baseURL) {
            NoteFileDownloader.download(url.absoluteString, app: app, anchor: webView)
        } else if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            openExternally(url)
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        loadFailed = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        noteEmbedWarmupLog("didFinish parked=\(isParked)")
        // 预热或导航途中可能刚切换过第三方 AI 同意状态，加载完成后重新同步 Cookie 与桥状态。
        syncAiConsent(app.aiConsent.granted)
    }

    /// 停靠在后台期间被摘离窗口的 WKWebView 若被 Jetsam 静默终止，回前台后通过一次轻量 JS 探活及时发现并走统一销毁/防循环再预热路径。
    func probeLivenessIfParked() async -> Bool {
        guard isParked, isLoaded, let target = webView else { return true }
        return await withCheckedContinuation { (done: CheckedContinuation<Bool, Never>) in
            target.evaluateJavaScript("1") { [weak self, weak target] _, error in
                guard let self, let target, self.webView === target, self.isParked else {
                    done.resume(returning: true)
                    return
                }
                done.resume(returning: !Self.isWebContentProcessTerminated(error))
            }
        }
    }

    /// 网页没加载成（没有网络等）。
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        mainFrameLoadFailed(after: error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        mainFrameLoadFailed(after: error)
    }

    /// 停着（预热）的时候：丢掉这个 WKWebView（不触发自动再预热，避免离线死循环），下次预热或打开页面时重新加载。
    /// 开着页面或向导时留在原地，只记下来，离开时不再留着它（park）。被新的加载取代而取消的（NSURLErrorCancelled）不算失败。
    private func mainFrameLoadFailed(after error: Error? = nil) {
        if let error, (error as NSError).code == NSURLErrorCancelled { return }
        if activeEditor == nil { onLoadFailedWhileParked() } else { loadFailed = true }
    }

    /// 网页进程被系统杀掉或崩溃：正在看笔记时作废未完成的保存和导出并重载；停靠中时销毁并按 5 分钟防崩溃循环保护决定是否自动再预热。
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard self.webView === webView else { return }
        guard let editor = activeEditor else {
            onParkedProcessTerminated()
            return
        }
        slidesWizardVisible = false
        slidesWizardBusy = false
        aiGenerateVisible = false
        aiGenerateBusy = false
        pptxImportVisible = false
        // 新的网页进程里没有在做的幻灯片（加载后也会发空的）。
        app.notes.onSlidesJobs([])
        // 编辑器没了：编辑栏收起、解除块拖动状态，重新读好后由网页再报。
        app.notes.resetEditBar()
        app.notes.blockDragEnded()
        if editor == Self.slidesWizardEditorId {
            isLoaded = false
            showEpoch += 1
            openTask?.cancel()
            openTask = nil
            bridge.release(self)
            bridge.attach(self)
            openedPageIds = []
            loadWizard()
            onProcessRestarted()
            return
        }
        if editor == Self.aiGenerateEditorId {
            isLoaded = false
            showEpoch += 1
            openTask?.cancel()
            openTask = nil
            bridge.release(self)
            bridge.attach(self)
            openedPageIds = []
            loadAiGenerate()
            onProcessRestarted()
            return
        }
        if editor == Self.pptxImportEditorId {
            isLoaded = false
            showEpoch += 1
            openTask?.cancel()
            openTask = nil
            bridge.release(self)
            bridge.attach(self)
            openedPageIds = []
            loadPptxImport()
            onProcessRestarted()
            return
        }
        if editor == Self.proposalPreviewEditorId {
            // 借给提案预览时网页进程没了：不在这里重新加载，预览弹层看到 generation 变了改用独立的 WebView，离开时把它丢掉。
            isLoaded = false
            loadedIdentity = nil
            showEpoch += 1
            openTask?.cancel()
            openTask = nil
            bridge.release(self)
            bridge.attach(self)
            openedPageIds = []
            onProcessRestarted()
            return
        }
        // 拼了一半的导出文件不会再来了（新网页不知道它）：作废，不留下打开着的临时文件。
        app.notes.cancelExportTransfer(editor: editor)
        // 放映中的网页没了：先结束放映，重新加载失败也不会困在横屏全屏里。
        app.notes.presentationEnded()
        crashedEditor = editor
        isLoaded = false
        showEpoch += 1
        openTask?.cancel()
        openTask = nil
        bridge.release(self)
        bridge.attach(self)
        let pageId = (app.notes.state.open?.editor == editor ? app.notes.state.open?.id : nil) ?? currentPageId ?? editor
        awaitingPageId = pageId
        // 新的网页进程从头加载：之前缓存的页面都没了，只剩这一篇。
        openedPageIds = [pageId]
        loadPage(pageId: pageId, reveal: nil)
        onProcessRestarted()
    }
}

// MARK: - WKUIDelegate

extension NoteEditorController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
    ) {
        // Only the current first-party editor may dictate. Do not trust its subframes or a parked editor.
        guard type == .microphone, frame.isMainFrame, webView === self.webView,
              activeEditor != nil, identityCurrent(), app.aiConsent.granted,
              let url = frame.request.url, url.path.contains("/note-embed"), isSameSite(url), staysInWebView(url),
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
              origin.protocol.lowercased() == scheme, origin.host.lowercased() == url.host?.lowercased()
        else { decisionHandler(.deny); return }
        let defaultPort = scheme == "https" ? 443 : 80
        let port = origin.port == 0 ? defaultPort : origin.port
        decisionHandler(port == (url.port ?? defaultPort) ? .grant : .deny)
    }

    /// 不开新窗口（Android setSupportMultipleWindows(false)）：`window.open` / target=_blank 的地址按同一套规则处理。
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url, staysInWebView(url) {
            webView.load(navigationAction.request)
        }
        return nil
    }

    // 网页的 alert / confirm / prompt（冲突时“放弃草稿并读取最新版本？”用的是 window.confirm）：用系统的提示框。
    // 弹不出来（没有窗口）或离开编辑页时按“取消”回答。

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            let answer = DialogAnswer(done)
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: L("done"), style: .default) { _ in answer.resume(()) })
            show(alert) { answer.resume(()) }
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            let answer = DialogAnswer(continuation)
            let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: L("cancel"), style: .cancel) { _ in answer.resume(false) })
            alert.addAction(UIAlertAction(title: L("done"), style: .default) { _ in answer.resume(true) })
            show(alert) { answer.resume(false) }
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo
    ) async -> String? {
        await withCheckedContinuation { (continuation: CheckedContinuation<String?, Never>) in
            let answer = DialogAnswer(continuation)
            let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
            alert.addTextField { field in field.text = defaultText }
            alert.addAction(UIAlertAction(title: L("cancel"), style: .cancel) { _ in answer.resume(nil) })
            alert.addAction(UIAlertAction(title: L("done"), style: .default) { [weak alert] _ in
                answer.resume(alert?.textFields?.first?.text ?? "")
            })
            show(alert) { answer.resume(nil) }
        }
    }
}
