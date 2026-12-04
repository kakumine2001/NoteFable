import Foundation
import XCTest
@testable import NoteFableCore

@MainActor
private final class SwrAccountBackend: AccountBackend {
    var user: AccountUser? = AccountUser(name: "Alice", googleName: "Alice", email: "alice@example.test")

    func account() async throws -> AccountResponse {
        AccountResponse(configured: true, user: user, googleClientId: "cid")
    }

    func nativeSignInNonce() async throws -> String { "n1" }
    func nativeSignIn(idToken: String) async throws {}
    func emailSignInStart(email: String, locale: String) async throws {}
    func emailSignInVerify(email: String, code: String) async throws {}
    func signOut() async throws { user = nil }
    func deleteAccount() async throws { user = nil }
}

@MainActor
private final class SwrProfileBackend: AccountProfileBackend {
    var planValue = PlanInfo(
        plan: "pro",
        usage: ["chat": PlanUsage(used: 5, limit: 2000, period: "month")]
    )
    var instructions: String? = "Be concise."
    var gate: TestGate?
    var failLoad = false
    var planCalls = 0
    var instructionsCalls = 0

    func updateProfile(_ edit: ProfileEdit) async throws -> AccountUser {
        AccountUser(name: "Alice", googleName: "Alice", email: "alice@example.test")
    }

    func uploadAvatar(bytes: Data, mimeType: String) async throws -> AccountUser {
        AccountUser(name: "Alice", googleName: "Alice", email: "alice@example.test")
    }

    func plan() async throws -> PlanInfo {
        planCalls += 1
        let currentGate = gate
        gate = nil
        await currentGate?.pass()
        if failLoad { throw TestIOError() }
        return planValue
    }

    func customInstructions() async throws -> String? {
        instructionsCalls += 1
        let currentGate = gate
        gate = nil
        await currentGate?.pass()
        if failLoad { throw TestIOError() }
        return instructions
    }

    func saveCustomInstructions(_ instructions: String) async throws -> String? {
        self.instructions = instructions
        return instructions
    }
}

@MainActor
private final class SwrChatHost: SidebarChatHost {
    var sidebarChat = SidebarChatSnapshot()
    var navigationCount = 0

    func patchSessions(_ transform: ([SessionSummary]) -> [SessionSummary]) {}
    func onSessionDeleted(_ id: String) {}
    func openCreatedSession(_ session: SessionSummary) {}
    func addCreatedSession(_ session: SessionSummary) {}
}

@MainActor
private final class SwrSessionsBackend: SessionsBackend {
    func updateSession(id: String, title: String?, pinned: Bool?, project: ProjectChange?) async throws {}
    func deleteSession(id: String) async throws {}
    func createSession(projectId: String?) async throws -> SessionSummary {
        SessionSummary(id: "s1", title: "New chat", projectId: projectId)
    }
    func reorderSession(id: String, targetId: String, after: Bool) async throws -> [SessionOrderUpdate] { [] }
}

@MainActor
private final class SwrProjectsBackend: ProjectsBackend {
    var detail = ChatProjectDetail(
        id: "p1",
        name: "Launch",
        instructions: "Stay brief.",
        notes: [ChatProjectNote(id: "n1", title: "Spec", icon: "📄", kind: .note)]
    )
    var pages = [
        NotePageSummary(id: "n1", title: "Spec", icon: "📄"),
        NotePageSummary(id: "n2", title: "Notes", icon: nil),
    ]
    var detailGate: TestGate?
    var pagesGate: TestGate?
    var failLoad = false

    func projects() async throws -> [ChatProjectSummary] {
        [ChatProjectSummary(id: "p1", name: "Launch", noteCount: 1, hasInstructions: true)]
    }

    func createProject(name: String) async throws -> ChatProjectSummary {
        ChatProjectSummary(id: "p2", name: name)
    }

    func renameProject(id: String, name: String) async throws -> ChatProjectSummary {
        ChatProjectSummary(id: id, name: name)
    }

    func deleteProject(id: String) async throws {}

    func projectDetail(id: String) async throws -> ChatProjectDetail {
        await detailGate?.pass()
        if failLoad { throw TestIOError() }
        return detail
    }

