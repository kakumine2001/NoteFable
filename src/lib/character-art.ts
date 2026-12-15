import type { CharacterId, CharacterState } from "./characters";

export const CHARACTER_PROP_VIEWBOX = "8 0 312 222";
export const CHARACTER_FAB_VIEWBOX = "5 0 296 222";
export const DARK_BODIES: readonly CharacterId[] = ["foldie", "loop", "piko", "orbit", "velo"];
// Loop periods and offsets in seconds. Outcomes use elapsed time without modulo.
export const CHARACTER_TIMING = {
  breath: 2.3,
  blink: 7.8,
  blinkStagger: 0.18,
  idleAccent: 5.6,
  thinking: 3.3,
  dots: 1.65,
  dotStagger: 0.19,
  searching: 2.5,
  reading: 2.9,
  writing: 1.62,
  writingStart: 0.44,
  drafting: 2.2,
  starStagger: 0.057,
  errorEnd: 1.04,
} as const;
export const STILL_SECONDS: Record<CharacterState, number> = {
  idle: 0,
  typing: 0.85,
  thinking: 0.38,
  searching: 0.5,
  reading: 1.2,
  responding: 0.82,
  drafting: 1.12,
  completed: 0.36,
  error: 0.52,
  hidden: 0,
};

// Local paths pivot at the nib, spine or lens centre (0, 0).
export const CHARACTER_ART = {
  palette: {
    light: { ink: "#0F172A", sky: "#408CE2", sun: "#FFE878", orange: "#E8612C", lens: "#B9E3FF", warm: "#FFEBC6" },
    dark: { ink: "#E1ECFF", sky: "#5BA3F5", sun: "#E0C258", orange: "#FF854F", lens: "#549FE3", warm: "#FFD8AB" },
    edge: "#0F172A",
    paper: "#FFFFFF",
    leaf: "#F7F6F2",
    wood: "#FFEBC6",
    shade: "#2A6FC0",
    shine: "#85C5FF",
  },
  pivot: { body: [120, 195], pencil: [0, 0], book: [0, 0], lens: [0, 0], note: [0, 0], star: [0, 0], bang: [0, 0] },
  // Offset from the shared prop anchors. The lens needs extra clearance above
  // Velo and Loop. Orbit has wide low wings but plenty of room beside the prow.
  anchors: {
    quill: { propOffset: { x: 0, y: 0 }, lens: 0, top: 0 },
    foldie: { propOffset: { x: 2, y: 0 }, lens: 3, top: 5 },
    piko: { propOffset: { x: -12, y: -4 }, lens: -4, top: -4 },
    velo: { propOffset: { x: 5, y: 0 }, lens: 9, top: 6 },
    sora: { propOffset: { x: 10, y: 1 }, lens: 2, top: 0 },
    loop: { propOffset: { x: 6, y: -3 }, lens: 11, top: 5 },
    orbit: { propOffset: { x: 16, y: 1 }, lens: -21, top: -29, fabOffset: { x: 24, y: -10 } },
  },
  // [path, fill token, stroke token, width, opacity]. Interior ink remains
  // dark on light paper. Dark mode adds a light outer keyline where needed.
  paths: {
    pencil: [
      ["M-17-110 Q-17-121-6-121 H6 Q17-121 17-110 V-36 L0 0 -17-36Z", "paper"],
      ["M-17-94 H17 V-36 L0 0 -17-36Z", "sky"],
      ["M6-94H16V-36L6-32Z", "shade"],
      ["M-9-86V-46", null, "shine", 5],
      ["M-17-36 Q-10-41-6-35 Q0-42 6-35 Q11-40 17-36 L0 0Z", "wood", "edge", 5],
      ["M-7-14Q0-18 7-14L0 0Z", "edge", "edge", 4],
      ["M-17-95H17M-17-104H17", null, "edge", 6],
      ["M-17-110 Q-17-121-6-121 H6 Q17-121 17-110 V-36 L0 0 -17-36Z", null, "edge", 8],
    ],
    lens: [
      ["M23 24L35 36", null, "ink", 12],
      ["M28 40Q24 36 30 30Q36 24 41 29L65 53Q73 61 66 68Q59 75 51 67Z", "sky", "ink", 8],
      ["M0-36A36 36 0 1 0 0 36A36 36 0 1 0 0-36Z", "lens", null, 0, 0.82],
      ["M0-36A36 36 0 1 0 0 36A36 36 0 1 0 0-36Z", null, "ink", 9],
      ["M-20 0Q-17-13-6-18", null, "paper", 8],
    ],
    signal: [
      ["M13-49Q29-46 38-34", null, "sky", 8],
      ["M17-65Q40-61 52-44", null, "sky", 8],
    ],
    book: [
      ["M-60-28Q-32-30 0-15Q30-31 60-28L68 36Q23 32 6 46H-6Q-27 35-68 36Z", "edge", "edge", 8],
      ["M0-23Q-23-40-54-39L-62 25Q-20 25 0 39Z", "leaf", "edge", 7.5],
      ["M0-23Q24-40 54-39L62 25Q20 25 0 39Z", "paper", "edge", 7.5],
      ["M-40-16Q-28-15-16-9M-42 1Q-32 1-23 6M16-9Q29-16 40-16", null, "edge", 6],
    ],
    mark: [["M16 11Q28 4 43 4", null, "sun", 13]],
    flap: [["M0-22Q18-25 43-53Q62-22 47 11Q30 17 0 39Z", "leaf", "edge", 7.5]],
    note: [
      ["M-41-51Q-41-59-31-59H13L43-30V50Q43 58 35 58H-33Q-41 58-41 50Z", "leaf", "edge", 8],
      ["M13-59V-37Q13-30 21-30H43Z", "warm", "edge", 7.5],
      ["M-23-15H20M-23 3H5", null, "edge", 7.5],
    ],
    edit: [["M-21 28H21", null, "sun", 15]],
    scribble: [["M0 0Q6-11 12-4T24-4T36-4T48-4T60-4", null, "sky", 8]],
    star: [["M0-26C5-8 8-5 25 0C8 5 5 8 0 26C-5 8-8 5-25 0C-8-5-5-8 0-26Z", "sun", "ink", 7.5]],
    bang: [
      ["M-12 11L-18-37Q-20-53 0-53Q20-53 18-37L12 11Q10 21 0 21Q-10 21-12 11ZM0 32A13 13 0 1 0 .01 32Z", "orange", "ink", 8],
    ],
    dots: [["M0-12A12 12 0 1 0 .01-12Z", "warm", "ink", 7.5]],
  },
} as const;

export type PropName = keyof typeof CHARACTER_ART.paths;
export function propPalette(dark: boolean) {
  const { light, dark: night, ...common } = CHARACTER_ART.palette;
  return { ...common, ...(dark ? night : light) };
}
export type PropColor = keyof ReturnType<typeof propPalette>;
export type PropPath = readonly [string, PropColor | null, (PropColor | null)?, number?, number?];
