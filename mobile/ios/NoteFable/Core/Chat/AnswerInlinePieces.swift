import Foundation

// 回答正文里一段行内内容摊平成的小段（界面在 Features/Chat/Answer/AnswerInlineText.swift 里画）。
// 放在 Core：聊天内查找（`ChatFind`）要和界面按同一套规则拿到“画出来的文字”。

/// 行内元素叠起来的样式。
struct AnswerInlineAttributes: Equatable {
    var strong = false
    var emphasis = false
    var strikethrough = false
    var code = false
    /// 链接的地址（`MarkdownInline.link` 的 destination，可能是相对地址）。
    var link: String?
}

/// 摊平后的一小段。
enum AnswerInlinePiece: Equatable {
    case text(String, AnswerInlineAttributes)
    /// 行内公式的 LaTeX 源码。
    case math(String, AnswerInlineAttributes)
    case image(source: String, alt: String, link: String?)

    static func flatten(_ inlines: [MarkdownInline]) -> [AnswerInlinePiece] {
        var out: [AnswerInlinePiece] = []
        append(inlines, AnswerInlineAttributes(), to: &out)
        return out
    }

    private static func append(_ inlines: [MarkdownInline], _ attributes: AnswerInlineAttributes, to out: inout [AnswerInlinePiece]) {
        for inline in inlines {
            switch inline {
            case .text(let text):
                out.append(.text(text, attributes))
            case .strong(let children):
                var next = attributes
                next.strong = true
                append(children, next, to: &out)
            case .emphasis(let children):
                var next = attributes
                next.emphasis = true
                append(children, next, to: &out)
            case .strikethrough(let children):
                var next = attributes
                next.strikethrough = true
                append(children, next, to: &out)
            case .code(let code):
                var next = attributes
                next.code = true
                out.append(.text(code, next))
            case .link(let destination, let children):
                var next = attributes
                next.link = destination
                append(children, next, to: &out)
            case .image(let source, let alt):
                out.append(.image(source: source, alt: alt, link: attributes.link))
            case .softBreak:
                // 源文里的普通换行：和网页一样画成一个空格。
                out.append(.text(" ", attributes))
            case .lineBreak:
                out.append(.text("\n", attributes))
            case .math(let latex):
                out.append(.math(latex, attributes))
            }
        }
    }
}

/// 一个段落里交替出现的文字和图片：图片单独成块显示（网页的 <img> 也是另起一块那么大），文字照常排。
enum AnswerInlineSegment {
    case text([AnswerInlinePiece])
    case image(source: String, alt: String, link: String?)

    static func split(_ inlines: [MarkdownInline]) -> [AnswerInlineSegment] {
        var out: [AnswerInlineSegment] = []
        var pending: [AnswerInlinePiece] = []
        func isBlank(_ pieces: [AnswerInlinePiece]) -> Bool {
            pieces.allSatisfy { piece in
                if case .text(let text, _) = piece { return ChatText.isBlank(text) }
                return false
            }
        }
        for piece in AnswerInlinePiece.flatten(inlines) {
            if case .image(let source, let alt, let link) = piece {
                // 图片之间只有空白的文字不单独占一行。
                if !isBlank(pending) { out.append(.text(pending)) }
                pending = []
                out.append(.image(source: source, alt: alt, link: link))
            } else {
                pending.append(piece)
            }
        }
        if !isBlank(pending) || out.isEmpty { out.append(.text(pending)) }
        return out
    }
}
