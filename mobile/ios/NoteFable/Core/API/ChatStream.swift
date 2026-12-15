import Foundation

/// `/api/chat` 的 SSE 事件。协议见 `src/lib/chat-stream.ts`。
enum ChatStreamEvent: Equatable, Sendable {
    /// 响应头已到。新聊天的会话 ID 在 `X-Session-Id` 里。
    case started(sessionId: String?)

    /// 本文增量。
    case delta(text: String)

    /// 推理摘要、联网搜索、笔记工具的过程事件（`{"activity":{…}}` 里的那个对象，原样保留，由 Activity 解析）。
    case activity(payload: JSONValue)

    case imageGenerating

    /// 回答已保存（流关闭前最后一条 `{"done":{…}}`）。旧服务端、失败或停止时没有。
    case done(ChatStreamDone)
}

/// `/api/chat` 保存回答后发来的完成事件（网页 `src/lib/chat-turn-done.ts` 的 ChatStreamDone）。
/// 普通发送（没有附件、没有别的版本、没有提案、存在显示中的分支上）据此把本机 ID 换成服务端 ID、更新列表里这一行，
/// 不再重读消息和会话列表。缺少的标志按"需要重读"处理。
struct ChatStreamDone: Equatable, Sendable {
    /// 会话第一条消息的 parentId（网页 `ROOT_PARENT`）。
    static let rootParentId = "root"

    var sessionId: String
    var userMessageId: String
    var assistantMessageId: String
    /// 提问的父节点（前一条回答，会话开头是 "root"）。和本机提问前面那条比，对不上（前一回合还是本机 ID、别的设备加了消息）就重读。
    var parentId: String? = nil
    var active = true
    var versions = true
    var attachments = true
    var generatedImage: GeneratedImageDto? = nil
    var proposals = 1
    var thinkingMs: Int? = nil
    /// 服务端保存的模型（发来的模型不能用、换成默认时，显示也跟着换）。
    var model: String? = nil
    var reasoningEffort: String? = nil
    var updatedAt: String? = nil
    var title: String? = nil
    var icon: String? = nil

    /// 不用服务端才有的东西（附件 ID 与图片地址、「‹ 2/3 ›」、已保存的提案卡片）就能对上本机显示。
    var reconcilesLocally: Bool { active && !versions && !attachments && generatedImage == nil && proposals == 0 }
}

extension ChatStreamDone {
    /// 读 `{"done":{…}}` 里的对象；缺少三个 ID 之一时返回 nil。
    init?(_ value: JSONValue) {
        func text(_ key: String) -> String? {
            guard let raw = value[key]?.stringValue, !raw.isEmpty else { return nil }
            return raw
        }
        guard let sessionId = text("sessionId"), let userMessageId = text("userMessageId"),
              let assistantMessageId = text("assistantMessageId") else { return nil }
        self.init(sessionId: sessionId, userMessageId: userMessageId, assistantMessageId: assistantMessageId)
        parentId = text("parentId")
        active = value["active"]?.boolValue ?? true
        versions = value["versions"]?.boolValue ?? true
        attachments = value["attachments"]?.boolValue ?? true
        proposals = value["proposals"]?.intValue ?? 1
        thinkingMs = value["thinkingMs"]?.intValue
        model = text("model")
        reasoningEffort = text("reasoningEffort")
        updatedAt = text("updatedAt")
        title = text("title")
        icon = text("icon")
        // Only accept the authenticated attachment endpoint for this exact ID.
        if active, let image = value["generatedImage"], let id = image["id"]?.stringValue,
           !id.isEmpty, id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }),
           image["mimeType"]?.stringValue == "image/png",
           let path = image["dataUrl"]?.stringValue, path == "/api/attachments/\(id)/image" {
            generatedImage = GeneratedImageDto(id: id, dataUrl: path, modelLabel: image["modelLabel"]?.stringValue)
        }
    }
}

enum ChatStreamParser {
    /// 解析一行 SSE。`data: "文本"` 是正文增量，`data: {"activity":{...}}` 是过程事件，`data: {"done":{...}}` 是回答已保存，
    /// `[DONE]`、注释行、空行和读不懂的内容都返回 nil（与网页端一致，宁可忽略也不中断回答）。
    static func parseLine(_ line: String) -> ChatStreamEvent? {
        let trimmed = ApiText.trim(line)
        guard trimmed.hasPrefix("data:") else { return nil }
        let payload = ApiText.trim(String(trimmed.dropFirst("data:".count)))
        if payload.isEmpty || payload == "[DONE]" { return nil }

        guard let element = JSONValue.parse(payload) else { return nil }
        switch element {
        case .string(let text):
            return .delta(text: text)
        case .object(let fields):
            if fields["generatingImage"]?.boolValue == true { return .imageGenerating }
            if case .object? = fields["activity"], let activity = fields["activity"] { return .activity(payload: activity) }
            if case .object? = fields["done"], let raw = fields["done"], let done = ChatStreamDone(raw) { return .done(done) }
            return nil
        default:
            return nil
        }
    }
}

/// 把收到的字节切成行（按 `\n`，行尾的 `\r` 去掉）。在字节上切：一个汉字或表情可能被网络分成两块，
/// 而且 Swift 把 "\r\n" 当成一个字符，在字符串上找换行会漏。对应 Android 的 `source.readUtf8Line()`。
struct ChatStreamLineBuffer {
    private var pending = Data()

    /// 加进一块数据，返回凑齐了的行。
    mutating func append(_ chunk: Data) -> [String] {
        pending.append(chunk)
        var lines: [String] = []
        var start = pending.startIndex
        while let newline = pending[start...].firstIndex(of: 0x0A) {
            lines.append(Self.decode(pending[start..<newline]))
            start = pending.index(after: newline)
        }
        if start != pending.startIndex { pending = Data(pending[start...]) }
        return lines
    }

    /// 流结束：最后一行没有换行符也算一行。
    mutating func finish() -> String? {
        guard !pending.isEmpty else { return nil }
        defer { pending = Data() }
        return Self.decode(pending[...])
    }

    private static func decode(_ bytes: Data) -> String {
        var bytes = bytes
        if bytes.last == 0x0D { bytes = bytes.dropLast() }
        return String(decoding: bytes, as: UTF8.self)
    }
}
