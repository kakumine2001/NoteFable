#if DEBUG
import Foundation
import UIKit

/// Debug 截图启动器：解析 `-NFFixtures` 等启动参数，构造完全离线的 [AppEnvironment]，
/// 驱动导航到达目标场景并在画面稳定后向 stderr 输出一行 `NF_FIXTURE_READY`。
@MainActor
final class FixtureLaunch {
    private static let suiteName = "com.kakumine.notefable.fixtures"
    private static let editorScenes: Set<ScreenshotScene> = [
        .editor, .editorEditBar, .editorInsert, .editorTurnInto, .editorScrolled, .editorLocked, .editorWhiteboard, .editorSlides, .storeMindmap, .storeSlides,
    ]
    /// 应用商店截图里打开真实网页编辑器的场景（-NFEditorServer）：冷的 WebView 要读网页和画布，给更长的时限。
    private static let webEditorScenes: Set<ScreenshotScene> = [.storeMindmap, .storeSlides]
    private(set) static var current: FixtureLaunch?

    let scenes: [ScreenshotScene]
    let ackDirectory: URL?
    let account: FixtureCatalog.Account
    let appLanguage: String?
    let searchQuery: String
    let forceSolidChrome: Bool
    /// 应用商店截图的数据（-NFFixtureStory store）和真实编辑器所在的本机网页服务。
    let story: FixtureCatalog.Story
    let editorServer: URL?
    let editorCookie: String?
    /// chat-find-narrow 的时间线（键盘升降、打开查找、1 / 5000 / 4999 逐次定位），写进 `NF_FIXTURE_METRIC`。
    private var narrowTrace = FixtureTrace()
    /// chat-find-narrow 1 / 5000 / 4999 每一步的耗时、主线程停顿与定位结果，写进 `NF_FIXTURE_METRIC`。
    private var narrowStages: [String] = []
    private var sampleImageURL: URL?
    private var sampleImageSize = 0
    private var samplePdfURL: URL?
    private let samplePdfSize = 131_072
    private var sampleCsvURL: URL?
    private let sampleCsvSize = 43_008
    /// 离线传输层：`projects-overview-empty` 场景临时把项目列表变空，`projects-overview-failed` 临时让它读不到。
    private var transport: FixtureTransport?

    var scene: ScreenshotScene { scenes[0] }

    private init(
        scenes: [ScreenshotScene],
        ackDirectory: URL?,
        account: FixtureCatalog.Account,
        appLanguage: String?,
        searchQuery: String,
        forceSolidChrome: Bool,
        story: FixtureCatalog.Story,
        editorServer: URL?,
        editorCookie: String?
    ) {
        self.scenes = scenes
        self.ackDirectory = ackDirectory
        self.account = account
        self.appLanguage = appLanguage
        self.searchQuery = searchQuery
        self.forceSolidChrome = forceSolidChrome
        self.story = story
        self.editorServer = editorServer
        self.editorCookie = editorCookie
    }

    static func fromProcess() -> FixtureLaunch? {
        let args = UserDefaults.standard
        guard args.bool(forKey: "NFFixtures") else { return nil }
        let rawBatch = args.string(forKey: "NFFixtureBatch")?
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .compactMap(ScreenshotScene.init(rawValue:)) ?? []
        let singleScene = args.string(forKey: "NFFixtureScene").flatMap(ScreenshotScene.init(rawValue:)) ?? .chatEmpty
        let scenes = rawBatch.isEmpty ? [singleScene] : rawBatch
        let rawAckDir = args.string(forKey: "NFFixtureAckDir")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let ackDirectory = (rawAckDir?.isEmpty == false) ? URL(fileURLWithPath: rawAckDir!, isDirectory: true) : nil
        let guestScenes: Set<ScreenshotScene> = [.signIn, .drawerGuest]
        let defaultAccount: FixtureCatalog.Account = (!scenes.isEmpty && scenes.allSatisfy(guestScenes.contains)) ? .guest : .signedIn
        let account = args.string(forKey: "NFFixtureAccount").flatMap(FixtureCatalog.Account.init(rawValue:)) ?? defaultAccount
        let rawLang = args.string(forKey: "NFFixtureAppLanguage")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let appLanguage = (rawLang?.isEmpty == false) ? rawLang : nil
        let rawQuery = args.string(forKey: "NFFixtureSearch")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let searchQuery = (rawQuery?.isEmpty == false) ? rawQuery! : "kyoto"
        let forceSolid = args.bool(forKey: "NFForceSolidChrome")
        let story = args.string(forKey: "NFFixtureStory").flatMap(FixtureCatalog.Story.init(rawValue:)) ?? .standard
        // 编辑器服务只认本机地址（带着截图用的 Cookie 打开）。
        let editorServer = args.string(forKey: "NFEditorServer")
            .flatMap { URL(string: $0) }
            .flatMap { url in url.host == "localhost" || url.host == "127.0.0.1" ? url : nil }
        let editorCookie = args.string(forKey: "NFEditorCookie")

        let launch = FixtureLaunch(
            scenes: scenes,
            ackDirectory: ackDirectory,
            account: account,
            appLanguage: appLanguage,
            searchQuery: searchQuery,
            forceSolidChrome: forceSolid,
            story: story,
            editorServer: editorServer,
            editorCookie: editorCookie
        )
        current = launch
        return launch
    }

    func makeEnvironment() -> AppEnvironment {
        ScreenshotHooks.configure(
            scene: scenes[0], searchQuery: searchQuery, forceSolidChrome: forceSolidChrome,
            editorServer: editorServer, editorCookie: editorCookie
        )

        let defaults = UserDefaults(suiteName: Self.suiteName) ?? .standard
        defaults.removePersistentDomain(forName: Self.suiteName)
        // 截图与 UI 测试只有在场景要求时才展示首次使用弹窗。
        defaults.set(true, forKey: AiConsentDefaults.defaultsKey)
        defaults.set(true, forKey: OnboardingDefaults.defaultsKey)
        if let appLanguage {
            // 必须在构造 AppEnvironment（及其 LanguageController）之前写入，保持首帧即目标语言。
            defaults.set(appLanguage, forKey: "notefable.language")
        }

        let dataDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("NoteFableFixtures", isDirectory: true)
        try? FileManager.default.removeItem(at: dataDirectory)
        try? FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true)

        let sampleImage = Self.renderSampleImage()
        let imageURL = dataDirectory.appendingPathComponent("route-sketch.png")
        do {
            try sampleImage.write(to: imageURL, options: .atomic)
            sampleImageURL = imageURL
            sampleImageSize = sampleImage.count
        } catch {
            Self.writeStderr("NF_FIXTURE_IMAGE_WRITE_FAILED \(error.localizedDescription)\n")
        }
        let pdfURL = dataDirectory.appendingPathComponent("Export repro.pdf")
        if let pdfData = "%PDF-1.4\n%%EOF\n".data(using: .utf8) {
            do {
                try pdfData.write(to: pdfURL, options: .atomic)
                samplePdfURL = pdfURL
            } catch {
                Self.writeStderr("NF_FIXTURE_PDF_WRITE_FAILED \(error.localizedDescription)\n")
            }
        }
        let csvURL = dataDirectory.appendingPathComponent("Q4_metrics_summary_2026.csv")
        if let csvData = "month,revenue\n2026-10,124000\n".data(using: .utf8) {
            do {
                try csvData.write(to: csvURL, options: .atomic)
                sampleCsvURL = csvURL
            } catch {
                Self.writeStderr("NF_FIXTURE_CSV_WRITE_FAILED \(error.localizedDescription)\n")
            }
        }

