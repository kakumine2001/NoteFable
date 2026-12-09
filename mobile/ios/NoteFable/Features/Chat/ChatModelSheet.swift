import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

// 模型与推理强度的底部抽屉里的内容（网页 src/components/model-sheet.tsx 的 .model-sheet，Android ChatScreen.kt 的 `ModelSheet`）。
// 外框（把手、圆角、遮罩、下拉关闭、超高时在里面滚动）是 DesignSystem 的 `.nfSheet`；这里只排内容：
// 小标题"模型" → 模型列表（行间距 2，选中的灰底、600、行尾 ✓ 20）→ 当前模型有不止一档强度时：
// "推理强度"与当前档位同行 + 说明文字 + 与桌面网页一致的推理强度滑块（厂商色、流动粒子/Gemini 四芒星、刻度点、圆形滑块，固定 LTR）+ "更快 / 更深入"
// → "完成"（整宽、最小高 50、胶囊，上距 16）。选模型、拖滑块都不关抽屉，点"完成"、遮罩或下拉才关。

/// 推理强度的名字和说明（网页 src/lib/reasoning-labels.ts）。服务端给的是 none / minimal / low / medium / high / xhigh / max。
enum ChatReasoningText {
    static func label(_ effort: String) -> String {
        switch effort {
        case "none": return L("reasoning_none")
        case "minimal": return L("reasoning_minimal")
        case "low": return L("reasoning_low")
        case "medium": return L("reasoning_medium")
        case "high": return L("reasoning_high")
        case "xhigh": return L("reasoning_xhigh")
        case "max": return L("reasoning_max")
        default: return effort
        }
    }

    static func description(_ effort: String) -> String {
        switch effort {
        case "none": return L("reasoning_none_desc")
        case "minimal": return L("reasoning_minimal_desc")
        case "low": return L("reasoning_low_desc")
        case "medium": return L("reasoning_medium_desc")
        case "high": return L("reasoning_high_desc")
        case "xhigh": return L("reasoning_xhigh_desc")
        case "max": return L("reasoning_max_desc")
        default: return ""
        }
    }
}

/// 放在 `.nfSheet` 里的内容。自己读 `app.chat.state`，选了马上反映在抽屉里。
struct ChatModelSheet: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfDismiss) private var dismiss

    init() {}

    var body: some View {
        let state = app.chat.state
        let selected = state.selectedModel
        let current = state.selectedReasoning
        VStack(alignment: .leading, spacing: 0) {
            SheetSectionTitle(L("model"))
            VStack(spacing: 2) {
                ForEach(state.models) { model in
                    NFOptionRow(model.label, isSelected: model.id == selected?.id, style: .sheet) {
                        Haptics.selection()
                        app.chat.selectModel(model.id)
                    }
                }
            }
            if let selected, selected.reasoningEfforts.count > 1 {
                let activeEffort = current.flatMap { selected.reasoningEfforts.contains($0) ? $0 : nil }
                    ?? selected.defaultReasoning
                let activeLabel = ChatReasoningText.label(activeEffort)
                let activeDescription = ChatReasoningText.description(activeEffort)

                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text(L("reasoning"))
                        .font(.nf(13, weight: 600))
                        .foregroundStyle(Sm.muted)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 8)
                    Text(activeLabel)
                        .font(.nf(15, weight: 600))
                        .foregroundStyle(Sm.text)
                }
                .padding(.horizontal, 4)
                .padding(.top, 12)
                .padding(.bottom, 3)

                Text(activeDescription)
                    .font(.nf(14))
                    .foregroundStyle(Sm.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4)
                    .padding(.bottom, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)

                ChatReasoningSlider(
                    provider: selected.provider,
                    efforts: selected.reasoningEfforts,
                    current: activeEffort,
                    currentLabel: activeLabel,
                    currentDescription: activeDescription
                ) { effort in
                    app.chat.selectReasoning(effort)
                }
            }
            SheetDoneButton(L("done")) { dismiss() }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("model_and_reasoning"))
    }
}

/// 与桌面端网页（`ReasoningSlider`）一致的推理强度滑块；固定 `.leftToRight`（docs/architecture/i18n.md）。
private struct ChatReasoningSlider: View {
    let provider: String
    let efforts: [String]
    let current: String
    let currentLabel: String
    let currentDescription: String
    let onSelect: (String) -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isDragging = false

