import Foundation

/// 常驻 `/note-embed` WKWebView 的后台宽限期、空闲过期、内存压力与停靠进程崩溃防循环策略
/// （与 Android `NoteEmbedPoolPolicy` 同规则）。
/// 使用单调时钟毫秒值（`ContinuousClock`），iOS 后台挂起期间时钟照常前进，回到前台时能准确判断是否超过约 5 分钟宽限期。
struct NoteEditorPoolPolicy: Equatable, Sendable {
    enum ParkedReleaseAction: Equatable, Sendable {
        /// 保留当前停靠的 WKWebView。
        case keep
        /// 销毁并立即触发前台再预热（后台宽限期到期或 30 分钟空闲换新）。
        case destroyAndRewarm
        /// 销毁但不立即再预热（后台定时到期、冷却期内，或延迟的内存警告释放重设冷却期后）。
        case destroyWithoutRewarm
    }

    static let backgroundGraceMs: Int64 = 300_000
    static let idleTimeoutMs: Int64 = 1_800_000
    static let busyIdleTimeoutMs: Int64 = 360_000
    static let memoryPressureCooldownMs: Int64 = 300_000
    static let parkedCrashLoopWindowMs: Int64 = 300_000

    let backgroundGraceMs: Int64
    let idleTimeoutMs: Int64
    let busyIdleTimeoutMs: Int64
    let memoryPressureCooldownMs: Int64
    let parkedCrashLoopWindowMs: Int64

    private(set) var inBackground = false
    private(set) var backgroundedAtMs: Int64?
    private(set) var parkedAtMs: Int64?
    private(set) var prewarmBlockedUntilMs: Int64?
    private(set) var lastParkedProcessDeathMs: Int64?
    private(set) var crashLoopBlockedUntilMs: Int64?
    /// 收到系统内存警告时如果正有后台 AI 生成任务，等任务一结束立即释放（打开编辑页时清除）。
    private(set) var releaseWhenIdle = false

    init(
        backgroundGraceMs: Int64 = NoteEditorPoolPolicy.backgroundGraceMs,
        idleTimeoutMs: Int64 = NoteEditorPoolPolicy.idleTimeoutMs,
        busyIdleTimeoutMs: Int64 = NoteEditorPoolPolicy.busyIdleTimeoutMs,
        memoryPressureCooldownMs: Int64 = NoteEditorPoolPolicy.memoryPressureCooldownMs,
        parkedCrashLoopWindowMs: Int64 = NoteEditorPoolPolicy.parkedCrashLoopWindowMs
    ) {
        self.backgroundGraceMs = backgroundGraceMs
        self.idleTimeoutMs = idleTimeoutMs
        self.busyIdleTimeoutMs = busyIdleTimeoutMs
        self.memoryPressureCooldownMs = memoryPressureCooldownMs
        self.parkedCrashLoopWindowMs = parkedCrashLoopWindowMs
    }

    func canPrewarm(at nowMs: Int64) -> Bool {
        guard !inBackground else { return false }
        if let blockedUntil = prewarmBlockedUntilMs, nowMs < blockedUntil { return false }
        if let crashBlockedUntil = crashLoopBlockedUntilMs, nowMs < crashBlockedUntil { return false }
        return true
    }

    mutating func onParked(nowMs: Int64) {
        parkedAtMs = nowMs
        if inBackground && backgroundedAtMs == nil {
            backgroundedAtMs = nowMs
        }
    }

    mutating func onActivated() {
        parkedAtMs = nil
        releaseWhenIdle = false
    }

    mutating func onDestroyed() {
        parkedAtMs = nil
        releaseWhenIdle = false
    }

    mutating func onBackground(nowMs: Int64) {
        guard !inBackground else { return }
        inBackground = true
        backgroundedAtMs = nowMs
    }

    /// 回到前台时对账：
    /// - 若因内存警告延迟释放（`releaseWhenIdle`），从此刻重新开始 5 分钟冷却期并返回 `.destroyWithoutRewarm`（不立即再预热）；
    /// - 若在后台已超过宽限期（约 5 分钟）或累计停靠超过 30 分钟空闲上限，未处冷却期时返回 `.destroyAndRewarm`；
    /// - 仍在宽限期内、开着编辑页或后台 AI 生成进行中则返回 `.keep`。
    mutating func onForeground(
        nowMs: Int64,
        isParked: Bool,
        hasWebView: Bool,
        anyAiBusy: Bool
    ) -> ParkedReleaseAction {
        let bgExpired = inBackground && backgroundedAtMs.map { nowMs - $0 >= backgroundGraceMs } == true
        let idleExpired = parkedAtMs.map { nowMs - $0 >= idleTimeoutMs } == true
        inBackground = false
        backgroundedAtMs = nil
        guard hasWebView && isParked && !anyAiBusy else { return .keep }
        if releaseWhenIdle {
            prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
            return .destroyWithoutRewarm
        }
        if bgExpired || idleExpired {
            return canPrewarm(at: nowMs) ? .destroyAndRewarm : .destroyWithoutRewarm
        }
        return .keep
    }

    /// 系统内存压力：立即进入预热冷却期；停靠且没有后台 AI 生成时立即释放，有后台 AI 生成时记下待释放标记等结束后立即释放
    /// （实际延迟释放发生时会从释放时刻重新起算冷却期）。打开着编辑页（`!isParked`）绝不销毁，保护未保存编辑。
    mutating func onMemoryPressure(
        nowMs: Int64,
        isParked: Bool,
        hasWebView: Bool,
        anyAiBusy: Bool
    ) -> Bool {
        prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
        guard hasWebView && isParked else { return false }
        if anyAiBusy {
            releaseWhenIdle = true
            return false
        }
        return true
    }

