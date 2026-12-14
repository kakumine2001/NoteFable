import SwiftUI
import UIKit

// 聊天内查找把“现在那处”带进可视区（网页 chat-find 选中后 scrollIntoView 那一处的文字）：
// 现在那处所在的单元按原生排版量出这一处的位置（回答的文字用 TextKit 排同一份 NSAttributedString；提问和引用用同样的字体、行高；
// 代码直接用当前高亮的矩形），在那里放一个看不见的小方块，id 是这一处（`ChatFindMatch`），消息列表 `scrollTo(match)` 滚的就是它。
// 同一段长文字、同一个长代码块里的几处各在各的位置；量不出来时方块盖住整个单元。
// 横向滚动区（代码块、宽表格）里：里面的方块 id 是 `ChatFindHorizontalTarget`，容器自己横向滚到它；
// 竖直方向的方块摆在滚动区外面的同一高度，消息列表只上下滚。普通阅读时（没在查找、或现在那处不在这个单元）什么也不加。
// 竖直方向的方块背后放一个 UIView（`ChatFindMarkerProbe`）登记到 `ChatFindMarkerRegistry`：scrollTo 不告诉滚完停在哪，
// 消息列表按这个 UIView 在 UIScrollView 里的实际位置确认那一处真的在可视区里（键盘、查找栏同时升起时可能被挤出去）。

/// 横向滚动区里的现在那处（容器横向滚动用的 id，和列表上下滚的 `ChatFindMatch` 分开）。
struct ChatFindHorizontalTarget: Hashable {
    let match: ChatFindMatch
}

private struct ChatFindInHorizontalScrollKey: EnvironmentKey {
    static let defaultValue = false
}

private struct ChatFindRevealTickKey: EnvironmentKey {
    static let defaultValue = 0
}

private struct ChatFindMarkerRegistryKey: EnvironmentKey {
    static var defaultValue: ChatFindMarkerRegistry? { nil }
}

/// 现在那处的竖直滚动方块背后的 UIView，按那一处记（消息列表一个）。
@MainActor
final class ChatFindMarkerRegistry {
    private final class Entry {
        weak var view: UIView?
        init(_ view: UIView) { self.view = view }
    }

    private var entries: [ChatFindMatch: Entry] = [:]

    /// 那一处的方块（在窗口里的）；那一行还没被懒加载出来、或已被回收时是 nil。
    func view(for match: ChatFindMatch) -> UIView? {
        guard let view = entries[match]?.view, view.window != nil else { return nil }
        return view
    }

    #if DEBUG
    /// 两个命中可能在同一行。只量本轮已经挂在窗口里的方块，并确认它没有被横向滚动区裁掉。
    func measuredMarker(for match: ChatFindMatch) -> (view: UIView, tick: Int)? {
        guard let view = view(for: match) as? ChatFindMarkerProbeView, view.fitsHorizontally else { return nil }
        return (view, view.tick)
    }
    #endif

    fileprivate func register(_ view: UIView, for match: ChatFindMatch) {
        entries = entries.filter { $0.value.view != nil }
        entries[match] = Entry(view)
    }

    fileprivate func unregister(_ view: UIView, for match: ChatFindMatch) {
        if entries[match]?.view === view { entries[match] = nil }
    }
}

extension EnvironmentValues {
    /// 在横向滚动区（`chatFindHorizontalScroll()`）里面。
    var chatFindInHorizontalScroll: Bool {
        get { self[ChatFindInHorizontalScrollKey.self] }
        set { self[ChatFindInHorizontalScrollKey.self] = newValue }
    }

    /// 现在那处所在的消息行拿到的 `ChatFindModel.revealTick`（别的行是 0）：横向滚动区跟着它重新滚到那处。
    var chatFindRevealTick: Int {
        get { self[ChatFindRevealTickKey.self] }
        set { self[ChatFindRevealTickKey.self] = newValue }
    }

    /// 消息列表的 `ChatFindMarkerRegistry`：竖直滚动方块把自己背后的 UIView 登记进去。
    var chatFindMarkers: ChatFindMarkerRegistry? {
        get { self[ChatFindMarkerRegistryKey.self] }
        set { self[ChatFindMarkerRegistryKey.self] = newValue }
    }
}

/// 横向滚动区里的方块在哪（容器按它摆竖直方向的方块）。
private struct ChatFindNestedMarker {
    let match: ChatFindMatch
    let bounds: Anchor<CGRect>
}

