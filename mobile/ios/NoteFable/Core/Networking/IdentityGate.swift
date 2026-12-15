import Foundation

/// 身份确定之前只放一个请求过去。
///
/// 匿名身份（`notefable_device` Cookie）由第一个到达服务端的请求签发。App 刚启动、或刚登录 / 退出时，
/// 聊天、笔记、账号几个请求同时发出的话，服务端会各签发一个身份，后到的 Cookie 盖掉先到的，前面那个身份下建的东西就读不回来了。
/// 所以在身份"未确定"时，第一个请求单独走，其它请求等它拿到响应头（Set-Cookie 已经存进 Cookie 存储）再走；
/// 之后身份确定，请求并行。登录、退出时 [reset]，下一个请求又单独走。
///
/// 冷启动：身份确定时把当时的身份 Cookie 记成一个指纹（[IdentityMemory]，只存散列，不另存 Cookie 本身）。
/// 下次启动时，存盘的身份 Cookie（没过期、属于本站）和记下的指纹一致，说明这组 Cookie 已经被服务端确认过，闸门一开始就是"已确定"，
/// 启动时的会话、项目、页面列表并行读取。新装（没有身份 Cookie）、[reset] 之后（登录、退出、删号会清掉指纹）、
/// 或 Cookie 和指纹对不上（会话 Cookie 过期、设备 Cookie 换了）时仍从"未确定"开始，第一个请求单独走。
///
/// 装在 [NoteFableHttp] 的请求流程里（对应 Android 的 OkHttp 拦截器 IdentityGate.kt），聊天、笔记、账号、附件图片、
/// 笔记文件下载都经过它。只拦本站的请求。
final class IdentityGate: @unchecked Sendable {
    /// 不读也不签发身份的接口：不排队，也不能把身份标成已确定。
    /// 否则启动时最先发出的 /api/models 一回来闸门就开了，后面的会话请求又会各拿一个新身份。
    /// /api/account 只看登录会话，未登录时不签发设备 Cookie（退出后它先回来的话，闸门会在没有新身份时打开，还会记下旧指纹）。
    static let IDENTITY_FREE_PATHS: Set<String> = [
        "/api/models", "/api/account", "/api/i18n", "/api/native-auth/nonce", "/api/native-auth/google",
        "/api/auth/email/start", "/api/auth/email/verify", "/api/auth/csrf", "/api/auth/signout", "/api/auth/session",
    ]

    static let DEVICE_COOKIE = "notefable_device"
    private static let SESSION_COOKIE = "authjs.session-token"

    private let host: String
    /// 现在存着的身份 Cookie 的指纹（[fingerprint]）；没有设备 Cookie 时为 nil。
    private let currentIdentity: @Sendable () -> String?
    /// 上次身份确定时记下的指纹。不传（单元测试、没有存储）时每次启动都从"未确定"开始。
    private let memory: IdentityMemory?
    private let lock = NSLock()
    private var settled = false
    /// 每次 [reset] 加一。重置前就发出去的那个"单独走"的请求回来时，不能把新身份标成已确定。
    private var epoch = 0
    /// 有一个请求正在单独走。
    private var running = false
    private var waiters: [(id: UInt64, continuation: CheckedContinuation<Void, Never>)] = []
    private var nextWaiter: UInt64 = 0

    init(host: String, currentIdentity: @escaping @Sendable () -> String? = { nil }, memory: IdentityMemory? = nil) {
        self.host = host.lowercased()
        self.currentIdentity = currentIdentity
        self.memory = memory
        if let remembered = memory?.settledIdentity, currentIdentity() == remembered {
            settled = true
        }
    }

    /// 身份变了（登录、退出）：下一个请求重新单独走。下次冷启动也一样（记下的指纹清掉）。不挂起，可以在主线程上直接调。
    func reset() {
        lock.withLock {
            epoch += 1
            settled = false
            memory?.settledIdentity = nil
        }
    }

    var isSettled: Bool { lock.withLock { settled } }

    /// 现在的身份代数（每次 [reset] 加一）和已确定的身份指纹（没确定、或确定时没记下指纹时为 nil）。
    /// 磁盘缓存（[PersistentCache]）按指纹分区，并用代数判断请求期间是否换过身份；/note-embed 的网页缓存也按它分区（cacheScope）。
    func snapshot() -> IdentitySnapshot {
        lock.withLock { IdentitySnapshot(epoch: epoch, fingerprint: settled ? memory?.settledIdentity : nil) }
    }

