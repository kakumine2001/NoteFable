import Foundation
import XCTest
@testable import NoteFableCore

// EagerUploads（加进输入栏就在后台上传）的规则，和 Android EagerUploadsTest、网页 eager-uploads.test.ts 一一对应。

/// 每个文件一次 prepareUploads（凭证按文件名和第几次编号），上传卡在各自的闸门上，直到测试放行。
@MainActor
private final class UploadBackend: ChatBackend {
    var prepared: [String] = []
    var discarded: [String] = []
    var active: Set<String> = []
    var peak = 0
    var gates: [String: ChatDeferred<Void>] = [:]
    var failures: [String: Error] = [:]
    var progress: [String: Int] = [:]
    private var counts: [String: Int] = [:]

    func gate(_ name: String) -> ChatDeferred<Void> {
        if let gate = gates[name] { return gate }
        let gate = ChatDeferred<Void>()
        gates[name] = gate
        return gate
    }

    func prepareUploads(_ files: [LocalFile]) async throws -> UploadPlan {
        let file = files[0]
        prepared.append(file.name)
        let n = (counts[file.name] ?? 0) + 1
        counts[file.name] = n
        return UploadPlan(uploads: [UploadSlot(path: "path/\(file.name)", ticket: "\(file.name)#\(n)")], mode: "local")
    }

    func uploadFile(slot: UploadSlot, mode: String, file: LocalFile, onProgress: @escaping @Sendable (Int) -> Void) async throws {
        active.insert(file.name)
        peak = max(peak, active.count)
        defer {
            active.remove(file.name)
            gates[file.name] = nil
        }
        if let percent = progress[file.name] { onProgress(percent) }
        try await gate(file.name).value()
        if let error = failures.removeValue(forKey: file.name) { throw error }
    }

    func discardUploads(_ tickets: [String]) async {
        discarded += tickets
    }

    func sessions() async throws -> [SessionSummary] { [] }
    func messages(sessionId: String) async throws -> [MessageDto] { [] }
    func models() async throws -> ModelsResponse { ModelsResponse(defaultModel: "a", models: []) }
    nonisolated func streamChat(_ request: ChatRequest) -> AsyncThrowingStream<ChatStreamEvent, Error> {
        AsyncThrowingStream { $0.finish() }
    }
    func generateImage(_ request: ChatRequest) async throws -> ImageResult { ImageResult() }
    nonisolated func absoluteUrl(_ path: String) -> String { path }
}

final class EagerUploadsTests: XCTestCase {
    private func file(_ name: String, _ type: String = "text/plain") -> LocalFile {
        LocalFile(uri: "content://\(name)", name: name, mimeType: type, size: 100)
    }

    @MainActor
    private final class Harness {
        let backend = UploadBackend()
        let clock = ChatTestClock()
        var now = 0
        var limits: [StorageLimitInfo] = []
        var changes = 0
        private(set) var uploads: EagerUploads!

        init(concurrency: Int = EAGER_UPLOAD_CONCURRENCY) {
            uploads = EagerUploads(
                backend: backend,
                concurrency: concurrency,
                now: { [unowned self] in now },
                onStorageLimit: { [unowned self] in limits.append($0) },
                onChange: { [unowned self] _ in changes += 1 }
            )
        }

        func runCurrent() async {
            await clock.runCurrent()
        }
    }

    @MainActor
    func testUploadsAtMostThreeFilesAtATimeAndStartsTheNextWhenOneFinishes() async {
        let h = Harness()
        let files = (1...5).map { file("f\($0)") }
        files.forEach { h.uploads.start($0) }
        await h.runCurrent()

        XCTAssertEqual(h.backend.prepared, ["f1", "f2", "f3"])
        XCTAssertEqual(h.backend.peak, 3)
        XCTAssertTrue(files.allSatisfy { h.uploads.state($0.uri) == .uploading(progress: nil) })

        h.backend.gate("f2").complete()
        await h.runCurrent()
        XCTAssertEqual(h.uploads.state("content://f2")?.ticket, "f2#1")
        XCTAssertEqual(h.backend.prepared, ["f1", "f2", "f3", "f4"])

        ["f1", "f3", "f4", "f5"].forEach { h.backend.gate($0).complete() }
        await h.runCurrent()
        XCTAssertEqual(h.backend.peak, 3)
        XCTAssertEqual(h.uploads.freshTickets(files.map(\.uri)), files.map { "\($0.name)#1" })
    }

