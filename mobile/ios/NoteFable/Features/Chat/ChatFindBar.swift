import SwiftUI
import UIKit

// 聊天内查找的界面（网页 src/components/chat-find-bar.tsx，Android ui/ChatScreen.kt 用 NotePageFindBar 盖住顶栏）：
// 标签栏的搜索在有消息的聊天里打开（`AppRouter.tabBarTapped`）。打开时输入栏和标签栏让位，底部换成这一条：
// 行首关闭的玻璃圆、中间玻璃检索框（搜索图标 + 输入框 + “3/12”）、行尾上一处 / 下一处的玻璃组；键盘弹出时浮在键盘上面。
// 命中在消息里涂成黄色，现在那处是橙色（和网页 ::highlight(chat-find) 同色）；列表把现在那处滚到中间（`ChatFindMarker.swift`）。
// 规则和状态在 Core/Chat/ChatFind.swift。

/// 消息列表给每一行的：这条消息的 key（单元认出现在那处是不是自己的要用，一直有）。
private struct ChatFindMessageKey: EnvironmentKey {
    static let defaultValue: String? = nil
}

/// 消息列表给每一行的：查找时要涂的（检索词 + 这条消息里现在那处）。没在查找时是 nil。
private struct ChatFindHighlightKey: EnvironmentKey {
    static let defaultValue: ChatFindHighlight? = nil
}

extension EnvironmentValues {
    var chatFindMessageKey: String? {
        get { self[ChatFindMessageKey.self] }
        set { self[ChatFindMessageKey.self] = newValue }
    }

    var chatFindHighlight: ChatFindHighlight? {
        get { self[ChatFindHighlightKey.self] }
        set { self[ChatFindHighlightKey.self] = newValue }
    }
}

/// 命中的颜色（网页 rgba(255,207,0,.4) / rgba(255,138,0,.75)；深色同色，文字颜色不变）。
enum ChatFindPaint {
    static let match = Color(argb: 0x66FFCF00)
    static let current = Color(argb: 0xBFFF8A00)
    static let matchUI = UIColor(red: 1, green: 207 / 255, blue: 0, alpha: 0.4)
    static let currentUI = UIColor(red: 1, green: 138 / 255, blue: 0, alpha: 0.75)

    static func color(_ span: ChatFindSpan) -> Color { span.current ? current : match }
    static func uiColor(_ span: ChatFindSpan) -> UIColor { span.current ? currentUI : matchUI }

    /// 一段纯文字（提问、引用）：命中处带底色的 `AttributedString`，字体颜色由外面的修饰符给。
    static func attributed(_ text: String, _ spans: [ChatFindSpan]) -> AttributedString {
        guard !spans.isEmpty else { return AttributedString(text) }
        var out = AttributedString()
        for slice in ChatFindSpan.slices(text, base: 0, spans: spans) {
            var part = AttributedString(slice.text)
            if let span = slice.span { part.swiftUI.backgroundColor = color(span) }
            out.append(part)
        }
        return out
    }

    /// 已经带样式的文字（代码高亮）：保留原样式，在命中处加底色（上千处命中时不反复拼接 AttributedString）。
    /// 先扫一遍原文把 UTF-16 偏移换成第几个 Unicode 标量，再在改动中的文字上按标量位置现取下标涂色：
    /// AttributedString 改了属性以后，之前取的下标就失效了（`isValid(within:)` 为 false），不能接着用。
    static func highlighted(_ text: AttributedString, _ spans: [ChatFindSpan]) -> AttributedString {
        guard !spans.isEmpty else { return text }
        var ranges: [(start: Int, end: Int, span: ChatFindSpan)] = []
        let scalars = text.unicodeScalars
        var cursor = scalars.startIndex
        var offset = 0
        var position = 0
        for span in spans {
            guard span.start >= offset, span.end > span.start else { continue }
            while cursor < scalars.endIndex && offset < span.start {
                offset += scalars[cursor].utf16.count
                cursor = scalars.index(after: cursor)
                position += 1
            }
            let start = position
            while cursor < scalars.endIndex && offset < span.end {
                offset += scalars[cursor].utf16.count
                cursor = scalars.index(after: cursor)
                position += 1
            }
            if start < position { ranges.append((start: start, end: position, span: span)) }
        }
        var out = text
        for range in ranges {
            let view = out.unicodeScalars
            let lower = view.index(view.startIndex, offsetBy: range.start)
            let upper = view.index(lower, offsetBy: range.end - range.start)
            out[lower..<upper].swiftUI.backgroundColor = color(range.span)
        }
        return out
    }
}

