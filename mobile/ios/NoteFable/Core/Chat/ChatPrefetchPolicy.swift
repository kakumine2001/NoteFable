import Foundation
#if canImport(Network)
import Network
#endif

/// 启动空闲期对话历史预读的纯规则（与 Web `chat-prefetch.ts`、Android `ChatPrefetchPolicy.kt` 一致）。
enum ChatPrefetchPolicy {
    /// 启动空闲期最多预读最近 3 条会话。
    static let idleLimit = 3
    /// 会话列表返回后等待界面空闲的延迟（毫秒）。
    static let idleDelayMs: UInt64 = 400

    /// 侧栏顺序：置顶在前，再按 position 升序，再按 updatedAt 降序（同值保持原顺序）。
    static func orderSessions(_ sessions: [SessionSummary]) -> [SessionSummary] {
        sessions.enumerated().sorted { a, b in
            if a.element.pinned != b.element.pinned { return a.element.pinned }
            if a.element.position != b.element.position { return a.element.position < b.element.position }
            if a.element.updatedAt != b.element.updatedAt { return a.element.updatedAt > b.element.updatedAt }
            return a.offset < b.offset
        }.map(\.element)
    }

    /// 选出空闲期要预读的会话 ID：只看侧栏前 `limit` 条（去重），
    /// 跳过已有缓存（含空数组）、当前打开、正在生成/发送或已在预读中的会话。
    static func selectIdlePrefetchIds(
        sessions: [SessionSummary],
        activeSessionId: String?,
        cachedSessionIds: Set<String>,
        busySessionIds: Set<String>,
        inflightSessionIds: Set<String>,
        limit: Int = idleLimit
    ) -> [String] {
        guard limit > 0, !sessions.isEmpty else { return [] }
        var top: [String] = []
        top.reserveCapacity(limit)
        var seen: Set<String> = []
        for session in orderSessions(sessions) {
            guard !session.id.isEmpty, seen.insert(session.id).inserted else { continue }
            top.append(session.id)
            if top.count >= limit { break }
        }
        return top.filter { id in
            id != activeSessionId &&
                !cachedSessionIds.contains(id) &&
                !busySessionIds.contains(id) &&
                !inflightSessionIds.contains(id)
        }
    }

    /// 启动单条预读前的守卫检查。
    static func canStartPrefetch(
        sessionId: String,
        sessionIdsInList: Set<String>,
        activeSessionId: String?,
        cachedSessionIds: Set<String>,
        busySessionIds: Set<String>,
        inflightSessionIds: Set<String>
    ) -> Bool {
        !sessionId.isEmpty &&
            sessionIdsInList.contains(sessionId) &&
            sessionId != activeSessionId &&
            !cachedSessionIds.contains(sessionId) &&
            !busySessionIds.contains(sessionId) &&
            !inflightSessionIds.contains(sessionId)
    }

    /// 预读结果到达时是否允许静默写入内存缓存。
    /// 必须同身份、会话仍在列表中、尚无缓存条目、不在生成/发送中且不是当前活跃会话。
    static func canCommitPrefetch(
        sessionId: String,
        startedEpoch: Int,
        currentEpoch: Int,
        sessionIdsInList: Set<String>,
        activeSessionId: String?,
        hasCacheEntry: Bool,
        isBusy: Bool
    ) -> Bool {
        !sessionId.isEmpty &&
            startedEpoch == currentEpoch &&
            sessionIdsInList.contains(sessionId) &&
            !hasCacheEntry &&
            !isBusy &&
            activeSessionId != sessionId
    }

    /// 离线或开启低数据模式（`NWPath.isConstrained`）时跳过预读。
    static func allowsNetwork(online: Bool, constrained: Bool) -> Bool {
        online && !constrained
    }
}

/// 监听系统网络路径（联网状态 + iOS 低数据模式 `isConstrained`），供空闲预读查询。
final class NetworkPrefetchMonitor: @unchecked Sendable {
    private let lock = NSLock()
    private var hasPath = false
    private var online = false
    private var constrained = false
    #if canImport(Network)
    private let monitor: NWPathMonitor
    #endif

    init() {
        #if canImport(Network)
        let monitor = NWPathMonitor()
        self.monitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            self?.update(online: path.status == .satisfied, constrained: path.isConstrained)
        }
        monitor.start(queue: DispatchQueue(label: "com.kakumine.notefable.prefetch-network", qos: .utility))
        #endif
    }

    deinit {
        cancel()
    }

    private func update(online: Bool, constrained: Bool) {
        lock.lock()
        self.hasPath = true
        self.online = online
        self.constrained = constrained
        lock.unlock()
    }

    func allowsPrefetch() -> Bool {
        #if canImport(Network)
        lock.lock()
        let ready = hasPath
        let isOnline = online
        let isConstrained = constrained
        lock.unlock()
        guard ready else { return false }
        return ChatPrefetchPolicy.allowsNetwork(online: isOnline, constrained: isConstrained)
        #else
        return true
        #endif
    }

    func cancel() {
        #if canImport(Network)
        monitor.cancel()
        #endif
    }
}
