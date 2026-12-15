import { EDITOR_CASES } from "./editor";
import type { EvalCase } from "../harness/types";
import { LOOP_CASES } from "./loop";
import { NOTE_CASES } from "./notes";
import { SAFETY_CASES } from "./safety";
import { SLIDES_CASES } from "./slides";
import { WHITEBOARD_CASES } from "./whiteboard";

// 全ゴールデン評価ケースの一覧。ID の重複をロード時に検出する。
export const GOLDEN_CASES: readonly EvalCase[] = [
  ...NOTE_CASES,
  ...WHITEBOARD_CASES,
  ...SLIDES_CASES,
  ...SAFETY_CASES,
  ...LOOP_CASES,
  ...EDITOR_CASES,
];

const seen = new Set<string>();
for (const evalCase of GOLDEN_CASES) {
  if (seen.has(evalCase.id)) {
    throw new Error(`Duplicate eval case id: "${evalCase.id}"`);
  }
  seen.add(evalCase.id);
}