/// 底部的查找栏。
struct ChatFindBar: View {
    let find: ChatFindModel
    let bottomPadding: CGFloat

    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath
    @FocusState private var focused: Bool
    /// 检索框量出来的宽（窄的时候计数和搜索图标让位，`FindFieldFit`）。
    @State private var fieldWidth: CGFloat = 0

    var body: some View {
        let gap = NFChromeMetrics.gap
        let state = find.state
        HStack(spacing: gap) {
            NFGlassIconButton(Lucide.x, label: L("close"), size: NFChromeMetrics.control, iconSize: 20) { find.close() }
                .accessibilityIdentifier("chat.find.close")
            NFGlassContainer(spacing: NFChromeMetrics.containerSpacing) {
                HStack(spacing: gap) {
                    field(state)
                    NFGlassGroup {
                        NFGlassBarButton(Lucide.chevronUp, label: L("find_previous_match")) { find.step(forward: false) }
                        NFGlassBarButton(Lucide.chevronDown, label: L("find_next_match")) { find.step(forward: true) }
                    }
                    .disabled(state.count == 0)
                }
            }
        }
        .padding(.horizontal, NFChromeMetrics.compactSideInset)
        .padding(.top, 8)
        .padding(.bottom, bottomPadding)
        .frame(maxWidth: .infinity)
        .fixtureFindBarWidth(.bar)
        .onAppear { focused = true }
        .onChange(of: find.focusTick) { _, _ in focused = true }
    }

    private func field(_ state: ChatFindState) -> some View {
        let path = chromePath
        let position = state.position
        let fit = NFFindCount.fit(fieldWidth: fieldWidth, position: position)
        return HStack(spacing: 8) {
            if fit.showsIcon {
                LucideIcon(Lucide.search, size: 17, color: path.secondaryInk)
                    .allowsHitTesting(false)
            }
            TextField("", text: Binding(get: { find.state.query }, set: { setQuery($0) }))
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
                    find.step(forward: true)
                    focused = true
                }
                // 外接键盘的 Esc 关掉查找。
                .onKeyPress(.escape) {
                    find.close()
                    return .handled
                }
                .frame(height: NFChromeMetrics.control)
                .frame(maxWidth: .infinity)
                .fixtureFindBarWidth(.input)
                .accessibilityLabel(L("find_in_chat"))
                .accessibilityIdentifier("chat.find.field")
                // 占位文字自己画：长译文缩小字号放进一行（和页面内查找一样）。
                .overlay(alignment: .leading) {
                    if state.query.isEmpty {
                        Text(L("find_in_chat"))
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
                    .fixtureFindBarWidth(.count)
                    #if DEBUG
                    .onChange(of: position, initial: true) { _, value in ScreenshotHooks.noteFindPosition(value) }
                    #endif
                    .accessibilityIdentifier("chat.find.position")
            }
        }
        // 两头的留白：平常 14，320pt 窗口里的长计数收到 10（`FindFieldFit.compact`）。
        .padding(.horizontal, CGFloat(fit.edgeInset))
        .frame(height: NFChromeMetrics.control)
        .nfOnSizeChange { size in
            if abs(size.width - fieldWidth) > 0.5 { fieldWidth = size.width }
            ScreenshotHooks.noteFindBar(.field, width: Double(size.width))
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

    private func setQuery(_ text: String) {
        find.setQuery(text, messages: app.chat.state.messages, systemText: app.systemText)
    }
}

@MainActor
private extension View {
    /// Debug 截图（chat-find-narrow）：把量到的宽报给 `ScreenshotHooks`，READY 前写进日志。平常和 Release 什么也不加。
    @ViewBuilder
    func fixtureFindBarWidth(_ part: FindBarPart) -> some View {
        #if DEBUG
        if ScreenshotHooks.isActive {
            nfOnSizeChange { size in ScreenshotHooks.noteFindBar(part, width: Double(size.width)) }
        } else {
            self
        }
        #else
        self
        #endif
    }
}
