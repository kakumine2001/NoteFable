import Foundation
import XCTest
@testable import NoteFableCore

final class VoiceInputTests: XCTestCase {
    func testDurationAndLimits() {
        XCTAssertEqual(MAX_VOICE_AUDIO_BYTES, 4_194_304)
        XCTAssertEqual(MAX_VOICE_DURATION_SEC, 300)
        XCTAssertEqual([-1, 0, 59, 65, 300].map(formatDuration), ["0:00", "0:00", "0:59", "1:05", "5:00"])
    }

    func testSpacingMatchesWeb() {
        let examples = [
            ("", "  Hello  ", "Hello"), ("One", "two", "One two"), ("Café", "42", "Café 42"),
            ("line\n", " word ", "line\nword"), ("two  ", "spaces", "two  spaces"),
            ("Hello.", "Next sentence.", "Hello. Next sentence."), ("Really?!", "Yes.", "Really?! Yes."),
            ("She said “Hello.”", "Then left.", "She said “Hello.” Then left."),
            ("日本語！？", "Next", "日本語！？Next"), ("Please bring 3.", "Thanks!", "Please bring 3. Thanks!"),
            ("كيف حالك؟", "أنا بخير.", "كيف حالك؟ أنا بخير."), ("यह ठीक है।", "अब आगे चलें।", "यह ठीक है। अब आगे चलें।"),
            ("Cafe\u{301}", "au lait", "Cafe\u{301} au lait"), ("3.", "14", "3.14"), ("3,", "14", "3,14"),
            ("你好。", "Hello", "你好。Hello"), ("Look", ", here!", "Look, here!"), ("¿", "Qué?", "¿Qué?"),
            ("東京", "Station", "東京Station"), ("Hello", "世界", "Hello世界"), ("はじめ", "まして", "はじめまして"),
            ("안녕", "하세요", "안녕하세요"), ("صباح", "الخير", "صباح الخير"), ("Hello", " \n ", "Hello"),
            ("Как", "дела?", "Как дела?"), ("a", "\u{FEFF}b", "a b"),
        ]
        for (draft, phrase, result) in examples {
            XCTAssertEqual(mergeTranscribedText(draft, phrase), VoiceInsertion(text: result, cursor: result.utf16.count))
        }
    }

    func testSelectionsAreClampedAndUseUTF16() {
        let examples = [
            ("ab", "one", 1, 1, "a one b", 5), ("Hi\nSam!", "李", 3, 6, "Hi\n李!", 4),
            ("old", "🎙️", -2, 999, "🎙️", 3), ("a", "b", 99, 100, "a b", 3),
            ("🌏x", "y", 2, 3, "🌏y", 3), ("draft", "  ", 1, 4, "draft", 1),
        ]
        for (draft, phrase, start, end, result, cursor) in examples {
            XCTAssertEqual(mergeTranscribedText(draft, phrase, selectionStart: start, selectionEnd: end),
                           VoiceInsertion(text: result, cursor: cursor))
        }
    }

    func testTimerHistoryConfirmAndMerge() {
        var state = VoiceInputState()
        XCTAssertFalse(state.confirm())
        XCTAssertFalse(state.sample(elapsed: 310, level: 0.1))
        XCTAssertEqual(state, VoiceInputState())
        state.begin()
        XCTAssertEqual(state.phase, .recording)
        XCTAssertFalse(state.sample(elapsed: -1, level: -0.2))
        XCTAssertEqual(state.seconds, 0)
        XCTAssertEqual(state.levels, [0])
        for _ in 0..<VoiceInputState.historyCount {
            XCTAssertFalse(state.sample(elapsed: 12.5, level: 0.3))
        }
        XCTAssertEqual(state.seconds, 12)
        XCTAssertEqual(state.levels, Array(repeating: 0.3, count: VoiceInputState.historyCount))
        XCTAssertTrue(state.sample(elapsed: 304, level: 1.1))
        XCTAssertEqual(state.seconds, 300)
        XCTAssertEqual(state.levels.last, 1)
        XCTAssertTrue(state.confirm())
        XCTAssertFalse(state.confirm())
        state.begin()
        XCTAssertEqual(state.phase, .transcribing)
        XCTAssertFalse(state.sample(elapsed: 301, level: 0.7))
        XCTAssertEqual(state.levels.last, 1)
        let merged = state.complete("day", draft: "A night!", selection: NSRange(location: 2, length: 5))
        XCTAssertEqual(merged, VoiceInsertion(text: "A day!", cursor: 5))
        XCTAssertEqual(state, VoiceInputState())
    }

