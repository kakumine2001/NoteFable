import SwiftUI
import UIKit

// 回答里的代码块（网页 assistant-markdown.tsx 的 MarkdownCodeBlock + globals.css 的 .markdown-code-* / .hljs-*，Android `CodeBlock.kt`）：
//  - 外框：1px #e5e7eb、圆角 5.6、--notion-sidebar 底，上下外边距 16（由 AnswerMarkdown 的块间距给）；
//  - 头部：最低 48、下边线 #e5e7eb、白 .72 底、左 16 右 12.8；语言名 14.72 / 600 / #0f172a，前面 Code2 15（描边 2.2），间距 8；
//    复制键 32×32、圆角 8.8、#111827，Copy 20 / 复制后 Check 18 停 1.2 秒；
//  - 代码：内边距 15.2 / 24 / 21.6，等宽 15.2、行高 1.65、#111827，不折行，横向滚动；超过 50 行按行分段画（`CodeChunks`），看起来和一整块一样；
//  - 高亮的颜色来自 `CodeHighlighter`（和网页的 highlight.js 主题同一套类别）。
// 代码始终从左往右排（网页 direction: ltr）。

// 深色（:root[data-theme="dark"] .markdown-code-*）：外框 --notion-border-strong、底 #1f1f22、标题栏底 rgba(255,255,255,.04)、
// 标题栏下的线 --notion-border、语言名 #e6e5e3、复制键 rgba(230,229,227,.72)（按下 rgba(255,255,255,.1)）。
// 代码本身的字网页深色下没有另外的值（仍是 #111827，在深色底上看不见），这里用语言名的 #e6e5e3。
private let codeBorder = Color(light: 0xFFE5E7EB, dark: 0x2EFFFFFF)
private let codeHeaderLine = Color(light: 0xFFE5E7EB, dark: 0x1AFFFFFF)
private let codeBackground = Color(light: 0xFFF7F7F5, dark: 0xFF1F1F22)
private let codeHeaderBackground = Color(light: 0xB8FFFFFF, dark: 0x0AFFFFFF)
private let codeInk = Color(light: CodeHighlighter.ink, dark: 0xFFE6E5E3)
private let codeCopyInk = Color(light: CodeHighlighter.ink, dark: 0xB8E6E5E3)
private let codeCopyPressed = Color(light: 0xFFECECF1, dark: 0x1AFFFFFF)
private let codeLabelInk = Color(light: 0xFF0F172A, dark: 0xFFE6E5E3)
private let codeFontSize: CGFloat = 15.2
private let codeLineHeight: CGFloat = 25.08
private let codeTopPadding: CGFloat = 15.2
private let codeSidePadding: CGFloat = 24

struct CodeBlock: View, Equatable {
    let code: String
    let language: String?
    /// 聊天内查找的单元 key（`ChatFind.codeKey`）。不在聊天的消息里时是 nil。
    var findKey: String? = nil

    @Environment(\.chatFindHighlight) private var findHighlight
    @Environment(\.chatFindMessageKey) private var findMessageKey

    /// 每次复制成功加一，1.2 秒后归零；连续点时重新计时（网页 setTimeout 1200）。
    @State private var copiedTick = 0
    @State private var highlighter = CodeBlockHighlighter()

    static func == (lhs: CodeBlock, rhs: CodeBlock) -> Bool {
        lhs.code == rhs.code && lhs.language == rhs.language && lhs.findKey == rhs.findKey
    }

    /// 聊天内查找要涂色的地方（代码原文里的 UTF-16 位置；高亮后的文字和原文一字不差）。同一个词只数一遍（`ChatFindSpanCache`）。
    private var findSpans: [ChatFindSpan] {
        guard let findKey, let findHighlight, let findMessageKey else { return [] }
        return ScreenshotHooks.measure("code.spans") {
            highlighter.findSpans.spans(findHighlight, messageKey: findMessageKey, unit: findKey, text: code)
        }
    }

