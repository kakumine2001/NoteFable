import SwiftUI

/// The composer already supplies the glass/material surface. Match its model pill and Send control.
struct ChatVoiceButton: View {
    let icon: [String]
    let label: String
    var primary = false
    var enabled = true
    let action: () -> Void

    @Environment(\.nfChromePath) private var chrome

    private var fill: Color {
        if primary { return Sm.ink }
        switch chrome {
        case .native: return Color.primary.opacity(0.065)
        case .material: return Sm.hover
        case .solid: return Sm.modelPill
        }
    }

    var body: some View {
        let ink = chrome == .native ? chrome.primaryInk : Sm.text
        Button {
            Haptics.light()
            action()
        } label: {
            LucideIcon(icon, size: 21, color: enabled ? (primary ? Sm.onInk : ink) : Sm.faint)
                .frame(width: 40, height: 40)
        }
        .buttonStyle(.pressable(
            background: fill, pressedBackground: primary ? Sm.inkHover : Sm.active, cornerRadius: 20, scale: 0.97
        ))
        .disabled(!enabled)
        .accessibilityLabel(label)
    }
}

struct ChatVoiceBar: View {
    let state: VoiceInputState
    let cancel: () -> Void
    let confirm: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var direction
    @Environment(\.nfChromePath) private var chrome

    var body: some View {
        let ink = chrome == .native ? chrome.primaryInk : Sm.text
        HStack(spacing: 10) {
            ChatVoiceButton(icon: Lucide.x, label: L("cancel"), action: cancel)
            waveform
                .foregroundStyle(ink)
                .frame(height: 32)
                .accessibilityHidden(true)
            Text(verbatim: formatDuration(state.seconds))
                .font(.body.monospacedDigit())
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .layoutPriority(1)
                .foregroundStyle(ink)
                .environment(\.layoutDirection, .leftToRight)
            if state.phase == .transcribing {
                ProgressView()
                    .tint(ink)
                    .frame(width: 40, height: 40)
                    .accessibilityLabel(L("voice_transcribing"))
            } else {
                ChatVoiceButton(icon: Lucide.check, label: L("voice_finish"), primary: true, action: confirm)
            }
        }
    }

    private var waveform: some View {
        let levels = state.levels
        let reduced = reduceMotion
        let rtl = direction == .rightToLeft
        return Canvas { context, size in
            let count = Int(size.width / 4)
            var path = Path()
            for i in 0..<count {
                let index = levels.count - count + i
                let level = reduced ? (i % 3 == 1 ? 0.28 : 0.12) : (index < 0 ? 0 : levels[index])
                let height = max(2, size.height * CGFloat(level))
                let x = CGFloat(rtl ? count - 1 - i : i) * 4
                let rect = CGRect(x: x, y: (size.height - height) / 2, width: 2.5, height: height)
                path.addRoundedRect(in: rect, cornerSize: CGSize(width: 1.25, height: 1.25))
            }
            context.fill(path, with: .foreground)
        }
    }

    static let preview: VoiceInputState = {
        var state = VoiceInputState()
        state.begin()
        let samples = [0.07, 0.12, 0.38, 0.74, 0.55, 0.96, 0.74, 0.44, 0.22, 0.08, 0.15, 0.24,
                       0.52, 0.64, 0.4, 0.19, 0.2, 0.42, 0.22, 0.11, 0.07, 0.08, 0.15]
        for index in 0..<VoiceInputState.historyCount {
            _ = state.sample(elapsed: 14, level: samples[index % samples.count])
        }
        return state
    }()
}

extension VoiceInputState.Notice {
    func localized(using systemText: SystemTextTranslator) -> String {
        switch self {
        case .denied: return L("voice_mic_denied")
        case .noMicrophone: return L("voice_no_mic")
        case .startFailed: return L("voice_start_failed")
        case .silence: return L("voice_no_speech")
        case .server(let detail): return detail == CONNECTION_FAILED ? L("check_connection") : systemText.localize(detail)
        }
    }
}
