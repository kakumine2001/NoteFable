import XCTest
@testable import NoteFableCore

// 幻灯片的桥（放映、导出文件的保存；src/lib/native-bridge.ts、Android PageKindTest 的同名用例）。
final class SlidesBridgeTests: XCTestCase {
    func testParsesThePresentationAndFileMessages() {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"presentation","state":"start","index":2,"count":9}"#), .presentation(state: "start", index: 2, count: 9))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"presentation","state":"spin"}"#))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"fileStart","id":"f1","name":"Deck.pdf","mime":"application/pdf","size":12}"#), .fileStart(id: "f1", name: "Deck.pdf", mime: "application/pdf", size: 12))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"fileChunk","id":"f1","index":0,"data":"AAEC"}"#), .fileChunk(id: "f1", index: 0, data: "AAEC"))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"fileEnd","id":"f1"}"#), .fileEnd(id: "f1"))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"fileAbort","id":"f1"}"#), .fileAbort(id: "f1"))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"fileStart","id":"f1","name":""}"#))
    }

    func testTheBootstrapDeclaresPresentationAndFileSaving() {
        let script = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en")
        XCTAssertTrue(script.contains("canPresent:function(){return true}"))
        XCTAssertTrue(script.contains("canSaveFile:function(){return true}"))
        XCTAssertEqual(NoteEmbedScripts.slides(#"{"action":"end"}"#), #"(function(){var e=window.notefableEmbed;if(e&&typeof e.slides==='function')e.slides("{\"action\":\"end\"}")})()"#)
    }

    // 导出文件的拼接、文件名和保存的流程见 ExportFileTests（白板和幻灯片共用一套）。

    @MainActor
    func testTheViewModelTracksThePresentationOfTheOpenEditor() async {
        let backend = NotesTestBackend()
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()
        vm.openNote("a")
        await notesSettle()
        let editor = NotesTestEditor()
        let bridge = NoteEmbedBridge { vm.onEditorMessage("a", $0) }
        bridge.attach(editor)
        vm.registerEditor(bridge)

        // 別的编辑器晚到的消息不收。
        vm.onEditorMessage("b", .presentation(state: "start", index: 0, count: 3))
        XCTAssertFalse(vm.state.presenting)
        bridge.postMessage(#"{"type":"presentation","state":"start","index":0,"count":3}"#)
        XCTAssertTrue(vm.state.presenting)
        vm.slidesCommand(#"{"action":"end"}"#)
        XCTAssertEqual(editor.calls.last, #"slides:{"action":"end"}"#)
        bridge.postMessage(#"{"type":"presentation","state":"end","index":0,"count":3}"#)
        XCTAssertFalse(vm.state.presenting)

        bridge.postMessage(#"{"type":"presentation","state":"start","index":0,"count":3}"#)
        vm.registerEditor(nil)
        XCTAssertFalse(vm.state.presenting)
    }

    func testNotesAndSlidesBothSupportPresentationInPageMenu() {
        XCTAssertTrue(notePageSupportsPresentation(.note))
        XCTAssertTrue(notePageSupportsPresentation(.slides))
        XCTAssertFalse(notePageSupportsPresentation(.whiteboard))
    }

    // ---- AI 生成幻灯片向导（#150） ----

    func testParsesSlidesWizardMessages() {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesWizard","state":"open"}"#), .slidesWizard(open: true, busy: false))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesWizard","state":"closed","busy":true}"#), .slidesWizard(open: false, busy: true))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesWizard","state":"closed","busy":false}"#), .slidesWizard(open: false, busy: false))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"slidesWizard","state":"unknown"}"#))
    }

    func testParsesTheNotesWhoseSlidesAreBeingGenerated() {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesJobs","pageIds":["p1","p2"]}"#), .slidesJobs(pageIds: ["p1", "p2"]))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesJobs","pageIds":[]}"#), .slidesJobs(pageIds: []))
        // 不是字符串、空白的丢掉；pageIds 不是数组或缺了的整条丢掉。
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"slidesJobs","pageIds":["p1",""," ",3,null]}"#), .slidesJobs(pageIds: ["p1"]))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"slidesJobs","pageIds":"p1"}"#))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"slidesJobs"}"#))
    }

    @MainActor
    func testTheViewModelTracksTheNotesWhoseSlidesAreBeingGenerated() async {
        let backend = NotesTestBackend()
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()
        let bridge = NoteEmbedBridge { vm.onEditorMessage("a", $0) }
        bridge.postMessage(#"{"type":"slidesJobs","pageIds":["a"]}"#)
        XCTAssertEqual(vm.state.generatingSlides, ["a"])
        // 打开别的笔记不清掉：生成在网页里接着跑。
        vm.openNote("b")
        await notesSettle()
        XCTAssertEqual(vm.state.generatingSlides, ["a"])
        bridge.postMessage(#"{"type":"slidesJobs","pageIds":[]}"#)
        XCTAssertEqual(vm.state.generatingSlides, [])
    }

    func testSlidesWizardUrlAndBootstrapCapability() {
        let api = makeApi(FakeTransport(), baseUrl: "https://example.test")
        XCTAssertEqual(
            api.slidesWizardUrl(lang: "zh", model: "gpt-5.5", reasoning: "high", theme: "dark"),
            "https://example.test/note-embed?warm=1&lang=zh&model=gpt-5.5&reasoning=high&theme=dark"
        )
        XCTAssertEqual(
            api.slidesWizardUrl(lang: nil, model: nil, reasoning: nil, theme: nil),
            "https://example.test/note-embed?warm=1"
        )
        let bootstrap = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en")
        XCTAssertTrue(bootstrap.contains("canShowSlidesWizard:function(){return true}"))
    }

    func testSlidesWizardScriptsValidateIdsAndFormatRequests() {
        let openNote = NoteEmbedScripts.slidesWizardOpen(source: .note(pageId: "p_1"), model: "m1", reasoning: "low")
        XCTAssertNotNil(openNote)
        XCTAssertTrue(openNote?.contains(#""action":"open""#) == true)
        XCTAssertTrue(openNote?.contains(#""type":"note","pageId":"p_1""#) == true)
        XCTAssertTrue(openNote?.contains(#""model":"m1""#) == true)
        XCTAssertTrue(openNote?.contains(#""reasoning":"low""#) == true)

        let openNew = NoteEmbedScripts.slidesWizardOpen(source: .new(groupId: "g_1", parentId: nil))
        XCTAssertTrue(openNew?.contains(#""type":"new","groupId":"g_1""#) == true)
        XCTAssertFalse(openNew?.contains("parentId") == true)

        let openChat = NoteEmbedScripts.slidesWizardOpen(source: .chat(sessionId: "s-9"))
        XCTAssertTrue(openChat?.contains(#""type":"chat","sessionId":"s-9""#) == true)

        // 不合法的 ID 拒绝生成脚本。
        XCTAssertNil(NoteEmbedScripts.slidesWizardOpen(source: .note(pageId: "bad id!")))
        XCTAssertNil(NoteEmbedScripts.slidesWizardOpen(source: .new(groupId: "../x")))
        XCTAssertNil(NoteEmbedScripts.slidesWizardOpen(source: .chat(sessionId: "")))

        XCTAssertEqual(NoteEmbedScripts.slidesWizardAnswer("open"), true)
        XCTAssertEqual(NoteEmbedScripts.slidesWizardAnswer("unsupported"), false)
        XCTAssertEqual(NoteEmbedScripts.slidesWizardAnswer("rejected"), false)
        XCTAssertNil(NoteEmbedScripts.slidesWizardAnswer("loading"))
        XCTAssertNil(NoteEmbedScripts.slidesWizardAnswer(nil))
        XCTAssertTrue(NoteEmbedScripts.slidesWizardBack.contains(#""action":"back""#))
    }

    @MainActor
    func testViewModelSlidesWizardLifecycle() async {
        let backend = NotesTestBackend()
        let vm = NotesViewModel(backend: backend)
        vm.setWorkspace(.notes)
        await notesSettle()

        // 没有打开页面时打开全屏向导。
        vm.openSlidesWizard(.new(), editor: nil)
        XCTAssertEqual(vm.state.slidesWizard?.source, .new())
        XCTAssertNil(vm.state.slidesWizard?.editor)
        XCTAssertEqual(vm.state.slidesWizard?.shown, false)

        // 还没 shown 之前，旧的 closed 不应该关掉新向导。
        vm.onSlidesWizardClosed()
        XCTAssertNotNil(vm.state.slidesWizard)

        // 网页报出 open → shown = true，再报 closed 关掉。
        vm.onSlidesWizardOpened(editor: nil)
        XCTAssertEqual(vm.state.slidesWizard?.shown, true)
        vm.onWizardUsageLimit(tier: "guest", kind: "chat")
        XCTAssertEqual(vm.state.wizardUsageLimit, UsageLimitInfo(tier: "guest", kind: "chat"))
        vm.onWizardStorageLimit(tier: "member", used: 100, limit: 200)
        XCTAssertNil(vm.state.wizardUsageLimit)
        XCTAssertEqual(vm.state.wizardStorageLimit, StorageLimitInfo(tier: "member", used: 100, limit: 200))
        vm.onSlidesWizardClosed()
        XCTAssertNil(vm.state.slidesWizard)
        XCTAssertNil(vm.state.wizardUsageLimit)
        XCTAssertNil(vm.state.wizardStorageLimit)

        // 编辑器打开时，AI 面板自己发 slidesWizard open。
        vm.openNote("a")
        await notesSettle()
        vm.onSlidesWizardOpened(editor: "a")
        XCTAssertEqual(vm.state.slidesWizard?.source, .note(pageId: "a"))
        XCTAssertEqual(vm.state.slidesWizard?.editor, "a")
        XCTAssertEqual(vm.state.slidesWizard?.shown, true)

        // 关掉编辑器时，盖在编辑器上的向导自动清掉。
        vm.closeNote()
        await notesSettle()
        XCTAssertNil(vm.state.slidesWizard)
    }

    @MainActor
    func testRouterSwitchesToWorkspaceWhenOpeningWizardWithOpenNoteFromSearchTab() async {
        let env = AppEnvironment(config: AppConfig(baseURL: "https://example.test", siteURL: "https://example.test"))
        env.aiConsent.setGranted(true)
        let router = AppRouter(app: env)
        env.notes.openNote("n1", title: "Note 1", icon: nil)
        await notesSettle()
        router.selectTab(.search)
        XCTAssertEqual(router.selectedTab, .search)
        XCTAssertEqual(env.notes.state.visibleEditor, "n1")

        // 从搜索标签页打开向导：切回工作区并复用已打开的编辑器，不另外拉起全屏向导争抢 WKWebView。
        router.openSlidesWizard(.new())
        XCTAssertEqual(router.selectedTab, .workspace)
        XCTAssertEqual(env.notes.state.slidesWizard?.editor, "n1")
    }

    // ---- PowerPoint（.pptx）导入（#154 PR 12） ----

    func testParsesPptxImportMessagesAndBuildsScripts() {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"pptxImport","state":"open"}"#), .pptxImport(open: true))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"pptxImport","state":"closed"}"#), .pptxImport(open: false))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"pptxImport","state":"other"}"#))

        let bootstrap = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en")
        XCTAssertTrue(bootstrap.contains("canShowPptxImport:function(){return true}"))

        let openRoot = NoteEmbedScripts.pptxImportOpen()
        XCTAssertTrue(openRoot?.contains(#""action":"open""#) == true)
        let openGroup = NoteEmbedScripts.pptxImportOpen(target: PptxImportTarget(groupId: "g_1"))
        XCTAssertTrue(openGroup?.contains(#""groupId":"g_1""#) == true)
        let openParent = NoteEmbedScripts.pptxImportOpen(target: PptxImportTarget(parentId: "p-2"))
        XCTAssertTrue(openParent?.contains(#""parentId":"p-2""#) == true)
        XCTAssertNil(NoteEmbedScripts.pptxImportOpen(target: PptxImportTarget(groupId: "bad/id")))
        XCTAssertNil(NoteEmbedScripts.pptxImportOpen(target: PptxImportTarget(parentId: "x'y")))
        XCTAssertTrue(NoteEmbedScripts.pptxImportBack.contains(#""action":"back""#))
    }

    @MainActor
    func testViewModelAndRouterPptxImportLifecycle() async {
        let env = AppEnvironment(config: AppConfig(baseURL: "https://example.test", siteURL: "https://example.test"))
        env.aiConsent.setGranted(true)
        let router = AppRouter(app: env)
        let vm = env.notes
        vm.setWorkspace(.notes)
        await notesSettle()

        // 没有打开页面时打开全屏导入画面。
        router.openPptxImport(PptxImportTarget(groupId: "g1"))
        XCTAssertEqual(vm.state.pptxImport?.target, PptxImportTarget(groupId: "g1"))
        XCTAssertNil(vm.state.pptxImport?.editor)
        XCTAssertEqual(vm.state.pptxImport?.shown, false)

        // 还没 shown 之前，旧的 closed 不关掉新的导入窗口。
        vm.onPptxImportClosed()
        XCTAssertNotNil(vm.state.pptxImport)

        vm.onPptxImportOpened(editor: nil)
        XCTAssertEqual(vm.state.pptxImport?.shown, true)
        vm.onPptxImportStorageLimit(tier: "member", used: 50, limit: 100)
        XCTAssertEqual(vm.state.pptxImportStorageLimit, StorageLimitInfo(tier: "member", used: 50, limit: 100))
        vm.onPptxImportClosed()
        XCTAssertNil(vm.state.pptxImport)
        XCTAssertNil(vm.state.pptxImportStorageLimit)

        // 编辑器打开时从搜索页打开导入：切回工作区并复用当前编辑器。
        vm.openNote("s1", title: "Deck", icon: nil, kind: .slides)
        await notesSettle()
        router.selectTab(.search)
        router.openPptxImport()
        XCTAssertEqual(router.selectedTab, .workspace)
        XCTAssertEqual(vm.state.pptxImport?.editor, "s1")

        // 关掉编辑器时，盖在编辑器上的导入窗口自动清掉。
        vm.closeNote()
        await notesSettle()
        XCTAssertNil(vm.state.pptxImport)
    }

    // ---- 工作区统一「用 AI 生成」（#254） ----

    private func aiGeneratePayload(_ script: String?) throws -> JSONValue {
        let source = try XCTUnwrap(script)
        let start = try XCTUnwrap(source.range(of: "return e.aiGenerate(")).upperBound
        let end = try XCTUnwrap(source.range(of: ")===true", options: .backwards)).lowerBound
        return try XCTUnwrap(JSONValue.parse(String(source[start..<end])))
    }

    func testAiGenerateReadyValidatesOpenIdAndProbeNeverOpens() {
        XCTAssertTrue(NoteEmbedScripts.aiGenerateProbe.contains("typeof e.aiGenerate"))
        XCTAssertFalse(NoteEmbedScripts.aiGenerateProbe.contains("e.aiGenerate("))
        for id in ["aB30-_Z9", String(repeating: "z", count: 64)] {
            XCTAssertEqual(EmbedMessage.parse(#"{"type":"aiGenerateReady","openId":"\#(id)"}"#), .aiGenerateReady(openId: id))
        }
        for id in ["", "1234567", "bad/path", "abcdefgh ", "aB3汉字_-Z9", String(repeating: "z", count: 65)] {
            XCTAssertNil(EmbedMessage.parse(#"{"type":"aiGenerateReady","openId":"\#(id)"}"#))
            XCTAssertNil(NoteEmbedScripts.aiGenerateOpen(openId: id))
        }
        XCTAssertNil(EmbedMessage.parse(#"{"type":"aiGenerateReady"}"#))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"aiGenerateReady","openId":12345678}"#))
    }

    @MainActor
    func testAiGenerateBindsFirstGuestCookieAndNeverReplaysAcrossDevices() async throws {
        let gate = IdentityGate(host: "notefable.test")
        let guest = StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "first", domain: "notefable.test")
        let session = StoredCookie(name: "authjs.session-token", value: "session", domain: "notefable.test")
        var cookies: [StoredCookie] = []
        let vm = NotesViewModel(backend: NotesTestBackend(), aiGenerateIdentity: { gate.aiGenerateIdentity(cookies) })
        let target = AiGenerateTarget(kind: .slides, prompt: "Plan", autoStart: true)
        for before in [[], [session], [guest]] {
            cookies = before
            vm.openAiGenerate(target)
            let request = try XCTUnwrap(vm.state.aiGenerate?.request)
            cookies = before.isEmpty ? [guest, session] : []
            XCTAssertNil(vm.takeAiGenerateOpenScript(request: request, editor: nil))
            XCTAssertNil(vm.state.aiGenerate)
        }
        for beforeDelivery in [true, false] {
            cookies = []
            vm.openAiGenerate(target)
            let panel = try XCTUnwrap(vm.state.aiGenerate)
            let id = try XCTUnwrap(panel.openId)
            if beforeDelivery { cookies = [guest] }
            XCTAssertNotNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil))
            cookies = [guest]
            vm.onAiGenerateShown(panel.request)
            XCTAssertEqual(vm.state.aiGenerate?.owner, gate.aiGenerateIdentity(cookies))
            vm.refresh()
            await notesSettle()
            for _ in 0..<2 {
                XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil)), [
                    "action": "open", "openId": .string(id), "fallback": ["kind": "slides", "prompt": "Plan"],
                ])
            }
            cookies = [StoredCookie(name: IdentityGate.DEVICE_COOKIE, value: "other", domain: "notefable.test")]
            XCTAssertNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil))
            XCTAssertNil(vm.state.aiGenerate)
        }
    }

    @MainActor
    func testAiGenerateDiscardsOnlyOnConfirmedAccountMismatch() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let cache = makeTestDataCache(directory, CacheTestIdentity())
        let vm = NotesViewModel(backend: NotesTestBackend(), dataCache: cache)
        await cache.verifyAccount("user:one", token: cache.token())
        vm.openAiGenerate(AiGenerateTarget(prompt: "Plan"))
        let request = try XCTUnwrap(vm.state.aiGenerate?.request)
        XCTAssertNotNil(vm.takeAiGenerateOpenScript(request: request, editor: nil))
        await cache.verifyAccount("user:one", token: cache.token())
        XCTAssertNotNil(vm.state.aiGenerate?.fallback)
        await cache.verifyAccount("guest", token: cache.token())
        XCTAssertNil(vm.state.aiGenerate)
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: request, editor: nil))
    }

    @MainActor
    func testAiGenerateCanOpenWithoutPageReadyOnlyOnTheRequestedDocument() async throws {
        let vm = NotesViewModel(backend: NotesTestBackend())
        vm.openNote("p1", title: "Parent")
        await notesSettle()
        vm.openAiGenerate(AiGenerateTarget(prompt: "Plan"), editor: "p1")
        let panel = try XCTUnwrap(vm.state.aiGenerate)
        let previous = URL(string: "https://example.test/note-embed?page=p0")
        let page = URL(string: "https://example.test/note-embed?lang=en&page=p1")
        XCTAssertFalse(panel.canOpenOverPage(currentPageId: "p1", awaitingPageId: "p1", documentURL: previous))
        XCTAssertFalse(panel.canOpenOverPage(currentPageId: "p1", awaitingPageId: "p2", documentURL: page))
        XCTAssertFalse(panel.canOpenOverPage(currentPageId: "p1", awaitingPageId: "p1", documentURL: nil))
        // 页面请求 503 不会发 ready，但这个页面的生成桥已经可以用。
        XCTAssertTrue(panel.canOpenOverPage(currentPageId: "p1", awaitingPageId: "p1", documentURL: page))
        XCTAssertTrue(panel.canOpenOverPage(currentPageId: "p1", awaitingPageId: nil, documentURL: nil))
        XCTAssertNotNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: "p1"))
        vm.openNote("p2", title: "Next")
        await notesSettle()
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: "p1"))
    }

    @MainActor
    func testAiGenerateLosingOpenResultNeverReplaysAutoStartAndOnlyReadyClearsFallback() throws {
        let vm = NotesViewModel(backend: NotesTestBackend())
        let target = AiGenerateTarget(kind: .slides, groupId: "g1", prompt: "  Planets \"A\"\nB  ", autoStart: true)
        vm.openAiGenerate(target)
        let panel = try XCTUnwrap(vm.state.aiGenerate)
        let id = try XCTUnwrap(panel.openId)
        XCTAssertNotNil(UUID(uuidString: id))
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: "wrong"))
        XCTAssertEqual(vm.state.aiGenerate, panel)

        let first = try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil, model: "m1", reasoning: "high"))
        XCTAssertEqual(first, [
            "action": "open", "groupId": "g1", "openId": .string(id), "model": "m1", "reasoning": "high",
            "kind": "slides", "prompt": "Planets \"A\"\nB", "autoStart": true,
        ])
        XCTAssertEqual(vm.state.aiGenerate?.shown, false)
        XCTAssertEqual(vm.state.aiGenerate?.target, AiGenerateTarget(groupId: "g1"))

        // 送出脚本后进程立即退出，没收到任何回执。
        let restored: JSONValue = [
            "action": "open", "groupId": "g1", "openId": .string(id),
            "fallback": ["kind": "slides", "prompt": "Planets \"A\"\nB"],
        ]
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil)), restored)
        vm.onAiGenerateShown(panel.request)
        vm.onAiGenerateOpened(editor: nil)
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil)), restored)
        vm.onAiGenerateReady(openId: id, editor: nil)
        vm.onAiGenerateShown(panel.request)
        XCTAssertEqual(vm.state.aiGenerate?.shown, true)
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil)), [
            "action": "open", "groupId": "g1", "openId": .string(id),
        ])
    }

    @MainActor
    func testAiGenerateReadyIsScopedToTheOpenEditorAndRequest() async throws {
        let vm = NotesViewModel(backend: NotesTestBackend())
        vm.openNote("p1", title: "Parent")
        await notesSettle()
        let target = AiGenerateTarget(parentId: "p1", prompt: "Optics")
        vm.openAiGenerate(target, editor: "p1")
        let old = try XCTUnwrap(vm.state.aiGenerate)
        let oldId = try XCTUnwrap(old.openId)
        XCTAssertNotNil(vm.takeAiGenerateOpenScript(request: old.request, editor: "p1"))
        vm.openAiGenerate(target, editor: "p1")
        let panel = try XCTUnwrap(vm.state.aiGenerate)
        let id = try XCTUnwrap(panel.openId)
        XCTAssertNotEqual(id, oldId)
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: old.request, editor: "p1"))
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: "p1")), [
            "action": "open", "parentId": "p1", "openId": .string(id), "prompt": "Optics",
        ])
        let bridge = NoteEmbedBridge { vm.onEditorMessage("p1", $0) }
        bridge.postMessage(#"{"type":"aiGenerateReady","openId":"\#(oldId)"}"#)
        vm.onEditorMessage("other", .aiGenerateReady(openId: id))
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: "p1")), [
            "action": "open", "parentId": "p1", "openId": .string(id), "fallback": ["prompt": "Optics"],
        ])
        bridge.postMessage(#"{"type":"aiGenerateReady","openId":"\#(id)"}"#)
        XCTAssertEqual(vm.state.aiGenerate?.shown, false)
        XCTAssertNil(vm.state.aiGenerate?.fallback)
        vm.onAiGenerateOpened(editor: "p1")
        XCTAssertNil(vm.state.aiGenerate?.fallback)
        vm.onEditorReady("p1", pageId: "copy", title: "Saved copy", icon: nil)
        XCTAssertNil(vm.state.aiGenerate)
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: "p1"))
    }

    @MainActor
    func testAiGenerateKindOnlyAndPlacementOnlyOnIdentityChange() throws {
        let vm = NotesViewModel(backend: NotesTestBackend())
        vm.openAiGenerate(AiGenerateTarget(kind: .whiteboard))
        let panel = try XCTUnwrap(vm.state.aiGenerate)
        let id = try XCTUnwrap(panel.openId)
        XCTAssertNotNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil))
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil)), [
            "action": "open", "openId": .string(id), "fallback": ["kind": "whiteboard"],
        ])
        vm.onIdentityChanged()
        XCTAssertNil(vm.state.aiGenerate)
        vm.openAiGenerate(AiGenerateTarget(parentId: "p2"))
        let request = try XCTUnwrap(vm.state.aiGenerate?.request)
        XCTAssertNil(vm.takeAiGenerateOpenScript(request: panel.request, editor: nil))
        vm.onAiGenerateShown(panel.request)
        vm.onAiGenerateReady(openId: id, editor: nil)
        XCTAssertEqual(vm.state.aiGenerate?.shown, false)
        XCTAssertEqual(try aiGeneratePayload(vm.takeAiGenerateOpenScript(request: request, editor: nil)), ["action": "open", "parentId": "p2"])
    }

    @MainActor
    func testAiGenerateReopenKeepsOnlyPlacementAfterFirstOpen() throws {
        let vm = NotesViewModel(backend: NotesTestBackend())
        let target = AiGenerateTarget(kind: .slides, groupId: "g1", prompt: "Planets", autoStart: true)
        vm.openAiGenerate(target)
        XCTAssertEqual(vm.state.aiGenerate?.target, target)
        let request = try XCTUnwrap(vm.state.aiGenerate?.request)

        // 用户可能已改过文字或类型，甚至已建页。进程重启后不能把入口参数再发一遍。
        vm.onAiGenerateOpened(editor: nil)
        XCTAssertEqual(vm.state.aiGenerate?.target, AiGenerateTarget(groupId: "g1"))

        let options = AiGenerateTarget(kind: .note, parentId: "p1", prompt: "Optics")
        vm.openAiGenerate(options)
        vm.onAiGenerateShown(request)
        XCTAssertEqual(vm.state.aiGenerate?.target, options)
        vm.onAiGenerateShown(try XCTUnwrap(vm.state.aiGenerate?.request))
        XCTAssertEqual(vm.state.aiGenerate?.target, AiGenerateTarget(parentId: "p1"))
    }

    @MainActor
    func testAiGenerateBridgeScriptsAndLifecycle() async {
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"aiGenerate","state":"open"}"#), .aiGenerate(open: true, busy: false))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"aiGenerate","state":"closed","busy":true}"#), .aiGenerate(open: false, busy: true))
        XCTAssertEqual(EmbedMessage.parse(#"{"type":"aiGenerate","state":"closed"}"#), .aiGenerate(open: false, busy: false))
        XCTAssertNil(EmbedMessage.parse(#"{"type":"aiGenerate","state":"other"}"#))

        let bootstrap = NoteEmbedScripts.bootstrap(handler: "h", appIcon: nil, language: "en")
        XCTAssertTrue(bootstrap.contains("canShowAiGenerate:function(){return true}"))

        let open = NoteEmbedScripts.aiGenerateOpen(
            target: AiGenerateTarget(kind: .whiteboard, groupId: "g_1", prompt: "System map", autoStart: true),
            model: "gpt-6-luna",
            reasoning: "high"
        )
        XCTAssertNotNil(open)
        XCTAssertTrue(open?.contains(#""action":"open""#) == true)
        XCTAssertTrue(open?.contains(#""kind":"whiteboard""#) == true)
        XCTAssertTrue(open?.contains(#""groupId":"g_1""#) == true)
        XCTAssertTrue(open?.contains(#""prompt":"System map""#) == true)
        XCTAssertTrue(open?.contains(#""autoStart":true"#) == true)
        XCTAssertTrue(open?.contains(#""model":"gpt-6-luna""#) == true)
        XCTAssertTrue(open?.contains(#""reasoning":"high""#) == true)
        XCTAssertNil(NoteEmbedScripts.aiGenerateOpen(target: AiGenerateTarget(groupId: "bad/id")))
        XCTAssertNil(NoteEmbedScripts.aiGenerateOpen(target: AiGenerateTarget(parentId: "bad id")))
        XCTAssertTrue(NoteEmbedScripts.aiGenerateBack.contains(#""action":"back""#))

        let env = AppEnvironment(config: AppConfig(baseURL: "https://example.test", siteURL: "https://example.test"))
        env.aiConsent.setGranted(true)
        let router = AppRouter(app: env)
        let vm = env.notes
        vm.setWorkspace(.notes)
        await notesSettle()

        router.openAiGenerate(AiGenerateTarget(kind: .note, prompt: "Study guide"))
        XCTAssertEqual(vm.state.aiGenerate?.target, AiGenerateTarget(kind: .note, prompt: "Study guide"))
        XCTAssertNil(vm.state.aiGenerate?.editor)
        XCTAssertEqual(vm.state.aiGenerate?.shown, false)

        // 还没 shown 之前，旧的 closed 不关掉新的面板。
        vm.onAiGenerateClosed()
        XCTAssertNotNil(vm.state.aiGenerate)

        vm.onAiGenerateOpened(editor: nil)
        XCTAssertEqual(vm.state.aiGenerate?.shown, true)
        vm.onAiGenerateUsageLimit(tier: "guest", kind: "chat")
        XCTAssertEqual(vm.state.aiGenerateUsageLimit, UsageLimitInfo(tier: "guest", kind: "chat"))
        vm.onAiGenerateStorageLimit(tier: "member", used: 50, limit: 100)
        XCTAssertNil(vm.state.aiGenerateUsageLimit)
        XCTAssertEqual(vm.state.aiGenerateStorageLimit, StorageLimitInfo(tier: "member", used: 50, limit: 100))
        vm.onAiGenerateClosed()
        XCTAssertNil(vm.state.aiGenerate)
        XCTAssertNil(vm.state.aiGenerateUsageLimit)
        XCTAssertNil(vm.state.aiGenerateStorageLimit)

        // 编辑器打开时从搜索页打开：切回工作区并复用当前编辑器。
        vm.openNote("n1", title: "Note 1", icon: nil, kind: .note)
        await notesSettle()
        router.selectTab(.search)
        router.openAiGenerate(AiGenerateTarget(kind: .slides))
        XCTAssertEqual(router.selectedTab, .workspace)
        XCTAssertEqual(vm.state.aiGenerate?.editor, "n1")

        // 关掉编辑器时，盖在编辑器上的面板自动清掉。
        vm.closeNote()
        await notesSettle()
        XCTAssertNil(vm.state.aiGenerate)
    }
}
