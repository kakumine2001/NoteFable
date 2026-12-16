// Curated project icons, semantic color keys, and limits shared across Web, API, Android and iOS.

import { NOTE_IMAGE_EXTENSIONS } from "@/lib/note-file-keys";

export const MAX_PROJECT_DESCRIPTION = 200;
export const MAX_PROJECT_FILES = 10;
export const MAX_PROJECT_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_PROJECT_FILE_TEXT_CHARS = 60_000;

export const PROJECT_ICON_KEYS = [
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
] as const;

export type ProjectIconKey = (typeof PROJECT_ICON_KEYS)[number];
export const DEFAULT_PROJECT_ICON: ProjectIconKey = "folder";

const PROJECT_ICON_SET = new Set<string>(PROJECT_ICON_KEYS);

export function isProjectIconKey(value: unknown): value is ProjectIconKey {
  return typeof value === "string" && PROJECT_ICON_SET.has(value);
}

export function resolveProjectIcon(value: string | null | undefined): ProjectIconKey {
  return isProjectIconKey(value) ? value : DEFAULT_PROJECT_ICON;
}

export const PROJECT_COLOR_KEYS = [
  "blue",
  "orange",
  "green",
  "purple",
  "pink",
  "amber",
  "teal",
  "gray",
] as const;

export type ProjectColorKey = (typeof PROJECT_COLOR_KEYS)[number];
export const DEFAULT_PROJECT_COLOR: ProjectColorKey = "blue";

const PROJECT_COLOR_SET = new Set<string>(PROJECT_COLOR_KEYS);

export function isProjectColorKey(value: unknown): value is ProjectColorKey {
  return typeof value === "string" && PROJECT_COLOR_SET.has(value);
}

export function resolveProjectColor(value: string | null | undefined): ProjectColorKey {
  return isProjectColorKey(value) ? value : DEFAULT_PROJECT_COLOR;
}

export type ProjectColorTokens = {
  lightFg: string;
  lightBg: string;
  darkFg: string;
  darkBg: string;
};

export const PROJECT_COLOR_PALETTE: Record<ProjectColorKey, ProjectColorTokens> = {
  blue: { lightFg: "#2563EB", lightBg: "rgba(37, 99, 235, 0.12)", darkFg: "#60A5FA", darkBg: "rgba(96, 165, 250, 0.18)" },
  orange: { lightFg: "#EA580C", lightBg: "rgba(234, 88, 12, 0.12)", darkFg: "#FB923C", darkBg: "rgba(251, 146, 60, 0.18)" },
  green: { lightFg: "#059669", lightBg: "rgba(5, 150, 105, 0.12)", darkFg: "#34D399", darkBg: "rgba(52, 211, 153, 0.18)" },
  purple: { lightFg: "#7C3AED", lightBg: "rgba(124, 58, 237, 0.12)", darkFg: "#C084FC", darkBg: "rgba(192, 132, 252, 0.18)" },
  pink: { lightFg: "#DB2777", lightBg: "rgba(219, 39, 119, 0.12)", darkFg: "#F472B6", darkBg: "rgba(244, 114, 182, 0.18)" },
  amber: { lightFg: "#D97706", lightBg: "rgba(217, 119, 6, 0.13)", darkFg: "#FBBF24", darkBg: "rgba(251, 191, 36, 0.18)" },
  teal: { lightFg: "#0D9488", lightBg: "rgba(13, 148, 136, 0.12)", darkFg: "#2DD4BF", darkBg: "rgba(45, 212, 191, 0.18)" },
  gray: { lightFg: "#52525B", lightBg: "rgba(82, 82, 91, 0.11)", darkFg: "#A1A1AA", darkBg: "rgba(161, 161, 170, 0.18)" },
};

// Text-like extensions accepted as project knowledge files (in addition to PDF and images).
export const PROJECT_TEXT_EXTENSIONS = [
  "txt", "md", "markdown", "json", "csv", "tsv", "xml", "yaml", "yml",
  "html", "htm", "css", "js", "jsx", "ts", "tsx", "py", "go", "rs",
  "java", "kt", "swift", "c", "cpp", "h", "hpp", "rb", "php", "sql", "sh", "toml", "ini", "log",
] as const;

export const PROJECT_FILE_ACCEPT = [
  ".pdf",
  ...PROJECT_TEXT_EXTENSIONS.map((ext) => "." + ext),
  ...Object.keys(NOTE_IMAGE_EXTENSIONS),
].join(",");