        let modelsData = AppEnvironment.resourceData("models", "json", in: .main)
        let kindsData = AppEnvironment.resourceData("page-kinds", "json", in: .main)
        let catalog = FixtureCatalog(
            account: account,
            now: Date(),
            models: modelsData,
            kinds: kindsData,
            image: sampleImage,
            streamHoldsOpen: scenes.contains(.chatStreaming),
            appLanguage: appLanguage,
            story: story
        )
        let transport = FixtureTransport(catalog: catalog) { miss in
            Self.writeStderr("NF_FIXTURE_MISS \(miss)\n")
        }
        self.transport = transport

        let bundleConfig = AppConfig()
        let config = AppConfig(
            baseURL: FixtureMode.baseURL,
            siteURL: FixtureMode.siteURL,
            googleIOSClientId: "fixture-ios-client",
            appVersion: bundleConfig.appVersion,
            buildNumber: bundleConfig.buildNumber
        )
        return AppEnvironment(
            config: config,
            resources: .main,
            defaults: defaults,
            dataDirectory: dataDirectory,
            transport: transport,
            // 假数据不进磁盘缓存（截图、UI 测试）。
            persistData: false
        )
    }

    func apply(app: AppEnvironment, router: AppRouter) async {
        let baseDeadline = Date().addingTimeInterval(30)
        let baseReady = await poll(until: baseDeadline) {
            app.account.state.loaded
                && !app.chat.state.sessionsLoading
                && !app.chat.state.models.isEmpty
                && (!router.isSidebarVisible || app.notes.state.loaded)
        }
        if baseReady {
            // 让 SwiftUI 先把初始账号加载触发的 `.onChange(of: signedIn)` 冲刷完，
            // 避免冷启动单场景 `settings` / `settings-plan` 刚打开就被 `AccountOverlaysModifier` 立刻关掉。
            try? await Task.sleep(for: .milliseconds(150))
        }

        FixtureStallMonitor.shared.start()
        for (idx, target) in scenes.enumerated() {
            // 每个场景的分段耗时（收尾上一个场景、准备、等画面落定）和主线程卡顿，READY 前写一行 `NF_FIXTURE_TIMING`。
            FixtureStallMonitor.shared.begin(scene: target.rawValue)
            if idx > 0 {
                await resetBefore(target: target, previous: scenes[idx - 1], app: app, router: router)
                ScreenshotHooks.setScene(target)
            }
            let resetDone = FixtureStallMonitor.shared.elapsed()

            let usesEditor = Self.editorScenes.contains(target)
            let sceneDeadline = Date().addingTimeInterval(Self.webEditorScenes.contains(target) ? 90 : (usesEditor ? 45 : 30))
            var sceneReady = baseReady
            if baseReady {
                sceneReady = await prepareScene(
                    target,
                    previous: idx > 0 ? scenes[idx - 1] : nil,
                    app: app,
                    router: router,
                    deadline: sceneDeadline
                )
            }

            let prepareDone = FixtureStallMonitor.shared.elapsed()
            // 等动画、图片解码与 WKWebView 首帧绘制落下。
            let settleMs = (target == .chatKeyboard || target == .chatFind || target == .chatFindNarrow) ? 800 : (usesEditor ? 700 : 500)
            try? await Task.sleep(for: .milliseconds(settleMs))
            let idxPart = (ackDirectory != nil) ? " idx=\(idx)" : ""
            if target == .chatFindNarrow {
                // 准备好到真正截图还要等 800ms。此时键盘、位置或标记已变也要让本场景失败。
                let final = narrowConditions(
                    router: router,
                    tick: narrowTrace.expectedTick,
                    targetPosition: "\(FixtureFindStage.last)/\(ChatFind.maxMatches)"
                )
                if sceneReady {
                    narrowTrace.sample(final)
                    sceneReady = final.all && !Task.isCancelled
                    if !sceneReady { narrowTrace.stable = 0 }
                }
                Self.writeStderr(findBarMetricLine(router: router, final: final))
            }
            let settleDone = FixtureStallMonitor.shared.elapsed()
            Self.writeStderr(String(
                format: "NF_FIXTURE_TIMING%@ scene=%@ ready=%@ reset=%.1f prepare=%.1f settle=%.1f %@ cost=%@\n",
                idxPart, target.rawValue, sceneReady ? "true" : "false",
                resetDone, prepareDone - resetDone, settleDone - prepareDone,
                FixtureStallMonitor.shared.summary(), ScreenshotHooks.costSummary
            ))
            let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
            let increaseContrast = UIAccessibility.isDarkerSystemColorsEnabled
            let keyboard = KeyboardObserver.shared.top.isFinite ? "up" : "down"
            // 浮动外观走的是哪条路（native / material / solid）：和界面上的玻璃组件用同一个判断，脚本按系统版本和变体核对。
            let glass = NFChromePath.resolve(reduceTransparency: reduceTransparency, forceSolid: forceSolidChrome)
            let line = "NF_FIXTURE_READY\(idxPart) scene=\(target.rawValue) reduceTransparency=\(reduceTransparency) forcedSolid=\(forceSolidChrome) rtl=\(app.language.isRightToLeft) locale=\(app.language.uiLocale) glass=\(glass.rawValue) keyboard=\(keyboard) increaseContrast=\(increaseContrast) timeout=\(!sceneReady)\n"
            Self.writeStderr(line)

            if let ackDir = ackDirectory {
                let keepGoing = await waitForAck(idx: idx, in: ackDir)
                if !keepGoing { return }
            }
        }
    }

    private func resetBefore(
        target: ScreenshotScene,
        previous: ScreenshotScene,
        app: AppEnvironment,
        router: AppRouter
    ) async {
        if previous == .chatProjectDraft {
            app.chat.updateDraft("")
            app.sidebar.closeProjectSurface()
        }
        if previous == .chatComposer || previous == .chatRejected {
            app.chat.setAttachedPages([])
            if let sampleImageURL {
                app.chat.removeFile(sampleImageURL.absoluteString)
            }
            if let samplePdfURL {
                app.chat.removeFile(samplePdfURL.absoluteString)
            }
            if let sampleCsvURL {
                app.chat.removeFile(sampleCsvURL.absoluteString)
            }
            app.chat.updateDraft("")
        }
        if previous == .chatKeyboard {
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            app.chat.clearQuote()
            app.chat.updateDraft("")
            _ = await poll(until: Date().addingTimeInterval(2)) {
                !KeyboardObserver.shared.top.isFinite
            }
        }
        if previous == .chatFind || previous == .chatFindNarrow {
            router.chatFind.close()
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            _ = await poll(until: Date().addingTimeInterval(2)) {
                !KeyboardObserver.shared.top.isFinite
            }
        }
        if previous == .editorEditBar || previous == .editorInsert || previous == .editorTurnInto {
            // 替身页不会自己收回编辑状态：这里收起编辑栏，免得带到后面的编辑页场景。
            app.notes.resetEditBar()
            _ = await poll(until: Date().addingTimeInterval(2)) { !app.notes.state.editBar.isShown }
        }
        if previous == .editorScrolled && target == .editor {
            app.notes.closeNote()
            _ = await poll(until: Date().addingTimeInterval(5)) { app.notes.state.open == nil }
        }
        if previous == .chatImageGenerating {
            transport?.setImagePending(false)
            app.chat.stop()
            app.chat.setImageMode(false)
        }
        if previous == .chatRegenerate {
            // 它的回答一直开着：停掉，免得带到后面的场景。固定回应不会自己结束流，等停止键的时限到了取消。
            app.chat.stop()
            _ = await poll(until: Date().addingTimeInterval(12)) { !app.chat.state.sending }
        }
        if previous == .toast {
            // 长提示条要 3.5 秒才自己收起：马上收掉，免得留到下一个场景。
            ToastCenter.shared.hide()
        }
        let overlayScenes: Set<ScreenshotScene> = [
            .modelSheet, .chatSourcesSheet, .chatQuickPhotos, .emojiPicker, .toast, .settingsPage, .storeModels, .projectKnowledge, .editorInsert, .editorTurnInto,
        ]
        if overlayScenes.contains(previous) {
            ScreenshotHooks.dismissOverlays()
            try? await Task.sleep(for: .milliseconds(450))
        }
        if previous == .chatScrolled {
            // 离开长回答，后面的菜单、抽屉和输入栏场景仍从京都聊天底部开始。
            app.chat.newChat()
            try? await Task.sleep(for: .milliseconds(250))
            app.chat.openSession(FixtureCatalog.IDs.kyotoSession)
            let repinDeadline = Date().addingTimeInterval(5)
            _ = await poll(until: repinDeadline) {
                app.chat.state.activeSessionId == FixtureCatalog.IDs.kyotoSession
                    && !app.chat.state.messagesLoading
                    && !app.chat.state.messages.isEmpty
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        if router.drawerOpen {
            router.dismissDrawer()
            try? await Task.sleep(for: .milliseconds(350))
        }
        if router.sidebarDocked && !router.dockedSidebarVisible && target != .sidebarCollapsed {
            router.openSidebar()
            try? await Task.sleep(for: .milliseconds(350))
        }
        if app.onboarding.isPresented {
            app.onboarding.dismiss()
            try? await Task.sleep(for: .milliseconds(450))
        }
        if router.settingsOpen {
            router.settingsOpen = false
            try? await Task.sleep(for: .milliseconds(350))
        }
        if router.signInOpen {
            router.signInOpen = false
            try? await Task.sleep(for: .milliseconds(350))
        }
        if router.viewingImage != nil {
            router.closeImageViewer()
            try? await Task.sleep(for: .milliseconds(300))
        }
        let targetUsesNotes = target == .workspace || target == .workspaceDrawer || target == .workspaceScrolled || target == .storeWorkspace
            || Self.editorScenes.contains(target)
        let targetUsesSearch = (target == .search || target == .searchScrolled)
        if app.sidebar.state.surface != nil && target != .projectsOverview && target != .projectsOverviewEmpty
            && target != .projectsOverviewFailed && target != .projectHub && target != .projectKnowledge
        {
            app.sidebar.closeProjectSurface()
        }
        if previous == .projectsOverviewEmpty || previous == .projectsOverviewFailed {
            // 空项目 / 读失败只给这一个场景：还原项目列表，后面的抽屉、项目主页等照常有项目。
            transport?.setProjectsHidden(false)
            transport?.setProjectsFailing(false)
            app.sidebar.refreshProjects()
            _ = await poll(until: Date().addingTimeInterval(5)) {
                !app.sidebar.state.projectsLoading && !app.sidebar.state.projects.isEmpty
            }
        }
        if !targetUsesNotes && !targetUsesSearch && router.selectedTab != .chat {
            router.selectTab(.chat)
            let leaveDeadline = Date().addingTimeInterval(5)
            _ = await poll(until: leaveDeadline) {
                app.notes.state.workspace == .chat && app.notes.state.open == nil && router.selectedTab == .chat
            }
        }
    }

    private func prepareScene(
        _ target: ScreenshotScene,
        previous: ScreenshotScene?,
        app: AppEnvironment,
        router: AppRouter,
        deadline: Date
    ) async -> Bool {
        switch target {
        case .onboarding:
            router.selectTab(.chat)
            app.chat.newChat()
            app.onboarding.openManually()
            return await poll(until: deadline) {
                app.onboarding.isPresented && ScreenshotHooks.isReady(.onboarding)
            }

        case .chatEmpty:
            router.selectTab(.chat)
            if app.chat.state.activeSessionId != nil {
                app.chat.newChat()
            }
            return router.selectedTab == .chat && app.chat.state.activeSessionId == nil && app.chat.state.messages.isEmpty

        case .chat, .chatVoice:
            router.selectTab(.chat)
            app.chat.openSession(FixtureCatalog.IDs.kyotoSession)
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.kyotoSession
                    && !app.chat.state.messagesLoading
                    && !app.chat.state.messages.isEmpty
            }

        case .chatImageGenerating:
            router.selectTab(.chat)
            app.chat.newChat()
            transport?.setImagePending(true)
            app.chat.setImageMode(true)
            app.chat.send("Illustrate a lighthouse by the sea at sunset.")
            return await poll(until: deadline) {
                app.chat.state.messages.contains { $0.generatingImage }
            }

        case .chatImage:
            router.selectTab(.chat)
            app.chat.openSession(FixtureCatalog.IDs.imageSession)
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.imageSession
                    && !app.chat.state.messagesLoading
                    && app.chat.state.messages.contains { !$0.images.isEmpty }
            }

        case .chatImageViewer:
            router.selectTab(.chat)
            app.chat.openSession(FixtureCatalog.IDs.imageSession)
            let loaded = await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.imageSession
                    && !app.chat.state.messagesLoading
                    && app.chat.state.messages.contains { !$0.images.isEmpty }
            }
            guard loaded,
                  let image = app.chat.state.messages.first(where: { !$0.images.isEmpty })?.images.first
            else { return false }
            router.openImageViewer(
                ViewerImage(
                    id: image.id,
                    dataUrl: image.dataUrl,
                    mimeType: image.mimeType,
                    alt: L("generated_image")
                )
            )
            try? await Task.sleep(for: .milliseconds(600))
            return router.viewingImage != nil

        case .chatSources:
            return await openChat(FixtureCatalog.IDs.sourcesSession, app: app, router: router, deadline: deadline)

        case .chatSourcesSheet:
            guard await openChat(FixtureCatalog.IDs.sourcesSession, app: app, router: router, deadline: deadline) else {
                return false
            }
            return await awaitHook(.chatSourcesSheet, deadline: deadline) {
                chatShown(FixtureCatalog.IDs.sourcesSession, app: app, router: router)
            }

        case .chatStreaming:
            router.selectTab(.chat)
            app.chat.newChat()
            app.chat.send(FixtureCatalog.Prompts.streaming)
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.sending
                    && app.chat.state.messages.contains {
                        $0.role == .assistant && !$0.content.isEmpty
                    }
            }

        case .chatProjectDraft, .chatProjectSent:
            let id = FixtureCatalog.IDs.appProject
            router.openProjectHub(id)
            guard await poll(until: deadline, condition: {
                app.sidebar.state.projects.contains { $0.id == id } && app.sidebar.state.surface == .hub(projectId: id, focusTick: 0)
            }) else { return false }
            app.chat.updateDraft(FixtureCatalog.Prompts.projectNote)
            if target == .chatProjectDraft {
                return app.chat.state.activeSessionId == nil && !app.chat.state.sessions.contains { $0.id == FixtureCatalog.IDs.liveSession }
            }
            app.sidebar.newChatInProject(id)
            app.sidebar.closeProjectSurface()
            app.chat.send(app.chat.draft)
            return await poll(until: deadline) {
                app.chat.state.activeSessionId == FixtureCatalog.IDs.liveSession && !app.chat.state.sending
                    && app.chat.state.sessions.contains { $0.id == FixtureCatalog.IDs.liveSession && $0.projectId == id }
                    && app.chat.state.messages.last?.role == .assistant
            }

        case .chatRejected:
            guard await openKyoto(app: app, router: router, deadline: deadline), let sampleImageURL,
                  let page = FixtureCatalog.editorPages[FixtureCatalog.IDs.tripPage] else { return false }
            app.chat.setAttachedPages([ChatProjectNote(id: FixtureCatalog.IDs.tripPage, title: page.title, icon: page.icon, kind: page.kind)])
            app.chat.addFiles([LocalFile(uri: sampleImageURL.absoluteString, name: sampleImageURL.lastPathComponent, mimeType: "image/png", size: sampleImageSize)])
            guard await poll(until: deadline, condition: { !app.chat.state.uploadsPending && !app.chat.state.uploadFailed }) else { return false }
            app.chat.updateDraft(FixtureCatalog.Prompts.rejected)
            app.chat.send(app.chat.draft)
            return await poll(until: deadline) {
                !app.chat.state.sending && app.chat.draft == FixtureCatalog.Prompts.rejected
                    && app.chat.state.notice == .failed(detail: "Failed to send message.")
                    && app.chat.state.files.count == 1 && app.chat.state.attachedPages.count == 1 && !app.chat.state.uploadsPending
            }

        case .chatComposer:
            guard await openKyoto(app: app, router: router, deadline: deadline),
                  let sampleImageURL,
                  let page = FixtureCatalog.editorPages[FixtureCatalog.IDs.glassPage]
            else { return false }
            app.chat.setAttachedPages([
                ChatProjectNote(id: FixtureCatalog.IDs.glassPage, title: page.title, icon: page.icon, kind: page.kind),
            ])
            var files = [
                LocalFile(uri: sampleImageURL.absoluteString, name: sampleImageURL.lastPathComponent, mimeType: "image/png", size: sampleImageSize),
            ]
            if let samplePdfURL {
                files.append(LocalFile(uri: samplePdfURL.absoluteString, name: samplePdfURL.lastPathComponent, mimeType: "application/pdf", size: samplePdfSize))
            }
            if let sampleCsvURL {
                files.append(LocalFile(uri: sampleCsvURL.absoluteString, name: sampleCsvURL.lastPathComponent, mimeType: "text/csv", size: sampleCsvSize))
            }
            app.chat.addFiles(files)
            app.chat.updateDraft("Check the walking route against this sketch.\nKeep Day 2 flexible in case it rains.")
            return await poll(until: deadline) {
                app.chat.state.files.count == files.count
                    && app.chat.state.attachedPages.count == 1
                    && !app.chat.state.uploadsPending
            }

        case .chatQuickPhotos:
            guard await openKyoto(app: app, router: router, deadline: deadline) else { return false }
            return await awaitHook(.chatQuickPhotos, deadline: deadline) {
                kyotoShown(app: app, router: router)
            }

        case .chatKeyboard:
            guard await openKyoto(app: app, router: router, deadline: deadline) else { return false }
            // 走产品里的引用聚焦路径；无软键盘的模拟器仍拍照，由脚本按 READY 标记报告。
            app.chat.setQuote("Keep water and small coins for shrine entry gates along the Philosopher's Path.")
            _ = await poll(until: min(deadline, Date().addingTimeInterval(4))) {
                KeyboardObserver.shared.top.isFinite
            }
            return app.chat.state.quote != nil

        case .chatFind:
            // 走产品里的路径：京都聊天开着时点标签栏的搜索（AppRouter.tabBarTapped），再输入固定的检索词、跳到下一处。
            guard await openKyoto(app: app, router: router, deadline: deadline) else { return false }
            try? await Task.sleep(for: .milliseconds(400))
            router.tabBarTapped(.search)
            guard router.chatFind.isOpen, router.selectedTab == .chat else { return false }
            router.chatFind.setQuery(searchQuery, messages: app.chat.state.messages, systemText: app.systemText)
            if router.chatFind.state.count > 1 { router.chatFind.step(forward: true) }
            _ = await poll(until: min(deadline, Date().addingTimeInterval(4))) {
                KeyboardObserver.shared.top.isFinite
            }
            // 真正滚完、键盘升起后，现在那处（滚动方块背后的 UIView）停在可视区里才算准备好：
            // 只核对计数的话，画面停在底部、命中在屏幕外也会被当成通过（报 timeout，脚本当作失败）。
            let tick = router.chatFind.revealTick
            let shown = await poll(until: min(deadline, Date().addingTimeInterval(6))) {
                ScreenshotHooks.chatFindVisibleTick == tick
            }
            return shown && router.chatFind.isOpen && router.chatFind.state.count > 0

        case .chatFindNarrow:
            // 320pt 的窗口（`ScreenshotHooks.windowWidthOverride`）里打开长步数记录，同样从标签栏的搜索进查找；
            // 等查找栏挂上、键盘弹起后，逐次验证 1/5000 → 5000/5000 → 4999/5000 三步：每一步都等那一处真正滚到可视区
            // 且连续 6 次轮询（约 0.3 秒）保持稳定，再分别记下同步耗时、端到端耗时、本步主线程停顿和实测位置，最终保留键盘与 4999/5000。
            narrowTrace = FixtureTrace()
            narrowStages = []
            guard await openChat(FixtureCatalog.IDs.findSession, app: app, router: router, deadline: deadline) else {
                narrowTrace.mark("chat-missing")
                return false
            }
            narrowTrace.mark("chat")
            try? await Task.sleep(for: .milliseconds(400))
            narrowTrace.mark("open")
            router.tabBarTapped(.search)
            guard router.chatFind.isOpen, router.selectedTab == .chat else {
                narrowTrace.mark("find-closed")
                return false
            }
            let keyboardUp = await poll(until: min(deadline, Date().addingTimeInterval(6))) {
                narrowTrace.sampleKeyboard(up: KeyboardObserver.shared.top.isFinite)
                return KeyboardObserver.shared.top.isFinite
            }
            guard keyboardUp else {
                narrowTrace.mark("keyboard-timeout")
                return false
            }
            return await FixtureFindStage.run(until: deadline) { target in
                await measureNarrowFindStage(target: target, router: router, deadline: deadline) {
                    if target == 1 {
                        router.chatFind.setQuery(
                            FixtureCatalog.Prompts.findStress, messages: app.chat.state.messages, systemText: app.systemText
                        )
                    } else {
                        router.chatFind.step(forward: false)
                    }
                }
            }

        case .chatStreamed:
            router.selectTab(.chat)
            app.chat.newChat()
            app.chat.send(FixtureCatalog.Prompts.streamed)
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && !app.chat.state.sending
                    && app.chat.state.messages.last.map { $0.role == .assistant && !$0.content.isEmpty } == true
            }

        case .chatRegenerate:
            // 很长的最后回答停在底部时重新生成：条数不变、内容一下子变短，新回答保持生成中。
            // 就绪只看状态；消息区有没有画出来看截图。
            router.selectTab(.chat)
            app.chat.openSession(FixtureCatalog.IDs.longSession)
            let opened = await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.longSession
                    && !app.chat.state.messagesLoading
                    && !app.chat.state.messages.isEmpty
            }
            // 等消息列表建好、停在底部。
            try? await Task.sleep(for: .milliseconds(800))
            guard opened, let answer = app.chat.state.messages.last else { return false }
            app.chat.regenerate(answer.id)
            let replaced = await poll(until: deadline) {
                app.chat.state.messages.last.map { $0.id != answer.id && !$0.content.isEmpty } == true
            }
            try? await Task.sleep(for: .milliseconds(1000))
            return replaced && app.chat.state.sending

        case .drawer, .drawerGuest:
            router.selectTab(.chat)
            if app.chat.state.activeSessionId != FixtureCatalog.IDs.kyotoSession || app.chat.state.messages.isEmpty {
                app.chat.openSession(FixtureCatalog.IDs.kyotoSession)
            }
            let chatLoaded = await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.kyotoSession
                    && !app.chat.state.messagesLoading
                    && !app.chat.state.messages.isEmpty
                    && (target != .drawerGuest || (app.account.state.configured && app.account.state.user == nil))
            }
            router.openSidebar()
            return chatLoaded && router.isSidebarVisible

        case .sidebarCollapsed:
            let shown = await openKyoto(app: app, router: router, deadline: deadline)
            router.closeSidebar()
            try? await Task.sleep(for: .milliseconds(350))
            return shown && !router.isSidebarVisible

        case .projectsOverview:
            if app.sidebar.state.projects.isEmpty {
                app.sidebar.refreshProjects()
            }
            router.openProjectsOverview()
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.sidebar.state.surface == .overview
                    && !app.sidebar.state.projects.isEmpty
            }

        case .projectsOverviewEmpty:
            transport?.setProjectsHidden(true)
            app.sidebar.refreshProjects()
            router.openProjectsOverview()
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.sidebar.state.surface == .overview
                    && app.sidebar.state.projectsLoaded
                    && !app.sidebar.state.projectsLoading
                    && app.sidebar.state.projects.isEmpty
            }

        case .projectsOverviewFailed:
            // 先有一份读到的列表，再让刷新失败：列表留着，上面出错误和重试。
            if app.sidebar.state.projects.isEmpty || !app.sidebar.state.projectsLoaded {
                app.sidebar.refreshProjects()
                _ = await poll(until: deadline) {
                    !app.sidebar.state.projectsLoading && !app.sidebar.state.projects.isEmpty
                }
            }
            transport?.setProjectsFailing(true)
            app.sidebar.refreshProjects()
            router.openProjectsOverview()
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.sidebar.state.surface == .overview
                    && app.sidebar.state.projectsFailed
                    && !app.sidebar.state.projectsLoading
                    && !app.sidebar.state.projects.isEmpty
            }

        case .projectHub, .projectKnowledge:
            if app.sidebar.state.projects.isEmpty {
                app.sidebar.refreshProjects()
            }
            let hasProject = await poll(until: deadline) {
                app.sidebar.state.projects.contains { $0.id == FixtureCatalog.IDs.appProject }
            }
            guard hasProject else { return false }
            router.openProjectHub(FixtureCatalog.IDs.appProject)
            return await awaitHook(target, deadline: deadline) {
                router.selectedTab == .chat
                    && app.sidebar.state.surface == .hub(projectId: FixtureCatalog.IDs.appProject, focusTick: 0)
            }

        case .workspace, .workspaceDrawer, .workspaceScrolled, .storeWorkspace:
            router.selectTab(.workspace)
            if app.notes.state.open != nil {
                app.notes.closeNote()
            }
            let shown = {
                router.selectedTab == .workspace
                    && app.notes.state.workspace == .notes
                    && app.notes.state.open == nil
                    && app.notes.state.loaded
                    && !app.notes.state.pages.isEmpty
                    && app.sidebar.state.projectsLoaded
            }
            if target == .workspaceDrawer {
                let loaded = await poll(until: deadline, condition: shown)
                router.openSidebar()
                return loaded && router.isSidebarVisible
            }
            if target == .workspaceScrolled {
                return await awaitHook(target, deadline: deadline, shown: shown)
            }
            return await poll(until: deadline, condition: shown)

        case .editor:
            return await openEditor(FixtureCatalog.IDs.tripPage, scene: target, app: app, router: router, deadline: deadline)

        case .editorEditBar, .editorInsert, .editorTurnInto:
            guard await openEditor(FixtureCatalog.IDs.tripPage, scene: target, app: app, router: router, deadline: deadline) else {
                return false
            }
            // 替身页没有真的编辑器：让它像网页一样报“正文里有光标”（editState），菜单内容由它回答（edit({action:"menus"})）。
            while Date() < deadline {
                if await NoteEditorController.screenshotController?.screenshotProbe(FixtureEditorPage.editBarProbe) == true { break }
                try? await Task.sleep(for: .milliseconds(100))
            }
            let barShown = { app.notes.state.editBar.context == .caret && app.notes.state.editMenus != nil }
            // editor-insert / editor-turninto：编辑栏出来后由 NoteEditBarHost 的钩子打开“＋”面板，面板排好了报告就绪。
            if target == .editorInsert || target == .editorTurnInto {
                return await awaitHook(target, deadline: deadline, shown: barShown)
            }
            return await poll(until: deadline, condition: barShown)

        case .editorScrolled:
            return await openEditor(FixtureCatalog.IDs.tripPage, scene: target, reveal: "fx-block-day2", app: app, router: router, deadline: deadline)

        case .editorLocked:
            return await openEditor(FixtureCatalog.IDs.glassPage, scene: target, app: app, router: router, deadline: deadline)

        case .editorWhiteboard:
            return await openEditor(FixtureCatalog.IDs.boardPage, scene: target, app: app, router: router, deadline: deadline)

        case .editorSlides:
            return await openEditor(FixtureCatalog.IDs.roadmapPage, scene: target, app: app, router: router, deadline: deadline)

        case .search:
            router.openSearch()
            return await poll(until: deadline) {
                router.selectedTab == .search && ScreenshotHooks.isReady(.search)
            }

        case .modelSheet:
            router.selectTab(.chat)
            if app.chat.state.activeSessionId != FixtureCatalog.IDs.kyotoSession || app.chat.state.messages.isEmpty {
                app.chat.openSession(FixtureCatalog.IDs.kyotoSession)
            }
            return await poll(until: deadline) {
                router.selectedTab == .chat
                    && app.chat.state.activeSessionId == FixtureCatalog.IDs.kyotoSession
                    && !app.chat.state.messages.isEmpty
                    && ScreenshotHooks.isReady(.modelSheet)
            }

        case .settings, .settingsPlan:
            router.openSettings(page: target == .settingsPlan ? .plan : nil)
            return await poll(until: deadline) {
                router.settingsOpen && app.account.state.user != nil
            }

        case .signIn:
            router.openSignIn()
            return await poll(until: deadline) {
                router.signInOpen && app.account.state.configured && app.account.state.user == nil
            }

        case .chatScrolled, .emojiPicker:
            // 用长回答验证输入栏下方的渐隐，确保 iPad 上也有几屏可滚的正文。
            let session = target == .chatScrolled ? FixtureCatalog.IDs.scrolledSession : FixtureCatalog.IDs.kyotoSession
            guard await openChat(session, app: app, router: router, deadline: deadline) else { return false }
            return await awaitHook(target, deadline: deadline) {
                chatShown(session, app: app, router: router)
            }

        case .toast:
            // 提示条完全由这里驱动：在京都聊天上显示一条已有文案的长提示条（3.5 秒），等它滑入。
            let shown = await openKyoto(app: app, router: router, deadline: deadline)
            Toast.show(L("export_file_saved"), long: true)
            try? await Task.sleep(for: .milliseconds(400))
            return shown && ToastCenter.shared.current != nil

        case .searchScrolled:
            // 先走 search 的准备：检索界面里的 search 钩子输入固定的检索词，结果出来后报告就绪。
            // 上一个场景就是 search 时结果已经在界面上，直接用（同样的词不会重新检索，search 钩子也不会再报告）；
            // 别的情况下结果也可能早就在了，所以只等一小段时间。
            // 再切回 search-scrolled：结果列表里的钩子把结果往上滚一段后报告就绪。
            let primed = previous == .search && router.selectedTab == .search
            if !primed {
                ScreenshotHooks.setScene(.search)
                router.openSearch()
                let searchGrace = min(deadline, Date().addingTimeInterval(10))
                _ = await poll(until: searchGrace) {
                    router.selectedTab == .search && ScreenshotHooks.isReady(.search)
                }
                ScreenshotHooks.setScene(.searchScrolled)
            }
            router.openSearch()
            return await awaitHook(.searchScrolled, deadline: deadline) {
                router.selectedTab == .search
            }

        case .settingsPage:
            // 和 settings 一样打开设置；设置界面里的钩子换到「通用」页、往上滚一段后报告就绪。
            router.openSettings()
            return await awaitHook(.settingsPage, deadline: deadline) {
                router.settingsOpen && app.account.state.user != nil
            }

        case .storeAnswer, .storeTable:
            // 应用商店截图的回答和表格从最上面看起（提问也在画面里）：消息列表里的钩子滚回顶部后报告就绪。
            let session = target == .storeAnswer
                ? FixtureStoreData.IDs.photosynthesisSession : FixtureStoreData.IDs.mitosisSession
            router.selectTab(.chat)
            app.chat.openSession(session)
            return await awaitHook(target, deadline: deadline) {
                chatShown(session, app: app, router: router)
            }

        case .storeModels:
            // 学习计划上打开模型抽屉（和 model-sheet 一样由聊天界面的钩子打开）。
            let session = FixtureStoreData.IDs.jlptSession
            let shown = await openChat(session, app: app, router: router, deadline: deadline)
            ScreenshotHooks.setScene(.modelSheet)
            let opened = await awaitHook(.modelSheet, deadline: deadline) {
                chatShown(session, app: app, router: router)
            }
            return shown && opened

        case .storePlan:
            return await openChat(FixtureStoreData.IDs.jlptSession, app: app, router: router, deadline: deadline)

        case .storeMindmap:
            return await openWebEditor(FixtureStoreData.IDs.board, scene: target, app: app, router: router, deadline: deadline)

        case .storeSlides:
            return await openWebEditor(FixtureStoreData.IDs.deck, scene: target, app: app, router: router, deadline: deadline)
        }
    }

    private func openEditor(
        _ id: String,
        scene: ScreenshotScene,
        reveal: String? = nil,
        app: AppEnvironment,
        router: AppRouter,
        deadline: Date
    ) async -> Bool {
        guard let page = FixtureCatalog.editorPage(id) else { return false }
        if !app.notes.state.loaded || app.notes.state.pages.isEmpty {
            app.notes.refresh()
        }
        guard await poll(until: deadline, condition: {
            app.notes.state.loaded && app.notes.state.pages.contains { $0.id == id }
        }) else { return false }

        router.openNote(id, title: page.title, icon: page.icon, kind: page.kind, reveal: reveal)
        let ready = await poll(until: deadline) {
            router.selectedTab == .workspace
                && app.notes.state.open?.id == id
                && app.notes.state.open?.kind == page.kind
                && app.notes.state.saveState == "saved"
        }
        // loadHTMLString 的 base URL 不一定出现在 location.search；就绪后再就地定位一次。
        if ready, let reveal { app.editorBridge?.reveal(reveal) }
        return ready
    }

    /// 切到聊天并打开京都聊天（已经开着就不重开），等消息显示出来。
    private func openKyoto(app: AppEnvironment, router: AppRouter, deadline: Date) async -> Bool {
        router.selectTab(.chat)
        if app.chat.state.activeSessionId != FixtureCatalog.IDs.kyotoSession || app.chat.state.messages.isEmpty {
            app.chat.openSession(FixtureCatalog.IDs.kyotoSession)
        }
        return await poll(until: deadline) {
            kyotoShown(app: app, router: router)
        }
    }

    private func kyotoShown(app: AppEnvironment, router: AppRouter) -> Bool {
        chatShown(FixtureCatalog.IDs.kyotoSession, app: app, router: router)
    }

    private func chatShown(_ id: String, app: AppEnvironment, router: AppRouter) -> Bool {
        router.selectedTab == .chat
            && app.chat.state.activeSessionId == id
            && !app.chat.state.messagesLoading
            && !app.chat.state.messages.isEmpty
    }

    /// chat-find-narrow 的量度：查找栏、检索框、输入框、计数量到的宽（SwiftUI 排出来的），计数在 13pt 时按 UIKit 量的宽，
    /// 以及只用 13pt（改之前的规则）和现在的规则各自留给输入框多少。读屏念的是完整文案，这里不量。
    private func findBarMetricLine(router: AppRouter, final: NarrowConditions) -> String {
        func number(_ value: Double?) -> String { value.map { String(format: "%.1f", $0) } ?? "nil" }
        let position = router.chatFind.state.position
        let field = ScreenshotHooks.findBarWidth(.field) ?? 0
        let shownText = NFFindCount.shortText(position)
        let count13 = NFFindCount.width(shownText, size: FindFieldFit.countSizes[0])
        let measure: (Bool, Double) -> Double = { full, size in
            position == "" ? 0 : NFFindCount.width(full ? NFFindCount.fullText(position) : shownText, size: size)
        }
        let before = FindFieldFit.resolve(fieldWidth: field, sizes: [FindFieldFit.countSizes[0]], allowsCompact: false, countWidth: measure)
        let after = NFFindCount.fit(fieldWidth: CGFloat(field), position: position)
        let beforeInput = FindFieldFit.inputWidth(fieldWidth: field, fit: before, countWidth: measure(before.showsFull, before.countSize))
        let afterInput = FindFieldFit.inputWidth(fieldWidth: field, fit: after, countWidth: measure(after.showsFull, after.countSize))
        let live = final.live
        narrowTrace.sampleKeyboard(up: final.keyboard)
        let tick = router.chatFind.revealTick
        return "NF_FIXTURE_METRIC scene=\(ScreenshotScene.chatFindNarrow.rawValue) position=\(position ?? "nil")"
            + " bar=\(number(ScreenshotHooks.findBarWidth(.bar))) field=\(number(field))"
            + " count13=\(number(count13)) before.icon=\(before.showsIcon) before.input=\(number(beforeInput))"
            + " after.icon=\(after.showsIcon) after.compact=\(after.compact) after.countSize=\(number(after.countSize)) after.input=\(number(afterInput))"
            + " rendered.input=\(number(ScreenshotHooks.findBarWidth(.input))) rendered.count=\(number(ScreenshotHooks.findBarWidth(.count)))"
            + " minInput=\(number(FindFieldFit.minInput)) revealed=\(final.visible && final.tick && final.position)"
            + " target=\(live?.detail ?? "nil") reveal=\(ScreenshotHooks.chatFindRevealSummary ?? "nil")"
            + " revealTick=\(tick) visibleTick=\(final.visible ? live?.tick ?? 0 : 0) stable=\(narrowTrace.stable)"
            + " stages=\(narrowStages.isEmpty ? "none" : narrowStages.joined(separator: ";"))"
            + " last=\(narrowTrace.lastConditions) trace=\(narrowTrace.summary)\n"
    }

    /// 逐步记录动作本身、首次可见、连续六次停稳各自的耗时。用同一轮 UIKit 实测值做判断和记录。
    private func measureNarrowFindStage(
        target: Int,
        router: AppRouter,
        deadline: Date,
        action: () -> Void
    ) async -> Bool {
        var stage = FixtureFindStage(target: target, previousTick: router.chatFind.revealTick)
        narrowTrace.stable = 0
        narrowTrace.expectedTick = stage.tick
        let start = FixtureStallMonitor.shared.beginStage()
        action()
        let syncCost = Date().timeIntervalSince(start)
        narrowTrace.mark("s\(target)", cost: syncCost)

        var nextProgress = start.addingTimeInterval(5)
        var detail = "nil"
        var ok = false
        while !Task.isCancelled && Date() < deadline {
            let conditions = narrowConditions(router: router, tick: stage.tick, targetPosition: stage.position)
            narrowTrace.sampleKeyboard(up: conditions.keyboard)
            narrowTrace.sample(conditions)
            detail = conditions.live?.detail ?? "nil"
            let observed = Date()
            let stable = stage.observe(
                frame: conditions.all ? conditions.live?.frame : nil,
                elapsed: observed.timeIntervalSince(start)
            )
            narrowTrace.stable = stage.stable
            if stable {
                ok = observed < deadline
                if ok && target == ChatFind.maxMatches { narrowTrace.lastMatchX = conditions.live?.frame?.minX }
                break
            }
            if observed >= nextProgress {
                nextProgress = observed.addingTimeInterval(5)
                Self.writeStderr(String(
                    format: "NF_FIXTURE_PROGRESS scene=%@ stage=%@ t=%.1f cond=%@ stable=%ld tick=%ld/%ld\n",
                    ScreenshotScene.chatFindNarrow.rawValue, stage.position, FixtureStallMonitor.shared.elapsed(),
                    conditions.summary, stage.stable, router.chatFind.revealTick, stage.tick
                ))
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
        let elapsed = Date().timeIntervalSince(start)
        let stall = FixtureStallMonitor.shared.stageStats()
        let first = stage.firstVisible.map { String(format: "%.0fms", $0 * 1000) } ?? "nil"
        let summary = String(
            format: "%@:%@(sync=%.0fms,first=%@,dur=%.2fs,stall=%.2f/%.2fs,n=%ld,stable=%ld,tick=%ld,target=%@)",
            stage.position, ok ? "ok" : "timeout", syncCost * 1000, first, elapsed,
            stall.maxLatency, stall.stalledTotal, stall.stalls, stage.stable, stage.tick, detail
        )
        narrowStages.append(summary)
        narrowTrace.mark("s\(target)-\(ok ? "ok" : "timeout")")
        return ok
    }

    private func openChat(_ id: String, app: AppEnvironment, router: AppRouter, deadline: Date) async -> Bool {
        router.selectTab(.chat)
        if app.chat.state.activeSessionId != id || app.chat.state.messages.isEmpty {
            app.chat.openSession(id)
        }
        return await poll(until: deadline) {
            chatShown(id, app: app, router: router)
        }
    }

    /// 应用商店截图的白板 / 幻灯片：打开本机网页服务上的真实编辑器。“saved” 只说明页面读到了，
    /// 还要等画布挂出来、字体载完，再多留两秒让它画完（白板打开时的缩放也在这之后才定下来）。
    /// 宽的思维导图适应宽度后贴着两边，再点一下“缩小”（和 Google Play 的截图一样）。
    private func openWebEditor(
        _ id: String,
        scene: ScreenshotScene,
        app: AppEnvironment,
        router: AppRouter,
        deadline: Date
    ) async -> Bool {
        guard editorServer != nil, let page = FixtureCatalog.editorPage(id) else {
            Self.writeStderr("NF_FIXTURE_EDITOR_SERVER_MISSING scene=\(scene.rawValue)\n")
            return false
        }
        guard await openEditor(id, scene: scene, app: app, router: router, deadline: deadline) else { return false }
        let painted = page.kind == .slides ? ".slides-stage-frame" : ".excalidraw canvas"
        let probe = """
        (function(){return !document.querySelector('.canvas-editor-loading, .notes-loading')
        && !!document.querySelector('\(painted)') && document.fonts.status === 'loaded'})()
        """
        while Date() < deadline {
            if await NoteEditorController.screenshotController?.screenshotProbe(probe) == true {
                try? await Task.sleep(for: .seconds(2))
                guard page.kind == .whiteboard else { return true }
                let zoomOut = """
                (function(){var b=document.querySelector('button[aria-label="Zoom out"]');if(b){b.click()}return !!b})()
                """
                // 工具栏可能比画布晚挂出来：按钮还没有就接着试到时限（至少试一次，点到一次就停）。
                repeat {
                    if await NoteEditorController.screenshotController?.screenshotProbe(zoomOut) == true {
                        try? await Task.sleep(for: .seconds(1))
                        return true
                    }
                    try? await Task.sleep(for: .milliseconds(250))
                } while Date() < deadline
                return false
            }
            try? await Task.sleep(for: .milliseconds(250))
        }
        return false
    }

    /// 等界面里的钩子报告 [target] 就绪：先等它所在的界面显示出来（[shown]），再等钩子。
    /// 钩子跟着 `sceneTick` 跑；场景切过去时界面还没内容（例如聊天还是空的），钩子可能已经跑过一次、之后不再跑，
    /// 所以一段时间内没就绪就重新设一次场景（新的 tick，清掉已消费 / 已就绪），让钩子在有内容时再跑一次。
    private func awaitHook(_ target: ScreenshotScene, deadline: Date, shown: () -> Bool) async -> Bool {
        guard await poll(until: deadline, condition: shown) else { return false }
        let grace = min(deadline, Date().addingTimeInterval(5))
        if await poll(until: grace, condition: { ScreenshotHooks.isReady(target) }) { return true }
        ScreenshotHooks.setScene(target)
        return await poll(until: deadline) {
            shown() && ScreenshotHooks.isReady(target)
        }
    }

    private func waitForAck(idx: Int, in ackDir: URL) async -> Bool {
        let ackFile = ackDir.appendingPathComponent("ack-\(idx)")
        let abortFile = ackDir.appendingPathComponent("abort")
        let deadline = Date().addingTimeInterval(180)
        while Date() < deadline {
            if FileManager.default.fileExists(atPath: abortFile.path) { return false }
            if FileManager.default.fileExists(atPath: ackFile.path) { return true }
            try? await Task.sleep(for: .milliseconds(25))
        }
        return false
    }

    /// chat-find-narrow 的各个准备条件此刻的值（每次轮询现量）。
    private struct NarrowConditions {
        let keyboard: Bool
        let open: Bool
        let tick: Bool
        let position: Bool
        let live: ChatFindTargetCheck?
        var visible: Bool { live?.visible == true && live?.frame != nil }
        let bar: Bool
        let widths: Bool

        var all: Bool { keyboard && open && tick && position && visible && bar && widths }

        /// 每个条件一位：`kb1 open1 tick1 pos1 vis0 bar1 w1` 写成 `kb1,open1,…`。
        var summary: String {
            pairs.map { "\($0.0)\($0.1 ? 1 : 0)" }.joined(separator: ",")
        }

        var pairs: [(String, Bool)] {
            [("kb", keyboard), ("open", open), ("tick", tick), ("pos", position), ("vis", visible), ("bar", bar), ("w", widths)]
        }
    }

    private func narrowConditions(router: AppRouter, tick: Int, targetPosition: String) -> NarrowConditions {
        var live = ScreenshotHooks.chatFindTargetCheck()
        // 5000 和 4999 在同一行代码，分别是左起第三、第二个 step。禁止用上一处的坐标通过。
        if targetPosition == "\(FixtureFindStage.last)/\(ChatFind.maxMatches)",
           let frame = live?.frame, frame.maxX > (narrowTrace.lastMatchX ?? 0) {
            live?.frame = nil
        }
        return NarrowConditions(
            keyboard: KeyboardObserver.shared.top.isFinite,
            open: router.selectedTab == .chat && router.chatFind.isOpen,
            tick: router.chatFind.revealTick == tick && live?.tick == tick,
            position: router.chatFind.state.position == targetPosition && ScreenshotHooks.displayedFindPosition == targetPosition,
            live: live,
            bar: ScreenshotHooks.findBarWidth(.bar).map { abs($0 - 320) <= 1 } ?? false,
            widths: (ScreenshotHooks.findBarWidth(.field) ?? 0) > 0
                && (ScreenshotHooks.findBarWidth(.input) ?? 0) >= FindFieldFit.minInput
                && (ScreenshotHooks.findBarWidth(.count) ?? 0) > 0
        )
    }

    /// 场景里的时间线：从场景开始（`FixtureStallMonitor`）算的秒数。键盘（`KeyboardObserver`，调用的地方读）和各个准备条件
    /// 按轮询时看到的变化记一次（`vis+@3.2` 变成真、`vis-@5.0` 又变成假）；太长时只留前面的。
    private struct FixtureTrace {
        private static let maxEvents = 48
        private var keyboardUp: Bool?
        private var conditions: [String: Bool] = [:]
        private var events: [String] = []
        private var dropped = 0
        var stable = 0
        var expectedTick = 0
        var lastMatchX: CGFloat?
        private(set) var lastConditions = "none"

        var summary: String {
            if events.isEmpty { return "none" }
            return events.joined(separator: ",") + (dropped > 0 ? ",+\(dropped)more" : "")
        }

        mutating func mark(_ event: String, cost: Double? = nil) {
            guard events.count < Self.maxEvents else {
                dropped += 1
                return
            }
            let at = String(format: "%.1f", FixtureStallMonitor.shared.elapsed())
            if let cost {
                events.append("\(event)@\(at)(\(String(format: "%.0f", cost * 1000))ms)")
            } else {
                events.append("\(event)@\(at)")
            }
        }

        mutating func sampleKeyboard(up: Bool) {
            guard up != keyboardUp else { return }
            keyboardUp = up
            mark(up ? "kb-up" : "kb-down")
        }

        mutating func sample(_ now: NarrowConditions) {
            lastConditions = now.summary
            for (name, value) in now.pairs where name != "kb" && conditions[name] != value {
                // 一开始就是假的不记（还没开始），只记变化。
                if conditions[name] == nil && !value {
                    conditions[name] = value
                    continue
                }
                conditions[name] = value
                mark("\(name)\(value ? "+" : "-")")
            }
        }
    }

    private func poll(until deadline: Date, condition: () -> Bool) async -> Bool {
        while Date() < deadline {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return condition()
    }

    nonisolated static func writeStderr(_ text: String) {
        try? FileHandle.standardError.write(contentsOf: Data(text.utf8))
    }

    private static func renderSampleImage() -> Data {
        let size = CGSize(width: 320, height: 200)
        let renderer = UIGraphicsImageRenderer(size: size)
        return renderer.pngData { context in
            let cg = context.cgContext
            let space = CGColorSpaceCreateDeviceRGB()
            let colors = [
                UIColor(red: 0.96, green: 0.48, blue: 0.36, alpha: 1).cgColor,
                UIColor(red: 0.27, green: 0.42, blue: 0.72, alpha: 1).cgColor,
            ] as CFArray
            if let gradient = CGGradient(colorsSpace: space, colors: colors, locations: [0, 1]) {
                cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            }
            UIColor(white: 1, alpha: 0.22).setFill()
            UIBezierPath(ovalIn: CGRect(x: 206, y: 26, width: 64, height: 64)).fill()
            UIColor(red: 0.11, green: 0.15, blue: 0.24, alpha: 0.75).setFill()
            let hills = UIBezierPath()
            hills.move(to: CGPoint(x: 0, y: 200))
            hills.addLine(to: CGPoint(x: 0, y: 145))
            hills.addQuadCurve(to: CGPoint(x: 165, y: 132), controlPoint: CGPoint(x: 82, y: 108))
            hills.addQuadCurve(to: CGPoint(x: 320, y: 148), controlPoint: CGPoint(x: 245, y: 155))
            hills.addLine(to: CGPoint(x: 320, y: 200))
            hills.close()
            hills.fill()
        }
    }
}
#endif
