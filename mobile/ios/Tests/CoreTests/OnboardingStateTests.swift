import Foundation
import XCTest
@testable import NoteFableCore

final class OnboardingStateTests: XCTestCase {
    private func resolve(
        seen: Bool = false, sessionsLoaded: Bool = true, sessionsError: Bool = false, sessions: Int = 0,
        notesLoaded: Bool = true, notesError: Bool = false, pages: Int = 0,
        active: Bool = false, note: Bool = false, draft: Bool = false, overlay: Bool = false, share: Bool = false
    ) -> OnboardingAutoAction {
        OnboardingPolicy.resolve(
            alreadySeen: seen,
            sessionsLoaded: sessionsLoaded, sessionsError: sessionsError, sessionCount: sessions,
            notesLoaded: notesLoaded, notesError: notesError, pageCount: pages,
            hasActiveSession: active, hasOpenNote: note, hasDraft: draft,
            hasOpenOverlay: overlay, hasPendingShare: share
        )
    }

    func testBothListsMustLoadSuccessfullyEvenWhenOneHasContent() {
        XCTAssertEqual(resolve(sessionsLoaded: false, pages: 1), .wait)
        XCTAssertEqual(resolve(sessionsError: true), .wait)
        XCTAssertEqual(resolve(sessions: 1, notesLoaded: false), .wait)
        XCTAssertEqual(resolve(notesError: true, pages: 1), .wait)
        XCTAssertEqual(resolve(seen: true, sessionsLoaded: false, notesError: true), .skip)
        XCTAssertEqual(resolve(), .show)
    }

    func testExistingContentTakesPrecedenceOverInterruptions() {
        XCTAssertEqual(resolve(sessions: 1, active: true), .markSeen)
        XCTAssertEqual(resolve(pages: 1, note: true), .markSeen)
        XCTAssertEqual(resolve(sessions: 1, pages: 2, share: true), .markSeen)
    }

    func testDoNotInterruptWorkInProgress() {
        XCTAssertEqual(resolve(active: true), .skip)
        XCTAssertEqual(resolve(note: true), .skip)
        XCTAssertEqual(resolve(draft: true), .skip)
        XCTAssertEqual(resolve(overlay: true), .skip)
        XCTAssertEqual(resolve(share: true), .skip)
    }

    private let suite = "OnboardingStateTests.\(UUID().uuidString)"

    override func tearDown() {
        UserDefaults.standard.removePersistentDomain(forName: suite)
        super.tearDown()
    }

    @MainActor
    private func evaluate(
        _ store: OnboardingStore, pages: Int = 0, notesError: Bool = false, overlay: Bool = false
    ) -> OnboardingAutoAction {
        store.evaluateAutoShow(
            sessionsLoaded: true, sessionsError: false, sessionCount: 0,
            notesLoaded: true, notesError: notesError, pageCount: pages,
            hasActiveSession: false, hasOpenNote: false, hasDraft: false,
            hasOpenOverlay: overlay, hasPendingShare: false
        )
    }

    @MainActor
    func testWaitAndSkipDoNotConsumeFirstRunOrResetAnOpenGuide() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let store = OnboardingStore(defaults: defaults)
        XCTAssertEqual(evaluate(store, notesError: true), .wait)
        XCTAssertEqual(evaluate(store, overlay: true), .skip)
        XCTAssertFalse(store.isPresented)
        XCTAssertFalse(store.hasSeen)
        XCTAssertEqual(evaluate(store), .show)
        XCTAssertTrue(store.isPresented)
        XCTAssertEqual(store.currentStep, 0)
        store.advance()
        XCTAssertEqual(evaluate(store), .skip)
        XCTAssertEqual(store.currentStep, 1)
        XCTAssertFalse(OnboardingStore(defaults: defaults).hasSeen)
    }

    @MainActor
    func testExistingPagesSilentlyPersistSeenAndAllowManualReplay() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let store = OnboardingStore(defaults: defaults)
        XCTAssertEqual(evaluate(store, pages: 2), .markSeen)
        XCTAssertFalse(store.isPresented)
        XCTAssertTrue(store.hasSeen)
        let nextLaunch = OnboardingStore(defaults: defaults)
        XCTAssertEqual(evaluate(nextLaunch), .skip)
        nextLaunch.openManually()
        XCTAssertTrue(nextLaunch.isPresented)
        XCTAssertEqual(nextLaunch.currentStep, 0)
    }

    @MainActor
    func testSwipeBackAndCompletionStayInBoundsAndPersist() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let store = OnboardingStore(defaults: defaults)
        XCTAssertEqual(OnboardingPolicy.stepCount, 3)
        store.openManually()
        store.goBack()
        XCTAssertEqual(store.currentStep, 0)
        store.selectStep(2)
        store.selectStep(-1)
        store.selectStep(3)
        XCTAssertEqual(store.currentStep, 2)
        store.goBack()
        XCTAssertEqual(store.currentStep, 1)
        store.advance()
        XCTAssertTrue(store.isPresented)
        XCTAssertFalse(store.hasSeen)
        store.advance()
        XCTAssertFalse(store.isPresented)
        XCTAssertTrue(OnboardingStore(defaults: defaults).hasSeen)
        XCTAssertNil(defaults.object(forKey: AiConsentDefaults.defaultsKey))
    }

    @MainActor
    func testEarlyDismissalAndFixtureDefaultsAreRespected() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        let store = OnboardingStore(defaults: defaults)
        XCTAssertEqual(evaluate(store), .show)
        store.advance()
        store.dismiss()
        XCTAssertFalse(store.isPresented)
        XCTAssertTrue(defaults.bool(forKey: "notefable.onboarding.seen.v1"))
        XCTAssertEqual(evaluate(OnboardingStore(defaults: defaults)), .skip)
        store.openManually()
        XCTAssertEqual(store.currentStep, 0)
        XCTAssertTrue(store.isPresented)
        store.dismiss()
        XCTAssertEqual(evaluate(store), .skip)
    }
}
