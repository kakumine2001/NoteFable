import Foundation

/// [IdentityGate.snapshot]：身份代数（每次 reset 加一）和已确定的身份指纹（没确定时为 nil）。
struct IdentitySnapshot: Equatable, Sendable {
    let epoch: Int
    let fingerprint: String?
}

// 侧栏列表（聊天、项目、工作区页面）和最近打开过的聊天历史的磁盘缓存（stale-while-revalidate；Android data/PersistentCache.kt、
// 网页 src/lib/persistent-cache.ts）。冷启动时先显示上次存下的，同时照常向服务端读，读到后换成服务端的版本。
// 只存服务端正常返回的内容：不存进行中的回答、本机先放上的消息、Cookie 和令牌。
//
// - 按身份分区：条目放在 `<root>/v1-<命名空间>/`，命名空间里的 `scope.json` 记着写入时身份闸门确定的指纹（Cookie 的散列）
//   和账号标记（[verifyAccount]）。第一次用时，存盘的 Cookie 和这个指纹对不上（换了 Cookie、没确定、登录过期）就整个移走不读。
// - 换身份（登录、退出、切换账号、删除账号，`AppEnvironment.onIdentityChanged`）调 [removeAll]：换新的命名空间，
//   旧目录改名后在后台删，之前拿的凭证（[Token]）全部作废。/api/account 说的账号和存的时候不同时 [verifyAccount] 也清掉，
//   并通知界面丢掉还没被服务端确认的内容。
// - 写入：请求发出前拿 [token]，结果回来后带着它写；期间换过身份（这里的代数、闸门的代数或指纹变了）就不写。
//   先写临时文件再改名（原子），在一条串行队列上按调用顺序做；读在后台线程。
// - 每类（[Kind]）有条目数和总字节上限，超过时按最近使用（文件修改时间）删最旧的；读不出来（坏了）的条目删掉当没有。
// - 放在 Caches/NoteFableDataCache（不进备份）。截图和 UI 测试的假数据不存（[disabled]）。
// - 只依赖 Foundation，在 `swift test` 里测。
final class PersistentCache: @unchecked Sendable {
    enum Kind: String, Sendable, CaseIterable {
        case lists
        case messages
    }

    struct Limit: Sendable {
        let maxEntries: Int
        let maxBytes: Int
    }

    /// 发请求前拿的凭证。[identity] 是拿的时候已确定的指纹（没确定时为 nil，写入时再看确定的是谁）。
    struct Token: Equatable, Sendable {
        fileprivate let generation: UInt64
        fileprivate let epoch: Int
        fileprivate let identity: String?
        fileprivate let enabled: Bool
    }

    static let sessionsKey = "sessions"
    static let projectsKey = "projects"
    static let pagesKey = "pages"

    /// 登录用户的缓存多久没被 /api/account 确认过就不用（Auth.js 会话的最长期限，网页 SIGNED_IN_CACHE_MAX_AGE_MS）。
    static let signedInMaxAge: TimeInterval = 30 * 24 * 60 * 60
    /// 单个条目的上限。
    static let maxEntryBytes = 8 * 1024 * 1024
    /// 和网页、Android 一样：列表 8 份 / 4 MB，聊天历史 24 份 / 12 MB。
    static let defaultLimits: [Kind: Limit] = [
        .lists: Limit(maxEntries: 8, maxBytes: 4 * 1024 * 1024),
        .messages: Limit(maxEntries: 24, maxBytes: 12 * 1024 * 1024),
    ]

    let root: URL
    private let identity: @Sendable () -> IdentitySnapshot
    private let limits: [Kind: Limit]
    private let now: @Sendable () -> Date
    private let enabled: Bool

    private struct ScopeRecord: Codable {
        var identity: String
        var account: String?
        var confirmedAt: Double?
    }

    private static let entryPrefix = "v1-"
    private static let trashPrefix = "trash-"
    private static let tmpName = "tmp"
    private static let scopeFile = "scope.json"

