import Foundation

/// One ticket per take. The audio stream buffers during issuance and the setup handshake.
@MainActor
final class LiveVoiceSession {
    private let socket: URLSessionWebSocketTask
    private let session = URLSession(configuration: .ephemeral)
    private let setup: String
    private var transcript = LiveTranscript()
    private var deadline: Task<Void, Never>?
    private var ending = false
    private var finishing = false
    private var timedOut = false

    func finishRequested() {
        finishing = true
        expire(after: 15)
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

    private func expire(after seconds: Int) {
        deadline?.cancel()
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            self?.timedOut = true
            self?.close()
        }
    }

    func run(_ frames: AsyncThrowingStream<Data, Error>, preview: @escaping @MainActor (String) -> Void) async throws -> String {
        defer { close() }
        socket.resume()
        if !finishing { expire(after: 12) }
        try await socket.send(.string(setup))
        let ready = try await receive()
        guard ready["setupComplete"] != nil else { throw URLError(.badServerResponse) }
        if !finishing { deadline?.cancel() }
        let reader = Task {
            do {
                while !Task.isCancelled {
                    let message = try await receive()
                    guard let content = message["serverContent"] else { continue }
                    transcript.receive(content)
                    preview(transcript.preview)
                    if ending, content["turnComplete"]?.boolValue == true, transcript.interim.isEmpty {
                        return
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
            try await socket.send(.string(#"{"realtimeInput":{"audioStreamEnd":true}}"#))
            // Silence after an already completed turn may produce no further events.
            expire(after: 4)
            try await reader.value
            return transcript.final
        } catch {
            try Task.checkCancellation()
            if timedOut && ending && transcript.interim.isEmpty { return transcript.final }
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
