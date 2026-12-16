import Foundation

/// 账号上的图标（`GET / PUT /api/app-icon`）：读写的接口拆出来便于单元测试。
protocol AppIconBackend: Sendable {
    /// `GET /api/app-icon`：icon 和本机同形（nil / "character:<id>" / 图片 data URL），updatedAt 为 nil 表示账号上还没保存过，
    /// account 是这个账号的不透明的键。
    func accountAppIcon() async throws -> AppIconResponse

    /// `PUT /api/app-icon`：整体替换，nil 是默认角色 Quill。
    func saveAccountAppIcon(_ icon: String?, expectedUserId: String?) async throws -> AppIconResponse
}

/// 和图标一起记在本机的两项（网页 localStorage 的 `notefable:app-icon-owner` / `notefable:app-icon-pending`，
/// Android SharedPreferences `app_icon` 的 owner / pending；App 里是 UserDefaults 的 `app_icon.owner` / `app_icon.pending`）。
/// - `owner`：本机的图标属于哪个账号（服务端给的 account 键）；未登录时选的为 nil。
/// - `pending`：登录时选的、还没送到账号。
@MainActor
protocol AppIconSyncMemory: AnyObject {
    var owner: String? { get set }
    var pending: Bool { get set }
}

/// 只在内存里的 [AppIconSyncMemory]（测试用）。
@MainActor
final class InMemoryAppIconSyncMemory: AppIconSyncMemory {
    var owner: String?
    var pending = false

    init() {}
}

/// 所有状态切换和本机编辑都在主线程同步完成。每次换身份都换一条发送队列。
@MainActor
final class AppIconSync {
    private let store: AppIconStore
    private let backend: AppIconBackend
    private let memory: AppIconSyncMemory
    private let sessionEpoch: () -> Int?
    private var epoch: Int?
    private var account: String?
    private enum Phase { case initial, active, paused, verifying }
    private var phase = Phase.initial
    private var canChoose: Bool { phase == .initial || phase == .active }
    private var generation = 0
    private var edits = 0
    private var pulls = 0
    private var lastSend: Task<Bool, Never>?
    private var sending: Task<AppIconResponse, Error>?
    private var picker: UUID?

    var signedIn: Bool { epoch != nil }

    init(store: AppIconStore, backend: AppIconBackend, memory: AppIconSyncMemory? = nil,
         sessionEpoch: @escaping () -> Int? = { 0 }) {
        self.store = store
        self.backend = backend
        self.memory = memory ?? InMemoryAppIconSyncMemory()
        self.sessionEpoch = sessionEpoch
        store.setHidden(hasAccountIcon)
    }

    private var hasAccountIcon: Bool { memory.owner != nil || memory.pending }

    private func remember(owner: String?, pending: Bool) {
        if memory.owner != owner { memory.owner = owner }
        if memory.pending != pending { memory.pending = pending }
    }

    /// 图标和归属分别落盘。先标为待发送，避免中途退出后新图片变成访客选择。
    @discardableResult
    private func saveLocal(_ icon: String?, owner: String?, pending: Bool) -> Bool {
        let previousOwner = memory.owner
        let previousPending = memory.pending
        if previousOwner != owner || pending {
            if !previousPending { memory.pending = true }
            if previousOwner != nil, previousOwner != owner { memory.owner = nil }
        }
        guard store.save(icon) else {
            remember(owner: previousOwner, pending: previousPending)
            return false
        }
        remember(owner: owner, pending: pending)
        return true
    }

    private func clearAccountIcon() {
        guard hasAccountIcon else { return }
        guard store.save(nil) else {
            // 写盘失败不能把旧图当成未登录的本机选择。
            store.setHidden(true)
            return
        }
        remember(owner: nil, pending: false)
    }

    private func verifyOwner(_ key: String) {
        // 旧版未标归属的待发送图片也不是访客的选择。
        if hasAccountIcon, memory.owner != key { clearAccountIcon() }
        else { store.setHidden(false) }
    }

    /// 在退出、删除或换登录会话时立即作废旧请求。删除失败可以恢复同一账号。
    func pause() {
        generation += 1
        phase = .paused
        picker = nil
        lastSend = nil
        sending?.cancel()
        sending = nil
        store.setHidden(hasAccountIcon)
    }

    @discardableResult
    func resume() -> Bool {
        guard epoch != nil else { expireSession(); return false }
        phase = .active
        guard current(generation) else { return false }
        if let account { verifyOwner(account) }
        return true
    }

    /// /api/account 的 userId 和图标接口的 account 是同一个不透明键。
    @discardableResult
    func setAccount(signedIn: Bool, key: String? = nil) -> Bool {
        let nextEpoch = signedIn ? sessionEpoch() : nil
        if signedIn && nextEpoch == nil { expireSession(); return false }
        let nextKey = nextEpoch == nil ? nil : key.flatMap { ApiText.isBlank($0) ? nil : $0 }
        if canChoose, epoch == nextEpoch, account == nextKey, !signedIn || nextKey != nil,
           phase != .initial || !hasAccountIcon {
            phase = .active
            return false
        }
        pause()
        epoch = nextEpoch
        account = nextKey
        if !signedIn { phase = .active; return false }
        return resume()
    }

