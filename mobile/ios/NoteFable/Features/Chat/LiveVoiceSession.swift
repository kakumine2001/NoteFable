import Foundation

/// One ticket per take. The audio stream buffers during issuance and the setup handshake.
@MainActor
final class LiveVoiceSession {
    private let socket: URLSessionWebSocketTask
    private let session = URLSession(configuration: .ephemeral)
    private let setup: String
    private var transcript = LiveTranscript()
    private var deadline: Task<Void, Never>?
    private var speaking = false
    private var finishLimit: ContinuousClock.Instant?
    private var finishing = false
    private var timedOut = false

    func finishRequested() {
        finishing = true
        expire(after: .seconds(15))
    }

    init(ticket: LiveDictationTicket) {
        socket = session.webSocketTask(with: ticket.url)
        setup = ticket.setupMessage
    }

    func close() {
        deadline?.cancel()
        socket.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()
    }

    private func awaitFinal(quiet: Duration) {
        guard let finishLimit else { return }
        let delay = transcript.finishDelay(speaking: speaking, quiet: quiet)
        expire(after: min(delay, max(.zero, ContinuousClock.now.duration(to: finishLimit))))
    }

    private func expire(after delay: Duration) {
        deadline?.cancel()
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            self?.timedOut = true
            self?.close()
        }
    }

    func run(_ frames: AsyncThrowingStream<Data, Error>, preview: @escaping @MainActor (String) -> Void) async throws -> String {
        defer { close() }
        socket.resume()
        if !finishing { expire(after: .seconds(12)) }
        try await socket.send(.string(setup))
        let ready = try await receive()
        guard ready["setupComplete"] != nil else { throw URLError(.badServerResponse) }
        if !finishing { deadline?.cancel() }
        let reader = Task {
            do {
                while !Task.isCancelled {
                    let message = try await receive()
                    let activity = message["voiceActivity"]?["type"]?.stringValue
                    if let activity { speaking = activity == "ACTIVITY_START" }
                    let content = message["serverContent"]
                    if let content {
                        transcript.receive(content)
                        preview(transcript.preview)
                        if content["inputTranscription"]?["text"]?.stringValue != nil { speaking = false }
                    }
                    if activity != nil || content?["inputTranscription"] != nil || content?["interimInputTranscription"] != nil {
                        awaitFinal(quiet: .milliseconds(1200))
                    }
                }
            } catch {
                close()
                throw error
            }
        }
        defer { reader.cancel() }
        do {
            for try await frame in frames {
                try Task.checkCancellation()
                let audio: JSONValue = .object([
                    "mimeType": .string("audio/pcm;rate=16000"),
                    "data": .string(frame.base64EncodedString())
                ])
                let payload = JSONValue.object(["realtimeInput": .object(["audio": audio])])
                try await socket.send(.string(payload.encodedString()))
            }
            try Task.checkCancellation()
            let end = URLSessionWebSocketTask.Message.string(#"{"realtimeInput":{"audioStreamEnd":true}}"#)
            try await socket.send(end)
            // A buffered burst can arrive before Google detects speech.
            // Repeat only the end marker if recognition is still pending.
            let retry = Task {
                for pause in [700, 1100, 1400] {
                    try await Task.sleep(for: .milliseconds(pause))
                    if speaking || !transcript.interim.isEmpty || transcript.final.isEmpty {
                        try await socket.send(end)
                    }
                }
            }
            defer { retry.cancel() }
            // Silence after an already completed turn may produce no further events.
            finishLimit = ContinuousClock.now.advanced(by: .seconds(6))
            awaitFinal(quiet: .milliseconds(1800))
            try await reader.value
            return transcript.final
        } catch {
            try Task.checkCancellation()
            if timedOut && finishLimit != nil && !speaking && transcript.interim.isEmpty { return transcript.final }
            throw error
        }
    }

    private func receive() async throws -> JSONValue {
        let message = try await socket.receive()
        let value: JSONValue?
        switch message {
        case .data(let data): value = JSONValue.parse(data)
        case .string(let text): value = JSONValue.parse(text)
        @unknown default: value = nil
        }
        guard let value, value["error"] == nil, value["goAway"] == nil else { throw URLError(.badServerResponse) }
        return value
    }
}
