import Foundation

let MAX_VOICE_DURATION_SEC = 300
let MAX_VOICE_AUDIO_BYTES = 4 * 1024 * 1024

func formatDuration(_ seconds: Int) -> String {
    let total = max(0, seconds)
    return "\(total / 60):" + String(format: "%02d", total % 60)
}

struct VoiceInsertion: Equatable, Sendable {
    let text: String
    /// Both UITextView and a web textarea use UTF-16 offsets.
    let cursor: Int
}

// Match voice-text.ts on individual UTF-16 units, including decomposed accents.
private func voiceGap(_ left: String, _ right: String) -> String {
    func isWord(_ unit: UInt16) -> Bool {
        guard let scalar = Unicode.Scalar(unit) else { return false }
        let word = #"[\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Arabic}\p{sc=Devanagari}\p{Nd}]"#
        return String(scalar).range(of: word, options: .regularExpression) != nil
    }
    func isDigit(_ unit: UInt16) -> Bool {
        Unicode.Scalar(unit)?.properties.generalCategory == .decimalNumber
    }

    guard let first = right.utf16.first, isWord(first) else { return "" }
    var units = left.utf16[...]
    if let last = units.last, ".,".utf16.contains(last), isDigit(first),
       let before = units.dropLast().last, isDigit(before) { return "" }
    while let last = units.last, ".!?,:;…،؛؟।॥\"’”»)".utf16.contains(last) {
        units.removeLast()
    }
    while let last = units.last, let scalar = Unicode.Scalar(last), CharacterSet.nonBaseCharacters.contains(scalar) {
        units.removeLast()
    }
    return units.last.map(isWord) == true ? " " : ""
}

func trimmedVoicePhrase(_ spoken: String) -> String {
    // ECMAScript trim() includes the BOM, but excludes U+0085.
    let whitespace = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{FEFF}"))
        .subtracting(CharacterSet(charactersIn: "\u{0085}\u{200B}"))
    return spoken.trimmingCharacters(in: whitespace)
}

func mergeTranscribedText(
    _ existing: String, _ spoken: String, selectionStart: Int? = nil, selectionEnd: Int? = nil
) -> VoiceInsertion {
    let units = existing.utf16
    let start = max(0, min(units.count, selectionStart ?? units.count))
    let end = max(start, min(units.count, selectionEnd ?? start))
    let phrase = trimmedVoicePhrase(spoken)
    guard !phrase.isEmpty else { return VoiceInsertion(text: existing, cursor: start) }

    let left = String(decoding: units.prefix(start), as: UTF16.self)
    let right = String(decoding: units.dropFirst(end), as: UTF16.self)
    let inserted = left + voiceGap(left, phrase) + phrase
    return VoiceInsertion(text: inserted + voiceGap(phrase, right) + right, cursor: inserted.utf16.count)
}
