import Foundation

/// 聊天输入栏 / 查找栏背后的页面底色。渐变跟着卡片，实色部分延伸到窗口底边。
struct BottomEdgeFade: Equatable, Sendable {
    struct Stop: Equatable, Sendable {
        /// 0（栏顶）到 1（窗口底边）。
        let location: Double
        let opacity: Double
    }

    let height: Double
    let stops: [Stop]

    /// - Parameters:
    ///   - barHeight: 底栏（含卡片上下的留白）的高。
    ///   - below: 栏底到窗口底边的实测距离。标签栏收放和键盘升降只改变实色部分的长度。
    ///   - opaqueInset: 卡片下沿到栏底的留白，从卡片下沿起完全挡住正文。
    static func resolve(barHeight: Double, below: Double?, opaqueInset: Double) -> BottomEdgeFade? {
        guard barHeight > 0 else { return nil }
        // 第一次量到窗口前，先画到栏底。
        let height = barHeight + max(0, below ?? 0)
        let cardBottom = min(barHeight, max(0, barHeight - opaqueInset)) / height
        return BottomEdgeFade(height: height, stops: [
            Stop(location: 0, opacity: 0),
            Stop(location: cardBottom / 2, opacity: 0.6),
            Stop(location: cardBottom, opacity: 1),
            Stop(location: 1, opacity: 1),
        ])
    }
}
