// スライドの主題 ID 一覧（ai-wizard.ts が themes.ts → model.ts を初期バンドルへ引き込まないように分離）。
export const SLIDE_THEME_IDS = [
  "simple",
  "editorial",
  "geometric",
  "grotesk",
  "bookish",
  "friendly",
  "tech",
  "classic",
] as const;

export type SlideThemeId = (typeof SLIDE_THEME_IDS)[number];

export function isSlideThemeId(value: unknown): value is SlideThemeId {
  return typeof value === "string" && (SLIDE_THEME_IDS as readonly string[]).includes(value);
}
