import Foundation
import XCTest
@testable import NoteFableCore

/// 重新生成、编辑、版本切换、分支，以及停止后与服务端对账（网页 page.tsx 的 rerunTurn / showVersion / branchChat / finishStoppedStream）。
/// Android `ChatTurnActionsTest` 的移植。
final class ChatTurnActionsTests: XCTestCase {
    @MainActor
    private func newBackend() -> ChatFakeBackend {
        let backend = ChatFakeBackend()
        backend.storedBySession = ["s1": [
            chatDto("u1", "USER", "question"),
            chatDto("a1", "ASSISTANT", "first answer"),
            chatDto("u2", "USER", "follow-up"),
            chatDto("a2", "ASSISTANT", "second answer"),
        ]]
        backend.sessionsHandler = { _ in [SessionSummary(id: "s1", title: "Chat")] }
        return backend
    }

    @MainActor
    private func openChat(_ backend: ChatFakeBackend, _ clock: ChatTestClock) async -> ChatViewModel {
        let vm = makeChatViewModel(backend, clock: clock)
        await clock.advanceUntilIdle()
        vm.openSession("s1")
        await clock.advanceUntilIdle()
        return vm
    }

    @MainActor
    private func contents(_ vm: ChatViewModel) -> [String] {
        vm.state.messages.map(\.content)
    }

    /// 服务端把最后一条换成新版本 a3。
    @MainActor
    private func storeNewVersion(_ backend: ChatFakeBackend, _ content: String, activity: String? = nil) {
        let kept = (backend.storedBySession?["s1"] ?? []).dropLast()
        backend.storedBySession?["s1"] = kept + [
            chatDto("a3", "ASSISTANT", content, activity: activity, versions: MessageVersions(index: 2, total: 2, prevId: "a2")),
        ]
    }

    @MainActor
    func testRegeneratingReplacesTheAnswerAndWhatFollowedAndAsksTheServerForANewVersion() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.regenerate("a1")
        // 这条回答和它后面的对话先从画面上拿掉，换成等待中的新回答。
        XCTAssertEqual(contents(vm), ["question", ""])
        XCTAssertTrue(vm.state.sending)
        backend.events.send(.started(sessionId: "s1"))
        backend.events.send(.delta(text: "better answer"))
        await clock.settle()
        XCTAssertEqual(backend.requests.count, 1)
        let request = backend.requests.first
        XCTAssertEqual(request?.regenerate, "a1")
        XCTAssertNil(request?.edit)
        XCTAssertEqual(request?.sessionId, "s1")

