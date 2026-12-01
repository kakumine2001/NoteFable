import Foundation

/// iOS 全局统一右滑返回手势（RTL 自动镜像为左滑）的触发模式：
/// - `disabled`：白板画布（防画笔误退出）、裁剪头像、系统选择器、存在子弹窗时禁用；
/// - `leadingEdge(Double)`：从当前容器行首起 `edgeWidth` pt 内触发（用于笔记 / 幻灯片编辑器、全屏网页向导与宽屏分栏设置，
///   既大幅放宽原有 ~13pt 系统屏幕边缘的触发带以兼容手机壳与单手拇指，又能在 iPad / iPhone Duo 常驻侧栏分屏时按详情栏自身行首触发，
///   同时把画布 / 正文中间留给横向代码块、表格、文本选区与幻灯片元素拖动）；
/// - `fullWidth`：容器内任意水平位置明显横向往回滑即可触发（用于窄屏设置首页 / 二级页、登录验证码第二步），与系统纵向滚动和横向控件协同。
enum SwipeBackMode: Equatable, Sendable {
    case disabled
    case leadingEdge(Double)
    case fullWidth
}

/// 拖动初期的方向判定，用来在真正接管触摸前尽早给纵向滚动或反方向手势让路。
enum SwipeBackAxisDecision: Equatable, Sendable {
    case undecided
    case begin
    case fail
}

/// 全局右滑返回手势的纯决策与位移计算逻辑（不依赖 SwiftUI / UIKit，供 Core 单元测试完整覆盖 LTR / RTL 与边界条件）。
enum SwipeBackLogic {
    /// 笔记编辑页行首触发带宽度：相对编辑区自身行首（含顶栏、正文与下半屏），容错手机壳与单手握持，同时保护正文中央的表格 / 代码块 / 选区手柄。
    static let noteEdgeWidth: Double = 56
    /// 笔记正文存在激活文本选区时收紧到贴边 16pt，防止拖动行首文字选区手柄时误触发返回。
    static let noteSelectionEdgeWidth: Double = 16
    /// 幻灯片编辑页行首触发带宽度：收在画布 32pt 舞台外边距以内，比系统边缘宽 2 倍多，同时避免误抢贴边元素或左侧缩放手柄拖动。
    static let slidesEdgeWidth: Double = 28
    /// 幻灯片全屏放映中的行首触发带宽度：只保留贴边退放映，不干扰放映时的左右翻页。
    static let presentationEdgeWidth: Double = 24
    /// 全屏网页向导（AI 生成 / 幻灯片向导 / PowerPoint 导入）的行首触发带宽度。
    static let overlayEdgeWidth: Double = 44
    /// 宽屏双栏设置（iPad / 展开态 iPhone Duo）的行首触发带宽度：沿左边缘右滑关闭设置。
    static let splitSettingsEdgeWidth: Double = 44
    /// 横屏刘海 / 灵动岛安全区内侧额外保留的触发带宽度。
    static let safeAreaEdgeMargin: Double = 20

    /// 纵向或反方向移动超过该位移即刻判失败，确保纵向 `UIScrollView` 零延迟起滚。
    static let earlyFailDistance: Double = 6
    /// `leadingEdge` 模式开始返回前的最小向内位移。
    static let edgeMinDistance: Double = 8
    /// `fullWidth` 模式在 `touchesMoved` 阶段确认横向返回的最小向内位移。
    static let fullWidthMinDistance: Double = 12
    /// `UIPanGestureRecognizer` 跨过系统滞后阈值进入 `gestureRecognizerShouldBegin` 时的最小向内位移。
    static let fullWidthPanMinInward: Double = 8
    /// `fullWidth` 模式的横向优势比：`inwardDx >= |dy| * 1.5`（约 ±33° 以内），自然贴合单手拇指弧线同时过滤纵向滚动。
    static let fullWidthHorizontalDominance: Double = 1.5
    /// `shouldBeginOnPan` 容许的单帧轻微速度抖动（只拒绝明显往回拉的速度）。
    static let panReverseVelocityTolerance: Double = -40

    /// 跟手返回提交的距离比例：拖过容器宽度的 35%（且松手时没有往回甩）即提交返回。
    static let interactiveCommitFraction: Double = 0.35
    /// 快速轻扫提交的速度门槛（pt/s）。
    static let interactiveCommitVelocity: Double = 500
    /// 快速轻扫所需的最小位移（防止轻微抖动误触发）。
    static let interactiveFlickMinDistance: Double = 20
    /// 非跟手返回（关闭查找栏 / 网页对话框 / 向导退一步 / 结束放映）松手触发的最小位移。
    static let nonInteractiveCommitDistance: Double = 48

    /// 被拦住时（例如设置里有未保存的自定义指令）的阻尼橡皮筋最大位移，让用户感知到“被拦住”而非“手势坏了”。
    static let blockedRubberBandMax: Double = 56
    /// 橡皮筋阻尼半饱和位移。
    static let blockedRubberBandKnee: Double = 120
    /// 被拦住时拖到该位移或快速轻扫后松手，触发一次拦截反馈（如晃动“未保存的更改”操作栏）。
    static let blockedTriggerDistance: Double = 36