    private static let touchHeight: CGFloat = 44
    private static let trackHeight: CGFloat = 28
    private static let thumbDiameter: CGFloat = 32
    private static let edgeInset: CGFloat = 15

    private static let trackBackground = Color(light: 0xFFE5E7EB, dark: 0x1FFFFFFF)
    private static let trackBorder = Color(light: 0xFFD9DDE3, dark: 0x29FFFFFF)
    private static let tickColor = Color(light: 0xFFADB5BF, dark: 0x57FFFFFF)
    private static let thumbBorder = Color(light: 0x29141417, dark: 0x47000000)
    private static let thumbShadow = Color(light: 0x290F0F0F, dark: 0x73000000)

    private var positions: [String: Double] {
        ReasoningSliderLogic.positions(for: efforts)
    }

    private var sliderPosition: Double {
        positions[current] ?? 0
    }

    private var motionAnimation: Animation? {
        guard !reduceMotion else { return nil }
        return .timingCurve(0.23, 1, 0.32, 1, duration: isDragging ? 0.15 : 0.28)
    }

    private var showParticles: Bool {
        !reduceMotion && current != "none"
    }

    var body: some View {
        VStack(spacing: 2) {
            GeometryReader { proxy in
                let width = proxy.size.width
                let usableWidth = max(0, width - Self.edgeInset * 2)
                let thumbCenterX = Self.edgeInset + CGFloat(sliderPosition / 100.0) * usableWidth
                let fillWidth = max(0, min(width, thumbCenterX))
                let centerY = Self.touchHeight / 2

                ZStack(alignment: .leading) {
                    // 轨道底色 + 厂商色填充 + 流动粒子 + 刻度点，全部裁在胶囊轨道内。
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Self.trackBackground)

                        fillView
                            .frame(width: fillWidth, height: Self.trackHeight)
                            .overlay(alignment: .leading) {
                                if showParticles && fillWidth > 0 {
                                    ChatReasoningParticles(
                                        provider: provider,
                                        sliderPosition: sliderPosition,
                                        trackWidth: width
                                    )
                                    .frame(width: width, height: Self.trackHeight)
                                    .frame(width: fillWidth, height: Self.trackHeight, alignment: .leading)
                                    .clipped()
                                }
                            }
                            .animation(motionAnimation, value: sliderPosition)

                        // 刻度圆点：已滑过处隐藏，未选中的在轨道右侧显示。
                        ForEach(efforts, id: \.self) { effort in
                            let pos = positions[effort] ?? 0
                            let tickX = Self.edgeInset + CGFloat(pos / 100.0) * usableWidth
                            Circle()
                                .fill(Self.tickColor)
                                .frame(width: 4.5, height: 4.5)
                                .opacity(pos <= sliderPosition + 0.5 ? 0 : 1)
                                .position(x: tickX, y: Self.trackHeight / 2)
                                .animation(motionAnimation, value: sliderPosition)
                        }
                    }
                    .frame(width: width, height: Self.trackHeight)
                    .clipShape(Capsule())
                    .overlay {
                        Capsule()
                            .strokeBorder(Self.trackBorder, lineWidth: 0.5)
                    }
                    .position(x: width / 2, y: centerY)

                    // 白色圆形滑块（拖动时轻度放大）。
                    Circle()
                        .fill(Color.white)
                        .frame(width: Self.thumbDiameter, height: Self.thumbDiameter)
                        .overlay {
                            Circle()
                                .strokeBorder(Self.thumbBorder, lineWidth: 0.5)
                        }
                        .shadow(color: Self.thumbShadow, radius: 2.5, x: 0, y: 1)
                        .scaleEffect(isDragging && !reduceMotion ? 1.12 : 1.0)
                        .animation(
                            reduceMotion ? nil : .timingCurve(0.23, 1, 0.32, 1, duration: 0.2),
                            value: isDragging
                        )
                        .position(x: thumbCenterX, y: centerY)
                        .animation(motionAnimation, value: sliderPosition)

                    // 触摸层：轻点立即切换，横向超过阈值时接管拖动，纵向立即让位给 ScrollView / sheet 下拉。
                    ChatReasoningSliderControl(
                        efforts: efforts,
                        current: current,
                        onDragChange: { dragging in
                            if isDragging != dragging {
                                isDragging = dragging
                            }
                        },
                        onSelect: onSelect
                    )
                    .frame(width: width, height: Self.touchHeight)
                    .accessibilityHidden(true)
                }
            }
            .frame(height: Self.touchHeight)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("reasoning_effort"))
            .accessibilityValue("\(currentLabel), \(currentDescription)")
            .accessibilityAdjustableAction { direction in
                let delta = direction == .increment ? 1 : -1
                if let next = ReasoningSliderLogic.step(current: current, efforts: efforts, delta: delta),
                   next != current
                {
                    Haptics.selection()
                    onSelect(next)
                }
            }

            HStack {
                Text(L("reasoning_faster"))
                Spacer()
                Text(L("reasoning_smarter"))
            }
            .font(.nf(12))
            .foregroundStyle(isDragging ? Sm.muted : Sm.faint)
            .padding(.horizontal, 2)
            .accessibilityHidden(true)
        }
        .padding(.horizontal, 2)
        .environment(\.layoutDirection, .leftToRight)
    }

    @ViewBuilder
    private var fillView: some View {
        switch provider {
        case "anthropic":
            Color(argb: 0xFFD97757)
        case "gemini":
            LinearGradient(
                stops: [
                    .init(color: Color(argb: 0xFF4F8EF7), location: 0.0),
                    .init(color: Color(argb: 0xFF7277F1), location: 0.62),
                    .init(color: Color(argb: 0xFF9A74D8), location: 1.0),
                ],
                startPoint: .leading,
                endPoint: .trailing
            )
        default:
            Color(argb: 0xFF5B9FE6)
        }
    }
}