    /// 停靠中的 WKWebView 网页进程终止时在 `destroy()` 之前调用：
    /// - `fromLivenessProbe == true`（回前台探活发现后台期间被 Jetsam 回收）或当前处于后台（`inBackground == true`）：
    ///   属于系统回收，不计入崩溃循环计数，若在前台且未处冷却期则正常再预热；
    /// - 前台收到的 `webViewWebContentProcessDidTerminate`（`!fromLivenessProbe && !inBackground`）：
    ///   首次或距上一次已满 5 分钟（`parkedCrashLoopWindowMs`）允许自动再预热一次；
    ///   5 分钟内再次发生则进入崩溃循环保护，阻塞自动预热直到距最近一次满 5 分钟，返回 false（下次打开页面按需冷加载）。
    mutating func onParkedProcessTerminated(nowMs: Int64, fromLivenessProbe: Bool = false) -> Bool {
        if fromLivenessProbe || inBackground {
            return !inBackground && canPrewarm(at: nowMs)
        }
        let previous = lastParkedProcessDeathMs
        lastParkedProcessDeathMs = nowMs
        if let previous, (nowMs - previous) < parkedCrashLoopWindowMs {
            crashLoopBlockedUntilMs = nowMs + parkedCrashLoopWindowMs
            return false
        }
        return canPrewarm(at: nowMs)
    }

    /// 停靠定时器（空闲超时 / 后台宽限期）下一次该等多久；返回 0 表示已到期应立即释放。
    func nextParkedTimeoutMs(nowMs: Int64, anyAiBusy: Bool) -> Int64 {
        if anyAiBusy { return busyIdleTimeoutMs }
        if releaseWhenIdle { return 0 }
        let idleRemaining = parkedAtMs.map { max(0, idleTimeoutMs - (nowMs - $0)) } ?? idleTimeoutMs
        if inBackground {
            let bgRemaining = backgroundedAtMs.map { max(0, backgroundGraceMs - (nowMs - $0)) } ?? backgroundGraceMs
            return min(idleRemaining, bgRemaining)
        }
        return idleRemaining
    }

    /// 定时器触发或后台 AI 任务结束时评估停靠中的 WKWebView：
    /// - 若因 `releaseWhenIdle` 触发延迟释放，从此刻重新起算冷却期并返回 `.destroyWithoutRewarm`；
    /// - 若后台宽限期或 30 分钟空闲到期，前台且未处冷却期返回 `.destroyAndRewarm`，否则 `.destroyWithoutRewarm`。
    mutating func evaluateParkedTimer(
        nowMs: Int64,
        isParked: Bool,
        hasWebView: Bool,
        anyAiBusy: Bool
    ) -> ParkedReleaseAction {
        guard hasWebView && isParked && !anyAiBusy else { return .keep }
        if releaseWhenIdle {
            prewarmBlockedUntilMs = nowMs + memoryPressureCooldownMs
            return .destroyWithoutRewarm
        }
        let bgExpired = inBackground && backgroundedAtMs.map { nowMs - $0 >= backgroundGraceMs } == true
        let idleExpired = parkedAtMs.map { nowMs - $0 >= idleTimeoutMs } == true
        guard bgExpired || idleExpired else { return .keep }
        return (!inBackground && canPrewarm(at: nowMs)) ? .destroyAndRewarm : .destroyWithoutRewarm
    }
}

/// 常驻 `/note-embed` WKWebView 和 App 身份的对应（#310，同 Android 的 NoteEmbedIdentity）。
///
/// WKWebView 的 Cookie 只在整页加载前从 App 的 Cookie 存储同步一次（NoteEditorController 的 cookie 链），之后各存各的。
/// 加载时同步进去的身份指纹记下来，每次接着用（就地切页、开向导 / 导入 / AI 生成、先读页面、就地显示提案预览）之前和现在的比：
/// 不一样就作废这次加载：同一个 WKWebView 换上现在的 Cookie 整页重新加载（Android 是换一个新的 WebView），网页不会带着旧身份的 Cookie 接着用。
/// 闸门已确定时马上重新加载，旧网页只在换 Cookie 的这一小段里还在；登录 / 退出 / 删号另外会销毁 WKWebView。
enum NoteEmbedIdentity {
    /// 加载时同步进去的身份 [loaded] 和现在 [now] 一致才能接着用。闸门还没确定时（网络不稳、第一个请求没成功）指纹没变也接着用：
    /// 重新加载同步进去的也是这同一组 Cookie，只会每次切页都多等 10 秒；登录 / 退出 / 删号另外会销毁 WKWebView。
    /// 两边都没有设备 Cookie 时只在闸门确定后接着用（还没确定就重新加载、先等身份）。
    static func canReuse(loaded: String?, now: WebIdentity) -> Bool {
        loaded == now.fingerprint && (now.settled || loaded != nil)
    }

    /// 冷加载前要不要先等身份确定（最多 [identityWait]）：闸门未确定时同步过去的是没有身份或旧身份的 Cookie。
    static func mustWaitBeforeLoad(_ now: WebIdentity) -> Bool { !now.settled }

    /// 预热只在闸门已确定、而且有设备 Cookie 时做（否则 WebView 会被发一个别的匿名身份）。
    static func canPrewarm(_ now: WebIdentity) -> Bool { now.settled && now.fingerprint != nil }

    static let identityWait: Duration = .seconds(10)
    static let identityPoll: Duration = .milliseconds(50)
}