private struct ChatFindNestedMarkerKey: PreferenceKey {
    static var defaultValue: ChatFindNestedMarker? { nil }

    static func reduce(value: inout ChatFindNestedMarker?, nextValue: () -> ChatFindNestedMarker?) {
        if value == nil { value = nextValue() }
    }
}

extension View {
    /// 现在那处在这个单元里时（`match` 不是 nil），在 `locate` 量出的位置（单元自己的坐标，参数是单元的大小）放滚动方块。
    func chatFindMarker(_ match: ChatFindMatch?, locate: @escaping (CGSize) -> CGRect?) -> some View {
        overlay(alignment: .topLeading) {
            if let match {
                GeometryReader { proxy in
                    ChatFindMarkerBox(match: match, rect: locate(proxy.size) ?? CGRect(origin: .zero, size: proxy.size), width: proxy.size.width)
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
            }
        }
    }

    /// 横向滚动区（代码块、宽表格的 `ScrollView(.horizontal)`）：现在那处在里面时横向滚到它（只滚到刚好看得见），
    /// 竖直方向的方块摆在滚动区外面。
    func chatFindHorizontalScroll() -> some View {
        modifier(ChatFindHorizontalScroll())
    }
}

/// 滚动方块：看不见、不接触摸，摆在 `rect` 的位置（从左上角量；单元宽 `width`）。
private struct ChatFindMarkerBox: View {
    let match: ChatFindMatch
    let rect: CGRect
    let width: CGFloat

    @Environment(\.chatFindInHorizontalScroll) private var nested
    @Environment(\.chatFindMarkers) private var markers
    @Environment(\.layoutDirection) private var layoutDirection

    var body: some View {
        let box = Color.clear.frame(width: max(1, rect.width), height: max(1, rect.height))
        Group {
            if nested {
                box
                    .id(ChatFindHorizontalTarget(match: match))
                    .anchorPreference(key: ChatFindNestedMarkerKey.self, value: .bounds) { bounds in
                        ChatFindNestedMarker(match: match, bounds: bounds)
                    }
            } else {
                box
                    .background { ChatFindMarkerProbe(match: match, registry: markers) }
                    .id(match)
            }
        }
        // 从右到左排版时行首在右边：离行首的距离从右边量（排出来的位置是从左边量的）。
        .padding(.leading, max(0, layoutDirection == .rightToLeft ? width - rect.maxX : rect.minX))
        .padding(.top, max(0, rect.minY))
    }
}

/// 一次横向滚动：换了那处、或者又点了上一处 / 下一处（同一处也重新滚回来）。
private struct ChatFindHorizontalReveal: Hashable {
    let match: ChatFindMatch
    let tick: Int
}

private struct ChatFindHorizontalScroll: ViewModifier {
    @Environment(\.chatFindRevealTick) private var tick

    func body(content: Content) -> some View {
        ScrollViewReader { proxy in
            content
                .environment(\.chatFindInHorizontalScroll, true)
                .overlayPreferenceValue(ChatFindNestedMarkerKey.self, alignment: .topLeading) { marker in
                    ChatFindNestedOverlay(marker: marker, tick: tick, proxy: proxy)
                }
        }
    }
}

/// 横向滚动区外面、和里面那处同一高度的竖直方块（列表滚它）；那处换了、又点了上一处 / 下一处时横向滚到那处。
private struct ChatFindNestedOverlay: View {
    let marker: ChatFindNestedMarker?
    let tick: Int
    let proxy: ScrollViewProxy

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chatFindMarkers) private var markers

