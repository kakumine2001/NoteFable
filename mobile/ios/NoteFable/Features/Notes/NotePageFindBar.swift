import SwiftUI

// 页面内查找栏（网页 page-find-bar.tsx；Android ui/NotePageFindBar.kt）：“…”菜单第一项 Find in page 打开，盖住编辑页的顶栏。
// 行首是玻璃检索框（搜索图标 + 输入框 + “3/12”），旁边一组上一处 / 下一处，行尾是关闭的玻璃圆。
// 找的是开着的这一页（笔记的文字、白板和幻灯片里带字的元素），由网页做（window.notefableEmbed.find），结果随 find 消息回到 NotesUiState.find。
// 键盘的“搜索”键 = 下一处。打开时输入框自动获得焦点。

@MainActor
struct NotePageFindBar: View {
    private let find: NotePageFind
    private let onQuery: (String) -> Void
    private let onStep: (Bool) -> Void
    private let onClose: () -> Void

    @Environment(\.nfChromePath) private var chromePath
    @FocusState private var focused: Bool
    /// 检索框量出来的宽（窄的时候计数和搜索图标让位，`FindFieldFit`）。
    @State private var fieldWidth: CGFloat = 0

    init(find: NotePageFind, onQuery: @escaping (String) -> Void, onStep: @escaping (Bool) -> Void, onClose: @escaping () -> Void) {
        self.find = find
        self.onQuery = onQuery
        self.onStep = onStep
        self.onClose = onClose
    }

    var body: some View {
        let gap = NFChromeMetrics.gap
        HStack(spacing: gap) {
            NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                HStack(spacing: gap) {
                    field
                    NFGlassGroup {
                        NFGlassBarButton(Lucide.chevronUp, label: L("find_previous_match")) { onStep(false) }
                        NFGlassBarButton(Lucide.chevronDown, label: L("find_next_match")) { onStep(true) }
                    }
                    .disabled(find.count == 0)
                }
            }
            NFGlassIconButton(Lucide.x, label: L("close"), size: NFChromeMetrics.control, iconSize: 20) { onClose() }
        }
        .padding(.horizontal, NFChromeMetrics.compactSideInset)
        .frame(maxWidth: .infinity)
        .frame(height: NFChromeMetrics.barHeight)
        .nfBarBackdrop(.top)
        .onAppear { focused = true }
    }

    private var field: some View {
        let path = chromePath
        let position = find.position
        let fit = NFFindCount.fit(fieldWidth: fieldWidth, position: position)
        return HStack(spacing: 8) {
            if fit.showsIcon {
                LucideIcon(Lucide.search, size: 17, color: path.secondaryInk)
                    .allowsHitTesting(false)
            }
            TextField("", text: Binding(get: { find.query }, set: { onQuery($0) }))
                .textFieldStyle(.plain)
                .font(.nf(16))
                .foregroundStyle(path.primaryInk)
                .tint(Sm.ink)
                .focused($focused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                // “搜索”键 = 下一处；键盘留着，可以接着按。
                .onSubmit {
                    onStep(true)
                    focused = true
                }
                .frame(height: NFChromeMetrics.control)
                .frame(maxWidth: .infinity)
                .accessibilityLabel(L("find_in_page"))
                // 占位文字自己画：长译文缩小字号放进一行（和检索框一样）。
                .overlay(alignment: .leading) {
                    if find.query.isEmpty {
                        Text(L("find_in_page"))
                            .font(.nf(16))
                            .foregroundStyle(path == .native ? Color.secondary : Sm.faint)
                            .lineLimit(1)
                            .minimumScaleFactor(0.75)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
            if position != "" {
                NFFindCount(position: position, fit: fit, ink: path.secondaryInk)
            }
        }
        // 两头的留白：平常 14，320pt 窗口里的长计数收到 10（`FindFieldFit.compact`）。
        .padding(.horizontal, CGFloat(fit.edgeInset))
        .frame(height: NFChromeMetrics.control)
        .nfOnSizeChange { size in
            if abs(size.width - fieldWidth) > 0.5 { fieldWidth = size.width }
        }
        .background {
            // 点在框里的空白处也让输入框获得焦点。
            Color.clear
                .contentShape(Capsule())
                .onTapGesture { focused = true }
                .accessibilityHidden(true)
        }
        .nfGlassCapsule()
    }
}
