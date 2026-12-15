import Foundation
import Observation

enum SignInProvider: Equatable, Sendable {
    case google
    case apple
}

struct AccountUiState: Equatable, Sendable {
    /// 账号读到过（网页 account !== null）。读失败时保持原样：语言同步在读到之前什么都不做。
    var loaded = false
    /// 服务端开了登录才显示登录入口（和网页 AccountButton 一样，未配置时什么都不显示）。
    var configured = false
    /// 显示用的资料：服务端确认过的 + 还没确认的编辑（网页 account-store 的 view()）。
    var user: AccountUser? = nil
    var googleClientId: String? = nil
    /// 登录窗口里列哪些方式（服务端 `GET /api/account` 的 google / email）。
    /// 这个安装包没有配 Google 登录（没有注入取令牌的方法）时 googleEnabled 一直是 false。
    var googleEnabled = true
    var emailEnabled = false
    var appleEnabled = false
    var appStoreBilling = false
    var signingIn = false
    /// 当前正在走哪一家原生登录（Google / Apple），用于只在对应按钮上显示加载中。
    var signingInProvider: SignInProvider? = nil
    /// 正在退出登录或删除账号：不再接收新的资料编辑，界面语言也不跟着账号同步。
    var signingOut = false
    /// 上一次登录失败：按钮文字换成"登录失败，请重试"。
    var signInFailed = false
    /// 资料保存失败时的提示：服务端的英文原句（经系统文词典翻译），没有时是网页兜底的 "Could not save."。
    var profileError: ProfileError? = nil
    /// 头像照片正在上传（网页 ProfileMenu 的 uploading：期间菜单不关、保存键变"正在保存…"）。
    var uploading = false
    /// 照片这一栏的提示（网页 uploadError）。
    var photoError: PhotoError? = nil
}

/// 资料（名字 / 图标）保存失败的原因。
enum ProfileError: Equatable, Sendable {
    case server(String)
    /// 网页 account-store 的兜底文 "Could not save."（acct_could_not_save）。
    case couldNotSave
}

/// 邮箱登录失败的原因：服务端原句，或网页的两句兜底文。
enum SignInError: Equatable, Sendable {
    case server(String)
    case generic
    case offline
}

/// 照片栏的提示：选的文件不对，或上传失败（服务端原句 / 网页的两句兜底文）。
enum PhotoError: Equatable, Sendable {
    case notImage
    case tooLarge
    case server(String)
    case uploadFailed
    case offline
}

/// 选的原图上限（网页 MAX_PICKED_BYTES）；真正上传的是裁好的 512 图。
let MAX_PICKED_PHOTO_BYTES: Int64 = 10 * 1024 * 1024

/// 选好的文件能不能进裁剪（网页 choosePhoto）：不是图片、超过 10 MB 的直接提示。读不到大小时交给解码去判断。
func checkPickedPhoto(mimeType: String?, size: Int64?) -> PhotoError? {
    guard let mimeType, mimeType.hasPrefix("image/") else { return .notImage }
    if let size, size > MAX_PICKED_PHOTO_BYTES { return .tooLarge }
    return nil
}

/// 侧栏底部的账号。登录 / 退出都会换身份，成功后由界面通知聊天页重新加载（onIdentityChanged）。
/// Google 的账号选择框要界面层来弹，所以"拿 ID 令牌"由外面注入（[requestGoogleIdToken]）。
@MainActor
@Observable
final class AccountViewModel {
    /// 让用户选 Google 账号并拿到 ID 令牌。[clientId] 是服务端给的 Web 客户端 ID（令牌的 audience），
    /// [nonce] 是服务端发的一次性值。返回 nil 表示用户关掉了选择框；出错就抛。
    typealias GoogleIdTokenRequest = @MainActor (_ clientId: String, _ nonce: String) async throws -> String?

    private(set) var state = AccountUiState()
    private var changingIdentity: Bool { state.signingIn || state.signingOut }

    /// 预取的 Apple 一次性校验码有效期（服务端 300 秒，这里留 2 分钟余量给 Face ID 与换令牌）。
    static let appleNonceTtlSeconds: TimeInterval = 180

