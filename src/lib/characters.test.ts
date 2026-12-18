import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { postcardPose } from "@/components/paper-artist";
import { blendCharacterFrame, characterFrame } from "./character-motion";
import { CHARACTER_ART, propPalette } from "./character-art";
import { CharacterGraphic } from "@/components/character-avatar";
import { renderNativeCharactersKotlin } from "../../scripts/gen-native-characters";
import {
  CHARACTER_DEFINITIONS,
  CHARACTER_IDS,
  CHARACTER_STATES,
  DEFAULT_CHARACTER_ID,
  createSessionOutcomeStore,
  deriveTurnCharacterState,
  characterDwellMs,
  deriveRunningCharacterActivity,
  getCharacterDefinition,
  getCharacterStatePose,
  isCharacterId,
  resolveCharacterState,
  type CharacterTurnOutcome,
} from "./characters";

function srgbChannelLuminance(byte: number): number {
  const c = byte / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return 0.2126 * srgbChannelLuminance(r) + 0.7152 * srgbChannelLuminance(g) + 0.0722 * srgbChannelLuminance(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("AI character registry & production artwork", () => {
  it("defines the complete 7-character round-1 roster with D · Quill as the sole default", () => {
    expect(CHARACTER_IDS).toEqual(["quill", "foldie", "piko", "velo", "sora", "loop", "orbit"]);
    expect(DEFAULT_CHARACTER_ID).toBe("quill");
    expect(CHARACTER_DEFINITIONS.map((c) => c.id)).toEqual([...CHARACTER_IDS]);

    const defaults = CHARACTER_DEFINITIONS.filter((c) => c.isDefault);
    expect(defaults.map((c) => c.id)).toEqual(["quill"]);

    for (const id of CHARACTER_IDS) {
      expect(isCharacterId(id)).toBe(true);
      const def = getCharacterDefinition(id);
      expect(def.name.length).toBeGreaterThan(0);
      expect(def.bodyPaths.length).toBeGreaterThan(0);
      expect(def.eyes.length).toBeGreaterThanOrEqual(2);
      expect(def.accentPivot.x).toBeGreaterThan(0);
      expect(def.accentPivot.x).toBeLessThan(240);
      expect(def.accentPivot.y).toBeGreaterThan(0);
      expect(def.accentPivot.y).toBeLessThan(240);
      expect(def.motion.floatDurationMs).toBeGreaterThanOrEqual(3000);
      expect(def.motion.floatAmplitude).toBeGreaterThan(0);
      for (const layer of [...def.backAccentPaths, ...def.bodyPaths, ...def.frontAccentPaths]) {
        expect(layer.d).toMatch(/^M/);
      }
    }
    expect(isCharacterId("unknown")).toBe(false);
    expect(isCharacterId("")).toBe(false);
  });

  it("applies D · Quill's contrast fix so it reads clearly on cream #F7F6F2, white #FFFFFF, and dark ink #0F172A", () => {
    const quill = getCharacterDefinition("quill");
    const mainBodyFill = quill.bodyPaths[0]?.fill;
    const contourLayer = quill.bodyPaths.find((p) => p.stroke === "#0F172A");

    expect(mainBodyFill).toBeDefined();
    // Must not use cream #F7F6F2 or pure white #FFFFFF as its body fill.
    expect(mainBodyFill!.toUpperCase()).not.toBe("#F7F6F2");
    expect(mainBodyFill!.toUpperCase()).not.toBe("#FFFFFF");
    // Body luminance is noticeably deeper than cream #F7F6F2 while staying bright against #0F172A ink.
    expect(relativeLuminance("#F7F6F2") - relativeLuminance(mainBodyFill!)).toBeGreaterThan(0.2);
    expect(contrastRatio(mainBodyFill!, "#0F172A")).toBeGreaterThan(9);
    // Strengthened ink contour (up from 6.5) ensures crisp edge legibility on light backgrounds.
    expect(contourLayer).toBeDefined();
    expect(contourLayer!.strokeWidth).toBeGreaterThanOrEqual(8);
    // Eyes keep strong contrast against Quill's warm vellum body.
    for (const eye of quill.eyes) {
      expect(contrastRatio(mainBodyFill!, eye.fill)).toBeGreaterThan(9);
    }
  });

  it("supports nine visible states and hidden across all seven characters in poses and SVG rendering", () => {
    expect(CHARACTER_STATES).toEqual([
      "idle",
      "typing",
      "thinking",
      "searching",
      "reading",
      "responding",
      "drafting",
      "completed",
      "error",
      "hidden",
    ]);

    for (const id of CHARACTER_IDS) {
      const idlePose = getCharacterStatePose(id, "idle");
      const typingPose = getCharacterStatePose(id, "typing");
      const thinkingPose = getCharacterStatePose(id, "thinking");
      const respondingPose = getCharacterStatePose(id, "responding");
      const completedPose = getCharacterStatePose(id, "completed");
      const errorPose = getCharacterStatePose(id, "error");

      // Every active semantic state differs meaningfully from idle.
      expect(typingPose.gazeY).toBeGreaterThan(idlePose.gazeY);
      expect(thinkingPose.bodyTiltDeg).not.toBe(idlePose.bodyTiltDeg);
      expect(thinkingPose.gazeX).toBeGreaterThan(0);
      expect(respondingPose.bodyTiltDeg).not.toBe(idlePose.bodyTiltDeg);
      expect(completedPose.eyeScaleY).toBeLessThan(1);
      expect(errorPose.bodyOffsetY).toBeGreaterThan(0);

      for (const state of CHARACTER_STATES) {
        const pose = getCharacterStatePose(id, state);
        for (const value of Object.values(pose)) {
          expect(Number.isFinite(value)).toBe(true);
        }

        const heroSvg = renderToStaticMarkup(
          createElement(CharacterGraphic, { characterId: id, size: 64, state, hero: true, animated: true }),
        );
        expect(heroSvg).toContain(`data-character="${id}"`);
        expect(heroSvg).toContain(`data-state="${state}"`);
        expect(heroSvg).toContain(`data-animated="${state === "hidden" ? "false" : "true"}"`);
        expect(heroSvg).toContain('aria-hidden="true"');

        const compactSvg = renderToStaticMarkup(
          createElement(CharacterGraphic, { characterId: id, size: 20, state, hero: false, animated: false }),
        );
        expect(compactSvg).toContain(`data-character="${id}"`);
        expect(compactSvg).toContain('data-animated="false"');
      }
    }
  });

  it("keeps Android's generated Characters.kt in exact sync with src/lib/characters.ts", () => {
    const kotlinPath = path.resolve(
      import.meta.dirname,
      "../../mobile/android/app/src/main/java/com/kakumine/notefable/data/Characters.kt",
    );
    const actual = readFileSync(kotlinPath, "utf8").replace(/\r\n/g, "\n");
    expect(actual).toBe(renderNativeCharactersKotlin());
  });
});

describe("character semantic state machine", () => {
  it("enforces priority: hidden > error > responding > thinking > completed > typing > idle", () => {
    expect(resolveCharacterState({})).toBe("idle");
    expect(resolveCharacterState({ isTyping: true })).toBe("typing");
    expect(resolveCharacterState({ isTyping: true, isCompleted: true })).toBe("completed");
    expect(resolveCharacterState({ isTyping: true, isCompleted: true, isThinking: true })).toBe("thinking");
    expect(resolveCharacterState({ isTyping: true, isThinking: true, isResponding: true })).toBe("responding");
    // Error overrides responding, thinking, completed, and typing (e.g. 429 restored draft).
    expect(
      resolveCharacterState({
        isTyping: true,
        isCompleted: true,
        isThinking: true,
        isResponding: true,
        hasError: true,
      }),
    ).toBe("error");
    // Hidden short-circuits everything so background tabs/views stop animating.
    expect(
      resolveCharacterState({
        hidden: true,
        hasError: true,
        isResponding: true,
        isThinking: true,
        isTyping: true,
      }),
    ).toBe("hidden");
  });

  it("maps real turn lifecycle signals without lingering in thinking on stop/cancel", () => {
    // Idle -> Typing
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: false })).toBe("idle");
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: false, isTyping: true })).toBe("typing");

    // Sent, waiting for first token/image -> Thinking (overrides typing)
    expect(deriveTurnCharacterState({ isBusy: true, hasOutput: false, isTyping: true })).toBe("thinking");

    // Streaming tokens or proposals -> Responding (steady state regardless of how many chunks arrive)
    expect(deriveTurnCharacterState({ isBusy: true, hasOutput: true })).toBe("responding");

    // User clicks Stop -> immediately exits thinking/responding without lingering
    expect(deriveTurnCharacterState({ isBusy: true, isStopping: true, hasOutput: false })).toBe("idle");
    expect(deriveTurnCharacterState({ isBusy: true, isStopping: true, hasOutput: true, isTyping: true })).toBe("typing");

    // Stream finishes cleanly -> Completed confirmation, then back to Idle
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: true, outcome: "completed" })).toBe("completed");
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: true, outcome: null })).toBe("idle");

    // Request fails (e.g. 429 restores draft so isTyping is true) -> Error takes priority over Typing
    expect(deriveTurnCharacterState({ isBusy: false, hasOutput: false, outcome: "error", isTyping: true })).toBe("error");
  });

  it("scopes outcome timers per session so starting another chat never cancels or freezes an earlier chat's error cue", () => {
    vi.useFakeTimers();
    try {
      let outcomes: Record<string, CharacterTurnOutcome> = {};
      const store = createSessionOutcomeStore({
        onChange: (next) => {
          outcomes = next;
        },
      });

      // Chat A fails -> 1100ms error cue starts.
      store.flash("chat-a", "error");
      expect(outcomes).toEqual({ "chat-a": "error" });

      // 200ms later user switches to Chat B and sends (clearing Chat B's outcome).
      vi.advanceTimersByTime(200);
      store.flash("chat-b", null);
      expect(outcomes).toEqual({ "chat-a": "error" });

      // Returning to Chat A at 600ms still shows error.
      vi.advanceTimersByTime(400);
      expect(outcomes["chat-a"]).toBe("error");

      // At 1100ms total, Chat A's own timer expires even while Chat B is still waiting.
      vi.advanceTimersByTime(500);
      expect(outcomes["chat-a"]).toBeUndefined();
      expect(outcomes).toEqual({});

      // Migrating a new-session key preserves its running outcome timer.
      store.flash("__new__", "completed");
      vi.advanceTimersByTime(250);
      store.migrate("__new__", "chat-c");
      expect(outcomes).toEqual({ "chat-c": "completed" });
      vi.advanceTimersByTime(750);
      expect(outcomes).toEqual({});

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the last running tool even after text, and bypasses dwell on stop or outcome", () => {
    const web = { id:"1", kind:"web", status:"running" } as const;
    const read = { id:"2", kind:"tool", status:"running", name:"read_note" } as const;
    expect(deriveRunningCharacterActivity([web])).toBe("searching");
    expect(deriveRunningCharacterActivity([web, read, {...web,status:"done"}])).toBe("reading");
    expect(deriveRunningCharacterActivity([{...read,status:"done"}])).toBeNull();
    for (const name of ["propose_note_edit","propose_whiteboard_create","finish_page_draft"]) {
      const activityState = deriveRunningCharacterActivity([web, {...read, name}]);
      const input = { isBusy:true, hasOutput:true, activityState };
      expect(deriveTurnCharacterState(input)).toBe("drafting");
      expect(deriveTurnCharacterState({...input, isStopping:true})).toBe("idle");
      expect(deriveTurnCharacterState({...input, outcome:"error"})).toBe("error");
    }
    expect(characterDwellMs("thinking","reading",70)).toBe(250);
    expect(characterDwellMs("reading","responding",330)).toBe(0);
    for (const state of ["idle","typing","completed","error","hidden"] as const) {
      expect(characterDwellMs("reading", state, 20)).toBe(0);
      expect(characterDwellMs(state, "reading", 20)).toBe(0);
    }
  });

  it("starts on a complete reduced-motion postcard and blends body changes without moving the nib", () => {
    expect(postcardPose()).toMatchObject({u:0.681,hills:0,intro:0});
    expect(postcardPose(0)).toMatchObject({u:0.05,hills:0,intro:1});
    expect(postcardPose(8.6)).toMatchObject({hills:1,intro:0});
    const actor = getCharacterDefinition("loop");
    const from = characterFrame(actor,"reading",0.7);
    const to = characterFrame(actor,"responding",0.1);
    expect(blendCharacterFrame(from,to,0).pose).toEqual(from.pose);
    expect(blendCharacterFrame(from,to,70).parts).toBe(to.parts);
    expect(blendCharacterFrame(from,to,140)).toBe(to);
  });

  it("holds a distinct still frame for every state and lets both bursts finish once", () => {
    expect(Object.keys(CHARACTER_ART.paths)).toHaveLength(12);
    expect(propPalette(true).ink).toBe("#E1ECFF");
    for (const def of CHARACTER_DEFINITIONS) {
      const poses = CHARACTER_STATES.filter(state=>state!=="hidden").map(state=>JSON.stringify(getCharacterStatePose(def.id,state)));
      expect(new Set(poses).size).toBe(9);
      expect(characterFrame(def,"drafting").parts[0].x).toBe(240);
      expect(characterFrame(def,"completed").joy).toBe(1);
      expect(characterFrame(def,"responding").parts[0].length).toBeGreaterThan(20);
      for (const state of ["completed","error"] as const) {
        for (const seconds of [state==="completed"?1:1.1,4.9]) {
          const end = characterFrame(def,state,seconds);
          expect(end.parts.every(part=>part.opacity===0)).toBe(true);
          expect(Math.abs(end.pose.bodyOffsetY)).toBe(0);
          expect(end.joy).toBe(0);
        }
      }
    }
  });
});

