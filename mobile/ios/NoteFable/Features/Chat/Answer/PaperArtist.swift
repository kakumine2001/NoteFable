import SwiftUI

struct GeneratingImagePreview: View {
    let startedAt: Date
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var arrived = false
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let entering = !arrived && !reduceMotion && Date().timeIntervalSince(startedAt) < 0.3
        PaperArtist(startedAt: startedAt)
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
            .opacity(entering ? 0 : 1)
            .scaleEffect(entering ? 0.98 : 1)
            .onAppear {
                withAnimation(reduceMotion ? nil : .timingCurve(0.22, 1, 0.36, 1, duration: 0.3)) { arrived = true }
            }
    }
}

/// Only a newly delivered image turns the page. Reopening a conversation skips this overlay.
struct PaperReveal: View {
    let startedAt: Date
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var start = Date()
    @State private var finished = false

    var body: some View {
        if !reduceMotion && !finished {
            PaperArtist(startedAt: startedAt, turn: start)
                .task {
                    try? await Task.sleep(for: .milliseconds(850))
                    if !Task.isCancelled { finished = true }
                }
        }
    }
}

private struct PaperArtist: View {
    let startedAt: Date
    var turn: Date? = nil
    @Environment(AppEnvironment.self) private var app
    private var character: CharacterId {
        if case .character(let id) = resolveAppIcon(app.appIcon.icon) { return id }
        return .default
    }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var phase

