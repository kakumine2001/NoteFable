import Foundation

/// 输入栏里一个附件的上传状态（网页 src/lib/eager-uploads.ts 的 EagerUploadState，Android 的 FileUpload）。
enum FileUpload: Equatable, Sendable {
    /// 正在上传或排队。`progress` 是 0...100；还不知道（排队、申请凭证）时为 nil。
    case uploading(progress: Int?)
    /// 传好了：发送时直接把 `ticket` 交给服务端。`uploadedAt`（毫秒）用来判断凭证是不是快过期了。
    case ready(ticket: String, path: String, uploadedAt: Int)
    /// 没传上去。`storageLimit` 不为 nil 时是存储空间不够（413 storage_limit）。
    case failed(storageLimit: StorageLimitInfo?)

    var isUploading: Bool {
        if case .uploading = self { return true }
        return false
    }

    var isReady: Bool {
        if case .ready = self { return true }
        return false
    }

    var isFailed: Bool {
        if case .failed = self { return true }
        return false
    }

    var ticket: String? {
        if case let .ready(ticket, _, _) = self { return ticket }
        return nil
    }
}

/// 同时上传的个数（和网页 EAGER_UPLOAD_CONCURRENCY 一致）。
let EAGER_UPLOAD_CONCURRENCY = 3

/// 凭证一小时过期（服务端 chat-upload-ticket.ts）：超过 45 分钟的在发送前重新上传。
let EAGER_UPLOAD_MAX_AGE_MS = 45 * 60 * 1000

/// 加进输入栏的附件立刻在后台逐个上传（最多 `concurrency` 个同时），发送时只交出已经传好的凭证（网页 EagerUploads，
/// Android ui/EagerUploads.kt）。键是附件的 uri。只在主线程上用。
///
/// - 移除上传中的附件会取消它，凭证（包括取消时刚好传完的）随后删掉；移除传好的附件在后台删掉它的临时文件。
/// - 发送时 `detach` 把凭证交给这次发送，之后由服务端处理完删掉；被拒绝放回输入栏的附件没有状态，`sync` 会重新上传。
/// - 换身份时 `dispose`：取消上传、删掉传好的临时文件（服务端定时清理兜底）。
@MainActor
final class EagerUploads {
    @MainActor
    private final class Entry {
        let file: LocalFile
        var state: FileUpload
        var attempt = 0
        var job: ChatJob?

        init(file: LocalFile, state: FileUpload) {
            self.file = file
            self.state = state
        }
    }

    private let backend: ChatBackend
    private let concurrency: Int
    private var paused = false
    private let now: @MainActor () -> Int
    private let beforeUpload: @MainActor () async -> Void
    private let onStorageLimit: @MainActor (StorageLimitInfo) -> Void
    private let onChange: @MainActor ([String: FileUpload]) -> Void

    private var entries: [String: Entry] = [:]
    /// 等空位的附件（按加进来的顺序）。
    private var queue: [String] = []
    private var active = 0
    private var attempts = 0
    /// 在 `prepareSend` 里等状态变化的调用方。
    private var waiters: [Int: CheckedContinuation<Void, Never>] = [:]
    private var nextWaiter = 0

    /// 当前每个附件的状态（给界面看）。
    private(set) var states: [String: FileUpload] = [:]

    init(
        backend: ChatBackend,
        concurrency: Int = EAGER_UPLOAD_CONCURRENCY,
        now: @escaping @MainActor () -> Int = { Int(Date().timeIntervalSince1970 * 1000) },
        /// 申请凭证前要等的事（例如第一次请求还在建立匿名身份 cookie）。
        beforeUpload: @escaping @MainActor () async -> Void = {},
        onStorageLimit: @escaping @MainActor (StorageLimitInfo) -> Void = { _ in },
        onChange: @escaping @MainActor ([String: FileUpload]) -> Void = { _ in }
    ) {
        self.backend = backend
        self.concurrency = max(1, concurrency)
        self.now = now
        self.beforeUpload = beforeUpload
        self.onStorageLimit = onStorageLimit
        self.onChange = onChange
    }

    func state(_ uri: String) -> FileUpload? {
        entries[uri]?.state
    }