    @ObservationIgnored private let backend: AccountBackend
    /// 侧栏列表和聊天历史的磁盘缓存（Core/Support/PersistentCache.swift）：/api/account 说的账号和存的时候不同就清掉。
    @ObservationIgnored private let dataCache: PersistentCache?
    @ObservationIgnored private let appIconSync: AppIconSync?
    @ObservationIgnored private let profile: AccountProfileBackend
    @ObservationIgnored private let requestGoogleIdToken: GoogleIdTokenRequest?
    @ObservationIgnored private let sleep: (Int) async throws -> Void
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private let work = PendingWork()

    // 打开登录窗口时预取的 Apple nonce，点按钮时无需再等一次跨网往返即可立刻弹 Face ID。
    @ObservationIgnored private var cachedAppleNonce: (value: String, fetchedAt: Date)?
    @ObservationIgnored private var appleNonceTask: Task<String?, Never>?
    @ObservationIgnored private var appleNonceGeneration = 0
    /// 换身份时递增，旧的账号读取、排队中的资料编辑和在途的回执一并作废。
    @ObservationIgnored private var accountGeneration = 0
    @ObservationIgnored private var retryAccountTask: Task<Void, Never>?

    // 和网页 account-store 一样：服务端确认过的资料 + 还没确认的编辑，界面看到的是两者叠起来的结果（先显示，后保存）。
    @ObservationIgnored private var confirmed: AccountUser?
    @ObservationIgnored private var confirmedKey: String?
    // A login can already own chats before its profile has loaded.
    @ObservationIgnored private var awaitingAuthenticatedProfile: Bool
    @ObservationIgnored var onSessionChanged: (@MainActor (_ guest: Bool) -> Void)?
    @ObservationIgnored private var refreshSequence = 0
    private let onVerification: @MainActor (SessionVerification) -> Void
    @ObservationIgnored private var verificationState = SessionVerification.ready

    private func verification(_ value: SessionVerification) {
        verificationState = value
        onVerification(value)
    }
    @ObservationIgnored private var pending: [(id: Int, edit: ProfileEdit)] = []
    @ObservationIgnored private var nextEditId = 0

    // 资料和照片按发出的顺序一个一个送，旧的回复不会盖掉新的编辑；退出前也等它们送完。
    @ObservationIgnored private let saves = SerialWorkQueue()

    // 仅内存 SWR 缓存：设置页的方案用量与自定义指令，按当前身份隔离，换身份立即清空。
    @ObservationIgnored private var settingsCacheGen = 0
    @ObservationIgnored private var planMutationSeq = 0
    @ObservationIgnored private var instructionsMutationSeq = 0
    @ObservationIgnored private var settingsIdentityKey: String? = nil
    @ObservationIgnored private var planCache: PlanInfo? = nil
    @ObservationIgnored private var instructionsCache: String? = nil

    func cachedPlan() -> PlanInfo? {
        planCache
    }

    func cachedCustomInstructions() -> String? {
        instructionsCache
    }

    func invalidateCachedPlan() {
        planMutationSeq += 1
        planCache = nil
    }

    func clearSettingsCache() {
        settingsCacheGen += 1
        planMutationSeq += 1
        instructionsMutationSeq += 1
        planCache = nil
        instructionsCache = nil
    }

    private static func identityKey(_ user: AccountUser?) -> String {
        guard let user else { return "anon" }
        return "user:\(user.email ?? "")|\(user.appleProfile == true ? "1" : "0")|\(user.googleName ?? "")|\(user.image ?? "")"
    }

    /// - Parameters:
    ///   - requestGoogleIdToken: 没配 Google 登录的安装包传 nil：登录窗口只有邮箱验证码。
    ///   - sleep: 等这么多毫秒（被取消时抛错）；测试里换成假的。
    ///   - now: 当前时间（用于校验预取的 Apple nonce 是否过期）；测试里换成假的。
    init(
        backend: AccountBackend,
        profile: AccountProfileBackend,
        requestGoogleIdToken: GoogleIdTokenRequest? = nil,
        sleep: @escaping (Int) async throws -> Void = { try await Task.sleep(nanoseconds: UInt64(max($0, 0)) * 1_000_000) },
        now: @escaping () -> Date = Date.init,
        dataCache: PersistentCache? = nil,
        appIconSync: AppIconSync? = nil,
        expectsAuthenticatedProfile: Bool = false,
        verification: @escaping @MainActor (SessionVerification) -> Void = { _ in }
    ) {
        self.dataCache = dataCache
        self.appIconSync = appIconSync
        self.awaitingAuthenticatedProfile = expectsAuthenticatedProfile
        self.onVerification = verification
        self.backend = backend
        self.profile = profile
        self.requestGoogleIdToken = requestGoogleIdToken
        self.sleep = sleep
        self.now = now
        state.googleEnabled = requestGoogleIdToken != nil
        refresh()
    }

