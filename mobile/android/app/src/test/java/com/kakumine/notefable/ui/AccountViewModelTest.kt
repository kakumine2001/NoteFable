package com.kakumine.notefable.ui

import com.kakumine.notefable.data.AccountBackend
import com.kakumine.notefable.data.AccountProfileBackend
import com.kakumine.notefable.data.AccountResponse
import com.kakumine.notefable.data.AccountUser
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.AppIconBackend
import com.kakumine.notefable.data.AppIconResponse
import com.kakumine.notefable.data.AppIconStore
import com.kakumine.notefable.data.AppIconSync
import com.kakumine.notefable.data.ChatProjectNote
import com.kakumine.notefable.data.IdentityGate
import com.kakumine.notefable.data.IdentityMemory
import com.kakumine.notefable.data.InMemoryAppIconSyncMemory
import com.kakumine.notefable.data.LocalFile
import com.kakumine.notefable.data.MessageDto
import com.kakumine.notefable.data.NoteFableJson
import com.kakumine.notefable.data.ProfileEdit
import com.kakumine.notefable.data.SessionSummary
import com.kakumine.notefable.data.applyProfileEdit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class AccountViewModelTest {
    private val dispatcher = StandardTestDispatcher()

    @Before
    fun setUp() = Dispatchers.setMain(dispatcher)

    @After
    fun tearDown() = Dispatchers.resetMain()

    private class FakeAccount : AccountBackend {
        override val hasSessionCookie get() = user != null
        override val identityGate = IdentityGate("example.test", { "signed-in" }, object : IdentityMemory {
            override var settledIdentity: String? = "signed-in"
        })
        var user: AccountUser? = null
        var userId: String? = null
        val calls = mutableListOf<String>()
        var failSignIn = false
        var revokedOnSignIn = false

        /** 接下来这么多次读账号会失败（模拟登录后那一下网络不通）。 */
        var failAccountTimes = 0
        var accountGate: CompletableDeferred<Unit>? = null
        var ignoreCancellation = false
        var signOutGate: CompletableDeferred<Unit>? = null

        override suspend fun account(): AccountResponse {
            val gate = accountGate
            if (gate != null) {
                accountGate = null
                val snapshot = user
                val id = userId
                if (ignoreCancellation) withContext(NonCancellable) { gate.await() } else gate.await()
                return AccountResponse(configured = true, user = snapshot, googleClientId = "web-client", userId = id)
            }
            if (failAccountTimes > 0) {
                failAccountTimes--
                throw IOException("offline")
            }
            return AccountResponse(configured = true, user = user, googleClientId = "web-client", userId = userId)
        }

        override suspend fun nativeSignInNonce(): String {
            calls += "nonce"
            return "n1"
        }

        override suspend fun nativeSignIn(idToken: String) {
            calls += "signIn:$idToken"
            if (failSignIn) throw IOException("rejected")
            user = if (revokedOnSignIn) null else AccountUser(name = "Ann", googleName = "Ann", email = "a@example.test")
        }

        override suspend fun signOut() {
            calls += "signOut"
            signOutGate?.await()
            user = null
        }

        var failDelete: Throwable? = null

        override suspend fun deleteAccount() {
            calls += "delete"
            failDelete?.let { throw it }
            user = null
        }

        var emailEnabled = false
        var failEmail: Throwable? = null

        override suspend fun emailSignInStart(email: String, locale: String) {
            calls += "emailStart:$email:$locale"
            failEmail?.let { throw it }
        }

        override suspend fun emailSignInVerify(email: String, code: String) {
            calls += "emailVerify:$email:$code"
            failEmail?.let { throw it }
            user = AccountUser(name = null, googleName = null, email = email)
        }
    }

    @Test
    fun `the server decides which sign-in methods the dialog lists`() = runTest(dispatcher) {
        val vm = model(FakeAccount())
        advanceUntilIdle()
        // FakeAccount.account() 不带 google / email：Google 缺省算开，邮箱缺省算关（网页 SignInDialog 的规则）。
        assertTrue(vm.state.value.googleEnabled)
        assertFalse(vm.state.value.emailEnabled)
    }

    @Test
    fun `email sign-in sends a code, verifies it after saving open work, and reports the new identity`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        assertNull(vm.sendEmailCode("a@example.test", "ja"))
        val order = mutableListOf<String>()
        assertNull(vm.verifyEmailCode("a@example.test", "123456", { order += "flush:" + backend.calls.last() }, { order += "signedIn" }))
        assertEquals(listOf("emailStart:a@example.test:ja", "emailVerify:a@example.test:123456"), backend.calls)
        // 先存笔记，再核对验证码，最后通知换了身份。
        assertEquals(listOf("flush:emailStart:a@example.test:ja", "signedIn"), order)
        assertEquals("a@example.test", vm.state.value.user?.email)
    }

    @Test
    fun `email sign-in failures keep the server sentence, or fall back like the web`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        backend.failEmail = ApiException(400, "That code is incorrect.")
        var signedIn = false
        assertEquals(SignInError.Server("That code is incorrect."), vm.verifyEmailCode("a@example.test", "000000", {}, { signedIn = true }))
        assertFalse(signedIn)
        assertNull(vm.state.value.user)
        backend.failEmail = ApiException(500, "HTTP 500")
        assertEquals(SignInError.Generic, vm.sendEmailCode("a@example.test", "en"))
        backend.failEmail = IOException("offline")
        assertEquals(SignInError.Offline, vm.sendEmailCode("a@example.test", "en"))
    }

    @Test
    fun `a note that cannot be saved stops the email sign-in before the code is checked`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        assertEquals(SignInError.Generic, vm.verifyEmailCode("a@example.test", "123456", { throw IllegalStateException("save failed") }, {}))
        assertTrue(backend.calls.none { it.startsWith("emailVerify") })
    }

    @Test
    fun `when the account cannot be read right after an accepted code, sign-in still succeeds and the account is read again`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        backend.failAccountTimes = 2
        var signedIn = false
        assertNull(vm.verifyEmailCode("a@example.test", "123456", {}, { signedIn = true }))
        assertTrue(signedIn)
        assertNull(vm.state.value.user)
        // 2 秒后的第一次重读还失败，再过 4 秒读到。
        advanceUntilIdle()
        assertEquals("a@example.test", vm.state.value.user?.email)
    }

    @Test
    fun `the code field normalizes Unicode decimal digits to ASCII and keeps only six digits`() {
        assertEquals("123456", cleanLoginCode("12 34-56 78"))
        assertEquals("482910", cleanLoginCode("٤٨٢٩١٠"))
        assertEquals("482910", cleanLoginCode("٤٨٢ ٩١٠"))
        assertEquals("482910", cleanLoginCode("۴۸۲۹۱۰"))
        assertEquals("482910", cleanLoginCode("४८२९१०"))
        assertEquals("482910", cleanLoginCode("๔๘๒๙๑๐"))
        assertEquals("482910", cleanLoginCode("４８２９１０"))
        assertEquals("482910", cleanLoginCode("𝟒𝟖𝟐𝟗𝟏𝟎"))
        assertEquals("", cleanLoginCode("abc"))
    }

    /** 假的资料接口：记下每次发出的编辑；[gate] 不为 null 时等它放行才回复（用来看排队）。 */
    private class FakeProfile(private val account: FakeAccount) : AccountProfileBackend {
        val edits = mutableListOf<ProfileEdit>()
        val uploads = mutableListOf<String>()
        var gate: CompletableDeferred<Unit>? = null
        var failEdit: Throwable? = null
        var failUpload: Throwable? = null

        override suspend fun updateProfile(edit: ProfileEdit): AccountUser {
            edits += edit
            gate?.await()
            failEdit?.let { throw it }
            val next = applyProfileEdit(account.user!!, edit)
            account.user = next
            return next
        }

        override suspend fun uploadAvatar(bytes: ByteArray, mimeType: String): AccountUser {
            uploads += "${bytes.size}:$mimeType"
            gate?.await()
            failUpload?.let { throw it }
            val next = account.user!!.copy(avatarUrl = "/api/account/avatar?v=new", icon = null)
            account.user = next
            return next
        }

        var instructions: String? = null
        var failInstructions: Throwable? = null

        override suspend fun customInstructions(): String? {
            failInstructions?.let { throw it }
            return instructions
        }

        override suspend fun saveCustomInstructions(instructions: String): String? {
            failInstructions?.let { throw it }
            this.instructions = instructions.ifEmpty { null }
            return this.instructions
        }
    }

    @Test
    fun `custom instructions load as text, save trimmed, and hand failures back`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val profile = FakeProfile(backend)
        val model = model(backend, profile)
        assertEquals("", model.loadCustomInstructions().getOrThrow())
        assertNull(model.saveCustomInstructions("  Be brief.\n"))
        assertEquals("Be brief.", profile.instructions)
        assertEquals("Be brief.", model.loadCustomInstructions().getOrThrow())
        assertNull(model.saveCustomInstructions("   "))
        assertNull(profile.instructions)

        val failure = ApiException(401, "Sign in to use custom instructions.")
        profile.failInstructions = failure
        assertEquals(failure, model.loadCustomInstructions().exceptionOrNull())
        assertEquals(failure, model.saveCustomInstructions("x"))
    }

    @Test
    fun `settings save only when the trimmed text changed, and clipping never splits an emoji`() {
        assertFalse(customInstructionsChanged("Be brief.", "  Be brief.\n"))
        assertFalse(customInstructionsChanged("", "   "))
        assertTrue(customInstructionsChanged("Be brief.", "Be brief!"))
        assertTrue(customInstructionsChanged("Be brief.", ""))

        assertEquals("abc", clipInstructions("abc", 4))
        assertEquals("abcd", clipInstructions("abcde", 4))
        assertEquals("abc", clipInstructions("abc😀", 4))
        assertEquals("ab😀", clipInstructions("ab😀x", 4))
    }

    private fun model(backend: FakeAccount, profile: FakeProfile = FakeProfile(backend)) = AccountViewModel(backend, profile)

    @Test
    fun `refresh separates two account keys sharing an email while profile writes are pending`() = runTest {
        val backend = FakeAccount().apply {
            user = AccountUser(name = "First", email = "same@example.test")
            userId = "acct-a"
        }
        val gate = CompletableDeferred<Unit>()
        val profile = FakeProfile(backend).apply {
            this.gate = gate
            failEdit = IOException("offline")
        }
        val vm = model(backend, profile)
        advanceUntilIdle()
        vm.saveName("For A")
        vm.setLocale("ja")
        testScheduler.runCurrent()
        backend.userId = "acct-b"
        backend.user = AccountUser(name = "Second", email = "same@example.test")
        vm.refresh()
        testScheduler.runCurrent()
        val shown = vm.state.value.user
        gate.complete(Unit)
        advanceUntilIdle()
        assertEquals(backend.user, shown)
        assertNull(vm.state.value.profileError)
        assertEquals(listOf(ProfileEdit.name("For A")), profile.edits)
    }

    @Test
    fun `sign in asks for a nonce, then the token, then the server, and reports the new identity`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        assertTrue(vm.state.value.configured)
        assertNull(vm.state.value.user)

        var identityChanged = false
        var nonceSeen: String? = null
        vm.signIn(fetchIdToken = { clientId, nonce -> nonceSeen = "$clientId/$nonce"; "tok" }, onSignedIn = { identityChanged = true })
        advanceUntilIdle()

        assertEquals(listOf("nonce", "signIn:tok"), backend.calls)
        assertEquals("web-client/n1", nonceSeen)
        assertEquals("Ann", vm.state.value.user?.name)
        assertTrue(identityChanged)
        assertFalse(vm.state.value.signInFailed)
        assertFalse(vm.state.value.signingIn)
    }

    @Test
    fun `closing the account picker is not a failure and sends nothing to the server`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()

        var identityChanged = false
        vm.signIn(fetchIdToken = { _, _ -> null }, onSignedIn = { identityChanged = true })
        advanceUntilIdle()

        assertEquals(listOf("nonce"), backend.calls)
        assertFalse(identityChanged)
        assertFalse(vm.state.value.signInFailed)
    }

    @Test
    fun `a rejected token shows the failure state and keeps the user signed out`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { failSignIn = true }
        val vm = model(backend)
        advanceUntilIdle()

        var identityChanged = false
        vm.signIn(fetchIdToken = { _, _ -> "tok" }, onSignedIn = { identityChanged = true })
        advanceUntilIdle()

        assertTrue(vm.state.value.signInFailed)
        assertNull(vm.state.value.user)
        assertFalse(identityChanged)
        assertFalse(vm.state.value.signingIn)
    }

    @Test
    fun `a rejected first account lookup after login resets the guest gate only once`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { revokedOnSignIn = true }
        val vm = model(backend)
        advanceUntilIdle()
        var transitions = 0
        vm.observeSession({}) { transitions++ }
        vm.signIn(fetchIdToken = { _, _ -> "token" }, onSignedIn = { transitions++ })
        advanceUntilIdle()
        assertNull(vm.state.value.user)
        assertEquals(1, transitions)
        assertEquals(1, backend.identityGate.snapshot().epoch)
        assertFalse(vm.state.value.retrySession)
    }

    @Test
    fun `expired login closes the identity gate before any guest reload`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann") }
        val vm = model(backend)
        advanceUntilIdle()
        assertTrue(backend.identityGate.isSettled)

        backend.user = null
        var gateAtReload: Boolean? = null
        vm.refresh { gateAtReload = backend.identityGate.isSettled }
        advanceUntilIdle()
        assertEquals(false, gateAtReload)
        assertEquals(1, backend.identityGate.snapshot().epoch)
    }

    @Test
    fun `guest after exhausted login retries evicts server confirmed account chats exactly once`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        val chats = ChatViewModelTest.FakeBackend().apply {
            sessionsHandler = { if (backend.user != null) listOf(SessionSummary("s1", "Private")) else emptyList() }
            stored = listOf(MessageDto("m1", "USER", "Private"))
        }
        val chat = ChatViewModel(chats, ChatViewModelTest.MemorySettings())
        advanceUntilIdle()
        backend.failAccountTimes = 4
        vm.signIn({ _, _ -> "ok" }, chat::onIdentityChanged)
        advanceUntilIdle()
        assertNull(vm.state.value.user)
        assertTrue(chat.state.value.sessionsConfirmed)
        assertEquals("s1", chat.state.value.sessions.single().id)
        chat.openSession("s1")
        advanceUntilIdle()
        assertEquals("Private", chat.state.value.messages.single().content)

        backend.user = null
        vm.observeSession(chat::setCheckingSession, chat::onIdentityChanged)
        vm.onForeground()
        advanceUntilIdle()
        assertTrue(chat.state.value.messages.isEmpty())
        assertTrue(chat.state.value.sessions.isEmpty())
        assertNull(chat.state.value.activeSessionId)
        vm.refresh { error("a genuine guest must not be reset") }
        advanceUntilIdle()
    }

    @Test
    fun `immediate send while checking expiry keeps only the typed text after switching`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann") }
        val vm = model(backend)
        val chats = ChatViewModelTest.FakeBackend()
        val chat = ChatViewModel(chats, ChatViewModelTest.MemorySettings())
        chat.updateDraft("my draft")
        chat.setQuote("private quote")
        chat.setAttachedPages(listOf(ChatProjectNote("private")))
        chat.addFiles(listOf(LocalFile("content://private", "private.txt", "text/plain", 128)))
        advanceUntilIdle()
        assertFalse(chat.state.value.uploadsPending)
        val gate = CompletableDeferred<Unit>()
        backend.accountGate = gate
        backend.user = null
        vm.observeSession(chat::setCheckingSession, chat::onIdentityChanged)
        vm.onForeground()
        assertTrue(chat.state.value.checkingSession)
        assertFalse(chat.sendWhenReady(chat.draft) { error("must not leave a project during verification") })
        chat.send(chat.draft)
        chat.updateDraft("my draft and more")
        chat.addFiles(listOf(LocalFile("content://later", "later.txt", "text/plain", 128)))
        testScheduler.runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()
        assertEquals("my draft and more", chat.draft)
        assertTrue(chats.requests.isEmpty())
        assertFalse(chat.state.value.checkingSession)
        assertNull(chat.state.value.quote)
        assertTrue(chat.state.value.attachedPages.isEmpty())
        assertTrue(chat.state.value.files.isEmpty())
        assertTrue(chat.state.value.uploads.isEmpty())
        assertEquals(1, chats.uploaded.size)
        chats.events.close()
        chat.send(chat.draft)
        advanceUntilIdle()
        assertEquals("my draft and more", chats.requests.single().message)
        assertTrue(chats.requests.single().uploads.isEmpty())
    }

    @Test
    fun `a cold signed-in start survives an unreadable profile and detects expiry after recreation`() = runTest(dispatcher) {
        val backend = FakeAccount().apply {
            user = AccountUser(name = "Ann")
            failAccountTimes = 1
        }
        val vm = model(backend)
        advanceUntilIdle()
        assertFalse(vm.state.value.loaded)
        assertTrue(vm.state.value.retrySession)
        val checks = mutableListOf<Boolean>()
        val detach = vm.observeSession({ checks += it }) { error("detached screen") }
        backend.user = null
        val gate = CompletableDeferred<Unit>()
        backend.accountGate = gate
        vm.onForeground()
        assertTrue(checks.last())
        detach()
        gate.complete(Unit)
        advanceUntilIdle()

        var resets = 0
        vm.observeSession({ checks += it }) { resets++ }
        vm.onForeground()
        advanceUntilIdle()
        assertEquals(1, resets)
        // The initial account request failed, so both the original and
        // recreated UI must stay blocked until the guest is confirmed.
        assertEquals(listOf(true, true, false), checks)
        assertTrue(vm.state.value.loaded)
        assertFalse(vm.state.value.retrySession)
        assertNull(vm.state.value.user)
    }

    @Test
    fun `dismissed email sign-in still clears the account if a delayed retry finds a guest`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()
        var signIns = 0
        var resets = 0
        vm.observeSession({}) { resets++ }
        val gate = CompletableDeferred<Unit>()
        backend.accountGate = gate
        val dialog = async { vm.verifyEmailCode("ann@example.test", "123456", {}, { signIns++ }) }
        testScheduler.runCurrent()
        assertTrue(backend.hasSessionCookie)
        dialog.cancel()
        gate.completeExceptionally(IOException("offline"))
        testScheduler.runCurrent()
        assertEquals(1, signIns)
        assertEquals(0, resets)
        backend.user = null
        advanceUntilIdle()
        assertEquals(1, resets)
        assertEquals(1, signIns)
        assertNull(vm.state.value.user)
    }

    @Test
    fun `a superseded check cannot unlock sends or accept an old guest response`() = runTest(dispatcher) {
        val ann = AccountUser(name = "Ann")
        val backend = FakeAccount().apply { user = ann }
        val vm = model(backend)
        val chat = ChatViewModel(ChatViewModelTest.FakeBackend(), ChatViewModelTest.MemorySettings())
        advanceUntilIdle()
        vm.observeSession(chat::setCheckingSession) { error("same account") }
        backend.user = null
        backend.ignoreCancellation = true
        val stale = CompletableDeferred<Unit>()
        backend.accountGate = stale
        vm.onForeground()
        val current = CompletableDeferred<Unit>()
        backend.user = ann
        backend.accountGate = current
        vm.refresh()
        stale.complete(Unit)
        testScheduler.runCurrent()
        assertTrue(chat.state.value.checkingSession)
        assertFalse(chat.sendWhenReady("still waiting") { error("must not send") })
        current.complete(Unit)
        advanceUntilIdle()
        assertFalse(chat.state.value.checkingSession)
        assertEquals(ann, vm.state.value.user)
        assertEquals(0, backend.identityGate.snapshot().epoch)
    }

    @Test
    fun `inconclusive checks keep the draft and uploads blocked until account retry succeeds`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann") }
        val vm = model(backend)
        val chats = ChatViewModelTest.FakeBackend().apply { events.close() }
        val chat = ChatViewModel(chats, ChatViewModelTest.MemorySettings())
        advanceUntilIdle()
        vm.observeSession(chat::setCheckingSession) { error("no confirmed identity change") }
        chat.updateDraft("keep me")
        for (cancel in listOf(false, true)) {
            val gate = CompletableDeferred<Unit>()
            backend.accountGate = gate
            vm.refresh()
            assertTrue(chat.state.value.checkingSession)
            chat.send(chat.draft)
            if (cancel) gate.cancel() else gate.completeExceptionally(IOException("offline"))
            advanceUntilIdle()
            assertTrue(chat.state.value.checkingSession)
            assertTrue(vm.state.value.retrySession)
            assertEquals("keep me", chat.draft)
            assertEquals("Ann", vm.state.value.user?.name)
            chat.send(chat.draft)
            assertTrue(chats.requests.isEmpty())
            vm.refresh()
            advanceUntilIdle()
            assertFalse(chat.state.value.checkingSession)
            assertFalse(vm.state.value.retrySession)
        }
        chat.send(chat.draft)
        advanceUntilIdle()
        assertEquals("keep me", chats.requests.single().message)
    }

    @Test
    fun `a missing session cookie and failed refresh never send account attachments as guest`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann") }
        val vm = model(backend)
        val chats = ChatViewModelTest.FakeBackend().apply { events.close() }
        val chat = ChatViewModel(chats, ChatViewModelTest.MemorySettings())
        vm.observeSession(chat::setCheckingSession, chat::onIdentityChanged)
        chat.updateDraft("typed")
        chat.addFiles(listOf(LocalFile("content://private", "private.txt", "text/plain", 128)))
        advanceUntilIdle()

        backend.user = null
        backend.failAccountTimes = 1
        vm.onForeground()
        advanceUntilIdle()
        assertFalse(chat.state.value.checkingSession)
        assertEquals("typed", chat.draft)
        assertTrue(chat.state.value.files.isEmpty())
        chat.send(chat.draft)
        advanceUntilIdle()
        assertTrue(chats.requests.single().uploads.isEmpty())
        assertEquals(1, backend.identityGate.snapshot().epoch)
    }

    @Test
    fun `a new account icon queue uses the reset gate epoch immediately`() = runTest(dispatcher) {
        val backend = FakeAccount().apply {
            user = AccountUser(name = "Ann")
            userId = "first"
        }
        val reads = mutableListOf<Int>()
        val icons = AppIconSync(AppIconStore({ null }, { true }), object : AppIconBackend {
            override suspend fun accountAppIcon(): AppIconResponse {
                reads += backend.identityGate.snapshot().epoch
                return AppIconResponse(account = backend.userId)
            }
            override suspend fun saveAccountAppIcon(icon: String?, expectedUserId: String?) = AppIconResponse(account = expectedUserId)
        }) { backend.identityGate.snapshot().epoch.takeIf { backend.hasSessionCookie } }
        val vm = AccountViewModel(backend, FakeProfile(backend), appIconSync = icons)
        advanceUntilIdle()
        backend.userId = "second"
        vm.refresh()
        advanceUntilIdle()
        assertEquals(listOf(0, 1), reads)
        assertFalse(icons.onForeground())
        assertTrue(icons.signedIn)
        backend.user = null
        vm.onForeground()
        advanceUntilIdle()
        assertFalse(icons.signedIn)
        assertFalse(icons.onForeground())
        assertEquals(2, backend.identityGate.snapshot().epoch)
    }

    @Test
    fun `a new guest can send during initial load and after rejected or cancelled sign-in`() = runTest(dispatcher) {
        val gate = CompletableDeferred<Unit>()
        val backend = FakeAccount().apply { accountGate = gate }
        val vm = model(backend)
        val chats = ChatViewModelTest.FakeBackend().apply { events.close() }
        val chat = ChatViewModel(chats, ChatViewModelTest.MemorySettings())
        vm.observeSession(chat::setCheckingSession) { error("guest must not be reset") }
        vm.onForeground()
        chat.send("first")
        advanceUntilIdle()
        assertEquals("first", chats.requests.single().message)
        gate.complete(Unit)
        advanceUntilIdle()
        backend.failSignIn = true
        vm.signIn({ _, _ -> "bad" }, { error("sign-in rejected") })
        advanceUntilIdle()
        vm.signIn({ _, _ -> null }, { error("picker cancelled") })
        advanceUntilIdle()
        backend.failEmail = ApiException(400, "Invalid code")
        assertTrue(vm.verifyEmailCode("a@example.test", "000000", {}, {}) is SignInError.Server)
        vm.onForeground()
        chat.newChat()
        chat.send("second")
        advanceUntilIdle()
        assertEquals(listOf("first", "second"), chats.requests.map { it.message })
        assertEquals(0, backend.identityGate.snapshot().epoch)
    }

    @Test
    fun `after all post-login retries fail foreground can verify the account again`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val icons = AppIconSync(AppIconStore({ null }, { true }), object : AppIconBackend {
            override suspend fun accountAppIcon(): AppIconResponse = throw IOException("offline")
            override suspend fun saveAccountAppIcon(icon: String?, expectedUserId: String?): AppIconResponse = throw IOException("offline")
        })
        val vm = AccountViewModel(backend, FakeProfile(backend), appIconSync = icons)
        advanceUntilIdle()
        backend.failAccountTimes = 4
        vm.signIn(fetchIdToken = { _, _ -> "ok" }, onSignedIn = {})
        advanceUntilIdle()
        assertTrue(icons.onForeground())
        assertNull(icons.choose("character:piko"))
        vm.refresh()
        advanceUntilIdle()
        assertEquals("Ann", vm.state.value.user?.name)
        assertEquals(false, icons.choose("character:piko"))
    }

    @Test
    fun `account refresh hides expired icons and switches owners even if the profiles look identical`() = runTest(dispatcher) {
        val account = NoteFableJson.decodeFromString<AccountResponse>("""{"user":{"name":"Ann"},"userId":"acct-a"}""")
        val backend = FakeAccount().apply { user = account.user; userId = account.userId }
        val memory = InMemoryAppIconSyncMemory()
        val store = AppIconStore({ null }, { true })
        val icons = AppIconSync(store, object : AppIconBackend {
            override suspend fun accountAppIcon(): AppIconResponse = throw IOException("offline")
            override suspend fun saveAccountAppIcon(icon: String?, expectedUserId: String?): AppIconResponse = throw IOException("offline")
        }, memory)
        val vm = AccountViewModel(backend, FakeProfile(backend), appIconSync = icons)
        advanceUntilIdle()
        val photo = "data:image/png;base64,PHOTO"
        assertEquals(false, icons.choose(photo))
        assertEquals("acct-a", memory.owner)

        backend.user = null
        var expired = 0
        vm.refresh { expired++ }
        advanceUntilIdle()
        assertEquals(1, expired)
        assertNull(store.icon.value)
        assertTrue(memory.pending)
        backend.user = account.user
        vm.refresh()
        advanceUntilIdle()
        assertEquals(photo, store.icon.value)

        backend.failDelete = IOException("offline")
        assertTrue(vm.deleteAccount({}) is IOException)
        advanceUntilIdle()
        assertEquals(photo, store.icon.value)
        assertTrue(memory.pending)
        backend.userId = "acct-b"
        vm.refresh()
        advanceUntilIdle()
        assertNull(store.icon.value)
        assertFalse(memory.pending)

        assertEquals(false, icons.choose(photo))
        assertEquals("acct-b", memory.owner)
        backend.failDelete = null
        assertNull(vm.deleteAccount({}))
        advanceUntilIdle()
        assertNull(store.icon.value)
        assertNull(memory.owner)
        assertFalse(memory.pending)
    }

    @Test
    fun `sign out clears the user and tells the chat screen the identity changed`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val vm = model(backend)
        advanceUntilIdle()
        assertEquals("Ann", vm.state.value.user?.name)

        var cleared = false
        var identityChanged = false
        vm.signOut(clearDeviceChoice = { cleared = true }, onSignedOut = { identityChanged = true })
        advanceUntilIdle()

        assertTrue(cleared)
        assertTrue(identityChanged)
        assertNull(vm.state.value.user)
        assertTrue(backend.calls.contains("signOut"))
    }

    @Test
    fun `deleting the account signs out locally only after the server deleted it`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val vm = model(backend, FakeProfile(backend))
        advanceUntilIdle()

        backend.failDelete = IOException("offline")
        var cleared = false
        val failure = vm.deleteAccount(clearDeviceChoice = { cleared = true })
        advanceUntilIdle()
        assertTrue(failure is IOException)
        assertFalse("failed: still signed in", cleared)
        assertEquals("Ann", vm.state.value.user?.name)

        backend.failDelete = null
        assertNull(vm.deleteAccount(clearDeviceChoice = { cleared = true }))
        advanceUntilIdle()
        assertTrue(cleared)
        assertNull(vm.state.value.user)
        assertEquals(2, backend.calls.count { it == "delete" })
    }

    @Test
    fun `saving a name equal to the Google name resets to Google, and an unchanged name saves nothing`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann", displayName = null) }
        val profile = FakeProfile(backend)
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.saveName("  Ann ")
        advanceUntilIdle()
        assertTrue("same as the Google name and nothing stored: no request", profile.edits.isEmpty())

        vm.saveName("  My   Name ")
        advanceUntilIdle()
        assertEquals(listOf(ProfileEdit.name("My Name")), profile.edits)
        assertEquals("My Name", vm.state.value.user?.displayName)
    }

    @Test
    fun `an emoji shows at once, drops the photo, and later edits wait their turn`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann", avatarUrl = "/api/account/avatar?v=1") }
        val profile = FakeProfile(backend).apply { gate = CompletableDeferred() }
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.setIcon("🦊")
        vm.saveName("Bo")
        advanceUntilIdle()
        // 第一次还没回复：界面已经是新表情、新名字，第二次还没发出去。
        assertEquals("🦊", vm.state.value.user?.icon)
        assertNull(vm.state.value.user?.avatarUrl)
        assertEquals("Bo", vm.state.value.user?.name)
        assertEquals(listOf(ProfileEdit.icon("🦊")), profile.edits)

        profile.gate!!.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf(ProfileEdit.icon("🦊"), ProfileEdit.name("Bo")), profile.edits)
        assertEquals("🦊", vm.state.value.user?.icon)
        assertEquals("Bo", vm.state.value.user?.displayName)
    }

    @Test
    fun `a failed edit rolls back only itself and shows the server sentence or the web fallback`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val profile = FakeProfile(backend).apply { failEdit = ApiException(400, "Icon must be a single emoji.") }
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.setIcon("x")
        advanceUntilIdle()
        assertNull(vm.state.value.user?.icon)
        assertEquals(ProfileError.Server("Icon must be a single emoji."), vm.state.value.profileError)

        profile.failEdit = ApiException(500, "HTTP 500")
        vm.setIcon("🦊")
        advanceUntilIdle()
        assertEquals(ProfileError.CouldNotSave, vm.state.value.profileError)

        profile.failEdit = null
        vm.setIcon("🐼")
        advanceUntilIdle()
        assertEquals("🐼", vm.state.value.user?.icon)
        assertNull("a later success clears the error", vm.state.value.profileError)
    }

    @Test
    fun `remove my photo sends icon null, and nothing is sent when already on the Google photo`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann", avatarUrl = "/api/account/avatar?v=1") }
        val profile = FakeProfile(backend)
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.setIcon(null)
        advanceUntilIdle()
        assertEquals(listOf(ProfileEdit.icon(null)), profile.edits)
        assertNull(vm.state.value.user?.avatarUrl)

        vm.setIcon(null)
        advanceUntilIdle()
        assertEquals("already the Google photo: nothing sent", 1, profile.edits.size)
    }

    @Test
    fun `uploading a photo stays busy until the server answers, then shows the new photo`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann", icon = "🦊") }
        val profile = FakeProfile(backend).apply { gate = CompletableDeferred() }
        val vm = model(backend, profile)
        advanceUntilIdle()

        var saved = false
        vm.uploadPhoto(ByteArray(10), "image/webp") { saved = true }
        advanceUntilIdle()
        assertTrue(vm.state.value.uploading)
        assertFalse(saved)

        profile.gate!!.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.state.value.uploading)
        assertTrue(saved)
        assertEquals(listOf("10:image/webp"), profile.uploads)
        assertEquals("/api/account/avatar?v=new", vm.state.value.user?.avatarUrl)
        assertNull(vm.state.value.user?.icon)
    }

    @Test
    fun `upload failures keep the editor open with the web's messages`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val profile = FakeProfile(backend)
        val vm = model(backend, profile)
        advanceUntilIdle()
        var saved = false

        profile.failUpload = ApiException(413, "That photo is too large.")
        vm.uploadPhoto(ByteArray(1), "image/webp") { saved = true }
        advanceUntilIdle()
        assertEquals(PhotoError.Server("That photo is too large."), vm.state.value.photoError)

        profile.failUpload = ApiException(502, "HTTP 502")
        vm.uploadPhoto(ByteArray(1), "image/webp") { saved = true }
        advanceUntilIdle()
        assertEquals(PhotoError.UploadFailed, vm.state.value.photoError)

        profile.failUpload = IOException("offline")
        vm.uploadPhoto(ByteArray(1), "image/webp") { saved = true }
        advanceUntilIdle()
        assertEquals(PhotoError.Offline, vm.state.value.photoError)
        assertFalse(saved)
        assertFalse(vm.state.value.uploading)
    }

    @Test
    fun `sign out waits for pending saves first`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val profile = FakeProfile(backend).apply { gate = CompletableDeferred() }
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.setIcon("🦊")
        vm.signOut(clearDeviceChoice = {}, onSignedOut = {})
        advanceUntilIdle()
        assertFalse("still saving: not signed out yet", backend.calls.contains("signOut"))

        profile.gate!!.complete(Unit)
        advanceUntilIdle()
        assertTrue(backend.calls.contains("signOut"))
        assertNull(vm.state.value.user)
    }

    @Test
    fun `a name saved right before sign out is sent before signing out`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val profile = FakeProfile(backend)
        val vm = model(backend, profile)
        advanceUntilIdle()

        var editsAtSignOut: List<ProfileEdit>? = null
        // ProfileMenu 的 Sign out：先 saveName(draft)，再 signOut。
        vm.saveName("Bo")
        vm.signOut(clearDeviceChoice = {}, onSignedOut = { editsAtSignOut = profile.edits.toList() })
        advanceUntilIdle()

        assertEquals(listOf(ProfileEdit.name("Bo")), editsAtSignOut)
        assertTrue(backend.calls.contains("signOut"))
        assertNull(vm.state.value.profileError)
    }

    @Test
    fun `google sign-in still switches identity and retries account read when post-login account fetch fails`() = runTest(dispatcher) {
        val backend = FakeAccount()
        val vm = model(backend)
        advanceUntilIdle()

        backend.failAccountTimes = 2
        var identityChanged = false
        vm.signIn(fetchIdToken = { _, _ -> "tok" }, onSignedIn = { identityChanged = true })
        testScheduler.runCurrent()

        assertTrue(identityChanged)
        assertFalse(vm.state.value.signInFailed)
        assertFalse(vm.state.value.signingIn)
        assertNull(vm.state.value.user)

        advanceUntilIdle()
        assertEquals("Ann", vm.state.value.user?.name)
    }

    @Test
    fun `stale refresh returning after sign-out does not resurrect the signed-out user`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val vm = model(backend)
        val chat = ChatViewModel(ChatViewModelTest.FakeBackend(), ChatViewModelTest.MemorySettings())
        vm.observeSession(chat::setCheckingSession) { error("the explicit sign-out already changed identity") }
        advanceUntilIdle()
        assertEquals("Ann", vm.state.value.user?.name)

        val staleGate = CompletableDeferred<Unit>()
        backend.ignoreCancellation = true
        backend.accountGate = staleGate
        vm.refresh()
        testScheduler.runCurrent()
        assertFalse(chat.state.value.canStartTurn)

        vm.signOut(clearDeviceChoice = {}, onSignedOut = chat::onIdentityChanged)
        advanceUntilIdle()
        assertNull(vm.state.value.user)
        assertTrue(chat.state.value.canStartTurn)

        staleGate.complete(Unit)
        advanceUntilIdle()
        assertNull(vm.state.value.user)
        assertTrue(chat.state.value.canStartTurn)
    }

    @Test
    fun `profile edits triggered during sign-out do not send after sign-out or set errors`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val profile = FakeProfile(backend).apply { failEdit = ApiException(401, "Unauthorized") }
        val signOutGate = CompletableDeferred<Unit>()
        backend.signOutGate = signOutGate
        val vm = model(backend, profile)
        advanceUntilIdle()

        vm.signOut(clearDeviceChoice = {}, onSignedOut = {})
        testScheduler.runCurrent()
        assertTrue(vm.state.value.signingOut)
        vm.setIcon("🦊")
        signOutGate.complete(Unit)
        advanceUntilIdle()

        assertTrue(profile.edits.isEmpty())
        assertNull(vm.state.value.profileError)
        assertNull(vm.state.value.user)
    }

    @Test
    fun `deleteAccount runs onDeleted callback before refreshing the new guest identity`() = runTest(dispatcher) {
        val backend = FakeAccount().apply { user = AccountUser(name = "Ann", googleName = "Ann") }
        val vm = model(backend, FakeProfile(backend))
        advanceUntilIdle()

        val events = mutableListOf<String>()
        val gate = CompletableDeferred<Unit>()
        backend.accountGate = gate
        assertNull(vm.deleteAccount(clearDeviceChoice = { events += "clear" }, onDeleted = { events += "deleted" }))
        assertEquals(listOf("clear", "deleted"), events)
        assertNull(vm.state.value.user)
        gate.complete(Unit)
        advanceUntilIdle()
    }
}