    func updateProjectSettings(id: String, instructions: String?, noteIds: [String]?) async throws -> ChatProjectSummary {
        ChatProjectSummary(
            id: id,
            name: detail.name,
            noteCount: noteIds?.count ?? detail.notes.count,
            hasInstructions: !(instructions ?? "").isEmpty
        )
    }

    func notesForPicker() async throws -> [NotePageSummary] {
        await pagesGate?.pass()
        if failLoad { throw TestIOError() }
        return pages
    }

    func uploadProjectFile(projectId: String, filename: String, mimeType: String, data: Data) async throws -> ChatProjectFileUploadResponse {
        ChatProjectFileUploadResponse(
            file: ChatProjectFileSummary(id: "f1", filename: filename, mimeType: mimeType, size: data.count, hasText: true, isImage: false),
            project: ChatProjectSummary(id: projectId, name: detail.name, fileCount: 1)
        )
    }

    func deleteProjectFile(projectId: String, fileId: String) async throws -> ChatProjectSummary? {
        ChatProjectSummary(id: projectId, name: detail.name, fileCount: 0)
    }
}

@MainActor
private final class SwrNotesBackend: NotesBackend {
    var pages = [NotePageSummary(id: "n1", title: "Spec", icon: "📄")]
    var trashed = [NoteTrashItem(id: "t1", title: "Old Draft", icon: nil, deletedAt: "2026-12-01T00:00:00Z", purgeAt: "2026-12-31T00:00:00Z")]
    var share = NoteShareState(enabled: true, active: true, url: "https://app.notefable.com/s/abc", includeSubpages: true)
    var shareGate: TestGate?
    var reorderResult: [NoteOrderUpdate] = []
    var trashGate: TestGate?
    var failTrash = false
    var shareCalls = 0
    var trashCalls = 0

    func notes() async throws -> NotesList { NotesList(pages: pages, groups: []) }
    func createNote(parentId: String?, kind: PageKind, groupId: String?) async throws -> NotePageSummary {
        NotePageSummary(id: "new", title: "Untitled")
    }
    func trashNote(id: String) async throws -> [String] {
        pages.removeAll { $0.id == id }
        trashed.insert(NoteTrashItem(id: id, title: "Trashed \(id)", icon: nil, deletedAt: "2026-12-02T00:00:00Z", purgeAt: "2027-01-01T00:00:00Z"), at: 0)
        return [id]
    }
    func moveNote(id: String, groupId: String?) async throws -> [String] { [id] }
    func moveToPage(id: String, parentId: String?) async throws -> [NotePageSummary] {
        [NotePageSummary(id: id, title: "Spec", parentId: parentId)]
    }
    func setFavorite(id: String, favorite: Bool) async throws -> NotePageSummary {
        NotePageSummary(id: id, title: "Spec")
    }
    func updateSettings(id: String, settings: NotePageSettings) async throws -> NotePageSummary {
        NotePageSummary(id: id, title: "Spec")
    }
    func duplicate(id: String) async throws -> DuplicateResult { fatalError("unused") }
    func reorderNote(id: String, targetId: String, after: Bool) async throws -> [NoteOrderUpdate] { reorderResult }
    func createGroup(name: String) async throws -> NoteGroupSummary { NoteGroupSummary(id: "g", name: name) }
    func renameGroup(id: String, name: String) async throws -> NoteGroupSummary { NoteGroupSummary(id: id, name: name) }
    func deleteGroup(id: String) async throws {}
    func trash() async throws -> [NoteTrashItem] {
        trashCalls += 1
        let snapshot = trashed
        let currentGate = trashGate
        trashGate = nil
        await currentGate?.pass()
        if failTrash { throw TestIOError() }
        return snapshot
    }
    func restoreNote(id: String) async throws -> [NotePageSummary] {
        trashed.removeAll { $0.id == id }
        return [NotePageSummary(id: id, title: "Old Draft")]
    }
    func deleteForever(id: String) async throws -> [String] {
        trashed.removeAll { $0.id == id }
        return [id]
    }
    func emptyTrash(before: String) async throws { trashed.removeAll() }
    func exportNote(id: String) async throws -> ExportedNote { ExportedNote(fileName: "n.md", markdown: "") }
    func importMarkdown(files: [ImportMarkdownFile], groupId: String?) async throws -> [NotePageSummary] { [] }
    func getShare(id: String) async throws -> NoteShareState {
        shareCalls += 1
        let snapshot = share
        let currentGate = shareGate
        shareGate = nil
        await currentGate?.pass()
        return snapshot
    }
    func updateShare(id: String, patch: NoteSharePatch) async throws -> ShareUpdateResult {
        var updated = share
        if let enabled = patch.enabled {
            updated.enabled = enabled
            updated.active = enabled
        }
        if let includeSubpages = patch.includeSubpages {
            updated.includeSubpages = includeSubpages
        }
        if let excludeFromParent = patch.excludeFromParent {
            updated.excludeFromParent = excludeFromParent
        }
        share = updated
        return ShareUpdateResult(share: updated, page: NotePageSummary(id: id, title: "Spec", shareEnabled: updated.active))
    }
    nonisolated func noteEmbedUrl(pageId: String, lang: String?, model: String?, reasoning: String?, theme: String?, reveal: String?) -> String {
        "https://example.test/note-embed?page=\(pageId)"
    }
}