    @MainActor
    func testStartingAFileThatAlreadyHasAStateDoesNothing() async {
        let h = Harness()
        let notes = file("notes")
        h.uploads.start(notes)
        h.uploads.start(notes)
        h.backend.gate("notes").complete()
        await h.runCurrent()
        h.uploads.start(notes)
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["notes"])
    }

    @MainActor
    func testReportsProgressWhileUploading() async {
        let h = Harness()
        h.backend.progress["big"] = 42
        h.uploads.start(file("big"))
        await h.runCurrent()
        XCTAssertEqual(h.uploads.state("content://big"), .uploading(progress: 42))
        XCTAssertEqual(h.uploads.states["content://big"], .uploading(progress: 42))
        h.backend.gate("big").complete()
        await h.runCurrent()
        XCTAssertTrue(h.uploads.state("content://big")?.isReady == true)
    }

    @MainActor
    func testRemovingAnUploadingFileCancelsItAndDeletesItsTicket() async {
        let h = Harness()
        h.uploads.start(file("a"))
        await h.runCurrent()
        XCTAssertEqual(h.backend.active, ["a"])

        h.uploads.remove("content://a")
        await h.runCurrent()
        XCTAssertTrue(h.backend.active.isEmpty)
        XCTAssertNil(h.uploads.state("content://a"))
        XCTAssertEqual(h.backend.discarded, ["a#1"])
        XCTAssertTrue(h.uploads.states.isEmpty)
    }

    @MainActor
    func testRemovingAQueuedFileNeverAsksForATicketAndTheNextOneTakesItsPlace() async {
        let h = Harness(concurrency: 1)
        h.uploads.start(file("a"))
        h.uploads.start(file("b"))
        h.uploads.start(file("c"))
        await h.runCurrent()
        h.uploads.remove("content://b")
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["a", "c"])
        h.backend.gate("c").complete()
        await h.runCurrent()
        XCTAssertTrue(h.backend.discarded.isEmpty)
    }

    @MainActor
    func testRemovingAFileRightAfterAddingItGivesItsSlotBack() async {
        let h = Harness(concurrency: 1)
        h.uploads.start(file("a"))
        h.uploads.remove("content://a")
        h.uploads.start(file("b"))
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["b"])
    }

    @MainActor
    func testRemovingAReadyFileDeletesItsTemporaryUploadInTheBackground() async {
        let h = Harness()
        h.uploads.start(file("a"))
        h.backend.gate("a").complete()
        await h.runCurrent()
        h.uploads.remove("content://a")
        await h.runCurrent()
        XCTAssertEqual(h.backend.discarded, ["a#1"])
    }

    @MainActor
    func testAFailedFileCanBeRetriedOnItsOwn() async {
        let h = Harness()
        h.uploads.start(file("a"))
        h.uploads.start(file("b"))
        h.backend.failures["a"] = ChatTestError("offline")
        h.backend.gate("a").complete()
        h.backend.gate("b").complete()
        await h.runCurrent()

        XCTAssertEqual(h.uploads.state("content://a"), .failed(storageLimit: nil))
        XCTAssertEqual(h.backend.discarded, ["a#1"])
        XCTAssertNil(h.uploads.freshTickets(["content://a", "content://b"]))

        h.uploads.retry("content://a")
        XCTAssertEqual(h.uploads.state("content://a"), .uploading(progress: nil))
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["a", "b", "a"])
        XCTAssertEqual(h.uploads.freshTickets(["content://a", "content://b"]), ["a#2", "b#1"])
        // 重试只对失败的附件有效。
        h.uploads.retry("content://b")
        XCTAssertTrue(h.uploads.state("content://b")?.isReady == true)
    }

    @MainActor
    func testAStorageRefusalMarksTheFileAndReportsTheLimit() async {
        let h = Harness()
        h.backend.failures["big"] = ApiException(
            status: 413, message: "Storage is full.", code: ApiException.STORAGE_LIMIT_CODE, tier: "member", used: 10, limit: 10
        )
        h.uploads.start(file("big"))
        h.backend.gate("big").complete()
        await h.runCurrent()

        let info = StorageLimitInfo(tier: "member", used: 10, limit: 10)
        XCTAssertEqual(h.uploads.state("content://big"), .failed(storageLimit: info))
        XCTAssertEqual(h.limits, [info])
    }

    @MainActor
    func testSyncStartsEligibleFilesSkipsTheRestAndDropsFilesThatLeftTheComposer() async {
        let h = Harness()
        let notes = file("notes")
        let photo = file("photo", "image/png")
        h.uploads.sync([notes, photo]) { !$0.isImage }
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["notes"])
        XCTAssertNil(h.uploads.state(photo.uri))

        // 换成能读图的模型：图片开始上传。
        h.uploads.sync([notes, photo]) { _ in true }
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["notes", "photo"])

        h.uploads.sync([photo]) { _ in true }
        await h.runCurrent()
        XCTAssertNil(h.uploads.state(notes.uri))
        XCTAssertEqual(h.backend.discarded, ["notes#1"])
    }

    @MainActor
    func testPrepareSendReUploadsTicketsCloseToExpiryAndReturnsThemInOrder() async {
        let h = Harness()
        let a = file("a")
        let b = file("b")
        h.uploads.start(a)
        h.backend.gate("a").complete()
        await h.runCurrent()
        h.now = 10 * 60 * 1000
        h.uploads.start(b)
        h.backend.gate("b").complete()
        await h.runCurrent()

        h.now = EAGER_UPLOAD_MAX_AGE_MS + 1
        // a 放了 45 分钟以上，b 还新鲜。
        XCTAssertNil(h.uploads.freshTickets([a.uri, b.uri]))
        let result = ChatTestBox<[String]?>(nil)
        let done = ChatTestBox(false)
        Task { @MainActor in
            result.value = await h.uploads.prepareSend([a.uri, b.uri])
            done.value = true
        }
        await h.runCurrent()
        XCTAssertEqual(h.uploads.state(a.uri), .uploading(progress: nil))
        XCTAssertFalse(done.value)
        h.backend.gate("a").complete()
        await h.runCurrent()

        XCTAssertTrue(done.value)
        XCTAssertEqual(result.value, ["a#2", "b#1"])
        XCTAssertEqual(h.backend.discarded, ["a#1"])
    }

    @MainActor
    func testPrepareSendGivesUpWhenAFileFailsOrIsRemovedWhileWaiting() async {
        let h = Harness()
        let a = file("a")
        h.uploads.start(a)
        await h.runCurrent()
        let failed = ChatTestBox<[String]?>(["unset"])
        Task { @MainActor in failed.value = await h.uploads.prepareSend([a.uri]) }
        await h.runCurrent()
        h.backend.failures["a"] = ChatTestError("offline")
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertNil(failed.value)
        // 已经失败的附件不用等。
        let again = await h.uploads.prepareSend([a.uri])
        XCTAssertNil(again)

        h.uploads.retry(a.uri)
        await h.runCurrent()
        let removed = ChatTestBox<[String]?>(["unset"])
        Task { @MainActor in removed.value = await h.uploads.prepareSend([a.uri]) }
        await h.runCurrent()
        h.uploads.remove(a.uri)
        await h.runCurrent()
        XCTAssertNil(removed.value)
    }

    @MainActor
    func testPrepareSendWithAFailedFileLeavesExpiringTicketsAlone() async {
        let h = Harness()
        let a = file("a")
        let b = file("b")
        h.uploads.start(a)
        h.uploads.start(b)
        h.backend.failures["b"] = ChatTestError("offline")
        h.backend.gate("a").complete()
        h.backend.gate("b").complete()
        await h.runCurrent()
        h.now = EAGER_UPLOAD_MAX_AGE_MS + 1

        let result = await h.uploads.prepareSend([a.uri, b.uri])
        XCTAssertNil(result)
        await h.runCurrent()
        // a 的凭证没被删也没排进队列（排了也没人启动），界面上仍是传好的。
        XCTAssertEqual(h.uploads.state(a.uri)?.isReady, true)
        XCTAssertEqual(h.backend.prepared, ["a", "b"])
        // 只删了失败那次 b 自己的凭证，a 的没动。
        XCTAssertFalse(h.backend.discarded.contains("a#1"))
    }

    @MainActor
    func testACancelledPrepareSendStopsWaiting() async {
        let h = Harness()
        let a = file("a")
        h.uploads.start(a)
        await h.runCurrent()
        let result = ChatTestBox<[String]?>(["unset"])
        let task = Task { @MainActor in result.value = await h.uploads.prepareSend([a.uri]) }
        await h.runCurrent()
        task.cancel()
        await h.runCurrent()
        XCTAssertNil(result.value)
        // 上传本身不受影响。
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertEqual(h.uploads.freshTickets([a.uri]), ["a#1"])
    }

    @MainActor
    func testDetachHandsTicketsToTheSendAndAFilePutBackAfterARefusalUploadsAgain() async {
        let h = Harness()
        let a = file("a")
        h.uploads.start(a)
        h.backend.gate("a").complete()
        await h.runCurrent()

        XCTAssertEqual(h.uploads.detach([a.uri]), ["a#1"])
        XCTAssertNil(h.uploads.state(a.uri))
        // 发送清空输入栏：凭证归这次发送，不删。
        h.uploads.sync([]) { _ in true }
        await h.runCurrent()
        XCTAssertTrue(h.backend.discarded.isEmpty)

        // 被上限拒绝放回输入栏：服务端已经删了那份上传，重新传一份。
        h.uploads.sync([a]) { _ in true }
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertEqual(h.uploads.freshTickets([a.uri]), ["a#2"])
    }

    @MainActor
    func testDisposeCancelsUploadsAndDeletesFinishedOnesAndTheManagerStaysUsable() async {
        let h = Harness()
        h.uploads.start(file("done"))
        h.backend.gate("done").complete()
        await h.runCurrent()
        h.uploads.start(file("busy"))
        await h.runCurrent()

        h.uploads.dispose()
        await h.runCurrent()
        XCTAssertTrue(h.uploads.states.isEmpty)
        XCTAssertTrue(h.backend.active.isEmpty)
        XCTAssertEqual(Set(h.backend.discarded), ["done#1", "busy#1"])

        h.uploads.start(file("next"))
        h.backend.gate("next").complete()
        await h.runCurrent()
        XCTAssertTrue(h.uploads.state("content://next")?.isReady == true)
    }

    @MainActor
    func testSessionRecheckPausesTheWaitingFileWhenAnotherFinishes() async {
        let h = Harness(concurrency: 1)
        h.uploads.start(file("a"))
        h.uploads.start(file("b"))
        await h.runCurrent()
        h.uploads.setPaused(true)
        h.backend.gate("a").complete()
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["a"])
        h.uploads.setPaused(false)
        await h.runCurrent()
        XCTAssertEqual(h.backend.prepared, ["a", "b"])
        h.backend.gate("b").complete()
        await h.runCurrent()
    }

    @MainActor
    func testRecheckDuringFirstRequestCannotPassAnOldFileToANewIdentity() async {
        let backend = UploadBackend()
        let clock = ChatTestClock()
        let first = ChatDeferred<Void>()
        let uploads = EagerUploads(backend: backend, beforeUpload: { _ = try? await first.value() })
        uploads.start(file("a"))
        await clock.runCurrent()
        uploads.setPaused(true)
        first.complete()
        await clock.runCurrent()
        XCTAssertTrue(backend.prepared.isEmpty)
        uploads.dispose()
        uploads.setPaused(false)
        await clock.runCurrent()
        XCTAssertTrue(backend.prepared.isEmpty)
    }

    @MainActor
    func testWaitsForTheIdentityRequestBeforeAskingForTickets() async {
        let backend = UploadBackend()
        let clock = ChatTestClock()
        let ready = ChatDeferred<Void>()
        let uploads = EagerUploads(backend: backend, beforeUpload: { _ = try? await ready.value() })
        uploads.start(file("a"))
        await clock.runCurrent()
        XCTAssertTrue(backend.prepared.isEmpty)
        ready.complete()
        await clock.runCurrent()
        XCTAssertEqual(backend.prepared, ["a"])
    }
}
