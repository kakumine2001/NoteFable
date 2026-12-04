import XCTest
@testable import NoteFableCore

final class NoteEditorPoolPolicyTests: XCTestCase {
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

        // 再次退到后台且挂起超过 5 分钟：回到前台对账时立即释放。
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

    func testParkedProcessDeathAllowsOneAutomaticRewarmThenBlocksCrashLoopsForFiveMinutes() {
        var policy = NoteEditorPoolPolicy()
        let window = NoteEditorPoolPolicy.parkedCrashLoopWindowMs

        // 首次在前台停靠进程死亡：允许自动再预热一次。
        policy.onParked(nowMs: 1_000)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: 2_000))
        policy.onDestroyed()
        XCTAssertTrue(policy.canPrewarm(at: 2_000))

        // 5 分钟内再次死亡：禁止自动再预热并在之后 5 分钟内阻塞自动预热。
        policy.onParked(nowMs: 2_500)
        let secondDeath = 2_000 + window - 1_000
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: secondDeath))
        policy.onDestroyed()
        XCTAssertFalse(policy.canPrewarm(at: secondDeath))
        XCTAssertFalse(policy.canPrewarm(at: secondDeath + window - 1))

        // 连续 5 分钟无死亡后保护解除，允许正常预热且下一次死亡重新获得一次自动再预热机会。
        let afterWindow = secondDeath + window
        XCTAssertTrue(policy.canPrewarm(at: afterWindow))
        policy.onParked(nowMs: afterWindow)
        XCTAssertTrue(policy.onParkedProcessTerminated(nowMs: afterWindow))
    }

    func testParkedProcessDeathInBackgroundDoesNotRewarmImmediatelyAndStillTracksCrashWindow() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        policy.onBackground(nowMs: 2_000)

        // 后台中死亡不立刻触发前台预热，但记下死亡时刻。
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 10_000))
        policy.onDestroyed()

        // 回到前台后可正常预热一次；若 5 分钟内再次停靠死亡则进入防循环保护。
        _ = policy.onForeground(nowMs: 20_000, isParked: false, hasWebView: false, anyAiBusy: false)
        XCTAssertTrue(policy.canPrewarm(at: 20_000))
        policy.onParked(nowMs: 20_000)
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 30_000))
        XCTAssertFalse(policy.canPrewarm(at: 30_000))
    }

    func testParkedProcessDeathDuringMemoryPressureCooldownDoesNotBypassCooldown() {
        var policy = NoteEditorPoolPolicy()
        policy.onParked(nowMs: 1_000)
        _ = policy.onMemoryPressure(nowMs: 2_000, isParked: true, hasWebView: true, anyAiBusy: true)
        XCTAssertFalse(policy.onParkedProcessTerminated(nowMs: 3_000))
        XCTAssertFalse(policy.canPrewarm(at: 3_000))
    }
}
