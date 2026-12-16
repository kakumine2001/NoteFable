import AVFoundation
import Foundation
import Observation

/// A new blank chat can have the same nil session ID as the previous one.
struct VoiceScope: Equatable {
    let identity: Int
    let conversation: Int
    let session: String?
    let project: String?
    let surface: ProjectSurface?
    let tab: AppTab
    let covered: Bool

    @MainActor init(_ app: AppEnvironment, _ router: AppRouter) {
        identity = app.identityGeneration
        conversation = app.chat.state.conversationId
        session = app.chat.state.activeSessionId
        project = app.chat.state.draftProjectId
        surface = app.sidebar.state.surface
        tab = router.selectedTab
        covered = router.drawerOpen || router.settingsOpen || router.signInOpen
            || router.previewProposal != nil || router.viewingImage != nil
            || router.createPageSessionId != nil || router.diagramSource != nil
    }
}

@MainActor
@Observable
final class VoiceRecorder {
    private(set) var state = VoiceInputState()
    private(set) var requestingPermission = false
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var capture: VoiceCapture?
    @ObservationIgnored private var live: LiveVoiceSession?
    private(set) var preview: VoiceInsertion?
    private var originalDraft = ""
    private var originalRange: NSRange?
    private var speech = ""
    @ObservationIgnored private var awaitingConfirmation: CheckedContinuation<Void, Never>?
    @ObservationIgnored private var sessionActive = false

    // Sweep abandoned recordings once per launch, never on subsequent SwiftUI view construction.
    private static let directory: URL = {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("NoteFableVoice", isDirectory: true)
        try? FileManager.default.removeItem(at: folder)
        return folder
    }()

    init() {
        _ = Self.directory
    }

    func request(app: AppEnvironment, router: AppRouter, selection: ChatComposerSelection) {
        guard !requestingPermission, state.phase == .idle, !ScreenshotHooks.isActive else { return }
        let scope = VoiceScope(app, router)
        guard !scope.covered else { return }
        let token = generation
        app.aiConsent.require { [weak self] in
            guard let self, self.generation == token, scope == VoiceScope(app, router),
                  app.aiConsent.granted, !app.chat.state.sending, app.chat.state.upload == nil else { return }
            self.state.reset()
            self.requestingPermission = true
            self.task = Task { @MainActor in
                await self.dictate(app: app, router: router, scope: scope, selection: selection)
            }
        }
    }

