import XCTest
@testable import NoteFableCore

final class NoteEditorPoolPolicyTests: XCTestCase {
    private func cookie(
        name: String,
        value: String,
        domain: String = "app.notefable.com",
        path: String = "/",
        expiresAt: Int64 = StoredCookie.MAX_DATE
    ) -> StoredCookie {
        StoredCookie(
            name: name,
            value: value,
            expiresAt: expiresAt,
            domain: domain,
            path: path,
            secure: true,
            httpOnly: true,
            hostOnly: true
        )
    }

    func testIdentityCookiesRecognizeDeviceAndSessionTokensIncludingChunks() {
        XCTAssertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("notefable_device"))
        XCTAssertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.session-token"))
        XCTAssertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("__Secure-authjs.session-token"))
        XCTAssertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.session-token.0"))
        XCTAssertTrue(NoteEmbedIdentityCookies.isIdentityCookieName("__Secure-authjs.session-token.1"))

        XCTAssertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.csrf-token"))
        XCTAssertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("__Host-authjs.csrf-token"))
        XCTAssertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("authjs.callback-url"))
        XCTAssertFalse(NoteEmbedIdentityCookies.isIdentityCookieName("notefable_native_nonce"))

        XCTAssertFalse(NoteEmbedIdentityCookies.hasIdentityCookie([]))
        XCTAssertFalse(NoteEmbedIdentityCookies.hasIdentityCookie([cookie(name: "authjs.csrf-token", value: "abc")]))
        XCTAssertFalse(NoteEmbedIdentityCookies.hasIdentityCookie([cookie(name: "notefable_device", value: "   ")]))
        XCTAssertTrue(NoteEmbedIdentityCookies.hasIdentityCookie([cookie(name: "notefable_device", value: "dev-1")]))
        XCTAssertTrue(NoteEmbedIdentityCookies.hasIdentityCookie([cookie(name: "__Secure-authjs.session-token.0", value: "chunk")]))
    }

    func testIdentityFingerprintIsOrderIndependentAndDetectsRotation() {
        XCTAssertNil(NoteEmbedIdentityCookies.identityFingerprint([cookie(name: "authjs.csrf-token", value: "csrf")]))
        let device = cookie(name: "notefable_device", value: "dev-1")
        let session = cookie(name: "__Secure-authjs.session-token", value: "sess-1")
        let csrf = cookie(name: "authjs.csrf-token", value: "ignored")
        let fp1 = NoteEmbedIdentityCookies.identityFingerprint([device, session, csrf])
        let fp2 = NoteEmbedIdentityCookies.identityFingerprint([session, device])
        XCTAssertEqual(fp1, fp2)

        let rotated = NoteEmbedIdentityCookies.identityFingerprint([cookie(name: "notefable_device", value: "dev-2"), session])
        XCTAssertNotEqual(fp1, rotated)
    }

    func testAllCookiesSnapshotTracksOrderCookiesAndAiConsent() {
        let c1 = cookie(name: "notefable_device", value: "dev-1")
        let c2 = cookie(name: "authjs.csrf-token", value: "csrf-1")
        let snap1 = NoteEmbedIdentityCookies.allCookiesSnapshot(baseURL: "https://app.notefable.com", cookies: [c1, c2], aiConsentGranted: true)
        let snap2 = NoteEmbedIdentityCookies.allCookiesSnapshot(baseURL: "https://app.notefable.com", cookies: [c2, c1], aiConsentGranted: true)
        XCTAssertEqual(snap1, snap2)

        let snapDenied = NoteEmbedIdentityCookies.allCookiesSnapshot(baseURL: "https://app.notefable.com", cookies: [c1, c2], aiConsentGranted: false)
        XCTAssertNotEqual(snap1, snapDenied)

        let snapRotated = NoteEmbedIdentityCookies.allCookiesSnapshot(
            baseURL: "https://app.notefable.com",
            cookies: [cookie(name: "notefable_device", value: "dev-2"), c2],
            aiConsentGranted: true
        )
        XCTAssertNotEqual(snap1, snapRotated)
    }

    func testWarmupPolicyRunsInParallelWithPersistedCookieAndWaitsOnFirstInstallOrSignOut() {
        // 首次安装无身份 Cookie：等待列表拿到身份后再预热。
        XCTAssertFalse(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: false, hasIdentityCookie: false, identitySettled: false, identityChanges: 0))
        XCTAssertTrue(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: true, hasIdentityCookie: true, identitySettled: true, identityChanges: 0))

        // 已有持久化有效 Cookie 的冷启动：与页面列表并行预热。
        XCTAssertTrue(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: false, hasIdentityCookie: true, identitySettled: false, identityChanges: 0))

        // 登录成功后 IdentityGate 已 settled：可并行预热。
        XCTAssertTrue(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: false, hasIdentityCookie: true, identitySettled: true, identityChanges: 1))

        // 退出登录 / 删除账号后：旧 notefable_device 仍在 jar 中且 IdentityGate 已重置 -> 必须等列表拿到新匿名身份。
        XCTAssertFalse(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: false, hasIdentityCookie: true, identitySettled: false, identityChanges: 1))
        XCTAssertTrue(NoteEmbedWarmupPolicy.canPrewarm(notesLoaded: true, hasIdentityCookie: true, identitySettled: true, identityChanges: 1))
    }

    func testPoolPolicyKeepsParkedWebViewDuringBackgroundGraceAndReleasesAfterExpiry() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        policy.onBackground(nowMs: 10_000)
        XCTAssertFalse(policy.canPrewarm(at: 10_000))

        let almostExpired = 10_000 + NoteEditorPoolPolicy.backgroundGraceMs - 1_000
        XCTAssertFalse(policy.shouldDestroyOnTimer(nowMs: almostExpired, isParked: true, hasWebView: true, anyAiBusy: false))
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: almostExpired, anyAiBusy: false), 1_000)

        // 宽限期内回到前台：保留热壳并按剩余前台空闲时间继续计时。
        XCTAssertFalse(policy.onForeground(nowMs: almostExpired, isParked: true, hasWebView: true, anyAiBusy: false))
        XCTAssertTrue(policy.canPrewarm(at: almostExpired))
        let expectedIdleRemaining = NoteEditorPoolPolicy.idleTimeoutMs - (almostExpired - 1_000)
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: almostExpired, anyAiBusy: false), expectedIdleRemaining)

        // 再次退到后台且挂起超过 5 分钟：回到前台时立即释放。
        let bgStart = almostExpired + 5_000
        policy.onBackground(nowMs: bgStart)
        let afterGrace = bgStart + NoteEditorPoolPolicy.backgroundGraceMs
        XCTAssertTrue(policy.shouldDestroyOnTimer(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: false))
        XCTAssertTrue(policy.onForeground(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: false))
    }

    func testPoolPolicyNeverDestroysActiveEditorOnBackgroundOrMemoryPressure() {
        var policy = NoteEditorPoolPolicy()
        policy.onActivated()
        policy.onBackground(nowMs: 1_000)
        let muchLater = 1_000 + NoteEditorPoolPolicy.idleTimeoutMs * 2
        XCTAssertFalse(policy.shouldDestroyOnTimer(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false))
        XCTAssertFalse(policy.onMemoryPressure(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false))
        XCTAssertFalse(policy.onForeground(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false))
        XCTAssertFalse(policy.canPrewarm(at: muchLater + 1_000))
        XCTAssertTrue(policy.canPrewarm(at: muchLater + NoteEditorPoolPolicy.memoryPressureCooldownMs))
    }

    func testPoolPolicyProtectsBackgroundAiGenerationThenReleasesWhenIdle() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 0)
        policy.onBackground(nowMs: 1_000)
        let afterGrace = 1_000 + NoteEditorPoolPolicy.backgroundGraceMs + 60_000

        XCTAssertFalse(policy.shouldDestroyOnTimer(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: true))
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: afterGrace, anyAiBusy: true), NoteEditorPoolPolicy.busyIdleTimeoutMs)
        XCTAssertFalse(policy.onMemoryPressure(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: true))
        XCTAssertTrue(policy.releaseWhenIdle)

        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: afterGrace + 1_000, anyAiBusy: false), 0)
        XCTAssertTrue(policy.shouldDestroyOnTimer(nowMs: afterGrace + 1_000, isParked: true, hasWebView: true, anyAiBusy: false))

        policy.onActivated()
        XCTAssertFalse(policy.releaseWhenIdle)
    }

    func testPoolPolicyReleasesParkedWebViewOnMemoryPressureAndRespectsCooldown() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        XCTAssertTrue(policy.onMemoryPressure(nowMs: 2_000, isParked: true, hasWebView: true, anyAiBusy: false))
        policy.onDestroyed()
        XCTAssertFalse(policy.canPrewarm(at: 2_000 + NoteEditorPoolPolicy.memoryPressureCooldownMs - 1))
        XCTAssertTrue(policy.canPrewarm(at: 2_000 + NoteEditorPoolPolicy.memoryPressureCooldownMs))
    }

    func testPoolPolicyExpiresForegroundIdleAcrossBriefBackgroundRoundTrip() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 0)
        policy.onBackground(nowMs: 28 * 60_000)
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: 28 * 60_000, anyAiBusy: false), 2 * 60_000)
        XCTAssertTrue(policy.onForeground(nowMs: 31 * 60_000, isParked: true, hasWebView: true, anyAiBusy: false))
    }

    func testCookieSyncTrackerDetectsMatchAndInvalidation() {
        var tracker = EmbedCookieSyncTracker()
        XCTAssertFalse(tracker.isSynced("snap-a"))
        tracker.markSynced("snap-a")
        XCTAssertTrue(tracker.isSynced("snap-a"))
        XCTAssertFalse(tracker.isSynced("snap-b"))
        tracker.invalidate()
        XCTAssertFalse(tracker.isSynced("snap-a"))
    }
}
