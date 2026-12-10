import Foundation

/// 全屏图片查看器要展示的一张图片（生成图片或用户附件图片）。
struct ViewerImage: Equatable, Identifiable, Sendable {
    let id: String
    let dataUrl: String
    let mimeType: String
    let alt: String?

    var generatedImageDto: GeneratedImageDto {
        GeneratedImageDto(id: id, dataUrl: dataUrl, mimeType: mimeType)
    }
}

/// 矩形结果（不依赖 CoreGraphics，供 Core 单元测试和 UIKit 视图共用）。
struct ViewerRect: Equatable, Sendable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

/// 全屏图片查看器的缩放、双击区域和下拉关闭纯计算逻辑（不依赖 SwiftUI / UIKit，由 `swift test` 覆盖）。
enum ImageViewerLogic {
    static let minScale: Double = 1.0
    static let maxScale: Double = 5.0
    static let doubleTapScale: Double = 2.5
    static let zoomEpsilon: Double = 0.01
    static let pinchSnapScale: Double = 1.05
    static let dismissDistance: Double = 110.0
    static let dismissVelocity: Double = 650.0
    static let dismissSlope: Double = 0.6

    static func isZoomed(_ scale: Double) -> Bool {
        scale.isFinite && scale > minScale + zoomEpsilon
    }

    static func clampScale(_ scale: Double) -> Double {
        guard scale.isFinite else { return minScale }
        return min(maxScale, max(minScale, scale))
    }

    /// 双指捏合回到接近 1× 时吸附回 1×，避免残留极小倍率把下滑关闭挡死。
    static func snapPinchReleaseScale(_ scale: Double) -> Double {
        let clamped = clampScale(scale)
        return clamped <= pinchSnapScale ? minScale : clamped
    }

    /// 1× 下单指拖动是否应进入下滑关闭（允许自然单手斜滑，要求位移/速度使用同一组坐标单位）。
    static func isDismissDragDirection(dx: Double, dy: Double) -> Bool {
        guard dx.isFinite, dy.isFinite, dy > 0 else { return false }
        return dy >= abs(dx) * dismissSlope
    }

    /// 1× 下拉关闭时图片随二维拖移距离平滑微缩（1.0 → 0.78）。
    static func dismissScale(dragX: Double, dragY: Double, viewportHeight: Double) -> Double {
        guard dragX.isFinite, dragY.isFinite, viewportHeight.isFinite, viewportHeight > 0 else { return 1.0 }
        let distance = hypot(dragX, max(0, dragY))
        let range = max(1, viewportHeight * 0.45)
        let ratio = min(1, distance / range)
        return max(0.78, 1.0 - ratio * 0.22)
    }

    /// 双击在 1× 与 2.5× 之间切换。
    static func doubleTapTargetScale(currentScale: Double) -> Double {
        isZoomed(currentScale) ? minScale : doubleTapScale
    }

    /// 计算 `UIScrollView.zoom(to:animated:)` 使用的目标矩形（单位为 imageView 自身坐标系），
    /// 让双击点居中并约束在图像范围内，不会露边。
    static func doubleTapZoomRect(
        tapX: Double,
        tapY: Double,
        contentWidth: Double,
        contentHeight: Double,
        viewportWidth: Double,
        viewportHeight: Double,
        targetScale: Double = doubleTapScale
    ) -> ViewerRect {
        guard contentWidth > 0, contentHeight > 0, viewportWidth > 0, viewportHeight > 0 else {
            return ViewerRect(x: 0, y: 0, width: max(0, contentWidth), height: max(0, contentHeight))
        }
        let scale = clampScale(targetScale)
        let rectWidth = min(contentWidth, viewportWidth / scale)
        let rectHeight = min(contentHeight, viewportHeight / scale)
        let safeTapX = tapX.isFinite ? min(contentWidth, max(0, tapX)) : contentWidth / 2
        let safeTapY = tapY.isFinite ? min(contentHeight, max(0, tapY)) : contentHeight / 2
        let originX = min(max(0, safeTapX - rectWidth / 2), max(0, contentWidth - rectWidth))
        let originY = min(max(0, safeTapY - rectHeight / 2), max(0, contentHeight - rectHeight))
        return ViewerRect(x: originX, y: originY, width: rectWidth, height: rectHeight)
    }

    /// 1× 下拉关闭时背景黑幕的不透明度（随距离平滑变淡，最低保留 0.15）。
    static func backdropOpacity(dragY: Double, viewportHeight: Double) -> Double {
        backdropOpacity(dragX: 0, dragY: dragY, viewportHeight: viewportHeight)
    }

    /// 1× 二维下拉关闭时背景黑幕的不透明度（随位移平滑变淡，最低保留 0.15）。
    static func backdropOpacity(dragX: Double, dragY: Double, viewportHeight: Double) -> Double {
        guard dragX.isFinite, dragY.isFinite, viewportHeight.isFinite, viewportHeight > 0 else { return 1.0 }
        let distance = hypot(dragX, max(0, dragY))
        let range = max(1, viewportHeight * 0.45)
        let ratio = min(1, distance / range)
        return max(0.15, 1.0 - ratio * 0.85)
    }

    /// 1× 下拉松手后是否满足关闭条件（向下拖动距离或同向甩动速度）。
    static func shouldDismiss(dragY: Double, velocityY: Double, viewportHeight: Double) -> Bool {
        guard dragY.isFinite, velocityY.isFinite, dragY > 0 else { return false }
        let safeHeight = (viewportHeight.isFinite && viewportHeight > 0) ? viewportHeight : 800
        let threshold = min(dismissDistance, max(72, safeHeight * 0.16))
        return dragY >= threshold || (dragY >= 24 && velocityY >= dismissVelocity)
    }
}
