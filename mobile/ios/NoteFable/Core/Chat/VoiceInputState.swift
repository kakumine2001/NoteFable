import Foundation

/// A single recording and its transcription. No audio or transcript is retained here.
struct VoiceInputState: Equatable, Sendable {
    enum Phase: Sendable { case idle, recording, interrupted, transcribing }
    enum Notice: Equatable, Sendable {
        case denied, noMicrophone, startFailed, silence, server(String)
    }

    static let historyCount = 160
    private(set) var phase: Phase = .idle
    private(set) var seconds = 0
    private(set) var levels: [Double] = []
    private(set) var notice: Notice?

    mutating func begin() {
        guard phase == .idle else { return }
        self = Self()
        phase = .recording
    }

    /// True at the automatic stop threshold. Keep the final waveform frozen during upload.
    mutating func sample(elapsed: TimeInterval, level: Double) -> Bool {
        guard phase == .recording else { return false }
        seconds = max(seconds, Int(min(Double(MAX_VOICE_DURATION_SEC), max(0, elapsed))))
        if levels.count == Self.historyCount { levels.removeFirst() }
        levels.append(min(1, max(0, level)))
        return seconds == MAX_VOICE_DURATION_SEC
    }

    mutating func interrupt(_ notice: Notice) {
        guard phase == .recording else { return }
        phase = .interrupted
        self.notice = notice
    }

    mutating func confirm() -> Bool {
        guard phase == .recording || phase == .interrupted else { return false }
        phase = .transcribing
        return true
    }

    mutating func reset(_ notice: Notice? = nil) {
        self = Self()
        self.notice = notice
    }

    mutating func complete(_ speech: String, draft: String, selection: NSRange?) -> VoiceInsertion? {
        guard phase == .transcribing else { return nil }
        if trimmedVoicePhrase(speech).isEmpty {
            reset(.silence)
            return nil
        }
        let insertion = mergeTranscribedText(
            draft, speech, selectionStart: selection?.location, selectionEnd: selection.map(NSMaxRange)
        )
        reset()
        return insertion
    }
}
