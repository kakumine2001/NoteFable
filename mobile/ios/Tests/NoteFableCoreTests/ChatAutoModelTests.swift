import Foundation
import XCTest
@testable import NoteFableCore

final class ChatAutoModelTests: XCTestCase {
    private func registry() throws -> ModelsResponse {
        try NoteFableJson.decodeFromString(ModelsResponse.self, #"""
        {
            "defaultModel": "b",
            "models": [
                {"id":"a","label":"Model A","reasoningEfforts":["low","medium","high"]},
                {"id":"b","label":"Model B","reasoningEfforts":["low","high"],"defaultReasoning":"high"}
            ],
            "autoModel": {
                "id":"auto","provider":"auto","label":"Auto","supportsImageInput":true,"supportsWebSearch":true,
                "reasoningEfforts":["medium"],"defaultReasoning":"medium"
            }
        }
        """#)
    }

    @MainActor
    func testAutoIsOnlyOfferedWhenAdvertisedAndRealModelDefaultsStayIntact() async throws {
        let clock = ChatTestClock()
        let models = try registry()
        XCTAssertEqual(models.defaultModel, "b")
        XCTAssertEqual(models.models.map(\.id), ["a", "b"])
        let vm = makeChatViewModel(ChatFakeBackend(models: models), clock: clock)
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.models.map(\.id), ["auto", "a", "b"])
        XCTAssertEqual(vm.state.selectedModel?.selectionLabel, L("model_auto"))
        XCTAssertNil(vm.state.selectedReasoning)
        XCTAssertTrue(vm.state.supportsImages)
        XCTAssertEqual(vm.state.applyingModel(to: ChatRequest(message: "hi")).webSearch, "auto")

        let settings = ChatMemorySettings(modelId: "auto")
        for field in ["", #","autoModel":null"#, #","autoModel":{"id":"a","label":"Invalid"}"#, #","autoModel":false"#] {
            let old = try NoteFableJson.decodeFromString(ModelsResponse.self,
                #"{"defaultModel":"b","models":[{"id":"a","label":"A"},{"id":"b","label":"B"}]\#(field)}"#)
            let legacy = makeChatViewModel(ChatFakeBackend(models: old), clock: clock, settings: settings, bundledModels: { models })
            await clock.advanceUntilIdle()
            XCTAssertEqual(legacy.state.models.map(\.id), ["a", "b"])
            XCTAssertEqual(legacy.state.selectedModel?.id, "b")
            XCTAssertEqual(settings.modelId, "auto")
        }
    }

    @MainActor
    func testManualPreferenceSurvivesAutoAndRelaunchWithoutSendingThePlaceholder() async throws {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: try registry())
        let settings = ChatMemorySettings(modelId: "a", reasoning: "high")
        let vm = makeChatViewModel(backend, clock: clock, settings: settings)
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.selectedModel?.id, "a")
        XCTAssertEqual(vm.state.selectedReasoning, "high")
        vm.selectModel("auto")
        vm.selectReasoning("medium")
        XCTAssertEqual(settings.modelId, "auto")
        XCTAssertNil(vm.state.selectedReasoning)
        XCTAssertEqual(settings.reasoning, "high")

        let reopened = makeChatViewModel(backend, clock: clock, settings: settings)
        await clock.advanceUntilIdle()
        XCTAssertEqual(reopened.state.selectedModel?.id, "auto")
        XCTAssertNil(reopened.state.selectedReasoning)
        reopened.selectModel("a")
        XCTAssertEqual(reopened.state.selectedReasoning, "high")
        XCTAssertEqual(settings.modelId, "a")

        let effortOnly = ChatMemorySettings(reasoning: "low")
        let upgraded = makeChatViewModel(backend, clock: clock, settings: effortOnly)
        await clock.advanceUntilIdle()
        XCTAssertEqual(upgraded.state.selectedModel?.id, "b")
        XCTAssertEqual(upgraded.state.selectedReasoning, "low")
        upgraded.selectReasoning("high")
        XCTAssertEqual(effortOnly.modelId, "b")
        XCTAssertEqual(effortOnly.reasoning, "high")
    }

    @MainActor
    func testStoppingBeforeModelsLoadNeverSendsTheQueuedMessage() async throws {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: try registry())
        let gate = ChatDeferred<Void>()
        backend.modelsGate = gate
        let vm = makeChatViewModel(backend, clock: clock)
        vm.send("cancel this")
        await clock.settle()
        vm.stop()
        gate.complete()
        await clock.settle()
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertFalse(vm.state.sending)
        XCTAssertTrue(vm.state.messages.isEmpty)
        XCTAssertEqual(vm.draft, "cancel this")
    }

    @MainActor
    func testCanceledEditAfterNavigationKeepsTheNewerDraft() async throws {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: try registry())
        backend.sessionsHandler = { _ in [SessionSummary(id: "s", title: "Chat")] }
        backend.stored = [chatDto("u", "USER", "original"), chatDto("a", "ASSISTANT", "answer")]
        let gate = ChatDeferred<Void>()
        backend.modelsGate = gate
        let vm = makeChatViewModel(backend, clock: clock)
        await clock.settle()
        vm.openSession("s")
        await clock.settle()
        XCTAssertTrue(vm.editMessage("u", text: "my revised question"))
        await clock.settle()
        vm.stop()
        vm.newChat()
        vm.updateDraft("another thought")
        gate.complete()
        await clock.advanceUntilIdle()
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertTrue(vm.draft.contains("my revised question"))
        XCTAssertTrue(vm.draft.contains("another thought"))
        XCTAssertTrue(vm.state.messages.isEmpty)
    }

    @MainActor
    func testStoppedBeforeDispatchReusesDetachedUploads() async throws {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: try registry())
        let vm = makeChatViewModel(backend, clock: clock)
        await clock.advanceUntilIdle()
        let file = LocalFile(uri: "content://notes", name: "notes.txt", mimeType: "text/plain", size: 1200)
        vm.addFiles([file])
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.uploaded, ["ticket-0"])
        let gate = ChatDeferred<[SessionSummary]>()
        backend.sessionsHandler = { _ in try await gate.value() }
        vm.refreshSessions()
        vm.send("keep the attachment")
        await clock.settle()
        vm.stop()
        gate.complete([])
        await clock.advanceUntilIdle()
        XCTAssertTrue(backend.requests.isEmpty)
        XCTAssertEqual(vm.draft, "keep the attachment")
        XCTAssertEqual(vm.state.uploads[file.uri]?.ticket, "ticket-0")
        XCTAssertEqual(backend.uploaded, ["ticket-0"])
        XCTAssertTrue(backend.discarded.isEmpty)
        vm.removeFile(file.uri)
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.discarded, ["ticket-0"])
    }

    @MainActor
    func testRealModelNamedAutoKeepsItsManualReasoningLevel() async throws {
        let clock = ChatTestClock()
        let custom = try NoteFableJson.decodeFromString(ModelsResponse.self,
            #"{"defaultModel":"auto","models":[{"id":"auto","label":"Registered","provider":"openai","reasoningEfforts":["low","high"],"defaultReasoning":"high"}]}"#)
        let vm = makeChatViewModel(ChatFakeBackend(models: custom), clock: clock)
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.selectedModel?.selectionLabel, "Registered")
        XCTAssertEqual(vm.state.selectedReasoning, "high")
        XCTAssertEqual(vm.state.answerModelLabel("auto", reasoningEffort: nil), "Registered")
    }

    @MainActor
    func testBundledAutoReachesChatWorkspaceAndTheEmbeddedEditorWithoutReasoning() async throws {
        var bundled = try registry()
        bundled.autoModel?.supportsImageInput = false
        bundled.autoModel?.supportsWebSearch = false
        let clock = ChatTestClock()
        let vm = makeChatViewModel(ChatFakeBackend(), clock: clock, bundledModels: { bundled })
        await clock.advanceUntilIdle()
        let state = vm.state
        XCTAssertFalse(state.supportsImages)
        let model = state.selectedModel?.id
        let reasoning = state.selectedReasoning
        let server = FakeTransport()
        server.enqueue("")
        server.enqueue(#"{"page":{"id":"p1","title":"Plan"}}"#, status: 201)
        server.enqueue(#"{"page":{"id":"p2","kind":"whiteboard","title":"Flow","version":1,"createdAt":"x","updatedAt":"y"}}"#, status: 201)
        let api = makeApi(server, baseUrl: "https://example.test")
        for try await _ in api.streamChat(state.applyingModel(to: ChatRequest(message: "first"))) {}
        let form = MultipartParts(server.next())
        XCTAssertEqual(form.text("model"), "auto")
        XCTAssertNil(form.text("reasoning"))
        XCTAssertEqual(form.text("webSearch"), "off")
        _ = try await ExportApi(http: api.http).createPageFromChat(sessionId: "s", model: model, savedOn: "2026-12-16")
        _ = try await DiagramApi(http: api.http).drawDiagram(source: .note(pageId: "p1"), model: model, clientRequestId: "req-1")
        XCTAssertEqual(server.next().json?["model"], "auto")
        XCTAssertEqual(server.next().json?["model"], "auto")
        XCTAssertEqual(api.noteEmbedUrl(pageId: "p", lang: nil, model: model, reasoning: reasoning),
                       "https://example.test/note-embed?page=p&model=auto")
        XCTAssertEqual(api.slidesWizardUrl(lang: nil, model: model, reasoning: reasoning),
                       "https://example.test/note-embed?warm=1&model=auto")
        for script in [
            NoteEmbedScripts.openPage(id: "p", model: model, reasoning: reasoning),
            NoteEmbedScripts.slidesWizardOpen(source: .note(pageId: "p"), model: model, reasoning: reasoning),
            NoteEmbedScripts.aiGenerateOpen(model: model, reasoning: reasoning),
        ] {
            let command = try XCTUnwrap(script)
            XCTAssertTrue(command.contains(#""model":"auto""#))
            XCTAssertFalse(command.contains("reasoning"))
        }
    }

    @MainActor
    func testColdProjectSendAndFollowUpKeepAutoAcrossDifferentConfirmedAnswers() async throws {
        let clock = ChatTestClock()
        let backend = ChatFakeBackend(models: try registry())
        let gate = ChatDeferred<Void>()
        backend.modelsGate = gate
        backend.sessionsHandler = { call in call == 1 ? [] : [SessionSummary(id: "s", title: "Topic", projectId: "p")] }
        let vm = makeChatViewModel(backend, clock: clock)
        vm.sendWhenReady("first") { vm.newChatInProject("p") }
        await clock.settle()
        XCTAssertTrue(backend.requests.isEmpty)
        gate.complete()
        backend.events.send(.started(sessionId: "s"))
        backend.events.send(.delta(text: "first answer"))
        await clock.settle()
        XCTAssertEqual(backend.requests.first?.projectId, "p")
        XCTAssertEqual(backend.requests.first?.model, "auto")
        XCTAssertNil(backend.requests.first?.reasoning)
        XCTAssertNil(vm.state.messages.last?.modelId)
        XCTAssertNil(vm.state.messages.last?.reasoningEffort)
        backend.events.send(.done(ChatStreamDone(
            sessionId: "s", userMessageId: "u1", assistantMessageId: "a1", parentId: "root",
            versions: false, attachments: false, proposals: 0, model: "b", reasoningEffort: "HIGH"
        )))
        backend.events.close()
        await clock.advanceUntilIdle()
        XCTAssertEqual(vm.state.messages.last?.modelId, "b")
        XCTAssertEqual(vm.state.messages.last?.reasoningEffort, "HIGH")
        XCTAssertEqual(vm.state.answerModelLabel("b", reasoningEffort: "HIGH"), "Model B · \(L("reasoning_high"))")
        XCTAssertNil(vm.state.answerModelLabel("auto", reasoningEffort: "medium"))
        XCTAssertEqual(vm.state.selectedModel?.id, "auto")

        backend.events = ChatEventChannel()
        vm.send("next")
        vm.selectModel("b") // 发送已经开始，之后手选的模型只对下一轮生效。
        backend.events.send(.delta(text: "next answer"))
        backend.events.send(.done(ChatStreamDone(
            sessionId: "s", userMessageId: "u2", assistantMessageId: "a2", parentId: "a1",
            versions: false, attachments: false, proposals: 0, model: "a", reasoningEffort: "LOW"
        )))
        backend.events.close()
        await clock.advanceUntilIdle()
        XCTAssertEqual(backend.requests.last?.sessionId, "s")
        XCTAssertEqual(backend.requests.last?.model, "auto")
        XCTAssertNil(backend.requests.last?.reasoning)
        XCTAssertEqual(vm.state.messages.last?.modelId, "a")
        XCTAssertEqual(vm.state.messages.last?.reasoningEffort, "LOW")
        XCTAssertEqual(vm.state.selectedModel?.id, "b")
        XCTAssertEqual(vm.state.selectedReasoning, "high")
    }

    @MainActor
    func testEditAndRegenerationUseAutoAndKeepTheConfirmedResultIfRefreshFails() async throws {
        for edit in [true, false] {
            let clock = ChatTestClock()
            let backend = ChatFakeBackend(models: try registry())
            backend.sessionsHandler = { _ in [SessionSummary(id: "s", title: "Existing")] }
            backend.stored = [
                chatDto("u", "USER", "question"),
                MessageDto(id: "a", role: "ASSISTANT", content: "old", model: "b", reasoningEffort: "low"),
            ]
            let vm = makeChatViewModel(backend, clock: clock)
            await clock.advanceUntilIdle()
            vm.openSession("s")
            await clock.advanceUntilIdle()
            XCTAssertEqual(vm.state.messages.last?.modelId, "b")
            XCTAssertEqual(vm.state.messages.last?.reasoningEffort, "low")
            XCTAssertEqual(vm.state.selectedModel?.id, "auto")
            backend.messagesError = ChatTestError("offline")
            if edit { XCTAssertTrue(vm.editMessage("u", text: "new")) } else { vm.regenerate("a") }
            XCTAssertNil(vm.state.messages.last?.modelId)
            backend.events.send(.delta(text: "new answer"))
            backend.events.send(.done(ChatStreamDone(
                sessionId: "s", userMessageId: "u", assistantMessageId: "a2", versions: true, model: "a", reasoningEffort: "HIGH"
            )))
            backend.events.close()
            await clock.advanceUntilIdle()
            let request = try XCTUnwrap(backend.requests.first)
            XCTAssertEqual(request.model, "auto")
            XCTAssertNil(request.reasoning)
            XCTAssertEqual(request.edit, edit ? "u" : nil)
            XCTAssertEqual(request.regenerate, edit ? nil : "a")
            XCTAssertEqual(vm.state.messages.last?.modelId, "a")
            XCTAssertEqual(vm.state.messages.last?.reasoningEffort, "HIGH")
            XCTAssertEqual(vm.state.selectedModel?.id, "auto")
        }
    }
}
