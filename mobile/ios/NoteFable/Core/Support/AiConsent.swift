import Foundation
import Observation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Third-party AI data sharing consent (Apple App Store Review Guideline 5.1.2(i)).
/// Persisted per device in UserDefaults; defaults to `false` until the user explicitly agrees.
/// When `false`:
/// - Native iOS AI triggers prompt the consent sheet before sending any request.
/// - `NoteFableHttp` attaches `X-NoteFable-AI-Consent: denied` to same-origin requests so
///   server-side semantic-search embeddings (OpenAI) are skipped while keyword search keeps working.
/// - Embedded `/note-embed` WebView carries `notefable_ai_consent=denied` cookie and gates page AI calls.
enum AiConsentDefaults {
    // v2 did not disclose voice recordings. Require agreement to the expanded disclosure.
    static let defaultsKey = "notefable.ai_consent.v3"
    static let headerName = "X-NoteFable-AI-Consent"
    static let cookieName = "notefable_ai_consent"
    static let deniedValue = "denied"
}

/// Thread-safe snapshot of whether third-party AI consent has been granted, for off-MainActor HTTP code.
final class AiConsentFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Bool

    init(_ initial: Bool) {
        self.value = initial
    }

    var granted: Bool {
        lock.withLock { value }
    }

    func set(_ next: Bool) {
        lock.withLock { value = next }
    }
}

/// Storage abstraction for [AiConsentStore] (UserDefaults in app, in-memory in unit tests).
protocol AiConsentStorage: Sendable {
    func read() -> Bool
    func write(_ granted: Bool)
}

struct UserDefaultsAiConsentStorage: AiConsentStorage, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = AiConsentDefaults.defaultsKey) {
        self.defaults = defaults
        self.key = key
    }

    func read() -> Bool {
        defaults.bool(forKey: key)
    }

    func write(_ granted: Bool) {
        defaults.set(granted, forKey: key)
    }
}

enum AiConsentCookie {
    static func denied(for url: URL) -> HTTPCookie? {
        guard let host = url.host, !host.isEmpty else { return nil }
        var props: [HTTPCookiePropertyKey: Any] = [
            .name: AiConsentDefaults.cookieName,
            .value: AiConsentDefaults.deniedValue,
            .domain: host,
            .path: "/",
            .expires: Date(timeIntervalSinceNow: 365 * 24 * 60 * 60),
        ]
        if url.scheme?.lowercased() == "https" {
            props[.secure] = "TRUE"
        }
        return HTTPCookie(properties: props)
    }
}

@MainActor
@Observable
final class AiConsentStore {
    private struct PendingRequest {
        let onAllow: @MainActor () -> Void
        let onDecline: (@MainActor () -> Void)?
    }

    private let storage: AiConsentStorage
    let flag: AiConsentFlag

    private(set) var granted: Bool
    private(set) var isPromptPresented = false
    @ObservationIgnored private var pending: [PendingRequest] = []

    /// Fired whenever `granted` changes (e.g. to sync live WKWebView cookies and JS state).
    @ObservationIgnored var onChange: (@MainActor (Bool) -> Void)?

    init(storage: AiConsentStorage) {
        self.storage = storage
        let initial = storage.read()
        self.granted = initial
        self.flag = AiConsentFlag(initial)
    }

    convenience init(defaults: UserDefaults = .standard) {
        self.init(storage: UserDefaultsAiConsentStorage(defaults: defaults))
    }

    /// Runs `onAllow` immediately if consent is already granted; otherwise queues it and shows the consent sheet.
    func require(
        _ onAllow: @escaping @MainActor () -> Void,
        onDecline: (@MainActor () -> Void)? = nil
    ) {
        if granted {
            onAllow()
            return
        }
        pending.append(PendingRequest(onAllow: onAllow, onDecline: onDecline))
        isPromptPresented = true
    }

    /// User tapped "Agree & continue". Persists consent and runs any queued actions.
    func allow() {
        let changed = !granted
        granted = true
        flag.set(true)
        storage.write(true)
        let queued = pending
        pending.removeAll()
        isPromptPresented = false
        if changed { onChange?(true) }
        for item in queued {
            item.onAllow()
        }
    }

    /// User tapped "Not now" or dismissed the sheet. Keeps `granted == false` and notifies waiters.
    func decline() {
        let queued = pending
        pending.removeAll()
        isPromptPresented = false
        for item in queued {
            item.onDecline?()
        }
    }

    /// Toggled explicitly from Settings -> General.
    func setGranted(_ value: Bool) {
        let changed = granted != value
        granted = value
        flag.set(value)
        storage.write(value)
        if !value {
            let queued = pending
            pending.removeAll()
            isPromptPresented = false
            for item in queued {
                item.onDecline?()
            }
        }
        if changed { onChange?(value) }
    }
}
