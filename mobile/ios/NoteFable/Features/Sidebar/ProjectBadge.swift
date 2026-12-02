import SwiftUI

/// 精选项目图标键（与 `src/lib/chat-project-meta.ts` 和 Android `ProjectBadge.kt` 一致）。
let projectIconKeys: [String] = [
    "folder",
    "notebook",
    "graduation-cap",
    "dumbbell",
    "flask",
    "mail",
    "code",
    "lightbulb",
    "globe",
    "pen",
    "shapes",
    "presentation",
]

/// 精选项目语义色键（与 `src/lib/chat-project-meta.ts` 和 Android `ProjectBadge.kt` 一致）。
let projectColorKeys: [String] = [
    "blue",
    "violet",
    "emerald",
    "amber",
    "rose",
    "cyan",
    "indigo",
    "slate",
]

func projectIconPaths(_ key: String?) -> [String] {
    switch key {
    case "notebook": return Lucide.notebookText
    case "graduation-cap": return Lucide.graduationCap
    case "dumbbell": return Lucide.dumbbell
    case "flask": return Lucide.flaskConical
    case "mail": return Lucide.mail
    case "code": return Lucide.code2
    case "lightbulb": return Lucide.lightbulb
    case "globe": return Lucide.globe
    case "pen": return Lucide.penLine
    case "shapes": return Lucide.shapes
    case "presentation": return Lucide.presentation
    default: return Lucide.folder
    }
}

func projectColorForeground(_ key: String?) -> Color {
    switch key {
    case "violet": return Color(light: 0xFF7C3AED, dark: 0xFFA78BFA)
    case "emerald": return Color(light: 0xFF059669, dark: 0xFF34D399)
    case "amber": return Color(light: 0xFFD97706, dark: 0xFFFBBF24)
    case "rose": return Color(light: 0xFFE11D48, dark: 0xFFFB7185)
    case "cyan": return Color(light: 0xFF0891B2, dark: 0xFF22D3EE)
    case "indigo": return Color(light: 0xFF4F46E5, dark: 0xFF818CF8)
    case "slate": return Color(light: 0xFF475569, dark: 0xFFCBD5E1)
    default: return Color(light: 0xFF2563EB, dark: 0xFF60A5FA)
    }
}

func projectColorBackground(_ key: String?) -> Color {
    switch key {
    case "violet": return Color(light: 0x1F7C3AED, dark: 0x2E8B5CF6)
    case "emerald": return Color(light: 0x1F059669, dark: 0x2E10B981)
    case "amber": return Color(light: 0x24D97706, dark: 0x2EF59E0B)
    case "rose": return Color(light: 0x1FE11D48, dark: 0x2EF43F5E)
    case "cyan": return Color(light: 0x1F0891B2, dark: 0x2E06B6D4)
    case "indigo": return Color(light: 0x1F4F46E5, dark: 0x2E6366F1)
    case "slate": return Color(light: 0x1F475569, dark: 0x2994A3B8)
    default: return Color(light: 0x1F2563EB, dark: 0x2E3B82F6)
    }
}

enum ProjectBadgeSize {
    case sm
    case md
    case lg

    var box: CGFloat {
        switch self {
        case .sm: return 26
        case .md: return 38
        case .lg: return 46
        }
    }

    var corner: CGFloat {
        switch self {
        case .sm: return 8
        case .md: return 11
        case .lg: return 13
        }
    }

    var icon: CGFloat {
        switch self {
        case .sm: return 14
        case .md: return 19
        case .lg: return 23
        }
    }
}

struct ProjectBadge: View {
    let icon: String?
    let color: String?
    var size: ProjectBadgeSize = .sm

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size.corner, style: .continuous)
                .fill(projectColorBackground(color))
            LucideIcon(projectIconPaths(icon), size: size.icon, strokeWidth: 2, color: projectColorForeground(color))
        }
        .frame(width: size.box, height: size.box)
    }
}
