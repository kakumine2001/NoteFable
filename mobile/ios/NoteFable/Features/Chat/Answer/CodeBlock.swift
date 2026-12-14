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

    var body: some View {
        let highlighted = highlighter.highlight(code, language)
        VStack(alignment: .leading, spacing: 0) {
            // 语言名每次重画时取：纯文本的"代码"跟着界面语言变（缓存里只记语言）。
            header(label: CodeHighlighter.label(highlighted.language))
            let find = findSpans
            let current = find.first(where: \.current)
            let match = findHighlight?.current
            ScrollView(.horizontal) {
                // 高亮和滚动方块都相对这一段本身定位，不累积前面几千行实际排版和估算行高之间的误差。
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(highlighted.chunks, id: \.chunk.index) { piece in
                        CodeChunkView(
                            generation: highlighted.generation,
                            piece: piece,
                            spans: CodeChunks.spans(find, in: piece.chunk),
                            marker: piece.chunk.containsStart(of: current) ? match : nil
                        )
                        .equatable()
                    }
                }
                .accessibilityElement(children: .combine)
                .padding(.top, codeTopPadding)
                .padding(.horizontal, codeSidePadding)
                .padding(.bottom, 21.6)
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

/// 常规代码查找只更新文字背后的矢量高亮层。少量双向文字命中保留原生排版涂色，但不让一个长行拆出上万个样式段。
private struct CodeChunkView: View, Equatable {
    let generation: Int
    let piece: HighlightedCode.Piece
    let spans: [ChatFindSpan]
    let marker: ChatFindMatch?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.generation == rhs.generation
            && lhs.piece.chunk.index == rhs.piece.chunk.index
            && lhs.marker == rhs.marker
            && lhs.spans == rhs.spans
    }

    var body: some View {
        let native = piece.chunk.usesNativeHighlight(matchCount: spans.count)
        let measured = native ? spans.filter(\.current) : spans
        let rects: (matches: [CGRect], current: [CGRect]) = measured.isEmpty ? ([], []) : ScreenshotHooks.measure("code.paint") {
            CodeHighlightLayout.rects(for: measured, in: piece.chunk.lines)
        }
        Group {
            if native {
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
                            CodeChunkHighlightOverlay(matches: rects.matches, current: rects.current)
                        }
                    }
            }
        }
        .chatFindMarker(marker) { _ in rects.current.first }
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
private struct CodeChunkHighlightOverlay: View {
    let matches: [CGRect]
    let current: [CGRect]

    var body: some View {
        ZStack(alignment: .topLeading) {
            if !matches.isEmpty {
                Path { path in
                    for rect in matches { path.addRect(rect) }
                }
                .fill(ChatFindPaint.match)
            }
            if !current.isEmpty {
                Path { path in
                    for rect in current { path.addRect(rect) }
                }
                .fill(ChatFindPaint.current)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// 高亮和横向、竖直滚动共用同一组矩形。只量段内坐标，行距同 nfLineHeight。
@MainActor
private enum CodeHighlightLayout {
    private static let font = UIFont.monospacedSystemFont(ofSize: codeFontSize, weight: .regular)
    private static let charWidth: CGFloat = {
        let sample = String(repeating: "0", count: 64) as NSString
        return sample.size(withAttributes: [.font: font]).width / 64
    }()
    private static let extraLineSpacing: CGFloat = max(0, codeLineHeight - codeFontSize * 1.193)
    private static let pitch = font.lineHeight + extraLineSpacing

    static func rects(for spans: [ChatFindSpan], in lines: [CodeChunkLine]) -> (matches: [CGRect], current: [CGRect]) {
        let segments = CodeChunks.lineSegments(spans, in: lines)
        var matches: [CGRect] = []
        var current: [CGRect] = []
        matches.reserveCapacity(segments.count)
        var measured: (line: Int, layout: CodeLineLayout)?
        for segment in segments {
            let line = lines[segment.line]
            let y = extraLineSpacing / 2 + CGFloat(segment.line) * pitch
            func add(_ x: CGFloat, _ width: CGFloat) {
                guard x.isFinite, width.isFinite, width > 0 else { return }
                let rect = CGRect(x: x, y: y, width: width, height: font.lineHeight)
                if segment.current { current.append(rect) } else { matches.append(rect) }
            }
            if line.isPlainASCII {
                add(CGFloat(segment.start) * charWidth, CGFloat(segment.end - segment.start) * charWidth)
            } else {
                // 同一行所有命中共用一次排版。测两段前缀再相减既会丢掉制表位和双向上下文，又在长行中反复从头排版。
                if measured?.line != segment.line {
                    measured = (segment.line, CodeLineLayout(line.text, font: font))
                }
                measured?.layout.enumerate(segment, add: add)
            }
        }
        return (matches, current)
    }
}

/// TextKit 按完整行排版，UTF-16 范围交给它映射到字形；双向文字的一段选区有时要分成多个矩形。
@MainActor
private final class CodeLineLayout {
    private let storage: NSTextStorage
    private let layout = NSLayoutManager()
    private let container = NSTextContainer(size: CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude))

    init(_ text: String, font: UIFont) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .left
        paragraph.lineBreakMode = .byClipping
        storage = NSTextStorage(string: text, attributes: [.font: font, .paragraphStyle: paragraph])
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        layout.ensureLayout(for: container)
    }

    func enumerate(_ segment: CodeSpanSegment, add: @escaping (CGFloat, CGFloat) -> Void) {
        let range = NSRange(location: segment.start, length: segment.end - segment.start)
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        layout.enumerateEnclosingRects(
            forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: container
        ) { rect, _ in
            add(rect.minX, rect.width)
        }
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