/// 填充条内从右向左漂浮的微光粒子（Gemini 为四芒星，其余为圆点）。
private struct ChatReasoningParticles: View {
    let provider: String
    let sliderPosition: Double
    let trackWidth: CGFloat

    @State private var startDate = Date()

    var body: some View {
        TimelineView(.animation) { context in
            let elapsed = context.date.timeIntervalSince(startDate)
            Canvas { ctx, size in
                let isGemini = provider == "gemini"
                let effectiveWidth = max(Double(trackWidth), Double(size.width))
                let height = Double(size.height)

                for spec in ReasoningSliderLogic.particles {
                    let frame = ReasoningSliderLogic.particleFrame(
                        spec: spec,
                        sliderPosition: sliderPosition,
                        elapsed: elapsed
                    )
                    let x = effectiveWidth * frame.xFraction
                    let y = height * frame.yFraction

                    if isGemini {
                        let alpha = spec.opacity * 0.85 * 0.86 * frame.alphaScale
                        guard alpha > 0.01 else { continue }
                        let half = 4.0 * spec.scale
                        let path = Self.fourPointStarPath(center: CGPoint(x: x, y: y), halfSize: half)
                        ctx.fill(path, with: .color(Color.white.opacity(alpha)))
                    } else {
                        let alpha = spec.opacity * 0.72 * frame.alphaScale
                        guard alpha > 0.01 else { continue }
                        let glowR = 3.2 * spec.scale
                        let dotR = 1.5 * spec.scale
                        ctx.fill(
                            Path(ellipseIn: CGRect(x: x - glowR, y: y - glowR, width: glowR * 2, height: glowR * 2)),
                            with: .color(Color.white.opacity(alpha * 0.35))
                        )
                        ctx.fill(
                            Path(ellipseIn: CGRect(x: x - dotR, y: y - dotR, width: dotR * 2, height: dotR * 2)),
                            with: .color(Color.white.opacity(alpha))
                        )
                    }
                }
            }
        }
        .allowsHitTesting(false)
    }

    private static func fourPointStarPath(center: CGPoint, halfSize: Double) -> Path {
        let cx = center.x
        let cy = center.y
        let h = CGFloat(halfSize)
        let c = h * 0.4475
        var path = Path()
        path.move(to: CGPoint(x: cx, y: cy - h))
        path.addCurve(
            to: CGPoint(x: cx + h, y: cy),
            control1: CGPoint(x: cx, y: cy - c),
            control2: CGPoint(x: cx + c, y: cy)
        )
        path.addCurve(
            to: CGPoint(x: cx, y: cy + h),
            control1: CGPoint(x: cx + c, y: cy),
            control2: CGPoint(x: cx, y: cy + c)
        )
        path.addCurve(
            to: CGPoint(x: cx - h, y: cy),
            control1: CGPoint(x: cx, y: cy + c),
            control2: CGPoint(x: cx - c, y: cy)
        )
        path.addCurve(
            to: CGPoint(x: cx, y: cy - h),
            control1: CGPoint(x: cx - c, y: cy),
            control2: CGPoint(x: cx, y: cy - c)
        )
        path.closeSubpath()
        return path
    }
}