    var body: some View {
        let actor = MascotArt.art(for: character)
        TimelineView(.animation(minimumInterval: 1.0 / 60, paused: reduceMotion || phase != .active)) { frame in
            let pose = PostcardPose(seconds: reduceMotion ? nil : max(0, frame.date.timeIntervalSince(startedAt)))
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
                Self.draw(in: art, actor: actor, dark: dark, frame: pose)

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

    private static let paths = PostcardArt.paths.mapValues { SVGPath.path($0) }
    private static let dots: Path = {
        var path = Path()
        for y in stride(from: 10, to: 400, by: 20) {
            for x in stride(from: 10, to: 600, by: 20) {
                path.addEllipse(in: CGRect(x: Double(x) - 1.25, y: Double(y) - 1.25, width: 2.5, height: 2.5))
            }
        }
        return path
    }()

    private static func draw(in context: GraphicsContext, actor: MascotArt, dark: Bool, frame: PostcardPose) {
        let colors = dark ? PostcardArt.dark : PostcardArt.light
        func color(_ name: String) -> Color { Color(argb: colors[name]!) }
        let ink = color("ink"), sky = color("sky"), sun = color("sun")
        let paper = color("paper"), wash = color("wash"), guide = color("guide")
        let t = frame.time, u = frame.u
        func smooth(_ a: Double, _ b: Double) -> Double { PostcardPose.smooth(a, b, u) }
        func stroke(_ w: Double, _ dash: [CGFloat] = []) -> StrokeStyle {
            StrokeStyle(lineWidth: w, lineCap: .round, lineJoin: .round, dash: dash)
        }
        func paint(_ c: GraphicsContext, _ name: String, _ fill: Color? = nil, _ w: Double = 4, _ edge: Color? = nil) {
            let path = paths[name]!
            if let fill { c.fill(path, with: .color(fill)) }
            c.stroke(path, with: .color(edge ?? ink), style: stroke(w))
        }
        func place(_ parent: GraphicsContext, _ x: Double, _ y: Double, _ angle: Double = 0, _ scale: Double = 1) -> GraphicsContext {
            var c = parent
            c.translateBy(x: x, y: y)
            c.rotate(by: .radians(angle))
            c.scaleBy(x: scale, y: scale)
            return c
        }
        func star(_ x: Double, _ y: Double, _ radius: Double, _ fill: Color) {
            let c = place(context, x, y, 0, radius / 26)
            let path = MascotArt.props["star"]![0].1
            c.fill(path, with: .color(fill))
            c.stroke(path, with: .color(ink), style: stroke(6.2))
        }
        context.fill(dots, with: .color(guide.opacity(0.46)))
        let peek = sin(t * 1.55), look = sin(.pi * u)
        let gaze = actor.spec.id == .loop ? 0.46 : 1.0
        var figure = place(context, 115 - 4 * peek + 9 * frame.intro, 207 + 6 * peek + 12 * frame.intro,
                           -0.29 + 0.05 * peek + 0.06 * frame.intro, 0.76)
        figure.translateBy(x: -120, y: -120)
        let pose = CharacterStatePose(0, 0, 1, 0, (3 + 5 * look) * gaze, (-8 + 7 * look) * gaze, frame.blink)
        let body = MascotFrame(pose: pose, bodyX: 0, scaleY: 1, joy: 0, propX: 0, propY: 0, parts: [])
        MascotRenderer.drawBody(actor, frame: body, dark: dark, in: figure)
        paint(context, "peek")

        let card = place(context, 314, 175 + 8 * frame.intro, -0.083)
        let shadow = Path(roundedRect: CGRect(x: -144, y: -99, width: 310, height: 225), cornerRadius: 8, style: .circular)
        card.fill(shadow, with: .color(color("shadow")))
        paint(card, "frame", paper, 5.4)
        let inset = Path(roundedRect: CGRect(x: -136, y: -92, width: 270, height: 168), cornerRadius: 2, style: .circular)
        card.fill(inset, with: .color(color("leaf")))
        var grid = card
        grid.clip(to: inset)
        paint(grid, "grid", nil, 1.4, guide)
        var scene = grid
        scene.opacity = 1 - smooth(0.81, 0.99)
        let open = smooth(0.01, 0.42)
        let skyRect = CGRect(x: -76 - open * 265, y: 61 - open * 191, width: open * 530, height: open * 382)
        scene.fill(Path(ellipseIn: skyRect), with: .color(wash))
        let radius = smooth(0.18, 0.43) * 26
        if radius >= 0.1 {
            let light = place(scene, frame.hills ? -54 : 37, -18, 0, radius / 30)
            let circle = Path(ellipseIn: CGRect(x: -30, y: -30, width: 60, height: 60))
            light.fill(circle, with: .color(sun))
            light.stroke(circle, with: .color(ink), style: stroke(3.8))
            for i in 0..<8 { paint(place(light, 0, 0, Double.pi * Double(i) / 4), "ray", nil, 3.6) }
        }
        let m = smooth(0.275, 0.655)
        var land = scene
        land.clip(to: Path(CGRect(x: -138, y: -93, width: 276 * m, height: 170)))
        if frame.hills {
            paint(land, "hills", paper)
            paint(land, "river", sky, 4.5)
            func pine(_ x: Double, _ y: Double, _ k: Double) {
                let c = place(land, x, y, 0, k)
                paint(c, "trunk", nil, 5)
                paint(c, "pine", ink, 3.4)
            }
            pine(74, 12, 0.9)
            pine(41, 24, 0.63)
            pine(-96, 64, 0.55)
        } else {
            paint(land, "mountain", paper, 4.8)
            paint(land, "snow", wash, 3.7)
            paint(land, "ridge", sky, 4.5)
            paint(land, "water", wash)
            paint(land, "ripple", nil, 4, sky)
        }
        let f = smooth(0.47, 0.8)
        if f > 0.01 {
            let flight = place(scene, -24 + 138 * f, -53 - 16 * f - 6 * sin(.pi * f), 0, PostcardPose.smooth(0, 0.18, f))
            flight.stroke(paths["trail"]!, with: .color(sky), style: stroke(2.8, [4, 6]))
            let plane = place(flight, 0, 0, 0.27, 0.35)
            paint(plane, "plane", paper, 5.5)
            paint(plane, "folds", nil, 5.5)
        }
        grid.opacity = 0.18
        for x in [-46.0, 44.0] {
            for y in [-36.0, 20.0] { paint(place(grid, x, y), "cross", nil, 1.7) }
        }
        card.stroke(inset, with: .color(ink), style: stroke(3.4))
        paint(card, "caption", nil, 4, guide)
        for (i, tint) in [sky, sun, color("orange")].enumerated() {
            let dot = CGRect(x: 101.3 + Double(i) * 13, y: 89.3, width: 7.4, height: 7.4)
            card.fill(Path(ellipseIn: dot), with: .color(tint))
        }
        var tape = place(card, -130, -100, -0.44)
        tape.opacity = 0.91
        paint(tape, "tape", sun, 2.8)
        tape.opacity = 0.35
        paint(tape, "shine", nil, 3, paper)
        let pencil = PropPart(name: "pencil", x: frame.pencilX, y: frame.pencilY, angle: frame.angle * 180 / .pi,
                              sx: 0.84, sy: 0.84, opacity: 1, length: nil, color: nil)
        MascotRenderer.drawProps([pencil], dark: dark, in: card)
        star(503, 89, 16 + 2 * sin(t * 1.6), sun)
        star(527, 115, 8, color("orange"))
    }
}
