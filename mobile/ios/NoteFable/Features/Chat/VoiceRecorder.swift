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
    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var file: URL?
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

        let audio: Data
        do {
            try start()
            guard state.phase == .recording else { return }
            let startTime = ProcessInfo.processInfo.systemUptime
            while state.phase == .recording {
                try await Task.sleep(for: .milliseconds(60))
                try Task.checkCancellation()
                guard state.phase == .recording, let recorder else { break }
                guard isCurrent else { cancel(); return }
                let elapsed = ProcessInfo.processInfo.systemUptime - startTime
                recorder.updateMeters()
                let level = (Double(recorder.averagePower(forChannel: 0)) + 55) / 55
                if state.sample(elapsed: elapsed, level: level) {
                    confirm()
                } else if !recorder.isRecording {
                    // CoreAudio's forDuration clock can stop slightly ahead of systemUptime over 5 minutes;
                    // submit a completed take instead of discarding it.
                    if elapsed >= Double(MAX_VOICE_DURATION_SEC) - 1.5 {
                        _ = state.sample(elapsed: TimeInterval(MAX_VOICE_DURATION_SEC), level: level)
                        confirm()
                    } else {
                        cancel()
                        return
                    }
                }
            }
            try Task.checkCancellation()
            guard isCurrent, let data = try takeRecording() else { cancel(); return }
            audio = data
        } catch {
            // Cancellation already released our recorder. Never tear down a newer recording.
            guard !Task.isCancelled else { return }
            releaseRecording()
            state.reset(.startFailed)
            return
        }

        guard !audio.isEmpty else { state.reset(.silence); return }
        guard audio.count <= MAX_VOICE_AUDIO_BYTES else {
            state.reset(.server("Recording is too long. Please keep it under 5 minutes."))
            return
        }
        do {
            let speech = try await app.api.transcribe(audio: audio, mimeType: "audio/mp4", filename: "voice.m4a")
            guard !Task.isCancelled else { return }
            guard isCurrent else { cancel(); return }
            let draft = app.chat.draft
            if let insertion = state.complete(speech, draft: draft, selection: selection.range(in: draft)) {
                selection.pending = insertion
                app.chat.updateDraft(insertion.text)
            }
        } catch {
            guard !Task.isCancelled else { return }
            guard isCurrent else { cancel(); return }
            let fallback = error is URLError ? CONNECTION_FAILED : "Could not transcribe audio. Please try again."
            state.reset(.server((error as? ApiException)?.message ?? fallback))
        }
    }

    private func start() throws {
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
            releaseRecording()
            state.reset(.noMicrophone)
            return
        }
        try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
        let url = Self.directory.appendingPathComponent(UUID().uuidString).appendingPathExtension("m4a")
        file = url
        let microphone = try AVAudioRecorder(url: url, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 48_000,
        ])
        recorder = microphone
        microphone.isMeteringEnabled = true
        guard microphone.record(forDuration: TimeInterval(MAX_VOICE_DURATION_SEC)) else {
            throw CocoaError(.fileWriteUnknown)
        }
        state.begin()
    }

    func confirm() {
        guard state.confirm() else { return }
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
        task = nil
        requestingPermission = false
        releaseRecording()
        state.reset()
    }

    private func stop() {
        recorder?.stop()
        recorder = nil
        if sessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            sessionActive = false
        }
    }

    private func takeRecording() throws -> Data? {
        defer { releaseRecording() }
        guard let file else { return nil }
        // confirm() calls stop(), which closes the M4A. An immediate stop can leave
        // a nonempty container without any audio frames. Keep valid short clips.
        if state.seconds == 0, (try? AVAudioFile(forReading: file).length) ?? 0 == 0 {
            return Data()
        }
        return try Data(contentsOf: file)
    }

    private func releaseRecording() {
        stop()
        if let file { try? FileManager.default.removeItem(at: file) }
        file = nil
    }
}
