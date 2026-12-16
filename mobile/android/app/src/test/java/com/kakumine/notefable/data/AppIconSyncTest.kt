package com.kakumine.notefable.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class AppIconSyncTest {
    private val updated = "2026-11-22T00:00:00.000Z"

    /** 服务端的替身：GET 返回 [remote]，PUT 存下来并返回 [account]。 */
    private inner class FakeBackend : AppIconBackend {
        var account: String? = "acct-a"
        var saving: CompletableDeferred<Unit>? = null
        var remote = AppIconResponse()
        var failReads = false
        var failSaves: (() -> Nothing)? = null
        var gate: CompletableDeferred<Unit>? = null
        val saved = ArrayList<String?>()
        val expectedOwners = ArrayList<String?>()

        override suspend fun accountAppIcon(): AppIconResponse {
            gate?.await()
            if (failReads) throw IOException("offline")
            return remote.copy(account = account)
        }

        override suspend fun saveAccountAppIcon(icon: String?, expectedUserId: String?): AppIconResponse {
            val owner = account
            expectedOwners += expectedUserId
            saved += icon
            saving?.let { withContext(NonCancellable) { it.await() } }
            failSaves?.invoke()
            remote = AppIconResponse(icon, updated)
            return remote.copy(account = owner)
        }
    }

    private var stored: String? = null
    private val store = AppIconStore(read = { stored }, write = { stored = it; true })
    private val backend = FakeBackend()
    private val memory = InMemoryAppIconSyncMemory()
    private var epoch: Int? = 0
    private val sync = AppIconSync(store, backend, memory) { epoch }.apply { setAccount(true, "acct-a") }
    private val offline: () -> Nothing = { throw IOException("offline") }

    @Test
    fun `queued photo never follows the next login or an old write response`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        backend.saving = gate
        val first = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("character:loop") }
        val queued = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("data:image/png;base64,PHOTO") }
        assertEquals("acct-a", memory.owner)
        assertTrue(memory.pending)
        assertEquals(listOf("character:loop"), backend.saved)
        assertEquals(listOf("acct-a"), backend.expectedOwners)
        sync.forgetAccount()
        backend.account = "acct-b"
        sync.setAccount(true, "acct-b")
        backend.remote = AppIconResponse("character:piko", updated)
        sync.pull()
        assertEquals("character:piko", store.icon.value)
        gate.complete(Unit)
        first.await()
        queued.await()
        assertEquals(listOf("character:loop"), backend.saved)
        assertEquals("character:piko", store.icon.value)
        assertEquals("acct-b", memory.owner)
    }

    @Test
    fun `unowned pending image is never a guest seed`() = runBlocking {
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        sync.pull()
        assertTrue(backend.saved.isEmpty())
        assertNull(store.icon.value)
        assertFalse(memory.pending)
    }

    @Test
    fun `missing account confirmation cannot trigger an offline retry`() = runBlocking {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        backend.account = null
        sync.pull()
        assertTrue(backend.saved.isEmpty())
        assertTrue(memory.pending)
    }

    @Test
    fun `a restarted offline choice stays hidden until its own account returns`() = runBlocking {
        val photo = "data:image/png;base64,PHOTO"
        backend.failSaves = offline
        assertEquals(false, sync.choose(photo))
        sync.setAccount(false)
        assertNull(store.icon.value)
        val restored = AppIconStore({ stored }, { stored = it; true })
        val restarted = AppIconSync(restored, backend, memory)
        assertNull(restored.icon.value)
        restarted.setAccount(true, "acct-a")
        assertEquals(photo, restored.icon.value)
        assertTrue(memory.pending)
        backend.failSaves = null
        backend.remote = AppIconResponse("character:loop", updated)
        restarted.pull()
        assertEquals(listOf(photo, photo), backend.saved)
        assertFalse(memory.pending)
    }

    @Test
    fun `an expired session invalidates the picker and all queued writes`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        backend.saving = gate
        val first = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("character:loop") }
        val queued = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("data:image/png;base64,PHOTO") }
        val picker = sync.beginPicking()
        try {
            epoch = null
            assertTrue(sync.onForeground())
            assertNull(sync.choose("data:image/png;base64,EXPIRED"))
            assertFalse(sync.isPicking(picker))
            assertNull(store.icon.value)
            assertTrue(memory.pending)
            assertEquals("acct-a", memory.owner)
            epoch = 1
            sync.setAccount(true, "acct-b")
            assertFalse(sync.isPicking(picker))
            assertNull(store.icon.value)
        } finally {
            gate.complete(Unit)
        }
        first.await()
        queued.await()
        assertEquals(listOf("character:loop"), backend.saved)
        assertFalse(memory.pending)
    }

    @Test
    fun `the picker result is scoped to the original login and choice`() = runBlocking {
        val picker = sync.beginPicking()
        assertTrue(sync.isPicking(picker))
        sync.setAccount(true, "acct-b")
        assertFalse(sync.isPicking(picker))
        val next = sync.beginPicking()
        sync.setAccount(true, "acct-b")
        assertTrue(sync.isPicking(next))
        backend.account = "acct-b"
        assertEquals(true, sync.choose("character:velo"))
        assertFalse(sync.isPicking(next))
        val last = sync.beginPicking()
        sync.forgetAccount()
        assertFalse(sync.isPicking(last))
    }

    @Test
    fun `an older read cannot adopt a new accounts offline edit`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        backend.gate = gate
        val oldRead = async(start = CoroutineStart.UNDISPATCHED) { sync.pull() }
        sync.setAccount(false)
        sync.setAccount(true, "acct-b")
        backend.failSaves = offline
        assertEquals(false, sync.choose("character:velo"))
        backend.failSaves = null
        gate.complete(Unit)
        oldRead.await()
        assertEquals(listOf("character:velo"), backend.saved)
        assertEquals("character:velo", store.icon.value)
        assertTrue(memory.pending)
        assertEquals("acct-b", memory.owner)
    }

    @Test
    fun `the server must confirm the same account to acknowledge or replay a choice`() = runBlocking {
        backend.account = "acct-b"
        assertEquals(false, sync.choose("character:loop"))
        assertTrue(memory.pending)
        assertEquals("acct-a", memory.owner)
        sync.pull()
        assertEquals(listOf("character:loop"), backend.saved)
        assertNull(store.icon.value)
        assertTrue(memory.pending)
        assertEquals("acct-a", memory.owner)
        backend.account = "acct-a"
        sync.pull()
        assertEquals("character:loop", store.icon.value)
        assertFalse(memory.pending)
    }

    @Test
    fun `a mismatched acknowledgement blocks the queued photo even before profile refresh`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        backend.account = "acct-b"
        backend.saving = gate
        val first = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("character:loop") }
        val queued = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("data:image/png;base64,PHOTO") }
        gate.complete(Unit)
        first.await()
        queued.await()
        assertEquals(listOf("character:loop"), backend.saved)
        assertNull(store.icon.value)
        assertTrue(memory.pending)
        assertEquals("acct-a", memory.owner)
    }

    @Test
    fun `a cold choice with a session is private but a real guest choice may seed an empty account`() = runBlocking {
        val cold = AppIconSync(store, backend, memory) { epoch }
        assertEquals(true, cold.choose("data:image/png;base64,PHOTO"))
        assertTrue(memory.pending)
        cold.setAccount(false)
        assertNull(store.icon.value)
        cold.setAccount(true, "acct-a")
        cold.pull()
        assertTrue(backend.saved.isEmpty())
        assertNull(store.icon.value)
        epoch = null
        val guest = AppIconSync(store, backend, memory) { epoch }
        assertEquals(true, guest.choose("character:piko"))
        assertFalse(memory.pending)
        epoch = 1
        guest.setAccount(true, "acct-a")
        guest.pull()
        assertEquals(listOf("character:piko"), backend.saved)
    }

    @Test
    fun `a local write is protected before persistence and failure restores the guest choice`() = runBlocking {
        var protectedAtWrite = false
        val failing = AppIconStore({ "character:piko" }, { protectedAtWrite = memory.pending; false })
        val edits = AppIconSync(failing, backend, memory)
        edits.setAccount(true, "acct-a")
        assertNull(edits.choose("data:image/png;base64,PHOTO"))
        assertTrue(protectedAtWrite)
        assertEquals("character:piko", failing.icon.value)
        assertNull(memory.owner)
        assertFalse(memory.pending)
        assertTrue(backend.saved.isEmpty())
    }

    @Test
    fun `same owner sends in order and only the last edit can clear pending`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        backend.saving = gate
        val first = async(start = CoroutineStart.UNDISPATCHED) { sync.choose("character:loop") }
        val queued = async(start = CoroutineStart.UNDISPATCHED) { sync.choose(null) }
        assertEquals(listOf("character:loop"), backend.saved)
        val last = CompletableDeferred<Unit>()
        backend.saving = last
        gate.complete(Unit)
        assertEquals(true, first.await())
        assertTrue(memory.pending)
        backend.failSaves = offline
        last.complete(Unit)
        assertEquals(false, queued.await())
        assertEquals(listOf("character:loop", null), backend.saved)
        assertTrue(memory.pending)
        assertNull(store.icon.value)
    }

    @Test
    fun `account value wins over this device and records its owner`() = runBlocking {
        store.save("character:loop")
        backend.remote = AppIconResponse("character:sora", updated)
        sync.pull()
        assertEquals("character:sora", store.icon.value)
        assertEquals("character:sora", stored)
        assertEquals("acct-a", memory.owner)
        assertFalse(memory.pending)
    }

    @Test
    fun `account default character resets a custom image`() = runBlocking {
        store.save("data:image/png;base64,AAEC")
        backend.remote = AppIconResponse(null, updated)
        sync.pull()
        assertNull(store.icon.value)
    }

    @Test
    fun `uploads a guest choice once when the account has none yet`() = runBlocking {
        store.save("character:piko")
        sync.pull()
        assertEquals(listOf<String?>("character:piko"), backend.saved)
        assertEquals("character:piko", store.icon.value)
        assertEquals("acct-a", memory.owner)
    }

    @Test
    fun `uploads nothing when neither side chose an icon`() = runBlocking {
        sync.pull()
        assertTrue(backend.saved.isEmpty())
    }

    @Test
    fun `keeps this device's icon when offline`() = runBlocking {
        store.save("character:loop")
        backend.failReads = true
        sync.pull()
        assertEquals("character:loop", store.icon.value)
        assertTrue(backend.saved.isEmpty())
    }

    @Test
    fun `guests stay local only and their choice belongs to nobody`() = runBlocking {
        memory.owner = "acct-a"
        sync.setAccount(false)
        backend.failReads = true
        sync.pull()
        assertEquals(true, sync.choose("character:sora"))
        assertTrue(backend.saved.isEmpty())
        assertNull(memory.owner)
    }

    @Test
    fun `push reports failures but not a sign-out`() = runBlocking {
        assertEquals(true, sync.choose("character:sora"))
        backend.failSaves = offline
        assertEquals(false, sync.choose("character:loop"))
        backend.failSaves = { throw ApiException(401, "Sign in to sync your icon.") }
        assertEquals(true, sync.choose("character:velo"))
        assertEquals(listOf<String?>("character:sora", "character:loop", "character:velo"), backend.saved)
        assertNull(sync.choose("data:image/png;base64,PRIVATE"))
        sync.pause()
        assertFalse(sync.resume())
        assertNull(sync.choose("data:image/png;base64,AFTER_FAILED_DELETE"))
        assertTrue(sync.onForeground())
        sync.setAccount(false)
        assertEquals(true, sync.choose("character:loop"))
    }

    @Test
    fun `a choice made while reading is not overwritten by the account value`() = runBlocking {
        backend.gate = CompletableDeferred()
        backend.remote = AppIconResponse("character:sora", updated)
        val pulling = async { sync.pull() }
        yield()
        store.save("character:velo")
        backend.remote = AppIconResponse("character:sora", updated)
        assertEquals(true, sync.choose("character:velo"))
        backend.remote = AppIconResponse("character:sora", updated)
        backend.gate!!.complete(Unit)
        pulling.await()
        assertEquals("character:velo", store.icon.value)
    }

    @Test
    fun `a failed choice is resent instead of being reverted by the account's older value`() = runBlocking {
        memory.owner = "acct-a"
        backend.remote = AppIconResponse("character:sora", updated)
        backend.failSaves = offline
        store.save("character:loop")
        assertEquals(false, sync.choose("character:loop"))
        assertTrue(memory.pending)

        backend.failSaves = null
        backend.remote = AppIconResponse("character:sora", updated)
        sync.pull()
        assertEquals("character:loop", store.icon.value)
        assertEquals("character:loop", backend.saved.last())
        assertFalse(memory.pending)
        assertEquals("acct-a", memory.owner)
    }

    @Test
    fun `a pending choice stays pending when the resend fails too`() = runBlocking {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("character:loop")
        backend.remote = AppIconResponse("character:sora", updated)
        backend.failSaves = offline
        sync.pull()
        assertEquals("character:loop", store.icon.value)
        assertTrue(memory.pending)
    }

    @Test
    fun `another account's photo is not seeded into a never-synced account`() = runBlocking {
        memory.owner = "acct-a"
        store.save("data:image/png;base64,PHOTO")
        backend.account = "acct-b"
        sync.setAccount(true, "acct-b")
        sync.pull()
        assertTrue(backend.saved.isEmpty())
        assertNull(store.icon.value)
        assertNull(memory.owner)
    }

    @Test
    fun `another account's pending choice is dropped, not sent`() = runBlocking {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        backend.account = "acct-b"
        sync.setAccount(true, "acct-b")
        backend.remote = AppIconResponse("character:piko", updated)
        sync.pull()
        assertTrue(backend.saved.isEmpty())
        assertEquals("character:piko", store.icon.value)
        assertEquals("acct-b", memory.owner)
        assertFalse(memory.pending)
    }

    @Test
    fun `explicit sign-out resets an account's icon but keeps a guest choice`() {
        memory.owner = "acct-a"
        store.save("data:image/png;base64,PHOTO")
        sync.forgetAccount()
        assertNull(store.icon.value)
        assertNull(memory.owner)
        assertFalse(sync.signedIn)

        store.save("character:piko")
        sync.forgetAccount()
        assertEquals("character:piko", store.icon.value)

        memory.pending = true
        store.save("character:loop")
        sync.forgetAccount()
        assertNull(store.icon.value)
        assertFalse(memory.pending)
    }
}