    /// 等自己发起的请求都结束（单元测试用）。
    func idle() async {
        while let task = appleNonceTask {
            _ = await task.value
        }
        await work.idle()
    }

    private func publish() {
        let user = confirmed.map { base in pending.reduce(base) { applyProfileEdit($0, $1.edit) } }
        if state.user != user { state.user = user }
    }

    private func setConfirmed(_ user: AccountUser?) {
        let nextKey = Self.identityKey(user)
        if settingsIdentityKey != nextKey {
            settingsIdentityKey = nextKey
            clearSettingsCache()
        }
        confirmed = user
        if user == nil { pending.removeAll() }
        publish()
    }

    private func invalidateAppleNonce() {
        appleNonceGeneration += 1
        appleNonceTask?.cancel()
        appleNonceTask = nil
        cachedAppleNonce = nil
    }

    private func beginAuthTransition() -> Int {
        appIconSync?.pause()
        accountGeneration &+= 1
        retryAccountTask?.cancel()
        retryAccountTask = nil
        invalidateAppleNonce()
        state.profileError = nil
        state.photoError = nil
        state.uploading = false
        confirmedKey = nil
        awaitingAuthenticatedProfile = false
        setConfirmed(nil)
        return accountGeneration
    }

    @discardableResult
    private func applyAccount(_ response: AccountResponse, afterLogin: Bool = false) -> Bool {
        // 刷新也可能发现会话过期或账号已换。首次读到访客、同账号资料变更都不换身份。
        let key = Self.cacheAccountKey(response)
        let changed = (confirmed != nil && confirmedKey != key) || (awaitingAuthenticatedProfile && response.user == nil)
        if changed {
            _ = beginAuthTransition()
            backend.resetSession(guest: response.user == nil)
            onSessionChanged?(response.user == nil)
        } else if afterLogin && response.user == nil {
            // The initial lookup can already reject a just-issued session.
            // The sign-in completion will refresh the workspace exactly once.
            backend.resetSession(guest: true)
        }
        awaitingAuthenticatedProfile = false
        confirmedKey = key
        state.loaded = true
        state.configured = response.configured || response.apple == true
        state.googleClientId = response.googleClientId
        // 网页 SignInDialog：showGoogle = account.google !== false，showEmail = Boolean(account.email)。
        state.googleEnabled = response.google != false && requestGoogleIdToken != nil
        state.emailEnabled = response.email == true
        state.appleEnabled = response.apple == true
        state.appStoreBilling = response.appStoreBilling == true
        if response.user != nil || !state.appleEnabled {
            invalidateAppleNonce()
        }
        if let appIconSync, appIconSync.setAccount(signedIn: response.user != nil, key: response.userId) {
            work.launch { await appIconSync.pull() }
        }
        setConfirmed(response.user)
        verification(.ready)
        return changed
    }

    func refresh(checkIdentity: Bool = false) {
        guard !state.signingOut else { return }
        refreshSequence &+= 1
        let sequence = refreshSequence
        let protected = checkIdentity || awaitingAuthenticatedProfile || verificationState != .ready
        if protected { verification(.checking) }
        let generation = accountGeneration
        let cacheToken = dataCache?.token()
        work.launch { [weak self] in
            guard let self else { return }
            guard let response = try? await self.backend.account() else {
                if protected, generation == self.accountGeneration, sequence == self.refreshSequence, !self.state.signingOut {
                    self.appIconSync?.verificationNeededAfterLogin()
                    self.verification(.retry)
                }
                return
            }
            guard generation == self.accountGeneration, sequence == self.refreshSequence, !self.state.signingOut else { return }
            let changed = self.applyAccount(response)
            // 登录过期、账号在别处删了（user 变成 nil）或换了账号：上一个账号的缓存不再给出。
            if let dataCache = self.dataCache, let cacheToken {
                await dataCache.verifyAccount(PersistentCache.accountTag(Self.cacheAccountKey(response)), token: changed ? dataCache.token() : cacheToken)
            }
        }
    }