    /// 现在那处在这一块里时是它，否则 nil。
    private func currentMatch(_ find: [ChatFindSpan]) -> ChatFindMatch? {
        guard find.contains(where: \.current), let match = findHighlight?.current else { return nil }
        guard match.messageKey == findMessageKey, match.unit == findKey else { return nil }
        return match
    }

    /// 现在那处在代码文字（含内边距）里的位置：每行一样高（`nfLineHeight`），代码不折行。
    private func markerRect(_ find: [ChatFindSpan]) -> CGRect? {
        guard let span = find.first(where: \.current) else { return nil }
        let origin = CGPoint(x: codeSidePadding, y: codeTopPadding)
        return ChatFindGeometry.codeRect(of: span, in: code, fontSize: codeFontSize, lineHeight: codeLineHeight, origin: origin)
    }

    var body: some View {
        let highlighted = highlighter.highlight(code, language)
        VStack(alignment: .leading, spacing: 0) {
            // 语言名每次重画时取：纯文本的"代码"跟着界面语言变（缓存里只记语言）。
            header(label: CodeHighlighter.label(highlighted.language))
            let find = findSpans
            ScrollView(.horizontal) {
                // 很长的代码分段画（`CodeChunks`）：不含 RTL 字符的段保持 `Text` 不变，只在背后按等宽行距画矢量高亮框，
                // 避免上千处命中拆出上万个 `AttributedString` / CoreText run 阻塞主线程；含 RTL 的段退回原生涂色。
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(highlighted.chunks, id: \.chunk.index) { piece in
                        CodeChunkView(
                            generation: highlighted.generation,
                            piece: piece,
                            spans: CodeChunks.spans(find, in: piece.chunk)
                        )
                        .equatable()
                    }
                }
                .accessibilityElement(children: .combine)
                .padding(.top, codeTopPadding)
                .padding(.horizontal, codeSidePadding)
                .padding(.bottom, 21.6)
                // 聊天内查找：现在那处在这一块时，按第几行和等宽字的宽度放滚动方块（多屏的代码里每一处各在各的行和列）。
                .chatFindMarker(currentMatch(find)) { _ in markerRect(find) }
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: [.horizontal])
            .chatFindHorizontalScroll()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(codeBackground)
        .clipShape(RoundedRectangle(cornerRadius: 5.6))
        .overlay {
            RoundedRectangle(cornerRadius: 5.6)
                .strokeBorder(codeBorder, lineWidth: 1)
        }
        .environment(\.layoutDirection, .leftToRight)
        .task(id: copiedTick) {
            guard copiedTick > 0 else { return }
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            if !Task.isCancelled { copiedTick = 0 }
        }
    }

    private func header(label: String) -> some View {
        let copied = copiedTick > 0
        return HStack(spacing: 12) {
            HStack(spacing: 8) {
                LucideIcon(Lucide.code2, size: 15, strokeWidth: 2.2, color: codeLabelInk)
                Text(label)
                    .font(.nf(14.72, weight: 600))
                    .foregroundStyle(codeLabelInk)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                guard !code.isEmpty else { return }
                UIPasteboard.general.string = code
                copiedTick += 1
            } label: {
                Group {
                    if copied {
                        LucideIcon(Lucide.check, size: 18, color: codeCopyInk)
                    } else {
                        LucideIcon(Lucide.copy, size: 20, color: codeCopyInk)
                    }
                }
                .frame(width: 32, height: 32)
            }
            // .markdown-code-copy:hover 的 #ececf1 放在按下的时候。
            .buttonStyle(.pressable(pressedBackground: codeCopyPressed, cornerRadius: 8.8))
            .accessibilityLabel(copied ? L("code_copied_code") : L("code_copy_code"))
        }
        .padding(.leading, 16)
        .padding(.trailing, 12.8)
        .frame(minHeight: 48)
        .background(codeHeaderBackground)
        .overlay(alignment: .bottom) { NFDivider(.horizontal, color: codeHeaderLine) }
    }
}

