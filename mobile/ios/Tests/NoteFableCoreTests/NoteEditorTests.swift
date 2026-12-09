import Foundation
#if canImport(CoreGraphics)
import CoreGraphics
#endif
import XCTest
@testable import NoteFableCore

/// 编辑器的 JS 桥（Android ui/NoteEditor.kt 的 NoteEmbedBridge）、拖动状态和笔记界面的文案规则。
final class NoteEditorTests: XCTestCase {
    /// 计时用的假 sleep：一直等到测试放行（[fire]），不真等。
    private final class Timer: @unchecked Sendable {
        let gate = NoteDeferred<Bool>()
        private let lock = NSLock()
        private var asked: [Duration] = []

        var requested: [Duration] { lock.withLock { asked } }

        func sleep(_ duration: Duration) async throws {
            lock.withLock { asked.append(duration) }
            if !(await gate.wait()) { throw CancellationError() }
        }

        func fire() { gate.complete(true) }
    }

    @MainActor
    private func makeBridge(_ timer: Timer = Timer(), messages: NotesTestBox<[EmbedMessage]>? = nil) -> NoteEmbedBridge {
        var next = 0
        return NoteEmbedBridge(
            currentLanguage: { "ja" },
            sleep: { try await timer.sleep($0) },
            makeRequestId: {
                next += 1
                return "r\(next)"
            },
            onMessage: { messages?.value.append($0) }
        )
    }

    // ---- 保存后再离开 ----

    @MainActor
    func testFlushAsksThePageToSaveAndReturnsItsAnswer() async {
        let editor = NotesTestEditor()
        let bridge = makeBridge()
        bridge.attach(editor)
        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":true}"#) }
        let saved = await bridge.flush()
        XCTAssertEqual(saved, FlushResult(true))
        XCTAssertEqual(editor.calls, ["flush:r1"])

        // 没保存成功但草稿留在 WebView 里：kept。
        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":false,"kept":true}"#) }
        let kept = await bridge.flush()
        XCTAssertEqual(kept, FlushResult(false, draftKept: true))

        // 冲突：不 ok 也没有 kept。
        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":false}"#) }
        let conflict = await bridge.flush()
        XCTAssertEqual(conflict, FlushResult(false))
    }

    @MainActor
    func testFlushWithoutAnEditorOrBeforeThePageMountedCountsAsSaved() async {
        let bridge = makeBridge()
        let none = await bridge.flush()
        XCTAssertEqual(none, FlushResult(true))

        let editor = NotesTestEditor()
        editor.mounted = false
        bridge.attach(editor)
        let unmounted = await bridge.flush()
        XCTAssertEqual(unmounted, FlushResult(true))
    }