    /// 磁盘缓存记的账号（不随头像、显示名变）：未登录为 nil。
    private static func cacheAccountKey(_ response: AccountResponse) -> String? {
        guard let user = response.user else { return nil }
        if let id = response.userId, !ApiText.isBlank(id) { return "id:\(id)" }
        return "user:\(user.email ?? user.googleName ?? "")"
    }

    private func isFreshAppleNonce(_ fetchedAt: Date) -> Bool {
        let age = now().timeIntervalSince(fetchedAt)
        return age >= 0 && age < Self.appleNonceTtlSeconds
    }

    /// 打开登录窗口时在后台预取 Apple 一次性校验码；失败静默忽略，点按钮时会正常现取。
    func prepareAppleSignIn() {
        guard state.appleEnabled, state.user == nil, !changingIdentity else { return }
        if let cached = cachedAppleNonce, isFreshAppleNonce(cached.fetchedAt) {
            return
        }
        cachedAppleNonce = nil
        guard appleNonceTask == nil else { return }
        appleNonceGeneration += 1
        let generation = appleNonceGeneration
        appleNonceTask = Task { @MainActor [weak self] in
            guard let self else { return nil }
            defer {
                if self.appleNonceGeneration == generation {
                    self.appleNonceTask = nil
                }
            }
            do {
                let nonce = try await self.backend.appleSignInNonce()
                guard !Task.isCancelled, self.appleNonceGeneration == generation,
                      self.state.appleEnabled, self.state.user == nil else { return nil }
                self.cachedAppleNonce = (nonce, self.now())
                return nonce
            } catch {
                return nil
            }
        }
    }

    private func takeAppleSignInNonce() async throws -> String {
        if let cached = cachedAppleNonce {
            cachedAppleNonce = nil
            if isFreshAppleNonce(cached.fetchedAt) {
                return cached.value
            }
        }
        if let task = appleNonceTask {
            let nonce = await task.value
            if let nonce {
                if cachedAppleNonce?.value == nonce { cachedAppleNonce = nil }
                return nonce
            }
        }
        return try await backend.appleSignInNonce()
    }

    /// 先要 nonce，再让用户选账号，最后把令牌交给服务端。用户关掉选择框不算失败，也不通知。
    func signIn(
        beforeIdentityChange: @escaping @MainActor () async throws -> Void = {},
        onSignedIn: @escaping @MainActor () -> Void
    ) {
        guard let requestGoogleIdToken, let clientId = state.googleClientId, !changingIdentity else { return }
        state.signingIn = true
        state.signingInProvider = .google
        state.signInFailed = false
        work.launch { [weak self] in
            guard let self else { return }
            defer {
                self.state.signingIn = false
                self.state.signingInProvider = nil
            }
            do {
                let nonce = try await self.backend.nativeSignInNonce()
                guard let idToken = try await requestGoogleIdToken(clientId, nonce) else { return }
                try await beforeIdentityChange()
                try await self.backend.nativeSignIn(idToken: idToken)
                let generation = self.beginAuthTransition()
                do {
                    let account = try await self.backend.account()
                    if generation == self.accountGeneration { self.applyAccount(account, afterLogin: true) }
                } catch {
                    if generation == self.accountGeneration { self.retryAccountLater(generation: generation) }
                }
                onSignedIn()
            } catch is CancellationError {
                // 取消不算失败。
            } catch {
                self.state.signInFailed = true
            }
        }
    }

