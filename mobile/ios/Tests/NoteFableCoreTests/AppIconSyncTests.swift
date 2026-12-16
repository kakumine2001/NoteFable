import XCTest
@testable import NoteFableCore

/// Android AppIconSyncTest 的移植。
@MainActor
final class AppIconSyncTests: XCTestCase {
    private struct Offline: Error {}
    private static let updated = "2026-11-22T00:00:00.000Z"

    /// 服务端的替身：GET 返回 remote，PUT 存下来并返回 account。
    @MainActor
    private final class FakeBackend: AppIconBackend {
        var account: String? = "acct-a"
        var saving: TestGate?
        var remote = AppIconResponse()
        var failReads = false
        var saveError: Error?
        var reading: (@MainActor () async -> Void)?
        var saved: [String?] = []
        var expectedOwners: [String?] = []

        func accountAppIcon() async throws -> AppIconResponse {
            await reading?()
            if failReads { throw Offline() }
            var response = remote
            response.account = account
            return response
        }

        func saveAccountAppIcon(_ icon: String?, expectedUserId: String?) async throws -> AppIconResponse {
            let owner = account
            expectedOwners.append(expectedUserId)
            saved.append(icon)
            await saving?.pass()
            if let saveError { throw saveError }
            remote = AppIconResponse(icon: icon, updatedAt: AppIconSyncTests.updated)
            var response = remote
            response.account = owner
            return response
        }
    }

    private var epoch: Int? = 0
    private var stored: String?
    private var store: AppIconStore!
    private var backend: FakeBackend!
    private var memory: InMemoryAppIconSyncMemory!
    private var sync: AppIconSync!

    override func setUp() async throws {
        stored = nil
        store = AppIconStore(read: { nil }, write: { [unowned self] icon in self.stored = icon; return true })
        backend = FakeBackend()
        memory = InMemoryAppIconSyncMemory()
        sync = AppIconSync(store: store, backend: backend, memory: memory) { [unowned self] in self.epoch }
        sync.setAccount(signedIn: true, key: "acct-a")
    }

    func testQueuedPhotoNeverFollowsTheNextLoginOrAnOldWriteResponse() async {
        let gate = TestGate()
        backend.saving = gate
        let first = sync.choose("character:loop")!
        await gate.entered()
        let queued = sync.choose("data:image/png;base64,PHOTO")!
        XCTAssertEqual(memory.owner, "acct-a")
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(backend.saved, ["character:loop"])
        XCTAssertEqual(backend.expectedOwners, ["acct-a"])
        sync.forgetAccount()
        backend.account = "acct-b"
        sync.setAccount(signedIn: true, key: "acct-b")
        backend.remote = AppIconResponse(icon: "character:piko", updatedAt: Self.updated)
        await sync.pull()
        XCTAssertEqual(store.icon, "character:piko")
        gate.open()
        _ = await first.value
        _ = await queued.value
        XCTAssertEqual(backend.saved, ["character:loop"])
        XCTAssertEqual(store.icon, "character:piko")
        XCTAssertEqual(memory.owner, "acct-b")
    }

    func testUnownedPendingImageIsNeverAGuestSeed() async {
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        await sync.pull()
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertNil(store.icon)
        XCTAssertFalse(memory.pending)
    }

    func testMissingAccountConfirmationCannotTriggerAnOfflineRetry() async {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        backend.account = nil
        await sync.pull()
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertTrue(memory.pending)
    }

    func testRestartedOfflineChoiceStaysHiddenUntilItsOwnAccountReturns() async {
        let photo = "data:image/png;base64,PHOTO"
        backend.saveError = Offline()
        _ = await sync.choose(photo)!.value
        sync.setAccount(signedIn: false)
        XCTAssertNil(store.icon)
        let restored = AppIconStore(read: { stored }, write: { [unowned self] in self.stored = $0; return true })
        let restarted = AppIconSync(store: restored, backend: backend, memory: memory)
        XCTAssertNil(restored.icon)
        restarted.setAccount(signedIn: true, key: "acct-a")
        XCTAssertEqual(restored.icon, photo)
        XCTAssertTrue(memory.pending)
        backend.saveError = nil
        backend.remote = AppIconResponse(icon: "character:loop", updatedAt: Self.updated)
        await restarted.pull()
        XCTAssertEqual(backend.saved, [photo, photo])
        XCTAssertFalse(memory.pending)
    }

