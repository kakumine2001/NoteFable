package com.kakumine.notefable.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.CreationExtras
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.data.AccountApi
import com.kakumine.notefable.data.AccountBackend
import com.kakumine.notefable.data.AccountProfileBackend
import com.kakumine.notefable.data.AccountResponse
import com.kakumine.notefable.data.AccountUser
import com.kakumine.notefable.data.AppIconSync
import com.kakumine.notefable.data.PersistentCache
import com.kakumine.notefable.data.PlanInfo
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ProfileEdit
import com.kakumine.notefable.data.applyProfileEdit
import com.kakumine.notefable.data.profileEditChanges
import com.kakumine.notefable.data.serverMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

data class AccountUiState(
    /** 账号读到过（网页 account !== null）。读失败时保持原样：语言同步在读到之前什么都不做。 */
    val loaded: Boolean = false,
    /** 服务端开了 Google 登录才显示登录入口（和网页 AccountButton 一样，未配置时什么都不显示）。 */
    val configured: Boolean = false,
    /** 显示用的资料：服务端确认过的 + 还没确认的编辑（网页 account-store 的 view()）。 */
    val user: AccountUser? = null,
    val googleClientId: String? = null,
    /** 登录窗口里列哪些方式（服务端 `GET /api/account` 的 google / email）。 */
    val googleEnabled: Boolean = true,
    val emailEnabled: Boolean = false,
    val signingIn: Boolean = false,
    /** 正在退出登录（网页 account-button.tsx 的 signingOut）：期间不再发起退出，界面语言也不跟着账号同步。 */
    val signingOut: Boolean = false,
    val retrySession: Boolean = false,
    /** 上一次登录失败：按钮文字换成"登录失败，请重试"。 */
    val signInFailed: Boolean = false,
    /** 资料保存失败时的提示：服务端的英文原句（经系统文词典翻译），没有时是网页兜底的 "Could not save."（字符串资源）。 */
    val profileError: ProfileError? = null,
    /** 头像照片正在上传（网页 ProfileMenu 的 uploading：期间菜单不关、保存键变"正在保存…"）。 */
    val uploading: Boolean = false,
    /** 照片这一栏的提示（网页 uploadError）。 */
    val photoError: PhotoError? = null,
)

/** 照片栏的提示：选的文件不对，或上传失败（服务端原句 / 网页的两句兜底文）。 */
/** 资料（名字 / 图标）保存失败的原因。 */
sealed interface ProfileError {
    data class Server(val message: String) : ProfileError
    /** 网页 account-store 的兜底文 "Could not save."（R.string.acct_could_not_save）。 */
    data object CouldNotSave : ProfileError
}

/** 邮箱登录失败的原因：服务端原句，或网页的两句兜底文。 */
sealed interface SignInError {
    data class Server(val message: String) : SignInError
    data object Generic : SignInError
    data object Offline : SignInError
}

sealed interface PhotoError {
    data object NotImage : PhotoError
    data object TooLarge : PhotoError
    data class Server(val message: String) : PhotoError
    data object UploadFailed : PhotoError
    data object Offline : PhotoError
}

/** 选的原图上限（网页 MAX_PICKED_BYTES）；真正上传的是裁好的 512 图。 */
const val MAX_PICKED_PHOTO_BYTES = 10L * 1024 * 1024

/** 选好的文件能不能进裁剪（网页 choosePhoto）：不是图片、超过 10 MB 的直接提示。读不到大小时交给解码去判断。 */
fun checkPickedPhoto(mimeType: String?, size: Long?): PhotoError? = when {
    mimeType?.startsWith("image/") != true -> PhotoError.NotImage
    size != null && size > MAX_PICKED_PHOTO_BYTES -> PhotoError.TooLarge
    else -> null
}

/**
 * 侧栏底部的账号。登录 / 退出都会换身份，成功后由界面通知聊天页重新加载（onIdentityChanged）。
 * 选择框需要 Activity，所以"拿 ID 令牌"由界面传进来。
 */
