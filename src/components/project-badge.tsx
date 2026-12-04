"use client";

import {
  Code2,
  Dumbbell,
  FlaskConical,
  Folder,
  Globe,
  GraduationCap,
  Lightbulb,
  Mail,
  NotebookText,
  PenLine,
  Presentation,
  Shapes,
  type LucideIcon,
} from "lucide-react";
import {
  PROJECT_COLOR_PALETTE,
  resolveProjectColor,
  resolveProjectIcon,
  type ProjectColorKey,
  type ProjectIconKey,
} from "@/lib/chat-project-meta";

export const PROJECT_ICON_COMPONENTS: Record<ProjectIconKey, LucideIcon> = {
  folder: Folder,
  notebook: NotebookText,
  "graduation-cap": GraduationCap,
  dumbbell: Dumbbell,
  flask: FlaskConical,
  mail: Mail,
  code: Code2,
  lightbulb: Lightbulb,
  globe: Globe,
  pen: PenLine,
  shapes: Shapes,
  presentation: Presentation,
};

export function ProjectBadge({
  icon,
  color,
  size = "sm",
  className = "",
}: {
  icon?: string | null;
  color?: string | null;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}) {
  const iconKey = resolveProjectIcon(icon);
  const colorKey: ProjectColorKey = resolveProjectColor(color);
  const Icon = PROJECT_ICON_COMPONENTS[iconKey];
  const palette = PROJECT_COLOR_PALETTE[colorKey];
  const glyphSize = size === "lg" ? 21 : size === "md" ? 17 : size === "xs" ? 12 : 14.5;

  return (
    <span
      className={`project-badge is-${size} ${className}`.trim()}
      data-project-color={colorKey}
      style={{
        "--pb-light-fg": palette.lightFg,
        "--pb-light-bg": palette.lightBg,
        "--pb-dark-fg": palette.darkFg,
        "--pb-dark-bg": palette.darkBg,
      } as React.CSSProperties}
      aria-hidden="true"
    >
      <Icon size={glyphSize} strokeWidth={2} />
    </span>
  );
}