    private func dictate(app: AppEnvironment, router: AppRouter, scope: VoiceScope, selection: ChatComposerSelection) async {
        var isCurrent: Bool {
            scope == VoiceScope(app, router) && app.aiConsent.granted && !app.chat.state.sending && app.chat.state.upload == nil
        }

        guard !Task.isCancelled else { return }
        let granted = await AVAudioApplication.requestRecordPermission()
        guard !Task.isCancelled else { return }
        requestingPermission = false
        guard isCurrent else { return }
        guard granted else { state.reset(.denied); return }

        let microphone = VoiceCapture()
        do {
            try start(microphone)
        } catch {
            stop()
            state.reset(.startFailed)
            return
        }
        guard state.phase == .recording, capture === microphone else { return }
        originalDraft = app.chat.draft
        originalRange = selection.range(in: originalDraft)
        defer {
            if !Task.isCancelled {
                stop()
                clearPreview()
            }
        }
        let startTime = ProcessInfo.processInfo.systemUptime
        let timer = Task {
            while state.phase == .recording {
                do { try await Task.sleep(for: .milliseconds(60)) } catch { return }
                guard state.phase == .recording, capture === microphone else { return }
                guard isCurrent, microphone.engine.isRunning else { cancel(); return }
                let elapsed = ProcessInfo.processInfo.systemUptime - startTime
                if state.sample(elapsed: elapsed, level: microphone.level) { confirm() }
            }
        }
        defer { timer.cancel() }

        var interruption: VoiceInputState.Notice?
        do {
            let ticket = try await app.api.liveDictation()
            try Task.checkCancellation()
            guard isCurrent else { cancel(); return }
            if let ticket {
                let session = LiveVoiceSession(ticket: ticket)
                live = session
                if state.phase == .transcribing { session.finishRequested() }
                let result = try await session.run(microphone.frames) { [weak self] text in
                    guard let self, self.live === session, self.speech != text else { return }
                    self.speech = text
                    self.preview = trimmedVoicePhrase(text).isEmpty ? nil : mergeTranscribedText(
                        self.originalDraft, text, selectionStart: self.originalRange?.location,
                        selectionEnd: self.originalRange.map(NSMaxRange)
                    )
                }
                try Task.checkCancellation()
                speech = result
            } else {
                let audio = try await VoiceCapture.batch(microphone.frames, directory: Self.directory)
                try Task.checkCancellation()
                guard isCurrent else { cancel(); return }
                guard !audio.isEmpty else { state.reset(.silence); return }
                guard audio.count <= MAX_VOICE_AUDIO_BYTES else {
                    state.reset(.server("Recording is too long. Please keep it under 5 minutes."))
                    return
                }
                let result = try await app.api.transcribe(audio: audio, mimeType: "audio/mp4", filename: "voice.m4a")
                try Task.checkCancellation()
                speech = result
            }
        } catch {
            guard !Task.isCancelled else { return }
            guard isCurrent else { cancel(); return }
            let fallback = error is URLError ? CONNECTION_FAILED : "Could not transcribe audio. Please try again."
            let notice = VoiceInputState.Notice.server((error as? ApiException)?.message ?? fallback)
            guard preview != nil else { state.reset(notice); return }
            stop()
            live = nil
            interruption = notice
            if state.phase == .recording {
                state.interrupt(notice)
                await withCheckedContinuation { awaitingConfirmation = $0 }
            }
        }
        guard !Task.isCancelled else { return }
        guard isCurrent, originalDraft == app.chat.draft else { cancel(); return }
        if let insertion = state.complete(speech, draft: originalDraft, selection: originalRange) {
            selection.pending = insertion
            app.chat.updateDraft(insertion.text)
            if let interruption { state.reset(interruption) }
        }
    }

    private func start(_ microphone: VoiceCapture) throws {
        let session = AVAudioSession.sharedInstance()
        let bluetooth: AVAudioSession.CategoryOptions
        if #available(iOS 26, *) {
            bluetooth = .allowBluetoothHFP
        } else {
            bluetooth = .allowBluetooth
        }
        try session.setCategory(.playAndRecord, options: [.defaultToSpeaker, bluetooth])
        try session.setActive(true)
        sessionActive = true
        guard session.isInputAvailable else {
            stop()
            state.reset(.noMicrophone)
            return
        }
        capture = microphone
        try microphone.start()
        state.begin()
    }

    func confirm() {
        guard state.confirm() else { return }
        awaitingConfirmation?.resume()
        awaitingConfirmation = nil
        live?.finishRequested()
        stop()
    }

    func audioRouteChanged(_ notification: Notification) {
        guard state.phase == .recording,
              let value = notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: value) else { return }
        let session = AVAudioSession.sharedInstance()
        // Ignore category changes from our own activation and output-only changes. Never
        // silently switch to the built-in microphone after an input device disconnects.
        if reason == .noSuitableRouteForCategory || !session.isInputAvailable {
            cancel()
        } else if reason == .oldDeviceUnavailable,
                  let previous = notification.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription {
            let inputs = session.currentRoute.inputs.map(\.uid)
            if previous.inputs.contains(where: { !inputs.contains($0.uid) }) { cancel() }
        }
    }

    func cancel() {
        generation += 1
        task?.cancel()
        awaitingConfirmation?.resume()
        awaitingConfirmation = nil
        task = nil
        requestingPermission = false
        stop()
        live?.close()
        clearPreview()
        state.reset()
    }

    private func stop() {
        capture?.stop()
        capture = nil
        if sessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            sessionActive = false
        }
    }

    private func clearPreview() {
        live = nil
        speech = ""
        preview = nil
        originalDraft = ""
        originalRange = nil
    }
}