class AccountViewModel(
    private val backend: AccountBackend,
    private val profile: AccountProfileBackend,
    /** 侧栏列表和聊天历史的磁盘缓存：/api/account 说的账号和缓存存的时候不同就清掉（data/PersistentCache.kt）。 */
    private val dataCache: PersistentCache? = null,
    private val appIconSync: AppIconSync? = null,
) : ViewModel() {
    private val _state = MutableStateFlow(AccountUiState())
    val state: StateFlow<AccountUiState> = _state.asStateFlow()

    // 和网页 account-store 一样：服务端确认过的资料 + 还没确认的编辑，界面看到的是两者叠起来的结果（先显示，后保存）。
    private var confirmed: AccountUser? = null
    private val pending = ArrayList<ProfileEdit>()

    // 资料和照片按发出的顺序一个一个送（Mutex 先到先得），旧的回复不会盖掉新的编辑；退出前也等它们送完。
    private val saves = Mutex()

    // 每次登录 / 退出 / 删号递增：旧身份下未返回的 refresh / retry / 资料编辑不会覆盖新身份状态。
    private var identityGen = 0L
    private var refreshJob: Job? = null
    private var retryJob: Job? = null
    // 启动时已有登录 Cookie 或登录已成功，聊天和工作区就可能拿到账号数据，不必等资料也读到。
    private var signedIn = backend.hasSessionCookie == true || appIconSync?.signedIn == true
    private var checkingSession: Job? = null
    private var pendingSessionChange = false
    private var onSessionChanged: (() -> Unit)? = null
    private var onCheckingSession: ((Boolean) -> Unit)? = null

    // 设置弹窗（方案与用量、自定义指令）的仅内存 SWR 缓存，按当前身份隔离，换身份立即清空。
    private var settingsCacheGen = 0
    private var settingsIdentityKey: String? = null
    private var planMutationSeq = 0
    private var instructionsMutationSeq = 0
    private var cachedPlan: PlanInfo? = null
    private var cachedCustomInstructions: String? = null

    init {
        refresh()
    }

    private fun identityKeyOf(user: AccountUser?): String =
        user?.let { "user:${it.email ?: it.googleName ?: ""}" } ?: "guest"

    private fun accountKey(response: AccountResponse): String? = response.user?.let { user ->
        response.userId?.takeIf { it.isNotBlank() }?.let { "id:$it" } ?: identityKeyOf(user)
    }

    fun cachedPlan(): PlanInfo? = cachedPlan

    fun cachedCustomInstructions(): String? = cachedCustomInstructions

    fun invalidateCachedPlan() {
        planMutationSeq++
        cachedPlan = null
    }

    fun clearSettingsCache() {
        settingsCacheGen++
        planMutationSeq++
        instructionsMutationSeq++
        cachedPlan = null
        cachedCustomInstructions = null
    }

    private fun publish() {
        val user = confirmed?.let { pending.fold(it, ::applyProfileEdit) }
        _state.update { it.copy(user = user) }
    }

    private fun setConfirmed(user: AccountUser?, nextKey: String = identityKeyOf(user)) {
        if (settingsIdentityKey != null && settingsIdentityKey != nextKey) {
            clearSettingsCache()
        }
        settingsIdentityKey = nextKey
        confirmed = user
        if (user == null) pending.clear()
        publish()
    }

    private fun applyAccount(response: AccountResponse) {
        val key = accountKey(response) ?: "guest"
        signedIn = response.user != null
        _state.update {
            it.copy(
                loaded = true,
                configured = response.configured,
                googleClientId = response.googleClientId,
                // 网页 SignInDialog：showGoogle = account.google !== false，showEmail = Boolean(account.email)。
                googleEnabled = response.google != false,
                emailEnabled = response.email == true,
            )
        }
        if (!_state.value.signingOut && appIconSync?.setAccount(response.user != null, response.userId) == true) {
            viewModelScope.launch { appIconSync.pull() }
        }
        setConfirmed(response.user, key)
    }

    /** Activity 重建时只通知当前界面。界面尚未接上时发现的切换也要在首次显示前处理。 */
    internal fun observeSession(checking: (Boolean) -> Unit, changed: () -> Unit): () -> Unit {
        onCheckingSession = checking
        onSessionChanged = changed
        if (pendingSessionChange) {
            pendingSessionChange = false
            changed()
        }
        checking(checkingSession != null || _state.value.retrySession)
        return {
            if (onSessionChanged === changed) {
                onSessionChanged = null
                onCheckingSession = null
            }
        }
    }

    internal fun onForeground() {
        val verifyIcon = appIconSync?.onForeground() == true
        val current = _state.value
        if (current.signingIn || current.signingOut) return
        val expired = signedIn && backend.hasSessionCookie == false
        val needsProfile = current.retrySession || !current.loaded || (signedIn && confirmed == null)
        val reading = refreshJob?.isActive == true || retryJob?.isActive == true
        // 首次挂载复用已有读取。Cookie 已过期时则要替换旧请求。
        if (!verifyIcon && !expired && (!needsProfile || reading)) return
        refresh()
    }

    private fun notifySessionChanged() {
        val change = onSessionChanged
        if (change != null) change() else pendingSessionChange = true
    }

    fun refresh(onIdentityChange: () -> Unit = ::notifySessionChanged) {
        val previous = refreshJob
        // ON_START 返回前就拦住发送。先接手再取消，避免旧请求同步收尾时短暂放开附件上传。
        refreshJob = viewModelScope.launch(start = CoroutineStart.UNDISPATCHED) {
            readAccount(onIdentityChange)
        }
        previous?.cancel()
        retryJob?.cancel()
    }

    /** 只有最后一次核对结束才能恢复发送。新访客的首次读取不影响使用。 */
    private suspend fun withSessionCheck(block: suspend () -> Boolean): Boolean {
        if (!signedIn) return block()
        val job = currentCoroutineContext().job
        checkingSession = job
        onCheckingSession?.invoke(true)
        _state.update { it.copy(retrySession = false) }
        var verified = false
        try {
            verified = block()
            return verified
        } finally {
            if (checkingSession === job) {
                checkingSession = null
                // An unresolved cookie might no longer own the displayed
                // chat. Retry the account check without posting the draft.
                val retry = signedIn && !verified
                _state.update { it.copy(retrySession = retry) }
                onCheckingSession?.invoke(retry)
            }
        }
    }

    /** 前台核对和登录后的重试共用这条路径。 */
    private suspend fun readAccount(onIdentityChange: () -> Unit = ::notifySessionChanged): Boolean =
        withSessionCheck {
            val gen = identityGen
            val cacheToken = dataCache?.token()
            val response = try {
                backend.account()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                null
            }
            currentCoroutineContext().ensureActive()
            if (gen != identityGen || (signedIn && _state.value.signingOut)) return@withSessionCheck false
            // 网络失败本身不代表退出。若本机登录凭证已消失，接下来的请求只能是访客，不能把旧附件交过去。
            if (response == null && (!signedIn || backend.hasSessionCookie != false)) return@withSessionCheck false
            val key = response?.let(::accountKey)
            val changed = if (key == null) signedIn else confirmed != null && settingsIdentityKey != key
            if (changed) {
                // /api/account 不签发访客 Cookie。先关闸，再让图标队列和各列表使用新身份。
                backend.resetSession(guest = key == null)
                identityGen++
                pending.clear()
                _state.update { it.copy(profileError = null, photoError = null, uploading = false) }
            }
            if (response != null) {
                applyAccount(response)
            } else {
                signedIn = false
                appIconSync?.setAccount(false)
                setConfirmed(null)
            }
            if (changed) onIdentityChange()
            if (cacheToken != null) {
                dataCache.verifyAccount(PersistentCache.accountTag(key), if (changed) dataCache.token() else cacheToken)
            }
            true
        }

    /**
     * 先要 nonce，再让用户选账号，最后把令牌交给服务端。成功返回 true；用户取消返回 false。
     * [fetchIdToken] 返回 null 表示用户关掉了选择框。
     */
    fun signIn(fetchIdToken: suspend (clientId: String, nonce: String) -> String?, onSignedIn: () -> Unit) {
        val clientId = _state.value.googleClientId ?: return
        if (_state.value.signingIn) return
        _state.update { it.copy(signingIn = true, signInFailed = false) }
        viewModelScope.launch {
            try {
                val nonce = backend.nativeSignInNonce()
                val idToken = fetchIdToken(clientId, nonce)
                if (idToken != null) {
                    backend.nativeSignIn(idToken)
                    afterSignIn(onSignedIn)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                _state.update { it.copy(signInFailed = true) }
            } finally {
                _state.update { it.copy(signingIn = false) }
            }
        }
    }

    /** 邮箱登录第一步：发验证码（网页 SignInDialog.sendCode）。成功返回 null，失败返回原因。 */
    suspend fun sendEmailCode(email: String, locale: String): SignInError? =
        emailStep { backend.emailSignInStart(email, locale) }

    /**
     * 邮箱登录第二步：核对验证码（网页 SignInDialog.verify）。成功后和 Google 登录一样重新读账号、通知换了身份，返回 null。
     * [beforeIdentityChange] 在验证码通过、身份真正换掉之前做完（把打开的笔记存掉）。
     */
    suspend fun verifyEmailCode(email: String, code: String, beforeIdentityChange: suspend () -> Unit, onSignedIn: () -> Unit): SignInError? {
        // 存笔记失败不是网络问题，也还没核对验证码：按"出了点问题"报，不继续换身份。
        try {
            beforeIdentityChange()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Throwable) {
            return SignInError.Generic
        }
        // 放在 viewModelScope 里跑完：验证码一通过会话就换了，登录窗口这时关掉（它的协程被取消）也要把"换了身份"通知出去。
        return viewModelScope.async {
            _state.update { it.copy(signingIn = true) }
            try {
                emailStep {
                    backend.emailSignInVerify(email, code)
                    afterSignIn(onSignedIn)
                }
            } finally {
                _state.update { it.copy(signingIn = false) }
            }
        }.await()
    }

    // 换会话已成功，接口已经重置过闸门。资料暂时读不到也要立即通知界面，重试只负责补读。
    private suspend fun afterSignIn(onSignedIn: () -> Unit) {
        appIconSync?.pause()
        val gen = ++identityGen
        signedIn = true
        withSessionCheck {
            refreshJob?.cancel()
            retryJob?.cancel()
            val verified = try {
                val account = backend.account()
                if (gen != identityGen) return@withSessionCheck false
                if (account.user == null) backend.resetSession(guest = true)
                applyAccount(account)
                true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                if (gen == identityGen) retryAccountLater()
                false
            }
            if (gen == identityGen) onSignedIn()
            verified
        }
    }

    // 登录成功但账号没读到：隔 2、4、8 秒再读，读到就停。
    private fun retryAccountLater() {
        retryJob?.cancel()
        val gen = identityGen
        retryJob = viewModelScope.launch {
            for (seconds in listOf(2L, 4L, 8L)) {
                delay(seconds * 1000)
                if (gen != identityGen) return@launch
                if (readAccount()) return@launch
            }
            if (gen == identityGen && !_state.value.signingOut) appIconSync?.verificationNeededAfterLogin()
        }
    }

    /** 打开登录窗口时清掉上一次 Google 登录失败的提示（网页的 failed 是窗口自己的状态，每次打开都是新的）。 */
    fun clearSignInFailed() = _state.update { it.copy(signInFailed = false) }

    // 网页 post()：服务端给了原因就用原因，没有就是 "Something went wrong. Try again."；连不上是 "Check your connection and try again."。
    private suspend fun emailStep(block: suspend () -> Unit): SignInError? = try {
        block()
        null
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: ApiException) {
        error.serverMessage()?.let(SignInError::Server) ?: SignInError.Generic
    } catch (_: Throwable) {
        SignInError.Offline
    }

    /** 显式退出和删号已经由请求层重置闸门。旧读取即使无法立刻取消，也不再控制发送。 */
    private fun clearSignedInAccount() {
        identityGen++
        checkingSession = null
        _state.update { it.copy(retrySession = false) }
        refreshJob?.cancel()
        retryJob?.cancel()
        _state.update { it.copy(profileError = null, photoError = null, uploading = false) }
        clearSettingsCache()
        appIconSync?.forgetAccount()
        signedIn = false
        setConfirmed(null)
    }

    private fun showGuest(onIdentityChange: () -> Unit) {
        onIdentityChange()
        onCheckingSession?.invoke(false)
        refresh()
    }

    /**
     * 永久删除账号（网页设置的 DeleteAccount）。成功返回 null，之后和退出一样回到未登录；失败返回原因，账号不变。
     * 删除期间占住保存队列（[saves]），资料的保存不会和删除同时进行，也不会在删除后发出。
     */
    suspend fun deleteAccount(clearDeviceChoice: suspend () -> Unit, onDeleted: () -> Unit = {}): Throwable? {
        // 保存の列が空くのを待ち、削除が終わるまで列を持ったままにする（削除の後に PATCH が届くと空のアカウントができる）。
        val failure = saves.withLock {
            appIconSync?.pause()
            val err = runCatching { backend.deleteAccount() }.exceptionOrNull()
            if (err == null) {
                clearSignedInAccount()
            } else if (appIconSync?.resume() == true) {
                viewModelScope.launch { appIconSync.pull() }
            }
            err
        }
        if (failure != null) return failure
        runCatching { clearDeviceChoice() }
        showGuest(onDeleted)
        return null
    }

    fun signOut(clearDeviceChoice: suspend () -> Unit, onSignedOut: () -> Unit) {
        if (_state.value.signingOut) return
        _state.update { it.copy(signingOut = true) }
        appIconSync?.pause()
        viewModelScope.launch {
            try {
                // 网页 settled()：刚改的名字 / 图标 / 照片先送完再退出，退出期间占住队列防止新编辑在退出后发 401。
                saves.withLock {
                    runCatching { clearDeviceChoice() }
                    runCatching { backend.signOut() }
                    clearSignedInAccount()
                }
                showGuest(onSignedOut)
            } finally {
                _state.update { it.copy(signingOut = false) }
            }
        }
    }

    /** 改名字；空字符串或与 Google 名字相同时恢复为 Google 的名字（和网页 ProfileMenu.commitName 一样）。 */
    fun saveName(draft: String) {
        val user = _state.value.user ?: return
        val next = draft.replace(Regex("\\s+"), " ").trim()
        val value = if (next.isEmpty() || next == (user.googleName ?: "")) null else next
        if (value == user.displayName) return
        save(ProfileEdit.name(value))
    }

    /** 选表情头像；null 是"使用 Google 头像"，照片栏的"移除我的照片"也走这里（网页 onSave({ icon: null })）。 */
    fun setIcon(icon: String?) = save(ProfileEdit.icon(icon))

    fun resetToGoogle() = save(ProfileEdit.ResetToGoogle)

    /**
     * 设置里选界面语言（en / zh / zh-Hant / ja）：和名字一样先显示、排队保存。真正的切换由语言同步（AccountLocaleSync）
     * 跟着账号上的语言做；保存失败时账号的语言退回原值，同步再把界面切回去（网页 saveProfile({ locale })）。
     */
    fun setLocale(code: String?) = save(ProfileEdit.locale(code))

    /** 网页 saveProfile：马上显示，排队发送；已经是这个状态就什么也不做。 */
    private fun save(edit: ProfileEdit) {
        if (_state.value.signingOut) return
        val current = _state.value.user ?: return
        if (!profileEditChanges(current, edit)) return
        val gen = identityGen
        pending += edit
        _state.update { it.copy(profileError = null) }
        publish()
        viewModelScope.launch {
            saves.withLock {
                if (gen != identityGen || confirmed == null) {
                    val index = pending.indexOfFirst { it === edit }
                    if (index >= 0) pending.removeAt(index)
                    publish()
                    return@withLock
                }
                try {
                    val user = profile.updateProfile(edit)
                    if (gen == identityGen && confirmed != null) {
                        confirmed = user
                        _state.update { it.copy(profileError = null) }
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Throwable) {
                    // 只撤掉失败的这一次编辑，后面排着的照常（网页 sendPatch）。
                    if (gen == identityGen) {
                        _state.update { it.copy(profileError = (error as? ApiException)?.serverMessage()?.let(ProfileError::Server) ?: ProfileError.CouldNotSave) }
                    }
                } finally {
                    // 按身份比对：同样内容的编辑连发两次时只去掉这一次的那一个。
                    val index = pending.indexOfFirst { it === edit }
                    if (index >= 0) pending.removeAt(index)
                    publish()
                }
            }
        }
    }

    /**
     * 上传裁好的照片（网页 uploadPhoto，和资料保存排在同一个队列里）。成功后调用 [onSaved]（菜单收起照片栏），
     * 失败把原因放进 [AccountUiState.photoError]。
     */
    fun uploadPhoto(bytes: ByteArray, mimeType: String, onSaved: () -> Unit) {
        if (_state.value.uploading || _state.value.signingOut || confirmed == null) return
        val gen = identityGen
        _state.update { it.copy(uploading = true, photoError = null) }
        viewModelScope.launch {
            saves.withLock {
                if (gen != identityGen || confirmed == null) {
                    _state.update { it.copy(uploading = false) }
                    return@withLock
                }
                try {
                    val user = profile.uploadAvatar(bytes, mimeType)
                    if (gen == identityGen && confirmed != null) {
                        confirmed = user
                        _state.update { it.copy(profileError = null, uploading = false) }
                        publish()
                        onSaved()
                    } else {
                        _state.update { it.copy(uploading = false) }
                    }
                } catch (cancelled: CancellationException) {
                    _state.update { it.copy(uploading = false) }
                    throw cancelled
                } catch (error: ApiException) {
                    if (gen == identityGen) {
                        val reason = error.serverMessage()?.let(PhotoError::Server) ?: PhotoError.UploadFailed
                        _state.update { it.copy(uploading = false, photoError = reason) }
                    } else {
                        _state.update { it.copy(uploading = false) }
                    }
                } catch (_: Throwable) {
                    if (gen == identityGen) {
                        _state.update { it.copy(uploading = false, photoError = PhotoError.Offline) }
                    } else {
                        _state.update { it.copy(uploading = false) }
                    }
                }
            }
        }
    }

    /** 设置窗口打开时读方案和本期用量（网页 PlanSettings 的 loadPlan）。 */
    suspend fun loadPlan(): Result<PlanInfo> {
        val gen = settingsCacheGen
        val seqAtStart = planMutationSeq
        return try {
            val plan = profile.plan()
            if (gen == settingsCacheGen && seqAtStart == planMutationSeq && _state.value.user != null) {
                cachedPlan = plan
            }
            Result.success(plan)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            Result.failure(error)
        }
    }

    /** 设置窗口打开时读自定义指令（没有设置时是空字符串）。失败时把原因交给界面显示。 */
    suspend fun loadCustomInstructions(): Result<String> {
        val gen = settingsCacheGen
        val seqAtStart = instructionsMutationSeq
        return try {
            val text = profile.customInstructions() ?: ""
            if (gen == settingsCacheGen && seqAtStart == instructionsMutationSeq && _state.value.user != null) {
                cachedCustomInstructions = text
            }
            Result.success(text)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            Result.failure(error)
        }
    }

    /** 保存自定义指令（网页 SettingsDialog.save：发去掉首尾空白后的文字）。成功返回 null，失败返回原因。 */
    suspend fun saveCustomInstructions(text: String): Throwable? {
        val gen = settingsCacheGen
        val trimmed = text.trim()
        return try {
            profile.saveCustomInstructions(trimmed)
            if (gen == settingsCacheGen && _state.value.user != null) {
                instructionsMutationSeq++
                cachedCustomInstructions = trimmed
            }
            null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Throwable) {
            error
        }
    }

    fun showPhotoError(error: PhotoError?) = _state.update { it.copy(photoError = error) }

    /** 打开个人资料时清掉上一次的错误（网页 clearSaveError；照片栏的提示随菜单一起消失）。 */
    fun clearProfileError() = _state.update { it.copy(profileError = null, photoError = null) }

    companion object {
        val Factory = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>, extras: CreationExtras): T {
                val app = extras[ViewModelProvider.AndroidViewModelFactory.APPLICATION_KEY] as NoteFableApp
                return AccountViewModel(app.api, AccountApi(app.api.http), app.dataCache, app.appIconSync) as T
            }
        }
    }
}