@MainActor
final class DialogCacheSwrTests: XCTestCase {
    func testSettingsPlanAndInstructionsCacheHitPreservesEditsAndClearsOnSignOut() async {
        let accountApi = SwrAccountBackend()
        let profileApi = SwrProfileBackend()
        let vm = AccountViewModel(backend: accountApi, profile: profileApi)
        await vm.idle()

        XCTAssertNil(vm.cachedPlan())
        XCTAssertNil(vm.cachedCustomInstructions())

        _ = await vm.loadPlan()
        _ = await vm.loadCustomInstructions()
        XCTAssertEqual(vm.cachedPlan()?.plan, "pro")
        XCTAssertEqual(vm.cachedCustomInstructions(), "Be concise.")

        // Case (c): PlanSettingsModel opens with cached plan (unverified), surfaces error on refresh failure, and recovers on retry.
        profileApi.failLoad = true
        let planModel = PlanSettingsModel(initialPlan: vm.cachedPlan(), load: { await vm.loadPlan() })
        XCTAssertEqual(planModel.state.plan?.plan, "pro")
        XCTAssertFalse(planModel.state.verified)
        await planModel.idle()
        XCTAssertNil(planModel.state.plan)
        XCTAssertFalse(planModel.state.verified)
        XCTAssertNotNil(planModel.state.loadError)

        profileApi.failLoad = false
        planModel.retry()
        await planModel.idle()
        XCTAssertEqual(planModel.state.plan?.plan, "pro")
        XCTAssertTrue(planModel.state.verified)
        XCTAssertNil(planModel.state.loadError)

        // Rule A: billing invalidation while loadPlan() is in flight does not drop response or refetch, and skips stale cache write.
        let planGate = TestGate()
        profileApi.gate = planGate
        profileApi.planValue = PlanInfo(plan: "free", usage: [:])
        let planCallsBefore = profileApi.planCalls
        let planLoad = Task { await vm.loadPlan() }
        await planGate.entered()
        vm.invalidateCachedPlan()
        XCTAssertNil(vm.cachedPlan())
        planGate.open()
        let loadedPlanResult = await planLoad.value
        XCTAssertEqual(try? loadedPlanResult.get().plan, "free")
        XCTAssertNil(vm.cachedPlan())
        XCTAssertEqual(profileApi.planCalls, planCallsBefore + 1)

        // Rule E: retrying after a purchase does not blank the displayed plan while loading; failure still transitions to State 3.
        let retryGate = TestGate()
        profileApi.gate = retryGate
        profileApi.failLoad = true
        planModel.retry()
        XCTAssertEqual(planModel.state.plan?.plan, "pro")
        await retryGate.entered()
        retryGate.open()
        await planModel.idle()
        XCTAssertNil(planModel.state.plan)
        XCTAssertFalse(planModel.state.verified)
        XCTAssertNotNil(planModel.state.loadError)

        // Case (c): SettingsDialogModel shows cached instructions (unverified, edits ignored), surfaces error on failure, and recovers on retry.
        let instrGate = TestGate()
        profileApi.gate = instrGate
        profileApi.failLoad = true
        let settings = SettingsDialogModel(account: vm, onSignOut: {}, deleteAccount: { nil }, onClose: {})
        XCTAssertEqual(settings.state.initial, "Be concise.")
        XCTAssertEqual(settings.state.instructions, "Be concise.")
        XCTAssertFalse(settings.state.verified)
        await instrGate.entered()
        settings.setInstructions("Blocked before verified")
        XCTAssertEqual(settings.state.instructions, "Be concise.")
        instrGate.open()
        await settings.idle()
        XCTAssertNil(settings.state.initial)
        XCTAssertFalse(settings.state.verified)
        XCTAssertNotNil(settings.state.loadError)

        profileApi.failLoad = false
        profileApi.instructions = "Server updated."
        settings.retryLoad()
        await settings.idle()
        XCTAssertEqual(settings.state.initial, "Server updated.")
        XCTAssertEqual(settings.state.instructions, "Server updated.")
        XCTAssertTrue(settings.state.verified)
        XCTAssertNil(settings.state.loadError)
        settings.setInstructions("User edit after verified")
        XCTAssertEqual(settings.state.instructions, "User edit after verified")

        // Rule A: save mid-flight during loadCustomInstructions() skips stale cache write without refetching.
        let midSaveGate = TestGate()
        profileApi.gate = midSaveGate
        profileApi.instructions = "Stale text"
        let instrCallsBefore = profileApi.instructionsCalls
        let instrLoad = Task { await vm.loadCustomInstructions() }
        await midSaveGate.entered()
        let saveErr = await vm.saveCustomInstructions("  Use bullet points.  ")
        XCTAssertNil(saveErr)
        XCTAssertEqual(vm.cachedCustomInstructions(), "Use bullet points.")
        midSaveGate.open()
        _ = await instrLoad.value
        XCTAssertEqual(vm.cachedCustomInstructions(), "Use bullet points.")
        XCTAssertEqual(profileApi.instructionsCalls, instrCallsBefore + 1)

        // In-flight load from previous identity must not repopulate cache after sign-out.
        let signOutGate = TestGate()
        profileApi.gate = signOutGate
        let inFlight = Task { await vm.loadCustomInstructions() }
        await signOutGate.entered()
        vm.signOut(clearDeviceChoice: {}, onSignedOut: {})
        await vm.idle()
        XCTAssertNil(vm.cachedPlan())
        XCTAssertNil(vm.cachedCustomInstructions())
        signOutGate.open()
        _ = await inFlight.value
        XCTAssertNil(vm.cachedCustomInstructions())
    }