    /// 编辑页的右滑返回模式：
    /// - 盖着 AI 生成 / 幻灯片向导 / PowerPoint 导入时允许行首 44pt 退一步或关闭；
    /// - 放映中保留物理贴边 24pt 退出放映；
    /// - 白板页彻底禁用（防止画布边缘落笔或拖画布误退出）；
    /// - 笔记存在激活文本选区或标题 / AI 面板聚焦输入时收紧到 16pt 保护选区手柄；否则幻灯片 28pt、笔记 56pt（横屏带刘海安全区时自动覆盖安全区外缘）。
    static func editorMode(
        kind: PageKind,
        presenting: Bool,
        hasModalWebOverlay: Bool,
        hasTextSelection: Bool = false,
        leadingSafeAreaInset: Double = 0
    ) -> SwipeBackMode {
        let safeInset = leadingSafeAreaInset.isFinite ? max(0, leadingSafeAreaInset) : 0
        let safeExtended: (Double) -> Double = { base in
            safeInset > 0 ? max(base, safeInset + safeAreaEdgeMargin) : base
        }
        if hasModalWebOverlay {
            return .leadingEdge(safeExtended(overlayEdgeWidth))
        }
        if presenting {
            return .leadingEdge(presentationEdgeWidth)
        }
        if kind.capturesEdgeSwipes {
            return .disabled
        }
        if kind == .slides {
            return .leadingEdge(safeExtended(slidesEdgeWidth))
        }
        if hasTextSelection {
            return .leadingEdge(noteSelectionEdgeWidth)
        }
        return .leadingEdge(safeExtended(noteEdgeWidth))
    }

    /// 设置页的右滑返回模式：
    /// - 正在裁剪头像或系统相册选择器打开时禁用，防止误抢裁剪拖动；
    /// - 宽屏双栏（iPad / 展开态 iPhone Duo）用行首 44pt 关闭设置；
    /// - 窄屏（iPhone / 窄分屏）一级与二级页面均支持整屏任意位置右滑返回。
    static func settingsMode(
        split: Bool,
        photoCropping: Bool,
        pickerOpen: Bool,
        leadingSafeAreaInset: Double = 0
    ) -> SwipeBackMode {
        if photoCropping || pickerOpen {
            return .disabled
        }
        if split {
            let safeInset = leadingSafeAreaInset.isFinite ? max(0, leadingSafeAreaInset) : 0
            let width = safeInset > 0 ? max(splitSettingsEdgeWidth, safeInset + safeAreaEdgeMargin) : splitSettingsEdgeWidth
            return .leadingEdge(width)
        }
        return .fullWidth
    }

    /// 触点在物理坐标系下距离容器行首边缘的距离（LTR 看左边，RTL 看右边）。
    static func distanceFromLeadingEdge(startX: Double, containerWidth: Double, rtl: Bool) -> Double {
        rtl ? (containerWidth - startX) : startX
    }

    /// 把物理水平位移或速度换算为“往返回方向（LTR 向右 / RTL 向左）”的有符号量。
    static func inward(_ deltaX: Double, rtl: Bool) -> Double {
        rtl ? -deltaX : deltaX
    }

    /// 触摸落下（`shouldReceive`）时判断这次触摸是否有资格参与右滑返回。
    static func canStartTouch(
        mode: SwipeBackMode,
        startX: Double,
        containerWidth: Double,
        rtl: Bool,
        excluded: Bool
    ) -> Bool {
        guard mode != .disabled, !excluded else { return false }
        guard startX.isFinite, containerWidth.isFinite, containerWidth > 0 else { return false }
        guard startX >= 0 && startX <= containerWidth else { return false }
        switch mode {
        case .disabled:
            return false
        case .leadingEdge(let edgeWidth):
            guard edgeWidth.isFinite, edgeWidth > 0 else { return false }
            return distanceFromLeadingEdge(startX: startX, containerWidth: containerWidth, rtl: rtl) <= edgeWidth
        case .fullWidth:
            return true
        }
    }

    /// 触摸移动早期（`.possible` 阶段）的方向评估：纵向占优或反方向超过 6pt 立即失败。
    static func evaluateStart(
        dx: Double,
        dy: Double,
        mode: SwipeBackMode,
        rtl: Bool
    ) -> SwipeBackAxisDecision {
        guard mode != .disabled, dx.isFinite, dy.isFinite else { return .fail }
        let inwardDx = inward(dx, rtl: rtl)
        let absDy = abs(dy)

        if inwardDx <= -earlyFailDistance {
            return .fail
        }

        switch mode {
        case .disabled:
            return .fail
        case .leadingEdge:
            if absDy >= earlyFailDistance && inwardDx <= absDy {
                return .fail
            }
            if inwardDx >= edgeMinDistance && inwardDx > absDy {
                return .begin
            }
            return .undecided
        case .fullWidth:
            if absDy >= earlyFailDistance && inwardDx < absDy * fullWidthHorizontalDominance {
                return .fail
            }
            if inwardDx >= fullWidthMinDistance && inwardDx >= absDy * fullWidthHorizontalDominance {
                return .begin
            }
            return .undecided
        }
    }

