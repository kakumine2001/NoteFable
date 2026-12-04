import Foundation

/// 常驻 `/note-embed` WKWebView 的后台宽限期、空闲过期、内存压力与停靠进程崩溃防循环策略
/// （与 Android `NoteEmbedPoolPolicy` 同规则）。
/// 使用单调时钟毫秒值（`ContinuousClock`），iOS 后台挂起期间时钟照常前进，回到前台时能准确判断是否超过约 5 分钟宽限期。
struct NoteEditorPoolPolicy: Equatable, Sendable {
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

    /// 回到前台时对账：如果停靠的 WKWebView 在后台已超过宽限期（约 5 分钟）、累计停靠超过 30 分钟空闲上限、
    /// 或此前因内存警告延迟的释放已满足条件，返回 true 通知池立即释放并重建；仍在宽限期内则返回 false 直接复用热壳。
    mutating func onForeground(
        nowMs: Int64,
        isParked: Bool,
        hasWebView: Bool,
        anyAiBusy: Bool
    ) -> Bool {
        let bgExpired = inBackground && backgroundedAtMs.map { nowMs - $0 >= backgroundGraceMs } == true
        let idleExpired = parkedAtMs.map { nowMs - $0 >= idleTimeoutMs } == true
        inBackground = false
        backgroundedAtMs = nil
        return hasWebView && isParked && !anyAiBusy && (releaseWhenIdle || bgExpired || idleExpired)
    }

    /// 系统内存压力：立即进入预热冷却期；停靠且没有后台 AI 生成时立即释放，有后台 AI 生成时记下待释放标记等结束后立即释放。
    /// 打开着编辑页（`!isParked`）绝不销毁，保护未保存编辑。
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

    /// 停靠中的 WKWebView 网页进程终止（崩溃或被系统杀掉）时在 `destroy()` 之前调用：
    /// - 首次或距离上一次停靠进程终止已满 5 分钟（`parkedCrashLoopWindowMs`）：允许自动再预热一次（前台且未处于冷却期时返回 true）；
    /// - 5 分钟内再次终止：进入崩溃循环保护，阻塞自动预热直到距最近一次终止满 5 分钟，返回 false（下次打开页面按需冷加载）。
    mutating func onParkedProcessTerminated(nowMs: Int64) -> Bool {
        let previous = lastParkedProcessDeathMs
        lastParkedProcessDeathMs = nowMs
        if let previous, (nowMs - previous) < parkedCrashLoopWindowMs {
            crashLoopBlockedUntilMs = nowMs + parkedCrashLoopWindowMs
            return false
        }
        return !inBackground && canPrewarm(at: nowMs)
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

    /// 定时器触发或后台 AI 任务结束时检查是否应当立即销毁停靠中的 WKWebView。
    func shouldDestroyOnTimer(
        nowMs: Int64,
        isParked: Bool,
        hasWebView: Bool,
        anyAiBusy: Bool
    ) -> Bool {
        guard hasWebView && isParked && !anyAiBusy else { return false }
        if releaseWhenIdle { return true }
        let bgExpired = inBackground && backgroundedAtMs.map { nowMs - $0 >= backgroundGraceMs } == true
        let idleExpired = parkedAtMs.map { nowMs - $0 >= idleTimeoutMs } == true
        return bgExpired || idleExpired
    }
}