    func testProjectSettingsCacheReusesWorkspacePagesDisablesUntilVerifiedMutatesAndClears() async {
        let workspacePages = [ChatProjectNote(id: "n1", title: "Spec", icon: "📄", kind: .note)]
        let projects = SwrProjectsBackend()
        let sidebar = SidebarViewModel(
            sessions: SwrSessionsBackend(),
            projectsApi: projects,
            chat: SwrChatHost(),
            workspacePages: { workspacePages }
        )
        await sidebar.idle()

        XCTAssertEqual(sidebar.cachedPickerPages()?.count, 1)

        // Populate detail cache.
        _ = await sidebar.loadProjectDetail("p1")
        XCTAssertEqual(sidebar.cachedProjectSettings("p1")?.detail.instructions, "Stay brief.")

        // Case (c): ProjectSettingsModel opens with cached data (unverified, writes blocked), surfaces error on failure, and recovers on retry.
        let detailGate = TestGate()
        let pagesGate = TestGate()
        projects.detailGate = detailGate
        projects.pagesGate = pagesGate
        projects.failLoad = true
        let model = ProjectSettingsModel(
            project: ChatProjectSummary(id: "p1", name: "Launch"),
            sidebar: sidebar,
            onClose: {}
        )
        XCTAssertNotNil(model.state.loaded)
        XCTAssertEqual(model.state.instructions, "Stay brief.")
        XCTAssertFalse(model.state.verified)
        XCTAssertFalse(model.canEdit)
        XCTAssertFalse(model.canSave)
        await detailGate.entered()
        await pagesGate.entered()
        model.setInstructions("Blocked before verified")
        model.toggle(ChatProjectNote(id: "n2", title: "Notes", icon: nil, kind: .note))
        XCTAssertEqual(model.state.instructions, "Stay brief.")
        XCTAssertEqual(model.state.selected.map(\.id), ["n1"])
        detailGate.open()
        pagesGate.open()
        await model.idle()

        XCTAssertNil(model.state.loaded)
        XCTAssertFalse(model.state.verified)
        XCTAssertNotNil(model.state.loadError)

        // Retry succeeds -> adopts fresh server detail/pages and enables editing.
        projects.detailGate = nil
        projects.pagesGate = nil
        projects.failLoad = false
        projects.detail.instructions = "Server updated"
        projects.detail.notes = [ChatProjectNote(id: "n1", title: "Spec v2", icon: "📘", kind: .note)]
        projects.pages = [
            NotePageSummary(id: "n1", title: "Spec v2", icon: "📘"),
            NotePageSummary(id: "n2", title: "Notes", icon: nil),
        ]
        model.retry()
        await model.idle()

        XCTAssertTrue(model.state.verified)
        XCTAssertTrue(model.canEdit)
        XCTAssertTrue(model.canSave)
        XCTAssertNil(model.state.loadError)
        XCTAssertEqual(model.state.instructions, "Server updated")
        XCTAssertEqual(model.state.selected.map(\.id), ["n1"])
        XCTAssertEqual(model.state.selected.first?.title, "Spec v2")

        // Mutations update cached project detail immediately.
        let saveErr = await sidebar.saveProjectSettings("p1", ProjectSettingsChanges(instructions: "Saved instructions", noteIds: nil))
        XCTAssertNil(saveErr)
        XCTAssertEqual(sidebar.cachedProjectDetail("p1")?.instructions, "Saved instructions")

        let uploaded = await sidebar.uploadProjectFile(projectId: "p1", filename: "doc.pdf", mimeType: "application/pdf", data: Data([1, 2]))
        XCTAssertNil(uploaded.error)
        XCTAssertEqual(sidebar.cachedProjectDetail("p1")?.files.count, 1)

        let delErr = await sidebar.deleteProjectFile(projectId: "p1", fileId: "f1")
        XCTAssertNil(delErr)
        XCTAssertEqual(sidebar.cachedProjectDetail("p1")?.files.count, 0)

        sidebar.onPagesTrashed(["n1"])
        XCTAssertEqual(sidebar.cachedProjectDetail("p1")?.notes, [])

        // Identity change clears caches and rejects late in-flight responses.
        let lateGate = TestGate()
        projects.detailGate = lateGate
        let inFlight = Task { await sidebar.loadProjectDetail("p1") }
        await lateGate.entered()
        sidebar.onIdentityChanged()
        XCTAssertNil(sidebar.cachedProjectDetail("p1"))
        lateGate.open()
        _ = await inFlight.value
        XCTAssertNil(sidebar.cachedProjectDetail("p1"))
    }

