import Foundation

// 7 个预设 AI 角色的模型类型、语义状态机和姿态计算（网页 src/lib/characters.ts，Android data/Characters.kt）。
// 角色数据本身（CharacterId、图层路径、眼睛、动作参数、viewBox）在 CharactersData.generated.swift，
// 由 scripts/gen-ios-characters.ts 从 src/lib/characters.ts 生成，不手改。
// 坐标都是 240×240 画布上的 SVG 用户单位；颜色是 0xAARRGGBB（配 `Color(argb:)`）。

extension CharacterId: Identifiable {
    /// 网页 / 存储里的 id（"quill"、"foldie"…）。
    var id: String { rawValue }

    static func fromId(_ value: String?) -> CharacterId? {
        value.flatMap { CharacterId(rawValue: $0) }
    }
}

enum CharacterState: String, CaseIterable, Sendable {
    case idle
    case typing
    case thinking
    case searching
    case reading
    case responding
    case drafting
    case completed
    case error
    case hidden

    var active: Bool { self == .thinking || self == .searching || self == .reading || self == .responding || self == .drafting }
    var hasProps: Bool { active || burstMs != nil }
    var burstMs: Int? {
        switch self {
        case .completed: return CharacterOutcome.completed.durationMs
        case .error: return CharacterOutcome.error.durationMs
        default: return nil
        }
    }
}

enum CharacterActivityState: String, Sendable {
    case searching, reading, drafting
}

func deriveRunningCharacterActivity(_ steps: [ActivityStep]) -> CharacterActivityState? {
    for step in steps.reversed() {
        switch step {
        case .web(_, false, _): return .searching
        case .tool(_, false, let name, _):
            return name.hasPrefix("propose_") || name == "finish_page_draft" ? .drafting : .reading
        default: continue
        }
    }
    return nil
}

func characterDwellMs(from: CharacterState, to: CharacterState, elapsedMs: Int) -> Int {
    from != to && from.active && to.active ? max(0, CharacterCatalog.dwellMs - elapsedMs) : 0
}

enum CharacterOutcome: String, Sendable {
    case completed
    case error

    /// 回合结束后短暂反馈停留多久（网页 characterOutcomeDurationMs）。
    var durationMs: Int { self == .completed ? CharacterCatalog.completedMs : CharacterCatalog.errorMs }
}

enum CharacterStrokeCap: String, Sendable {
    case butt
    case round
    case square
}

enum CharacterStrokeJoin: String, Sendable {
    case miter
    case round
    case bevel
}

struct CharacterPath: Equatable, Sendable {
    let d: String
    let fillArgb: UInt32?
    let strokeArgb: UInt32?
    let strokeWidth: Double
    let strokeCap: CharacterStrokeCap
    let strokeJoin: CharacterStrokeJoin
    let evenOdd: Bool
}

enum CharacterEye: Equatable, Sendable {
    case capsule(Capsule)
    case polygon(Polygon)

    struct Capsule: Equatable, Sendable {
        let x: Double
        let y: Double
        let width: Double
        let height: Double
        let rx: Double
        let rotation: Double
        let cx: Double
        let cy: Double
        let fillArgb: UInt32
    }

    struct Polygon: Equatable, Sendable {
        let d: String
        let cx: Double
        let cy: Double
        let fillArgb: UInt32
    }

    var cx: Double {
        switch self {
        case .capsule(let eye): return eye.cx
        case .polygon(let eye): return eye.cx
        }
    }

    var cy: Double {
        switch self {
        case .capsule(let eye): return eye.cy
        case .polygon(let eye): return eye.cy
        }
    }

    var fillArgb: UInt32 {
        switch self {
        case .capsule(let eye): return eye.fillArgb
        case .polygon(let eye): return eye.fillArgb
        }
    }
}

struct CharacterMotionSpec: Equatable, Sendable {
    let floatAmplitude: Double
    let floatDurationMs: Int
    let idleAccentDeg: Double
    let idleBodyTiltDeg: Double
    let typingTiltDeg: Double
    let typingAccentDeg: Double
    let typingGazeY: Double
    let thinkingTiltDeg: Double
    let thinkingAccentDeg: Double
    let thinkingGazeX: Double
    let respondingTiltDeg: Double
    let respondingAccentDeg: Double
    let completedNodY: Double
    let completedAccentDeg: Double
    let errorDropY: Double
    let errorTiltDeg: Double
    let errorAccentDeg: Double
}