/// 代码的一段（`CodeChunks`）：
/// - 不含 RTL 字符的段：语法高亮文字（`CodeChunkPlainText`）保持不动，查找命中画在背后的矢量 `Path`（`CodeChunkHighlightOverlay`）里，
///   不把 `AttributedString` 切成上万个 `backgroundColor` run 引起 CoreText 全量重排；
/// - 含 RTL 字符的段：退回 `ChatFindPaint.highlighted` 走原生双向排版涂色。
/// 每段自己按 `nfLineHeight` 上下各留半个额外行距，两段接起来的行距和整块画时一样。
private struct CodeChunkView: View, Equatable {
    let generation: Int
    let piece: HighlightedCode.Piece
    let spans: [ChatFindSpan]

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.generation == rhs.generation
            && lhs.piece.chunk.index == rhs.piece.chunk.index
            && lhs.spans == rhs.spans
    }

    var body: some View {
        if piece.chunk.hasRTL {
            Text(ScreenshotHooks.measure("code.paint") { ChatFindPaint.highlighted(piece.text, spans) })
                .font(.nfMono(codeFontSize))
                .nfLineHeight(codeLineHeight, fontSize: codeFontSize)
                .foregroundStyle(codeInk)
                .fixedSize()
        } else {
            CodeChunkPlainText(generation: generation, chunkIndex: piece.chunk.index, text: piece.text)
                .equatable()
                .background(alignment: .topLeading) {
                    if !spans.isEmpty {
                        CodeChunkHighlightOverlay(
                            generation: generation,
                            chunkIndex: piece.chunk.index,
                            lines: piece.chunk.lines,
                            spans: spans
                        )
                        .equatable()
                        .accessibilityHidden(true)
                    }
                }
        }
    }
}

/// 语法高亮好的代码文字本身：只跟着代码内容变化（`generation`），查找词和当前命中变化时不重排不重画。
private struct CodeChunkPlainText: View, Equatable {
    let generation: Int
    let chunkIndex: Int
    let text: AttributedString

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.generation == rhs.generation && lhs.chunkIndex == rhs.chunkIndex
    }

    var body: some View {
        Text(text)
            .font(.nfMono(codeFontSize))
            .nfLineHeight(codeLineHeight, fontSize: codeFontSize)
            .foregroundStyle(codeInk)
            .fixedSize()
    }
}

/// 代码段背后的查找高亮层：把这一段的命中画成两个矢量 `Path`（普通命中黄色、当前命中橙色），不分配大位图缓存。
private struct CodeChunkHighlightOverlay: View, Equatable {
    let generation: Int
    let chunkIndex: Int
    let lines: [CodeChunkLine]
    let spans: [ChatFindSpan]

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.generation == rhs.generation && lhs.chunkIndex == rhs.chunkIndex && lhs.spans == rhs.spans
    }

    var body: some View {
        let rects = ScreenshotHooks.measure("code.paint") {
            CodeHighlightLayout.rects(for: spans, in: lines)
        }
        ZStack {
            if !rects.matches.isEmpty {
                Path { path in
                    for rect in rects.matches { path.addRect(rect) }
                }
                .fill(ChatFindPaint.match)
            }
            if !rects.current.isEmpty {
                Path { path in
                    for rect in rects.current { path.addRect(rect) }
                }
                .fill(ChatFindPaint.current)
            }
        }
        .allowsHitTesting(false)
    }
}

