import Foundation

// 本站图片的磁盘缓存（图片的原始字节；`RemoteImageLoader` 用）。冷启动后封面、页面图标、头像、笔记里的图片不用再全部下载一遍。
//
// - 只存内容不会变的地址（`ImageDiskCachePolicy`）：封面 / 页面图标、笔记文件（键是 UUID）、带版本 `v` 的头像，
//   以及按 ID 不变的聊天附件图片、提案缩略图（保留时间更短）。别的地址（外站、data:、没带版本的头像）不存。
// - 按身份分区：条目放在 `<root>/v1-<命名空间>/`；每次换身份（登录、退出、切换账号、删除账号，`AppEnvironment.onIdentityChanged`）
//   调 [removeAll]：换一个新的命名空间、旧目录整个移走再删掉，并让换身份之前发出的读写（[Token]）都作废。
//   所以账号的图片退出后不会再给出，也不会给到下一个账号。
// - 总大小有上限（默认 100 MB），超过时按最近使用的先后删最旧的；单个太大的不存。写入先写临时文件再改名（原子）。
//   过期的条目读到时删；每次启动时也在后台把过期的整个扫掉（不再打开的聊天图片不会一直留着）。
// - 只依赖 Foundation，在 `swift test` 里测。
final class ImageDiskCache: @unchecked Sendable {
    /// 开始读一张图片时拿的凭证：换过身份后，拿着旧凭证的写入不再生效。
    struct Token: Equatable, Sendable {
        fileprivate let generation: UInt64
    }

    static let defaultMaxBytes = 100 * 1024 * 1024
    static let defaultMaxEntryBytes = 16 * 1024 * 1024

    let root: URL
    let maxBytes: Int
    let maxEntryBytes: Int

    private struct Entry {
        var size: Int
        var lastUsed: Date
    }

    private static let entryPrefix = "v1-"
    private static let trashPrefix = "trash-"
    private static let tmpName = "tmp"
    private static let fileExtension = "img"

    /// 保护命名空间、索引和总大小。磁盘的扫描、淘汰会在它里面做，所以主线程上的 [token] 不拿它。
    private let lock = NSLock()
    /// 只保护代数（[token] 在主线程上调，不能等别的线程上的磁盘操作）。要两把锁时先拿 [lock]。
    private let generationLock = NSLock()
    private let now: () -> Date
    private let cleanupQueue = DispatchQueue(label: "notefable.image-disk-cache.cleanup", qos: .utility)
    private var generationValue: UInt64 = 0
    private var generation: UInt64 {
        generationLock.lock()
        defer { generationLock.unlock() }
        return generationValue
    }
    private var namespace: String
    /// 当前命名空间里的条目（文件名 → 大小、最近使用）。第一次要用时从目录读。
    private var index: [String: Entry]?
    private var totalBytes = 0

