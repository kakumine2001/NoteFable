import Foundation

// iOS 26 浮动底栏（聊天输入栏、聊天内查找栏）的底缘遮罩。底栏用 safeAreaBar，栏后面只有系统的滚动边缘效果；
// 栏下面没有别的栏时（iPad 的标签栏在顶上，聊天内查找时 iPhone 的标签栏让位），输入卡片和窗口底边之间那条缝
// （卡片下面的 8 + 主屏幕指示条的安全区）里，往下的消息照样看得清。界面层（GlassChrome 的 `NFNativeBottomFade`）
// 在这条缝里铺页面底色，往上在卡片的下沿渐隐，卡片上面大部分仍让内容从玻璃后面滚过。这里只做计算，好在 Linux 里测试。

/// 一条底栏的底缘遮罩：从栏顶往下 `height` 高的竖向渐变（比栏高出的部分盖住下面那条缝）。
struct BottomEdgeFade: Equatable, Sendable {
    struct Stop: Equatable, Sendable {
        /// 0（栏顶）到 1（遮罩的底边）。
        let location: Double
        /// 页面底色的不透明度。
        let opacity: Double
    }

    let height: Double
    let stops: [Stop]

    /// 栏下面最多这么高还算“只有主屏幕指示条”（iPhone 34、iPad 20、横屏 21）；标签栏至少 49 再加指示条，
    /// 键盘更高。超过就不画：标签栏和键盘的样子保持系统原样。
    static let homeIndicatorMax: Double = 40
    /// 卡片下沿往上渐隐的长度。
    static let fadeLength: Double = 24

    /// - Parameters:
    ///   - barHeight: 底栏（含卡片上下的留白）的高。
    ///   - below: 底栏底边到窗口底边的距离；还没量出来时 nil（不画）。
    ///   - opaqueInset: 卡片下沿离底栏底边多高（卡片下面的留白）：从这里往下全是页面底色。
    static func resolve(barHeight: Double, below: Double?, opaqueInset: Double) -> BottomEdgeFade? {
        guard let below, barHeight > 0, below >= 0, below <= homeIndicatorMax else { return nil }
        let height = barHeight + below
        let opaqueY = min(barHeight, max(0, barHeight - opaqueInset))
        let fadeTop = max(0, opaqueY - fadeLength)
        let middle = fadeTop + (opaqueY - fadeTop) / 2
        return BottomEdgeFade(height: height, stops: [
            Stop(location: 0, opacity: 0),
            Stop(location: fadeTop / height, opacity: 0),
            Stop(location: middle / height, opacity: 0.6),
            Stop(location: opaqueY / height, opacity: 1),
            Stop(location: 1, opacity: 1),
        ])
    }
}
