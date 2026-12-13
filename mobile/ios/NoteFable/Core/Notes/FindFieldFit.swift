import Foundation

/// 查找框（聊天内查找、页面内查找）窄的时候怎么摆（网页 .find-count 的容器查询，Android `NotePageFindBar` 同一套）：
/// 输入框至少留 `minInput`，看得清正在改的词；放不下 "No results" 这样的长文案时只显示 "0/0"（读屏仍念完整的文案）；
/// 连这样都放不下就去掉行首的搜索图标。"4999/5000" 这样的长计数本身就是简短的写法，照常完整显示：
/// 去掉图标后输入框还不到 `minInput`（320pt 的窗口里四位数的计数）时，先把框两头的留白从 14 收到 10，
/// 再把计数的字号从 13 缩到 12、11，数字一个不少。
struct FindFieldFit: Equatable, Sendable {
    let showsIcon: Bool
    let showsFull: Bool
    /// 计数的字号（pt）。
    let countSize: Double
    /// 框两头用窄的留白（`compactInset`）。
    let compact: Bool

    static let minInput: Double = 56
    /// 检索框一头的内边距：平常 14，放不下时 10（圆头的半径是 22，字离边还有空）。
    static let inset: Double = 14
    static let compactInset: Double = 10
    static let iconWidth: Double = 17
    static let spacing: Double = 8
    /// 计数平常的字号，和放不下时依次试的更小字号（11 是系统的最小正文字号，还看得清）。
    static let countSizes: [Double] = [13, 12, 11]

    static let full = FindFieldFit(showsIcon: true, showsFull: true)

    init(showsIcon: Bool, showsFull: Bool, countSize: Double = 13, compact: Bool = false) {
        self.showsIcon = showsIcon
        self.showsFull = showsFull
        self.countSize = countSize
        self.compact = compact
    }

    /// 检索框一头的内边距。
    var edgeInset: Double { compact ? Self.compactInset : Self.inset }

    /// `fieldWidth`：整个检索框的宽（还没量出来时是 0，照常全显示）。
    /// `countWidth(full, size)`：完整（`full`）或简短的计数文字在字号 `size` 时有多宽（还没输入、不显示计数时是 0）。
    /// `sizes`：可以用的计数字号，从大到小（默认 `countSizes`）；`allowsCompact` 为 false 时两头的留白不收窄。
    /// （`sizes: [13], allowsCompact: false` 就是 #392 时的规则，截图场景 chat-find-narrow 拿它对照。）
    static func resolve(
        fieldWidth: Double,
        sizes: [Double] = countSizes,
        allowsCompact: Bool = true,
        countWidth: (_ full: Bool, _ size: Double) -> Double
    ) -> FindFieldFit {
        guard fieldWidth > 0, let normal = sizes.first else { return .full }
        // 先保住完整的文案和图标，再换成简短的计数，再去掉图标；然后收窄两头的留白，最后才缩小计数的字号。
        var tries: [FindFieldFit] = [
            FindFieldFit(showsIcon: true, showsFull: true, countSize: normal),
            FindFieldFit(showsIcon: true, showsFull: false, countSize: normal),
            FindFieldFit(showsIcon: false, showsFull: false, countSize: normal),
        ]
        if allowsCompact {
            tries += sizes.map { FindFieldFit(showsIcon: false, showsFull: false, countSize: $0, compact: true) }
        }
        // 哪样都不够 56 时（比 320pt 的窗口还窄）取输入框最宽的那样；一样宽取前面的（不显示计数时字号不缩）。
        var best = tries[0]
        var bestInput = -Double.infinity
        for fit in tries {
            let input = inputWidth(fieldWidth: fieldWidth, fit: fit, countWidth: countWidth(fit.showsFull, fit.countSize))
            if input >= minInput { return fit }
            if input > bestInput {
                best = fit
                bestInput = input
            }
        }
        return best
    }

    /// 按 `fit` 摆的时候输入框剩多宽（`countWidth` 是这时显示的计数的宽，不显示计数时是 0）。
    static func inputWidth(fieldWidth: Double, fit: FindFieldFit, countWidth: Double) -> Double {
        var left = fieldWidth - 2 * fit.edgeInset
        if fit.showsIcon { left -= iconWidth + spacing }
        if countWidth > 0 { left -= countWidth + spacing }
        return left
    }
}
