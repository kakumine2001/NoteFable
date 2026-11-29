import SwiftUI

/// 设置 → 通用里的"外观"一行（网页 ThemeSettings + settings-dialog.css 的 .settings-theme-row / .settings-theme-group，手机尺寸；
/// Android 的 ThemeSettings）：行最小高 56、内边距 10×16，左边"外观"16/500，右边是三选一的分段（跟随系统 / 浅色 / 深色）。
/// 一行放不下时分段换到标题下面（网页 flex-wrap，行距 10、列距 16）。
/// 分段：内边距 2、间距 2、圆角 8、1px 细线（--notion-border）、灰底（--notion-sidebar）；每项最小高 32、左右 10.4、圆角 6、
/// 图标 14 + 间距 5.6 + 13/500 灰字；选中的是 --notion-surface 底、墨色字、0 1px 2px rgba(0,0,0,.08) 的阴影加 1px 细环。
/// 选了就存，只存在这台设备上（`app.appTheme`），不随账号同步；整个 App（含打开着的网页编辑器）马上跟着换。
struct ThemeSettingsRowView: View {
    @Environment(AppEnvironment.self) private var app
    @Environment(\.nfChromePath) private var chromePath

    init() {}

    var body: some View {
        let selected = app.appTheme.preference
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                title
                Spacer(minLength: 0)
                group(selected)
            }
            VStack(alignment: .leading, spacing: 10) {
                title
                group(selected)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 56)
    }

    private var title: some View {
        Text(L("appearance"))
            .font(.nf(16, weight: 500))
            .foregroundStyle(Sm.text)
            .lineLimit(1)
            .fixedSize()
    }

    private func group(_ selected: ThemePreference) -> some View {
        let store = app.appTheme
        let trackFill = chromePath == .solid ? Sm.sidebar : Sm.hover
        let shape = Capsule()
        let nativeThumb = Color(light: 0xD8FFFFFF, dark: 0x29FFFFFF)
        return NFSegmentedControl(
            items: Array(ThemePreference.allCases),
            selection: selected,
            spacing: 2,
            padding: 3,
            thumbShape: shape,
            pressCornerRadius: 16,
            pressScale: 0.97,
            onSelect: { option in
                _ = store.save(option)
            }
        ) { _, _ in
            if chromePath == .native {
                shape.fill(nativeThumb)
            } else {
                shape.fill(Sm.surface)
                    .shadow(color: Color(argb: 0x14000000), radius: 1, x: 0, y: 1)
                    .overlay {
                        shape.stroke(Sm.border, lineWidth: 1)
                            .padding(-0.5)
                    }
            }
        } label: { option, isSelected in
            ThemeOptionLabel(option: option, selected: isSelected)
        }
        .background(trackFill, in: shape)
        .overlay {
            if chromePath == .solid {
                shape.strokeBorder(Sm.border, lineWidth: 1)
            }
        }
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("appearance"))
    }
}

/// 分段里的一项（网页 .settings-theme-option，role="radio"）。
private struct ThemeOptionLabel: View {
    let option: ThemePreference
    let selected: Bool

    /// 网页 THEME_OPTIONS 的图标：Monitor / Sun / Moon。
    private var icon: [String] {
        switch option {
        case .system: return Lucide.monitor
        case .light: return Lucide.sun
        case .dark: return Lucide.moon
        }
    }

    var body: some View {
        let ink = selected ? Sm.ink : Sm.muted
        HStack(spacing: 5.6) {
            LucideIcon(icon, size: 14, color: ink)
            Text(L(option.labelKey))
                .font(.nf(13, weight: selected ? 600 : 500))
                .foregroundStyle(ink)
                .lineLimit(1)
        }
        .padding(.horizontal, 11)
        .frame(minHeight: 32)
    }
}
