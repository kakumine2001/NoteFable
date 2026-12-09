import Foundation

/// 单个漂浮粒子的确定性参数（与网页 `src/components/reasoning-slider.tsx`、Android `ReasoningSlider.kt` 同一套种子）。
struct ReasoningParticleSpec: Equatable, Sendable {
    let duration: Double
    let opacity: Double
    let scale: Double
    let stagger: Double
    let topFraction: Double
}

struct ReasoningParticleFrame: Equatable, Sendable {
    let xFraction: Double
    let yFraction: Double
    let alphaScale: Double
}

enum ReasoningDragStart: Equatable, Sendable {
    case undecided
    case begin
    case fail
}

/// 推理强度滑块的纯数学计算（对应网页 `src/lib/reasoning-slider.ts` 与 Android `ReasoningSlider.kt`）。
enum ReasoningSliderLogic {
    static let particleCount = 14
    static let particleTravelSeconds = 1.9
    static let dragThreshold: Double = 6.0

    static func evaluateDragStart(dx: Double, dy: Double) -> ReasoningDragStart {
        let adx = abs(dx)
        let ady = abs(dy)
        guard max(adx, ady) >= dragThreshold else { return .undecided }
        return adx >= ady ? .begin : .fail
    }

    static let particles: [ReasoningParticleSpec] = (0..<particleCount).map { index in
        let speedScale = 1.0 + (seededFraction(index: index, seed: 21) - 0.5) * 0.4
        let duration = particleTravelSeconds / speedScale
        return ReasoningParticleSpec(
            duration: duration,
            opacity: 0.4 + seededFraction(index: index, seed: 11) * 0.6,
            scale: 0.5 + seededFraction(index: index, seed: 12) * 0.45,
            stagger: Double(index) * (particleTravelSeconds / Double(particleCount)),
            topFraction: 0.12 + seededFraction(index: index, seed: 23) * 0.76
        )
    }

    static func seededFraction(index: Int, seed: Int) -> Double {
        let value = sin(Double(index + 1) * 12.9898 + Double(seed) * 78.233) * 43758.5453
        return value - floor(value)
    }

    /// 把模型支持的各档推理强度均匀铺满 `0...100`。
    static func positions(for efforts: [String]) -> [String: Double] {
        guard !efforts.isEmpty else { return [:] }
        let lastIndex = efforts.count - 1
        var result: [String: Double] = [:]
        result.reserveCapacity(efforts.count)
        for (index, effort) in efforts.enumerated() {
            result[effort] = lastIndex <= 0 ? 0 : (Double(index) / Double(lastIndex)) * 100
        }
        return result
    }

    /// 把轨道内的横坐标换算成滑块圆心行程上的 `0...100`。
    static func position(fromX x: Double, trackWidth: Double, thumbDiameter: Double = 30) -> Double {
        let usableWidth = trackWidth - thumbDiameter
        guard usableWidth.isFinite, usableWidth > 0 else { return 0 }
        let start = thumbDiameter / 2
        let raw = ((x - start) / usableWidth) * 100
        return min(100, max(0, raw))
    }

    /// 吸附到最近的档位；距离相同时取较低一档，与网页 `snapReasoningEffort` 一致。
    static func snap(position: Double, efforts: [String], positions: [String: Double]? = nil) -> String? {
        guard let first = efforts.first else { return nil }
        let table = positions ?? Self.positions(for: efforts)
        let clamped = min(100, max(0, position))
        var closest = first
        var closestDist = abs((table[first] ?? 0) - clamped)
        for effort in efforts.dropFirst() {
            let dist = abs((table[effort] ?? 0) - clamped)
            if dist < closestDist {
                closest = effort
                closestDist = dist
            }
        }
        return closest
    }

    static func step(current: String, efforts: [String], delta: Int) -> String? {
        guard !efforts.isEmpty else { return nil }
        let index = efforts.firstIndex(of: current) ?? 0
        let next = min(efforts.count - 1, max(0, index + delta))
        return efforts[next]
    }

    /// 计算粒子在给定时刻 `elapsed`（秒）的归一化坐标与淡入淡出系数（从右 `1.0` 漂向左 `0.0`）。
    static func particleFrame(
        spec: ReasoningParticleSpec,
        sliderPosition: Double,
        elapsed: Double
    ) -> ReasoningParticleFrame {
        let delay = spec.stagger - spec.duration * (1.0 - sliderPosition / 100.0)
        let mod = (elapsed - delay).truncatingRemainder(dividingBy: spec.duration)
        let cycle = mod < 0 ? mod + spec.duration : mod
        let progress = cycle / spec.duration
        let fade: Double
        if progress < 0.08 {
            fade = progress / 0.08
        } else if progress > 0.92 {
            fade = (1.0 - progress) / 0.08
        } else {
            fade = 1.0
        }
        return ReasoningParticleFrame(
            xFraction: 1.0 - progress,
            yFraction: spec.topFraction,
            alphaScale: min(1.0, max(0.0, fade))
        )
    }
}