    /// 保护命名空间和记录。扫描、淘汰在它里面做，所以主线程上的 [token] 不拿它。
    private let lock = NSLock()
    /// 只保护代数（[token] 在主线程上调，不能等别的线程上的磁盘操作）。要两把锁时先拿 [lock]。
    private let generationLock = NSLock()
    /// 写入按调用顺序一个一个做。
    private let writeQueue = DispatchQueue(label: "notefable.persistent-cache.write", qos: .utility)
    private let cleanupQueue = DispatchQueue(label: "notefable.persistent-cache.cleanup", qos: .utility)
    private var generationValue: UInt64 = 0
    private var generation: UInt64 { generationLock.withLock { generationValue } }
    private var ready = false
    private var wipeOnReady = false
    private var namespace = UUID().uuidString
    private var record: ScopeRecord?
    private var wipeListeners: [UUID: @MainActor () -> Void] = [:]

    /// 正式的位置：系统可以在空间不够时清掉的 Caches 目录（不进备份）。
    static func defaultRoot() -> URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return caches.appendingPathComponent("NoteFableDataCache", isDirectory: true)
    }

    /// 不读也不写（截图、UI 测试的假数据，测试里不需要缓存的 ViewModel）。
    static func disabled() -> PersistentCache {
        PersistentCache(root: FileManager.default.temporaryDirectory.appendingPathComponent("NoteFableDataCache-disabled"),
                        identity: { IdentitySnapshot(epoch: 0, fingerprint: nil) }, enabled: false)
    }

    init(
        root: URL,
        identity: @escaping @Sendable () -> IdentitySnapshot,
        limits: [Kind: Limit] = PersistentCache.defaultLimits,
        now: @escaping @Sendable () -> Date = { Date() },
        enabled: Bool = true
    ) {
        self.root = root
        self.identity = identity
        self.limits = limits
        self.now = now
        self.enabled = enabled
    }

    /// 发请求前调（主线程，不碰磁盘）。
    func token() -> Token {
        let snapshot = identity()
        return Token(generation: generation, epoch: snapshot.epoch, identity: snapshot.fingerprint, enabled: enabled)
    }

    /// 登录状态重置或账号核对不一致时失效，首次确认访客 Cookie 不改变代数。
    func accepts(_ token: Token) -> Bool {
        token.generation == generation && token.epoch == identity().epoch
    }

    // MARK: - 读

    /// 存着的、属于现在这个身份的条目；没有、坏了或身份对不上时为 nil。会读磁盘，界面层用 [load]。
    func read<T: Decodable>(_ kind: Kind, _ key: String, as type: T.Type = T.self) -> T? {
        guard enabled else { return nil }
        let start: (URL, UInt64)? = lock.withLock {
            ensureReady()
            guard readableLocked() else { return nil }
            return (entryURL(kind, key), generation)
        }
        guard let start, let raw = try? Data(contentsOf: start.0) else { return nil }
        let (file, started) = start
        let value: T? = {
            guard let envelope = try? JSONDecoder().decode(Envelope<T>.self, from: raw), envelope.key == key else { return nil }
            return envelope.value
        }()
        return lock.withLock {
            // 读的途中换了身份：这是上一个身份的，不给，也不动新命名空间里的东西。
            guard generation == started, readableLocked() else { return nil }
            guard let value else {
                try? FileManager.default.removeItem(at: file)
                return nil
            }
            try? FileManager.default.setAttributes([.modificationDate: now()], ofItemAtPath: file.path)
            return value
        }
    }

    /// [read] 放到后台线程上做。
    func load<T: Decodable & Sendable>(_ kind: Kind, _ key: String, as type: T.Type = T.self) async -> T? {
        guard enabled else { return nil }
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(returning: self.read(kind, key, as: type))
            }
        }
    }

    // MARK: - 写

    /// 存一份（按调用顺序在后台写）。凭证是换身份之前拿的、太大或写不进去时不存。
    func store<T: Encodable & Sendable>(_ kind: Kind, _ key: String, _ value: T, token: Token) {
        guard enabled, token.enabled, accepts(token) else { return }
        writeQueue.async { self.storeNow(kind, key, value, token: token) }
    }

    /// 删掉一份（服务端说没有了：404、删除）。
    func evict(_ kind: Kind, _ key: String) {
        guard enabled else { return }
        writeQueue.async {
            self.lock.withLock {
                self.ensureReady()
                try? FileManager.default.removeItem(at: self.entryURL(kind, key))
            }
        }
    }

    /// 只留下 [keep] 里这些键（聊天列表读到后，删掉已经不在列表里的聊天历史）。
    func retain(_ kind: Kind, keep: Set<String>, token: Token) {
        guard enabled, accepts(token) else { return }
        let names = Set(keep.map(Self.fileName))
        writeQueue.async {
            self.lock.withLock {
                self.ensureReady()
                guard self.validLocked(token) else { return }
                let directory = self.kindDirectory(kind)
                let files = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
                for name in files where !names.contains(name) {
                    try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
                }
            }
        }
    }

    /// /api/account 读到的账号（[accountTag]）。和存的时候记下的不同就全部清掉并通知界面（返回 true）；
    /// 一样（或还没记）就记下来。[token] 是发请求前拿的：期间换过身份就不算。
    @MainActor
    @discardableResult
    func verifyAccount(_ tag: String, token: Token) async -> Bool {
        guard enabled else { return false }
        let wiped: Bool = await withCheckedContinuation { continuation in
            writeQueue.async {
                let result: Bool = self.lock.withLock {
                    self.ensureReady()
                    guard self.validLocked(token), let fingerprint = self.identity().fingerprint else { return false }
                    if let current = self.record, (current.account != nil && current.account != tag) || current.identity != fingerprint {
                        self.wipeLocked()
                        return true
                    }
                    self.writeScopeLocked(ScopeRecord(identity: fingerprint, account: tag, confirmedAt: self.now().timeIntervalSince1970))
                    return false
                }
                continuation.resume(returning: result)
            }
        }
        if wiped {
            let listeners = lock.withLock { Array(wipeListeners.values) }
            listeners.forEach { $0() }
        }
        return wiped
    }

    /// 换身份时调（主线程）：之前存的全部不再给出，之前拿的凭证全部作废。
    func removeAll() {
        guard enabled else { return }
        lock.withLock {
            bumpGeneration()
            if ready {
                moveToTrash(namespaceDirectory())
                namespace = UUID().uuidString
                record = nil
            } else {
                wipeOnReady = true
            }
        }
        scheduleTrashCleanup()
    }

    /// 交给 /note-embed 网页（WebView 里网页自己的缓存，`window.NoteFableNative.cacheScope()`）的范围标记：身份指纹加这里的命名空间。
    /// 换身份（[removeAll]）、/api/account 说账号不同（[verifyAccount]）时命名空间会换，网页看到标记变了就把自己存的也清掉。
    /// 身份还没确定、过期或对不上时为空字符串（网页不读也不写，并清掉旧的）。会碰磁盘，界面层用 [webScope]。
    func webScopeNow() -> String {
        guard enabled else { return "" }
        return lock.withLock {
            ensureReady()
            guard let fingerprint = identity().fingerprint else { return "" }
            if let current = record {
                guard current.identity == fingerprint, !expired(current) else { return "" }
            } else {
                // 还没存过：先记下这个命名空间属于谁，下次启动接着用（网页存的不会因为命名空间重新生成被清掉）。
                writeScopeLocked(ScopeRecord(identity: fingerprint, account: nil, confirmedAt: nil))
            }
            return "\(fingerprint):\(namespace)"
        }
    }

    /// [webScopeNow] 放到后台线程上做。
    func webScope() async -> String {
        guard enabled else { return "" }
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(returning: self.webScopeNow())
            }
        }
    }

    /// [verifyAccount] 清掉缓存时在主线程上调用。返回取消订阅的函数。
    @discardableResult
    func addWipeListener(_ listener: @escaping @MainActor () -> Void) -> () -> Void {
        let id = UUID()
        lock.withLock { wipeListeners[id] = listener }
        return { [weak self] in
            guard let self else { return }
            _ = self.lock.withLock { self.wipeListeners.removeValue(forKey: id) }
        }
    }

    /// 等排着的写入和后台清理都做完（测试用）。
    func waitForWrites() {
        writeQueue.sync {}
        cleanupQueue.sync {}
    }

    /// /api/account 的账号在缓存里的标记：未登录是 guest，登录是账号标识的散列（不存邮箱本身）。
    static func accountTag(_ identityKey: String?) -> String {
        guard let identityKey else { return "guest" }
        return "user:\(fnv1a64(identityKey))"
    }

    /// 服务端 ID 这样的键直接当文件名（[retain] 要从文件名认出键）；别的用散列。
    static func fileName(_ key: String) -> String {
        let safe = !key.isEmpty && key.count <= 80 && key.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "_" || $0 == "-"
        }
        return safe ? "\(key).json" : "h-\(fnv1a64(key)).json"
    }

    // MARK: - 内部

    fileprivate struct Envelope<T> {
        let key: String
        let savedAt: Double
        let value: T
    }

    private func bumpGeneration() {
        generationLock.withLock { generationValue &+= 1 }
    }

    /// 要在锁里调：凭证还有效（没换过身份），现在已经确定了身份，而且和拿凭证时确定的一样。
    private func validLocked(_ token: Token) -> Bool {
        guard token.generation == generation else { return false }
        let snapshot = identity()
        guard let fingerprint = snapshot.fingerprint else { return false }
        return token.epoch == snapshot.epoch && (token.identity == nil || token.identity == fingerprint)
    }

    /// 要在锁里调：现在确定的身份就是写入时的身份。
    private func readableLocked() -> Bool {
        guard let current = record, let fingerprint = identity().fingerprint else { return false }
        return current.identity == fingerprint && !expired(current)
    }

    private func expired(_ record: ScopeRecord) -> Bool {
        guard let account = record.account, account.hasPrefix("user:") else { return false }
        guard let confirmedAt = record.confirmedAt else { return true }
        return now().timeIntervalSince1970 - confirmedAt >= Self.signedInMaxAge
    }

    private func storeNow<T: Encodable>(_ kind: Kind, _ key: String, _ value: T, token: Token) {
        let proceed: Bool = lock.withLock {
            ensureReady()
            return validLocked(token)
        }
        guard proceed, let limit = limits[kind] else { return }
        let encoder = JSONEncoder()
        guard let bytes = try? encoder.encode(Envelope(key: key, savedAt: now().timeIntervalSince1970, value: value)),
              bytes.count <= min(limit.maxBytes, Self.maxEntryBytes) else { return }
        let fileManager = FileManager.default
        let tmpDirectory = root.appendingPathComponent(Self.tmpName, isDirectory: true)
        try? fileManager.createDirectory(at: tmpDirectory, withIntermediateDirectories: true)
        let tmp = tmpDirectory.appendingPathComponent(UUID().uuidString)
        guard (try? bytes.write(to: tmp)) != nil else { return }
        lock.lock()
        defer { lock.unlock() }
        guard validLocked(token), let fingerprint = identity().fingerprint else {
            try? fileManager.removeItem(at: tmp)
            return
        }
        // 指纹不同的旧内容（不该出现：换身份时都会 removeAll）不和新的混在一起。
        if record == nil || record?.identity != fingerprint {
            if record != nil { wipeLocked() }
            writeScopeLocked(ScopeRecord(identity: fingerprint, account: nil, confirmedAt: nil))
        }
        let destination = entryURL(kind, key)
        try? fileManager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        // rename(2) 原子地换掉旧文件：读的一方看到的要么是旧的、要么是新的。
        guard rename(tmp.path, destination.path) == 0 else {
            try? fileManager.removeItem(at: tmp)
            return
        }
        try? fileManager.setAttributes([.modificationDate: now()], ofItemAtPath: destination.path)
        evictLocked(kind, limit: limit, keeping: destination.lastPathComponent)
    }

    /// 要在锁里调。第一次用时：接着用上次的命名空间（指纹和现在存盘的 Cookie 对得上时），别的都移走。
    private func ensureReady() {
        guard !ready else { return }
        ready = true
        let fileManager = FileManager.default
        try? fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        #if canImport(Darwin)
        var excluded = root
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? excluded.setResourceValues(values)
        #endif
        let children = (try? fileManager.contentsOfDirectory(atPath: root.path)) ?? []
        let namespaces = children.filter { $0.hasPrefix(Self.entryPrefix) }
        let candidate = namespaces.count == 1 ? namespaces[0] : nil
        let stored = candidate.flatMap { readScope(root.appendingPathComponent($0, isDirectory: true)) }
        let fingerprint = identity().fingerprint
        if !wipeOnReady, let candidate, let stored, let fingerprint, stored.identity == fingerprint, !expired(stored) {
            namespace = String(candidate.dropFirst(Self.entryPrefix.count))
            record = stored
        } else {
            namespace = UUID().uuidString
            record = nil
        }
        wipeOnReady = false
        for name in children where name != Self.entryPrefix + namespace {
            moveToTrash(root.appendingPathComponent(name))
        }
        try? fileManager.createDirectory(at: namespaceDirectory(), withIntermediateDirectories: true)
        scheduleTrashCleanup()
    }

    /// 要在锁里调。
    private func wipeLocked() {
        bumpGeneration()
        moveToTrash(namespaceDirectory())
        namespace = UUID().uuidString
        record = nil
        try? FileManager.default.createDirectory(at: namespaceDirectory(), withIntermediateDirectories: true)
        scheduleTrashCleanup()
    }

    private func evictLocked(_ kind: Kind, limit: Limit, keeping kept: String) {
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let files = (try? FileManager.default.contentsOfDirectory(at: kindDirectory(kind), includingPropertiesForKeys: keys)) ?? []
        let entries = files.compactMap { file -> (URL, Int, Date)? in
            guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else { return nil }
            return (file, values.fileSize ?? 0, values.contentModificationDate ?? .distantPast)
        }.sorted { $0.2 > $1.2 }
        var count = 0
        var total = 0
        for (file, size, _) in entries {
            if file.lastPathComponent == kept || (count < limit.maxEntries && total + size <= limit.maxBytes) {
                count += 1
                total += size
            } else {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }

    private func readScope(_ directory: URL) -> ScopeRecord? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent(Self.scopeFile)) else { return nil }
        return try? JSONDecoder().decode(ScopeRecord.self, from: data)
    }

    private func writeScopeLocked(_ next: ScopeRecord) {
        let directory = namespaceDirectory()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(next) {
            try? data.write(to: directory.appendingPathComponent(Self.scopeFile), options: .atomic)
        }
        record = next
    }

    private func namespaceDirectory() -> URL {
        root.appendingPathComponent(Self.entryPrefix + namespace, isDirectory: true)
    }

    private func kindDirectory(_ kind: Kind) -> URL {
        namespaceDirectory().appendingPathComponent(kind.rawValue, isDirectory: true)
    }

    private func entryURL(_ kind: Kind, _ key: String) -> URL {
        kindDirectory(kind).appendingPathComponent(Self.fileName(key))
    }

    /// 改名是一瞬间的事：改完以后旧的就不会再被读到，真正的删除在后台做。
    private func moveToTrash(_ url: URL) {
        let fileManager = FileManager.default
        guard fileManager.fileExists(atPath: url.path), !url.lastPathComponent.hasPrefix(Self.trashPrefix) else { return }
        let trash = root.appendingPathComponent(Self.trashPrefix + UUID().uuidString, isDirectory: true)
        if (try? fileManager.moveItem(at: url, to: trash)) == nil { try? fileManager.removeItem(at: url) }
    }

    private func scheduleTrashCleanup() {
        let root = self.root
        cleanupQueue.async {
            let fileManager = FileManager.default
            let children = (try? fileManager.contentsOfDirectory(atPath: root.path)) ?? []
            for name in children where name.hasPrefix(Self.trashPrefix) {
                try? fileManager.removeItem(at: root.appendingPathComponent(name))
            }
        }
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

extension PersistentCache.Envelope: Encodable where T: Encodable {}
extension PersistentCache.Envelope: Decodable where T: Decodable {}
