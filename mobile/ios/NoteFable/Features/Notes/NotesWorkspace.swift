import SwiftUI

// 笔记工作区（Android NoteFableRoot.kt 里 workspace == Notes 的那一支）：笔记列表的顶栏 + 首页（列表或空状态），
// 打开着笔记时编辑页（原生顶栏 + 网页编辑器）盖在上面。笔记的对话框和回收站面板也挂在这里。

/// 笔记首页或编辑页（含各自的顶栏）。
///
/// 打开页面是系统导航的“推入”：编辑页从行尾滑进来盖住列表，列表同时往行首让开一点、稍微压暗；
/// 返回时反过来。从屏幕行首边缘往里滑可以跟手拖回列表（`NoteEditorController` 的边缘手势把位移报给 `NoteEditorPool`）。
/// 列表一直挂在下面（滚动位置、展开状态不丢），被盖住时不接收触摸、读屏也不念。
/// 在页面之间切换（子页面、链接）不做推入：编辑页还是同一个。系统开着“减弱动态效果”时直接切换、不跟手。
@MainActor
struct NotesWorkspace: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(NoteEditorPool.self) private var editorPool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dialog: NotesDialogState?
    /// 这一栏的宽度：推入的位移按它算。
    @State private var width: CGFloat = 0

    init() {}

    var body: some View {
        let state = app.notes.state
        let pageOpen = state.open != nil
        // 边缘返回松手后正在滑出去：列表已经回到原位，编辑页停在屏幕外等保存完关掉。
        let leaving = !reduceMotion && editorPool.backLeaving
        let drag: CGFloat = reduceMotion ? 0 : min(max(editorPool.backDrag ?? 0, 0), width)
        // 列表露出来多少：0 是完全被盖住，1 是完全露出。
        let revealed: CGFloat = !pageOpen || leaving ? 1 : (width > 0 ? drag / width : 0)
        let pageTransition: AnyTransition = reduceMotion || leaving ? .identity : .move(edge: .trailing)
        ZStack {
            NotesHomeView(dialog: $dialog)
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
                    .offset(x: leaving ? width : drag)
                    // 已经拖到屏幕外的不再滑一次。
                    .transition(pageTransition)
                    .zIndex(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Sm.background)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { newWidth in
            width = newWidth
        }
        .animation(NFMotion.unlessReduced(NotePagePush.animation, reduceMotion), value: pageOpen)
        // 页面关掉了：等滑出的动画走完再清掉拖动的状态；又打开了页面就马上清掉，新页面从行尾滑进来。
        .onChange(of: pageOpen) { _, open in
            editorPool.backDragSettled(pageOpen: open)
        }
        // 没能离开（保存失败）：把编辑页放回来，露出它的提示。
        .onChange(of: app.notes.leaveBlockedCount) { _, _ in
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
    /// 边缘返回：拖过这一栏宽度的这个比例，或者松手时够快，就返回。
    static let commitFraction: CGFloat = 0.4
    static let commitSpeed: CGFloat = 500
}
