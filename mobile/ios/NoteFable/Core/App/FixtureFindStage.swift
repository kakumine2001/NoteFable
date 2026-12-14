#if DEBUG
import Foundation

/// 窄屏截图只在当前目标已经稳定显示后才发出下一次操作。三步共用场景的截止时间。
struct FixtureFindStage {
    static let last = ChatFind.maxMatches - 1
    static let samples = 6

    @MainActor
    static func run(until deadline: Date, perform: (Int) async -> Bool) async -> Bool {
        for target in [1, ChatFind.maxMatches, last] {
            guard !Task.isCancelled, Date() < deadline, await perform(target) else { return false }
        }
        return !Task.isCancelled && Date() < deadline
    }

    /// 本次操作必须真的推进一次查找。旧轮次的标记、上一处的计数、未升起的键盘都不能算作可见。
    let tick: Int
    let position: String
    private(set) var firstVisible: TimeInterval?
    private(set) var stable = 0
    private var anchor: CGRect?

    init(target: Int, previousTick: Int) {
        tick = previousTick &+ 1
        position = "\(target)/\(ChatFind.maxMatches)"
    }

    /// 用命中在可视区里的相对坐标确认已经停下。移动超过半点从头计数，不让缓慢滚动累积成六次。
    mutating func observe(frame: CGRect?, elapsed: TimeInterval) -> Bool {
        guard let frame, !frame.isEmpty, !frame.isInfinite else {
            anchor = nil
            stable = 0
            return false
        }
        if firstVisible == nil { firstVisible = elapsed }
        if let anchor, abs(anchor.minX - frame.minX) <= 0.5, abs(anchor.minY - frame.minY) <= 0.5,
           abs(anchor.maxX - frame.maxX) <= 0.5, abs(anchor.maxY - frame.maxY) <= 0.5 {
            stable += 1
        } else {
            anchor = frame
            stable = 1
        }
        return stable >= Self.samples
    }
}
#endif