    func signInWithApple(
        request: @escaping @MainActor (String) async throws -> (code: String, name: String?)?,
        beforeIdentityChange: @escaping @MainActor () async throws -> Void,
        onSignedIn: @escaping @MainActor () -> Void
    ) {
        guard state.appleEnabled, !changingIdentity else { return }
        state.signingIn = true
        state.signingInProvider = .apple
        state.signInFailed = false
        work.launch { [weak self] in
            guard let self else { return }
            defer {
                self.state.signingIn = false
                self.state.signingInProvider = nil
            }
            do {
                let nonce = try await self.takeAppleSignInNonce()
                guard let value = try await request(nonce) else { return }
                try await beforeIdentityChange()
                try await self.backend.appleSignIn(code: value.code, name: value.name)
                let generation = self.beginAuthTransition()
                do {
                    let account = try await self.backend.account()
                    if generation == self.accountGeneration { self.applyAccount(account, afterLogin: true) }
                } catch {
                    if generation == self.accountGeneration { self.retryAccountLater(generation: generation) }
                }
                onSignedIn()
            } catch is CancellationError {
                // 取消不算失败。
            } catch {
                self.state.signInFailed = true
            }
        }
    }

    /// 邮箱登录第一步：发验证码（网页 SignInDialog.sendCode）。成功返回 nil，失败返回原因。
    func sendEmailCode(_ email: String, locale: String) async -> SignInError? {
        await emailStep { try await self.backend.emailSignInStart(email: email, locale: locale) }
    }

    /// 邮箱登录第二步：核对验证码（网页 SignInDialog.verify）。成功后和 Google 登录一样重新读账号、通知换了身份，返回 nil。
    /// [beforeIdentityChange] 在验证码通过、身份真正换掉之前做完（把打开的笔记存掉）。
    func verifyEmailCode(
        _ email: String,
        _ code: String,
        beforeIdentityChange: @MainActor () async throws -> Void,
        onSignedIn: @escaping @MainActor () -> Void
    ) async -> SignInError? {
        guard !changingIdentity else { return .generic }
        state.signingIn = true
        defer { state.signingIn = false }
        // 存笔记失败不是网络问题，也还没核对验证码：按"出了点问题"报，不继续换身份。
        do {
            try await beforeIdentityChange()
        } catch {
            return .generic
        }
        // 放在自己的任务里跑完：验证码一通过会话就换了，登录窗口这时关掉（它的任务被取消）也要把"换了身份"通知出去。
        let task = Task { @MainActor [self] () -> SignInError? in
            await self.emailStep {
                try await self.backend.emailSignInVerify(email: email, code: code)
                let generation = self.beginAuthTransition()
                // 读不到账号也算登录成功，不把它报成验证码错误；过一会儿再读，免得侧栏一直停在"登录"。
                do {
                    let account = try await self.backend.account()
                    if generation == self.accountGeneration { self.applyAccount(account, afterLogin: true) }
                } catch {
                    if generation == self.accountGeneration { self.retryAccountLater(generation: generation) }
                }
                onSignedIn()
            }
        }
        return await task.value
    }

    // 登录成功但账号没读到：隔 2、4、8 秒再读，读到或换了身份就停。
    private func retryAccountLater(generation: Int) {
        awaitingAuthenticatedProfile = true
        verification(.checking)
        retryAccountTask?.cancel()
        retryAccountTask = work.launch { [weak self] in
            for seconds in [2, 4, 8] {
                guard let self, generation == self.accountGeneration else { return }
                do {
                    try await self.sleep(seconds * 1000)
                } catch {
                    return
                }
                if Task.isCancelled || generation != self.accountGeneration { return }
                guard let response = try? await self.backend.account() else { continue }
                guard !Task.isCancelled, generation == self.accountGeneration, !self.state.signingOut else { return }
                self.applyAccount(response)
                return
            }
            if let self, generation == self.accountGeneration, !self.state.signingOut {
                self.appIconSync?.verificationNeededAfterLogin()
                self.verification(.retry)
            }
        }
    }

    /// 打开登录窗口时清掉上一次 Google 登录失败的提示（网页的 failed 是窗口自己的状态，每次打开都是新的）。
    func clearSignInFailed() {
        if state.signInFailed { state.signInFailed = false }
    }

    // 网页 post()：服务端给了原因就用原因，没有就是 "Something went wrong. Try again."；连不上是 "Check your connection and try again."。
    private func emailStep(_ block: @MainActor () async throws -> Void) async -> SignInError? {
        do {
            try await block()
            return nil
        } catch let error as ApiException {
            return error.serverMessage().map(SignInError.server) ?? .generic
        } catch {
            return .offline
        }
    }

