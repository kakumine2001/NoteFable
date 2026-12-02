// 紹介ページのヒーロー3行と <title> は表示言語に関わらず常に英語で固定する。
export const LANDING_HERO = {
  eyebrow: "AI chat · Notes · Whiteboards · Slides",
  headlineLead: "Ask it.",
  headlineMark: "Keep it.",
  headlineTail: "Find it again.",
  lede: "A personal AI studio where conversations turn into lasting notes, infinite whiteboards and slide decks — and AI helps you write, draw and present in one Workspace.",
} as const;

export function landingTitle() {
  return `NoteFable — ${LANDING_HERO.headlineLead} ${LANDING_HERO.headlineMark} ${LANDING_HERO.headlineTail}`;
}
