import AVFoundation
import Foundation

/// AVAudioEngine serializes tap callbacks. Only the meter is read concurrently by the UI.
final class VoiceCapture: @unchecked Sendable {
    let engine = AVAudioEngine()
    let (frames, output) = AsyncThrowingStream<Data, Error>.makeStream()
    private let lock = NSLock()
    private var meter = 0.0
    var level: Double { lock.withLock { meter } }
    private var remaining = MAX_VOICE_DURATION_SEC * 16_000
    private var tapped = false

    func start() throws {
        let node = engine.inputNode
        let input = node.outputFormat(forBus: 0)
        guard input.sampleRate > 0, input.channelCount > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: input, to: format) else { throw CocoaError(.fileReadUnknown) }
        node.installTap(onBus: 0, bufferSize: AVAudioFrameCount(input.sampleRate / 20), format: input) { [weak self] buffer, _ in
            self?.convert(buffer, using: converter)
        }
        tapped = true
        try engine.start()
    }

    private func convert(_ buffer: AVAudioPCMBuffer, using converter: AVAudioConverter) {
        guard remaining > 0 else { return }
        let size = ceil(Double(buffer.frameLength) * 16_000 / buffer.format.sampleRate) + 64
        guard let pcm = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(size)) else {
            output.finish(throwing: CocoaError(.fileReadUnknown))
            return
        }
        var supplied = false
        let status = converter.convert(to: pcm, error: nil) { _, flag in
            if supplied { flag.pointee = .noDataNow; return nil }
            supplied = true
            flag.pointee = .haveData
            return buffer
        }
        guard status != .error, let samples = pcm.int16ChannelData?[0] else {
            output.finish(throwing: CocoaError(.fileReadCorruptFile))
            return
        }
        let count = min(remaining, Int(pcm.frameLength))
        guard count > 0 else { return }
        remaining -= count
        let power = UnsafeBufferPointer(start: samples, count: count).reduce(0.0) { $0 + Double($1) * Double($1) }
        let db = 10 * log10(max(1, power / Double(count)) / (32768 * 32768))
        lock.withLock { meter = (db + 55) / 55 }
        output.yield(Data(bytes: samples, count: count * 2))
    }

    func stop() {
        if tapped {
            engine.inputNode.removeTap(onBus: 0)
            tapped = false
        }
        engine.stop()
        output.finish()
    }

    /// Encode only when live tickets are unavailable. Closing the file flushes the AAC encoder.
    static func batch(_ frames: AsyncThrowingStream<Data, Error>, directory: URL) async throws -> Data {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(UUID().uuidString).appendingPathExtension("m4a")
        defer { try? FileManager.default.removeItem(at: url) }
        var hasAudio = false
        do {
            let file = try AVAudioFile(forWriting: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000,
                AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 48_000
            ], commonFormat: .pcmFormatInt16, interleaved: false)
            for try await frame in frames {
                try Task.checkCancellation()
                let count = AVAudioFrameCount(frame.count / 2)
                guard let pcm = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: count),
                      let samples = pcm.int16ChannelData?[0] else { throw CocoaError(.fileWriteUnknown) }
                pcm.frameLength = count
                frame.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: frame.count))
                try file.write(from: pcm)
                hasAudio = true
            }
        }
        try Task.checkCancellation()
        return hasAudio ? try Data(contentsOf: url) : Data()
    }
}
