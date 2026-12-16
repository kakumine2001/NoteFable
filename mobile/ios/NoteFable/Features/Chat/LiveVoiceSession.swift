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
    private var ending = false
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
                    if let activity = message["voiceActivity"]?["type"]?.stringValue {
                        speaking = activity == "ACTIVITY_START"
                        if ending { expire(after: speaking ? .seconds(6) : .milliseconds(1200)) }
                    }
                    guard let content = message["serverContent"] else { continue }
                    transcript.receive(content)
                    preview(transcript.preview)
                    if content["inputTranscription"] != nil {
                        speaking = false
                        if ending { expire(after: .milliseconds(1200)) }
                    } else if ending, content["interimInputTranscription"] != nil {
                        expire(after: .seconds(6))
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
            ending = true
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
            expire(after: speaking || !transcript.interim.isEmpty ? .seconds(6) : .milliseconds(1800))
            try await reader.value
            return transcript.final
        } catch {
            try Task.checkCancellation()
            if timedOut && ending && !speaking && transcript.interim.isEmpty { return transcript.final }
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