    func testTrashAndShareCacheFailureRetryMidFlightMutationRefetchAndIdentityClear() async throws {
        let backend = SwrNotesBackend()
        let vm = NotesViewModel(backend: backend)
        vm.refresh()
        await notesSettle()

        // First open of trash loads, verifies, and populates cache.
        vm.openTrash()
        await notesSettle()
        XCTAssertEqual(vm.state.trash?.items?.count, 1)
        XCTAssertEqual(vm.state.trash?.verified, true)
        XCTAssertEqual(vm.cachedTrash()?.count, 1)
        vm.closeTrash()

        // Case (c): second open shows cached items immediately (unverified), surfaces error on failure, and recovers on retry.
        backend.failTrash = true
        vm.openTrash()
        XCTAssertEqual(vm.state.trash?.items?.count, 1)
        XCTAssertEqual(vm.state.trash?.verified, false)
        await notesSettle()
        XCTAssertNil(vm.state.trash?.items)
        XCTAssertEqual(vm.state.trash?.verified, false)
        XCTAssertNotNil(vm.state.trash?.loadError)

        backend.failTrash = false
        vm.loadTrash()
        await notesSettle()
        XCTAssertEqual(vm.state.trash?.items?.count, 1)
        XCTAssertEqual(vm.state.trash?.verified, true)
        XCTAssertNil(vm.state.trash?.loadError)

        // Rule A: page trashed elsewhere while trash GET is in flight -> applies response to screen without hanging/refetching, skips stale cache write.
        let trashGate = TestGate()
        backend.trashGate = trashGate
        let callsBeforeTrash = backend.trashCalls
        vm.loadTrash(preserveExisting: true)
        await trashGate.entered()
        _ = await vm.trashNote("n1")
        trashGate.open()
        await notesSettle()
        XCTAssertEqual(backend.trashCalls, callsBeforeTrash + 1)
        XCTAssertEqual(vm.state.trash?.verified, true)
        XCTAssertNil(vm.cachedTrash())

        // Rule 2: restore is blocked while refresh is unverified, then succeeds once verified.
        let restoreGate = TestGate()
        backend.trashGate = restoreGate
        vm.loadTrash(preserveExisting: true)
        await restoreGate.entered()
        XCTAssertEqual(vm.state.trash?.verified, false)
        vm.restore("t1")
        XCTAssertTrue(backend.trashed.contains(where: { $0.id == "t1" }))
        restoreGate.open()
        await notesSettle()
        XCTAssertEqual(vm.state.trash?.verified, true)
        vm.restore("t1")
        await notesSettle()
        XCTAssertFalse(vm.state.trash?.items?.contains(where: { $0.id == "t1" }) == true)
        XCTAssertFalse(vm.cachedTrash()?.contains(where: { $0.id == "t1" }) == true)

        // Nit #8: restore when trashCache was invalidated (nil) does not repopulate an incomplete cache.
        _ = await vm.trashNote("n1")
        XCTAssertNil(vm.cachedTrash())
        vm.restore("n1")
        await notesSettle()
        XCTAssertNil(vm.cachedTrash())

        // Share cache hit, sibling invalidation on enabled / excludeFromParent mid-flight cache guard, move/reorder/drop, and trash invalidation.
        _ = try await vm.loadShare("n1")
        _ = try await vm.loadShare("child")
        XCTAssertNotNil(vm.cachedShare("n1"))
        XCTAssertNotNil(vm.cachedShare("child"))
        _ = try await vm.updateShare("n1", NoteSharePatch(enabled: false))
        XCTAssertEqual(vm.cachedShare("n1")?.active, false)
        XCTAssertNil(vm.cachedShare("child"))

        // Rule A: excludeFromParent lands while getShare("grandchild") is in flight -> returns response (single call) without caching stale share.
        _ = try await vm.loadShare("child")
        _ = try await vm.loadShare("grandchild")
        let excludeGate = TestGate()
        backend.shareGate = excludeGate
        let callsBeforeShare = backend.shareCalls
        let shareLoad = Task { try await vm.loadShare("grandchild") }
        await excludeGate.entered()
        _ = try await vm.updateShare("child", NoteSharePatch(excludeFromParent: true))
        XCTAssertNil(vm.cachedShare("grandchild"))
        excludeGate.open()
        _ = try await shareLoad.value
        XCTAssertEqual(backend.shareCalls, callsBeforeShare + 1)
        XCTAssertNil(vm.cachedShare("grandchild"))

        _ = try await vm.loadShare("n1")
        _ = await vm.moveToPage("n1", parentId: "p2")
        XCTAssertNil(vm.cachedShare("n1"))

        _ = try await vm.loadShare("n1")
        backend.reorderResult = [NoteOrderUpdate(id: "n1", position: 0, parentId: "p2", movedParent: true)]
        vm.reorder(ReorderMove(id: "n1", targetId: "n2", after: false))
        await notesSettle()
        XCTAssertNil(vm.cachedShare("n1"))

        _ = try await vm.loadShare("n1")
        vm.dropIntoGroup("n1", groupId: "g1")
        await notesSettle()
        XCTAssertNil(vm.cachedShare("n1"))

        _ = try await vm.loadShare("n1")
        _ = await vm.trashNote("n1")
        await notesSettle()
        XCTAssertNil(vm.cachedTrash())
        XCTAssertNil(vm.cachedShare("n1"))

        // Identity change clears caches.
        _ = try await vm.loadShare("n2")
        backend.trashGate = nil
        vm.openTrash()
        await notesSettle()
        vm.onIdentityChanged()
        XCTAssertNil(vm.cachedShare("n2"))
        XCTAssertNil(vm.cachedTrash())
    }
}