private struct ChatReasoningSliderControl: UIViewRepresentable {
    let efforts: [String]
    let current: String
    let onDragChange: (Bool) -> Void
    let onSelect: (String) -> Void

    func makeUIView(context: Context) -> ReasoningSliderGestureView {
        ReasoningSliderGestureView()
    }

    func updateUIView(_ uiView: ReasoningSliderGestureView, context: Context) {
        uiView.efforts = efforts
        uiView.current = current
        uiView.onDragChange = onDragChange
        uiView.onSelect = onSelect
    }
}

/// 仅响应横向拖动的手势识别器：纵向移动超过阈值时立即失败，把滚动和下拉关闭还给父容器。
private final class ReasoningSliderHorizontalDragRecognizer: UIGestureRecognizer {
    private var trackedTouch: UITouch?
    private var startInWindow: CGPoint?
    private(set) var currentX: CGFloat = 0

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard trackedTouch == nil, let touch = touches.first, let view else {
            state = .failed
            return
        }
        trackedTouch = touch
        startInWindow = touch.location(in: nil)
        currentX = touch.location(in: view).x
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesMoved(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch), let view else { return }
        currentX = touch.location(in: view).x

        if state == .possible {
            let now = touch.location(in: nil)
            let start = startInWindow ?? now
            switch ReasoningSliderLogic.evaluateDragStart(
                dx: Double(now.x - start.x),
                dy: Double(now.y - start.y)
            ) {
            case .begin:
                state = .began
            case .fail:
                state = .failed
            case .undecided:
                break
            }
        } else if state == .began || state == .changed {
            state = .changed
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        if let view {
            currentX = touch.location(in: view).x
        }
        if state == .began || state == .changed {
            state = .ended
        } else {
            state = .failed
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        guard let touch = trackedTouch, touches.contains(touch) else { return }
        if state == .began || state == .changed {
            state = .cancelled
        } else {
            state = .failed
        }
    }

    override func reset() {
        super.reset()
        trackedTouch = nil
        startInWindow = nil
        currentX = 0
    }
}

private final class ReasoningSliderGestureView: UIView, UIGestureRecognizerDelegate {
    var efforts: [String] = []
    var current: String = ""
    var onDragChange: ((Bool) -> Void)?
    var onSelect: ((String) -> Void)?
    private var lastEmitted: String = ""
    private lazy var dragRecognizer = ReasoningSliderHorizontalDragRecognizer(target: self, action: #selector(handleDrag(_:)))
    private lazy var tapRecognizer = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isExclusiveTouch = true
        dragRecognizer.delegate = self
        dragRecognizer.cancelsTouchesInView = false
        tapRecognizer.delegate = self
        tapRecognizer.require(toFail: dragRecognizer)
        addGestureRecognizer(dragRecognizer)
        addGestureRecognizer(tapRecognizer)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer === dragRecognizer && otherGestureRecognizer is UIPanGestureRecognizer {
            return true
        }
        return false
    }

    @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
        guard recognizer.state == .ended else { return }
        lastEmitted = current
        emit(at: recognizer.location(in: self).x)
    }

    @objc private func handleDrag(_ recognizer: ReasoningSliderHorizontalDragRecognizer) {
        switch recognizer.state {
        case .began:
            lastEmitted = current
            onDragChange?(true)
            emit(at: recognizer.currentX)
        case .changed:
            emit(at: recognizer.currentX)
        case .ended:
            emit(at: recognizer.currentX)
            onDragChange?(false)
        case .cancelled:
            onDragChange?(false)
        default:
            break
        }
    }

    private func emit(at x: CGFloat) {
        let width = Double(bounds.width)
        guard width > 0, !efforts.isEmpty else { return }
        let position = ReasoningSliderLogic.position(fromX: Double(x), trackWidth: width, thumbDiameter: 30)
        if let snapped = ReasoningSliderLogic.snap(position: position, efforts: efforts), snapped != lastEmitted {
            lastEmitted = snapped
            Haptics.selection()
            onSelect?(snapped)
        }
    }
}