    @MainActor
    func testAnAnswerForAnotherRequestDoesNotFinishTheFlushAndTheTimeoutFailsIt() async {
        let timer = Timer()
        let editor = NotesTestEditor()
        let bridge = makeBridge(timer)
        bridge.attach(editor)
        let result = Task { await bridge.flush() }
        await notesSettle()
        bridge.postMessage(#"{"type":"flushed","requestId":"other","ok":true}"#)
        await notesSettle()
        XCTAssertEqual(editor.calls, ["flush:r1"])

        // 15 秒没结果：算失败（留在笔记里）。
        timer.fire()
        let flushed = await result.value
        XCTAssertEqual(flushed, FlushResult(false))
        XCTAssertEqual(timer.requested, [.seconds(15)])

        // 迟到的回答没人等了，不出错。
        bridge.postMessage(#"{"type":"flushed","requestId":"r1","ok":true}"#)
    }

    @MainActor
    func testReleasingTheEditorFailsThePendingFlush() async {
        let editor = NotesTestEditor()
        let bridge = makeBridge()
        bridge.attach(editor)
        let result = Task { await bridge.flush() }
        await notesSettle()

        // 别的（旧的）WebView 销毁不影响现在这个。
        bridge.release(NotesTestEditor())
        XCTAssertTrue(bridge.editor === editor)

        bridge.release(editor)
        let flushed = await result.value
        XCTAssertEqual(flushed, FlushResult(false))
        XCTAssertNil(bridge.editor)
    }

    @MainActor
    func testAnEditorDestroyedWhileTheScriptRunsFailsTheFlush() async {
        let editor = NotesTestEditor()
        editor.flushGate = NoteDeferred<Bool>()
        let bridge = makeBridge()
        bridge.attach(editor)
        let result = Task { await bridge.flush() }
        await notesSettle()
        bridge.release(editor)
        editor.flushGate?.complete(false)
        let flushed = await result.value
        XCTAssertEqual(flushed, FlushResult(false))
    }

    // ---- 消息 ----

    @MainActor
    func testMessagesAreForwardedAndReadyPushesTheLanguage() async {
        let messages = NotesTestBox<[EmbedMessage]>([])
        let editor = NotesTestEditor()
        let bridge = makeBridge(messages: messages)
        bridge.attach(editor)
        bridge.postMessage(#"{"type":"ready","page":{"id":"p1","title":"Bio","icon":null}}"#)
        bridge.postMessage(#"{"type":"saveState","state":"saving"}"#)
        bridge.postMessage(#"{"type":"something-new"}"#)
        bridge.postMessage("not json")
        XCTAssertEqual(messages.value, [.ready(id: "p1", title: "Bio", icon: nil), .saveState(state: "saving")])
        XCTAssertEqual(editor.calls, ["lang:ja"])
    }

    @MainActor
    func testCallsReachTheAttachedEditor() async {
        let editor = NotesTestEditor()
        let bridge = makeBridge()
        // 还没有 WebView：什么都不做。
        bridge.openHistory()
        bridge.reveal("block-1")
        bridge.attach(editor)
        bridge.openHistory()
        bridge.pageUpdated(#"{"id":"p1"}"#)
        bridge.pushAppIcon(nil)
        bridge.pushAppIcon("character:piko")
        bridge.pushLanguage("zh-Hant")
        bridge.reveal("element_2")
        let switched = await bridge.openPage(id: "p2", reveal: "blk-1", model: "gpt-5", reasoning: "high")
        XCTAssertTrue(switched)
        bridge.close()
        bridge.pageTrashed(["p1", "p2"])
        bridge.pageTrashed([])
        bridge.refreshBacklinks()
        XCTAssertEqual(
            editor.calls,
            [
                "history", #"updated:{"id":"p1"}"#, "icon:null", "icon:character:piko",
                "lang:zh-Hant", "reveal:element_2", "openPage:p2:blk-1:gpt-5:high", "close", "trashed:p1,p2", "refreshBacklinks",
            ]
        )
    }

    @MainActor
    func testASearchHitInTheOpenPageRevealsInPlaceWhileAnotherPageCarriesItIntoItsFirstLoad() async {
        let backend = NotesTestBackend()
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()
        vm.openNote("a")
        await notesSettle()

        let editor = NotesTestEditor()
        let bridge = NoteEmbedBridge(sleep: { _ in try await Task.sleep(for: .seconds(3600)) }) { vm.onEditorMessage("a", $0) }
        bridge.attach(editor)
        vm.registerEditor(bridge)
        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":true}"#) }
        func reveals() -> [String] { editor.calls.filter { $0.hasPrefix("reveal:") } }

        // 已经开着这一篇：不保存、不重新加载（打开着的不变），交给开着的编辑器就地定位。
        let opened = vm.state.open
        vm.openNote("a", title: "Cell structure", icon: "🧬", kind: .note, reveal: "block-3")
        await notesSettle()
        XCTAssertEqual(reveals(), ["reveal:block-3"])
        XCTAssertEqual(vm.state.open, opened)
        XCTAssertFalse(editor.calls.contains { $0.hasPrefix("flush:") })
        // 只命中了标题（没有块）：什么也不做。
        vm.openNote("a", title: "Cell structure", icon: "🧬", kind: .note, reveal: nil)
        vm.openNote("a", title: "Cell structure", icon: "🧬", kind: .note, reveal: "")
        await notesSettle()
        XCTAssertEqual(reveals(), ["reveal:block-3"])

        // 别的页面：照旧先保存再打开，命中的块放进新编辑器第一次加载的地址（OpenNote.reveal），不经开着的编辑器。
        vm.openNote("b", title: "Japanese verbs", icon: nil, kind: .note, reveal: "block-9")
        await notesSettle()
        XCTAssertEqual(vm.state.open, OpenNote("b", "Japanese verbs", nil, reveal: "block-9"))
        XCTAssertEqual(reveals(), ["reveal:block-3"])
        XCTAssertTrue(editor.calls.contains { $0.hasPrefix("flush:") })

        // 编辑器关掉后不再经它定位。
        vm.registerEditor(nil)
        XCTAssertNil(vm.revealInEditor)
    }

    @MainActor
    func testTheViewModelSavesThroughTheRegisteredBridgeAndPushesPageSettings() async throws {
        let backend = NotesTestBackend()
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()
        vm.openNote("a")
        await notesSettle()

        let editor = NotesTestEditor()
        let bridge = NoteEmbedBridge(sleep: { _ in try await Task.sleep(for: .seconds(3600)) }) { vm.onEditorMessage("a", $0) }
        bridge.attach(editor)
        vm.registerEditor(bridge)
        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":false,"kept":true}"#) }

        bridge.postMessage(#"{"type":"meta","title":"Cells","icon":"🦠"}"#)
        XCTAssertEqual(vm.state.open, OpenNote("a", "Cells", "🦠"))

        // 容量の案内は開いている編集器のものだけ。別の編集器から遅れて届いた分は受け取らない。
        vm.onEditorMessage("b", .storageLimit(tier: "guest", used: 1, limit: 2))
        XCTAssertNil(vm.state.storageLimit)
        bridge.postMessage(#"{"type":"storageLimit","tier":"guest","used":104857600,"limit":104857600}"#)
        XCTAssertEqual(vm.state.storageLimit, StorageLimitInfo(tier: "guest", used: 104_857_600, limit: 104_857_600))

        // 使用上限の案内も開いている編集器・同じページのものだけを受け取り、容量の案内とは排他にする。
        vm.onEditorMessage("b", .usageLimit(tier: "guest", kind: "chat"))
        XCTAssertNil(vm.state.usageLimit)
        bridge.postMessage(#"{"type":"usageLimit","tier":"member","kind":"image","pageId":"other"}"#)
        XCTAssertNil(vm.state.usageLimit)
        bridge.postMessage(#"{"type":"usageLimit","tier":"member","kind":"image","pageId":"a"}"#)
        XCTAssertEqual(vm.state.usageLimit, UsageLimitInfo(tier: "member", kind: "image"))
        XCTAssertNil(vm.state.storageLimit)
        vm.dismissUsageLimit()
        XCTAssertNil(vm.state.usageLimit)
        bridge.postMessage(#"{"type":"usageLimit","tier":"guest","kind":"chat"}"#)
        XCTAssertEqual(vm.state.usageLimit, UsageLimitInfo(tier: "guest", kind: "chat"))

        // 草稿留在 WebView 里：第一次提示并留下，未保存时也阻止锁定；落盘后再锁定并下发设置，随后第二次关闭放行。
        vm.closeNote()
        await notesSettle()
        XCTAssertEqual(vm.state.notice?.kind, .unsavedDraft)
        XCTAssertEqual(vm.state.open?.id, "a")

        let blockedLock = await vm.updateSettings("a", NotePageSettings(locked: true))
        XCTAssertFalse(blockedLock)
        XCTAssertEqual(vm.state.notice?.kind, .unsavedDraft)

        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":true}"#) }
        let updated = await vm.updateSettings("a", NotePageSettings(locked: true))
        XCTAssertTrue(updated)
        XCTAssertNil(vm.state.notice)
        let pushed = try XCTUnwrap(editor.calls.last { $0.hasPrefix("settings:") })
        let json = try XCTUnwrap(JSONValue.parse(String(pushed.dropFirst("settings:".count))))
        XCTAssertEqual(json["id"], "a")
        XCTAssertEqual(json["locked"], true)

        editor.onFlush = { id in bridge.postMessage(#"{"type":"flushed","requestId":"\#(id)","ok":false,"kept":true}"#) }
        vm.closeNote()
        await notesSettle()
        XCTAssertEqual(vm.state.notice?.kind, .unsavedDraft)
        XCTAssertEqual(vm.state.open?.id, "a")
        vm.closeNote()
        await notesSettle()
        XCTAssertNil(vm.state.open)
        // 編集器を閉じたら案内も消える（次に開いたノートに出さない）。
        XCTAssertNil(vm.state.storageLimit)
        XCTAssertNil(vm.state.usageLimit)

        // 编辑器关掉后不再经它保存。
        vm.registerEditor(nil)
        XCTAssertNil(vm.flushEditor)
        XCTAssertNil(vm.pushPageSettings)
    }

    // ---- 脚本 ----

    func testScriptsMatchTheAndroidOnes() {
        XCTAssertEqual(
            NoteEmbedScripts.flush("r1"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.flush==='function'){e.flush("r1");return true}return false})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.pageUpdated(#"{"id":"p1","title":"a\"b"}"#),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.pageUpdated==='function')e.pageUpdated("{\"id\":\"p1\",\"title\":\"a\\\"b\"}")})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.pageSettings(#"{"id":"p1"}"#),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.pageSettings==='function')e.pageSettings("{\"id\":\"p1\"}")})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.appIcon(nil),
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.appIcon==='function')e.appIcon(null)})()"
        )
        XCTAssertEqual(
            NoteEmbedScripts.appIcon("character:piko"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.appIcon==='function')e.appIcon("character:piko")})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.language("zh-Hant"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.language==='function')e.language("zh-Hant")})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.close,
            "(function(){var e=window.notefableEmbed;if(e&&typeof e.close==='function')return e.close()===true;return false})()"
        )
        XCTAssertEqual(
            NoteEmbedScripts.openPage(id: "page_1"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({"id":"page_1"})===true;return false})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.openPage(id: "page_1", reveal: "blk-2", model: " gpt-5 ", reasoning: "high"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({"id":"page_1","reveal":"blk-2","model":"gpt-5","reasoning":"high"})===true;return false})()"#
        )
        XCTAssertEqual(
            NoteEmbedScripts.openPage(id: "page_1", reveal: "bad reveal!"),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.openPage==='function')return e.openPage({"id":"page_1"})===true;return false})()"#
        )
        XCTAssertNil(NoteEmbedScripts.openPage(id: ""))
        XCTAssertNil(NoteEmbedScripts.openPage(id: "bad/id"))
        XCTAssertEqual(
            NoteEmbedScripts.pageTrashed(["p1", "bad id", "p_2"]),
            #"(function(){var e=window.notefableEmbed;if(e&&typeof e.pageTrashed==='function')return e.pageTrashed(["p1","p_2"])===true;return false})()"#
        )
        XCTAssertNil(NoteEmbedScripts.pageTrashed([]))
        XCTAssertNil(NoteEmbedScripts.pageTrashed(["bad/id"]))
    }

