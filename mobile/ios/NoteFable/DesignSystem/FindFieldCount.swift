import SwiftUI
import UIKit

/// 查找框里的计数（"3/12"；没找到时 "No results"，窄的时候 "0/0"）：13pt 等宽数字、次要墨色、不折行。
/// 聊天内查找（`ChatFindBar`）和页面内查找（`NotePageFindBar`）共用；放不放得下由 `FindFieldFit` 按检索框的宽决定。
struct NFFindCount: View {
    /// `ChatFindState.position` / `NotePageFind.position`：非空（输入了词）时才放这个视图；nil 是没找到。
    let position: String?
    let showsFull: Bool
    let ink: Color

    var body: some View {
        let full = NFFindCount.fullText(position)
        Text(showsFull ? full : NFFindCount.shortText(position))
            .font(.nf(13))
            .monospacedDigit()
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize()
            .accessibilityLabel(full)
    }

    static func fullText(_ position: String?) -> String { position ?? L("find_no_results") }
    static func shortText(_ position: String?) -> String { position ?? "0/0" }

    private static let font = UIFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular)

    private static func width(_ text: String) -> Double {
        guard !text.isEmpty else { return 0 }
        return Double(ceil((text as NSString).size(withAttributes: [.font: font]).width)) + 1
    }

    /// 宽 `fieldWidth` 的检索框里，计数 `position`（"" 是还没输入、不显示）和搜索图标怎么摆。
    static func fit(fieldWidth: CGFloat, position: String?) -> FindFieldFit {
        let shown = position != ""
        return FindFieldFit.resolve(
            fieldWidth: Double(fieldWidth),
            fullWidth: shown ? width(fullText(position)) : 0,
            shortWidth: shown ? width(shortText(position)) : 0
        )
    }
}