    /// 永久删除账号（网页设置的 DeleteAccount）。成功返回 nil，之后和退出一样回到未登录；失败返回原因，账号不变。
    /// 删除排在保存队列（[saves]）里：资料的保存不会和删除同时进行，也不会在删除后发出。
    func deleteAccount(
        clearDeviceChoice: @MainActor () async -> Void,
        onDeleted: @MainActor () -> Void = {}
    ) async -> Error? {
        guard !changingIdentity else { return CancellationError() }
        state.signingOut = true
        appIconSync?.pause()
        let failure: Error? = await saves.run { [self] in
            do {
                try await backend.deleteAccount()
                _ = beginAuthTransition()
                return nil
            } catch {
                return error
            }
        }
        if let failure {
            state.signingOut = false
            // A profile lookup may have returned while deletion was in
            // progress and been ignored. Don't leave the composer waiting.
            if verificationState == .checking {
                refreshSequence &+= 1
                verification(.retry)
            }
            if let appIconSync, appIconSync.resume() {
                work.launch { await appIconSync.pull() }
            }
            return failure
        }
        await clearDeviceChoice()
        finishSignOut(onDeleted)
        return nil
    }

    func signOut(
        beforeIdentityChange: @escaping @MainActor () async -> Void = {},
        clearDeviceChoice: @escaping @MainActor () async -> Void,
        onSignedOut: @escaping @MainActor () -> Void
    ) {
        guard !changingIdentity else { return }
        state.signingOut = true
        appIconSync?.pause()
        invalidateAppleNonce()
        clearSettingsCache()
        // 已经接受的名字 / 图标 / 照片先送完，退出期间不再接受新编辑。
        let task = saves.enqueue { [weak self] in
            guard let self else { return }
            await beforeIdentityChange()
            await clearDeviceChoice()
            // 退出不会失败：服务端没应答也照样清掉本机的登录状态。
            try? await self.backend.signOut()
            _ = self.beginAuthTransition()
            self.finishSignOut(onSignedOut)
        }
        work.launch { await task.value }
    }

    private func finishSignOut(_ onSignedOut: @MainActor () -> Void) {
        // 先清旧缓存，再让 refresh 拿新分区的凭证核对访客。
        appIconSync?.forgetAccount()
        onSignedOut()
        verification(.ready)
        state.signingOut = false
        refresh()
    }

    /// 改名字；空字符串或与 Google 名字相同时恢复为 Google 的名字（和网页 ProfileMenu.commitName 一样）。
    func saveName(_ draft: String) {
        guard let user = state.user else { return }
        let next = normalizeDisplayName(draft)
        let value: String? = next.isEmpty || next == (user.googleName ?? "") ? nil : next
        if value == user.displayName { return }
        save(.name(value))
    }

    /// 选表情头像；nil 是"使用 Google 头像"，照片栏的"移除我的照片"也走这里（网页 onSave({ icon: null })）。
    func setIcon(_ icon: String?) {
        save(.icon(icon))
    }

    func resetToGoogle() {
        save(.resetToGoogle)
    }

    /// 设置里选界面语言（en / zh / zh-Hant / ja…）：和名字一样先显示、排队保存。真正的切换由语言同步
    /// （`LanguageController.syncWithAccount`）跟着账号上的语言做；保存失败时账号的语言退回原值，同步再把界面切回去。
    func setLocale(_ code: String?) {
        save(.locale(code))
    }

    /// 网页 saveProfile：马上显示，排队发送；已经是这个状态就什么也不做。
    private func save(_ edit: ProfileEdit) {
        guard !changingIdentity, let current = state.user, profileEditChanges(current, edit) else { return }
        let generation = accountGeneration
        let id = nextEditId
        nextEditId += 1
        pending.append((id, edit))
        state.profileError = nil
        publish()
        let task = saves.enqueue { [weak self] in
            guard let self, generation == self.accountGeneration else { return }
            do {
                let user = try await self.profile.updateProfile(edit)
                guard generation == self.accountGeneration else { return }
                self.confirmed = user
                self.state.profileError = nil
            } catch {
                // 只撤掉失败的这一次编辑，后面排着的照常（网页 sendPatch）。
                guard generation == self.accountGeneration else { return }
                if !(error is CancellationError) {
                    self.state.profileError = (error as? ApiException)?.serverMessage().map(ProfileError.server) ?? .couldNotSave
                }
            }
            // 按编号比对：同样内容的编辑连发两次时只去掉这一次的那一个。
            self.pending.removeAll { $0.id == id }
            self.publish()
        }
        work.launch { await task.value }
    }