    /// 服务端确认过、现在仍存着的身份指纹：闸门已确定、确定时记下了指纹，而且 Cookie 存储里现在的身份和它一致。
    /// 冷启动时存盘的身份 Cookie 和记下的指纹对得上（闸门一开始就是"已确定"）就不是 nil：App 据此在启动时就并行预热常驻 /note-embed WebView。
    /// 新装、[reset] 之后（登录、退出、删号）、Cookie 和指纹对不上时为 nil，照旧等第一个请求定下身份。
    func confirmedIdentity() -> String? {
        guard let remembered = snapshot().fingerprint else { return nil }
        return currentIdentity() == remembered ? remembered : nil
    }

    /// 现在能不能把 App 的 Cookie 交给 WebView：闸门未确定（新装还没收到第一个响应、登录 / 退出刚发生）时 [WebIdentity.settled] 为 false，
    /// 这时同步进 WebView 的是没有身份或旧身份的 Cookie，网页的请求会被服务端发一个别的身份。[WebIdentity.fingerprint] 是存储里现在的身份指纹。
    func webIdentity() -> WebIdentity {
        WebIdentity(settled: isSettled, fingerprint: currentIdentity())
    }

    /// 会话自然过期不触发 reset。生成面板只认当前 Cookie，没有设备 Cookie 时也要区分登录和访客。
    func aiGenerateIdentity(_ cookies: [StoredCookie]) -> AiGenerateIdentity {
        AiGenerateIdentity(epoch: lock.withLock { epoch }, fingerprint: Self.fingerprint(cookies), signedIn: Self.hasSession(cookies))
    }

    /// 经过闸门执行一次请求。[operation] 正常返回＝拿到了响应（不论状态码），这时 Set-Cookie 已经处理完；
    /// 抛出＝网络错误或被取消，没有 Cookie，身份仍未确定，下一个请求再单独走。
    func run<T>(for url: URL, _ operation: () async throws -> T) async throws -> T {
        try await run(for: url, succeeded: { _ in true }, operation)
    }

    /// [succeeded]：这个响应是否成功（2xx）。只有成功的响应才记指纹（服务端出错时可能还没认这组 Cookie）。
    func run<T>(for url: URL, preparesAppleSignIn: Bool = false, succeeded: (T) -> Bool, _ operation: () async throws -> T) async throws -> T {
        if preparesAppleSignIn && url.path == "/api/native-auth/apple" { return try await operation() }
        guard applies(to: url), let started = try await enter() else { return try await operation() }
        do {
            let result = try await operation()
            leave(started: started, gotResponse: true, remember: succeeded(result))
            return result
        } catch {
            leave(started: started, gotResponse: false, remember: false)
            throw error
        }
    }

    private func applies(to url: URL) -> Bool {
        url.host?.lowercased() == host && !Self.IDENTITY_FREE_PATHS.contains(url.path)
    }

    private enum Decision {
        case parallel
        case alone(epoch: Int)
        case wait
    }

    /// 返回 nil：身份已确定，直接走。返回数字：轮到这个请求单独走（数字是出发时的 epoch）。
    private func enter() async throws -> Int? {
        while true {
            if Task.isCancelled {
                // 被叫醒的正好是已取消的任务：把这一轮让给下一个，不然其它等着的请求没人叫。
                wakeNextIfIdle()
                throw CancellationError()
            }
            let decision: Decision = lock.withLock {
                if settled { return .parallel }
                if running { return .wait }
                running = true
                return .alone(epoch: epoch)
            }
            switch decision {
            case .parallel: return nil
            case .alone(let epoch): return epoch
            case .wait: await waitForTurn()
            }
        }
    }

