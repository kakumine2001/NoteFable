import Foundation
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import NoteFableCore

/// 冷启动时闸门是否一开始就放开（IdentityGate 的 IdentityMemory；Android 的 IdentityGateColdStartTest）。
final class IdentityGateColdStartTests: XCTestCase {
    private let site = URL(string: testBaseUrl + "/")!

    /// 没带设备 Cookie 的请求各签发一个新身份；每个请求都停在服务端，等 [release]。
    private final class Server: @unchecked Sendable {
        private let lock = NSLock()
        private var minted = 0
        private var devices: [String?] = []
        let firstArrived = AsyncSignal()
        let bothArrived = AsyncSignal()
        let release = AsyncSignal()

        var seen: [String?] { lock.withLock { devices } }

        func handle(_ request: FakeTransport.Recorded) async -> FakeTransport.Reply {
            let device = request.header("Cookie")?.components(separatedBy: "; ")
                .first { $0.hasPrefix("notefable_device=") }.map { String($0.dropFirst("notefable_device=".count)) }
            let count: Int = lock.withLock {
                devices.append(device)
                return devices.count
            }
            if count == 1 { firstArrived.signal() }
            if count == 2 { bothArrived.signal() }
            await release.wait()
            var reply = FakeTransport.Reply(#"{"sessions":[],"pages":[],"groups":[]}"#)
            guard device == nil else { return reply }
            let id: String = lock.withLock {
                minted += 1
                return "d\(minted)"
            }
            reply.headers["Set-Cookie"] = "notefable_device=\(id); Path=/; Max-Age=31536000"
            return reply
        }
    }

    private func makeApi(_ transport: FakeTransport, cookies: CookieStore, memory: IdentityMemory) -> NoteFableApi {
        NoteFableApi(baseUrl: testBaseUrl, cookieStore: cookies, transport: transport, acceptLanguage: { "en" }, identityMemory: memory)
    }

    private func store(_ cookies: [StoredCookie]) -> MemoryCookieStore {
        let store = MemoryCookieStore()
        store.saveFromResponse(site, cookies)
        return store
    }

    func testAFreshInstallStartsUnsettledAndRemembersTheIdentityTheFirstResponseSettled() async throws {
        let server = Server()
        let transport = FakeTransport()
        transport.respond { await server.handle($0) }
        let jar = MemoryCookieStore()
        let memory = MemoryIdentityMemory()
        let api = makeApi(transport, cookies: jar, memory: memory)
        XCTAssertFalse(api.identityGate.isSettled)

        let sessions = Task { try await api.sessions() }
        await server.firstArrived.wait()
        let notes = Task { try await api.notes() }
        try await Task.sleep(nanoseconds: 200_000_000)
        // 第一个请求还没回来：第二个请求被闸门拦着。
        XCTAssertEqual(transport.requestCount, 1)
        server.release.signal()
        _ = try await sessions.value
        _ = try await notes.value
        XCTAssertEqual(server.seen, [nil, "d1"])
        XCTAssertTrue(api.identityGate.isSettled)
        XCTAssertNotNil(memory.settledIdentity)
        XCTAssertEqual(memory.settledIdentity, IdentityGate.fingerprint(jar, url: site))
    }

    func testAReturningLaunchWithTheRememberedIdentityLoadsInParallelRightAway() async throws {
        let server = Server()
        let transport = FakeTransport()
        transport.respond { await server.handle($0) }
        let jar = store([StoredCookie(name: "notefable_device", value: "d0", domain: "notefable.test")])
        let memory = MemoryIdentityMemory(IdentityGate.fingerprint(jar, url: site))
        let api = makeApi(transport, cookies: jar, memory: memory)
        XCTAssertTrue(api.identityGate.isSettled)

        let sessions = Task { try await api.sessions() }
        let notes = Task { try await api.notes() }
        // 两个请求都到了服务端（第一个还停着）：没有排队。
        await server.bothArrived.wait()
        server.release.signal()
        _ = try await sessions.value
        _ = try await notes.value
        XCTAssertEqual(server.seen, ["d0", "d0"])
    }