    var body: some View {
        if let marker {
            GeometryReader { geometry in
                let rect = geometry[marker.bounds]
                Color.clear
                    .frame(width: 1, height: max(1, rect.height))
                    .background(alignment: .topLeading) {
                        #if DEBUG
                        // 竖直滚动仍只用 1pt 的方块。探针跟随横向内容里的真实命中，能区分同一行中的相邻两处。
                        ChatFindMarkerProbe(
                            match: marker.match,
                            registry: markers,
                            fitsHorizontally: rect.minX >= -0.5 && rect.maxX <= geometry.size.width + 0.5
                        )
                        .frame(width: max(1, rect.width))
                        .offset(x: rect.minX)
                        #else
                        ChatFindMarkerProbe(match: marker.match, registry: markers)
                        #endif
                    }
                    .id(marker.match)
                    .padding(.top, max(0, rect.minY))
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .task(id: ChatFindHorizontalReveal(match: marker.match, tick: tick)) {
                await reveal(marker.match)
            }
        }
    }

    private func reveal(_ match: ChatFindMatch) async {
        // 内容变了重新数（tick 不变）时不动；等这一行排好再滚。
        guard tick > 0 else { return }
        try? await Task.sleep(nanoseconds: 60_000_000)
        if Task.isCancelled { return }
        withAnimation(reduceMotion ? nil : Animation.easeOut(duration: 0.22)) {
            proxy.scrollTo(ChatFindHorizontalTarget(match: match), anchor: nil)
        }
    }
}

/// 竖直滚动方块背后的 UIView：进了窗口就登记到 `ChatFindMarkerRegistry`，离开、换了那一处就撤下。看不见、不接触摸。
private struct ChatFindMarkerProbe: UIViewRepresentable {
    let match: ChatFindMatch
    let registry: ChatFindMarkerRegistry?
    #if DEBUG
    var fitsHorizontally = true
    #endif

    func makeUIView(context: Context) -> ChatFindMarkerProbeView {
        let view = ChatFindMarkerProbeView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ uiView: ChatFindMarkerProbeView, context: Context) {
        #if DEBUG
        uiView.tick = context.environment.chatFindRevealTick
        uiView.fitsHorizontally = fitsHorizontally
        #endif
        uiView.bind(match: match, registry: registry)
    }

    static func dismantleUIView(_ uiView: ChatFindMarkerProbeView, coordinator: ()) {
        uiView.bind(match: nil, registry: nil)
    }
}

private final class ChatFindMarkerProbeView: UIView {
    private var match: ChatFindMatch?
    private weak var registry: ChatFindMarkerRegistry?
    #if DEBUG
    var tick = 0
    var fitsHorizontally = false
    #endif

    func bind(match: ChatFindMatch?, registry: ChatFindMarkerRegistry?) {
        if self.match != match || self.registry !== registry {
            if let old = self.match { self.registry?.unregister(self, for: old) }
            self.match = match
            self.registry = registry
        }
        sync()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        sync()
    }

    private func sync() {
        guard let match, let registry else { return }
        if window != nil {
            registry.register(self, for: match)
        } else {
            registry.unregister(self, for: match)
        }
    }
}

/// 按原生排版量现在那处的位置。
@MainActor
enum ChatFindGeometry {
    /// `text` 里涂着“现在那处”颜色（`ChatFindPaint.currentUI`）的范围（被行内样式切成几段时合起来）。
    static func currentRange(in text: NSAttributedString) -> NSRange? {
        var found: NSRange?
        text.enumerateAttribute(.backgroundColor, in: NSRange(location: 0, length: text.length), options: []) { value, range, _ in
            guard let color = value as? UIColor, color.isEqual(ChatFindPaint.currentUI) else { return }
            found = found.map { NSUnionRange($0, range) } ?? range
        }
        return found
    }

    /// `range` 排在宽 `width`、没有内边距的框里（和 `SelectableText` 一样）时的位置。
    static func rect(of range: NSRange, in text: NSAttributedString, width: CGFloat) -> CGRect? {
        guard width > 0, range.location >= 0, range.length > 0, NSMaxRange(range) <= text.length else { return nil }
        let storage = NSTextStorage(attributedString: text)
        let layout = NSLayoutManager()
        // 多给半点：量出来的宽是向上取整的，原样排可能让最后一个词折到下一行。
        let container = NSTextContainer(size: CGSize(width: width + 0.5, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
        guard rect.minY.isFinite, rect.height.isFinite, !rect.isNull else { return nil }
        return rect
    }

    /// 一段纯文字（提问、引用）里的 `span`：字号 `fontSize`、行高 `lineHeight`（`nfLineHeight` 的排法，每行一样高）。
    static func rect(of span: ChatFindSpan, in text: String, fontSize: CGFloat, lineHeight: CGFloat, width: CGFloat) -> CGRect? {
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = lineHeight
        paragraph.maximumLineHeight = lineHeight
        paragraph.lineBreakMode = .byWordWrapping
        let attributed = NSAttributedString(string: text, attributes: [
            .font: UIFont.systemFont(ofSize: fontSize),
            .paragraphStyle: paragraph,
        ])
        return rect(of: NSRange(location: span.start, length: span.end - span.start), in: attributed, width: width)
    }
}
