import Foundation

/// 用户发送消息里图片附件与气泡的排版规则（三端对齐：ChatGPT / Gemini / Claude 风格）。
/// 纯 Foundation 逻辑，可在 Linux / macOS 的 `swift test` 下直接验证。
enum UserAttachmentLayout {
    enum ImageGridMode: Equatable, Sendable {
        /// 单张图片：独立大卡片，按图片原比例缩放并限制在合理范围内。
        case single
        /// 两张图片：并排双列圆角方形卡片。
        case pair
        /// 三张及以上：紧凑网格，每行最多 3 张。
        case grid
    }

    struct Size2D: Equatable, Sendable {
        let width: Double
        let height: Double
    }

    static func imageGridMode(count: Int) -> ImageGridMode {
        switch count {
        case ...1: return .single
        case 2: return .pair
        default: return .grid
        }
    }

    static func imageCornerRadius(for count: Int) -> Double {
        switch imageGridMode(count: count) {
        case .single: return 18
        case .pair: return 16
        case .grid: return 14
        }
    }

    /// 提问文字气泡的最大宽度（列宽的 82%，宽屏上限 560pt，窄屏至少 200pt）。
    static func bubbleMaxWidth(for columnWidth: Double) -> Double {
        guard columnWidth.isFinite, columnWidth > 0 else { return 300 }
        let ratioWidth = columnWidth * 0.82
        let clamped = min(560, ratioWidth)
        return min(columnWidth, max(200, clamped))
    }

    /// 单张用户图片卡片的显示尺寸：
    /// - 还没读到自然尺寸时返回圆角正方形占位；
    /// - 读到自然尺寸后按比例等比落入 `(maxWidth, maxHeight)`，同时保证短边不小于 `minSide`
    ///   （配合 `.fill` 裁切，极宽或极长的截图也能保持整洁、不会压成细条）。
    static func singleImageSize(naturalWidth: Double?, naturalHeight: Double?, columnWidth: Double) -> Size2D {
        let safeColumn = (columnWidth.isFinite && columnWidth > 0) ? columnWidth : 360
        let maxWidth = min(240, max(160, safeColumn * 0.72))
        let maxHeight: Double = 260
        let minSide = min(120, maxWidth)

        guard let nw = naturalWidth, let nh = naturalHeight,
              nw.isFinite, nh.isFinite, nw > 0, nh > 0
        else {
            let placeholder = min(200, maxWidth)
            return Size2D(width: placeholder, height: placeholder)
        }

        let aspect = nw / nh
        var width: Double
        var height: Double
        if aspect >= 1 {
            // 横图或方图：先按 maxWidth 铺开，高度受 maxHeight 约束。
            width = maxWidth
            height = width / aspect
            if height > maxHeight {
                height = maxHeight
                width = height * aspect
            }
        } else {
            // 竖图：先按 maxHeight 铺开，宽度受 maxWidth 约束。
            height = maxHeight
            width = height * aspect
            if width > maxWidth {
                width = maxWidth
                height = width / aspect
            }
        }

        width = min(maxWidth, max(minSide, width)).rounded()
        height = min(maxHeight, max(minSide, height)).rounded()
        return Size2D(width: width, height: height)
    }

    /// 多图模式下单张缩略图的边长。
    static func multiImageSide(count: Int, columnWidth: Double, spacing: Double = 6) -> Double {
        let safeColumn = (columnWidth.isFinite && columnWidth > 0) ? columnWidth : 360
        switch imageGridMode(count: count) {
        case .single:
            return min(200, max(160, safeColumn * 0.72)).rounded()
        case .pair:
            let available = safeColumn * 0.84 - spacing
            return min(132, max(108, floor(available / 2)))
        case .grid:
            let available = safeColumn * 0.86 - spacing * 2
            return min(104, max(84, floor(available / 3)))
        }
    }
}

/// 长按「＋」弹出的最近照片快速选择条的纯逻辑规则。
enum RecentPhotosTrayPolicy {
    enum AccessState: Equatable, Sendable {
        case loading
        case authorized
        case limited
        case denied
    }

    /// 最多拉取的最近照片数量，兼顾滚动流畅与常用范围。
    static let maxRecentPhotos = 24
    /// 触发快速相册条的长按时长（秒）。
    static let longPressDuration: Double = 0.35

    /// 是否允许展示横向最近照片缩略图条（有权限且至少有 1 张照片）。
    static func showsPhotoStrip(access: AccessState, photoCount: Int) -> Bool {
        (access == .authorized || access == .limited) && photoCount > 0
    }

    /// 是否展示前往系统「设置」的快捷按钮（权限被拒绝或受限时）。
    static func showsOpenSettings(access: AccessState) -> Bool {
        access == .denied
    }
}
