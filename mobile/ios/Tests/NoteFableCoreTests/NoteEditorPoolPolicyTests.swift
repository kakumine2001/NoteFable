import XCTest
@testable import NoteFableCore

final class NoteEditorPoolPolicyTests: XCTestCase {
    func testPoolPolicyKeepsParkedWebViewDuringBackgroundGraceAndReleasesAfterExpiry() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        policy.onBackground(nowMs: 10_000)
        XCTAssertFalse(policy.canPrewarm(at: 10_000))

        let almostExpired = 10_000 + NoteEditorPoolPolicy.backgroundGraceMs - 1_000
        XCTAssertEqual(
            policy.evaluateParkedTimer(nowMs: almostExpired, isParked: true, hasWebView: true, anyAiBusy: false),
            .keep
        )
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: almostExpired, anyAiBusy: false), 1_000)

        // 宽限期内回到前台：保留热壳并按剩余前台空闲时间继续计时。
        XCTAssertEqual(
            policy.onForeground(nowMs: almostExpired, isParked: true, hasWebView: true, anyAiBusy: false),
            .keep
        )
        XCTAssertTrue(policy.canPrewarm(at: almostExpired))
        let expectedIdleRemaining = NoteEditorPoolPolicy.idleTimeoutMs - (almostExpired - 1_000)
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: almostExpired, anyAiBusy: false), expectedIdleRemaining)

        // 再次退到后台且挂起超过 5 分钟：后台定时器释放不预热；回到前台对账时释放并再预热。
        let bgStart = almostExpired + 5_000
        policy.onBackground(nowMs: bgStart)
        let afterGrace = bgStart + NoteEditorPoolPolicy.backgroundGraceMs
        XCTAssertEqual(
            policy.evaluateParkedTimer(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: false),
            .destroyWithoutRewarm
        )
        XCTAssertEqual(
            policy.onForeground(nowMs: afterGrace, isParked: true, hasWebView: true, anyAiBusy: false),
            .destroyAndRewarm
        )
    }

    func testPoolPolicyNeverDestroysActiveEditorOnBackgroundOrMemoryPressure() {
        var policy = NoteEditorPoolPolicy()
        policy.onActivated()
        policy.onBackground(nowMs: 1_000)
        let muchLater = 1_000 + NoteEditorPoolPolicy.idleTimeoutMs * 2
        XCTAssertEqual(
            policy.evaluateParkedTimer(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false),
            .keep
        )
        XCTAssertFalse(policy.onMemoryPressure(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false))
        XCTAssertEqual(
            policy.onForeground(nowMs: muchLater, isParked: false, hasWebView: true, anyAiBusy: false),
            .keep
        )
        XCTAssertFalse(policy.canPrewarm(at: muchLater + 1_000))
        XCTAssertTrue(policy.canPrewarm(at: muchLater + NoteEditorPoolPolicy.memoryPressureCooldownMs))
    }

    func testDeferredMemoryPressureReleaseViaTimerRestartsCooldownAndSuppressesImmediateRewarm() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 0)
        let pressureAt: Int64 = 1_000
        XCTAssertFalse(policy.onMemoryPressure(nowMs: pressureAt, isParked: true, hasWebView: true, anyAiBusy: true))
        XCTAssertTrue(policy.releaseWhenIdle)

        // 后台 AI 任务持续超过原本的 5 分钟冷却期。
        let jobEndedAt = pressureAt + NoteEditorPoolPolicy.memoryPressureCooldownMs + 120_000
        XCTAssertEqual(
            policy.evaluateParkedTimer(nowMs: jobEndedAt - 1_000, isParked: true, hasWebView: true, anyAiBusy: true),
            .keep
        )
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: jobEndedAt - 1_000, anyAiBusy: true), NoteEditorPoolPolicy.busyIdleTimeoutMs)

        // 任务结束触发延迟释放：不立即再预热，并从释放时刻重新起算 5 分钟冷却期。
        XCTAssertEqual(policy.nextParkedTimeoutMs(nowMs: jobEndedAt, anyAiBusy: false), 0)
        XCTAssertEqual(
            policy.evaluateParkedTimer(nowMs: jobEndedAt, isParked: true, hasWebView: true, anyAiBusy: false),
            .destroyWithoutRewarm
        )
        policy.onDestroyed()
        XCTAssertFalse(policy.releaseWhenIdle)
        XCTAssertFalse(policy.canPrewarm(at: jobEndedAt))
        XCTAssertFalse(policy.canPrewarm(at: jobEndedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs - 1))
        XCTAssertTrue(policy.canPrewarm(at: jobEndedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs))
    }

    func testDeferredMemoryPressureReleaseOnForegroundRestartsCooldownAndSuppressesImmediateRewarm() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 0)
        policy.onBackground(nowMs: 1_000)
        let pressureAt: Int64 = 2_000
        XCTAssertFalse(policy.onMemoryPressure(nowMs: pressureAt, isParked: true, hasWebView: true, anyAiBusy: true))
        XCTAssertTrue(policy.releaseWhenIdle)

        // 原冷却期早已过去，回到前台时 AI 已结束：销毁但不立即再预热，并从此刻重新起算 5 分钟冷却期。
        let returnedAt = pressureAt + NoteEditorPoolPolicy.memoryPressureCooldownMs + 180_000
        XCTAssertEqual(
            policy.onForeground(nowMs: returnedAt, isParked: true, hasWebView: true, anyAiBusy: false),
            .destroyWithoutRewarm
        )
        policy.onDestroyed()
        XCTAssertFalse(policy.canPrewarm(at: returnedAt))
        XCTAssertFalse(policy.canPrewarm(at: returnedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs - 1))
        XCTAssertTrue(policy.canPrewarm(at: returnedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs))

        // 打开编辑页清除未兑现的待释放标记。
        policy.onParked(nowMs: returnedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs)
        _ = policy.onMemoryPressure(
            nowMs: returnedAt + NoteEditorPoolPolicy.memoryPressureCooldownMs + 1_000,
            isParked: true,
            hasWebView: true,
            anyAiBusy: true
        )
        XCTAssertTrue(policy.releaseWhenIdle)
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
        XCTAssertEqual(
            policy.onForeground(nowMs: 31 * 60_000, isParked: true, hasWebView: true, anyAiBusy: false),
            .destroyAndRewarm
        )
    }

    func testForegroundParkedProcessTerminationAllowsOneRewarmThenBlocksCrashLoopsForFiveMinutes() {
        var policy = NoteEditorPoolPolicy()
        let window = NoteEditorPoolPolicy.parkedCrashLoopWindowMs

        // 首次在前台收到 webViewWebContentProcessDidTerminate：允许自动再预热一次。
        policy.onParked(nowMs: 1_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 2_000, fromLivenessProbe: false))
        policy.onDestroyed()
        XCTAssertTrue(policy.canPrewarm(at: 2_000))

        // 5 分钟内再次在前台终止：禁止自动再预热并在之后 5 分钟内阻塞自动预热。
        policy.onParked(nowMs: 2_500)
        let secondDeath = 2_000 + window - 1_000
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: secondDeath, fromLivenessProbe: false))
        policy.onDestroyed()
        XCTAssertFalse(policy.canPrewarm(at: secondDeath))
        XCTAssertFalse(policy.canPrewarm(at: secondDeath + window - 1))

        // 连续 5 分钟无前台终止后保护解除，允许正常预热且下一次重新获得一次自动再预热机会。
        let afterWindow = secondDeath + window
        XCTAssertTrue(policy.canPrewarm(at: afterWindow))
        policy.onParked(nowMs: afterWindow)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: afterWindow, fromLivenessProbe: false))
    }

    func testBackgroundReclaimViaLivenessProbeOrBackgroundDelegateDoesNotCountTowardCrashLoopGuard() {
        var policy = NoteEditorPoolPolicy()

        // 前台探活发现后台期间被 Jetsam 回收（fromLivenessProbe = true）：不计入崩溃循环计数，反复发生都正常再预热。
        policy.onParked(nowMs: 1_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 2_000, fromLivenessProbe: true))
        policy.onDestroyed()
        XCTAssertNil(policy.lastParkedProcessDeathMs)

        policy.onParked(nowMs: 3_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 4_000, fromLivenessProbe: true))
        policy.onDestroyed()
        XCTAssertNil(policy.lastParkedProcessDeathMs)
        XCTAssertTrue(policy.canPrewarm(at: 4_000))

        // 后台态收到 webViewWebContentProcessDidTerminate：同样属于后台回收，不计入防循环计数。
        policy.onParked(nowMs: 5_000)
        policy.onBackground(nowMs: 6_000)
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 10_000, fromLivenessProbe: false))
        policy.onDestroyed()
        XCTAssertNil(policy.lastParkedProcessDeathMs)

        // 回到前台后遇到一次真正前台终止 -> 允许再预热；之后再遇探活后台回收不触发保护；第二次前台终止才触发保护。
        _ = policy.onForeground(nowMs: 15_000, isParked: false, hasWebView: false, anyAiBusy: false)
        policy.onParked(nowMs: 15_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 16_000, fromLivenessProbe: false))
        policy.onDestroyed()

        policy.onParked(nowMs: 17_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 18_000, fromLivenessProbe: true))
        policy.onDestroyed()
        XCTAssertTrue(policy.canPrewarm(at: 18_000))

        policy.onParked(nowMs: 19_000)
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 20_000, fromLivenessProbe: false))
        XCTAssertFalse(policy.canPrewarm(at: 20_000))
    }

    func testParkedProcessTerminationDuringMemoryPressureCooldownDoesNotBypassCooldown() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        _ = policy.onMemoryPressure(nowMs: 2_000, isParked: true, hasWebView: true, anyAiBusy: true)
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 3_000, fromLivenessProbe: true))
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 4_000, fromLivenessProbe: false))
        XCTAssertFalse(policy.canPrewarm(at: 4_000))
    }

    func testTheResidentWebViewIsReusedOnlyWithTheIdentityItWasLoadedWith() {
        let now = WebIdentity(settled: true, fingerprint: "a")
        XCTAssertTrue(NoteEmbedIdentity.canReuse(loaded: "a", now: now))
        // 服务端换了设备 Cookie、登录状态变了：整页重新加载、带上现在的 Cookie。
        XCTAssertFalse(NoteEmbedIdentity.canReuse(loaded: "b", now: now))
        // 加载时还没有设备 Cookie 而现在有了：不接着用（网页可能已经被发了别的身份）。
        XCTAssertFalse(NoteEmbedIdentity.canReuse(loaded: nil, now: now))
        // 身份还没确定（网络不稳、第一个请求没成功）而指纹没变：接着用（重新加载同步进去的也是同一组 Cookie），变了不用。
        XCTAssertTrue(NoteEmbedIdentity.canReuse(loaded: "a", now: WebIdentity(settled: false, fingerprint: "a")))
        XCTAssertFalse(NoteEmbedIdentity.canReuse(loaded: "a", now: WebIdentity(settled: false, fingerprint: "b")))
        // 还没确定、两边都没有设备 Cookie：不接着用（重新加载、先等身份）。
        XCTAssertFalse(NoteEmbedIdentity.canReuse(loaded: nil, now: WebIdentity(settled: false, fingerprint: nil)))
        // 服务端出错没签发设备 Cookie、两边都没有：和以前一样接着用。
        XCTAssertTrue(NoteEmbedIdentity.canReuse(loaded: nil, now: WebIdentity(settled: true, fingerprint: nil)))
    }

    func testColdLoadsWaitForTheIdentityAndTheWarmUpNeedsASettledDeviceCookie() {
        XCTAssertTrue(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled: false, fingerprint: nil)))
        XCTAssertTrue(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled: false, fingerprint: "old")))
        XCTAssertFalse(NoteEmbedIdentity.mustWaitBeforeLoad(WebIdentity(settled: true, fingerprint: "a")))
        XCTAssertTrue(NoteEmbedIdentity.canPrewarm(WebIdentity(settled: true, fingerprint: "a")))
        XCTAssertFalse(NoteEmbedIdentity.canPrewarm(WebIdentity(settled: true, fingerprint: nil)))
        XCTAssertFalse(NoteEmbedIdentity.canPrewarm(WebIdentity(settled: false, fingerprint: "old")))
    }

    func testTheCanvasProposalPreviewOpensInPlaceOnlyThroughASafeScript() {
        let script = NoteEmbedScripts.proposalPreviewOpen(id: "prop_1")
        XCTAssertNotNil(script)
        XCTAssertTrue(script?.contains(#"e.proposalPreview({"action":"open","id":"prop_1"})"#) == true)
        XCTAssertTrue(script?.contains("return 'loading'") == true)
        XCTAssertTrue(script?.contains("return 'unsupported'") == true)
        // 网页不认的 id 不进脚本。
        for bad in ["", "bad id", "a'b", "x\"y", "../p", String(repeating: "a", count: 121)] {
            XCTAssertNil(NoteEmbedScripts.proposalPreviewOpen(id: bad))
        }
        XCTAssertEqual(NoteEmbedScripts.proposalPreviewAnswer("shown"), true)
        XCTAssertEqual(NoteEmbedScripts.proposalPreviewAnswer("unsupported"), false)
        XCTAssertEqual(NoteEmbedScripts.proposalPreviewAnswer("refused"), false)
        XCTAssertNil(NoteEmbedScripts.proposalPreviewAnswer("loading"))
        XCTAssertNil(NoteEmbedScripts.proposalPreviewAnswer(nil))
    }
}