    func testExpiredSessionInvalidatesPickerAndQueuedWrites() async {
        let gate = TestGate()
        backend.saving = gate
        let first = sync.choose("character:loop")!
        await gate.entered()
        let queued = sync.choose("data:image/png;base64,PHOTO")!
        let picker = sync.beginPicking()
        epoch = nil
        XCTAssertTrue(sync.onForeground())
        XCTAssertFalse(sync.isPicking(picker))
        XCTAssertNil(sync.choose("data:image/png;base64,EXPIRED"))
        XCTAssertNil(store.icon)
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(memory.owner, "acct-a")
        epoch = 1
        sync.setAccount(signedIn: true, key: "acct-b")
        XCTAssertFalse(sync.isPicking(picker))
        XCTAssertNil(store.icon)
        gate.open()
        _ = await first.value
        _ = await queued.value
        XCTAssertEqual(backend.saved, ["character:loop"])
        XCTAssertFalse(memory.pending)
    }

    func testPickerResultBelongsToTheOriginalLoginAndChoice() async {
        let picker = sync.beginPicking()
        XCTAssertTrue(sync.isPicking(picker))
        sync.setAccount(signedIn: true, key: "acct-b")
        XCTAssertFalse(sync.isPicking(picker))
        let next = sync.beginPicking()
        sync.setAccount(signedIn: true, key: "acct-b")
        XCTAssertTrue(sync.isPicking(next))
        backend.account = "acct-b"
        _ = await sync.choose("character:velo")!.value
        XCTAssertFalse(sync.isPicking(next))
        let last = sync.beginPicking()
        sync.forgetAccount()
        XCTAssertFalse(sync.isPicking(last))
    }

    func testOlderReadCannotAdoptANewAccountsOfflineEdit() async {
        let gate = TestGate()
        backend.reading = { await gate.pass() }
        let oldRead = Task { await sync.pull() }
        await gate.entered()
        sync.setAccount(signedIn: false)
        sync.setAccount(signedIn: true, key: "acct-b")
        backend.saveError = Offline()
        _ = await sync.choose("character:velo")!.value
        backend.saveError = nil
        gate.open()
        await oldRead.value
        XCTAssertEqual(backend.saved, ["character:velo"])
        XCTAssertEqual(store.icon, "character:velo")
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(memory.owner, "acct-b")
    }

    func testServerMustConfirmTheSameAccountToAcknowledgeOrReplayAChoice() async {
        backend.account = "acct-b"
        let saved = await sync.choose("character:loop")!.value
        XCTAssertFalse(saved)
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(memory.owner, "acct-a")
        await sync.pull()
        XCTAssertEqual(backend.saved, ["character:loop"])
        XCTAssertNil(store.icon)
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(memory.owner, "acct-a")
        backend.account = "acct-a"
        await sync.pull()
        XCTAssertEqual(store.icon, "character:loop")
        XCTAssertFalse(memory.pending)
    }

    func testMismatchedAcknowledgementBlocksQueuedPhotoBeforeProfileRefresh() async {
        let gate = TestGate()
        backend.account = "acct-b"
        backend.saving = gate
        let first = sync.choose("character:loop")!
        await gate.entered()
        let queued = sync.choose("data:image/png;base64,PHOTO")!
        gate.open()
        _ = await first.value
        _ = await queued.value
        XCTAssertEqual(backend.saved, ["character:loop"])
        XCTAssertNil(store.icon)
        XCTAssertTrue(memory.pending)
        XCTAssertEqual(memory.owner, "acct-a")
    }

    func testColdChoiceWithSessionIsPrivateButRealGuestChoiceCanSeedAnEmptyAccount() async {
        let cold = AppIconSync(store: store, backend: backend, memory: memory) { [unowned self] in self.epoch }
        _ = await cold.choose("data:image/png;base64,PHOTO")!.value
        XCTAssertTrue(memory.pending)
        cold.setAccount(signedIn: false)
        XCTAssertNil(store.icon)
        cold.setAccount(signedIn: true, key: "acct-a")
        await cold.pull()
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertNil(store.icon)
        epoch = nil
        let guest = AppIconSync(store: store, backend: backend, memory: memory) { [unowned self] in self.epoch }
        _ = await guest.choose("character:piko")!.value
        XCTAssertFalse(memory.pending)
        epoch = 1
        guest.setAccount(signedIn: true, key: "acct-a")
        await guest.pull()
        XCTAssertEqual(backend.saved, ["character:piko"])
    }

