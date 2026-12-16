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
        } catch let error as ApiException where [401, 403, 429].contains(error.status) {
            throw error
        } catch {
            try Task.checkCancellation()
            return nil
        }
        return try LiveDictationTicket(data)
    }
}

struct LiveTranscript: Equatable, Sendable {
    private(set) var final = ""
    private(set) var interim = ""
    var preview: String { mergeTranscribedText(final, interim).text }

    mutating func receive(_ content: JSONValue) {
        if let text = content["inputTranscription"]?["text"]?.stringValue {
            final = mergeTranscribedText(final, text).text
            interim = ""
        }
        if let text = content["interimInputTranscription"]?["text"]?.stringValue {
            interim = text
        }
    }
}
