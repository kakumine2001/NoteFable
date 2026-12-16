#if DEBUG
import Foundation
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import NoteFableCore

@MainActor
final class FixtureTransportTests: XCTestCase {
    private static let fixedNow = Date(timeIntervalSince1970: 1_795_575_600) // 2026-11-25T03:00:00.000Z
    private static let samplePNG = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    private var directory: URL!
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("nf-fx-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        suiteName = "nf-fx-\(UUID().uuidString)"
        defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suiteName)
        try? FileManager.default.removeItem(at: directory)
    }

    func testDictationFallsBackToFixtureTranscript() async throws {
        let catalog = FixtureCatalog(image: Self.samplePNG)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let ticket = try await api.liveDictation()
        XCTAssertNil(ticket)
        let text = try await api.transcribe(audio: Data([1]), mimeType: "audio/mp4", filename: "voice.m4a")
        XCTAssertEqual(text, "Can we add a coffee stop on the way to the temple?")
    }

    func testScreenshotSendsRestoreUnsavedQuestionsAndListAcceptedProjectChats() async throws {
        let catalog = FixtureCatalog(image: Self.samplePNG)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let before = try await api.sessions()
        do {
            for try await _ in api.streamChat(ChatRequest(message: FixtureCatalog.Prompts.rejected, sessionId: FixtureCatalog.IDs.kyotoSession)) {}
            XCTFail("Expected the screenshot failure")
        } catch let error as ApiException {
            XCTAssertEqual(error.turnStored, false)
        }
        let afterRejection = try await api.sessions()
        XCTAssertEqual(before, afterRejection)
        let request = ChatRequest(message: FixtureCatalog.Prompts.projectNote, projectId: FixtureCatalog.IDs.appProject)
        var streamed: Proposal?
        for try await event in api.streamChat(request) {
            if case .activity(let payload) = event, case .proposal(let proposal)? = Activity.parseEvent(payload) {
                streamed = proposal
            }
        }
        guard case .create(let card)? = streamed else { return XCTFail("Expected a project note proposal") }
        XCTAssertEqual(card.projectId, FixtureCatalog.IDs.appProject)
        XCTAssertEqual(card.projectName, "NoteFable iOS")
        let history = try await api.messages(sessionId: FixtureCatalog.IDs.liveSession)
        XCTAssertEqual(Activity.parseStoredProposals(history.last?.proposals), [.create(card)])
        let afterSend = try await api.sessions()
        XCTAssertEqual(afterSend.count, before.count + 1)
        XCTAssertEqual(afterSend.first?.projectId, FixtureCatalog.IDs.appProject)
    }

    func testAllFixtureRoutesDecodeWithZeroMisses() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let api = makeApi(transport, baseUrl: FixtureMode.baseURL)
        let projectsApi = ProjectsApi(http: api.http)
        let searchApi = SearchApi(http: api.http)
        let accountApi = AccountApi(http: api.http)

        let transcript = try await api.transcribe(audio: Data([0]), mimeType: "audio/mp4", filename: "voice.m4a")
        XCTAssertFalse(transcript.isEmpty)

        let models = try await api.models()
        XCTAssertFalse(models.models.isEmpty)

        let sessions = try await api.sessions()
        XCTAssertEqual(sessions.first?.id, FixtureCatalog.IDs.kyotoSession)

        let messages = try await api.messages(sessionId: FixtureCatalog.IDs.kyotoSession)
        XCTAssertEqual(messages.count, 6)
        XCTAssertEqual(messages[1].versions?.index, 2)
        XCTAssertFalse(Activity.parseStored(messages[1].activity).isEmpty)

        let account = try await api.account()
        XCTAssertTrue(account.configured)
        XCTAssertEqual(account.user?.icon, "🦊")
        XCTAssertEqual(account.user?.locale, nil) // nil 表示已知的 Auto，不是 LOCALE_UNKNOWN

        let projects = try await projectsApi.projects()
        XCTAssertEqual(projects.count, 2)
        let detail = try await projectsApi.projectDetail(id: FixtureCatalog.IDs.appProject)
        XCTAssertEqual(detail.notes.count, 2)

        let notes = try await api.notes()
        XCTAssertEqual(notes.pages.count, 5)
        XCTAssertEqual(notes.groups.count, 2)
        let recent = try await api.recentNotes()
        XCTAssertFalse(recent.isEmpty)
        let trash = try await api.trash()
        XCTAssertEqual(trash.count, 1)
        let share = try await api.getShare(id: FixtureCatalog.IDs.tripPage)
        XCTAssertTrue(share.enabled)

        let searchAll = try await searchApi.search(query: "kyoto", scope: .all, projectId: nil, kind: nil)
        XCTAssertEqual(searchAll.query, "kyoto")
        XCTAssertFalse(searchAll.notes.isEmpty)
        XCTAssertFalse(searchAll.chats.isEmpty)

        let searchChatsOnly = try await searchApi.search(query: "kyoto", scope: .chats, projectId: nil, kind: nil)
        XCTAssertTrue(searchChatsOnly.notes.isEmpty)
        XCTAssertFalse(searchChatsOnly.chats.isEmpty)

        let searchNotesOnly = try await searchApi.search(query: "kyoto", scope: .notes, projectId: nil, kind: nil)
        XCTAssertFalse(searchNotesOnly.notes.isEmpty)
        XCTAssertTrue(searchNotesOnly.chats.isEmpty)

        // 先关键词、后语义：样例的结果都在关键词阶段，语义阶段不再重复给。
        let searchKeyword = try await searchApi.search(query: "kyoto", scope: .all, projectId: nil, kind: nil, mode: .keyword)
        XCTAssertEqual(searchKeyword, searchAll)
        let searchSemantic = try await searchApi.search(query: "kyoto", scope: .all, projectId: nil, kind: nil, mode: .semantic)
        XCTAssertEqual(searchSemantic, SearchResponse(query: "kyoto"))

        let plan = try await accountApi.plan()
        XCTAssertEqual(plan.plan, "free")
        XCTAssertNotNil(plan.storage)
        let instructions = try await accountApi.customInstructions()
        XCTAssertNotNil(instructions)
        let icon = try await accountApi.accountAppIcon()
        XCTAssertNotNil(icon.updatedAt)

        let fetched = try await api.fetchData("/api/attachments/\(FixtureCatalog.IDs.routeAttachment)/image")
        XCTAssertEqual(fetched.data, Self.samplePNG)
        XCTAssertEqual(fetched.mimeType, "image/png")

        // 附件后台上传：样例模式能完整走通申请凭证、上传与清理（chat-composer 截图不显示失败红框）。
        let sampleFile = LocalFile(uri: "fixture://sample.png", name: "sample.png", mimeType: "image/png", size: Self.samplePNG.count)
        let uploadApi = makeApi(transport, baseUrl: FixtureMode.baseURL, openFile: { [image = Self.samplePNG] _ in .data(image) })
        let uploadPlan = try await uploadApi.prepareUploads([sampleFile])
        XCTAssertEqual(uploadPlan.mode, "local")
        XCTAssertEqual(uploadPlan.uploads.count, 1)
        try await uploadApi.uploadFile(slot: uploadPlan.uploads[0], mode: uploadPlan.mode, file: sampleFile) { _ in }
        await uploadApi.discardUploads([uploadPlan.uploads[0].ticket])

        // 日期都能解析、ID 符合链接与定位规则。
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        for s in sessions { XCTAssertNotNil(iso.date(from: s.updatedAt)) }
        for p in notes.pages { XCTAssertNotNil(iso.date(from: p.updatedAt)) }
        for t in trash {
            XCTAssertNotNil(iso.date(from: t.deletedAt))
            XCTAssertNotNil(iso.date(from: t.purgeAt))
        }
        let ids = [
            FixtureCatalog.IDs.kyotoSession,
            FixtureCatalog.IDs.glassSession,
            FixtureCatalog.IDs.ramenSession,
            FixtureCatalog.IDs.meetingSession,
            FixtureCatalog.IDs.liveSession,
            FixtureCatalog.IDs.longSession,
            FixtureCatalog.IDs.scrolledSession,
            FixtureCatalog.IDs.findSession,
            FixtureCatalog.IDs.tripPage,
            FixtureCatalog.IDs.packingPage,
            FixtureCatalog.IDs.glassPage,
            FixtureCatalog.IDs.roadmapPage,
            FixtureCatalog.IDs.boardPage,
            FixtureCatalog.IDs.meetingPage,
            FixtureCatalog.IDs.draftPage,
            FixtureCatalog.IDs.appProject,
            FixtureCatalog.IDs.studyProject,
            FixtureCatalog.IDs.travelGroup,
            FixtureCatalog.IDs.workGroup,
        ]
        for id in ids { XCTAssertTrue(ChatLink.isLinkId(id), "invalid link id: \(id)") }

        XCTAssertTrue(misses.items.isEmpty, "unexpected fixture misses: \(misses.items)")
    }

    func testGuestGets401FromAuthenticatedSettingsRoutes() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .guest, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let api = makeApi(transport, baseUrl: FixtureMode.baseURL)
        let accountApi = AccountApi(http: api.http)

        let account = try await api.account()
        XCTAssertNil(account.user)
        XCTAssertTrue(account.configured)

        let planErr = await errorThrown(try await accountApi.plan()) as? ApiException
        XCTAssertEqual(planErr?.status, 401)
        let instrErr = await errorThrown(try await accountApi.customInstructions()) as? ApiException
        XCTAssertEqual(instrErr?.status, 401)
        let iconErr = await errorThrown(try await accountApi.accountAppIcon()) as? ApiException
        XCTAssertEqual(iconErr?.status, 401)
        XCTAssertTrue(misses.items.isEmpty)
    }

    func testAppLanguageOverridePreservedInAccountResponse() async throws {
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG, appLanguage: "ar")
        let transport = FixtureTransport(catalog: catalog)
        let api = makeApi(transport, baseUrl: FixtureMode.baseURL)
        let account = try await api.account()
        XCTAssertEqual(account.user?.locale, "ar")
    }

    func testEditorPagesMatchWorkspacePayload() async throws {
        let catalog = FixtureCatalog(now: Self.fixedNow, image: Self.samplePNG)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let notes = try await api.notes()

        XCTAssertEqual(Set(FixtureCatalog.editorPages.keys), Set(notes.pages.map(\.id)))
        for page in notes.pages {
            let editorPage = try XCTUnwrap(FixtureCatalog.editorPages[page.id])
            XCTAssertEqual(editorPage.title, page.title, page.id)
            XCTAssertEqual(editorPage.icon, page.icon, page.id)
            XCTAssertEqual(editorPage.kind, page.kind, page.id)
        }

        let locked = try XCTUnwrap(notes.pages.first { $0.id == FixtureCatalog.IDs.glassPage })
        XCTAssertTrue(locked.locked)
        XCTAssertTrue(locked.shareEnabled)
        let share = try await api.getShare(id: locked.id)
        XCTAssertTrue(share.enabled)
    }

    func testStoreStoryDecodesWithZeroMissesAndNoPlaceholderContent() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG, story: .store)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let api = makeApi(transport, baseUrl: FixtureMode.baseURL)
        let projectsApi = ProjectsApi(http: api.http)

        let account = try await api.account()
        XCTAssertEqual(account.user?.name, "Alex")
        let sessions = try await api.sessions()
        XCTAssertEqual(Set(sessions.map(\.id)).count, sessions.count)
        for session in sessions {
            XCTAssertTrue(ChatLink.isLinkId(session.id), session.id)
            let messages = try await api.messages(sessionId: session.id)
            XCTAssertEqual(messages.map(\.role), ["USER", "ASSISTANT"], session.id)
            XCTAssertFalse(Activity.parseStored(messages[1].activity).isEmpty, session.id)
        }
        for id in [FixtureStoreData.IDs.photosynthesisSession, FixtureStoreData.IDs.mitosisSession, FixtureStoreData.IDs.jlptSession] {
            XCTAssertTrue(sessions.contains { $0.id == id }, id)
        }

        let projects = try await projectsApi.projects()
        XCTAssertEqual(projects.map(\.name), ["Biology", "Japanese"])
        for project in projects {
            let detail = try await projectsApi.projectDetail(id: project.id)
            XCTAssertEqual(detail.name, project.name)
        }
        XCTAssertTrue(sessions.compactMap(\.projectId).allSatisfy { id in projects.contains { $0.id == id } })

        // 编辑页能打开的页面和工作区列表一致；CI 把种子页面建成这两个 ID。
        let notes = try await api.notes()
        XCTAssertEqual(Set(FixtureStoreData.editorPages.keys), Set(notes.pages.map(\.id)))
        for page in notes.pages {
            XCTAssertTrue(ChatLink.isLinkId(page.id), page.id)
            let editorPage = try XCTUnwrap(FixtureCatalog.editorPage(page.id))
            XCTAssertEqual(editorPage.title, page.title, page.id)
            XCTAssertEqual(editorPage.icon, page.icon, page.id)
            XCTAssertEqual(editorPage.kind, page.kind, page.id)
        }
        XCTAssertEqual(FixtureCatalog.editorPage(FixtureStoreData.IDs.board)?.kind, .whiteboard)
        XCTAssertEqual(FixtureCatalog.editorPage(FixtureStoreData.IDs.deck)?.kind, .slides)
        let recent = try await api.recentNotes()
        XCTAssertEqual(recent.prefix(2).map(\.id), [FixtureStoreData.IDs.board, FixtureStoreData.IDs.deck])
        _ = try await api.getShare(id: FixtureStoreData.IDs.board)

        // 截图里看得到的内容没有测试用的占位字样。
        var paths = ["/api/account", "/api/sessions", "/api/chat-projects", "/api/pages", "/api/pages?recent=1"]
        paths += sessions.map { "/api/sessions/\($0.id)/messages" }
        paths += projects.map { "/api/chat-projects/\($0.id)" }
        for path in paths {
            let url = try XCTUnwrap(URL(string: FixtureMode.baseURL + path))
            let (data, response) = try await transport.send(HTTPRequest(url: url))
            XCTAssertEqual(response.statusCode, 200, path)
            let body = String(decoding: data, as: UTF8.self).lowercased()
            for word in ["fixture", "liquid glass", "kyoto"] {
                XCTAssertFalse(body.contains(word), "\(path) contains \(word)")
            }
        }
        XCTAssertTrue(misses.items.isEmpty, "unexpected fixture misses: \(misses.items)")
    }

    func testStandardStoryIsUnchangedByDefault() async throws {
        let catalog = FixtureCatalog(now: Self.fixedNow, image: Self.samplePNG)
        XCTAssertEqual(catalog.story, .standard)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let sessions = try await api.sessions()
        XCTAssertEqual(sessions.first?.id, FixtureCatalog.IDs.kyotoSession)
    }

    func testChatStreamYieldsEventsAndHoldsOpenUntilCancelled() async throws {
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG, streamHoldsOpen: true)
        let transport = FixtureTransport(catalog: catalog)
        let api = makeApi(transport, baseUrl: FixtureMode.baseURL)

        var sawStarted = false
        var sawActivity = false
        var text = ""
        var streamFinished = false
        let streamTask = Task {
            let request = ChatRequest(message: FixtureCatalog.Prompts.streaming, sessionId: nil, model: "gpt-6-luna", reasoning: "medium")
            for try await event in api.streamChat(request) {
                switch event {
                case .started(let sid):
                    XCTAssertEqual(sid, FixtureCatalog.IDs.liveSession)
                    sawStarted = true
                case .activity:
                    sawActivity = true
                case .imageGenerating:
                    XCTFail("The text-only fixture should not start image generation")
                case .delta(let chunk):
                    text += chunk
                case .done:
                    break
                }
            }
            streamFinished = true
        }

        // 等流吐完所有分块，验证它真的保持打开不自动结束。
        for _ in 0..<100 {
            if sawStarted && sawActivity && text.contains("Liquid Glass") { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertTrue(sawStarted)
        XCTAssertTrue(sawActivity)
        XCTAssertTrue(text.contains("Liquid Glass"))

        try await Task.sleep(for: .milliseconds(120))
        // 任务仍在等待，说明流还开着。
        XCTAssertFalse(streamFinished)
        streamTask.cancel()
        _ = await streamTask.result
    }

    func testStreamedPromptCompletesWhileHoldOpenEnabled() async throws {
        let catalog = FixtureCatalog(now: Self.fixedNow, image: Self.samplePNG, streamHoldsOpen: true)
        let api = makeApi(FixtureTransport(catalog: catalog), baseUrl: FixtureMode.baseURL)
        let request = ChatRequest(message: FixtureCatalog.Prompts.streamed, sessionId: nil, model: "gpt-6-luna", reasoning: "medium")
        var streamedText = ""
        var finished = false
        let streamTask = Task {
            for try await event in api.streamChat(request) {
                if case .delta(let chunk) = event { streamedText += chunk }
            }
            finished = true
        }
        defer { streamTask.cancel() }

        for _ in 0..<200 {
            if finished { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        guard finished else {
            XCTFail("The completed-stream prompt did not finish.")
            return
        }
        try await streamTask.value

        XCTAssertTrue(streamedText.contains("Liquid Glass"))
        let history = try await api.messages(sessionId: FixtureCatalog.IDs.liveSession)
        XCTAssertEqual(history.first?.content, FixtureCatalog.Prompts.streamed)
        XCTAssertEqual(history.last?.content, streamedText)
    }

    /// 截图场景 chat-regenerate、消息列表视图身份（`ChatUiState.conversationId`）和分段（`ChatTailSplit`）依赖的行为。
    func testFindStressSessionCountsToTheCapForTheNarrowFindScreenshot() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let resourcesDir = directory.appendingPathComponent("res-find", isDirectory: true)
        try FileManager.default.createDirectory(at: resourcesDir, withIntermediateDirectories: true)
        let env = AppEnvironment(
            config: AppConfig(baseURL: FixtureMode.baseURL, siteURL: FixtureMode.siteURL, googleIOSClientId: "fixture"),
            resources: try XCTUnwrap(Bundle(path: resourcesDir.path)),
            defaults: defaults,
            dataDirectory: directory.appendingPathComponent("data-find", isDirectory: true),
            transport: transport,
            systemLanguages: { ["en"] },
            l10n: L10n()
        )
        env.start()
        defer { env.stop() }
        let chat = env.chat
        try await waitUntil { !chat.state.sessionsLoading }
        // 聊天列表里没有它（别的截图不受影响），按 ID 打开。
        XCTAssertFalse(chat.state.sessions.contains { $0.id == FixtureCatalog.IDs.findSession })
        chat.openSession(FixtureCatalog.IDs.findSession)
        try await waitUntil { !chat.state.messagesLoading && chat.state.messages.count == 2 }

        // chat-find-narrow：查 step 数到上限，往回跳两处是最长的计数 "4999/5000"。
        let find = ChatFindModel()
        find.open()
        find.setQuery(FixtureCatalog.Prompts.findStress, messages: chat.state.messages, systemText: env.systemText)
        XCTAssertEqual(find.state.count, ChatFind.maxMatches)
        XCTAssertEqual(find.state.position, "1/5000")
        find.step(forward: false)
        XCTAssertEqual(find.state.position, "5000/5000")
        XCTAssertEqual(find.state.current?.occurrence, 4997)
        find.step(forward: false)
        XCTAssertEqual(find.state.position, "4999/5000")
        XCTAssertEqual(find.state.current?.occurrence, 4996)
        let tick = find.revealTick
        find.setQuery(FixtureCatalog.Prompts.findStress, messages: chat.state.messages, systemText: env.systemText)
        XCTAssertEqual(find.state.position, "4999/5000")
        XCTAssertEqual(find.revealTick, tick)
        XCTAssertTrue(misses.items.isEmpty, "unexpected fixture misses: \(misses.items)")
    }

    func testChatListIdentityAndRegenerateFixture() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let resourcesDir = directory.appendingPathComponent("res", isDirectory: true)
        try FileManager.default.createDirectory(at: resourcesDir, withIntermediateDirectories: true)
        let env = AppEnvironment(
            config: AppConfig(baseURL: FixtureMode.baseURL, siteURL: FixtureMode.siteURL, googleIOSClientId: "fixture"),
            resources: try XCTUnwrap(Bundle(path: resourcesDir.path)),
            defaults: defaults,
            dataDirectory: directory.appendingPathComponent("data", isDirectory: true),
            transport: transport,
            systemLanguages: { ["en"] },
            l10n: L10n()
        )
        env.start()
        defer { env.stop() }
        let chat = env.chat
        try await waitUntil { !chat.state.sessionsLoading }

        // 换对话换一个值（缓存里有、直接换进来的也算）；再点开着的聊天不算。
        chat.openSession(FixtureCatalog.IDs.glassSession)
        try await waitUntil { !chat.state.messagesLoading && !chat.state.messages.isEmpty }
        chat.openSession(FixtureCatalog.IDs.kyotoSession)
        try await waitUntil { !chat.state.messagesLoading && chat.state.messages.count == 6 }
        let kyoto = chat.state.conversationId
        chat.openSession(FixtureCatalog.IDs.kyotoSession)
        XCTAssertEqual(chat.state.conversationId, kyoto)
        chat.openSession(FixtureCatalog.IDs.glassSession)
        XCTAssertFalse(chat.state.messagesLoading)
        XCTAssertNotEqual(chat.state.conversationId, kyoto)

        // 追加、新聊天拿到会话 ID、回答结束后的对账（换 ID 沿用 key）都不换值。
        chat.newChat()
        let fresh = chat.state.conversationId
        chat.send(FixtureCatalog.Prompts.streamed)
        try await waitUntil { chat.state.activeSessionId == FixtureCatalog.IDs.liveSession && !chat.state.sending }
        try await waitUntil { chat.state.messages.last.map { !$0.id.hasPrefix("local-") } == true }
        XCTAssertEqual(chat.state.conversationId, fresh)

        chat.openSession(FixtureCatalog.IDs.longSession)
        try await waitUntil { !chat.state.messagesLoading && chat.state.messages.count == 4 }
        let long = chat.state.conversationId
        let split = ChatTailSplit()
        XCTAssertEqual(split.historyCount(chat.state.messages), 2)

        // 重新生成长回答：条数不变、保持生成中；换上来的回答不进懒加载栈。
        let answer = try XCTUnwrap(chat.state.messages.last)
        XCTAssertGreaterThan(answer.content.split(separator: "\n").count, 40)
        chat.regenerate(answer.id)
        try await waitUntil { chat.state.messages.last.map { $0.id != answer.id && $0.content.contains("Liquid Glass") } == true }
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertTrue(chat.state.sending)
        XCTAssertEqual(chat.state.messages.count, 4)
        XCTAssertEqual(split.historyCount(chat.state.messages), 2)
        XCTAssertEqual(chat.state.conversationId, long)

        // 同一批截图先重新生成、再拍聊天滚动时，后者仍然有完整的长回答。
        chat.openSession(FixtureCatalog.IDs.scrolledSession)
        try await waitUntil { !chat.state.messagesLoading && chat.state.messages.count == 4 }
        XCTAssertEqual(chat.state.messages.last?.content, answer.content)
        XCTAssertNotEqual(chat.state.messages.last?.id, answer.id)
        XCTAssertTrue(misses.items.isEmpty, "unexpected fixture misses: \(misses.items)")

        // 收尾：这个回答的流一直开着。换身份当场取消所有的流（停止键要等满服务端的时限）。
        chat.onIdentityChanged()
        XCTAssertTrue(chat.state.generatingSessionIds.isEmpty)
        try await waitUntil { !chat.state.sessionsLoading }
    }

    private func waitUntil(_ condition: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
        for _ in 0..<400 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("condition was not met in time", file: file, line: line)
    }

    func testUnknownHostTriggersOnMissAndReturns404() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let request = HTTPRequest(url: URL(string: "https://app.notefable.com/api/sessions")!)
        let (_, response) = try await transport.send(request)
        XCTAssertEqual(response.statusCode, 404)
        XCTAssertEqual(misses.items, ["GET /api/sessions"])
    }

    func testAppEnvironmentStartsAndLoadsWithFixtureTransport() async throws {
        let misses = MissRecorder()
        let catalog = FixtureCatalog(account: .signedIn, now: Self.fixedNow, image: Self.samplePNG)
        let transport = FixtureTransport(catalog: catalog) { misses.add($0) }
        let resourcesDir = directory.appendingPathComponent("res", isDirectory: true)
        try FileManager.default.createDirectory(at: resourcesDir, withIntermediateDirectories: true)
        let bundle = try XCTUnwrap(Bundle(path: resourcesDir.path))
        let config = AppConfig(baseURL: FixtureMode.baseURL, siteURL: FixtureMode.siteURL, googleIOSClientId: "fixture")

        let env = AppEnvironment(
            config: config,
            resources: bundle,
            defaults: defaults,
            dataDirectory: directory.appendingPathComponent("data", isDirectory: true),
            transport: transport,
            systemLanguages: { ["en"] },
            l10n: L10n()
        )
        env.start()
        defer { env.stop() }

        for _ in 0..<200 {
            if env.account.state.loaded && !env.chat.state.sessionsLoading && !env.chat.state.models.isEmpty && !env.sidebar.state.projects.isEmpty {
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        await env.sidebar.idle()
        await env.account.idle()

        XCTAssertTrue(env.account.state.loaded)
        XCTAssertEqual(env.account.state.user?.email, "fixture@example.com")
        XCTAssertFalse(env.chat.state.sessions.isEmpty)
        XCTAssertFalse(env.chat.state.models.isEmpty)
        XCTAssertFalse(env.sidebar.state.projects.isEmpty)
        XCTAssertTrue(misses.items.isEmpty, "unexpected misses during startup: \(misses.items)")
    }
}

private final class MissRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [String] = []
    var items: [String] { lock.withLock { recorded } }
    func add(_ item: String) { lock.withLock { recorded.append(item) } }
}
#endif