    /// 开始上传一个附件。已经有状态的附件不重复上传。
    func start(_ file: LocalFile) {
        guard entries[file.uri] == nil else { return }
        entries[file.uri] = Entry(file: file, state: .uploading(progress: nil))
        enqueue(file.uri)
        changed()
        pump()
    }

    /// 失败的附件点了重试：只重传这一个。
    func retry(_ uri: String) {
        guard let entry = entries[uri], entry.state.isFailed else { return }
        entry.state = .uploading(progress: nil)
        enqueue(uri)
        changed()
        pump()
    }

    /// 附件被移除：上传中的取消；传好的删掉临时文件。
    func remove(_ uri: String) {
        guard let entry = entries.removeValue(forKey: uri) else { return }
        queue.removeAll { $0 == uri }
        entry.attempt = -1
        entry.job?.cancel()
        if let ticket = entry.state.ticket { discard([ticket]) }
        changed()
    }

    /// 跟输入栏的附件对齐：不在了的移除，还没有状态的开始上传。
    /// 当前模型用不了的附件（`eligible` 为 false，例如不能读图的模型下的图片）先不传，换回能用的模型时再传。
    func sync(_ files: [LocalFile], eligible: (LocalFile) -> Bool) {
        let present = Set(files.map(\.uri))
        for uri in entries.keys where !present.contains(uri) { remove(uri) }
        for file in files where eligible(file) { start(file) }
    }

    /// 这组附件都传好了，而且凭证都还新鲜：按顺序返回凭证；否则 nil。
    func freshTickets(_ uris: [String], maxAgeMs: Int = EAGER_UPLOAD_MAX_AGE_MS) -> [String]? {
        let time = now()
        var tickets: [String] = []
        for uri in uris {
            guard case let .ready(ticket, _, uploadedAt) = entries[uri]?.state, time - uploadedAt <= maxAgeMs else { return nil }
            tickets.append(ticket)
        }
        return tickets
    }

    /// 发送前：快过期的凭证重新上传，等这组附件都传完，按顺序返回凭证。
    /// 有失败的、或等待期间被移除的（或调用方被取消）返回 nil（文字和附件留在输入栏）。
    func prepareSend(_ uris: [String], maxAgeMs: Int = EAGER_UPLOAD_MAX_AGE_MS) async -> [String]? {
        // 先看有没有失败或被移除的：有就什么都不重传，直接不发（否则排进队列的重传没人启动）。
        if uris.contains(where: { entries[$0] == nil || entries[$0]?.state.isFailed == true }) { return nil }
        let time = now()
        var restarted = false
        for uri in uris {
            guard let entry = entries[uri] else { continue }
            if case let .ready(ticket, _, uploadedAt) = entry.state, time - uploadedAt > maxAgeMs {
                discard([ticket])
                entry.state = .uploading(progress: nil)
                enqueue(uri)
                restarted = true
            }
        }
        if restarted {
            changed()
            pump()
        }
        while uris.contains(where: { entries[$0]?.state.isUploading == true }) {
            await waitForChange()
            if Task.isCancelled { return nil }
        }
        var tickets: [String] = []
        for uri in uris {
            guard let ticket = entries[uri]?.state.ticket else { return nil }
            tickets.append(ticket)
        }
        return tickets
    }

    /// 发送拿走这组附件的凭证：之后由服务端用完删掉，这里不再删、不再管。返回按顺序的凭证。
    @discardableResult
    func detach(_ uris: [String]) -> [String] {
        var tickets: [String] = []
        for uri in uris {
            guard let ticket = entries[uri]?.state.ticket else { continue }
            entries[uri] = nil
            tickets.append(ticket)
        }
        if !tickets.isEmpty { changed() }
        return tickets
    }

    // A canceled send that never reached the server still owns its tickets.
    // Keep their original timestamps so the normal expiry check still applies.
    func reclaim(_ files: [LocalFile], ready: [String: FileUpload]) {
        var unused: [String] = []
        var restored = false
        for file in files {
            guard let state = ready[file.uri], let ticket = state.ticket else { continue }
            if let current = entries[file.uri] {
                if current.state.ticket != ticket { unused.append(ticket) }
            } else {
                entries[file.uri] = Entry(file: file, state: state)
                restored = true
            }
        }
        discard(unused)
        if restored { changed() }
    }