    func testLocalWriteIsProtectedBeforePersistenceAndFailureRestoresGuestChoice() {
        let failing = AppIconStore(read: { "character:piko" }, write: { [unowned self] _ in
            XCTAssertTrue(self.memory.pending)
            return false
        })
        let edits = AppIconSync(store: failing, backend: backend, memory: memory)
        edits.setAccount(signedIn: true, key: "acct-a")
        XCTAssertNil(edits.choose("data:image/png;base64,PHOTO"))
        XCTAssertEqual(failing.icon, "character:piko")
        XCTAssertNil(memory.owner)
        XCTAssertFalse(memory.pending)
        XCTAssertTrue(backend.saved.isEmpty)
    }

    func testSameOwnerSendsInOrderAndOnlyTheLastEditCanClearPending() async {
        let gate = TestGate()
        backend.saving = gate
        let first = sync.choose("character:loop")!
        await gate.entered()
        let queued = sync.choose(nil)!
        XCTAssertEqual(backend.saved, ["character:loop"])
        let last = TestGate()
        backend.saving = last
        gate.open()
        _ = await first.value
        await last.entered()
        XCTAssertTrue(memory.pending)
        backend.saveError = Offline()
        last.open()
        let sent = await queued.value
        XCTAssertFalse(sent)
        XCTAssertEqual(backend.saved, ["character:loop", nil])
        XCTAssertTrue(memory.pending)
        XCTAssertNil(store.icon)
    }

    func testAccountValueWinsOverThisDeviceAndRecordsItsOwner() async {
        store.save("character:loop")
        backend.remote = AppIconResponse(icon: "character:sora", updatedAt: Self.updated)
        await sync.pull()
        XCTAssertEqual(store.icon, "character:sora")
        XCTAssertEqual(stored, "character:sora")
        XCTAssertEqual(memory.owner, "acct-a")
        XCTAssertFalse(memory.pending)
    }

    func testAccountDefaultCharacterResetsACustomImage() async {
        store.save("data:image/png;base64,AAEC")
        backend.remote = AppIconResponse(icon: nil, updatedAt: Self.updated)
        await sync.pull()
        XCTAssertNil(store.icon)
    }

    func testUploadsAGuestChoiceOnceWhenTheAccountHasNoneYet() async {
        store.save("character:piko")
        await sync.pull()
        XCTAssertEqual(backend.saved, ["character:piko"])
        XCTAssertEqual(store.icon, "character:piko")
        XCTAssertEqual(memory.owner, "acct-a")
    }

    func testUploadsNothingWhenNeitherSideChoseAnIcon() async {
        await sync.pull()
        XCTAssertTrue(backend.saved.isEmpty)
    }

    func testKeepsThisDevicesIconWhenOffline() async {
        store.save("character:loop")
        backend.failReads = true
        await sync.pull()
        XCTAssertEqual(store.icon, "character:loop")
        XCTAssertTrue(backend.saved.isEmpty)
    }

    func testGuestsStayLocalOnlyAndTheirChoiceBelongsToNobody() async {
        memory.owner = "acct-a"
        sync.setAccount(signedIn: false)
        await sync.pull()
        let pushed = await sync.choose("character:sora")!.value
        XCTAssertTrue(pushed)
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertNil(memory.owner)
    }

    func testPushReportsFailuresButNotASignOut() async {
        let first = await sync.choose("character:sora")!.value
        XCTAssertTrue(first)
        backend.saveError = Offline()
        let offline = await sync.choose("character:loop")!.value
        XCTAssertFalse(offline)
        backend.saveError = ApiException(status: 401, message: "Sign in to sync your icon.")
        let signedOut = await sync.choose("character:velo")!.value
        XCTAssertTrue(signedOut)
        XCTAssertEqual(backend.saved, ["character:sora", "character:loop", "character:velo"])
        // A 401 for the icon alone must not turn the still-visible profile into a guest.
        XCTAssertNil(sync.choose("data:image/png;base64,PRIVATE"))
        sync.pause()
        XCTAssertFalse(sync.resume())
        XCTAssertNil(sync.choose("data:image/png;base64,AFTER_FAILED_DELETE"))
        XCTAssertTrue(sync.onForeground())
        sync.setAccount(signedIn: false)
        XCTAssertNotNil(sync.choose("character:loop"))
    }

