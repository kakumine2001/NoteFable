package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Curated project icon keys matching `src/lib/chat-project-meta.ts`. */
internal val PROJECT_ICON_KEYS = listOf(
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
)

/** Curated semantic color keys matching `src/lib/chat-project-meta.ts`. */
internal val PROJECT_COLOR_KEYS = listOf(
    "blue",
    "violet",
    "emerald",
    "amber",
    "rose",
    "cyan",
    "indigo",
    "slate",
)

internal data class ProjectColorTokens(
    val lightFg: Color,
    val lightBg: Color,
    val darkFg: Color,
    val darkBg: Color,
)

private val PROJECT_COLORS: Map<String, ProjectColorTokens> = mapOf(
    "blue" to ProjectColorTokens(Color(0xFF2563EB), Color(0x1F2563EB), Color(0xFF60A5FA), Color(0x2E3B82F6)),
    "violet" to ProjectColorTokens(Color(0xFF7C3AED), Color(0x1F7C3AED), Color(0xFFA78BFA), Color(0x2E8B5CF6)),
    "emerald" to ProjectColorTokens(Color(0xFF059669), Color(0x1F059669), Color(0xFF34D399), Color(0x2E10B981)),
    "amber" to ProjectColorTokens(Color(0xFFD97706), Color(0x24D97706), Color(0xFFFBBF24), Color(0x2EF59E0B)),
    "rose" to ProjectColorTokens(Color(0xFFE11D48), Color(0x1FE11D48), Color(0xFFFB7185), Color(0x2EF43F5E)),
    "cyan" to ProjectColorTokens(Color(0xFF0891B2), Color(0x1F0891B2), Color(0xFF22D3EE), Color(0x2E06B6D4)),
    "indigo" to ProjectColorTokens(Color(0xFF4F46E5), Color(0x1F4F46E5), Color(0xFF818CF8), Color(0x2E6366F1)),
    "slate" to ProjectColorTokens(Color(0xFF475569), Color(0x1F475569), Color(0xFFCBD5E1), Color(0x2994A3B8)),
)

internal fun projectIconPaths(key: String?): List<String> = when (key) {
    "notebook" -> Lucide.NotebookText
    "graduation-cap" -> Lucide.GraduationCap
    "dumbbell" -> Lucide.Dumbbell
    "flask" -> Lucide.FlaskConical
    "mail" -> Lucide.Mail
    "code" -> Lucide.Code2
    "lightbulb" -> Lucide.Lightbulb
    "globe" -> Lucide.Globe
    "pen" -> Lucide.PenLine
    "shapes" -> Lucide.Shapes
    "presentation" -> Lucide.Presentation
    else -> Lucide.Folder
}

internal fun projectColorTokens(key: String?): ProjectColorTokens =
    PROJECT_COLORS[key] ?: PROJECT_COLORS.getValue("blue")

@Composable
internal fun projectColorForeground(key: String?): Color {
    val tokens = projectColorTokens(key)
    return if (Sm.isDark) tokens.darkFg else tokens.lightFg
}

@Composable
internal fun projectColorBackground(key: String?): Color {
    val tokens = projectColorTokens(key)
    return if (Sm.isDark) tokens.darkBg else tokens.lightBg
}

internal enum class ProjectBadgeSize(val box: Dp, val corner: Dp, val icon: Dp) {
    Sm(26.dp, 8.dp, 14.dp),
    Md(38.dp, 11.dp, 19.dp),
    Lg(46.dp, 13.dp, 23.dp),
}

@Composable
internal fun ProjectBadge(
    icon: String?,
    color: String?,
    size: ProjectBadgeSize = ProjectBadgeSize.Sm,
    modifier: Modifier = Modifier,
) {
    val fg = projectColorForeground(color)
    val bg = projectColorBackground(color)
    Box(
        modifier
            .size(size.box)
            .clip(RoundedCornerShape(size.corner))
            .background(bg),
        contentAlignment = Alignment.Center,
    ) {
        LucideIcon(projectIconPaths(icon), size.icon, fg, strokeWidth = 2f)
    }
}