it("gives resting fab, brand, chat and hero avatars a pencil without changing plain icon or active chat motions", () => {
  for (const characterId of CHARACTER_IDS) {
    const render = (layout: "fab" | "brand" | "chat" | "hero" | "icon", state: "idle" | "typing" = "idle", animated = false) =>
      renderToStaticMarkup(createElement(CharacterGraphic, { characterId, layout, state, animated }));
    expect(render("fab")).toContain('data-prop="pencil"');
    expect(render("brand")).toContain('data-prop="pencil"');
    expect(render("chat")).toContain('data-prop="pencil"');
    const heroIdle = render("hero", "idle", true);
    const heroTyping = render("hero", "typing", true);
    expect(heroIdle).toContain('data-prop="pencil"');
    expect(heroIdle).toContain('viewBox="12 10 272 229.5"');
    expect(heroTyping).not.toContain("data-prop=");
    expect(heroTyping).toContain('viewBox="12 10 272 229.5"');
    expect(renderToStaticMarkup(createElement(CharacterGraphic, { characterId, layout: "chat", restingPencil: false }))).not.toContain("data-prop=");
    expect(render("icon")).not.toContain("data-prop=");
    const def = getCharacterDefinition(characterId);
    for (const active of ["typing", "thinking", "searching", "reading", "responding", "drafting", "completed", "error"] as const) {
      expect(characterFrame(def, active, 0.5, false, true)).toEqual(characterFrame(def, active, 0.5, false, false));
    }
  }
});