    /// 正式的位置：系统可以在空间不够时清掉的 Caches 目录（不进备份）。
    static func defaultRoot() -> URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return caches.appendingPathComponent("NoteFableImages", isDirectory: true)
    }

    init(root: URL, maxBytes: Int = ImageDiskCache.defaultMaxBytes, maxEntryBytes: Int = ImageDiskCache.defaultMaxEntryBytes, now: @escaping () -> Date = Date.init) {
        self.root = root
        self.maxBytes = maxBytes
        self.maxEntryBytes = min(maxEntryBytes, maxBytes)
        self.now = now
        let fileManager = FileManager.default
        try? fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        let children = (try? fileManager.contentsOfDirectory(atPath: root.path)) ?? []
        // 接着用上次的命名空间（上次退出前最后一个身份的），其余的（更早的命名空间、没删完的、临时文件）都清掉。
        // 命名空间不止一个（换身份时旧的没能移走）就分不清哪个是当前身份的：全部不用，换一个新的。
        let namespaces = children.filter { $0.hasPrefix(Self.entryPrefix) }
        namespace = namespaces.count == 1 ? String(namespaces[0].dropFirst(Self.entryPrefix.count)) : UUID().uuidString
        try? fileManager.createDirectory(at: root.appendingPathComponent(Self.entryPrefix + namespace, isDirectory: true), withIntermediateDirectories: true)
        let stale = children.filter { $0 != Self.entryPrefix + namespace }
        for name in stale { moveToTrash(root.appendingPathComponent(name)) }
        scheduleTrashCleanup()
        scheduleExpiredSweep()
    }

    /// 读之前拿凭证；写入时带上（[store]）。不碰磁盘，主线程上调也不会等。
    func token() -> Token {
        Token(generation: generation)
    }

    /// 存着、没过期、属于当前身份的那张图片的字节；没有就是 nil。会读磁盘，不要在主线程上调（用 [loadData]）。
    func data(for key: String) -> Data? {
        let (file, start) = locked { (entryURL(key), generation) }
        guard let raw = try? Data(contentsOf: file) else { return nil }
        guard let payload = Self.decode(raw, key: key, now: now()) else {
            // 过期或坏了：删掉读到的这个文件（换过身份就不动新命名空间里的）。
            locked {
                guard generation == start else { return }
                if let old = index?[file.lastPathComponent] {
                    totalBytes -= old.size
                    index?[file.lastPathComponent] = nil
                }
                try? FileManager.default.removeItem(at: file)
            }
            return nil
        }
        let touched: Bool = locked {
            // 读的途中换了身份：这是上一个身份的，不给。
            guard generation == start else { return false }
            if index != nil { index?[file.lastPathComponent]?.lastUsed = now() }
            return true
        }
        guard touched else { return nil }
        // 记下最近使用（下次启动时按它排 LRU）；失败也没关系。
        try? FileManager.default.setAttributes([.modificationDate: now()], ofItemAtPath: file.path)
        return payload
    }

    /// 存一张图片，[maxAge] 秒后过期。凭证是换过身份之前拿的、太大，或写不进去时不存，返回 false。
    @discardableResult
    func store(_ data: Data, for key: String, maxAge: TimeInterval, token: Token) -> Bool {
        guard maxAge > 0, data.count <= maxEntryBytes, locked({ token.generation == generation }) else { return false }
        let fileManager = FileManager.default
        let tmpDirectory = root.appendingPathComponent(Self.tmpName, isDirectory: true)
        try? fileManager.createDirectory(at: tmpDirectory, withIntermediateDirectories: true)
        let tmp = tmpDirectory.appendingPathComponent(UUID().uuidString)
        let encoded = Self.encode(data, key: key, expiresAt: now().addingTimeInterval(maxAge))
        guard (try? encoded.write(to: tmp)) != nil else { return false }
        lock.lock()
        defer { lock.unlock() }
        guard token.generation == generation else {
            try? fileManager.removeItem(at: tmp)
            return false
        }
        let destination = entryURL(key)
        loadIndexIfNeeded()
        let name = destination.lastPathComponent
        if let old = index?[name] {
            totalBytes -= old.size
            index?[name] = nil
            try? fileManager.removeItem(at: destination)
        }
        do {
            try fileManager.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try fileManager.moveItem(at: tmp, to: destination)
        } catch {
            try? fileManager.removeItem(at: tmp)
            return false
        }
        let stamp = now()
        // 最近使用记在文件的修改时间上（下次启动时按它排 LRU）。
        try? fileManager.setAttributes([.modificationDate: stamp], ofItemAtPath: destination.path)
        index?[name] = Entry(size: encoded.count, lastUsed: stamp)
        totalBytes += encoded.count
        evictIfNeeded(keeping: name)
        return true
    }

    /// 删掉一张（读出来坏了、解不出来时）。
    func remove(_ key: String) {
        lock.lock()
        defer { lock.unlock() }
        let file = entryURL(key)
        if let old = index?[file.lastPathComponent] {
            totalBytes -= old.size
            index?[file.lastPathComponent] = nil
        }
        try? FileManager.default.removeItem(at: file)
    }

    /// 换身份时调：之前存的全部不再给出（换新的命名空间，旧目录移走后在后台删掉），之前的凭证全部作废。
    func removeAll() {
        lock.lock()
        generationLock.lock()
        generationValue &+= 1
        generationLock.unlock()
        let old = namespaceDirectory()
        namespace = UUID().uuidString
        index = [:]
        totalBytes = 0
        moveToTrash(old)
        try? FileManager.default.createDirectory(at: namespaceDirectory(), withIntermediateDirectories: true)
        lock.unlock()
        scheduleTrashCleanup()
    }

    /// 当前身份存着的总字节数（测试和调试用）。
    var storedBytes: Int {
        locked {
            loadIndexIfNeeded()
            return totalBytes
        }
    }

    /// 等后台的清理做完（测试用）。
    func waitForCleanup() {
        cleanupQueue.sync {}
    }

    // MARK: - 给界面层用（不在主线程上碰磁盘）

    func loadData(for key: String) async -> Data? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(returning: self.data(for: key))
            }
        }
    }

    func storeInBackground(_ data: Data, for key: String, maxAge: TimeInterval, token: Token) {
        DispatchQueue.global(qos: .utility).async {
            self.store(data, for: key, maxAge: maxAge, token: token)
        }
    }

    // MARK: - 内部

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    private func namespaceDirectory() -> URL {
        root.appendingPathComponent(Self.entryPrefix + namespace, isDirectory: true)
    }

    private func entryURL(_ key: String) -> URL {
        namespaceDirectory().appendingPathComponent(Self.fileName(key))
    }

    /// 要在锁里调。
    private func loadIndexIfNeeded() {
        guard index == nil else { return }
        var entries: [String: Entry] = [:]
        var total = 0
        let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let files = (try? FileManager.default.contentsOfDirectory(at: namespaceDirectory(), includingPropertiesForKeys: keys)) ?? []
        for file in files where file.pathExtension == Self.fileExtension {
            guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else { continue }
            let size = values.fileSize ?? 0
            entries[file.lastPathComponent] = Entry(size: size, lastUsed: values.contentModificationDate ?? .distantPast)
            total += size
        }
        index = entries
        totalBytes = total
        evictIfNeeded(keeping: nil)
    }

    /// 要在锁里调。超过上限时删最久没用的，直到降到上限的 90%（不用每存一张就删一次）。
    private func evictIfNeeded(keeping kept: String?) {
        guard totalBytes > maxBytes, let entries = index else { return }
        let target = maxBytes / 10 * 9
        for (name, entry) in entries.sorted(by: { $0.value.lastUsed < $1.value.lastUsed }) {
            if totalBytes <= target { break }
            if name == kept { continue }
            try? FileManager.default.removeItem(at: namespaceDirectory().appendingPathComponent(name))
            index?[name] = nil
            totalBytes -= entry.size
        }
    }

    /// 改名是一瞬间的事：改完以后旧的就不会再被读到，真正的删除在后台做。
    private func moveToTrash(_ url: URL) {
        let fileManager = FileManager.default
        guard fileManager.fileExists(atPath: url.path) else { return }
        if url.lastPathComponent.hasPrefix(Self.trashPrefix) { return }
        let trash = root.appendingPathComponent(Self.trashPrefix + UUID().uuidString, isDirectory: true)
        if (try? fileManager.moveItem(at: url, to: trash)) == nil { try? fileManager.removeItem(at: url) }
    }

    /// 后台把当前命名空间里过期（或文件头坏了）的条目删掉。只读每个文件开头的几个字节。
    private func scheduleExpiredSweep() {
        let current = locked { namespace }
        let directory = root.appendingPathComponent(Self.entryPrefix + current, isDirectory: true)
        cleanupQueue.async { [weak self] in
            guard let self else { return }
            let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
            for file in files where file.pathExtension == Self.fileExtension {
                guard Self.isExpired(fileAt: file, now: self.now()) else { continue }
                self.locked {
                    // 换过身份（目录已经移走）就不管；在锁里再看一次，刚被重新写过的不删。
                    guard self.namespace == current, Self.isExpired(fileAt: file, now: self.now()) else { return }
                    let name = file.lastPathComponent
                    if let old = self.index?[name] {
                        self.totalBytes -= old.size
                        self.index?[name] = nil
                    }
                    try? FileManager.default.removeItem(at: file)
                }
            }
        }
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

    // MARK: - 文件格式：魔数 "NFIC" + 版本 1 + 过期时刻（毫秒，大端 Int64）+ 键的长度（大端 UInt32）+ 键（UTF-8）+ 图片字节

    private static let magic = Data("NFIC".utf8)
    private static let formatVersion: UInt8 = 1

    static func fileName(_ key: String) -> String {
        // 两个不同起点的 FNV-1a 64 位散列拼成 32 位十六进制；万一撞上，文件头里的键对不上就当没有。
        var first: UInt64 = 0xcbf2_9ce4_8422_2325
        var second: UInt64 = 0x84222325_cbf29ce4
        for byte in key.utf8 {
            first = (first ^ UInt64(byte)) &* 0x0000_0100_0000_01b3
            second = (second ^ UInt64(byte)) &* 0x0000_0100_0000_01b3
        }
        func hex(_ value: UInt64) -> String {
            let digits = String(value, radix: 16)
            return String(repeating: "0", count: 16 - digits.count) + digits
        }
        return hex(first) + hex(second) + "." + fileExtension
    }

    /// 文件头里的过期时刻已过，或文件头读不出来（坏了）。读不到文件（已经没了）不算。
    static func isExpired(fileAt url: URL, now: Date) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? handle.close() }
        let headerCount = magic.count + 1 + 8
        guard let header = try? handle.read(upToCount: headerCount), header.count == headerCount,
              header.prefix(magic.count) == magic, header[header.startIndex + magic.count] == formatVersion else { return true }
        var millis: Int64 = 0
        for byte in header.suffix(8) { millis = (millis << 8) | Int64(byte) }
        return Double(millis) / 1000 <= now.timeIntervalSince1970
    }

    static func encode(_ payload: Data, key: String, expiresAt: Date) -> Data {
        let keyBytes = Data(key.utf8)
        var data = Data()
        data.reserveCapacity(magic.count + 1 + 8 + 4 + keyBytes.count + payload.count)
        data.append(magic)
        data.append(formatVersion)
        var millis = Int64((expiresAt.timeIntervalSince1970 * 1000).rounded()).bigEndian
        withUnsafeBytes(of: &millis) { data.append(contentsOf: $0) }
        var keyLength = UInt32(keyBytes.count).bigEndian
        withUnsafeBytes(of: &keyLength) { data.append(contentsOf: $0) }
        data.append(keyBytes)
        data.append(payload)
        return data
    }

    /// 文件头对（魔数、版本、键一样）而且没过期时的图片字节；否则 nil。
    static func decode(_ raw: Data, key: String, now: Date) -> Data? {
        let bytes = [UInt8](raw.prefix(magic.count + 1 + 8 + 4))
        guard bytes.count == magic.count + 1 + 8 + 4, Data(bytes.prefix(magic.count)) == magic, bytes[magic.count] == formatVersion else { return nil }
        var millis: Int64 = 0
        for byte in bytes[(magic.count + 1)..<(magic.count + 9)] { millis = (millis << 8) | Int64(byte) }
        var keyLength: UInt32 = 0
        for byte in bytes[(magic.count + 9)..<(magic.count + 13)] { keyLength = (keyLength << 8) | UInt32(byte) }
        let keyStart = raw.startIndex + magic.count + 13
        guard raw.count - (magic.count + 13) >= Int(keyLength) else { return nil }
        let keyEnd = keyStart + Int(keyLength)
        guard raw[keyStart..<keyEnd] == Data(key.utf8) else { return nil }
        guard Double(millis) / 1000 > now.timeIntervalSince1970 else { return nil }
        return Data(raw[keyEnd...])
    }
}