    func testStaysUnsettledWhenTheStoredCookiesDoNotMatchWhatWasRemembered() {
        func gate(_ jar: CookieStore, _ memory: IdentityMemory) -> IdentityGate {
            let site = self.site
            return IdentityGate(host: "notefable.test", currentIdentity: { IdentityGate.fingerprint(jar, url: site) }, memory: memory)
        }
        let device = StoredCookie(name: "notefable_device", value: "d0", domain: "notefable.test")
        let session = StoredCookie(name: "__Secure-authjs.session-token", value: "jwt", domain: "notefable.test")

        // 升级后第一次启动：Cookie 在，但还没记过指纹。
        XCTAssertFalse(gate(store([device]), MemoryIdentityMemory()).isSettled)

        let signedIn = store([device, session])
        let remembered = IdentityGate.fingerprint(signedIn, url: site)
        XCTAssertTrue(gate(signedIn, MemoryIdentityMemory(remembered)).isSettled)

        // 会话 Cookie 过期了（服务端会把设备 Cookie 指向的账号行换成新的匿名身份）：第一个请求单独走。
        XCTAssertFalse(gate(store([device]), MemoryIdentityMemory(remembered)).isSettled)

        // 设备 Cookie 换了、过期了、或只剩别的站的：都不算。
        let anonymous = IdentityGate.fingerprint([device])
        var other = device
        other.value = "d9"
        XCTAssertFalse(gate(store([other, session]), MemoryIdentityMemory(remembered)).isSettled)
        var expired = device
        expired.expiresAt = Int64(Date().timeIntervalSince1970 * 1000) - 1000
        let expiredStore = MemoryCookieStore()
        expiredStore.saveFromResponse(site, [device])
        expiredStore.saveFromResponse(site, [expired])
        XCTAssertFalse(gate(expiredStore, MemoryIdentityMemory(anonymous)).isSettled)
        let elsewhere = MemoryCookieStore()
        elsewhere.saveFromResponse(URL(string: "https://other.test/")!, [StoredCookie(name: "notefable_device", value: "d0", domain: "other.test")])
        XCTAssertFalse(gate(elsewhere, MemoryIdentityMemory(anonymous)).isSettled)
        XCTAssertFalse(gate(MemoryCookieStore(), MemoryIdentityMemory(remembered)).isSettled)
        // 没有存储（单元测试、旧的构造方式）时从"未确定"开始。
        XCTAssertFalse(IdentityGate(host: "notefable.test", currentIdentity: { remembered }).isSettled)
    }