    /// 上传裁好的照片（网页 uploadPhoto，和资料保存排在同一个队列里）。成功后调用 [onSaved]（菜单收起照片栏），
    /// 失败把原因放进 [AccountUiState.photoError]。
    func uploadPhoto(_ bytes: Data, mimeType: String, onSaved: @escaping @MainActor () -> Void) {
        guard !changingIdentity, !state.uploading, confirmed != nil else { return }
        let generation = accountGeneration
        state.uploading = true
        state.photoError = nil
        let task = saves.enqueue { [weak self] in
            guard let self, generation == self.accountGeneration else { return }
            do {
                let user = try await self.profile.uploadAvatar(bytes: bytes, mimeType: mimeType)
                guard generation == self.accountGeneration else { return }
                self.confirmed = user
                self.state.profileError = nil
                self.state.uploading = false
                self.publish()
                onSaved()
            } catch {
                guard generation == self.accountGeneration else { return }
                self.state.uploading = false
                if let error = error as? ApiException {
                    self.state.photoError = error.serverMessage().map(PhotoError.server) ?? .uploadFailed
                } else if !(error is CancellationError) {
                    self.state.photoError = .offline
                }
            }
        }
        work.launch { await task.value }
    }

    /// 设置窗口打开时读方案和本期用量（网页 PlanSettings 的 loadPlan）。
    func loadPlan() async -> Result<PlanInfo, Error> {
        let gen = settingsCacheGen
        let seqAtStart = planMutationSeq
        do {
            let plan = try await profile.plan()
            if gen == settingsCacheGen, seqAtStart == planMutationSeq, state.user != nil {
                planCache = plan
            }
            return .success(plan)
        } catch {
            return .failure(error)
        }
    }

    /// 设置窗口打开时读自定义指令（没有设置时是空字符串）。失败时把原因交给界面显示。
    func loadCustomInstructions() async -> Result<String, Error> {
        let gen = settingsCacheGen
        let seqAtStart = instructionsMutationSeq
        do {
            let text = try await profile.customInstructions() ?? ""
            if gen == settingsCacheGen, seqAtStart == instructionsMutationSeq, state.user != nil {
                instructionsCache = text
            }
            return .success(text)
        } catch {
            return .failure(error)
        }
    }

    /// 保存自定义指令（网页 SettingsDialog.save：发去掉首尾空白后的文字）。成功返回 nil，失败返回原因。
    func saveCustomInstructions(_ text: String) async -> Error? {
        let gen = settingsCacheGen
        let trimmed = ApiText.trim(text)
        do {
            _ = try await profile.saveCustomInstructions(trimmed)
            if gen == settingsCacheGen, state.user != nil {
                instructionsMutationSeq += 1
                instructionsCache = trimmed
            }
            return nil
        } catch {
            return error
        }
    }

    func showPhotoError(_ error: PhotoError?) {
        guard error == nil || (!changingIdentity && confirmed != nil) else { return }
        if state.photoError != error { state.photoError = error }
    }

    /// 打开个人资料时清掉上一次的错误（网页 clearSaveError；照片栏的提示随菜单一起消失）。
    func clearProfileError() {
        state.profileError = nil
        state.photoError = nil
    }
}

/// 名字里连续的空白（空格、制表、换行）并成一个空格，再去掉首尾空白（网页 commitName 的 `replace(/\s+/g, " ").trim()`）。
func normalizeDisplayName(_ draft: String) -> String {
    var scalars = String.UnicodeScalarView()
    var inSpace = false
    for scalar in draft.unicodeScalars {
        if scalar.properties.isWhitespace {
            if !inSpace { scalars.append(" ") }
            inSpace = true
        } else {
            scalars.append(scalar)
            inSpace = false
        }
    }
    return ApiText.trim(String(scalars))
}
