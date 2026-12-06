import Foundation
import XCTest
@testable import NoteFableCore

final class ChatPrefetchPolicyTests: XCTestCase {
    private func session(
        _ id: String,
        pinned: Bool = false,
        position: Int = 0,
        projectId: String? = nil,
        updatedAt: String = "2026-12-01T00:00:00Z"
    ) -> SessionSummary {
        SessionSummary(id: id, title: id, pinned: pinned, position: position, projectId: projectId, updatedAt: updatedAt)
    }

    func testOrdersSessionsLikeSidebarPinnedFirstThenPositionThenRecency() {
        let list = [
            session("old", updatedAt: "2026-12-01T01:00:00Z"),
            session("newest", updatedAt: "2026-12-03T01:00:00Z"),
            session("pinned-late", pinned: true, position: 1, updatedAt: "2026-12-04T01:00:00Z"),
            session("pinned-first", pinned: true, position: 0, updatedAt: "2026-12-01T01:00:00Z"),
            session("mid", updatedAt: "2026-12-02T01:00:00Z"),
        ]
        XCTAssertEqual(
            ChatPrefetchPolicy.orderSessions(list).map(\.id),
            ["pinned-first", "pinned-late", "newest", "mid", "old"]
        )
    }

    func testMatchesSidebarVisibleChatListPinnedRowsThenLooseRowsExcludingKnownProjects() {
        let knownProjects: Set<String> = ["proj-a"]
        let list = [
            session("in-proj-1", projectId: "proj-a", updatedAt: "2026-12-09T00:00:00Z"),
            session("in-proj-2", projectId: "proj-a", updatedAt: "2026-12-08T00:00:00Z"),
            session("pinned-in-proj", pinned: true, projectId: "proj-a", updatedAt: "2026-12-01T00:00:00Z"),
            session("loose-1", updatedAt: "2026-12-05T00:00:00Z"),
            session("orphan-proj", projectId: "deleted-proj", updatedAt: "2026-12-04T00:00:00Z"),
            session("loose-2", updatedAt: "2026-12-03T00:00:00Z"),
        ]

        XCTAssertFalse(ChatPrefetchPolicy.isSidebarVisibleSession(list[0], knownProjectIds: knownProjects))
        XCTAssertTrue(ChatPrefetchPolicy.isSidebarVisibleSession(list[2], knownProjectIds: knownProjects))
        XCTAssertTrue(ChatPrefetchPolicy.isSidebarVisibleSession(list[4], knownProjectIds: knownProjects))
        XCTAssertFalse(ChatPrefetchPolicy.isSidebarVisibleSession(list[4], knownProjectIds: nil))

        XCTAssertEqual(
            ChatPrefetchPolicy.selectIdlePrefetchIds(
                sessions: list, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: [],
                knownProjectIds: knownProjects
            ),
            ["pinned-in-proj", "loose-1", "orphan-proj"]
        )
        XCTAssertEqual(
            ChatPrefetchPolicy.selectIdlePrefetchIds(
                sessions: list, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: [],
                knownProjectIds: nil
            ),
            ["pinned-in-proj", "loose-1", "loose-2"]
        )
    }

    func testSelectsOnlyFromTopThreeDeduplicatedSessionsAndSkipsCachedActiveBusyAndInflight() {
        let list = [
            session("s1", updatedAt: "2026-12-05T00:00:00Z"),
            session("s1", updatedAt: "2026-12-05T00:00:00Z"),
            session("s2", updatedAt: "2026-12-04T00:00:00Z"),
            session("s3", updatedAt: "2026-12-03T00:00:00Z"),
            session("s4", updatedAt: "2026-12-02T00:00:00Z"),
        ]

        XCTAssertEqual(
            ChatPrefetchPolicy.selectIdlePrefetchIds(
                sessions: list, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: []
            ),
            ["s1", "s2", "s3"]
        )

        // s1 cached, s3 active -> only s2; s4 is outside the top-3 window.
        XCTAssertEqual(
            ChatPrefetchPolicy.selectIdlePrefetchIds(
                sessions: list, activeSessionId: "s3", cachedSessionIds: ["s1"], busySessionIds: [], inflightSessionIds: []
            ),
            ["s2"]
        )

        // s1 busy, s2 inflight -> only s3.
        XCTAssertEqual(
            ChatPrefetchPolicy.selectIdlePrefetchIds(
                sessions: list, activeSessionId: nil, cachedSessionIds: [], busySessionIds: ["s1"], inflightSessionIds: ["s2"]
            ),
            ["s3"]
        )
    }