/// 哪些本站图片可以放进磁盘缓存、放多久（[ImageDiskCache]）。传进来的是 App 的客户端补成完整地址后的本站地址。
enum ImageDiskCachePolicy {
    /// 地址里的键或版本一变内容就换的（服务端 `Cache-Control: private, max-age=31536000, immutable`）：封面 / 页面图标、笔记文件、带版本的头像。
    static let immutableMaxAge: TimeInterval = 30 * 24 * 60 * 60
    /// 按 ID 不变、但会随聊天一起删掉的：聊天附件图片、提案缩略图。留得短一些。
    static let chatImageMaxAge: TimeInterval = 7 * 24 * 60 * 60

    private static let idSegment = #"[A-Za-z0-9_-]{1,64}"#

    /// 可以存就返回保留的秒数，不能存是 nil。
    static func maxAge(for url: String) -> TimeInterval? {
        guard let components = URLComponents(string: url), components.fragment == nil else { return nil }
        let path = components.percentEncodedPath
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let matches = items.filter { $0.name == name }
            guard matches.count == 1, let value = matches[0].value, !value.isEmpty else { return nil }
            return value
        }
        switch path {
        case "/api/pages/covers", "/api/pages/files":
            return value("key") != nil ? immutableMaxAge : nil
        case "/api/account/avatar":
            return value("v") != nil ? immutableMaxAge : nil
        default:
            break
        }
        if path.range(of: "^/api/attachments/\(idSegment)/image$", options: .regularExpression) != nil, items.isEmpty {
            return chatImageMaxAge
        }
        if path.range(of: "^/api/proposals/\(idSegment)/image$", options: .regularExpression) != nil,
           let change = value("change"), change.range(of: "^[0-9]{1,4}$", options: .regularExpression) != nil,
           let side = value("side"), side == "before" || side == "after" {
            return chatImageMaxAge
        }
        return nil
    }
}
