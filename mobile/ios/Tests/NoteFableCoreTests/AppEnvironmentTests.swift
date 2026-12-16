import Foundation
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import NoteFableCore

/// 记下假服务端收到的请求路径。
private final class PathLog: @unchecked Sendable {
    private let lock = NSLock()
    private var paths: [String] = []

    func add(_ path: String) {
        lock.withLock { paths.append(path) }
    }

    func count(_ path: String) -> Int {
        lock.withLock { paths.filter { $0 == path }.count }
    }
}

private struct TestProposal: ProposalTarget {
    var id: String
    var status: String? = nil
    var editedPageId: String? = nil
    var appliedPageId: String? = nil
    var undoable: Bool = false
}

@MainActor
final class AppEnvironmentTests: XCTestCase {
    private var directory: URL!
    private var suiteName: String!
    private var defaults: UserDefaults!
    private var log: PathLog!
    private var transport: FakeTransport!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("nf-env-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        suiteName = "nf-env-\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let log = PathLog()
        self.log = log
        transport = FakeTransport()
        transport.respond { request in
            log.add(request.path)
            switch request.path {
            case "/api/proposals/pr1/apply": return FakeTransport.Reply(#"{"page":{"id":"p1","title":"T"}}"#)
            case "/api/proposals/np1/undo": return FakeTransport.Reply(#"{"status":"undone","kind":"create","ids":["n1","n2"]}"#)
            case "/api/proposals/np-empty/undo": return FakeTransport.Reply(#"{"status":"undone","kind":"create","ids":[]}"#)
            case "/api/attachments/a1/image": return FakeTransport.Reply("image-bytes", headers: ["Content-Type": "image/png"])
            case "/api/sessions/s-find/messages":
                return FakeTransport.Reply(#"{"messages":[{"id":"m1","role":"USER","content":"Which museum?"},{"id":"m2","role":"ASSISTANT","content":"The **museum** near the station."}]}"#)
            default: return FakeTransport.Reply("{}", status: 503)
            }
        }
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: directory)
    }

    /// 一个空目录当作资源包（没有 lproj，也没有打包的 JSON）。
    private func emptyBundle(_ name: String = "resources") throws -> Bundle {
        let root = directory.appendingPathComponent(name, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return try XCTUnwrap(Bundle(path: root.path))
    }

    private func makeEnvironment(
        config: AppConfig = AppConfig(info: ["NoteFableBaseURL": testBaseUrl]),
        resources: Bundle? = nil,
        l10n: L10n = L10n()
    ) throws -> AppEnvironment {
        AppEnvironment(
            config: config,
            resources: try resources ?? emptyBundle(),
            defaults: defaults,
            dataDirectory: directory.appendingPathComponent("data/nested", isDirectory: true),
            transport: transport,
            systemLanguages: { ["en"] },
            l10n: l10n
        )
    }

    private func eventually(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<400 {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTFail("condition was not met in time", file: file, line: line)
    }

    func testAiGenerateConsentCannotOutliveServerAccountMismatchEvenWithTheSameCookies() async throws {
        let app = try makeEnvironment()
        let router = AppRouter(app: app)
        let site = try XCTUnwrap(URL(string: testBaseUrl))
        app.cookieJar.saveFromResponse(site, [
            StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "one", domain: "notefable.test"),
            StoredCookie(name: "authjs.session-token", value: "session", domain: "notefable.test"),
        ])
        app.api.identityGate.reset()
        try await app.api.identityGate.run(for: site.appendingPathComponent("api/pages")) {}
        await app.dataCache.verifyAccount("user:one", token: app.dataCache.token())
        router.openAiGenerate(AiGenerateTarget(prompt: "Plan"))
        XCTAssertTrue(app.aiConsent.isPromptPresented)
        await app.dataCache.verifyAccount("guest", token: app.dataCache.token())
        app.aiConsent.allow()
        XCTAssertNil(app.notes.state.aiGenerate)
    }

    func testAiGenerateChecksLiveSessionBeforeConsentDeliveryAndRecovery() async throws {
        let app = try makeEnvironment()
        let router = AppRouter(app: app)
        let notes = app.notes
        let site = try XCTUnwrap(URL(string: testBaseUrl))
        let device = StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "one", domain: "notefable.test")
        let session = StoredCookie(name: "__Secure-authjs.session-token.0", value: "initial", domain: "notefable.test")
        var expired = session
        expired.expiresAt = 0
        let target = AiGenerateTarget(kind: .note, prompt: "Plan", autoStart: true)
        app.cookieJar.saveFromResponse(site, [device, session])
        router.openAiGenerate(target)
        XCTAssertTrue(app.aiConsent.isPromptPresented)
        app.cookieJar.saveFromResponse(site, [expired])
        app.aiConsent.allow()
        XCTAssertNil(notes.state.aiGenerate)

        for dispatched in [false, true] {
            app.cookieJar.saveFromResponse(site, [session])
            router.openAiGenerate(target)
            let panel = try XCTUnwrap(notes.state.aiGenerate)
            if dispatched {
                var renewed = session
                renewed.value = "renewed"
                app.cookieJar.saveFromResponse(site, [renewed])
                let first = try XCTUnwrap(notes.takeAiGenerateOpenScript(request: panel.request, editor: nil))
                XCTAssertTrue(first.contains(#""autoStart":true"#))
                XCTAssertFalse(first.contains(try XCTUnwrap(panel.owner.fingerprint)))
                notes.onAiGenerateShown(panel.request)
                XCTAssertNotNil(notes.state.aiGenerate?.fallback)
            }
            // 同一设备、未调用 reset，WebView 重建时身份已经变成访客。
            app.cookieJar.saveFromResponse(site, [expired])
            XCTAssertNil(notes.takeAiGenerateOpenScript(request: panel.request, editor: nil))
            XCTAssertNil(notes.state.aiGenerate)
        }

        router.openAiGenerate(target)
        let request = try XCTUnwrap(notes.state.aiGenerate?.request)
        app.api.identityGate.reset()
        XCTAssertNil(notes.takeAiGenerateOpenScript(request: request, editor: nil))
        XCTAssertNil(notes.state.aiGenerate)
    }

    // MARK: - AppConfig

    func testConfigFallsBackToProduction() async {
        for info in [nil, [:], ["NoteFableBaseURL": "", "NoteFableSiteURL": "  ", "GIDClientID": ""], ["NoteFableBaseURL": "$(NOTEFABLE_BASE_URL)"]] as [[String: Any]?] {
            let config = AppConfig(info: info)
            XCTAssertEqual(config.baseURL, "https://app.notefable.com")
            XCTAssertEqual(config.siteURL, "https://notefable.com")
            XCTAssertNil(config.googleIOSClientId)
            XCTAssertEqual(config.appVersion, "")
        }
    }

    func testConfigReadsInfoDictionaryAndTrimsTrailingSlashes() async {
        let config = AppConfig(info: [
            "NoteFableBaseURL": " https://staging.notefable.test// ",
            "NoteFableSiteURL": "https://site.notefable.test/",
            "GIDClientID": "123.apps.googleusercontent.com",
            "CFBundleShortVersionString": "1.2.3",
            "CFBundleVersion": "45",
        ])
        XCTAssertEqual(config.baseURL, "https://staging.notefable.test")
        XCTAssertEqual(config.siteURL, "https://site.notefable.test")
        XCTAssertEqual(config.googleIOSClientId, "123.apps.googleusercontent.com")
        XCTAssertEqual(config.appVersion, "1.2.3")
        XCTAssertEqual(config.buildNumber, "45")
    }

    // MARK: - 装配

    func testBuildsTheObjectGraphFromAnEmptyBundle() async throws {
        let environment = try makeEnvironment()

        XCTAssertEqual(environment.absoluteUrl("/api/x"), testBaseUrl + "/api/x")
        XCTAssertEqual(environment.absoluteUrl("https://elsewhere.test/a.png"), "https://elsewhere.test/a.png")
        XCTAssertEqual(environment.siteUrl, "https://notefable.com")
        // 放 Cookie 的目录不存在就建。
        var isDirectory: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent("data/nested").path, isDirectory: &isDirectory))
        XCTAssertTrue(isDirectory.boolValue)
        XCTAssertTrue(environment.cookies(for: try XCTUnwrap(URL(string: testBaseUrl))).isEmpty)

        // 没有打包资源：系统文显示英文原句，没有上限数值，表情目录读不到。
        XCTAssertEqual(environment.systemText.t("Could not save."), "Could not save.")
        XCTAssertNil(environment.usageLimits)
        XCTAssertNil(environment.appIcon.icon)
        XCTAssertTrue(environment.recentEmoji.load().isEmpty)
        XCTAssertEqual(environment.language.active, .english)

        // 没配 Google 客户端 ID：只有邮箱验证码。
        XCTAssertFalse(environment.googleSignInConfigured)
        XCTAssertFalse(environment.account.state.googleEnabled)

        XCTAssertTrue(environment.chat.state.messages.isEmpty)
        XCTAssertNil(environment.notes.state.open)
        XCTAssertTrue(environment.proposals.states.isEmpty)
        XCTAssertTrue(environment.answerExports.saves.isEmpty)
        XCTAssertNil(environment.editorBridge)
        // 每次打开检索是新的 ViewModel。
        XCTAssertFalse(environment.makeSearchViewModel() === environment.makeSearchViewModel())
    }

    func testGoogleSignInIsOfferedOnlyWithAClientId() async throws {
        let config = AppConfig(info: ["NoteFableBaseURL": testBaseUrl, "GIDClientID": "ios-client"])
        let environment = try makeEnvironment(config: config)
        XCTAssertTrue(environment.googleSignInConfigured)
        XCTAssertTrue(environment.account.state.googleEnabled)

        XCTAssertNil(environment.requestGoogleIdToken)
        environment.requestGoogleIdToken = { _, _ in "token" }
        XCTAssertNotNil(environment.requestGoogleIdToken)
    }

    func testChatDraftAndIconSurviveARestart() async throws {
        let first = try makeEnvironment()
        first.chat.updateDraft("half a question")
        XCTAssertTrue(first.appIcon.save("character:piko"))

        let second = try makeEnvironment()
        XCTAssertEqual(second.chat.draft, "half a question")
        XCTAssertEqual(second.appIcon.icon, first.appIcon.icon)
        XCTAssertEqual(second.appIcon.icon, "character:piko")
    }

    func testIdentityChangeReloadsEverythingAndForgetsCachedImages() async throws {
        let environment = try makeEnvironment()
        let image = "/api/attachments/a1/image"

        let data = try await environment.fetchData(image)
        XCTAssertEqual(String(decoding: data, as: UTF8.self), "image-bytes")
        _ = try await environment.fetchData(image)
        _ = try await environment.fetchData(testBaseUrl + image)
        XCTAssertEqual(log.count(image), 1, "the second read comes from the cache")

        await environment.beforeIdentityChange()
        environment.onIdentityChanged()
        XCTAssertEqual(environment.identityGeneration, 1)
        environment.onIdentityChanged()
        XCTAssertEqual(environment.identityGeneration, 2)

        _ = try await environment.fetchData(image)
        XCTAssertEqual(log.count(image), 2, "the other identity's images are not reused")
    }

    func testForegroundExpiryClearsServerConfirmedHistoryButKeepsTheDraft() async throws {
        let calls = PathLog()
        transport.respond { request in
            switch request.path {
            case "/api/account":
                calls.add("account")
                return FakeTransport.Reply(calls.count("account") == 1
                    ? #"{"user":{"name":"Ann"},"userId":"acct-a"}"# : #"{"user":null}"#)
            case "/api/sessions/s1/messages":
                return FakeTransport.Reply(#"{"messages":[{"id":"m1","role":"USER","content":"Private text"}]}"#)
            default: return FakeTransport.Reply("{}", status: 503)
            }
        }
        let app = try makeEnvironment()
        app.cookieJar.saveFromResponse(try XCTUnwrap(URL(string: testBaseUrl)), [
            StoredCookie(name: "__Secure-authjs.session-token.0", value: "test", domain: "notefable.test")
        ])
        await app.account.idle()
        app.chat.openSession("s1")
        await eventually { app.chat.state.messages.first?.content == "Private text" }
        app.chat.updateDraft("Still typing")
        let epochBeforeExpiry = app.api.identityGate.snapshot().epoch
        app.cookieJar.clear()
        app.refreshSessionOnForeground()
        var beganTurn = false
        app.chat.sendWhenReady("Still typing") { beganTurn = true }
        XCTAssertFalse(beganTurn)
        XCTAssertEqual(app.chat.draft, "Still typing")
        await app.account.idle()
        XCTAssertTrue(app.account.state.guest)
        XCTAssertEqual(app.identityGeneration, 1)
        XCTAssertEqual(app.api.identityGate.snapshot().epoch, epochBeforeExpiry + 1)
        XCTAssertFalse(app.chat.state.verifyingIdentity)
        XCTAssertTrue(app.chat.state.messages.isEmpty)
        XCTAssertNil(app.chat.state.activeSessionId)
        XCTAssertEqual(app.chat.draft, "Still typing")
        app.refreshSessionOnForeground()
        await app.account.idle()
        XCTAssertEqual(calls.count("account"), 2)
    }

    func testColdStartPreservesAnUnsentDraftUntilTheStoredSessionIsVerified() async throws {
        let site = try XCTUnwrap(URL(string: testBaseUrl))
        let installed = try makeEnvironment()
        await installed.account.idle()
        installed.chat.updateDraft("Unsent question")
        installed.cookieJar.saveFromResponse(site, [
            StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "old-device", domain: "notefable.test"),
            StoredCookie(name: "authjs.session-token", value: "revoked", domain: "notefable.test"),
        ])
        let calls = PathLog()
        transport.respond { request in
            guard request.path == "/api/account" else { return FakeTransport.Reply("{}", status: 503) }
            calls.add("profile")
            if calls.count("profile") == 1 { return FakeTransport.Reply("{}", status: 503) }
            return FakeTransport.Reply(#"{"user":null}"#)
        }
        let app = try makeEnvironment()
        XCTAssertEqual(app.chat.state.sessionVerification, .checking)
        app.chat.sendWhenReady(app.chat.draft) { XCTFail("must wait for account") }
        await app.account.idle()
        XCTAssertEqual(app.identityGeneration, 0)
        XCTAssertEqual(app.chat.state.sessionVerification, .retry)
        XCTAssertTrue(IdentityGate.hasSession(app.cookieJar.loadForRequest(site)))
        app.chat.sendWhenReady(app.chat.draft) { XCTFail("unconfirmed session") }
        app.refreshSessionOnForeground()
        await app.account.idle()
        XCTAssertEqual(app.chat.state.sessionVerification, .ready)
        XCTAssertEqual(app.identityGeneration, 1)
        XCTAssertEqual(app.chat.draft, "Unsent question")
        XCTAssertFalse(IdentityGate.hasSession(app.cookieJar.loadForRequest(site)))
        XCTAssertEqual(app.cookieJar.loadForRequest(site).first { $0.name == IdentityGate.DEVICE_COOKIE }?.value, "old-device")
        let next = try makeEnvironment()
        await next.account.idle()
        XCTAssertEqual(next.identityGeneration, 0)
    }

    func testIconAccountRefreshHidesExpiredPhotosAndSwitchesOwnersEvenWithIdenticalProfiles() async throws {
        let requests = PathLog()
        transport.respond { request in
            guard request.path == "/api/account" else { return FakeTransport.Reply("{}", status: 503) }
            if request.method == "DELETE" {
                requests.add("delete")
                return FakeTransport.Reply("{}", status: requests.count("delete") == 1 ? 503 : 200)
            }
            requests.add("account")
            switch requests.count("account") {
            case 1, 3: return FakeTransport.Reply(#"{"user":{"name":"Ann"},"userId":"acct-a"}"#)
            case 4: return FakeTransport.Reply(#"{"user":{"name":"Ann"},"userId":"acct-b"}"#)
            default: return FakeTransport.Reply(#"{"user":null}"#)
            }
        }
        let app = try makeEnvironment()
        let site = try XCTUnwrap(URL(string: testBaseUrl))
        app.cookieJar.saveFromResponse(site, [
            StoredCookie(name: "__Secure-authjs.session-token.0", value: "test", domain: "notefable.test")
        ])
        await app.account.idle()
        let memory = UserDefaultsAppIconSyncMemory(defaults: defaults)
        let photo = "data:image/png;base64,PHOTO"
        let upload = try XCTUnwrap(app.appIconSync.choose(photo))
        _ = await upload.value
        XCTAssertEqual(memory.owner, "acct-a")
        app.account.refresh()
        await app.account.idle()
        XCTAssertNil(app.appIcon.icon)
        XCTAssertTrue(memory.pending)
        XCTAssertFalse(IdentityGate.hasSession(app.cookieJar.loadForRequest(site)))
        // Signing back in supplies a fresh session. The revoked one is gone.
        app.cookieJar.saveFromResponse(site, [
            StoredCookie(name: "__Secure-authjs.session-token.0", value: "renewed", domain: "notefable.test")
        ])
        app.account.refresh()
        await app.account.idle()
        XCTAssertEqual(app.appIcon.icon, photo)

        let failed = await app.deleteAccount()
        XCTAssertNotNil(failed)
        await app.account.idle()
        XCTAssertEqual(app.appIcon.icon, photo)
        XCTAssertTrue(memory.pending)
        app.account.refresh()
        await app.account.idle()
        XCTAssertNil(app.appIcon.icon)
        XCTAssertFalse(memory.pending)

        let another = try XCTUnwrap(app.appIconSync.choose(photo))
        _ = await another.value
        XCTAssertEqual(memory.owner, "acct-b")
        let error = await app.deleteAccount()
        XCTAssertNil(error)
        await app.account.idle()
        XCTAssertNil(app.appIcon.icon)
        XCTAssertNil(memory.owner)
        XCTAssertFalse(memory.pending)
    }

    func testSignOutBlocksProfileWritesWhileSavingAnOpenNote() async throws {
        let requests = PathLog()
        transport.respond { request in
            requests.add(request.method + " " + request.path)
            if request.path == "/api/account", request.method == "GET" {
                return requests.count("GET /api/auth/csrf") == 0
                    ? FakeTransport.Reply(#"{"configured":true,"user":{"email":"a@example.test","locale":"en"}}"#)
                    : FakeTransport.Reply(#"{"configured":true,"user":null}"#)
            }
            return FakeTransport.Reply("{}", status: 503)
        }
        let app = try makeEnvironment()
        await app.account.idle()
        app.notes.openNote("n1", title: "Draft", icon: nil, kind: .note)
        await eventually { app.notes.state.open?.id == "n1" }
        let flush = TestGate()
        app.notes.flushEditor = {
            await flush.pass()
            return FlushResult(true)
        }
        let signOut = Task { await app.signOut() }
        await eventually { flush.entries == 1 }
        app.account.setLocale("ja")
        XCTAssertTrue(app.account.state.signingOut)
        XCTAssertEqual(app.account.state.user?.locale, "en")
        XCTAssertEqual(requests.count("GET /api/auth/csrf"), 0)
        flush.open()
        await signOut.value
        await app.account.idle()
        XCTAssertEqual(requests.count("PATCH /api/account"), 0)
        XCTAssertEqual(requests.count("GET /api/auth/csrf"), 1)
        XCTAssertTrue(app.account.state.guest, "sign out locally even when the server is offline")
        XCTAssertEqual(app.identityGeneration, 1)
    }

    func testDeletionVerifiesTheGuestInTheNewCacheScope() async throws {
        let guest = TestGate()
        let requests = PathLog()
        transport.respond { request in
            guard request.path == "/api/account" else { return FakeTransport.Reply("{}") }
            requests.add(request.method)
            if request.method == "DELETE" { return FakeTransport.Reply("{}") }
            if requests.count("DELETE") == 0 {
                return FakeTransport.Reply(#"{"configured":true,"user":{"email":"a@example.test"}}"#)
            }
            await guest.pass()
            return FakeTransport.Reply(#"{"configured":true,"user":null}"#)
        }
        let app = try makeEnvironment()
        await app.account.idle()
        XCTAssertNotNil(app.account.state.user)
        let site = try XCTUnwrap(URL(string: testBaseUrl))
        app.cookieJar.saveFromResponse(site, [
            StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "device", domain: "notefable.test")
        ])

        let failure = await app.deleteAccount()
        XCTAssertNil(failure)
        await eventually { guest.entries == 1 }
        // 先由列表请求确认设备身份，随后 /api/account 的访客响应应能写入新缓存。
        try await app.api.identityGate.run(for: site.appendingPathComponent("api/pages")) {}
        XCTAssertNotNil(app.api.identityGate.confirmedIdentity())
        guest.open()
        await app.account.idle()
        XCTAssertEqual(requests.count("GET"), 2)
        XCTAssertTrue(app.account.state.guest)
        let wiped = await app.dataCache.verifyAccount("user:other", token: app.dataCache.token())
        XCTAssertTrue(wiped, "the new namespace must already be tagged as guest")
    }

    func testIdentityChangeWipesTheImageDiskCache() async throws {
        let environment = try makeEnvironment()
        let cache = environment.imageDiskCache
        // 放在 App 的数据目录里（测试的临时目录），不碰真正的 Caches。
        XCTAssertTrue(cache.root.path.hasPrefix(directory.path))
        let cover = environment.absoluteUrl("/api/pages/covers?key=page-covers%2Fu1%2Fa.png")
        let before = cache.token()
        XCTAssertTrue(cache.store(Data("cover".utf8), for: cover, maxAge: 60, token: before))
        XCTAssertEqual(cache.data(for: cover), Data("cover".utf8))

        environment.onIdentityChanged()
        XCTAssertNil(cache.data(for: cover), "an account's images are never served after sign-out or to another account")
        XCTAssertFalse(cache.store(Data("late".utf8), for: cover, maxAge: 60, token: before), "a read started before the change is not kept")
        cache.waitForCleanup()
        // 下次启动（新的 AppEnvironment）也读不到。
        XCTAssertNil(try makeEnvironment().imageDiskCache.data(for: cover))
    }

    func testFailedImageReadsAreNotCached() async throws {
        let environment = try makeEnvironment()
        for _ in 0..<2 {
            do {
                _ = try await environment.fetchData("/api/attachments/missing/image")
                XCTFail("expected an error")
            } catch let error as ApiException {
                XCTAssertEqual(error.status, 503)
            }
        }
        XCTAssertEqual(log.count("/api/attachments/missing/image"), 2)
    }

    func testAppliedProposalRefreshesNotesOnceStarted() async throws {
        let environment = try makeEnvironment()
        environment.start()
        environment.start()
        defer { environment.stop() }

        let before = log.count("/api/pages")
        let task = try XCTUnwrap(environment.proposals.apply(TestProposal(id: "pr1", editedPageId: "p1")))
        await task.value
        XCTAssertEqual(environment.proposals.states["pr1"]?.status, .applied)
        // start() 调了两次也只听一次：只多一次刷新。
        await eventually { self.log.count("/api/pages") > before }
        await settleMainActor()
        XCTAssertEqual(log.count("/api/pages"), before + 1)
    }

    func testUndoingANewPageClosesItAndRefreshesTheNotes() async throws {
        let environment = try makeEnvironment()
        environment.start()
        defer { environment.stop() }

        // AI 建的那篇正开着（从卡片的"打开页面"进去的）。
        environment.notes.openNote("n1", title: "Board", icon: nil, kind: .whiteboard)
        await eventually { environment.notes.state.open?.id == "n1" }
        let before = log.count("/api/pages")
        let proposal = TestProposal(id: "np1", status: "applied", appliedPageId: "n1", undoable: true)
        let task = try XCTUnwrap(environment.proposals.undo(proposal))
        await task.value
        XCTAssertEqual(environment.proposals.stateOf(proposal).status, .undone)
        // 移进回收站的页面关掉（不用再存），列表按服务端刷新。
        await eventually { environment.notes.state.open == nil }
        await eventually { self.log.count("/api/pages") > before }
        XCTAssertEqual(log.count("/api/proposals/np1/undo"), 1)
    }

    func testUndoingAnAlreadyTrashedNewPageRefreshesProjectsAndClearsPickerCache() async throws {
        let environment = try makeEnvironment()
        environment.start()
        defer { environment.stop() }

        // The initial projects request must not count as the refresh triggered by undo.
        await environment.sidebar.idle()
        environment.notes.cachePickerPages([ChatProjectNote(id: "n1", title: "Old", icon: nil, kind: .note)])
        XCTAssertEqual(environment.notes.cachedPickerPages()?.map(\.id), ["n1"])
        XCTAssertEqual(environment.sidebar.cachedPickerPages()?.map(\.id), ["n1"])

        let projectsBefore = log.count("/api/chat-projects")
        let proposal = TestProposal(id: "np-empty", status: "applied", appliedPageId: "n1", undoable: true)
        let task = try XCTUnwrap(environment.proposals.undo(proposal))
        await task.value
        XCTAssertEqual(environment.proposals.stateOf(proposal).status, .undone)
        await eventually { self.log.count("/api/chat-projects") > projectsBefore }
        XCTAssertNil(environment.notes.cachedPickerPages())
        XCTAssertNil(environment.sidebar.cachedPickerPages())
    }

    // MARK: - AppRouter

    func testOpeningANoteSearchResultFromChatOpensTheNote() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        XCTAssertEqual(environment.notes.state.workspace, .chat)
        router.openSearch()
        XCTAssertEqual(router.selectedTab, .search)

        router.openNote("n9", title: "Found", icon: "📘")
        XCTAssertEqual(router.selectedTab, .workspace)
        // 不只是切到笔记列表：那篇笔记要打开（Android NoteFableRoot 的 onOpenNote）。
        await eventually { environment.notes.state.open?.id == "n9" }
        XCTAssertEqual(environment.notes.state.workspace, .notes)
        XCTAssertEqual(environment.notes.state.open?.title, "Found")
    }

    func testTabSwitchingAndIdentityResetSyncWorkspaceAndSearchTab() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.openDrawer()
        router.selectTab(.workspace)
        XCTAssertFalse(router.drawerOpen)
        await eventually { environment.notes.state.workspace == .notes && router.selectedTab == .workspace }

        router.openSearch()
        XCTAssertEqual(router.selectedTab, .search)
        router.onIdentityChanged()
        XCTAssertEqual(router.selectedTab, .workspace)

        router.openNewChat()
        await eventually { environment.notes.state.workspace == .chat && router.selectedTab == .chat }
    }

    func testTappingTheShownChatTabAgainStartsANewChat() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        environment.chat.openSession("s1")
        XCTAssertEqual(environment.chat.state.activeSessionId, "s1")
        router.openDrawer()

        router.tabBarTapped(.chat)
        XCTAssertEqual(router.selectedTab, .chat)
        XCTAssertNil(environment.chat.state.activeSessionId)
        XCTAssertFalse(router.drawerOpen)

        // 项目页开着时再点一下：回到空白的新聊天。
        router.openProjectsOverview()
        XCTAssertEqual(environment.sidebar.state.surface, .overview)
        router.tabBarTapped(.chat)
        XCTAssertNil(environment.sidebar.state.surface)
        XCTAssertNil(environment.chat.state.activeSessionId)
    }

    func testSearchTabFindsInTheOpenChatAndStaysGlobalElsewhere() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        // 空白的新聊天：标签栏的搜索是全局检索。
        XCTAssertFalse(router.canFindInChat)
        router.tabBarTapped(.search)
        XCTAssertEqual(router.selectedTab, .search)
        XCTAssertFalse(router.chatFind.isOpen)

        router.tabBarTapped(.chat)
        environment.chat.openSession("s-find")
        await eventually { !environment.chat.state.messages.isEmpty && !environment.chat.state.messagesLoading }
        XCTAssertTrue(router.canFindInChat)
        router.openDrawer()
        // 有消息的聊天：留在聊天里，打开聊天内查找（抽屉收起）。
        router.tabBarTapped(.search)
        XCTAssertEqual(router.selectedTab, .chat)
        XCTAssertTrue(router.chatFind.isOpen)
        XCTAssertFalse(router.drawerOpen)
        let focus = router.chatFind.focusTick
        // 开着时再点：只是让查找框重新获得焦点。
        router.tabBarTapped(.search)
        XCTAssertEqual(router.chatFind.focusTick, focus + 1)
        XCTAssertEqual(router.selectedTab, .chat)

        // 侧栏顶部的搜索仍然是全局检索。
        router.chatFind.close()
        router.selectTab(.search)
        XCTAssertEqual(router.selectedTab, .search)
        XCTAssertFalse(router.chatFind.isOpen)

        // 工作区标签：搜索也是全局检索。
        router.tabBarTapped(.workspace)
        await eventually { environment.notes.state.workspace == .notes && router.selectedTab == .workspace }
        XCTAssertFalse(router.canFindInChat)
        router.tabBarTapped(.search)
        XCTAssertEqual(router.selectedTab, .search)
        XCTAssertFalse(router.chatFind.isOpen)
    }

    func testChatFindCountsTheRenderedTextAndResetsOnClose() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        environment.chat.openSession("s-find")
        await eventually { environment.chat.state.messages.count == 2 && !environment.chat.state.messagesLoading }
        let find = router.chatFind
        find.open()
        find.setQuery("MUSEUM", messages: environment.chat.state.messages, systemText: environment.systemText)
        XCTAssertEqual(find.state.position, "1/2")
        XCTAssertEqual(find.highlight?.current?.messageKey, environment.chat.state.messages[0].key)
        let reveal = find.revealTick
        find.step(forward: true)
        XCTAssertEqual(find.state.position, "2/2")
        XCTAssertEqual(find.revealTick, reveal + 1)
        // 内容变了重新数：位置不动、不滚。
        find.refresh(messages: environment.chat.state.messages, systemText: environment.systemText)
        XCTAssertEqual(find.state.position, "2/2")
        XCTAssertEqual(find.revealTick, reveal + 1)
        find.close()
        XCTAssertFalse(find.isOpen)
        XCTAssertNil(find.highlight)
        XCTAssertEqual(find.state.query, "")
    }

    func testSwitchingBackToTheChatTabKeepsTheOpenChat() async throws {
        let environment = try makeEnvironment()
        var clock: TimeInterval = 100
        let router = AppRouter(app: environment, uptime: { clock })
        environment.chat.openSession("s1")

        router.tabBarTapped(.search)
        XCTAssertEqual(router.selectedTab, .search)
        router.tabBarTapped(.chat)
        XCTAssertEqual(router.selectedTab, .chat)
        XCTAssertEqual(environment.chat.state.activeSessionId, "s1")

        router.tabBarTapped(.workspace)
        await eventually { environment.notes.state.workspace == .notes && router.selectedTab == .workspace }
        router.tabBarTapped(.chat)
        await eventually { environment.notes.state.workspace == .chat && router.selectedTab == .chat }
        // 同一次点按被报了两次（刚切过来）：不算再点一下，聊天还在。
        router.tabBarTapped(.chat)
        XCTAssertEqual(environment.chat.state.activeSessionId, "s1")

        clock += AppRouter.reselectGrace - 0.01
        router.tabBarTapped(.chat)
        XCTAssertEqual(environment.chat.state.activeSessionId, "s1")

        // 停了一会儿再点：开新聊天。
        clock += 0.02
        router.tabBarTapped(.chat)
        XCTAssertNil(environment.chat.state.activeSessionId)
    }

    func testProjectNewChatFromOpenNoteSavesBeforeCreatingChat() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.selectTab(.workspace)
        await eventually { environment.notes.state.workspace == .notes && router.selectedTab == .workspace }

        environment.notes.openNote("n1", title: "Draft", icon: nil, kind: .note)
        await eventually { environment.notes.state.open?.id == "n1" }
        environment.notes.flushEditor = { FlushResult(false, draftKept: true) }

        let beforeSessions = log.count("/api/sessions")
        router.openDrawer()
        router.openNewChat(inProject: "proj1")
        await eventually { environment.notes.state.notice?.kind == .unsavedDraft }
        XCTAssertEqual(log.count("/api/sessions"), beforeSessions)
        XCTAssertEqual(environment.notes.state.workspace, .notes)
        XCTAssertEqual(router.selectedTab, .workspace)
        XCTAssertGreaterThan(environment.notes.leaveBlockedCount, 0)

        let prevBlocked = environment.notes.leaveBlockedCount
        environment.notes.flushEditor = { FlushResult(false) }
        router.selectTab(.chat)
        await eventually { environment.notes.leaveBlockedCount == prevBlocked + 1 }
        XCTAssertEqual(environment.notes.state.workspace, .notes)
    }

    func testDoubleTapWhileLeavingANoteDoesNotCancelTheAcceptedNavigation() async throws {
        for inProject in [false, true] {
            let environment = try makeEnvironment()
            let router = AppRouter(app: environment)
            environment.chat.openSession("s-find")
            await eventually { !environment.chat.state.messagesLoading && !environment.chat.state.messages.isEmpty }
            router.openNote("n1", title: "Draft", icon: nil)
            await eventually { environment.notes.state.open?.id == "n1" }
            let started = AsyncSignal()
            let release = AsyncSignal()
            var saves = 0
            environment.notes.flushEditor = {
                saves += 1
                started.signal()
                await release.wait()
                return FlushResult(true)
            }
            func requestChat() {
                if inProject { router.openNewChat(inProject: "proj1") }
                else { router.openNewChat() }
            }
            requestChat()
            await started.wait()
            requestChat()
            release.signal()
            await eventually { environment.notes.state.workspace == .chat }
            XCTAssertEqual(saves, 1)
            XCTAssertEqual(router.selectedTab, .chat)
            XCTAssertNil(environment.chat.state.activeSessionId)
            XCTAssertEqual(environment.chat.state.draftProjectId, inProject ? "proj1" : nil)
        }
    }

    func testOpeningANoteSupersedesPendingProjectChatNavigation() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.openDrawer()
        router.openNewChat(inProject: "proj1")
        // 在项目聊天的网络返回前用户打开了笔记：滞后响应不得夺走工作区或关闭其它切换。
        router.openNote("n9", title: "Opened", icon: "📘")
        await eventually { environment.notes.state.open?.id == "n9" && environment.notes.state.workspace == .notes }
        await settleMainActor()
        XCTAssertEqual(router.selectedTab, .workspace)
        XCTAssertFalse(router.drawerOpen)
    }

    // MARK: - 系统分享

    func testShareUrlPutsTheSharedContentIntoANewChatAndClosesPanels() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.openSearch()
        router.settingsOpen = true
        router.drawerOpen = true
        let photo = LocalFile(uri: "file:///photo", name: "photo.png", mimeType: "image/png", size: 10)
        var requested: [String?] = []
        environment.consumeSharePayloads = { id in
            requested.append(id)
            return [("from share", [photo])]
        }

        let handled = router.handleIncomingURL(try XCTUnwrap(URL(string: "notefable://share?id=abcdef12-3456")))
        XCTAssertTrue(handled)
        await eventually { environment.chat.draft == "from share" && environment.chat.state.files == [photo] }
        XCTAssertEqual(requested, ["abcdef12-3456"])
        XCTAssertEqual(router.selectedTab, .chat)
        XCTAssertFalse(router.settingsOpen)
        XCTAssertFalse(router.drawerOpen)
        XCTAssertEqual(environment.notes.state.workspace, .chat)
        XCTAssertNil(environment.chat.state.activeSessionId)
    }

    func testPendingSharesAreTakenOnceEvenWhenRequestedTwiceAtTheSameTime() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        var calls = 0
        environment.consumeSharePayloads = { _ in
            calls += 1
            // 第一次取到两份按先后顺序排列的分享，之后没有（取走就删）。
            return calls == 1 ? [("first share", []), ("second share", [])] : []
        }

        router.consumePendingShares()
        router.consumePendingShares()
        await eventually { calls == 2 }
        await settleMainActor()
        XCTAssertEqual(environment.chat.draft, "first share\n\nsecond share")
    }

    func testShareUrlWithBadIdIsNotHandledAsAShare() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        var called = false
        environment.consumeSharePayloads = { _ in
            called = true
            return []
        }
        XCTAssertFalse(router.handleIncomingURL(try XCTUnwrap(URL(string: "notefable://share?id=../x"))))
        await settleMainActor()
        XCTAssertFalse(called)
    }

    func testStaleWorkspaceLeaveCallbackDoesNotOverwriteLaterSearchTab() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.openNote("n1", title: "Note", icon: nil)
        await eventually { environment.notes.state.workspace == .notes && environment.notes.state.open?.id == "n1" }

        let flushGate = TestGate()
        environment.notes.flushEditor = {
            await flushGate.pass()
            return FlushResult(true)
        }
        // 先点 Chat（触发异步保存退出），未返回前又切去 Search：保存完后不能把 Search 覆盖回 Chat。
        router.selectTab(.chat)
        await flushGate.entered()
        router.openSearch()
        XCTAssertEqual(router.selectedTab, .search)
        flushGate.open()
        await settleMainActor()
        XCTAssertEqual(router.selectedTab, .search)
    }