    /// 换身份：取消所有上传，删掉传好的临时文件。
    func dispose() {
        guard !entries.isEmpty else { return }
        var tickets: [String] = []
        for entry in entries.values {
            entry.attempt = -1
            entry.job?.cancel()
            if let ticket = entry.state.ticket { tickets.append(ticket) }
        }
        entries = [:]
        queue = []
        discard(tickets)
        changed()
    }

    // MARK: - 内部

    private func enqueue(_ uri: String) {
        attempts += 1
        entries[uri]?.attempt = attempts
        entries[uri]?.job = nil
        queue.append(uri)
    }

    func setPaused(_ value: Bool) {
        paused = value
        if !paused { pump() }
    }

    /// 有空位就开始排队中的附件。
    private func pump() {
        while !paused, active < concurrency, !queue.isEmpty {
            let uri = queue.removeFirst()
            guard let entry = entries[uri], entry.state.isUploading, entry.job == nil else { continue }
            let attempt = entry.attempt
            active += 1
            let job = ChatJob()
            entry.job = job
            // 还没开始就被取消（刚加就移除）也要跑完收尾，把空位还回来。
            job.start(skipIfCancelled: false) { [self] in
                await run(uri, entry, attempt)
                active -= 1
                pump()
            }
        }
    }

    private func run(_ uri: String, _ entry: Entry, _ attempt: Int) async {
        func current() -> Bool { entries[uri] === entry && entry.attempt == attempt }
        guard current() else { return }
        var ticket: String?
        do {
            await beforeUpload()
            try Task.checkCancellation()
            guard current() else { return }
            if paused {
                enqueue(uri)
                return
            }
            let plan = try await backend.prepareUploads([entry.file])
            guard plan.uploads.count == 1, let slot = plan.uploads.first else { throw ChatTurnError("Upload slots are missing.") }
            ticket = slot.ticket
            try Task.checkCancellation()
            if paused {
                if current() { enqueue(uri) }
                discard([slot.ticket])
                return
            }
            try await backend.uploadFile(slot: slot, mode: plan.mode, file: entry.file) { percent in
                // 进度从后台线程报回来：回到主线程，只收这一次尝试的。
                Task { @MainActor [weak self] in self?.report(uri, entry, attempt, percent) }
            }
            guard current(), !Task.isCancelled else {
                // 移除、换身份时刚好传完：这个临时文件没人用了。
                discard([slot.ticket])
                return
            }
            entry.job = nil
            entry.state = .ready(ticket: slot.ticket, path: slot.path, uploadedAt: now())
            changed()
        } catch {
            if let ticket { discard([ticket]) }
            guard current(), !(error is CancellationError), !Task.isCancelled else { return }
            let storage = (error as? ApiException)?.storageLimitInfo
            entry.job = nil
            entry.state = .failed(storageLimit: storage)
            changed()
            if let storage { onStorageLimit(storage) }
        }
    }

    private func report(_ uri: String, _ entry: Entry, _ attempt: Int, _ percent: Int) {
        guard entries[uri] === entry, entry.attempt == attempt, entry.state.isUploading else { return }
        let progress = min(100, max(0, percent))
        guard entry.state != .uploading(progress: progress) else { return }
        entry.state = .uploading(progress: progress)
        changed()
    }

    /// 删掉没人用的临时文件。不随取消一起停掉（discardUploads 自己保证调用它的任务被取消也照样发出去）。
    private func discard(_ tickets: [String]) {
        guard !tickets.isEmpty else { return }
        let backend = backend
        Task { @MainActor in await backend.discardUploads(tickets) }
    }

    private func waitForChange() async {
        nextWaiter += 1
        let id = nextWaiter
        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                if Task.isCancelled {
                    continuation.resume()
                } else {
                    waiters[id] = continuation
                }
            }
        } onCancel: {
            Task { @MainActor in self.waiters.removeValue(forKey: id)?.resume() }
        }
    }

    private func changed() {
        var snapshot: [String: FileUpload] = [:]
        for (uri, entry) in entries { snapshot[uri] = entry.state }
        states = snapshot
        onChange(snapshot)
        let waiting = waiters.values
        waiters = [:]
        waiting.forEach { $0.resume() }
    }
}
