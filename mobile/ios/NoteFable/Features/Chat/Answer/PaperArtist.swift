import SwiftUI
import UIKit

struct GeneratingImagePreview: View {
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        PaperArtist()
            .aspectRatio(1.5, contentMode: .fit)
            .frame(maxWidth: 448)
            .overlay(alignment: .bottom) {
                Text(L("generating_image"))
                    .font(.nf(14, weight: 500))
                    .foregroundStyle(Color(light: 0xFF574A3D, dark: 0xFFF4EDDB))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 8)
                    .padding(.bottom, 20)
            }
            .clipShape(shape)
            .overlay { shape.strokeBorder(Color(light: 0x0F0F172A, dark: 0x1AFFFFFF), lineWidth: 1) }
    }
}

/// Only a newly delivered image turns the page. Reopening a conversation skips this overlay.
struct PaperReveal: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()
    @State private var finished = false

    var body: some View {
        if !reduceMotion && !finished {
            PaperArtist(turn: start)
                .task {
                    try? await Task.sleep(for: .milliseconds(850))
                    if !Task.isCancelled { finished = true }
                }
        }
    }
}

private struct PaperArtist: View {
    var turn: Date? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var phase

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion || phase != .active)) { frame in
            let seconds = reduceMotion ? 0 : frame.date.timeIntervalSinceReferenceDate
            let t = turn.map { min(1, max(0, frame.date.timeIntervalSince($0) / 0.84)) } ?? 0
            Canvas { context, size in
                let w = size.width
                let h = size.height
                let d = 2 * (1 - t * t * (3 - 2 * t))
                let dark = scheme == .dark
                var mask = Path()
                mask.move(to: .zero)
                mask.addLine(to: CGPoint(x: d * w, y: 0))
                mask.addLine(to: CGPoint(x: 0, y: d * h))
                mask.closeSubpath()
                context.clip(to: mask)
                context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Color(argb: dark ? 0xFF242322 : 0xFFFCF8EF)))
                let scale = min(w / 600, h / 400)
                var art = context
                art.translateBy(x: (w - scale * 600) / 2, y: (h - scale * 400) / 2)
                art.scaleBy(x: scale, y: scale)
                Self.draw(in: art, dark: dark, clock: seconds * 0.82 + 2.66)

                if turn != nil {
                    let colors: [UInt32] = dark ? [0xFF45403A, 0xFF6C5C4B, 0xFF3E3936] : [0xFFDEC7A8, 0xFFFFF9E9, 0xFFFCF2DC]
                    let middle = CGPoint(x: w * d / 2, y: h * d / 2)
                    let corner = CGRect(x: w * (d - 1), y: h * (d - 1), width: w, height: h)
                    context.fill(Path(corner), with: .linearGradient(
                        Gradient(colors: colors.map { Color(argb: $0) }), startPoint: middle,
                        endPoint: CGPoint(x: middle.x - h * 0.08, y: middle.y - w * 0.08)
                    ))
                }
            }
        }
        .environment(\.layoutDirection, .leftToRight)
        .accessibilityHidden(true)
    }

    // Crop the shared 2× artwork once. Only the pencil path, tilt and glints change each frame.
    private static let sheet = UIImage(named: "paper_artist")?.cgImage
    private static func sprite(_ x: Int, _ y: Int, _ width: Int, _ height: Int) -> Image? {
        let rect = CGRect(x: x * 2, y: y * 2, width: width * 2, height: height * 2)
        return sheet?.cropping(to: rect).map { Image(decorative: $0, scale: 2) }
    }
    private static let day = sprite(0, 0, 600, 400)
    private static let night = sprite(0, 400, 600, 400)
    private static let open = sprite(0, 800, 150, 160)
    private static let blink = sprite(150, 800, 150, 160)
    private static let shadow = sprite(300, 860, 170, 40)
    private static let glint = sprite(472, 868, 24, 24)

    private static func draw(in context: GraphicsContext, dark: Bool, clock: Double) {
        if let background = dark ? night : day {
            context.draw(background, in: CGRect(x: 0, y: 0, width: 600, height: 400))
        }
        let phase = clock.truncatingRemainder(dividingBy: 5)
        let forward = clock.truncatingRemainder(dividingBy: 10) < 5
        let t = phase / 5
        let progress = t * t * (3 - 2 * t)
        let u = forward ? progress : 1 - progress
        let edge = min(phase, 5 - phase)
        let lift = exp(-40 * edge * edge)
        func height(_ p: Double, _ ridge: Bool) -> Double {
            let a = Double.pi * p
            let amplitude = ridge ? 49 - 25 * cos(6.4 * a) + 15 * sin(3 * a) : 44 + 17 * sin(3 * a)
            return 253 - sin(a) * amplitude
        }
        let ink = Color(argb: dark ? 0xFFFF9A52 : 0xFFE46732)
        func trace(_ ridge: Bool, from start: Double, to end: Double, opacity: Double) {
            var path = Path()
            path.move(to: CGPoint(x: 123 + 394 * start, y: height(start, ridge)))
            for index in 1...120 {
                let p = start + (end - start) * Double(index) / 120
                path.addLine(to: CGPoint(x: 123 + 394 * p, y: height(p, ridge)))
            }
            context.stroke(path, with: .color(ink.opacity(opacity)), style: StrokeStyle(lineWidth: 3.35, lineCap: .round))
        }
        trace(!forward, from: 0, to: 1, opacity: 1 - progress)
        trace(forward, from: forward ? 0 : u, to: forward ? u : 1, opacity: 1)

        let x = 123 + 394 * u
        let y = height(u, forward) - 21 * lift
        if let shadow { context.draw(shadow, in: CGRect(x: x - 131, y: 270, width: 170, height: 40)) }
        if let face = clock.truncatingRemainder(dividingBy: 3.62) < 0.14 ? blink : open {
            var artist = context
            artist.translateBy(x: x, y: y)
            artist.rotate(by: .radians(0.068 * sin(clock * 3.6) + 0.05 * sin(clock * .pi / 5)))
            artist.draw(face, in: CGRect(x: -105, y: -138, width: 150, height: 160))
        }
        if let glint {
            var spark = context
            for index in 0..<3 {
                let age = (clock * 1.5 + Double(index) / 3).truncatingRemainder(dividingBy: 1)
                let side = (1 - age) * 12
                let dx = (forward ? -1.0 : 1.0) * (7 + 29 * age)
                spark.opacity = (1 - age) * (1 - lift)
                spark.draw(glint, in: CGRect(x: x + dx - side / 2, y: y - 27 * age - side / 2, width: side, height: side))
            }
        }
    }
}
