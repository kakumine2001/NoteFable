import SwiftUI
import UIKit

// 聊天内查找的界面（网页 src/components/chat-find-bar.tsx，Android ui/ChatScreen.kt 用 NotePageFindBar 盖住顶栏）：
// 标签栏的搜索在有消息的聊天里打开（`AppRouter.tabBarTapped`）。打开时输入栏和标签栏让位，底部换成这一条：
// 行首关闭的玻璃圆、中间玻璃检索框（搜索图标 + 输入框 + “3/12”）、行尾上一处 / 下一处的玻璃组；键盘弹出时浮在键盘上面。
// 命中在消息里涂成黄色，现在那处是橙色（和网页 ::highlight(chat-find) 同色）；列表把现在那处滚到中间。
// 规则和状态在 Core/Chat/ChatFind.swift。

/// 消息列表给每一行的：这条消息的 key（单元的滚动锚点要用，一直有）。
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

/// 一个单元的滚动锚点（`ScrollViewReader.scrollTo` 用）。
struct ChatFindAnchor: Hashable {
    let messageKey: String
    let unit: String
}

extension View {
    /// 单元的锚点：在聊天的消息列表里（有消息 key）才有。
    func chatFindAnchor(messageKey: String?, unit: String?) -> some View {
        id(messageKey.flatMap { key in unit.map { ChatFindAnchor(messageKey: key, unit: $0) } })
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

    /// 已经带样式的文字（代码高亮）：按原来的每一段样式切开，命中处加底色。
    static func highlighted(_ text: AttributedString, _ spans: [ChatFindSpan]) -> AttributedString {
        guard !spans.isEmpty else { return text }
        var out = AttributedString()
        var offset = 0
        for run in text.runs {
            let piece = String(text[run.range].characters)
            for slice in ChatFindSpan.slices(piece, base: offset, spans: spans) {
                var part = AttributedString(slice.text, attributes: run.attributes)
                if let span = slice.span { part.swiftUI.backgroundColor = color(span) }
                out.append(part)
            }
            offset += piece.utf16.count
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
        .onAppear { focused = true }
        .onChange(of: find.focusTick) { _, _ in focused = true }
    }

    private func field(_ state: ChatFindState) -> some View {
        let path = chromePath
        let position = state.position
        return HStack(spacing: 8) {
            LucideIcon(Lucide.search, size: 17, color: path.secondaryInk)
                .allowsHitTesting(false)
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
                Text(position ?? L("find_no_results"))
                    .font(.nf(13))
                    .monospacedDigit()
                    .foregroundStyle(path.secondaryInk)
                    .lineLimit(1)
                    .fixedSize()
                    .accessibilityIdentifier("chat.find.position")
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 14)
        .frame(height: NFChromeMetrics.control)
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
