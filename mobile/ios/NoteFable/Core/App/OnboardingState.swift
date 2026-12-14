import Foundation
import Observation

enum OnboardingDefaults {
    static let defaultsKey = "notefable.onboarding.seen.v1"
}

enum OnboardingAutoAction: Equatable, Sendable {
    case wait, markSeen, show, skip
}

enum OnboardingPolicy {
    static let stepCount = 3

    static func resolve(
        alreadySeen: Bool,
        sessionsLoaded: Bool, sessionsError: Bool, sessionCount: Int,
        notesLoaded: Bool, notesError: Bool, pageCount: Int,
        hasActiveSession: Bool, hasOpenNote: Bool, hasDraft: Bool,
        hasOpenOverlay: Bool, hasPendingShare: Bool
    ) -> OnboardingAutoAction {
        if alreadySeen { return .skip }
        if !sessionsLoaded || sessionsError || !notesLoaded || notesError { return .wait }
        if sessionCount > 0 || pageCount > 0 { return .markSeen }
        if hasActiveSession || hasOpenNote || hasDraft || hasOpenOverlay || hasPendingShare { return .skip }
        return .show
    }
}

/// 本机只记是否看过。手动重开永远从第一页开始，不改变 AI 数据共享偏好。
@MainActor
@Observable
final class OnboardingStore {
    private let defaults: UserDefaults
    private(set) var isPresented = false
    private(set) var currentStep = 0
    private(set) var hasSeen: Bool

    init(defaults: UserDefaults) {
        self.defaults = defaults
        hasSeen = defaults.bool(forKey: OnboardingDefaults.defaultsKey)
    }

    @discardableResult
    func evaluateAutoShow(
        sessionsLoaded: Bool, sessionsError: Bool, sessionCount: Int,
        notesLoaded: Bool, notesError: Bool, pageCount: Int,
        hasActiveSession: Bool, hasOpenNote: Bool, hasDraft: Bool,
        hasOpenOverlay: Bool, hasPendingShare: Bool
    ) -> OnboardingAutoAction {
        guard !isPresented else { return .skip }
        let action = OnboardingPolicy.resolve(
            alreadySeen: hasSeen,
            sessionsLoaded: sessionsLoaded, sessionsError: sessionsError, sessionCount: sessionCount,
            notesLoaded: notesLoaded, notesError: notesError, pageCount: pageCount,
            hasActiveSession: hasActiveSession, hasOpenNote: hasOpenNote, hasDraft: hasDraft,
            hasOpenOverlay: hasOpenOverlay, hasPendingShare: hasPendingShare
        )
        switch action {
        case .wait, .skip: break
        case .markSeen: markSeen()
        case .show: openManually()
        }
        return action
    }

    func openManually() {
        currentStep = 0
        isPresented = true
    }

    func advance() {
        if currentStep == OnboardingPolicy.stepCount - 1 {
            dismiss()
        } else {
            selectStep(currentStep + 1)
        }
    }

    func goBack() {
        selectStep(currentStep - 1)
    }

    func selectStep(_ step: Int) {
        guard (0..<OnboardingPolicy.stepCount).contains(step) else { return }
        currentStep = step
    }

    func dismiss() {
        markSeen()
        isPresented = false
    }

    private func markSeen() {
        guard !hasSeen else { return }
        defaults.set(true, forKey: OnboardingDefaults.defaultsKey)
        hasSeen = true
    }
}