    func testStartGuardChecksListMembershipAndEligibilityFlags() {
        let inList: Set<String> = ["s1", "s2"]
        XCTAssertTrue(ChatPrefetchPolicy.canStartPrefetch(sessionId: "s1", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "missing", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "s1", sessionIdsInList: inList, activeSessionId: "s1", cachedSessionIds: [], busySessionIds: [], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "s1", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: ["s1"], busySessionIds: [], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "s1", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: [], busySessionIds: ["s1"], inflightSessionIds: []))
        XCTAssertFalse(ChatPrefetchPolicy.canStartPrefetch(sessionId: "s1", sessionIdsInList: inList, activeSessionId: nil, cachedSessionIds: [], busySessionIds: [], inflightSessionIds: ["s1"]))
    }

    func testWriteGuardRequiresMatchingEpochSessionInListNoCacheNotBusyAndNotActive() {
        let inList: Set<String> = ["s1", "s2"]
        XCTAssertTrue(
            ChatPrefetchPolicy.canCommitPrefetch(
                sessionId: "s1", startedEpoch: 1, currentEpoch: 1, sessionIdsInList: inList,
                activeSessionId: nil, hasCacheEntry: false, isBusy: false
            )
        )
        XCTAssertFalse(ChatPrefetchPolicy.canCommitPrefetch(sessionId: "s1", startedEpoch: 1, currentEpoch: 2, sessionIdsInList: inList, activeSessionId: nil, hasCacheEntry: false, isBusy: false))
        XCTAssertFalse(ChatPrefetchPolicy.canCommitPrefetch(sessionId: "s1", startedEpoch: 1, currentEpoch: 1, sessionIdsInList: ["s2"], activeSessionId: nil, hasCacheEntry: false, isBusy: false))
        XCTAssertFalse(ChatPrefetchPolicy.canCommitPrefetch(sessionId: "s1", startedEpoch: 1, currentEpoch: 1, sessionIdsInList: inList, activeSessionId: nil, hasCacheEntry: true, isBusy: false))
        XCTAssertFalse(ChatPrefetchPolicy.canCommitPrefetch(sessionId: "s1", startedEpoch: 1, currentEpoch: 1, sessionIdsInList: inList, activeSessionId: nil, hasCacheEntry: false, isBusy: true))
        XCTAssertFalse(ChatPrefetchPolicy.canCommitPrefetch(sessionId: "s1", startedEpoch: 1, currentEpoch: 1, sessionIdsInList: inList, activeSessionId: "s1", hasCacheEntry: false, isBusy: false))
    }

    func testNetworkPolicyAllowsPrefetchOnlyWhenOnlineAndNotConstrained() {
        XCTAssertTrue(ChatPrefetchPolicy.allowsNetwork(online: true, constrained: false))
        XCTAssertFalse(ChatPrefetchPolicy.allowsNetwork(online: false, constrained: false))
        XCTAssertFalse(ChatPrefetchPolicy.allowsNetwork(online: true, constrained: true))
        XCTAssertFalse(ChatPrefetchPolicy.allowsNetwork(online: false, constrained: true))
    }
}

final class ChatViewModelPrefetchTests: XCTestCase {
    private func session(_ id: String, updatedAt: String) -> SessionSummary {
        SessionSummary(id: id, title: id, updatedAt: updatedAt)
    }