    func testResetForgetsTheRememberedIdentitySoTheNextLaunchRunsTheFirstRequestAlone() async throws {
        let transport = FakeTransport()
        transport.enqueue(#"{"csrfToken":"t"}"#)
        transport.enqueue("", status: 302, headers: ["Location": testBaseUrl])
        let jar = store([
            StoredCookie(name: "notefable_device", value: "d0", domain: "notefable.test"),
            StoredCookie(name: "authjs.session-token", value: "jwt", domain: "notefable.test"),
        ])
        let memory = MemoryIdentityMemory(IdentityGate.fingerprint(jar, url: site))
        let api = makeApi(transport, cookies: jar, memory: memory)
        XCTAssertTrue(api.identityGate.isSettled)
        try await api.signOut()
        XCTAssertFalse(api.identityGate.isSettled)
        XCTAssertNil(memory.settledIdentity)
        // App 被杀掉后再启动：设备 Cookie 还在（指向已登录的账号），但指纹已经清掉，第一个请求单独走。
        XCTAssertFalse(makeApi(FakeTransport(), cookies: jar, memory: memory).identityGate.isSettled)
    }

    func testARequestInFlightAcrossAResetDoesNotRememberTheOldIdentity() async throws {
        let memory = MemoryIdentityMemory()
        let gate = IdentityGate(host: "notefable.test", currentIdentity: { "old" }, memory: memory)
        let url = URL(string: "https://notefable.test/api/sessions")!
        // 登录发生在请求途中：这个请求带回的是旧身份，既不能标成已确定，也不能记下来。
        try await gate.run(for: url) { gate.reset() }
        XCTAssertFalse(gate.isSettled)
        XCTAssertNil(memory.settledIdentity)
        // 网络错误也不记。
        _ = try? await gate.run(for: url) { throw URLError(.timedOut) }
        XCTAssertNil(memory.settledIdentity)
        try await gate.run(for: url) {}
        XCTAssertTrue(gate.isSettled)
        XCTAssertEqual(memory.settledIdentity, "old")
    }

    func testOnlyASuccessfulResponseIsRememberedForTheNextLaunch() async throws {
        let transport = FakeTransport()
        transport.enqueue("{}", status: 503)
        transport.enqueue(#"{"sessions":[]}"#)
        let jar = store([StoredCookie(name: "notefable_device", value: "d0", domain: site.host!)])
        let memory = MemoryIdentityMemory()
        memory.settledIdentity = "stale"
        let api = makeApi(transport, cookies: jar, memory: memory)
        XCTAssertFalse(api.identityGate.isSettled)
        // 服务端出错（可能还没认这组 Cookie）：这次照旧放开，但不记，下次启动第一个请求还是单独走。
        _ = try? await api.sessions()
        XCTAssertTrue(api.identityGate.isSettled)
        XCTAssertNil(memory.settledIdentity)
        api.identityGate.reset()
        _ = try await api.sessions()
        XCTAssertEqual(memory.settledIdentity, IdentityGate.fingerprint(jar, url: site))
    }

    func testAccountReadsNeitherQueueNorSettleTheGate() async throws {
        let memory = MemoryIdentityMemory()
        let gate = IdentityGate(host: "notefable.test", currentIdentity: { "linked-device" }, memory: memory)
        // 退出后：GET /api/account 不签发新的设备 Cookie，它回来不能让闸门打开，也不能记下旧的设备 Cookie。
        try await gate.run(for: URL(string: "https://notefable.test/api/account")!) {}
        XCTAssertFalse(gate.isSettled)
        XCTAssertNil(memory.settledIdentity)
        try await gate.run(for: URL(string: "https://notefable.test/api/sessions")!) {}
        XCTAssertTrue(gate.isSettled)
    }

    func testFingerprintsDependOnTheDeviceCookieAndSignInStateOnly() {
        func cookie(_ name: String, _ value: String) -> StoredCookie {
            StoredCookie(name: name, value: value, domain: "n.test")
        }
        let anonymous = IdentityGate.fingerprint([cookie("notefable_device", "a")])
        XCTAssertNotNil(anonymous)
        XCTAssertEqual(anonymous, IdentityGate.fingerprint([cookie("notefable_device", "a"), cookie("notefable-locale", "ja")]))
        let signedIn = IdentityGate.fingerprint([cookie("notefable_device", "a"), cookie("authjs.session-token.0", "x")])
        XCTAssertNotEqual(anonymous, signedIn)
        // 会话 Cookie 续期（值变了）不影响指纹。
        XCTAssertEqual(signedIn, IdentityGate.fingerprint([cookie("notefable_device", "a"), cookie("authjs.session-token.0", "y")]))
        XCTAssertNotEqual(anonymous, IdentityGate.fingerprint([cookie("notefable_device", "b")]))
        XCTAssertNil(IdentityGate.fingerprint([cookie("authjs.session-token", "x")]))
        // 存的是散列（16 位十六进制），和 Android 用同一个算法。
        XCTAssertEqual(anonymous?.count, 16)
        XCTAssertEqual(anonymous?.allSatisfy { $0.isHexDigit && !$0.isUppercase }, true)
    }

    func testUserDefaultsMemoryRoundTrips() throws {
        let suite = "identity-gate-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let memory = UserDefaultsIdentityMemory(defaults: defaults)
        XCTAssertNil(memory.settledIdentity)
        memory.settledIdentity = "abc"
        XCTAssertEqual(UserDefaultsIdentityMemory(defaults: defaults).settledIdentity, "abc")
        memory.settledIdentity = nil
        XCTAssertNil(defaults.object(forKey: UserDefaultsIdentityMemory.key))
    }
}