        backend.storedBySession?["s1"] = [
            chatDto("u1", "USER", "question"),
            chatDto("a3", "ASSISTANT", "better answer", versions: MessageVersions(index: 2, total: 2, prevId: "a1")),
        ]
        backend.events.close()
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["question", "better answer"])
        XCTAssertEqual(vm.state.messages.last?.versions, MessageVersions(index: 2, total: 2, prevId: "a1"))
        XCTAssertFalse(vm.state.sending)
    }

    @MainActor
    func testRegeneratedImageKeepsItsVersionNavigationAfterRefresh() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let image = GeneratedImageDto(id: "im", dataUrl: "/api/attachments/im/image")
        vm.regenerate("a1")
        backend.events.send(.done(ChatStreamDone(
            sessionId: "s1", userMessageId: "u1", assistantMessageId: "a3", versions: true, attachments: true, generatedImage: image
        )))
        var answer = chatDto("a3", "ASSISTANT", "", versions: MessageVersions(index: 2, total: 2, prevId: "a1"))
        answer.generatedImages = [image]
        backend.storedBySession?["s1"] = [chatDto("u1", "USER", "question"), answer]
        backend.events.close()
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.messages.last?.id, "a3")
        XCTAssertEqual(vm.state.messages.last?.versions?.prevId, "a1")
        XCTAssertEqual(vm.state.messages.last?.images.first?.dataUrl, backend.absoluteUrl(image.dataUrl))
    }

    @MainActor
    func testEditingSendsTheNewTextForThatMessageAndKeepsItsAttachmentsOnScreen() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        XCTAssertTrue(vm.editMessage("u2", text: "  rewritten  "))
        XCTAssertEqual(contents(vm), ["question", "first answer", "rewritten", ""])
        backend.events.send(.started(sessionId: "s1"))
        await clock.settle()
        XCTAssertEqual(backend.requests.count, 1)
        let request = backend.requests.first
        XCTAssertEqual(request?.edit, "u2")
        XCTAssertEqual(request?.message, "rewritten")
        XCTAssertNil(request?.regenerate)
        // 输入栏里的草稿不受影响。
        XCTAssertEqual(vm.draft, "")
        backend.events.close()
        await clock.advanceUntilIdle()
    }

    @MainActor
    func testOnlyAnswersCanBeRegeneratedAndOnlyOwnMessagesEdited() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.regenerate("u1")
        XCTAssertFalse(vm.editMessage("a1", text: "x"))
        XCTAssertFalse(vm.editMessage("u1", text: "   "))
        XCTAssertFalse(vm.editMessage("missing", text: "x"))
        vm.regenerate("missing")
        await clock.advanceUntilIdle()
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertEqual(vm.state.messages.count, 4)
    }

    @MainActor
    func testARegenerationRefusedBeforeItStartsPutsTheConversationBackAndSaysWhy() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        backend.streamError = ApiException(status: 429, message: "You’ve reached today’s limit.", code: "usage_limit", tier: "guest", kind: "chat")
        let vm = await openChat(backend, clock)
        vm.updateDraft("typing something else")

        vm.regenerate("a2")
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["question", "first answer", "follow-up", "second answer"])
        XCTAssertEqual(vm.state.notice, .failed(detail: "You’ve reached today’s limit."))
        XCTAssertEqual(vm.state.guestLimit, "chat")
        // 被拒的不是输入栏里的提问：草稿不动。
        XCTAssertEqual(vm.draft, "typing something else")
    }

    @MainActor
    func testStopAsksTheServerAndTheAnswerThenEndsLikeAFinishedOne() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        backend.stopAcknowledged = true
        let vm = await openChat(backend, clock)

        vm.regenerate("a2")
        backend.events.send(.started(sessionId: "s1"))
        backend.events.send(.delta(text: "half an"))
        await clock.settle()
        vm.stop()
        await clock.runCurrent()
        // 不取消请求：等服务端存好、自己结束流。这期间停止键不能再点。
        XCTAssertEqual(backend.stops, ["s1"])
        XCTAssertTrue(vm.state.sending)
        XCTAssertTrue(vm.state.stopping)
        vm.stop()
        await clock.runCurrent()
        XCTAssertEqual(backend.stops, ["s1"])

        storeNewVersion(backend, "half an")
        backend.events.close()
        await clock.runCurrent()
        XCTAssertNil(vm.state.characterOutcome)
        XCTAssertEqual(vm.state.activeReplyCharacterState(), .idle)
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.messages.last?.id, "a3")
        XCTAssertNil(vm.state.characterOutcome)
        XCTAssertFalse(vm.state.sending)
        XCTAssertFalse(vm.state.stopping)
    }

    @MainActor
    func testARegeneratedStreamThatEmitsFailureBeforeClosingFlashesErrorInsteadOfCompleted() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.regenerate("a2")
        backend.events.send(.started(sessionId: "s1"))
        backend.events.send(.delta(text: "Partial\n\nRequest failed: Upstream reset."))
        backend.events.send(chatActivity(#"{"type":"failure","id":"request-failure","offset":9,"detail":"Upstream reset."}"#))
        storeNewVersion(
            backend, "Partial\n\nRequest failed: Upstream reset.",
            activity: #"[{"id":"request-failure","kind":"failure","offset":9,"detail":"Upstream reset."}]"#
        )
        backend.events.close()
        await clock.runCurrent()
        await clock.advance(by: 100)

        XCTAssertEqual(vm.state.characterOutcome, .error)
        XCTAssertEqual(vm.state.activeReplyCharacterState(), .error)
        XCTAssertEqual(vm.state.messages.last?.content, "Partial\n\nRequest failed: Upstream reset.")

        await clock.advanceUntilIdle()
        XCTAssertNil(vm.state.characterOutcome)
    }

    @MainActor
    func testARejectedEditReopensTheEditorWithTheRewrittenText() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        backend.streamError = ChatTestError("offline")
        let vm = await openChat(backend, clock)

        vm.updateDraft("unrelated draft")
        vm.editMessage("u2", text: "rewritten")
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["question", "first answer", "follow-up", "second answer"])
        let first = vm.state.rejectedEdit
        XCTAssertEqual(first?.messageId, "u2")
        XCTAssertEqual(first?.text, "rewritten")
        XCTAssertEqual(vm.state.notice, .failed(detail: "offline"))

        // SwiftUI 可能把清空和再次拒绝合并成一次刷新，同样的文字也要能重新打开编辑框。
        vm.editMessage("u2", text: "rewritten")
        await clock.advanceUntilIdle()
        XCTAssertNotEqual(vm.state.rejectedEdit?.token, first?.token)
        XCTAssertEqual(vm.state.rejectedEdit?.messageId, "u2")
        XCTAssertEqual(vm.state.rejectedEdit?.text, "rewritten")
        XCTAssertEqual(vm.draft, "unrelated draft")
        vm.dismissRejectedEdit()
        XCTAssertNil(vm.state.rejectedEdit)
    }

    @MainActor
    func testAnEditIsDeclinedDuringVersionSwitchingAndLeavesTheComposerAlone() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        vm.updateDraft("unrelated draft")
        vm.showVersion("a0")
        XCTAssertFalse(vm.editMessage("u2", text: "keep typing"))
        XCTAssertFalse(vm.state.sending)
        await clock.advanceUntilIdle()
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertEqual(vm.draft, "unrelated draft")
    }

    @MainActor
    func testWhenTheServerCannotBeAskedToStopThePartialAnswerIsAdoptedOnceItShowsUp() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.regenerate("a2")
        backend.events.send(.started(sessionId: "s1"))
        backend.events.send(.delta(text: "half an"))
        await clock.settle()
        vm.stop()
        await clock.runCurrent()
        // 服务端还没存好，原来的回答（a2）还显示着：它不是新存下的回答，本机这半截留着。
        await clock.advance(by: 700)
        XCTAssertEqual(vm.state.messages.last?.content, "half an")
        XCTAssertEqual(vm.state.messages.last?.id.hasPrefix("local-"), true)

        storeNewVersion(backend, "half an")
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.messages.last?.id, "a3")
        XCTAssertEqual(vm.state.messages.last?.versions, MessageVersions(index: 2, total: 2, prevId: "a2"))
    }

    @MainActor
    func testStoppingARegenerationBeforeAnythingArrivesBringsTheOldAnswerBack() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.regenerate("a2")
        backend.events.send(.started(sessionId: "s1"))
        await clock.settle()
        vm.stop()
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["question", "first answer", "follow-up", "second answer"])
    }

    @MainActor
    func testShowingAnotherVersionReloadsTheConversationFromTheServer() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        backend.storedBySession?["s1"] = [
            chatDto("u1", "USER", "question"),
            chatDto("a0", "ASSISTANT", "older answer", versions: MessageVersions(index: 1, total: 2, nextId: "a1")),
        ]
        vm.showVersion("a0")
        XCTAssertTrue(vm.state.versionSwitching)
        vm.updateDraft("continue on the selected version")
        vm.send(vm.draft)
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertEqual(vm.draft, "continue on the selected version")
        XCTAssertEqual(contents(vm), ["question", "first answer", "follow-up", "second answer"])
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.shown, [["s1", "a0"]])
        XCTAssertFalse(vm.state.versionSwitching)
        XCTAssertEqual(contents(vm), ["question", "older answer"])

        backend.showError = ChatTestError("offline")
        vm.showVersion("a1")
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.notice, .failed(detail: ChatViewModel.VERSION_SWITCH_FAILED))
        XCTAssertFalse(vm.state.versionSwitching)
        XCTAssertEqual(contents(vm), ["question", "older answer"])
    }

    @MainActor
    func testABackgroundVersionSwitchStillFinishesWhenAnotherChatIsDeleted() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let history = ChatDeferred<[MessageDto]>()
        let other = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { id in
            if id == "s1" { return try await history.value() }
            return try await other.value()
        }
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.openSession("s2")
        await clock.runCurrent()
        vm.onSessionDeleted("unrelated")
        history.complete([chatDto("u1", "USER", "selected version")])
        await clock.runCurrent()
        XCTAssertTrue(vm.state.messagesLoading)
        other.complete([chatDto("u3", "USER", "other")])
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["other"])
        XCTAssertNil(vm.state.notice)
        vm.openSession("s1")
        XCTAssertEqual(contents(vm), ["selected version"])
        XCTAssertFalse(vm.state.versionSwitching)
        await clock.advanceUntilIdle()
    }

    @MainActor
    func testReturningToASwitchingChatCannotReplaceTheSelectedVersionWithAnOlderReload() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let switching = ChatDeferred<Void>()
        backend.showGate = switching
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.newChat()
        let stale = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await stale.value() }
        vm.openSession("s1")
        await clock.runCurrent()
        XCTAssertTrue(vm.state.versionSwitching)
        backend.messagesHandler = { _ in [chatDto("u1", "USER", "selected version")] }
        switching.complete()
        await clock.runCurrent()
        XCTAssertEqual(contents(vm), ["selected version"])
        stale.complete([chatDto("u1", "USER", "pre-switch version")])
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["selected version"])
        XCTAssertFalse(vm.state.messagesLoading)
    }

    @MainActor
    func testOlderVersionHistoryDoesNotCancelTheReopenedChatsNewerDeletionCheck() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let version = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await version.value() }
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.newChat()
        let fresh = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await fresh.value() }
        vm.openSession("s1")
        await clock.runCurrent()
        version.complete([chatDto("u1", "USER", "previous snapshot")])
        await clock.runCurrent()
        XCTAssertEqual(contents(vm), ["previous snapshot"])
        fresh.fail(ApiException(status: 404, message: "Gone"))
        await clock.advanceUntilIdle()
        XCTAssertNil(vm.state.activeSessionId)
        XCTAssertFalse(vm.state.versionSwitching)
        XCTAssertEqual(contents(vm), [])
    }

    @MainActor
    func testPreSwitchReloadThatFinishesDuringTheVersionReadCannotOverrideIt() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let switching = ChatDeferred<Void>()
        let old = ChatDeferred<[MessageDto]>()
        let selected = ChatDeferred<[MessageDto]>()
        backend.showGate = switching
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.newChat()
        backend.messagesHandler = { _ in try await old.value() }
        vm.openSession("s1")
        await clock.runCurrent()
        backend.messagesHandler = { _ in try await selected.value() }
        switching.complete()
        await clock.runCurrent()
        old.complete([chatDto("u1", "USER", "previous branch")])
        await clock.runCurrent()
        selected.complete([chatDto("u1", "USER", "selected branch")])
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["selected branch"])
        XCTAssertFalse(vm.state.versionSwitching)
    }

    @MainActor
    func testMoreThanOneReopenRemembersTheNewestAppliedHistoryWhileSwitching() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let version = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await version.value() }
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.newChat()
        backend.messagesHandler = { _ in [chatDto("u2", "USER", "newer question")] }
        vm.openSession("s1")
        await clock.runCurrent()
        XCTAssertEqual(contents(vm), ["newer question"])
        vm.newChat()
        let last = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await last.value() }
        vm.openSession("s1")
        await clock.runCurrent()
        version.complete([chatDto("u1", "USER", "older question")])
        await clock.runCurrent()
        XCTAssertEqual(contents(vm), ["newer question"])
        last.fail(ChatTestError("offline"))
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["newer question"])
    }

    @MainActor
    func testAReopenedMessageLinkWaitsForTheRequestThatCanFindItsTarget() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let version = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await version.value() }
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.newChat()
        let newer = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await newer.value() }
        vm.openSessionAt("s1", messageId: "a12")
        await clock.runCurrent()
        version.complete([chatDto("u1", "USER", "selected")])
        await clock.runCurrent()
        XCTAssertTrue(vm.state.messagesLoading)
        XCTAssertEqual(vm.state.reveal?.messageId, "a12")
        newer.complete([chatDto("u1", "USER", "question"), chatDto("a12", "ASSISTANT", "target")])
        await clock.advanceUntilIdle()
        XCTAssertEqual(contents(vm), ["question", "target"])
        XCTAssertFalse(vm.state.messagesLoading)
    }

    @MainActor
    func testSelectedVersionSurvivesAQuietReloadFailureButNotANewerSuccess() async {
        for online in [true, false] {
            let clock = ChatTestClock()
            let backend = newBackend()
            let vm = await openChat(backend, clock)
            let version = ChatDeferred<[MessageDto]>()
            backend.messagesHandler = { _ in try await version.value() }
            vm.showVersion("a0")
            await clock.runCurrent()
            vm.newChat()
            backend.messagesHandler = { _ in
                if !online { throw ChatTestError("offline") }
                return [chatDto("u1", "USER", "latest")]
            }
            vm.openSession("s1")
            await clock.runCurrent()
            version.complete([chatDto("u1", "USER", "selected")])
            await clock.advanceUntilIdle()
            XCTAssertEqual(contents(vm), [online ? "latest" : "selected"])
            XCTAssertFalse(vm.state.versionSwitching)
        }
    }

    @MainActor
    func testDeletingTheSourceOfABackgroundVersionSwitchReleasesItAndIgnoresLateHistory() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let old = ChatDeferred<Void>()
        let next = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { id in
            if id == "s1" {
                // 即使网络层忽略取消、返回删除前的历史，也不能重新填入缓存。
                try? await old.value()
                return [chatDto("u1", "USER", "deleted")]
            }
            return [chatDto("u3", "USER", "other")]
        }
        vm.showVersion("a0")
        await clock.runCurrent()
        vm.openSession("s2")
        await clock.runCurrent()
        XCTAssertFalse(vm.state.versionSwitching)
        XCTAssertEqual(contents(vm), ["other"])

        vm.onSessionDeleted("s1")
        backend.messagesHandler = { _ in try await next.value() }
        vm.showVersion("a3")
        XCTAssertTrue(vm.state.versionSwitching)
        old.complete()
        await clock.runCurrent()
        XCTAssertTrue(vm.state.versionSwitching)
        XCTAssertEqual(backend.shown, [["s1", "a0"], ["s2", "a3"]])
        next.fail(ChatTestError("offline"))
        await clock.advanceUntilIdle()
        XCTAssertFalse(vm.state.versionSwitching)
        XCTAssertEqual(vm.state.notice, .failed(detail: ChatViewModel.VERSION_SWITCH_FAILED))
        XCTAssertEqual(contents(vm), ["other"])

        backend.messagesHandler = { _ in [] }
        vm.openSession("s1")
        XCTAssertTrue(vm.state.messages.isEmpty)
        await clock.advanceUntilIdle()
    }

    @MainActor
    func testAMissingChatDuringAVersionSwitchCannotReturnFromCache() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)
        let old = ChatDeferred<[MessageDto]>()
        backend.messagesHandler = { _ in try await old.value() }
        vm.showVersion("a0")
        await clock.runCurrent()
        backend.messagesHandler = { _ in throw ApiException(status: 404, message: "Session not found") }
        vm.refreshActiveQuietly()
        await clock.runCurrent()
        XCTAssertNil(vm.state.activeSessionId)
        XCTAssertEqual(vm.state.notice, .loadFailed)
        old.complete([chatDto("u1", "USER", "deleted")])
        await clock.advanceUntilIdle()
        vm.openSession("s1")
        XCTAssertTrue(vm.state.messages.isEmpty)
        await clock.advanceUntilIdle()
    }

    @MainActor
    func testBranchingOpensTheNewChatAndListsItFirst() async {
        let clock = ChatTestClock()
        let backend = newBackend()
        let vm = await openChat(backend, clock)

        vm.branch("a1", title: "Branch · Chat")
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.branched, [["s1", "a1", "Branch · Chat"]])
        XCTAssertEqual(vm.state.activeSessionId, "s2")
        XCTAssertEqual(vm.state.sessions.first?.id, "s2")
    }
}