    func verificationNeededAfterLogin() {
        if phase == .paused || phase == .initial { expireSession() }
    }

    // An expired cookie is not evidence that the visible settings belong to
    // a guest. Only the account refresh can enable guest choices again.
    private func expireSession() {
        pause()
        epoch = nil
        account = nil
        phase = .verifying
    }

    private func current(_ started: Int) -> Bool {
        guard generation == started, phase != .paused, let epoch else { return false }
        guard epoch == sessionEpoch() else {
            expireSession()
            return false
        }
        return true
    }

    @discardableResult
    func onForeground() -> Bool {
        _ = current(generation) // 会话可能在后台自然过期。
        return phase == .verifying
    }

    /// 回执表明登录账号不符时立即停止后续发送，等重新读到原账号再重试。
    private func confirmedKey(_ key: String?) -> String? {
        guard let key, !ApiText.isBlank(key) else { return nil }
        if let account, account != key {
            pause()
            phase = .verifying
            return nil
        }
        phase = .active
        account = key
        return key
    }

    func beginPicking() -> UUID {
        let token = UUID()
        picker = token
        return token
    }

    func isPicking(_ token: UUID) -> Bool {
        canChoose && picker == token && (!signedIn || current(generation))
    }

    /// 选中的值和归属在返回前一起写好，异步任务只负责发送和反馈。
    func choose(_ icon: String?) -> Task<Bool, Never>? {
        guard canChoose, !signedIn || current(generation) else { return nil }
        // 冷启动已有会话但还没读到账号时，只能留在本机，不能作为访客的选择送给下一次登录。
        let privateChoice = signedIn || (phase == .initial && sessionEpoch() != nil)
        guard saveLocal(icon, owner: account, pending: privateChoice) else { return nil }
        picker = nil
        edits += 1
        guard signedIn else { return Task { true } }
        return enqueue(store.icon)
    }

    private func enqueue(_ icon: String?) -> Task<Bool, Never> {
        let started = generation
        let edit = edits
        let previous = lastSend
        let task = Task { [weak self] () -> Bool in
            _ = await previous?.value
            guard let self, self.current(started) else { return true }
            let owner = self.account
            let request = Task {
                try Task.checkCancellation()
                return try await self.backend.saveAccountAppIcon(icon, expectedUserId: owner)
            }
            self.sending = request
            defer { if self.generation == started { self.sending = nil } }
            do {
                let response = try await request.value
                guard self.current(started) else { return true }
                guard let key = self.confirmedKey(response.account) else { return edit != self.edits }
                if edit == self.edits { self.remember(owner: key, pending: false) }
                return true
            } catch {
                guard self.current(started) else { return true }
                if (error as? ApiException)?.status == 401 {
                    self.expireSession()
                    return true
                }
                return edit != self.edits
            }
        }
        lastSend = task
        return task
    }

    /// 登录后和打开设置时读取。只允许归属已核实的离线选择重试。
    func pull() async {
        let started = generation
        guard current(started) else { return }
        let before = edits
        pulls += 1
        let mine = pulls
        _ = await lastSend?.value
        guard current(started), edits == before, pulls == mine else { return }
        let remote: AppIconResponse
        do {
            remote = try await backend.accountAppIcon()
        } catch {
            if current(started), edits == before, pulls == mine, (error as? ApiException)?.status == 401 {
                expireSession()
            }
            return
        }
        guard current(started), edits == before, pulls == mine,
              let key = confirmedKey(remote.account) else { return }
        verifyOwner(key)
        guard !hasAccountIcon || memory.owner == key else { return }
        if memory.pending {
            _ = await enqueue(store.icon).value
        } else if let updatedAt = remote.updatedAt, !updatedAt.isEmpty {
            let icon = normalizeAppIcon(remote.icon)
            if icon == store.icon { remember(owner: key, pending: false) }
            else { saveLocal(icon, owner: key, pending: false) }
        } else if let local = store.icon {
            // 只在账号上还没选过时，才用本机访客的值初始化。
            _ = await enqueue(local).value
        }
    }

    func forgetAccount() {
        pause()
        epoch = nil
        account = nil
        phase = .active
        clearAccountIcon()
    }
}

/// [AppIconSyncMemory] 存在 UserDefaults（和图标的 `app_icon.icon` 放在一起）。
@MainActor
final class UserDefaultsAppIconSyncMemory: AppIconSyncMemory {
    static let ownerKey = "app_icon.owner"
    static let pendingKey = "app_icon.pending"

    private let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
    }

    var owner: String? {
        get { defaults.string(forKey: Self.ownerKey) }
        set {
            if let newValue { defaults.set(newValue, forKey: Self.ownerKey) } else { defaults.removeObject(forKey: Self.ownerKey) }
        }
    }

    var pending: Bool {
        get { defaults.bool(forKey: Self.pendingKey) }
        set { defaults.set(newValue, forKey: Self.pendingKey) }
    }
}
