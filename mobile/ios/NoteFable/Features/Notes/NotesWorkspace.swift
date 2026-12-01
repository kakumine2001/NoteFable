import SwiftUI
import UIKit

// 笔记工作区（Android NoteFableRoot.kt 里 workspace == Notes 的那一支）：笔记列表的顶栏 + 首页（列表或空状态），
// 打开着笔记时编辑页（原生顶栏 + 网页编辑器）盖在上面。笔记的对话框和回收站面板也挂在这里。

/// 笔记首页或编辑页（含各自的顶栏）。
///
/// 打开页面是系统导航的“推入”：编辑页从行尾滑进来盖住列表，列表同时往行首让开一点、稍微压暗；
/// 返回时反过来。笔记（56pt）与幻灯片（40pt）编辑页在容器自身行首边缘内往里滑即可跟手拖回列表（含顶栏、正文与下半屏，
/// iPad / 展开态 iPhone Duo 常驻侧栏分屏时同样按编辑栏自身行首生效；白板关闭以保护画布边缘落笔）。
/// 列表一直挂在下面（滚动位置、展开状态不丢），被盖住时不接收触摸、读屏也不念。
/// 在页面之间切换（子页面、链接）不做推入。系统开着“减弱动态效果”时直接切换、不跟手。
@MainActor
struct NotesWorkspace: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(AppRouter.self) private var router
    @Environment(NoteEditorPool.self) private var editorPool
    @Environment(NFOverlayCenter.self) private var overlayCenter: NFOverlayCenter?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var dialog: NotesDialogState?
    /// 这一栏的宽度：推入的位移按它算。
    @State private var width: CGFloat = 0
    /// 行首安全区宽度（横屏带刘海 iPhone 约 59pt）：未常驻侧栏时让返回探针覆盖物理屏幕边缘。
    @State private var leadingSafeInset: CGFloat = 0
    /// 当前这次右滑返回是否进入跟手推移编辑页模式。
    @State private var interactiveDragActive = false
    @State private var leaveTask: Task<Void, Never>?

    init() {}

    var body: some View {
        let state = app.notes.state
        let pageOpen = state.open != nil
        let hasOverlay = !(overlayCenter?.ids.isEmpty ?? true)
        // 无常驻侧栏或全屏放映时，详情栏贴着窗口物理行首：探针需覆盖全部安全区，确保横屏刘海手机从物理边缘 x=0 就能滑回 / 退放映。
        let touchesLeadingScreenEdge = !router.isSidebarDockedVisible || state.presenting
        let swipeBackMode: SwipeBackMode = {
            guard let open = state.open, !router.drawerOpen, !hasOverlay else { return .disabled }
            let page = state.pages.first(where: { $0.id == open.id })
            let kind = page?.kind ?? open.kind
            let modalOverlayShown = (state.slidesWizard?.editor == open.editor && state.slidesWizard?.shown == true)
                || (state.aiGenerate?.editor == open.editor && state.aiGenerate?.shown == true)
                || (state.pptxImport?.editor == open.editor && state.pptxImport?.shown == true)
            return SwipeBackLogic.editorMode(
                kind: kind,
                presenting: state.presenting,
                hasModalWebOverlay: modalOverlayShown,
                hasTextSelection: state.editBar.context == .text,
                leadingSafeAreaInset: touchesLeadingScreenEdge ? Double(leadingSafeInset) : 0
            )
        }()
        // 边缘返回松手后正在滑出去：列表已经回到原位，编辑页停在屏幕外等保存完关掉。
        let leaving = !reduceMotion && editorPool.backLeaving
        let drag: CGFloat = reduceMotion ? 0 : min(max(editorPool.backDrag ?? 0, 0), width)
        // 列表露出来多少：0 是完全被盖住，1 是完全露出。
        let revealed: CGFloat = !pageOpen || leaving ? 1 : (width > 0 ? drag / width : 0)
        let pageTransition: AnyTransition = reduceMotion || leaving ? .identity : .move(edge: .trailing)
        let rtl = layoutDirection == .rightToLeft
        ZStack {
            NotesHomeView(dialog: $dialog, covered: pageOpen)
                // SwiftUI 在 RTL 下自动镜像 offset(x:)，不要再乘方向系数。
                .offset(x: reduceMotion ? 0 : -(1 - revealed) * width * NotePagePush.parallax)
                .overlay {
                    Color.black.opacity(reduceMotion ? 0 : (1 - revealed) * NotePagePush.dim)
                        .ignoresSafeArea()
                        .allowsHitTesting(false)
                }
                .allowsHitTesting(!pageOpen)
                .accessibilityHidden(pageOpen)
            if let open = state.open {
                // 复用同一个 NoteEditorScreen 和常驻 WKWebView：直接切页走 window.notefableEmbed.openPage；
                // 冲突后“另存为新笔记”只改 open.id 不改 open.editor，也不会触发重新切页。
                NoteEditorScreen(open: open, dialog: $dialog)
                    .shadow(
                        color: drag > 0 ? Color.black.opacity(0.10 * (1 - revealed)) : .clear,
                        radius: 16,
                        x: rtl ? 4 : -4,
                        y: 0
                    )
                    .offset(x: leaving ? width : drag)
                    // 已经拖到屏幕外的不再滑一次。
                    .transition(pageTransition)
                    .zIndex(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Sm.background)
        // 挂在静止外层（不在 .offset(x:) 内），垂直铺满安全区外以兼容下半屏边缘单手握持，水平严格贴合详情栏宽度。
        .background {
            SwipeBackGestureProbe(
                mode: swipeBackMode,
                rtl: rtl,
                allowWebViewScrollWait: true,
                ignoreTextInputs: false,
                isIdle: !editorPool.backLeaving,
                onBegan: {
                    interactiveDragActive = !reduceMotion && editorPool.canInteractiveBackLeave
                },
                onChanged: { inward, began, containerWidth in
                    guard interactiveDragActive else { return }
                    let distance = SwipeBackLogic.dragDistance(
                        inwardTranslation: Double(inward),
                        beganInwardOffset: Double(began),
                        containerWidth: Double(containerWidth),
                        blocked: false
                    )
                    editorPool.updateBackDrag(CGFloat(distance))
                },
                onEnded: { inward, velocity, containerWidth in
                    let wasInteractive = interactiveDragActive
                    interactiveDragActive = false
                    guard !router.drawerOpen else {
                        if wasInteractive { editorPool.backDragCancelled() }
                        return
                    }
                    if wasInteractive {
                        guard SwipeBackLogic.shouldCommitInteractive(
                            inwardTranslation: Double(inward),
                            inwardVelocity: Double(velocity),
                            containerWidth: Double(containerWidth)
                        ) else {
                            editorPool.backDragCancelled()
                            return
                        }
                        editorPool.commitBackDrag()
                        leaveTask?.cancel()
                        leaveTask = Task { @MainActor in
                            try? await Task.sleep(for: NotePagePush.leaveDuration)
                            guard !Task.isCancelled else { return }
                            if editorPool.canInteractiveBackLeave {
                                editorPool.performBack()
                            } else {
                                editorPool.backDragCancelled()
                            }
                        }
                    } else if SwipeBackLogic.shouldCommitNonInteractive(
                        inwardTranslation: Double(inward),
                        inwardVelocity: Double(velocity)
                    ) {
                        editorPool.performBack()
                    }
                },
                onCancelled: {
                    if interactiveDragActive {
                        interactiveDragActive = false
                        editorPool.backDragCancelled()
                    }
                }
            )
            .ignoresSafeArea(.container, edges: touchesLeadingScreenEdge ? .all : .vertical)
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { newWidth in
            width = newWidth
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.safeAreaInsets.leading
        } action: { newInset in
            leadingSafeInset = newInset
        }
        // 经链接从一页换到另一页（中间会先回到列表一下）不做动画。
        .animation(app.notes.linkSwitching ? nil : NFMotion.unlessReduced(NotePagePush.animation, reduceMotion), value: pageOpen)
        .onChange(of: pageOpen) { _, open in
            leaveTask?.cancel()
            leaveTask = nil
            interactiveDragActive = false
            // 拖出去的编辑页已经摘掉了（或者页面是别处关掉 / 打开的）：拖动的状态清掉。
            editorPool.backDragReset()
            if open {
                // 列表还挂在下面：它的输入框（AI 生成的提示词）不再占着键盘。
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                app.notes.linkSwitchShown()
            }
        }
        .onDisappear {
            // 离开标签页时若刚提交了右滑返回但还在等 360ms 滑出动画，立刻完成返回并清理状态，避免编辑页半卡在屏幕外。
            let pendingLeave = leaveTask != nil
            leaveTask?.cancel()
            leaveTask = nil
            interactiveDragActive = false
            if pendingLeave {
                if editorPool.canInteractiveBackLeave {
                    editorPool.performBack()
                }
                editorPool.backDragReset()
            } else {
                editorPool.backDragCancelled()
            }
        }
        // 没能离开（保存失败）：把编辑页放回来，露出它的提示。
        .onChange(of: app.notes.leaveBlockedCount) { _, _ in
            leaveTask?.cancel()
            leaveTask = nil
            editorPool.backDragCancelled()
        }
        .notesDialogs($dialog)
        // 登录 / 退出后：旧身份的笔记对话框关掉（网页换身份会重新加载页面）。
        .onChange(of: app.identityGeneration) { _, _ in dialog = nil }
    }
}

/// 打开页面的“推入”动画的数值（和系统导航的推入相近）。
enum NotePagePush {
    /// 推入 / 返回 / 松手后的回弹都用它：没有过冲的弹簧。
    static let animation: Animation = .smooth(duration: 0.36)
    /// 被盖住的列表往行首让开的比例。
    static let parallax: CGFloat = 0.3
    /// 被盖住的列表压暗的程度。
    static let dim: Double = 0.08
    /// 边缘返回：拖过这一栏宽度的这个比例（并且松手时没有往回甩），或者松手时往里够快，就返回。
    static let commitFraction: CGFloat = CGFloat(SwipeBackLogic.interactiveCommitFraction)
    static let commitSpeed: CGFloat = CGFloat(SwipeBackLogic.interactiveCommitVelocity)
    /// 松手决定返回后，编辑页滑出屏幕要的时间：滑完再关页面。
    static let leaveDuration: Duration = .milliseconds(360)
}
