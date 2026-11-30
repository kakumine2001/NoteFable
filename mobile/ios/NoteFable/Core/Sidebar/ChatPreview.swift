import Foundation

// 聊天行长按预览里显示的内容：聊天最后的几条提问和回答，每条只留开头一段。
// 只读正在显示的版本（服务端的历史接口只返回 active 的消息）；没有文字的消息（只有图片的提问、还没出字的回答）不显示。

/// 预览里的一条消息。
struct ChatPreviewLine: Equatable, Sendable, Identifiable {
    let id: String
    let fromUser: Bool
    let text: String
}

/// 预览最多显示几条消息。
let CHAT_PREVIEW_MESSAGES = 6
/// 每条最多留多少个字符；超过的截断并加省略号。
let CHAT_PREVIEW_CHARS = 600

/// 从历史里取预览要显示的消息：最后 `limit` 条有文字的提问 / 回答，顺序不变。
func chatPreviewLines(
    _ messages: [MessageDto],
    limit: Int = CHAT_PREVIEW_MESSAGES,
    maxChars: Int = CHAT_PREVIEW_CHARS
) -> [ChatPreviewLine] {
    var lines: [ChatPreviewLine] = []
    for message in messages.reversed() {
        if lines.count >= limit { break }
        let role = message.role.uppercased()
        guard role == "USER" || role == "ASSISTANT" else { continue }
        let fromUser = role == "USER"
        let source = fromUser ? message.content : chatPreviewPlain(message.content)
        let text = source.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let shown = text.count > maxChars ? String(text.prefix(maxChars)) + "…" : text
        lines.append(ChatPreviewLine(id: message.id, fromUser: fromUser, text: shown))
    }
    return lines.reversed()
}

/// 回答的 Markdown 去掉块级记号（标题的 #、引用的 >、代码围栏那一行），留下文字；行内的粗体、代码、链接留给界面按样式显示。
func chatPreviewPlain(_ markdown: String) -> String {
    var out: [String] = []
    for raw in markdown.components(separatedBy: "\n") {
        let indent = raw.prefix { $0 == " " || $0 == "\t" }
        var line = raw.dropFirst(indent.count)
        if line.hasPrefix("```") || line.hasPrefix("~~~") { continue }
        while line.hasPrefix(">") {
            line = line.dropFirst()
            if line.hasPrefix(" ") { line = line.dropFirst() }
        }
        let hashes = line.prefix { $0 == "#" }
        if (1...6).contains(hashes.count), line.dropFirst(hashes.count).hasPrefix(" ") {
            line = line.dropFirst(hashes.count + 1)
        }
        out.append(String(indent) + String(line))
    }
    return out.joined(separator: "\n")
}
