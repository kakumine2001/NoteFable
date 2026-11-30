import SwiftUI

// 聊天行长按时系统菜单上方的预览：聊天的图标和标题，下面是最后几条提问和回答（提问是灰底块，回答是正文）。
// 内容比预览高时贴着底部显示（看到的是聊天的结尾），放得下时从上往下排。大小固定，载入前后预览不会跳。
// 预览由系统单独托管，拿不到外面的环境对象，所以需要的东西都从参数传进来。

struct ChatSessionPreview: View {
    let session: SessionSummary
    /// 读这个聊天的历史；读不到返回 nil（预览只显示标题）。
    let load: @MainActor (String) async -> [MessageDto]?

    @State private var lines: [ChatPreviewLine]?

    static let size = CGSize(width: 320, height: 300)

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Rectangle()
                .fill(Sm.border)
                .frame(height: 1)
            messages
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipped()
        }
        .frame(width: Self.size.width, height: Self.size.height)
        .background(Sm.background)
        .task(id: session.id) {
            let loaded = await load(session.id)
            lines = chatPreviewLines(loaded ?? [])
        }
    }

    private var header: some View {
        HStack(spacing: 4) {
            NFIconTile(emoji: session.icon, fallback: Lucide.messageSquareText, box: 32, glyph: 16)
            Text(session.title)
                .font(.nf(16, weight: 600))
                .foregroundStyle(Sm.ink)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.leading, 10)
        .padding(.trailing, 16)
        .frame(height: 52)
    }

    @ViewBuilder
    private var messages: some View {
        if let lines {
            ViewThatFits(in: .vertical) {
                transcript(lines)
                    .frame(maxHeight: .infinity, alignment: .top)
                Color.clear
                    .overlay(alignment: .bottom) { transcript(lines) }
            }
        } else {
            Spinner(size: 20)
        }
    }

    private func transcript(_ lines: [ChatPreviewLine]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(lines) { line in
                if line.fromUser {
                    text(line.text)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Sm.userBubble, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                } else {
                    text(Self.inlineMarkdown(line.text))
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(16)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func text(_ content: String) -> some View {
        text(AttributedString(content))
    }

    private func text(_ content: AttributedString) -> some View {
        Text(content)
            .font(.nf(14))
            .lineSpacing(3)
            .foregroundStyle(Sm.text)
            .multilineTextAlignment(.leading)
    }

    /// 回答里的粗体、行内代码、链接按样式显示（不显示记号）；换行照原样。解析不了就显示原文。
    private static func inlineMarkdown(_ source: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: source, options: options)) ?? AttributedString(source)
    }
}