    func testAChoiceMadeWhileReadingIsNotOverwrittenByTheAccountValue() async {
        backend.remote = AppIconResponse(icon: "character:sora", updatedAt: Self.updated)
        backend.reading = { [unowned self] in
            // 读的途中又在设置里选了一次。
            self.backend.reading = nil
            self.store.save("character:velo")
            _ = await self.sync.choose("character:velo")!.value
            self.backend.remote = AppIconResponse(icon: "character:sora", updatedAt: Self.updated)
        }
        await sync.pull()
        XCTAssertEqual(store.icon, "character:velo")
    }

    func testAFailedChoiceIsResentInsteadOfBeingRevertedByTheAccountsOlderValue() async {
        memory.owner = "acct-a"
        backend.remote = AppIconResponse(icon: "character:sora", updatedAt: Self.updated)
        backend.saveError = Offline()
        store.save("character:loop")
        let pushed = await sync.choose("character:loop")!.value
        XCTAssertFalse(pushed)
        XCTAssertTrue(memory.pending)

        backend.saveError = nil
        await sync.pull()
        XCTAssertEqual(store.icon, "character:loop")
        XCTAssertEqual(backend.saved.last, "character:loop")
        XCTAssertFalse(memory.pending)
        XCTAssertEqual(memory.owner, "acct-a")
    }

    func testAPendingChoiceStaysPendingWhenTheResendFailsToo() async {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("character:loop")
        backend.remote = AppIconResponse(icon: "character:sora", updatedAt: Self.updated)
        backend.saveError = Offline()
        await sync.pull()
        XCTAssertEqual(store.icon, "character:loop")
        XCTAssertTrue(memory.pending)
    }

    func testAnotherAccountsPhotoIsNotSeededIntoANeverSyncedAccount() async {
        memory.owner = "acct-a"
        store.save("data:image/png;base64,PHOTO")
        backend.account = "acct-b"
        sync.setAccount(signedIn: true, key: "acct-b")
        await sync.pull()
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertNil(store.icon)
        XCTAssertNil(memory.owner)
    }

    func testAnotherAccountsPendingChoiceIsDroppedNotSent() async {
        memory.owner = "acct-a"
        memory.pending = true
        store.save("data:image/png;base64,PHOTO")
        backend.account = "acct-b"
        sync.setAccount(signedIn: true, key: "acct-b")
        backend.remote = AppIconResponse(icon: "character:piko", updatedAt: Self.updated)
        await sync.pull()
        XCTAssertTrue(backend.saved.isEmpty)
        XCTAssertEqual(store.icon, "character:piko")
        XCTAssertEqual(memory.owner, "acct-b")
        XCTAssertFalse(memory.pending)
    }

    func testExplicitSignOutResetsAnAccountsIconButKeepsAGuestChoice() {
        memory.owner = "acct-a"
        store.save("data:image/png;base64,PHOTO")
        sync.forgetAccount()
        XCTAssertNil(store.icon)
        XCTAssertNil(memory.owner)
        XCTAssertFalse(sync.signedIn)

        store.save("character:piko")
        sync.forgetAccount()
        XCTAssertEqual(store.icon, "character:piko")

        memory.pending = true
        store.save("character:loop")
        sync.forgetAccount()
        XCTAssertNil(store.icon)
        XCTAssertFalse(memory.pending)
    }

    func testUserDefaultsMemoryRoundTrips() {
        let suite = "AppIconSyncTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let memory = UserDefaultsAppIconSyncMemory(defaults: defaults)
        XCTAssertNil(memory.owner)
        XCTAssertFalse(memory.pending)
        memory.owner = "acct-a"
        memory.pending = true
        let again = UserDefaultsAppIconSyncMemory(defaults: defaults)
        XCTAssertEqual(again.owner, "acct-a")
        XCTAssertTrue(again.pending)
        again.owner = nil
        XCTAssertNil(memory.owner)
    }
}
