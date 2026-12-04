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
    "orange",
    "green",
    "purple",
    "pink",
    "amber",
    "teal",
    "gray",
)

internal data class ProjectColorTokens(
    val lightFg: Color,
    val lightBg: Color,
    val darkFg: Color,
    val darkBg: Color,
)

private val PROJECT_COLORS: Map<String, ProjectColorTokens> = mapOf(
    "blue" to ProjectColorTokens(Color(0xFF2563EB), Color(0x1F2563EB), Color(0xFF60A5FA), Color(0x2E60A5FA)),
    "orange" to ProjectColorTokens(Color(0xFFEA580C), Color(0x1FEA580C), Color(0xFFFB923C), Color(0x2EFB923C)),
    "green" to ProjectColorTokens(Color(0xFF059669), Color(0x1F059669), Color(0xFF34D399), Color(0x2E34D399)),
    "purple" to ProjectColorTokens(Color(0xFF7C3AED), Color(0x1F7C3AED), Color(0xFFC084FC), Color(0x2EC084FC)),
    "pink" to ProjectColorTokens(Color(0xFFDB2777), Color(0x1FDB2777), Color(0xFFF472B6), Color(0x2EF472B6)),
    "amber" to ProjectColorTokens(Color(0xFFD97706), Color(0x21D97706), Color(0xFFFBBF24), Color(0x2EFBBF24)),
    "teal" to ProjectColorTokens(Color(0xFF0D9488), Color(0x1F0D9488), Color(0xFF2DD4BF), Color(0x2E2DD4BF)),
    "gray" to ProjectColorTokens(Color(0xFF52525B), Color(0x1C52525B), Color(0xFFA1A1AA), Color(0x2EA1A1AA)),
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
    Xs(22.dp, 6.dp, 12.dp),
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
