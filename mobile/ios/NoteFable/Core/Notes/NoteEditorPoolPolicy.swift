import Foundation

/// 识别服务端用于区分用户身份的 Cookie（`src/lib/cookie-names.ts`）：
/// 匿名设备 Cookie `notefable_device` 以及 Auth.js 会话 Cookie（含分片 `.0` / `.1`）。
/// CSRF / 回调等辅助 Cookie 不算有效身份，空值也不算。
enum NoteEmbedIdentityCookies {
    private static let deviceCookie = "notefable_device"
    private static let sessionCookie = "authjs.session-token"
    private static let secureSessionCookie = "__Secure-authjs.session-token"

    static func isIdentityCookieName(_ name: String) -> Bool {
        name == deviceCookie ||
            name == sessionCookie ||
            name == secureSessionCookie ||
            name.hasPrefix("\(sessionCookie).") ||
            name.hasPrefix("\(secureSessionCookie).")
    }

    static func hasIdentityCookie(_ cookies: [StoredCookie]) -> Bool {
        cookies.contains { cookie in
            isIdentityCookieName(cookie.name) && !cookie.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    /// 当前身份 Cookie 的稳定指纹（用于检测并行预热期间服务端是否轮换了 `notefable_device` 或登录态）。
    /// 没有身份 Cookie 时返回 nil。
    static func identityFingerprint(_ cookies: [StoredCookie]) -> String? {
        let pairs = cookies
            .filter { isIdentityCookieName($0.name) && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .sorted { lhs, rhs in
                if lhs.name != rhs.name { return lhs.name < rhs.name }
                if lhs.domain != rhs.domain { return lhs.domain < rhs.domain }
                return lhs.path < rhs.path
            }
            .map { "\($0.name)=\($0.value)" }
        return pairs.isEmpty ? nil : pairs.joined(separator: "\n")
    }

    /// 全部 Cookie 与第三方 AI 同意状态的快照：用于判断 `WKWebsiteDataStore.default()` 是否已与 `CookieJar` 同步一致。
    static func allCookiesSnapshot(baseURL: String, cookies: [StoredCookie], aiConsentGranted: Bool) -> String {
        var lines = [baseURL, "consent=\(aiConsentGranted ? "1" : "0")"]
        let sorted = cookies.sorted { lhs, rhs in
            if lhs.domain != rhs.domain { return lhs.domain < rhs.domain }
            if lhs.path != rhs.path { return lhs.path < rhs.path }
            return lhs.name < rhs.name
        }
        for cookie in sorted {
            lines.append(
                "\(cookie.domain)|\(cookie.path)|\(cookie.name)=\(cookie.value)|\(cookie.expiresAt)|\(cookie.secure)|\(cookie.httpOnly)|\(cookie.hostOnly)|\(cookie.sameSite ?? "")"
            )
        }
        return lines.joined(separator: "\n")
    }
}

/// 启动预热 `/note-embed?warm=1` 的准入规则（与 Android `NoteEmbedWarmupPolicy` 同规则）：
/// - 首次安装或无有效身份 Cookie（含已过期被清理）：必须等 `GET /api/pages` 拿到身份后才预热，避免 WebView 另签第二个匿名身份；
/// - 已有持久化有效身份 Cookie 的冷启动（`identityChanges == 0`）：与页面列表并行预热；
/// - 登录成功后 `IdentityGate` 已 settled：可并行预热；
/// - 退出登录 / 删除账号后会保留旧的账号关联 `notefable_device` 并重置 `IdentityGate`，必须等新身份的页面列表完成后再预热。
enum NoteEmbedWarmupPolicy {
    static func canPrewarm(
        notesLoaded: Bool,
        hasIdentityCookie: Bool,
        identitySettled: Bool,
        identityChanges: Int
    ) -> Bool {
        guard hasIdentityCookie else { return false }
        if notesLoaded { return true }
        if identityChanges == 0 { return true }
        return identitySettled
    }
}

/// 常驻 `/note-embed` WKWebView 的后台宽限期、空闲过期与内存压力策略（与 Android `NoteEmbedPoolPolicy` 同规则）。
/// 使用单调时钟毫秒值（`ContinuousClock`），iOS 后台挂起期间时钟照常前进，回到前台时能准确判断是否超过约 5 分钟宽限期。
struct NoteEditorPoolPolicy: Equatable, Sendable {
    static let backgroundGraceMs: Int64 = 300_000
    static let idleTimeoutMs: Int64 = 1_800_000
    static let busyIdleTimeoutMs: Int64 = 360_000
    static let memoryPressureCooldownMs: Int64 = 300_000

    let backgroundGraceMs: Int64
    let idleTimeoutMs: Int64
    let busyIdleTimeoutMs: Int64
    let memoryPressureCooldownMs: Int64

    private(set) var inBackground = false
    private(set) var backgroundedAtMs: Int64?
    private(set) var parkedAtMs: Int64?
    private(set) var prewarmBlockedUntilMs: Int64?
    /// 收到系统内存警告时如果正有后台 AI 生成任务，等任务一结束立即释放。
    private(set) var releaseWhenIdle = false

    init(
        backgroundGraceMs: Int64 = NoteEditorPoolPolicy.backgroundGraceMs,
        idleTimeoutMs: Int64 = NoteEditorPoolPolicy.idleTimeoutMs,
        busyIdleTimeoutMs: Int64 = NoteEditorPoolPolicy.busyIdleTimeoutMs,
        memoryPressureCooldownMs: Int64 = NoteEditorPoolPolicy.memoryPressureCooldownMs
    ) {
        self.backgroundGraceMs = backgroundGraceMs
        self.idleTimeoutMs = idleTimeoutMs
        self.busyIdleTimeoutMs = busyIdleTimeoutMs
        self.memoryPressureCooldownMs = memoryPressureCooldownMs
    }

    func canPrewarm(at nowMs: Int64) -> Bool {
        guard !inBackground else { return false }
        guard let blockedUntil = prewarmBlockedUntilMs else { return true }
        return nowMs >= blockedUntil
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

    /// 回到前台时对账：如果停靠的 WKWebView 在后台已超过宽限期（约 5 分钟）或累计停靠超过 30 分钟空闲上限，
    /// 返回 true 通知池立即释放（随后由预热逻辑按需重建）；仍在宽限期内则返回 false 直接复用热壳。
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

/// 可单测的 Cookie 同步快照跟踪器（用于避免 `ProposalPreviewSheet` 重复清空共享 `WKWebsiteDataStore.default()`）。
struct EmbedCookieSyncTracker: Equatable, Sendable {
    private(set) var syncedSnapshot: String?

    func isSynced(_ snapshot: String) -> Bool {
        syncedSnapshot == snapshot
    }

    mutating func markSynced(_ snapshot: String) {
        syncedSnapshot = snapshot
    }

    mutating func invalidate() {
        syncedSnapshot = nil
    }
}
