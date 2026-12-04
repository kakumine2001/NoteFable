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
    "orange",
    "green",
    "purple",
    "pink",
    "amber",
    "teal",
    "gray",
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
    case "orange": return Color(light: 0xFFEA580C, dark: 0xFFFB923C)
    case "green": return Color(light: 0xFF059669, dark: 0xFF34D399)
    case "purple": return Color(light: 0xFF7C3AED, dark: 0xFFC084FC)
    case "pink": return Color(light: 0xFFDB2777, dark: 0xFFF472B6)
    case "amber": return Color(light: 0xFFD97706, dark: 0xFFFBBF24)
    case "teal": return Color(light: 0xFF0D9488, dark: 0xFF2DD4BF)
    case "gray": return Color(light: 0xFF52525B, dark: 0xFFA1A1AA)
    default: return Color(light: 0xFF2563EB, dark: 0xFF60A5FA)
    }
}

func projectColorBackground(_ key: String?) -> Color {
    switch key {
    case "orange": return Color(light: 0x1FEA580C, dark: 0x2EFB923C)
    case "green": return Color(light: 0x1F059669, dark: 0x2E34D399)
    case "purple": return Color(light: 0x1F7C3AED, dark: 0x2EC084FC)
    case "pink": return Color(light: 0x1FDB2777, dark: 0x2EF472B6)
    case "amber": return Color(light: 0x21D97706, dark: 0x2EFBBF24)
    case "teal": return Color(light: 0x1F0D9488, dark: 0x2E2DD4BF)
    case "gray": return Color(light: 0x1C52525B, dark: 0x2EA1A1AA)
    default: return Color(light: 0x1F2563EB, dark: 0x2E60A5FA)
    }
}

enum ProjectBadgeSize {
    case xs
    case sm
    case md
    case lg

    var box: CGFloat {
        switch self {
        case .xs: return 22
        case .sm: return 26
        case .md: return 38
        case .lg: return 46
        }
    }

    var corner: CGFloat {
        switch self {
        case .xs: return 6
        case .sm: return 8
        case .md: return 11
        case .lg: return 13
        }
    }

    var icon: CGFloat {
        switch self {
        case .xs: return 12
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