    @MainActor
    private func makeVM(
        backend: ChatFakeBackend,
        clock: ChatTestClock,
        allowPrefetch: @escaping @MainActor () -> Bool = { true },
        prefetchDelayMs: UInt64 = 400
    ) -> ChatViewModel {
        ChatViewModel(
            backend: backend,
            settings: ChatMemorySettings(),
            flushIntervalMs: 10,
            sleep: { try await clock.sleep($0) },
            now: { clock.nowMs },
            allowPrefetch: allowPrefetch,
            prefetchDelayMs: prefetchDelayMs
        )
    }

    @MainActor
    func testIdlePrefetchLoadsTopThreeOneAtATimeSilentlyWithoutTouchingScreen() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in
            [
                self.session("s1", updatedAt: "2026-12-04T00:00:00Z"),
                self.session("s2", updatedAt: "2026-12-03T00:00:00Z"),
                self.session("s3", updatedAt: "2026-12-02T00:00:00Z"),
                self.session("s4", updatedAt: "2026-12-01T00:00:00Z"),
            ]
        }
        let gates: [String: ChatDeferred<[MessageDto]>] = [
            "s1": ChatDeferred(),
            "s2": ChatDeferred(),
            "s3": ChatDeferred(),
        ]
        backend.messagesHandler = { id in
            if let gate = gates[id] { return try await gate.value() }
            return []
        }

        let vm = makeVM(backend: backend, clock: clock, prefetchDelayMs: 400)
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, [])

        await clock.advance(by: 400)
        // Strictly sequential: only s1 starts until it finishes.
        XCTAssertEqual(backend.messageCalls, ["s1"])
        XCTAssertNil(vm.state.activeSessionId)
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertFalse(vm.state.messagesFailed)
        XCTAssertNil(vm.state.notice)

        gates["s1"]?.complete([chatDto("m1", "USER", "hello 1")])
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, ["s1", "s2"])

        // s2 is empty; s3 fails silently.
        gates["s2"]?.complete([])
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, ["s1", "s2", "s3"])

        gates["s3"]?.fail(ChatTestError("offline"))
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.messageCalls, ["s1", "s2", "s3"])
        XCTAssertNil(vm.state.activeSessionId)
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertFalse(vm.state.messagesFailed)
        XCTAssertNil(vm.state.notice)

        // Opening s1 shows cached message immediately without loading spinner.
        let openGate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await openGate.value() }
        vm.openSession("s1")
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.messages.map(\.content), ["hello 1"])
        openGate.complete([chatDto("m1", "USER", "hello 1")])
        await clock.advanceUntilIdle()

        // Opening s2 (cached empty array) ALSO counts as a cache hit without loading spinner.
        let emptyRefreshGate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await emptyRefreshGate.value() }
        vm.openSession("s2")
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertTrue(vm.state.messages.isEmpty)
        emptyRefreshGate.complete([])
        await clock.advanceUntilIdle()

        // Opening s3 (prefetch failed silently, not cached) shows normal loading state.
        let s3Gate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await s3Gate.value() }
        vm.openSession("s3")
        XCTAssertTrue(vm.state.messagesLoading)
        s3Gate.complete([chatDto("m3", "USER", "loaded 3")])
        await clock.advanceUntilIdle()
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.messages.map(\.content), ["loaded 3"])
    }

    @MainActor
    func testEmptyCachedConversationIsHitOnOpenSessionWhileOpenSessionAtWaitsForMissingRevealMessage() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in [self.session("empty", updatedAt: "2026-12-04T00:00:00Z")] }
        backend.messagesHandler = { _ in [] }

        let vm = makeVM(backend: backend, clock: clock, prefetchDelayMs: 100)
        await clock.advanceUntilIdle()

        // Normal open hits empty cache immediately.
        let refreshGate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await refreshGate.value() }
        vm.openSession("empty")
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertTrue(vm.state.messages.isEmpty)
        refreshGate.complete([])
        await clock.advanceUntilIdle()

        // Reveal targeting a message missing from the empty cache MUST wait (messagesLoading = true).
        let revealGate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await revealGate.value() }
        vm.openSessionAt("empty", messageId: "m-remote")
        XCTAssertTrue(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.reveal?.messageId, "m-remote")
        revealGate.complete([chatDto("m-remote", "USER", "from another device")])
        await clock.advanceUntilIdle()
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.messages.map(\.id), ["m-remote"])
    }

    @MainActor
    func testOpeningWhilePrefetchIsInFlightAdoptsRequestForLoaded404AndSwitchAway() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in
            [
                self.session("s1", updatedAt: "2026-12-04T00:00:00Z"),
                self.session("s2", updatedAt: "2026-12-03T00:00:00Z"),
                self.session("s3", updatedAt: "2026-12-02T00:00:00Z"),
            ]
        }
        var gates: [String: ChatDeferred<[MessageDto]>] = [
            "s1": ChatDeferred(),
            "s2": ChatDeferred(),
            "s3": ChatDeferred(),
        ]
        backend.messagesHandler = { id in
            guard let gate = gates[id] else { return [] }
            return try await gate.value()
        }

        let vm = makeVM(backend: backend, clock: clock, prefetchDelayMs: 100)
        await clock.advance(by: 100)
        XCTAssertEqual(backend.messageCalls, ["s1"])

        // Open s1 while prefetch is in flight: adopts it without issuing a 2nd request.
        vm.openSession("s1")
        await clock.runCurrent()
        XCTAssertTrue(vm.state.messagesLoading)
        XCTAssertEqual(backend.messageCalls, ["s1"])

        gates["s1"]?.complete([chatDto("m1", "USER", "adopted")])
        await clock.runCurrent()
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.messages.map(\.content), ["adopted"])

        // s2 prefetch starts next; open s2 and return 404 -> unbinds to new chat with LoadFailed notice.
        XCTAssertEqual(backend.messageCalls, ["s1", "s2"])
        vm.openSession("s2")
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, ["s1", "s2"])
        gates["s2"]?.fail(ApiException(status: 404, message: "Session not found."))
        await clock.runCurrent()
        XCTAssertNil(vm.state.activeSessionId)
        XCTAssertEqual(vm.state.notice, .loadFailed)

        // s3 prefetch starts next; open s3, switch back to s1 -> s3 prefetch is NOT cancelled and populates s3 cache.
        XCTAssertEqual(backend.messageCalls, ["s1", "s2", "s3"])
        vm.openSession("s3")
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, ["s1", "s2", "s3"])

        gates["s1"] = ChatDeferred()
        vm.openSession("s1")
        await clock.runCurrent()
        gates["s3"]?.complete([chatDto("m3", "USER", "bg3")])
        gates["s1"]?.complete([chatDto("m1", "USER", "adopted")])
        await clock.advanceUntilIdle()

        let s3Refresh = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await s3Refresh.value() }
        vm.openSession("s3")
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.messages.map(\.content), ["bg3"])
        s3Refresh.complete([chatDto("m3", "USER", "bg3")])
        await clock.advanceUntilIdle()
    }

    @MainActor
    func testAdoptingFailingInFlightPrefetchShowsRetryState() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in [self.session("s1", updatedAt: "2026-12-04T00:00:00Z")] }
        let gate = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await gate.value() }

        let vm = makeVM(backend: backend, clock: clock, prefetchDelayMs: 100)
        await clock.advance(by: 100)
        XCTAssertEqual(backend.messageCalls, ["s1"])

        vm.openSession("s1")
        await clock.runCurrent()
        XCTAssertEqual(backend.messageCalls, ["s1"])

        gate.fail(ChatTestError("boom"))
        await clock.advanceUntilIdle()
        XCTAssertFalse(vm.state.messagesLoading)
        XCTAssertTrue(vm.state.messagesFailed)
    }

    @MainActor
    func testIdlePrefetchExcludesUnpinnedInProjectConversationsAndPrefetchesVisibleSidebarTopThree() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in
            [
                SessionSummary(id: "proj-chat", title: "In project", projectId: "proj-1", updatedAt: "2026-12-09T00:00:00Z"),
                SessionSummary(id: "pinned-proj", title: "Pinned in project", pinned: true, projectId: "proj-1", updatedAt: "2026-12-01T00:00:00Z"),
                SessionSummary(id: "loose-1", title: "Loose 1", updatedAt: "2026-12-05T00:00:00Z"),
                SessionSummary(id: "orphan", title: "Orphan", projectId: "removed-proj", updatedAt: "2026-12-04T00:00:00Z"),
                SessionSummary(id: "loose-2", title: "Loose 2", updatedAt: "2026-12-03T00:00:00Z"),
            ]
        }
        backend.messagesHandler = { id in [chatDto("m-\(id)", "USER", id)] }

        let vm = makeVM(backend: backend, clock: clock, prefetchDelayMs: 100)
        vm.knownProjectIds = { ["proj-1"] }
        await clock.advanceUntilIdle()

        XCTAssertEqual(backend.messageCalls, ["pinned-proj", "loose-1", "orphan"])
    }

    @MainActor
    func testOnPrefetchEnvironmentChangedReschedulesAfterInitialNetworkPathArrivesAndStillFailsClosed() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        backend.sessionsHandler = { _ in [self.session("s1", updatedAt: "2026-12-04T00:00:00Z")] }
        backend.messagesHandler = { id in [chatDto("m-\(id)", "USER", id)] }
        var allowed = false

        let vm = makeVM(backend: backend, clock: clock, allowPrefetch: { allowed }, prefetchDelayMs: 100)
        await clock.advanceUntilIdle()
        // Sessions arrived before first network path report: nothing fetched.
        XCTAssertEqual(backend.messageCalls, [])

        // First path arrives as offline / Low Data Mode (still disallowed): fails closed.
        vm.onPrefetchEnvironmentChanged()
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.messageCalls, [])

        // First path arrives as online and unconstrained: schedules idle prefetch once.
        allowed = true
        vm.onPrefetchEnvironmentChanged()
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.messageCalls, ["s1"])
    }

    @MainActor
    func testSkipsPrefetchWhenNetworkDisallowsAndCancelsInFlightOnIdentityChange() async {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: ModelsResponse(defaultModel: "a"))
        var currentSessions = [session("s1", updatedAt: "2026-12-04T00:00:00Z")]
        backend.sessionsHandler = { _ in currentSessions }
        var allowed = false
        let gate1 = ChatDeferred<[MessageDto]>()
        let gate2 = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { id in
            if id == "s1" { return try await gate1.value() }
            return try await gate2.value()
        }

        let vm = makeVM(backend: backend, clock: clock, allowPrefetch: { allowed }, prefetchDelayMs: 100)
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.messageCalls, [])

        // Allow network and refresh -> starts s1 prefetch.
        allowed = true
        vm.refreshSessions()
        await clock.advance(by: 100)
        XCTAssertEqual(backend.messageCalls, ["s1"])

        // Identity changes before s1 completes -> old prefetch is cancelled and stale result cannot cache.
        currentSessions = [session("s2", updatedAt: "2026-12-05T00:00:00Z")]
        vm.onIdentityChanged()
        gate1.complete([chatDto("stale", "USER", "old account")])
        await clock.advance(by: 100)
        XCTAssertEqual(backend.messageCalls, ["s1", "s2"])

        gate2.complete([chatDto("new-m", "USER", "new account")])
        await clock.advanceUntilIdle()

        let s1Probe = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await s1Probe.value() }
        vm.openSession("s1")
        XCTAssertTrue(vm.state.messagesLoading)
        XCTAssertTrue(vm.state.messages.isEmpty)
        s1Probe.complete([])
        await clock.advanceUntilIdle()
    }
}
