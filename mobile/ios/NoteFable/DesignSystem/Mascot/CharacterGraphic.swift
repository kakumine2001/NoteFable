import SwiftUI

enum CharacterStage { case icon, chat, hero }

struct CharacterGraphic: View {
    let id: CharacterId
    let state: CharacterState
    let size: CGFloat
    let stage: CharacterStage
    let animated: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.colorScheme) private var colorScheme
    @State private var shown: CharacterState
    @State private var since = Date()
    @State private var finished: CharacterState?

    init(id: CharacterId, state: CharacterState = .idle, size: CGFloat, stage: CharacterStage = .icon, animated: Bool = false) {
        self.id = id
        self.state = state
        self.size = size
        self.stage = stage
        self.animated = animated
        _shown = State(initialValue: animated ? state : .idle)
    }

    var body: some View {
        let enabled = animated && state != .hidden
        let target: CharacterState = enabled ? state : .idle
        let current = target.active && shown.active ? shown : target
        let live = enabled && !reduceMotion && scenePhase == .active
        let ticking = live && finished != current
        let hero = stage == .hero && enabled
        let art = MascotArt.art(for: id)
        let dark = colorScheme == .dark
        let height = hero ? size * 1.0625 : size
        let box = current.hasProps ? CharacterCatalog.propViewBox : (hero ? CharacterCatalog.heroViewBox : CharacterCatalog.iconViewBox)
        let width = current.hasProps ? height * box.width / box.height : size

        TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !ticking)) { timeline in
            let elapsed = shown == current ? max(0, timeline.date.timeIntervalSince(since)) : 0
            let frame = CharacterMotionTimeline.frame(id, current, seconds: live ? elapsed : nil)
            Canvas { context, canvasSize in
                MascotRenderer.draw(art, frame: frame, hero: hero, dark: dark, box: box, in: context, size: canvasSize)
            }
        }
        .frame(width: width, height: height)
        .animation(stage == .chat && !reduceMotion ? .easeOut(duration: 0.16) : nil, value: width)
        .accessibilityHidden(true)
        .task(id: target) {
            guard shown != target else { return }
            let delay = characterDwellMs(from: shown, to: target, elapsedMs: Int(Date().timeIntervalSince(since) * 1000))
            if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
            guard !Task.isCancelled else { return }
            since = Date()
            shown = target
            finished = nil
        }
        .task(id: shown) {
            guard let duration = shown.burstMs else { return }
            try? await Task.sleep(for: .milliseconds(duration))
            if !Task.isCancelled { finished = shown }
        }
    }
}

enum MascotRenderer {
    static func draw(_ art: MascotArt, frame: MascotFrame, hero: Bool, dark: Bool, box: CharacterViewBox,
                     in context: GraphicsContext, size: CGSize) {
        let fit = size.height / box.height
        var canvas = context
        canvas.translateBy(x: (size.width - box.width * fit) / 2, y: 0)
        canvas.scaleBy(x: fit, y: fit)
        canvas.translateBy(x: -box.x, y: -box.y)
        let pose = frame.pose
        if hero {
            let rx = art.spec.shadowRx * (1 + pose.bodyOffsetY * 0.012)
            let shadow = Path(ellipseIn: CGRect(x: 120 - rx, y: 220.5, width: rx * 2, height: 13))
            let color = Color(argb: dark ? 0xFFAAB9D2 : 0xFF13233F)
            canvas.fill(shadow, with: .color(color.opacity(0.105 + pose.bodyOffsetY * 0.003)))
        }
        let pivot = CharacterCatalog.pivots["body"]!
        var figure = canvas
        figure.translateBy(x: frame.bodyX, y: pose.bodyOffsetY)
        figure.rotate(degrees: pose.bodyTiltDeg, around: pivot)
        figure.scale(x: pose.bodyScale, y: frame.scaleY, around: pivot)
        var accent = figure
        accent.rotate(degrees: pose.accentDeg, around: art.accentPivot)
        let rim = dark && CharacterCatalog.darkBodies.contains(art.spec.id)
        drawLayers(art.backAccents, rim: rim, in: accent)
        drawLayers(art.body, rim: rim, in: figure)
        drawLayers(art.frontAccents, rim: rim, in: accent)
        figure.translateBy(x: pose.gazeX, y: pose.gazeY)
        for eye in art.eyes {
            var blink = figure
            blink.rotate(degrees: eye.rotation, around: eye.center)
            blink.scale(x: 1, y: pose.eyeScaleY, around: eye.center)
            blink.fill(eye.path, with: .color(eye.fill.opacity(1 - frame.joy)))
            if frame.joy > 0 {
                var smile = figure
                smile.translateBy(x: eye.center.x, y: eye.center.y)
                smile.scaleBy(x: 1, y: frame.joy)
                smile.stroke(MascotArt.smile, with: .color(eye.fill.opacity(frame.joy)), style: roundStroke(7))
            }
        }
        canvas.translateBy(x: frame.propX, y: frame.propY)
        drawProps(frame.parts, dark: dark, in: canvas)
    }