    /// `UIPanGestureRecognizer` 即将进入 `.began`（`gestureRecognizerShouldBegin`）时的最终闸门。
    static func shouldBeginOnPan(
        dx: Double,
        dy: Double,
        velocityX: Double,
        velocityY: Double,
        mode: SwipeBackMode,
        rtl: Bool
    ) -> Bool {
        guard mode != .disabled, dx.isFinite, dy.isFinite, velocityX.isFinite, velocityY.isFinite else { return false }
        let inwardDx = inward(dx, rtl: rtl)
        let absDy = abs(dy)
        let inwardVelocity = inward(velocityX, rtl: rtl)

        guard inwardVelocity >= panReverseVelocityTolerance else { return false }

        switch mode {
        case .disabled:
            return false
        case .leadingEdge:
            return inwardDx > 0 && inwardDx > absDy
        case .fullWidth:
            return inwardDx >= fullWidthPanMinInward && inwardDx >= absDy * fullWidthHorizontalDominance
        }
    }

    /// 计算当前跟手位移（扣除起拖前的初始偏移）：正常模式 1:1 跟随并夹在 `[0, containerWidth]`；
    /// 被拦住时走平滑阻尼橡皮筋（渐近 `blockedRubberBandMax`）。
    static func dragDistance(
        inwardTranslation: Double,
        beganInwardOffset: Double,
        containerWidth: Double,
        blocked: Bool
    ) -> Double {
        guard inwardTranslation.isFinite, beganInwardOffset.isFinite, containerWidth.isFinite, containerWidth > 0 else {
            return 0
        }
        let raw = max(0, inwardTranslation - beganInwardOffset)
        if !blocked {
            return min(raw, containerWidth)
        }
        return (raw * blockedRubberBandMax) / (raw + blockedRubberBandKnee)
    }

    /// 跟手松手时是否应提交返回：按总向内位移（避免高速轻扫因 `.began` 触发偏晚而少算位移），
    /// 拖过 35% 宽且未往回甩，或往回甩速度超过 500pt/s 且有足够位移。
    static func shouldCommitInteractive(
        inwardTranslation: Double,
        inwardVelocity: Double,
        containerWidth: Double
    ) -> Bool {
        guard inwardTranslation.isFinite, inwardVelocity.isFinite, containerWidth.isFinite, containerWidth > 0 else {
            return false
        }
        let distance = max(0, inwardTranslation)
        let far = distance >= containerWidth * interactiveCommitFraction && inwardVelocity > -interactiveCommitVelocity
        let flick = inwardVelocity >= interactiveCommitVelocity && distance >= interactiveFlickMinDistance
        return far || flick
    }

    /// 非跟手返回（关闭查找栏 / 网页弹窗 / 向导退一步 / 退出放映 / 登录验证码退回邮箱）松手时是否触发。
    static func shouldCommitNonInteractive(
        inwardTranslation: Double,
        inwardVelocity: Double
    ) -> Bool {
        guard inwardTranslation.isFinite, inwardVelocity.isFinite else {
            return false
        }
        let distance = max(0, inwardTranslation)
        let far = distance >= nonInteractiveCommitDistance && inwardVelocity > -interactiveCommitVelocity
        let flick = inwardVelocity >= interactiveCommitVelocity && distance >= interactiveFlickMinDistance
        return far || flick
    }

    /// 被拦住的橡皮筋拖动松手时，是否足以触发拦截提示（晃动未保存操作栏等）。
    static func shouldTriggerBlockedFeedback(
        inwardTranslation: Double,
        inwardVelocity: Double
    ) -> Bool {
        guard inwardTranslation.isFinite, inwardVelocity.isFinite else {
            return false
        }
        let distance = max(0, inwardTranslation)
        let far = distance >= blockedTriggerDistance && inwardVelocity > -interactiveCommitVelocity
        let flick = inwardVelocity >= interactiveCommitVelocity && distance >= interactiveFlickMinDistance
        return far || flick
    }

    /// 在行首边缘模式下，判断某个内嵌水平滚动容器（如网页里超宽代码块或表格）是否已向内滚离起点：
    /// 滚离起点时让给水平滚动往回滚；停在行首起点时不再拦截边缘返回。
    static func horizontalScrollCanRetreat(
        contentOffsetX: Double,
        minOffsetX: Double,
        maxOffsetX: Double,
        rtl: Bool,
        tolerance: Double = 1
    ) -> Bool {
        guard contentOffsetX.isFinite, minOffsetX.isFinite, maxOffsetX.isFinite else { return false }
        if rtl {
            return contentOffsetX < maxOffsetX - tolerance
        }
        return contentOffsetX > minOffsetX + tolerance
    }
}