struct CharacterArtSpec: Equatable, Sendable {
    let id: CharacterId
    let accentPivotX: Double
    let accentPivotY: Double
    let eyeCenterX: Double
    let eyeCenterY: Double
    let shadowRx: Double
    let backAccentPaths: [CharacterPath]
    let bodyPaths: [CharacterPath]
    let frontAccentPaths: [CharacterPath]
    let eyes: [CharacterEye]
    let motion: CharacterMotionSpec
}

struct CharacterStatePose: Hashable, Sendable {
    let bodyOffsetY: Double
    let bodyTiltDeg: Double
    let bodyScale: Double
    let accentDeg: Double
    let gazeX: Double
    let gazeY: Double
    let eyeScaleY: Double

    init(
        _ bodyOffsetY: Double, _ bodyTiltDeg: Double, _ bodyScale: Double, _ accentDeg: Double,
        _ gazeX: Double, _ gazeY: Double, _ eyeScaleY: Double
    ) {
        self.bodyOffsetY = bodyOffsetY
        self.bodyTiltDeg = bodyTiltDeg
        self.bodyScale = bodyScale
        self.accentDeg = accentDeg
        self.gazeX = gazeX
        self.gazeY = gazeY
        self.eyeScaleY = eyeScaleY
    }
}

/// SVG 的 viewBox（网页 CHARACTER_ICON_VIEWBOX / CHARACTER_HERO_VIEWBOX）。
struct CharacterViewBox: Equatable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

/// 角色数据的入口。`specs`、`iconViewBox`、`heroViewBox` 在生成的文件里。
enum CharacterCatalog {
    static func spec(_ id: CharacterId) -> CharacterArtSpec {
        // 生成的表覆盖全部 case（CharactersTests 检查）。
        specs[id]!
    }

    /// 每个（角色，状态）固定的代表姿态（网页 getCharacterStatePose）：系统关掉动画或不在前台时就画这个，各状态仍然分得清。
    static func pose(_ id: CharacterId, _ state: CharacterState) -> CharacterStatePose {
        CharacterMotionTimeline.frame(id, state).pose
    }
}

func resolveCharacterState(
    hidden: Bool = false,
    hasError: Bool = false,
    isResponding: Bool = false,
    isThinking: Bool = false,
    isCompleted: Bool = false,
    isTyping: Bool = false,
    activityState: CharacterActivityState? = nil
) -> CharacterState {
    if hidden { return .hidden }
    if hasError { return .error }
    if let activityState, let state = CharacterState(rawValue: activityState.rawValue) { return state }
    if isResponding { return .responding }
    if isThinking { return .thinking }
    if isCompleted { return .completed }
    if isTyping { return .typing }
    return .idle
}

/// 把界面上真实的回合信号换成角色状态；按了停止就立刻离开 thinking / responding。
func deriveTurnCharacterState(
    isBusy: Bool,
    isStopping: Bool = false,
    hasOutput: Bool = false,
    outcome: CharacterOutcome? = nil,
    isTyping: Bool = false,
    hidden: Bool = false,
    activityState: CharacterActivityState? = nil
) -> CharacterState {
    let active = isBusy && !isStopping
    return resolveCharacterState(
        hidden: hidden,
        hasError: outcome == .error,
        isResponding: active && hasOutput,
        isThinking: active && !hasOutput,
        isCompleted: !active && outcome == .completed,
        isTyping: isTyping,
        activityState: active ? activityState : nil
    )
}

struct PropAnchor: Sendable {
    let x, y, lens, top, fabX, fabY: Double
}

struct PropPath: Sendable {
    let d: String
    let fill, stroke: String?
    let width, opacity: Double
}

struct PropPart: Equatable, Sendable {
    let name: String
    let x, y, angle, sx, sy, opacity: Double
    let length: Double?
    let color: String?
}

struct MascotFrame: Equatable, Sendable {
    let pose: CharacterStatePose
    let bodyX, scaleY, joy, propX, propY: Double
    let parts: [PropPart]
}

// Same local coordinates and seconds as character-motion.ts. Children of
// lens, book and note are drawn in the parent's coordinate system.
enum CharacterMotionTimeline {
    private static func ease(_ value: Double) -> Double {
        let v = max(0, min(1, value))
        return v * v * (3 - 2 * v)
    }

    private static func ramp(_ p: Double, _ a: Double, _ b: Double) -> Double { ease((p - a) / (b - a)) }
    private static func bell(_ p: Double, _ mid: Double, _ w: Double) -> Double { 1 - ease(abs(p - mid) / w) }

