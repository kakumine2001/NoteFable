import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import NoteFableCore

private final class InMemoryAiConsentStorage: AiConsentStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var value: Bool

    init(_ initial: Bool = false) {
        self.value = initial
    }

    func read() -> Bool {
        lock.withLock { value }
    }

    func write(_ granted: Bool) {
        lock.withLock { value = granted }
    }
}

final class AiConsentTests: XCTestCase {
    @MainActor
    func testConsentBeforeAutoSelectionDisclosureRequiresNewAgreement() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "notefable.ai_consent.v2")
        defaults.set(true, forKey: "notefable.ai_consent.v3")
        let store = AiConsentStore(defaults: defaults)
        XCTAssertFalse(store.flag.granted)
        var started = false
        store.require { started = true }
        XCTAssertFalse(started)
        XCTAssertTrue(store.isPromptPresented)
        store.allow()
        XCTAssertTrue(started)
        XCTAssertTrue(defaults.bool(forKey: "notefable.ai_consent.v4"))
        XCTAssertTrue(AiConsentStore(defaults: defaults).granted)
    }

    @MainActor
    func testDefaultsToFalseQueuesActionsAndRunsOnAllow() {
        let storage = InMemoryAiConsentStorage(false)
        let store = AiConsentStore(storage: storage)
        var changes: [Bool] = []
        store.onChange = { changes.append($0) }

        XCTAssertFalse(store.granted)
        XCTAssertFalse(store.flag.granted)
        XCTAssertFalse(store.isPromptPresented)

        var ran = 0
        var declined = 0
        store.require({ ran += 1 }, onDecline: { declined += 1 })
        XCTAssertEqual(ran, 0)
        XCTAssertTrue(store.isPromptPresented)

        store.allow()
        XCTAssertTrue(store.granted)
        XCTAssertTrue(store.flag.granted)
        XCTAssertTrue(storage.read())
        XCTAssertFalse(store.isPromptPresented)
        XCTAssertEqual(ran, 1)
        XCTAssertEqual(declined, 0)
        XCTAssertEqual(changes, [true])

        // Already granted: runs synchronously without showing the sheet.
        store.require({ ran += 1 })
        XCTAssertEqual(ran, 2)
        XCTAssertFalse(store.isPromptPresented)
    }

    @MainActor
    func testDeclineCancelsQueuedActionsAndRevocationPersists() {
        let storage = InMemoryAiConsentStorage(false)
        let store = AiConsentStore(storage: storage)
        var changes: [Bool] = []
        store.onChange = { changes.append($0) }

        var ran = 0
        var declined = 0
        store.require({ ran += 1 }, onDecline: { declined += 1 })
        store.decline()

        XCTAssertFalse(store.granted)
        XCTAssertFalse(store.isPromptPresented)
        XCTAssertEqual(ran, 0)
        XCTAssertEqual(declined, 1)
        XCTAssertEqual(changes, [])

        // Grant then revoke via Settings toggle.
        store.setGranted(true)
        XCTAssertTrue(store.granted)
        XCTAssertTrue(store.flag.granted)
        XCTAssertTrue(storage.read())

        store.setGranted(false)
        XCTAssertFalse(store.granted)
        XCTAssertFalse(store.flag.granted)
        XCTAssertFalse(storage.read())
        XCTAssertEqual(changes, [true, false])
    }

    func testNoteFableHttpAttachesDeniedHeaderOnlyWhenNotGrantedOnSameOrigin() async throws {
        var recorded: [HTTPRequest] = []
        let transport = MockHTTPTransport { request in
            recorded.append(request)
            let response = HTTPURLResponse(url: request.url, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (Data("{}".utf8), response)
        }
        let flag = AiConsentFlag(false)
        let http = NoteFableHttp(
            baseUrl: "https://app.notefable.com",
            transport: transport,
            cookieStore: MemoryCookieStore(),
            acceptLanguage: { "en" },
            aiConsentGranted: { flag.granted }
        )

        _ = try await http.execute(try http.request("GET", "/api/search?q=test"))
        XCTAssertEqual(recorded.last?.header(AiConsentDefaults.headerName), AiConsentDefaults.deniedValue)

        // Third-party origin never receives the opt-out header.
        let external = HTTPRequest(method: "GET", url: URL(string: "https://cdn.example.com/file.png")!)
        _ = try await http.execute(external)
        XCTAssertNil(recorded.last?.header(AiConsentDefaults.headerName))

        // After consent is granted, header is omitted.
        flag.set(true)
        _ = try await http.execute(try http.request("GET", "/api/search?q=test"))
        XCTAssertNil(recorded.last?.header(AiConsentDefaults.headerName))
    }

    func testDeniedCookieAndEmbedBridgeScripts() throws {
        let httpsUrl = try XCTUnwrap(URL(string: "https://app.notefable.com"))
        let cookie = try XCTUnwrap(AiConsentCookie.denied(for: httpsUrl))
        XCTAssertEqual(cookie.name, AiConsentDefaults.cookieName)
        XCTAssertEqual(cookie.value, AiConsentDefaults.deniedValue)
        XCTAssertEqual(cookie.domain, "app.notefable.com")
        XCTAssertTrue(cookie.isSecure)

        XCTAssertEqual(EmbedMessage.parse(#"{"type":"requestAiConsent"}"#), .requestAiConsent)

        let deniedBootstrap = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en", aiConsent: false)
        XCTAssertTrue(deniedBootstrap.contains("canRequestAiConsent:function(){return true}"))
        XCTAssertTrue(deniedBootstrap.contains("aiConsent:function(){return false}"))

        let grantedBootstrap = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en", aiConsent: true)
        XCTAssertTrue(grantedBootstrap.contains("aiConsent:function(){return true}"))
        XCTAssertTrue(NoteEmbedScripts.aiConsent(true).contains("aiConsent(true)"))
        XCTAssertTrue(NoteEmbedScripts.aiConsent(false).contains("aiConsent(false)"))
    }

    @MainActor
    func testAppRouterGatesAiGenerateAndSlidesWizardUntilConsent() throws {
        let suite = "AiConsentTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }

        let env = AppEnvironment(
            config: AppConfig(baseURL: "https://example.test", siteURL: "https://example.test"),
            defaults: defaults
        )
        let router = AppRouter(app: env)
        XCTAssertFalse(env.aiConsent.granted)

        router.openAiGenerate(AiGenerateTarget(kind: .note))
        XCTAssertTrue(env.aiConsent.isPromptPresented)
        XCTAssertNil(env.notes.state.aiGenerate)

        env.aiConsent.decline()
        XCTAssertFalse(env.aiConsent.isPromptPresented)
        XCTAssertNil(env.notes.state.aiGenerate)

        router.openAiGenerate(AiGenerateTarget(kind: .slides, prompt: "Old account", autoStart: true))
        env.notes.onIdentityChanged()
        env.aiConsent.allow()
        XCTAssertNil(env.notes.state.aiGenerate)
        env.aiConsent.setGranted(false)

        router.openSlidesWizard(.new())
        XCTAssertTrue(env.aiConsent.isPromptPresented)
        XCTAssertNil(env.notes.state.slidesWizard)

        env.aiConsent.allow()
        XCTAssertTrue(env.aiConsent.granted)
        XCTAssertNotNil(env.notes.state.slidesWizard)
    }
}

private final class MockHTTPTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (HTTPRequest) async throws -> (Data, HTTPURLResponse)

    init(handler: @escaping @Sendable (HTTPRequest) async throws -> (Data, HTTPURLResponse)) {
        self.handler = handler
    }

    func send(_ request: HTTPRequest) async throws -> (Data, HTTPURLResponse) {
        try await handler(request)
    }

    func upload(
        _ request: HTTPRequest,
        onProgress: @escaping @Sendable (_ sent: Int64, _ total: Int64) -> Void
    ) async throws -> (Data, HTTPURLResponse) {
        try await handler(request)
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        throw UnsupportedOperationError()
    }
}
