import SwiftUI
import UIKit

/// 查找框里的计数（"3/12"；没找到时 "No results"，窄的时候 "0/0"）：13pt 等宽数字、次要墨色、不折行。
/// 聊天内查找（`ChatFindBar`）和页面内查找（`NotePageFindBar`）共用；放不放得下由 `FindFieldFit` 按检索框的宽决定
/// （320pt 窗口里 "4999/5000" 这样的长计数先收窄框两头的留白，还不够再缩到 12 或 11pt，照样完整显示）。
struct NFFindCount: View {
    /// `ChatFindState.position` / `NotePageFind.position`：非空（输入了词）时才放这个视图；nil 是没找到。
    let position: String?
    let fit: FindFieldFit
    let ink: Color

    var body: some View {
        let full = NFFindCount.fullText(position)
        Text(fit.showsFull ? full : NFFindCount.shortText(position))
            .font(.nf(CGFloat(fit.countSize)))
            .monospacedDigit()
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize()
            .accessibilityLabel(full)
    }

    static func fullText(_ position: String?) -> String { position ?? L("find_no_results") }
    static func shortText(_ position: String?) -> String { position ?? "0/0" }

    private static let fonts: [Double: UIFont] = Dictionary(uniqueKeysWithValues: FindFieldFit.countSizes.map {
        ($0, UIFont.monospacedDigitSystemFont(ofSize: CGFloat($0), weight: .regular))
    })

    /// `text` 在字号 `size` 的等宽数字系统字体里有多宽（向上取整再加 1，和 SwiftUI 量的差一点也放得下）。
    static func width(_ text: String, size: Double) -> Double {
        guard !text.isEmpty else { return 0 }
        let font = fonts[size] ?? UIFont.monospacedDigitSystemFont(ofSize: CGFloat(size), weight: .regular)
        return Double(ceil((text as NSString).size(withAttributes: [.font: font]).width)) + 1
    }

    /// 宽 `fieldWidth` 的检索框里，计数 `position`（"" 是还没输入、不显示）和搜索图标怎么摆、计数用多大的字。
    static func fit(fieldWidth: CGFloat, position: String?) -> FindFieldFit {
        let shown = position != ""
        return FindFieldFit.resolve(fieldWidth: Double(fieldWidth)) { full, size in
            guard shown else { return 0 }
            return width(full ? fullText(position) : shortText(position), size: size)
        }
    }
}