    func testThePrefetchScriptListsValidPagesWithTheirKind() {
        XCTAssertEqual(
            NoteEmbedScripts.prefetch([(id: "p1", kind: .note), (id: "bad id", kind: .note), (id: "w_2", kind: .whiteboard)]),
            #"(function(){var e=window.notefableEmbed;if(!e)return 'loading';if(typeof e.prefetch!=='function')return 'unsupported';e.prefetch({"pages":[{"id":"p1","kind":"note"},{"id":"w_2","kind":"whiteboard"}]});return 'done'})()"#
        )
        XCTAssertNil(NoteEmbedScripts.prefetch([]))
        XCTAssertNil(NoteEmbedScripts.prefetch([(id: "bad/id", kind: .slides)]))
    }

    func testTheRevealScriptPassesTheQuotedTargetToTheEmbedApi() {
        XCTAssertEqual(
            NoteEmbedScripts.reveal("block-3_x"),
            #"window.notefableEmbed&&window.notefableEmbed.reveal&&window.notefableEmbed.reveal("block-3_x")"#
        )
        // 和别的脚本一样经 quote：引号、反斜杠、`</` 跑不出字符串。
        XCTAssertEqual(
            NoteEmbedScripts.reveal(#"a"b\c</x"#),
            #"window.notefableEmbed&&window.notefableEmbed.reveal&&window.notefableEmbed.reveal("a\"b\\c<\/x")"#
        )
    }

    func testQuoteEscapesLikeJsonObjectQuote() {
        XCTAssertEqual(NoteEmbedScripts.quote("a\"b\\c"), #""a\"b\\c""#)
        XCTAssertEqual(NoteEmbedScripts.quote("line\nbreak\ttab\r"), #""line\nbreak\ttab\r""#)
        XCTAssertEqual(NoteEmbedScripts.quote("</script> a/b"), #""<\/script> a/b""#)
        XCTAssertEqual(NoteEmbedScripts.quote("\u{01}\u{2028}\u{2029}"), "\"\\u0001\\u" + "2028\\u" + "2029\"")
        XCTAssertEqual(NoteEmbedScripts.quote("笔记 🧬"), "\"笔记 🧬\"")
    }

    func testBootstrapDefinesTheNativeHostWithTheIconAndLanguage() {
        let script = NoteEmbedScripts.bootstrap(handler: "notefable", appIcon: nil, language: "ja")
        XCTAssertTrue(script.contains(#"var icon="",lang="ja""#))
        XCTAssertTrue(script.contains(#"window.webkit.messageHandlers["notefable"].postMessage(String(json))"#))
        XCTAssertTrue(script.contains("appIcon:function(){return icon}"))
        XCTAssertTrue(script.contains("language:function(){return lang}"))
        XCTAssertTrue(script.contains("canOpenPage:function(){return true}"))
        XCTAssertTrue(NoteEmbedScripts.bootstrap(handler: "h", appIcon: "character:piko", language: "en").contains(#"var icon="character:piko""#))
    }

    func testBootstrapHandsTheWebPageCacheScopeAndCanUpdateItLive() {
        // 默认空分区：网页不用自己的页面缓存。
        XCTAssertTrue(NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en").contains(#"scope="""#))
        let script = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en", cacheScope: "fp:ns-1")
        XCTAssertTrue(script.contains(#"scope="fp:ns-1""#))
        XCTAssertTrue(script.contains("cacheScope:function(){return scope}"))
        // 推新范围时通知网页马上重新确认（src/lib/persistent-cache.ts 的 NATIVE_CACHE_SCOPE_EVENT）。
        XCTAssertTrue(script.contains("window.dispatchEvent(new Event('notefable:cache-scope'))"))
        // 换身份、App 清了缓存：开着的网页换成新的分区（引号转义，不会跑出字符串）。
        XCTAssertEqual(
            NoteEmbedScripts.cacheScope("fp:\"ns-2"),
            #"(function(){var n=window.NoteFableNative;if(n&&typeof n._setCacheScope==='function')n._setCacheScope("fp:\"ns-2")})()"#
        )
    }

    // ---- 拖动 ----

    func testDragStateFindsTheTargetUnderTheFingerAndScrollsNearTheEdges() {
        var drag = DragState()
        drag.listBounds = CGRect(x: 0, y: 100, width: 240, height: 400)
        drag.rows = [
            "a": CGRect(x: 0, y: 100, width: 240, height: 44),
            "b": CGRect(x: 0, y: 144, width: 240, height: 44),
            "c": CGRect(x: 0, y: 188, width: 240, height: 44),
        ]
        drag.zones = ["g1": CGRect(x: 0, y: 300, width: 240, height: 44), " ": CGRect(x: 0, y: 350, width: 240, height: 30)]

        // 没在拖：只记位置。
        drag.update(CGPoint(x: 10, y: 150))
        XCTAssertNil(drag.target)

        drag.start("a", at: CGPoint(x: 10, y: 110))
        // 自己那一行不算目标。
        XCTAssertNil(drag.target)
        XCTAssertEqual(drag.dragging, "a")

        // 行的上半是前面，下半是后面。
        XCTAssertEqual(drag.move(CGPoint(x: 10, y: 150)), 0)
        XCTAssertEqual(drag.target, .row(id: "b", after: false))
        XCTAssertTrue(drag.dropLine("b").before)
        XCTAssertFalse(drag.dropLine("b").after)
        XCTAssertFalse(drag.dropLine("c").before)
        _ = drag.move(CGPoint(x: 10, y: 180))
        XCTAssertEqual(drag.target, .row(id: "b", after: true))
        XCTAssertTrue(drag.dropLine("b").after)

        // 投放区：项目，空白键是"无项目"；只高亮手指下的那个。
        _ = drag.move(CGPoint(x: 10, y: 310))
        XCTAssertEqual(drag.target, .into(containerId: "g1"))
        XCTAssertTrue(drag.isDropZoneActive("g1"))
        XCTAssertFalse(drag.isDropZoneActive(" "))
        _ = drag.move(CGPoint(x: 10, y: 360))
        XCTAssertEqual(drag.target, .into(containerId: nil))
        XCTAssertEqual(drag.targetZone, " ")

        // 列表上下边 30 以内每次移动滚 12。
        XCTAssertEqual(drag.move(CGPoint(x: 10, y: 120)), -12)
        XCTAssertEqual(drag.move(CGPoint(x: 10, y: 480)), 12)
        XCTAssertNil(drag.target)

        drag.clear()
        XCTAssertNil(drag.dragging)
        XCTAssertNil(drag.targetZone)
        XCTAssertFalse(drag.isDropZoneActive("g1"))
        XCTAssertEqual(drag.rows.count, 3)
    }

    func testRowsThatAreBusyCannotBeDragged() {
        var state = NotesUiState()
        XCTAssertFalse(noteReorderLocked(state, pageId: "a"))
        state.moveBusy = ["a"]
        XCTAssertTrue(noteReorderLocked(state, pageId: "a"))
        XCTAssertFalse(noteReorderLocked(state, pageId: "b"))
        state.busy = true
        XCTAssertTrue(noteReorderLocked(state, pageId: "b"))
    }

    // ---- 文案和列表规则 ----

    func testErrorTextsUseTheServerSentenceOrTheWebCopy() {
        let system = SystemText(templates: [], messages: ["ja": ["Item not found.": "項目が見つかりません。"]]).translator("ja")
        XCTAssertEqual(notesErrorText(NotesError(.trash, "Item not found."), system), "項目が見つかりません。")
        // 没有资源时 L() 返回键本身。
        XCTAssertEqual(notesErrorText(NotesError(.load), system), "err_load_notes")
        XCTAssertEqual(notesErrorText(NotesError(.create), system), "err_create_note")
        XCTAssertEqual(notesErrorText(NotesError(.trash), system), "err_trash_note")
        XCTAssertEqual(notesErrorText(NotesError(.trashUnsaved), system), "err_trash_unsaved")
        XCTAssertEqual(notesErrorText(NotesError(.group), system), "sb_err_save_change")
        XCTAssertEqual(notesErrorText(NotesError(.trashLoad), system), "err_trash_load")
        XCTAssertEqual(notesErrorText(NotesError(.trashAction), system), "err_trash_request")
        XCTAssertEqual(notesErrorText(NotesError(.unsavedDraft), system), "err_save_draft")

        XCTAssertEqual(reorderFailureText(ReorderFailure("a", wait: true), system), "sb_err_wait_move")
        XCTAssertEqual(reorderFailureText(ReorderFailure("a", "Item not found."), system), "項目が見つかりません。")
        XCTAssertEqual(reorderFailureText(ReorderFailure("a"), system), "sb_err_move_item")
    }

    func testSaveStateText() {
        XCTAssertEqual(noteSaveStateText("saved"), "save_saved")
        XCTAssertEqual(noteSaveStateText("saving"), "save_saving")
        XCTAssertEqual(noteSaveStateText("unsaved"), "save_saving")
        XCTAssertEqual(noteSaveStateText("error"), "save_not_saved")
        XCTAssertEqual(noteSaveStateText("conflict"), "save_conflict")
        XCTAssertEqual(noteSaveStateText(nil), "")
        XCTAssertEqual(noteSaveStateText("later"), "")
        XCTAssertTrue(noteSaveStateIsWarning("error"))
        XCTAssertTrue(noteSaveStateIsWarning("conflict"))
        XCTAssertFalse(noteSaveStateIsWarning("saving"))
        XCTAssertFalse(noteSaveStateIsWarning(nil))
    }

    func testTrashTimeLabelRoundsElapsedDaysDownAndRemainingDaysUp() throws {
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-17T12:00:00Z"))
        func label(_ deletedAt: String, _ purgeAt: String) -> String {
            trashTimeLabel(NoteTrashItem(id: "t", deletedAt: deletedAt, purgeAt: purgeAt), now: now)
        }
        XCTAssertEqual(label("2026-11-17T01:00:00Z", "2026-12-17T01:00:00Z"), "deleted_today · days_left")
        XCTAssertEqual(label("2026-11-16T01:00:00.000Z", "2026-12-16T01:00:00.000Z"), "deleted_one_day · days_left")
        XCTAssertEqual(label("2026-11-14T13:00:00Z", "2026-11-18T11:00:00Z"), "deleted_days · one_day_left")
        XCTAssertEqual(label("2026-10-18T11:00:00Z", "2026-11-17T11:00:00Z"), "deleted_days · removing_soon")
        // 读不出时间：当成现在。
        XCTAssertEqual(label("?", "?"), "deleted_today · removing_soon")
    }

    func testShortDateFollowsTheUiLanguage() {
        let utc = TimeZone(identifier: "UTC") ?? .current
        XCTAssertEqual(noteShortDate("2026-11-14T00:00:01Z", uiLocale: "en", timeZone: utc), "Nov 14")
        XCTAssertEqual(noteShortDate("2026-11-14T00:00:01.250Z", uiLocale: "ja", timeZone: utc), "11月14日")
        XCTAssertEqual(noteShortDate("2026-11-14T00:00:01Z", uiLocale: "zh", timeZone: utc), "11月14日")
        // 时区：按设备所在地的日期。
        XCTAssertEqual(noteShortDate("2026-11-14T20:00:00Z", uiLocale: "en", timeZone: TimeZone(identifier: "Asia/Tokyo") ?? utc), "Nov 15")
        XCTAssertEqual(noteShortDate("", uiLocale: "en", timeZone: utc), "")
    }

    func testMoveTargetsFollowTheTreeAndLeaveOutThePageAndItsDescendants() {
        var state = NotesUiState()
        state.pages = [
            NotePageSummary(id: "a", title: "Biology"),
            NotePageSummary(id: "b", title: "Cells", parentId: "a"),
            NotePageSummary(id: "c", title: "Mitosis", parentId: "b"),
            NotePageSummary(id: "d", title: "Japanese"),
            NotePageSummary(id: "e", title: "Verbs", groupId: "g1", parentId: "d"),
        ]
        let targets = noteMoveTargets(state, moving: "b")
        XCTAssertEqual(targets.map(\.id), ["a", "d", "e"])
        XCTAssertEqual(targets.map(\.depth), [0, 0, 1])
        XCTAssertEqual(noteMoveTargets(state, moving: "d").map(\.depth), [0, 1, 2])

        // 筛选时平铺、不分大小写。
        let filtered = filterNoteMoveTargets(targets, " VERB ")
        XCTAssertEqual(filtered.map(\.id), ["e"])
        XCTAssertEqual(filtered.map(\.depth), [0])
        XCTAssertEqual(filterNoteMoveTargets(targets, "  "), targets)
        XCTAssertTrue(filterNoteMoveTargets(targets, "none").isEmpty)

        // 子页面不在任何项目的最上层：项目都不打勾。
        XCTAssertTrue(noteMoveGroupChecked(state.pages[0], groupId: nil))
        XCTAssertFalse(noteMoveGroupChecked(state.pages[4], groupId: "g1"))
        XCTAssertTrue(noteMoveGroupChecked(NotePageSummary(id: "f", groupId: "g1"), groupId: "g1"))
    }

    func testPageMenuOptions() {
        var page = NotePageSummary(id: "a", smallText: true)
        XCTAssertEqual(NotePageFontOption.all.map(\.key), ["default", "serif", "mono"])
        XCTAssertTrue(NotePageToggle.smallText.isOn(page))
        XCTAssertEqual(NotePageToggle.smallText.toggled(page), NotePageSettings(smallText: false))
        XCTAssertEqual(NotePageToggle.fullWidth.toggled(page), NotePageSettings(fullWidth: true))
        XCTAssertEqual(NotePageToggle.locked.toggled(page), NotePageSettings(locked: true))
        XCTAssertEqual(notePageFavoriteLabel(page), "pg_add_to_favorites")
        page.favoritedAt = "2026-11-16T00:00:00Z"
        XCTAssertEqual(notePageFavoriteLabel(page), "pg_remove_from_favorites")
    }

    func testPrefsInUserDefaultsSurviveANewInstance() throws {
        let suite = "notefable.notes.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let prefs = UserDefaultsNotesPrefs(defaults: defaults)
        XCTAssertTrue(prefs.collapsedGroups.isEmpty)
        prefs.collapsedGroups = ["g1", "g2"]
        prefs.expandedPages = ["a"]
        let again = UserDefaultsNotesPrefs(defaults: defaults)
        XCTAssertEqual(again.collapsedGroups, ["g1", "g2"])
        XCTAssertEqual(again.expandedPages, ["a"])
    }
}