    // Arc length of the five quadratic waves, up to the nib.
    private static func inkLength(_ i: Int, _ k: Double) -> Double {
        func primitive(_ z: Double) -> Double { 0.5 * (z * hypot(12, z) + 144 * asinh(z / 12)) }
        func segment(_ start: Double, _ delta: Double, _ t: Double) -> Double {
            (primitive(start + delta * t) - primitive(start)) / delta
        }
        if i == 0 { return segment(-22, 36, k) }
        return segment(-22, 36, 1) + Double(i - 1) * segment(-14, 28, 1) + segment(-14, 28, k)
    }

    static func frame(_ id: CharacterId, _ state: CharacterState, seconds: Double? = nil, restingPencil: Bool = false) -> MascotFrame {
        let m = CharacterCatalog.spec(id).motion
        let anchor = CharacterCatalog.anchors[id]!
        let tau = 2 * Double.pi
        let t = seconds.map { $0 + (state == .responding ? CharacterTiming.writingStart : 0) } ?? CharacterCatalog.stillSeconds[state]!
        let breath = sin(t * tau / CharacterTiming.breath)
        var parts: [PropPart] = []
        func add(_ name: String, _ x: Double, _ y: Double, _ angle: Double = 0,
                 _ sx: Double = 1, _ sy: Double? = nil, _ opacity: Double = 1,
                 length: Double? = nil, color: String? = nil) {
            parts.append(PropPart(name: name, x: x, y: y, angle: angle, sx: sx, sy: sy ?? sx,
                                  opacity: opacity, length: length, color: color))
        }
        func trace(_ name: String, _ length: Double, _ fade: Double, _ x: Double = 0, _ y: Double = 0) {
            add(name, x, y, 0, 1, 1, fade * min(1, length / 5.5), length: length)
        }
        var x = 0.0, y = 0.0, angle = 0.0, sx = 1.0, sy = 1.0, accent = 0.0
        var dx = 0.0, dy = 0.0, lid = 1.0, joy = 0.0
        if seconds != nil && state.burstMs == nil && state != .hidden {
            let blink = (t + Double(CharacterId.allCases.firstIndex(of: id)!) * CharacterTiming.blinkStagger).truncatingRemainder(dividingBy: CharacterTiming.blink)
            lid = 1 - 0.9 * max(bell(blink, 2.63, 0.105), bell(blink, 5.83, 0.105), bell(blink, 6.1, 0.105))
        }
        switch state {
        case .hidden: break
        case .idle:
            let f = 0.5 - 0.5 * cos(t * tau * 1000 / Double(m.floatDurationMs))
            let u = t.truncatingRemainder(dividingBy: CharacterTiming.idleAccent)
            if restingPencil {
                let tilt = seconds == nil ? 0 : bell(u, 1.1, 0.38) - 0.4 * bell(u, 1.55, 0.27)
                add("pencil", 190 + 3.3 * tilt, 191 - 4.1 * f, 30 - 8 * tilt, 0.9)
            }
            y = -m.floatAmplitude * f
            angle = m.idleBodyTiltDeg * f
            accent = m.idleAccentDeg * (bell(u, 1.1, 0.21) - 0.36 * bell(u, 1.42, 0.19) + 0.3 * bell(u, 1.67, 0.15))
        case .typing:
            y = 2 + breath * 2.7
            angle = m.typingTiltDeg * 2.45 + breath * 1.25
            accent = -m.typingAccentDeg * (1.3 + 0.55 * breath)
            dx = 2
            dy = m.typingGazeY
            lid *= 0.93
        case .thinking:
            let rock = cos(t * tau / CharacterTiming.thinking)
            y = -3 - 2.7 * sin(t * tau / CharacterTiming.thinking)
            angle = m.thinkingTiltDeg * 1.7 * rock
            accent = m.thinkingAccentDeg * (0.4 + 0.65 * rock)
            dx = m.thinkingGazeX * tanh(rock * 2)
            dy = -5.2 + 1.5 * rock
            for i in 0..<3 {
                let k = sin((t - Double(i) * CharacterTiming.dotStagger) * tau / CharacterTiming.dots)
                let z = [0.72, 0.95, 1.15][i] * (1 + k * 0.09)
                add("dots", 223 + Double(i) * 34, 85 - Double(i) * 22 - k * 7, 0, z, color: i == 2 ? "sun" : "warm")
            }
        case .searching:
            let w = t * tau / CharacterTiming.searching
            let scan = sin(w)
            y = -1 - 4 * cos(w)
            angle = 1 + 4 * scan
            accent = m.thinkingAccentDeg * (0.4 + 0.52 * scan)
            dx = 3 + 5 * scan
            dy = -3 + 5 * cos(w * 2)
            add("lens", 252 + 8 * scan + anchor.lens, 112 + 17 * cos(w * 2), 10 + 15 * scan)
            let pulse = 1 + 0.07 * sin(2 * w)
            add("signal", 0, 0, 0, pulse, pulse, 0.62 + 0.36 * sin(2 * w))
        case .reading:
            let u = t.truncatingRemainder(dividingBy: CharacterTiming.reading) / CharacterTiming.reading
            let scan = ramp(u, 0, 0.33) - ramp(u, 0.33, 0.41) + ramp(u, 0.42, 0.74) - ramp(u, 0.8, 1)
            y = 2 + 2.6 * sin(u * 2 * tau)
            angle = 4 + 1.5 * sin(u * 2 * tau)
            accent = m.respondingAccentDeg * (0.6 + 0.4 * scan)
            dx = -4 + 11 * scan
            dy = 5 + 2 * scan
            lid *= 0.89
            add("book", 232, 172 + 2 * breath, -4 + 1.6 * breath)
            trace("mark", ramp(u, 0.15, 0.48) * 30.8, 1 - ramp(u, 0.71, 0.87))
            let turn = ramp(u, 0.58, 0.96)
            add("flap", 0, 0, 0, 1 - 2 * turn, 1 + 0.13 * sin(Double.pi * turn), ramp(u, 0.55, 0.64) * (1 - ramp(u, 0.9, 1)))
        case .responding:
            let u = t.truncatingRemainder(dividingBy: CharacterTiming.writing) / CharacterTiming.writing
            let f = ramp(u, 0.035, 0.78)
            let back = ramp(u, 0.8, 1)
            let rhythm = sin(tau * f * 2.5)
            let lift = sin(Double.pi * back)
            y = -1 - 3.7 * rhythm - 3 * lift
            angle = m.respondingTiltDeg * 1.6 + 1.6 * rhythm
            accent = m.respondingAccentDeg * (0.68 + 0.5 * rhythm)
            dx = 4 + 4 * (f - back)
            dy = 6 - 2.5 * lift - rhythm
            let z = f * 5
            let i = min(4, Int(z))
            let k = z - Double(i)
            let h = i == 0 ? -22 * k * (1 - k) - 4 * k * k : -4 + (i % 2 == 1 ? 14.0 : -14.0) * k * (1 - k)
            trace("scribble", inkLength(i, k), 1 - ramp(u, 0.77, 0.995), 196, 203)
            add("pencil", 196 + 60 * (f - back), 203 + h - 30 * lift + 4 * back, 33 - 13 * f + 13 * back + 5 * rhythm - 8 * lift)
        case .drafting:
            let u = t.truncatingRemainder(dividingBy: CharacterTiming.drafting) / CharacterTiming.drafting
            let f = ramp(u, 0.15, 0.67)
            let back = ramp(u, 0.71, 0.99)
            let lift = sin(Double.pi * back)
            let jot = sin(f * tau * 2)
            y = 1 + 2.7 * jot - 4 * lift
            angle = 4 + 1.8 * jot
            accent = m.typingAccentDeg * (0.4 + 0.6 * jot)
            dx = 2 + 5 * (f - back)
            dy = 6 - 4 * lift
            add("note", 240, 150, -8 + 1.4 * breath)
            trace("edit", f * 42, 1 - ramp(u, 0.8, 1))
            add("pencil", -21 + 42 * (f - back), 28 - 3 * jot - 26 * lift, 44 + 6 * jot - 7 * lift, 0.75)
        case .completed:
            let dip = bell(t, 0.12, 0.12)
            let jump = bell(t, 0.34, 0.22)
            let land = bell(t, 0.61, 0.16)
            y = m.completedNodY * (dip + 0.58 * land) - 9 * jump
            angle = 3 * dip - 3 * jump + 1.4 * land
            sx = 1 + 0.055 * dip - 0.028 * jump + 0.028 * land
            sy = 1 - 0.058 * dip + 0.032 * jump - 0.03 * land
            accent = m.completedAccentDeg * (dip - 1.2 * jump + 0.4 * land)
            joy = ramp(t, 0.07, 0.18) * (1 - ramp(t, 0.54, 0.72))
            for i in 0..<3 {
                let u = t - Double(i) * CharacterTiming.starStagger
                let pop = ramp(u, 0.01, 0.23)
                let fade = 1 - ramp(u, 0.49, 0.86)
                let fly = ramp(u, 0, 0.8)
                let scale = [1.0, 0.62, 0.49][i] * (pop + 0.17 * bell(u, 0.23, 0.13)) * (0.7 + 0.3 * fade)
                let starX = [231.0, 274.0, 257.0][i] + fly * 13
                let starY = [78.0, 106.0, 42.0][i] - fly * 17
                add("star", starX, starY, -20 + 40 * fly, scale, scale, fade * pop, color: i == 1 ? "orange" : "sun")
            }
        case .error:
            let drop = ramp(t, 0, 0.28) * (1 - ramp(t, 0.64, CharacterTiming.errorEnd))
            x = 7 * sin(t * tau * 5.5) * (1 - ramp(t, 0.12, 0.45))
            y = drop * m.errorDropY * 1.55
            angle = m.errorTiltDeg * 2 * drop
            accent = m.errorAccentDeg * drop
            dy = 6 * drop
            lid = 1 - 0.36 * drop
            let f = ramp(t, 0, 0.2) * (1 - ramp(t, 0.66, 0.97))
            let scale = f + 0.13 * bell(t, 0.22, 0.12)
            add("bang", 242, 90, 9 + 12 * sin(t * 14) * exp(-t * 2), scale, scale, f)
        }
        if id == .loop {
            dy *= 0.48
            dx *= 0.75
        }
        if id == .orbit || id == .velo { accent *= 0.46 }
        let high = state == .thinking || state == .completed || state == .error
        let pose = CharacterStatePose(y, angle, sx, accent, dx, dy, lid * (1 - 0.8 * joy))
        return MascotFrame(pose: pose, bodyX: x, scaleY: sy, joy: joy,
                           propX: anchor.x + (high ? anchor.top : 0), propY: anchor.y, parts: parts)
    }
}