    func testIncomingShareWhileEnteringWorkspacePreservesPayloadWithoutSplitBrainTab() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        let readGate = TestGate()
        environment.consumeSharePayloads = { _ in
            await readGate.pass()
            return [("shared note", [])]
        }

        let handled = router.handleIncomingURL(try XCTUnwrap(URL(string: "notefable://share?id=abcdef12-9999")))
        XCTAssertTrue(handled)
        await readGate.entered()

        // 读取磁盘分享期间用户切进工作区打开了笔记，且该笔记保存失败拦截退出。
        router.openNote("n2", title: "Unsaved", icon: nil)
        await eventually { environment.notes.state.workspace == .notes && environment.notes.state.open?.id == "n2" }
        environment.notes.flushEditor = { FlushResult(false) }

        readGate.open()
        await eventually { environment.chat.draft == "shared note" }
        await settleMainActor()
        // 分享内容已留在聊天草稿不丢，同时未保存的笔记拦截退出时，标签页不会错乱切去 .chat。
        XCTAssertEqual(environment.notes.state.workspace, .notes)
        XCTAssertEqual(router.selectedTab, .workspace)
    }

    func testOnIdentityChangedClosesChatFind() async throws {
        let environment = try makeEnvironment()
        let router = AppRouter(app: environment)
        router.chatFind.open()
        XCTAssertTrue(router.chatFind.isOpen)
        router.onIdentityChanged()
        XCTAssertFalse(router.chatFind.isOpen)
    }

    // MARK: - 打包的资源

    func testLoadsBundledAssets() async throws {
        let resources = directory.appendingPathComponent("assets", isDirectory: true)
        try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
        for name in ["system-text.json", "usage-limits.json", "models.json", "emoji.json"] {
            try TextTestSupport.androidAsset(name).write(to: resources.appendingPathComponent(name))
        }
        let l10n = L10n()
        let environment = try makeEnvironment(resources: try XCTUnwrap(Bundle(path: resources.path)), l10n: l10n)

        XCTAssertEqual(environment.usageLimits?.member.chat, try UsageLimits.parse(TextTestSupport.androidAsset("usage-limits.json")).member.chat)

        // 系统文跟着界面语言换。
        let asset = try XCTUnwrap(JSONValue.parse(try TextTestSupport.androidAsset("system-text.json")))
        let japanese = try XCTUnwrap(asset["messages"]?["ja"]?.objectValue)
        let (english, translated) = try XCTUnwrap(
            japanese.compactMap { key, value in value.stringValue.map { (key, $0) } }
                .first { !$0.0.contains("{") && $0.0 != $0.1 }
        )
        XCTAssertEqual(environment.systemText.t(english), english)
        l10n.use(bundle: .main, locale: "ja")
        XCTAssertEqual(environment.systemText.t(english), translated)
        l10n.use(bundle: .main, locale: "en")
        XCTAssertEqual(environment.systemText.t(english), english)

        // 表情目录：界面层给的"画得出来吗"在这里生效。
        environment.emojiGlyphSupported = { $0 != "😀" }
        let catalog = try await environment.loadEmojiCatalog()
        XCTAssertFalse(catalog.emojis.isEmpty)
        XCTAssertNil(catalog.find("1f600"))
    }

    // MARK: - 小实现

    func testDataCacheDropsTheLeastRecentlyUsed() async {
        var cache = DataCache(maxEntries: 2, maxBytes: 10)
        cache.put("a", Data(count: 3))
        cache.put("b", Data(count: 3))
        XCTAssertNotNil(cache.get("a"))
        cache.put("c", Data(count: 3))
        XCTAssertNil(cache.get("b"))
        XCTAssertNotNil(cache.get("a"))
        XCTAssertNotNil(cache.get("c"))
        XCTAssertEqual(cache.totalBytes, 6)

        // 超过总字节数时也丢最久没用的；单个就超限的不存。
        cache.put("d", Data(count: 8))
        XCTAssertEqual(cache.count, 1)
        XCTAssertNotNil(cache.get("d"))
        cache.put("e", Data(count: 11))
        XCTAssertNil(cache.get("e"))
        XCTAssertEqual(cache.totalBytes, 8)

        cache.removeAll()
        XCTAssertEqual(cache.count, 0)
        XCTAssertEqual(cache.totalBytes, 0)
    }

    func testChatSavedStateKeepsDraftAndQuoteInUserDefaults() async {
        let saved = UserDefaultsChatSavedState(defaults: defaults)
        XCTAssertNil(saved.draft)
        saved.draft = "draft"
        saved.quote = "quote"
        let reopened = UserDefaultsChatSavedState(defaults: defaults)
        XCTAssertEqual(reopened.draft, "draft")
        XCTAssertEqual(reopened.quote, "quote")
        reopened.draft = ""
        reopened.quote = nil
        XCTAssertNil(saved.draft)
        XCTAssertNil(saved.quote)
    }
}
