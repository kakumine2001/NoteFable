import SwiftUI

/// 全屏的向导 / 导入 / AI 生成画面和提案预览在网页内容出来之前的「加载中」（#310，同 Android 的 WebLoadingCover）。
/// 常驻 WebView 预热好时内容几乎马上就出来，所以过了 [graceDelay] 还没出来才显示，不闪一下；盖住 WebView 的底色那一层由调用方照旧画。
@MainActor
struct WebLoadingLabel: View {
    static let graceDelay: Duration = .milliseconds(250)

    @State private var visible = false

    var body: some View {
        HStack(spacing: 8) {
            Spinner(size: 16, color: Sm.muted)
            Text(L("sb_loading"))
                .font(.nf(14))
                .nfLineHeight(20, fontSize: 14)
                .foregroundStyle(Sm.muted)
        }
        .accessibilityElement(children: .combine)
        .opacity(visible ? 1 : 0)
        .accessibilityHidden(!visible)
        .task {
            try? await Task.sleep(for: Self.graceDelay)
            visible = true
        }
    }
}