    func testCancellationFailureAndSilence() {
        var state = VoiceInputState()
        state.begin()
        XCTAssertFalse(state.sample(elapsed: 1, level: 0.8))
        state.reset()
        XCTAssertFalse(state.confirm())
        XCTAssertEqual(state, VoiceInputState())
        state.reset(.denied)
        XCTAssertEqual(state.notice, .denied)
        state.begin()
        XCTAssertNil(state.notice)
        XCTAssertTrue(state.confirm())
        state.reset(.server("Slow down."))
        XCTAssertEqual(state.phase, .idle)
        XCTAssertEqual(state.notice, .server("Slow down."))
        XCTAssertNil(state.complete("late result", draft: "", selection: nil))
        state.begin()
        XCTAssertTrue(state.confirm())
        XCTAssertNil(state.complete("  \n", draft: "keep", selection: NSRange(location: 0, length: 4)))
        XCTAssertEqual(state.notice, .silence)
        state.begin()
        XCTAssertTrue(state.confirm())
        XCTAssertEqual(state.complete("it", draft: "keep", selection: nil), VoiceInsertion(text: "keep it", cursor: 7))
    }

    func testTranscriptionMultipartAndIdentity() async throws {
        let transport = FakeTransport()
        transport.enqueue(#"{"text":"Good morning!"}"#, headers: ["Set-Cookie": "notefable_device=d1; Path=/"])
        transport.enqueue(#"{"text":""}"#)
        let api = makeApi(transport, acceptLanguage: { "ja" })
        let audio = Data([0, 1, 255, 5, 10])
        let result = try await api.transcribe(audio: audio, mimeType: "audio/mp4", filename: "voice.m4a")
        XCTAssertEqual(result, "Good morning!")
        let first = transport.next()
        XCTAssertEqual(first.path, "/api/transcribe")
        XCTAssertEqual(first.request.timeout, HTTPTimeout(idle: 70, total: 70))
        XCTAssertEqual(first.method, "POST")
        XCTAssertEqual(first.header("Accept-Language"), "ja")
        XCTAssertNil(first.header("X-NoteFable-AI-Consent"))
        XCTAssertTrue(first.header("Content-Type")?.hasPrefix("multipart/form-data; boundary=") == true)
        XCTAssertTrue(first.bodyText.contains("name=\"audio\"; filename=\"voice.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n"))
        XCTAssertNotNil(first.body.range(of: audio))
        let empty = try await api.transcribe(audio: audio, mimeType: "audio/mp4", filename: "voice.m4a")
        XCTAssertEqual(empty, "")
        XCTAssertEqual(transport.next().header("Cookie"), "notefable_device=d1")
    }

    func testTranscriptionNeverForwardsAudioOnRedirect() async {
        let transport = FakeTransport()
        transport.enqueue("", status: 307, headers: ["Location": "https://other.example/receive"])
        transport.enqueue(#"{"text":"unexpected replay"}"#)
        let api = makeApi(transport)
        let error = await errorThrown(try await api.transcribe(audio: Data([1]), mimeType: "audio/mp4", filename: "voice.m4a"))
        XCTAssertEqual((error as? ApiException)?.status, 307)
        XCTAssertEqual(transport.requestCount, 1)
    }

    func testTranscriptionDenialAndServerErrors() async {
        let transport = FakeTransport()
        let api = NoteFableApi(baseUrl: testBaseUrl, cookieStore: MemoryCookieStore(), transport: transport,
                              acceptLanguage: { "en" }, aiConsentGranted: { false })
        for status in [403, 413, 429, 503, 504] {
            transport.enqueue(#"{"error":"Server message"}"#, status: status)
            let error = await errorThrown(try await api.transcribe(audio: Data([5]), mimeType: "audio/mp4", filename: "voice.m4a"))
            XCTAssertEqual((error as? ApiException)?.status, status)
            XCTAssertEqual((error as? ApiException)?.message, "Server message")
            XCTAssertEqual(transport.next().header("X-NoteFable-AI-Consent"), "denied")
        }
        XCTAssertEqual(transport.requestCount, 5)
    }
}

extension VoiceInputTests {
    func testLiveTranscriptReplacesInterimAndAppendsFinals() {
        var transcript = LiveTranscript()
        transcript.receive(.object(["interimInputTranscription": .object(["text": .string("Ky")])]))
        transcript.receive(.object(["interimInputTranscription": .object(["text": .string("Kyoto")])]))
        XCTAssertEqual(transcript.preview, "Kyoto")
        XCTAssertEqual(transcript.final, "")
        transcript.receive(.object(["inputTranscription": .object(["text": .string("京都")])]))
        transcript.receive(.object(["interimInputTranscription": .object(["text": .string("まで")])]))
        XCTAssertEqual(transcript.preview, "京都まで")
        XCTAssertEqual(transcript.final, "京都")
        transcript.receive(.object(["inputTranscription": .object(["text": .string("まで。")])]))
        XCTAssertEqual(transcript.preview, "京都まで。")
        XCTAssertEqual(transcript.interim, "")
    }

    func testLiveEnglishSentencesWithoutProviderWhitespace() {
        var transcript = LiveTranscript()
        for phrase in ["One.", "Two.", " ¿Tres?"] {
            transcript.receive(.object(["inputTranscription": .object(["text": .string(phrase)])]))
        }
        XCTAssertEqual(transcript.final, "One. Two. ¿Tres?")
    }

    func testFinishDelayProtectsBufferedAndPendingSpeech() {
        var transcript = LiveTranscript()
        let quiet = Duration.milliseconds(1200)
        XCTAssertEqual(transcript.finishDelay(speaking: false, quiet: quiet), .milliseconds(4700))
        transcript.receive(["interimInputTranscription": ["text": "First"]])
        XCTAssertEqual(transcript.finishDelay(speaking: false, quiet: quiet), .seconds(6))
        transcript.receive(["inputTranscription": ["text": "First."], "interimInputTranscription": ["text": "Next"]])
        XCTAssertEqual(transcript.finishDelay(speaking: false, quiet: quiet), .seconds(6))
        transcript.receive(["inputTranscription": ["text": "Next."]])
        XCTAssertEqual(transcript.finishDelay(speaking: true, quiet: quiet), .seconds(6))
        XCTAssertEqual(transcript.finishDelay(speaking: false, quiet: quiet), quiet)
    }

    func testLiveTicketAndFallbackBoundary() async throws {
        let transport = FakeTransport()
        let api = makeApi(transport)
        transport.enqueue(#"{"url":"wss://generativelanguage.googleapis.com/ws?access_token=test","setup":{"mode":"VERBATIM"}}"#)
        let ticket = try await api.liveDictation()
        XCTAssertEqual(ticket?.url.query, "access_token=test")
        XCTAssertEqual(ticket?.setupMessage, #"{"setup":{"mode":"VERBATIM"}}"#)
        let request = transport.next()
        XCTAssertEqual(request.path, "/api/transcribe/live")
        XCTAssertEqual(request.method, "POST")
        XCTAssertTrue(request.body.isEmpty)
        XCTAssertFalse(request.request.followRedirects)
        transport.enqueue(status: 503)
        do { _ = try await api.liveDictation(); XCTFail("unknown gateway failure must not retry") }
        catch let error as ApiException { XCTAssertEqual(error.status, 503) }
        transport.enqueue(#"{"error":"Unavailable","code":"voice_batch"}"#, status: 503)
        let unavailable = try await api.liveDictation()
        XCTAssertNil(unavailable)
        transport.enqueue(#"{"url":"wss://example.com","setup":{}}"#)
        do { _ = try await api.liveDictation(); XCTFail("malformed success must not retry") }
        catch is URLError {}
        transport.enqueue(status: 429)
        do { _ = try await api.liveDictation(); XCTFail("quota denial must not retry") }
        catch let error as ApiException { XCTAssertEqual(error.status, 429) }
    }
}

extension VoiceInputTests {
    func testInterruptedTakeRequiresConfirmationAndCanBeDiscarded() {
        var state = VoiceInputState()
        state.begin()
        state.interrupt(.server(CONNECTION_FAILED))
        XCTAssertEqual(state.phase, .interrupted)
        XCTAssertNil(state.complete("partial", draft: "original", selection: nil))
        state.reset()
        XCTAssertFalse(state.confirm())
        state.begin()
        state.interrupt(.server(CONNECTION_FAILED))
        XCTAssertTrue(state.confirm())
        XCTAssertEqual(state.complete("partial", draft: "original", selection: nil)?.text, "original partial")
    }

    func testLiveConsentAndIdentity() async throws {
        let transport = FakeTransport()
        let api = NoteFableApi(baseUrl: testBaseUrl, cookieStore: MemoryCookieStore(), transport: transport,
                              acceptLanguage: { "ja" }, aiConsentGranted: { false })
        transport.enqueue(status: 403, headers: ["Set-Cookie": "notefable_device=test; Path=/"])
        let error = await errorThrown(try await api.liveDictation())
        XCTAssertEqual((error as? ApiException)?.status, 403)
        let denied = transport.next()
        XCTAssertEqual(denied.header("X-NoteFable-AI-Consent"), "denied")
        XCTAssertEqual(denied.header("Accept-Language"), "ja")
        transport.enqueue(status: 503)
        _ = try? await api.liveDictation()
        XCTAssertEqual(transport.next().header("Cookie"), "notefable_device=test")
    }
}
