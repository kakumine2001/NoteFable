import Foundation

struct LiveDictationTicket: Sendable {
    let url: URL
    let setupMessage: String

    init(_ body: Data) throws {
        let json = JSONValue.parse(body)
        guard let address = json?["url"]?.stringValue, let url = URL(string: address),
              url.scheme == "wss", url.host == "generativelanguage.googleapis.com",
              let setup = json?["setup"]?.objectValue else { throw URLError(.badServerResponse) }
        self.url = url
        setupMessage = JSONValue.object(["setup": .object(setup)]).encodedString()
    }
}

extension NoteFableApi {
    /// Only failures before issuance can fall back to a separately metered batch request.
    func liveDictation() async throws -> LiveDictationTicket? {
        var request = try http.request("POST", "/api/transcribe/live", timeout: HTTPTimeout(idle: 10, total: 10))
        request.followRedirects = false
        let data: Data
        do {
            data = try await http.sendForData(request)
        } catch let error as ApiException where error.status == 503 && error.code == "voice_batch" {
            try Task.checkCancellation()
            return nil
        }
        return try LiveDictationTicket(data)
    }
}

struct LiveTranscript: Equatable, Sendable {
    private(set) var final = ""
    private(set) var interim = ""
    private func join(_ text: String) -> String {
        guard let last = final.last, let first = text.first, !last.isWhitespace, !first.isWhitespace else { return final + text }
        let trailing = text.reversed().prefix(while: { $0.isWhitespace }).reversed()
        return mergeTranscribedText(final, text).text + String(trailing)
    }
    var preview: String { join(interim) }

    func finishDelay(speaking: Bool, quiet: Duration) -> Duration {
        if speaking || !interim.isEmpty { return .seconds(6) }
        // The last end-marker retry is at 3.2 s. Allow it time to produce text.
        return final.isEmpty ? .milliseconds(4700) : quiet
    }

    mutating func receive(_ content: JSONValue) {
        if let text = content["inputTranscription"]?["text"]?.stringValue {
            final = join(text)
            interim = ""
        }
        if let text = content["interimInputTranscription"]?["text"]?.stringValue {
            interim = text
        }
    }
}
