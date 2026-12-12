import Foundation

/// 查找框（聊天内查找、页面内查找）窄的时候怎么摆（网页 .find-count 的容器查询，Android `NotePageFindBar` 同一套）：
/// 输入框至少留 `minInput`，看得清正在改的词；放不下 "No results" 这样的长文案时只显示 "0/0"（读屏仍念完整的文案）；
/// 连这样都放不下就去掉行首的搜索图标。"4999/5000" 这样的长计数本身就是简短的写法，照常完整显示。
struct FindFieldFit: Equatable, Sendable {
    let showsIcon: Bool
    let showsFull: Bool

    static let minInput: Double = 56
    /// 检索框左右的内边距（14 + 14）。
    static let horizontalPadding: Double = 28
    static let iconWidth: Double = 17
    static let spacing: Double = 8

    static let full = FindFieldFit(showsIcon: true, showsFull: true)

    /// `fieldWidth`：整个检索框的宽（还没量出来时是 0，照常全显示）。
    /// `fullWidth` / `shortWidth`：完整和简短的计数文字有多宽（还没输入、不显示计数时是 0）。
    static func resolve(fieldWidth: Double, fullWidth: Double, shortWidth: Double) -> FindFieldFit {
        guard fieldWidth > 0 else { return .full }
        let content = fieldWidth - horizontalPadding
        func room(icon: Bool, count: Double) -> Double {
            var left = content
            if icon { left -= iconWidth + spacing }
            if count > 0 { left -= count + spacing }
            return left
        }
        if room(icon: true, count: fullWidth) >= minInput { return .full }
        if room(icon: true, count: shortWidth) >= minInput { return FindFieldFit(showsIcon: true, showsFull: false) }
        return FindFieldFit(showsIcon: false, showsFull: false)
    }
}