extension MascotFrame {
    func blending(from previous: MascotFrame?, elapsed: Double) -> MascotFrame {
        guard let previous, elapsed < 0.14 else { return self }
        let weight = 1 - pow(1 - max(0, elapsed) / 0.14, 3)
        func mix(_ a: Double, _ b: Double) -> Double { a + (b - a) * weight }
        let a = previous.pose
        let b = pose
        let body = CharacterStatePose(
            mix(a.bodyOffsetY, b.bodyOffsetY), mix(a.bodyTiltDeg, b.bodyTiltDeg), mix(a.bodyScale, b.bodyScale),
            mix(a.accentDeg, b.accentDeg), mix(a.gazeX, b.gazeX), mix(a.gazeY, b.gazeY), mix(a.eyeScaleY, b.eyeScaleY)
        )
        return MascotFrame(pose: body, bodyX: mix(previous.bodyX, bodyX), scaleY: mix(previous.scaleY, scaleY),
                           joy: mix(previous.joy, joy), propX: propX, propY: propY, parts: parts)
    }
}

struct PostcardPose {
    let time, u, intro, pencilX, pencilY, angle, blink: Double
    let hills: Bool

    static func smooth(_ a: Double, _ b: Double, _ x: Double) -> Double {
        let v = min(1, max(0, (x - a) / (b - a)))
        return v * v * (3 - 2 * v)
    }

    init(seconds: Double?) {
        let t = seconds ?? 0
        let beat = seconds == nil ? 0.681 : t / 8.6 + 0.05
        time = t
        u = beat.truncatingRemainder(dividingBy: 1)
        hills = Int(beat) % 2 == 1
        intro = seconds == nil ? 0 : 1 - Self.smooth(0, 0.32, t)
        let f = Self.smooth(0.04, 0.70, u) - Self.smooth(0.795, 1, u)
        let lift = Self.smooth(0.7, 0.79, u) * (1 - Self.smooth(0.88, 1, u))
        pencilX = -119 + 237 * f
        pencilY = -56 + 109 * f + 6 * sin(f * .pi * 4) - 17 * lift
        angle = 0.66 - 0.17 * f + 0.045 * cos(3 * t)
        let phase = ((t + 0.8).truncatingRemainder(dividingBy: 4.73) - 3.17) / 0.076
        blink = seconds == nil ? 1 : 1 - 0.93 * exp(-phase * phase)
    }
}
