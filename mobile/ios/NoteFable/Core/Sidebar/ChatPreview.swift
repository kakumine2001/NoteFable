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
        let text = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let shown = text.count > maxChars ? String(text.prefix(maxChars)) + "…" : text
        lines.append(ChatPreviewLine(id: message.id, fromUser: role == "USER", text: shown))
    }
    return lines.reversed()
}
