import Foundation
import XCTest
@testable import NoteFableCore

/// 聊天、工作区页面列表接上磁盘缓存（Android `ChatViewModelDiskCacheTest`、`NotesViewModelTest` 的对应部分）：
/// 冷启动先显示、服务端回来后换掉并写回、完成事件接上这一回合、404 和账号不同时丢掉、换身份前发出的请求不写。
final class PersistentCacheViewModelTests: XCTestCase {
    private var root: URL!

    override func setUp() {
        super.setUp()
        root = FileManager.default.temporaryDirectory.appendingPathComponent("vm-disk-cache-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
        super.tearDown()
    }

    private let cachedHistory = [chatDto("u0", "USER", "cached question"), chatDto("a0", "ASSISTANT", "cached answer")]

    private func seed(_ identity: CacheTestIdentity = CacheTestIdentity(), sessions: [SessionSummary], histories: [String: [MessageDto]], account: String? = nil) async {
        let cache = makeTestDataCache(root, identity)
        if let account { _ = await cache.verifyAccount(account, token: cache.token()) }
        cache.store(.lists, PersistentCache.sessionsKey, sessions, token: cache.token())
        for (id, list) in histories { cache.store(.messages, id, list, token: cache.token()) }
        cache.waitForWrites()
    }

    @MainActor
    private func backend() -> ChatFakeBackend {
        ChatFakeBackend(models: ModelsResponse(
            defaultModel: "a",
            models: [ModelInfo(id: "a", label: "Model A", supportsWebSearch: true, reasoningEfforts: ["low"], defaultReasoning: "low")]
        ))
    }

    @MainActor
    private func chatVm(_ backend: ChatFakeBackend, _ clock: ChatTestClock, _ cache: PersistentCache) -> ChatViewModel {
        ChatViewModel(
            backend: backend, settings: ChatMemorySettings(), flushIntervalMs: 10, bundledModels: { nil },
            savedState: MemoryChatSavedState(), saveIcon: { _, _ in false }, onMessageIdChanged: { _, _, _ in },
            sleep: { try await clock.sleep($0) }, now: { clock.nowMs }, dataCache: cache
        )
    }

    @MainActor
    func testColdLaunchShowsCachedChatsAndHistoryThenSwapsInAndStoresTheServerVersion() async {
        await seed(sessions: [SessionSummary(id: "s1", title: "Cached chat")], histories: ["s1": cachedHistory])
        let cache = makeTestDataCache(root, CacheTestIdentity())
        let clock = ChatTestClock()
        let backend = backend()
        let sessionsGate = ChatDeferred<[SessionSummary]>()
        let messagesGate = ChatDeferred<[MessageDto]>()
        backend.sessionsHandler = { _ in try await sessionsGate.value() }
        backend.messagesHandler = { _ in try await messagesGate.value() }

        let vm = chatVm(backend, clock, cache)
        await waitForCache { vm.state.sessions.map(\.title) == ["Cached chat"] }
        XCTAssertFalse(vm.state.sessionsLoading)

        vm.openSession("s1")
        await waitForCache { vm.state.messages.map(\.content) == ["cached question", "cached answer"] }
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(backend.messageCalls, ["s1"])

        let server = cachedHistory + [chatDto("u1", "USER", "from another device"), chatDto("a1", "ASSISTANT", "new answer")]
        messagesGate.complete(server)
        sessionsGate.complete([SessionSummary(id: "s1", title: "Renamed elsewhere"), SessionSummary(id: "s2", title: "Second")])
        await waitForCache { vm.state.messages.count == 4 && vm.state.sessions.count == 2 }
        XCTAssertEqual(vm.state.messages.map(\.content), server.map(\.content))
        XCTAssertEqual(vm.state.sessions.map(\.title), ["Renamed elsewhere", "Second"])
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.messages, "s1", as: [MessageDto].self), server)
        XCTAssertEqual(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self)?.map(\.id), ["s1", "s2"])
    }

    @MainActor
    func testACachedChatTheServerNoLongerHasIsEvictedOn404() async {
        await seed(sessions: [SessionSummary(id: "s1", title: "Gone")], histories: ["s1": cachedHistory])
        let cache = makeTestDataCache(root, CacheTestIdentity())
        let clock = ChatTestClock()
        let backend = backend()
        let messagesGate = ChatDeferred<[MessageDto]>()
        backend.sessionsHandler = { _ in [SessionSummary(id: "s1", title: "Gone")] }
        backend.messagesHandler = { _ in try await messagesGate.value() }
        let vm = chatVm(backend, clock, cache)
        await waitForCache { !vm.state.sessions.isEmpty }

        vm.openSession("s1")
        await waitForCache { vm.state.messages.count == 2 }
        messagesGate.fail(ApiException(status: 404, message: "Not found"))
        await waitForCache { vm.state.activeSessionId == nil }
        XCTAssertTrue(vm.state.messages.isEmpty)
        XCTAssertEqual(vm.state.notice, .loadFailed)
        cache.waitForWrites()
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))
    }

    @MainActor
    func testAFinishedTurnIsAppendedToTheStoredHistoryWithoutReloading() async {
        let cache = makeTestDataCache(root, CacheTestIdentity())
        let clock = ChatTestClock()
        let backend = backend()
        backend.sessionsHandler = { _ in [SessionSummary(id: "s1", title: "Chat")] }
        backend.storedBySession = ["s1": cachedHistory]
        let vm = chatVm(backend, clock, cache)
        await waitForCache { !vm.state.sessions.isEmpty }
        vm.openSession("s1")
        await waitForCache { vm.state.messages.count == 2 }

        vm.send("next question")
        backend.events.send(.started(sessionId: "s1"))
        backend.events.send(.delta(text: "Next answer"))
        await clock.settle()
        // 回答中的内容不进缓存。
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.messages, "s1", as: [MessageDto].self), cachedHistory)

        backend.events.send(.done(ChatStreamDone(
            sessionId: "s1", userMessageId: "u1", assistantMessageId: "a1", parentId: "a0", active: true, versions: false,
            attachments: false, proposals: 0, thinkingMs: 700, model: "a", reasoningEffort: "LOW", updatedAt: "2026-12-09T00:00:05.000Z"
        )))
        backend.events.close()
        await clock.advanceUntilIdle()
        await waitForCache { !vm.state.sending }

        XCTAssertEqual(backend.messageCalls, ["s1"])
        cache.waitForWrites()
        let stored = cache.read(.messages, "s1", as: [MessageDto].self)
        XCTAssertEqual(stored?.map(\.id), ["u0", "a0", "u1", "a1"])
        XCTAssertEqual(stored?.map(\.content), ["cached question", "cached answer", "next question", "Next answer"])
        XCTAssertEqual(stored?.last?.thinkingMs, 700)
        XCTAssertEqual(stored?.last?.model, "a")
        XCTAssertEqual(stored?.last?.reasoningEffort, "LOW")
    }

    @MainActor
    func testACacheWrittenForAnotherIdentityIsNeverShown() async {
        await seed(CacheTestIdentity("fp-a"), sessions: [SessionSummary(id: "s1", title: "Someone else")], histories: ["s1": cachedHistory])
        let cache = makeTestDataCache(root, CacheTestIdentity("fp-b"))
        let clock = ChatTestClock()
        let backend = backend()
        let sessionsGate = ChatDeferred<[SessionSummary]>()
        backend.sessionsHandler = { _ in try await sessionsGate.value() }
        let vm = chatVm(backend, clock, cache)
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(vm.state.sessions.isEmpty)
        XCTAssertTrue(vm.state.sessionsLoading)
        sessionsGate.complete([])
        await waitForCache { !vm.state.sessionsLoading }
        XCTAssertNil(cache.read(.messages, "s1", as: [MessageDto].self))
    }

    @MainActor
    func testAnAccountMismatchDropsWhatTheDiskShowedAndReloads() async {
        let signedIn = PersistentCache.accountTag("user:me@example.com")
        await seed(sessions: [SessionSummary(id: "s1", title: "Mine")], histories: ["s1": cachedHistory], account: signedIn)
        let cache = makeTestDataCache(root, CacheTestIdentity())
        let clock = ChatTestClock()
        let backend = backend()
        let sessionsGate = ChatDeferred<[SessionSummary]>()
        let messagesGate = ChatDeferred<[MessageDto]>()
        backend.sessionsHandler = { _ in try await sessionsGate.value() }
        backend.messagesHandler = { _ in try await messagesGate.value() }
        let vm = chatVm(backend, clock, cache)
        await waitForCache { vm.state.sessions.count == 1 }
        vm.openSession("s1")
        await waitForCache { vm.state.messages.count == 2 }

        // /api/account：登录过期了（user: null）。
        let wiped = await cache.verifyAccount(PersistentCache.accountTag(nil), token: cache.token())
        XCTAssertTrue(wiped)
        XCTAssertTrue(vm.state.sessions.isEmpty)
        XCTAssertTrue(vm.state.messages.isEmpty)
        sessionsGate.complete([])
        messagesGate.fail(ApiException(status: 404, message: "Not found"))
        await waitForCache { !vm.state.sessionsLoading }
        XCTAssertTrue(vm.state.sessions.isEmpty)
    }

    @MainActor
    func testAnswersRequestedBeforeAnIdentityChangeAreNotStored() async {
        let identity = CacheTestIdentity()
        let cache = makeTestDataCache(root, identity)
        let clock = ChatTestClock()
        let backend = backend()
        let sessionsGate = ChatDeferred<[SessionSummary]>()
        backend.sessionsHandler = { _ in try await sessionsGate.value() }
        let vm = chatVm(backend, clock, cache)
        await clock.runCurrent()

        // 请求还在路上时退出登录。
        cache.removeAll()
        identity.switchTo("fp-b")
        sessionsGate.complete([SessionSummary(id: "s1", title: "Old account")])
        await waitForCache { !vm.state.sessionsLoading }
        cache.waitForWrites()
        XCTAssertNil(cache.read(.lists, PersistentCache.sessionsKey, as: [SessionSummary].self))
    }

    @MainActor
    func testWorkspacePagesHydrateFromDiskThenTheServerReplacesAndLocalChangesAreStored() async {
        let seeded = makeTestDataCache(root, CacheTestIdentity())
        let cachedPages = [NotePageSummary(id: "old", title: "Cached page", icon: nil, createdAt: "2026-11-14T00:00:00Z")]
        seeded.store(.lists, PersistentCache.pagesKey, cachedPages, token: seeded.token())
        seeded.waitForWrites()

        let cache = makeTestDataCache(root, CacheTestIdentity())
        let backend = NotesTestBackend()
        let hold = NoteDeferred<Bool>()
        backend.holds["notes"] = hold
        let vm = NotesViewModel(backend: backend, prefs: MemoryNotesPrefs(), dataCache: cache)
        vm.preloadList()
        await waitForCache { vm.state.loaded }
        XCTAssertEqual(vm.state.pages.map(\.id), ["old"])

        _ = hold.complete(true)
        await waitForCache { vm.state.pages.map(\.id) == ["a", "b"] }
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.pagesKey, as: [NotePageSummary].self)?.map(\.id), ["a", "b"])

        // 本机的改动（删除）也写回。
        vm.onPagesTrashed(["b"])
        cache.waitForWrites()
        XCTAssertEqual(cache.read(.lists, PersistentCache.pagesKey, as: [NotePageSummary].self)?.map(\.id), ["a"])
    }

    @MainActor
    func testWorkspacePagesOfAnotherIdentityAreNeverShown() async {
        let seeded = makeTestDataCache(root, CacheTestIdentity("fp-a"))
        seeded.store(.lists, PersistentCache.pagesKey, [NotePageSummary(id: "old", title: "Not yours", icon: nil, createdAt: "")], token: seeded.token())
        seeded.waitForWrites()

        let cache = makeTestDataCache(root, CacheTestIdentity("fp-b"))
        let backend = NotesTestBackend()
        let hold = NoteDeferred<Bool>()
        backend.holds["notes"] = hold
        let vm = NotesViewModel(backend: backend, prefs: MemoryNotesPrefs(), dataCache: cache)
        vm.preloadList()
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertFalse(vm.state.loaded)
        XCTAssertTrue(vm.state.pages.isEmpty)
        _ = hold.complete(true)
        await waitForCache { vm.state.loaded }
        XCTAssertEqual(vm.state.pages.map(\.id), ["a", "b"])
    }
}