    private static func roundStroke(_ width: Double) -> StrokeStyle {
        StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round)
    }

    private static func drawProps(_ parts: [PropPart], dark: Bool, in context: GraphicsContext) {
        let palette = dark ? CharacterCatalog.dark : CharacterCatalog.light
        var parent = context
        for part in parts where part.opacity > 0 {
            var layer = parent
            layer.translateBy(x: part.x, y: part.y)
            layer.rotate(by: .degrees(part.angle))
            layer.scaleBy(x: part.sx, y: part.sy)
            layer.opacity = part.opacity
            if ["lens", "book", "note"].contains(part.name) { parent = layer }
            for (index, pair) in MascotArt.props[part.name]!.enumerated() {
                let (spec, path) = pair
                if dark && index == 0 && ["book", "note", "pencil"].contains(part.name) {
                    layer.stroke(path, with: .color(Color(argb: palette["ink"]!)), style: roundStroke(13))
                }
                if let fill = part.color ?? spec.fill {
                    layer.fill(path, with: .color(Color(argb: palette[fill]!).opacity(spec.opacity)))
                }
                if let stroke = spec.stroke {
                    // Path.trimmedPath takes a fraction. The timeline gives absolute SVG arc lengths.
                    let length = part.name == "scribble" ? 73.300113 : (part.name == "mark" ? 28.228064 : 42)
                    let segment = part.length.map { path.trimmedPath(from: 0, to: min(1, $0 / length)) } ?? path
                    layer.stroke(segment, with: .color(Color(argb: palette[stroke]!).opacity(spec.opacity)), style: roundStroke(spec.width))
                }
            }
        }
    }

    private static func drawLayers(_ layers: [MascotLayer], rim: Bool, in context: GraphicsContext) {
        if rim {
            for layer in layers {
                context.stroke(layer.path, with: .color(Color(argb: 0xFF98ABC5).opacity(0.78)),
                               style: roundStroke((layer.strokeStyle?.lineWidth ?? 0) + 6))
            }
        }
        for layer in layers {
            if let fill = layer.fill { context.fill(layer.path, with: .color(fill), style: layer.fillStyle) }
            if let stroke = layer.stroke, let style = layer.strokeStyle {
                context.stroke(layer.path, with: .color(stroke), style: style)
            }
        }
    }
}

private extension GraphicsContext {
    mutating func scale(x: Double, y: Double, around pivot: CGPoint) {
        guard x != 1 || y != 1 else { return }
        translateBy(x: pivot.x, y: pivot.y)
        scaleBy(x: CGFloat(x), y: CGFloat(y))
        translateBy(x: -pivot.x, y: -pivot.y)
    }

    /// 顺时针为正（坐标系 y 朝下，和 SVG 的 rotate 一样）。
    mutating func rotate(degrees: Double, around pivot: CGPoint) {
        guard degrees != 0 else { return }
        translateBy(x: pivot.x, y: pivot.y)
        rotate(by: Angle.degrees(degrees))
        translateBy(x: -pivot.x, y: -pivot.y)
    }
}
