import Foundation

/// 回答正文里的 Markdown 图片（`![alt](url)`）哪些可以直接读。其余的不读，画成链接，点了才在外面打开：
/// 图片一显示就会去读地址，模型可能被提示注入骗着把私有内容塞进图片地址发到外面；本站别的接口（登录、搜索等）
/// 也会带着身份被读一次。
/// 规则同网页 `isAllowedAnswerImageUrl`（src/lib/answer-image-guard.ts，服务端和网页渲染器共用）：只认本站回答里会出现的、
/// 只读的图片接口的相对路径——附件图片、提案的缩略图、笔记的文件。改规则时三处一起改。
enum AnswerImagePolicy {
    /// 和网页的式子一一对应。ICU 的 `$` 也认末尾换行前的位置，所以用 `\z`；`\d` 会认别的文字的数字，所以写 `[0-9]`。
    private static let allowed = [
        ChatRegex(#"^/api/attachments/[A-Za-z0-9_-]{1,64}/image\z"#),
        ChatRegex(#"^/api/proposals/[A-Za-z0-9_-]{1,64}/image\?change=[0-9]{1,4}&side=(?:before|after)\z"#),
        ChatRegex(#"^/api/pages/files\?key=note-files%2F[a-z0-9]{1,64}%2F[0-9a-f-]{36}\.[a-z0-9]{1,5}(?:&name=[A-Za-z0-9%._~!*'-]{0,600})?\z"#),
    ]

    /// 式子都能编译（单元测试检查；编译失败时 `ChatRegex` 什么都不匹配，图片一律画成链接）。
    static var isValid: Bool { allowed.allSatisfy(\.isValid) }

    static func isAllowed(_ source: String) -> Bool {
        !source.contains("..") && !source.contains("\\") && allowed.contains { $0.test(source) }
    }
}