    /// 等前面那个请求结束（或身份确定、或自己被取消）。醒来后由 [enter] 重新判断。
    private func waitForTurn() async {
        let id: UInt64 = lock.withLock {
            nextWaiter += 1
            return nextWaiter
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let resumeNow: Bool = lock.withLock {
                    // 登记之前前一个请求可能已经结束，或者这个任务已经被取消（onCancel 找不到它）。
                    if settled || !running || Task.isCancelled { return true }
                    waiters.append((id, continuation))
                    return false
                }
                if resumeNow { continuation.resume() }
            }
        } onCancel: {
            let continuation: CheckedContinuation<Void, Never>? = lock.withLock {
                guard let index = waiters.firstIndex(where: { $0.id == id }) else { return nil }
                return waiters.remove(at: index).continuation
            }
            continuation?.resume()
        }
    }

    private func wakeNextIfIdle() {
        let next: CheckedContinuation<Void, Never>? = lock.withLock {
            guard !running, !settled, !waiters.isEmpty else { return nil }
            return waiters.removeFirst().continuation
        }
        next?.resume()
    }

    private func leave(started: Int, gotResponse: Bool, remember: Bool) {
        // 拿到成功的响应时 Set-Cookie 已经存好：记下这时的身份（锁外读 Cookie 存储，锁内核对 epoch 再写）。
        let identity = gotResponse && remember && memory != nil ? currentIdentity() : nil
        let woken: [CheckedContinuation<Void, Never>] = lock.withLock {
            running = false
            if gotResponse && epoch == started {
                settled = true
                // 没有设备 Cookie（服务端出错没签发）就不记：下次启动照样让第一个请求单独走。
                memory?.settledIdentity = identity
            }
            if settled {
                // 身份确定了：等着的请求一起走。
                let all = waiters.map(\.continuation)
                waiters.removeAll()
                return all
            }
            // 还没确定（网络错误，或期间换了身份）：只叫醒一个，让它单独走。
            return waiters.isEmpty ? [] : [waiters.removeFirst().continuation]
        }
        for continuation in woken { continuation.resume() }
    }
}

extension IdentityGate {
    private static func hasSession(_ cookies: [StoredCookie]) -> Bool {
        cookies.contains { $0.name.contains(SESSION_COOKIE) && !$0.value.isEmpty }
    }

    /// 一组 Cookie 的身份指纹：设备 Cookie 的值加上"有没有登录会话"（会话 Cookie 的值会随续期变，只看有没有）。
    /// 没有设备 Cookie 时为 nil（新装或被清掉，第一个请求一定要单独走）。存的是 64 位 FNV-1a 散列（和 Android 相同），不是 Cookie 本身。
    static func fingerprint(_ cookies: [StoredCookie]) -> String? {
        guard let device = cookies.last(where: { $0.name == DEVICE_COOKIE && !$0.value.isEmpty })?.value else { return nil }
        let signedIn = hasSession(cookies)
        return fnv1a64("\(device)\n\(signedIn ? "session" : "anonymous")")
    }

    /// [store] 里这个站点（[url]）现在的身份指纹。过期的 Cookie 由存储自己滤掉。
    static func fingerprint(_ store: CookieStore, url: URL) -> String? {
        fingerprint(store.loadForRequest(url))
    }

    private static func fnv1a64(_ text: String) -> String {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01b3
        }
        let hex = String(hash, radix: 16)
        return String(repeating: "0", count: max(0, 16 - hex.count)) + hex
    }
}

/// [IdentityGate.webIdentity]：闸门是否已确定，和 Cookie 存储里现在的身份指纹（没有设备 Cookie 时为 nil）。
struct WebIdentity: Equatable, Sendable {
    let settled: Bool
    let fingerprint: String?
}

/// 首次收到设备 Cookie 可以补上指纹，已经绑定的输入不能转交给另一身份。
struct AiGenerateIdentity: Equatable, Sendable {
    let epoch: Int
    let fingerprint: String?
    let signedIn: Bool

    func allows(_ now: AiGenerateIdentity) -> Bool {
        epoch == now.epoch && signedIn == now.signedIn && (fingerprint == nil || fingerprint == now.fingerprint)
    }
}

/// [IdentityGate] 记下的"上次确定的身份指纹"。App 里存在 UserDefaults（[UserDefaultsIdentityMemory]）。
protocol IdentityMemory: AnyObject, Sendable {
    var settledIdentity: String? { get set }
}

/// 存在 UserDefaults 的 [IdentityMemory]。备份恢复到别的设备时 Cookie 不跟着走（cookies.json 不进备份），指纹对不上，照样从"未确定"开始。
final class UserDefaultsIdentityMemory: IdentityMemory, @unchecked Sendable {
    static let key = "identity_gate.settled"

    private let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    var settledIdentity: String? {
        get { defaults.string(forKey: Self.key) }
        set {
            if let newValue { defaults.set(newValue, forKey: Self.key) } else { defaults.removeObject(forKey: Self.key) }
        }
    }
}

/// 只存在内存里的 [IdentityMemory]：单元测试用。
final class MemoryIdentityMemory: IdentityMemory, @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?

    init(_ value: String? = nil) {
        self.value = value
    }

    var settledIdentity: String? {
        get { lock.withLock { value } }
        set { lock.withLock { value = newValue } }
    }
}