/// 按等宽字体度量把段内命中转成相对该段左上角的矩形（与 `nfLineHeight` 和 `ChatFindGeometry.codeRect` 的行距公式一致）。
@MainActor
private enum CodeHighlightLayout {
    private static let font = UIFont.monospacedSystemFont(ofSize: codeFontSize, weight: .regular)
    private static let fontAttributes: [NSAttributedString.Key: Any] = [.font: font]
    /// 测 64 个等宽字符取均值，避免单字符取整带来的累积偏移。
    private static let charWidth: CGFloat = {
        let sample = String(repeating: "0", count: 64) as NSString
        return sample.size(withAttributes: fontAttributes).width / 64
    }()
    private static let extraLineSpacing: CGFloat = max(0, codeLineHeight - codeFontSize * 1.193)
    private static let lineHeight: CGFloat = font.lineHeight
    private static let pitch: CGFloat = font.lineHeight + extraLineSpacing
    private static let topInset: CGFloat = extraLineSpacing / 2

    static func rects(for spans: [ChatFindSpan], in lines: [CodeChunkLine]) -> (matches: [CGRect], current: [CGRect]) {
        let segments = CodeChunks.lineSegments(spans, in: lines)
        var matches: [CGRect] = []
        var current: [CGRect] = []
        matches.reserveCapacity(segments.count)
        for segment in segments {
            let line = lines[segment.line]
            let y = topInset + CGFloat(segment.line) * pitch
            let x: CGFloat
            let width: CGFloat
            if line.isPlainASCII {
                x = CGFloat(segment.start) * charWidth
                width = CGFloat(segment.end - segment.start) * charWidth
            } else {
                let nsLine = line.text as NSString
                let clampedStart = min(segment.start, nsLine.length)
                let clampedEnd = min(segment.end, nsLine.length)
                guard clampedEnd > clampedStart else { continue }
                let prefixWidth = clampedStart == 0
                    ? 0
                    : (nsLine.substring(to: clampedStart) as NSString).size(withAttributes: fontAttributes).width
                let endWidth = (nsLine.substring(to: clampedEnd) as NSString).size(withAttributes: fontAttributes).width
                x = prefixWidth
                width = max(0, endWidth - prefixWidth)
            }
            let rect = CGRect(x: x, y: y, width: width, height: lineHeight)
            if segment.current {
                current.append(rect)
            } else {
                matches.append(rect)
            }
        }
        return (matches, current)
    }
}

/// 高亮好的代码，按行分好段。
private struct HighlightedCode {
    struct Piece {
        let chunk: CodeChunk
        let text: AttributedString
    }

    let generation: Int
    /// 认出来的语言（`CodeHighlighter.plain` 是纯文本）。
    let language: String
    let chunks: [Piece]
}

/// 记着上一次高亮的结果：复制键的状态变化、查找换了一处引起重画时不用重新分词，命中也只数一遍。
private final class CodeBlockHighlighter {
    private var code: String?
    private var language: String?
    private var generation = 0
    private var result = HighlightedCode(generation: 0, language: "", chunks: [])
    let findSpans = ChatFindSpanCache()

    func highlight(_ code: String, _ language: String?) -> HighlightedCode {
        if code == self.code, language == self.language { return result }
        generation &+= 1
        let highlighted = CodeHighlighter.highlight(code, language)
        let pieces = CodeChunks.split(highlighted.runs(code)).map { chunk in
            HighlightedCode.Piece(chunk: chunk, text: Self.attributed(chunk.runs))
        }
        result = HighlightedCode(generation: generation, language: highlighted.language, chunks: pieces)
        self.code = code
        self.language = language
        return result
    }

    private static func attributed(_ runs: [CodeRun]) -> AttributedString {
        var text = AttributedString()
        for run in runs {
            var part = AttributedString(run.text)
            if let kind = run.kind {
                part.swiftUI.foregroundColor = Color(light: kind.color, dark: kind.darkColor)
                // 声明名（.hljs-title）650，注释斜体；其余跟着代码的字体。
                if let weight = kind.fontWeight {
                    part.swiftUI.font = Font.nfMono(codeFontSize, weight: weight)
                } else if kind.isItalic {
                    part.swiftUI.font = Font.nfMono(codeFontSize).italic()
                }
            }
            text.append(part)
        }
        return text
    }
}
