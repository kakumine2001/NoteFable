import {
  CHARACTER_ART,
  CHARACTER_TIMING as CharacterTiming,
  STILL_SECONDS,
  type PropName,
  type PropColor,
} from "./character-art";
import type { CharacterDefinition, CharacterState, CharacterStatePose } from "./characters";

export type PropTransform = { x: number; y: number; angle: number; sx: number; sy: number };
export type PropPart = PropTransform & { name: PropName; opacity: number; length?: number; color?: PropColor };
export type CharacterFrame = {
  pose: CharacterStatePose;
  bodyX: number;
  scaleY: number;
  joy: number;
  offset: PropTransform;
  pivotY: number;
  parts: PropPart[];
};

const roster = Object.keys(CHARACTER_ART.anchors);
const tau = Math.PI * 2,
  { sin, cos } = Math;
function ease(n: number) {
  n = Math.min(1, Math.max(0, n));
  return n * n * (3 - 2 * n);
}
const ramp = (p: number, a: number, b: number) => ease((p - a) / (b - a));
const bell = (p: number, mid: number, w: number) => 1 - ease(Math.abs(p - mid) / w);
// Quadratic arc length at the current nib position. The first wave starts
// four units below the other endpoints. Each later wave is a reflection.
function inkLength(i: number, k: number) {
  const primitive = (z: number) => 0.5 * (z * Math.hypot(12, z) + 144 * Math.asinh(z / 12));
  const segment = (start: number, delta: number, t: number) =>
    (primitive(start + delta * t) - primitive(start)) / delta;
  return i === 0 ? segment(-22, 36, k) : segment(-22, 36, 1) + (i - 1) * segment(-14, 28, 1) + segment(-14, 28, k);
}

// An omitted clock selects the representative reduced-motion frame. Prop parts
// following a book, note or lens are relative to that first part, in paint order.
export function characterFrame(
  c: CharacterDefinition,
  s: CharacterState,
  seconds?: number,
  fab = false,
  restingPencil = false,
): CharacterFrame {
  const still = seconds === undefined;
  const t = still ? STILL_SECONDS[s] : seconds + (s === "responding" ? CharacterTiming.writingStart : 0);
  const m = c.motion,
    a = CHARACTER_ART.anchors[c.id],
    high = c.id === "loop";
  const parts: PropPart[] = [];
  const add = (
    name: PropName,
    x: number,
    y: number,
    angle = 0,
    sx = 1,
    sy = sx,
    opacity = 1,
    length?: number,
    color?: PropColor,
  ) => {
    parts.push({ name, x, y, angle, sx, sy, opacity, length, color });
  };
  const trace = (name: PropName, length: number, fade: number, x = 0, y = 0) =>
    add(name, x, y, 0, 1, 1, fade * Math.min(1, length / 5.5), length);
  let x = 0,
    y = 0,
    angle = 0,
    sx = 1,
    sy = 1,
    accent = 0,
    dx = 0,
    dy = 0,
    lid = 1,
    joy = 0;
  const breath = sin((t * tau) / CharacterTiming.breath);
  const blink = (t + roster.indexOf(c.id) * CharacterTiming.blinkStagger) % CharacterTiming.blink;
  if (!still && s !== "completed" && s !== "error" && s !== "hidden")
    lid = 1 - 0.9 * Math.max(...[2.63, 5.83, 6.1].map((b) => bell(blink, b, 0.105)));
  switch (s) {
    case "hidden":
      break;
    case "idle": {
      const f = 0.5 - 0.5 * cos((t * tau * 1000) / m.floatDurationMs),
        u = t % CharacterTiming.idleAccent;
      if (fab) {
        // Keep the pencil in hand between strokes. Hover uses the full writing pose.
        const tilt = still ? 0 : bell(u, 1.1, 0.38) - 0.4 * bell(u, 1.55, 0.27);
        add("pencil", 200 + 4 * tilt, 206 - 5 * f, 30 - 8 * tilt, 1.1);
        dx = 2 * tilt;
        dy = 3 * tilt;
      } else if (restingPencil) {
        const tilt = still ? 0 : bell(u, 1.1, 0.38) - 0.4 * bell(u, 1.55, 0.27);
        add("pencil", 190 + 3.3 * tilt, 191 - 4.1 * f, 30 - 8 * tilt, 0.9);
      }
      y = -m.floatAmplitude * f;
      angle = m.idleBodyTiltDeg * f;
      accent = m.idleAccentDeg * (bell(u, 1.1, 0.21) - 0.36 * bell(u, 1.42, 0.19) + 0.3 * bell(u, 1.67, 0.15));
      break;
    }
    case "typing":
      y = 2 + breath * 2.7;
      angle = m.typingTiltDeg * 2.45 + breath * 1.25;
      accent = -m.typingAccentDeg * (1.3 + 0.55 * breath);
      dx = 2;
      dy = m.typingGazeY;
      lid *= 0.93;
      break;
    case "thinking": {
      const rock = cos((t * tau) / CharacterTiming.thinking),
        look = Math.tanh(rock * 2);
      y = -3 - 2.7 * sin((t * tau) / CharacterTiming.thinking);
      angle = m.thinkingTiltDeg * 1.7 * rock;
      accent = m.thinkingAccentDeg * (0.4 + 0.65 * rock);
      dx = m.thinkingGazeX * look;
      dy = -5.2 + 1.5 * rock;
      for (let i = 0; i < 3; i++) {
        const k = sin(((t - i * CharacterTiming.dotStagger) * tau) / CharacterTiming.dots),
          z = [0.72, 0.95, 1.15][i] * (1 + k * 0.09);
        add("dots", 223 + i * 34, 85 - i * 22 - k * 7, 0, z, z, 1, undefined, i === 2 ? "sun" : "warm");
      }
      break;
    }
    case "searching": {
      const w = (t * tau) / CharacterTiming.searching,
        scan = sin(w);
      y = -1 - 4 * cos(w);
      angle = 1 + 4 * scan;
      accent = m.thinkingAccentDeg * (0.4 + 0.52 * scan);
      dx = 3 + 5 * scan;
      dy = -3 + 5 * cos(w * 2);
      add("lens", 252 + 8 * scan + a.lens, 112 + 17 * cos(w * 2), 10 + 15 * scan);
      const pulse = 1 + 0.07 * sin(2 * w);
      add("signal", 0, 0, 0, pulse, pulse, 0.62 + 0.36 * sin(2 * w));
      break;
    }
    case "reading": {
      const u = (t % CharacterTiming.reading) / CharacterTiming.reading,
        scan = ramp(u, 0, 0.33) - ramp(u, 0.33, 0.41) + ramp(u, 0.42, 0.74) - ramp(u, 0.8, 1);
      y = 2 + 2.6 * sin(u * 2 * tau);
      angle = 4 + 1.5 * sin(u * 2 * tau);
      accent = m.respondingAccentDeg * (0.6 + 0.4 * scan);
      dx = -4 + 11 * scan;
      dy = 5 + 2 * scan;
      lid *= 0.89;
      add("book", 232, 172 + 2 * breath, -4 + 1.6 * breath);
      trace("mark", ramp(u, 0.15, 0.48) * 30.8, 1 - ramp(u, 0.71, 0.87));
      const turn = ramp(u, 0.58, 0.96);
      add("flap", 0, 0, 0, 1 - 2 * turn, 1 + 0.13 * sin(Math.PI * turn), ramp(u, 0.55, 0.64) * (1 - ramp(u, 0.9, 1)));
      break;
    }
    case "responding": {
      const u = (t % CharacterTiming.writing) / CharacterTiming.writing,
        f = ramp(u, 0.035, 0.78),
        back = ramp(u, 0.8, 1),
        rhythm = sin(tau * f * 2.5),
        lift = sin(Math.PI * back);
      y = -1 - 3.7 * rhythm - 3 * lift;
      angle = m.respondingTiltDeg * 1.6 + 1.6 * rhythm;
      accent = m.respondingAccentDeg * (0.68 + 0.5 * rhythm);
      dx = 4 + 4 * (f - back);
      dy = 6 - 2.5 * lift - rhythm;
      const z = f * 5,
        i = Math.min(4, Math.floor(z)),
        k = z - i;
      const h = i === 0 ? -22 * k * (1 - k) - 4 * k * k : -4 + (i % 2 ? 14 : -14) * k * (1 - k);
      trace("scribble", inkLength(i, k), 1 - ramp(u, 0.77, 0.995), 196, 203);
      add(
        "pencil",
        196 + 60 * (f - back),
        203 + h - 30 * lift + 4 * back,
        33 - 13 * f + 13 * back + 5 * rhythm - 8 * lift,
      );
      break;
    }
    case "drafting": {
      const u = (t % CharacterTiming.drafting) / CharacterTiming.drafting,
        f = ramp(u, 0.15, 0.67),
        back = ramp(u, 0.71, 0.99),
        lift = sin(Math.PI * back),
        jot = sin(f * tau * 2);
      y = 1 + 2.7 * jot - 4 * lift;
      angle = 4 + 1.8 * jot;
      accent = m.typingAccentDeg * (0.4 + 0.6 * jot);
      dx = 2 + 5 * (f - back);
      dy = 6 - 4 * lift;
      add("note", 240, 150, -8 + 1.4 * breath);
      trace("edit", f * 42, 1 - ramp(u, 0.8, 1));
      add("pencil", -21 + 42 * (f - back), 28 - 3 * jot - 26 * lift, 44 + 6 * jot - 7 * lift, 0.75);
      break;
    }
    case "completed": {
      const dip = bell(t, 0.12, 0.12),
        jump = bell(t, 0.34, 0.22),
        land = bell(t, 0.61, 0.16);
      y = m.completedNodY * (dip + 0.58 * land) - 9 * jump;
      angle = 3 * dip - 3 * jump + 1.4 * land;
      sx = 1 + 0.055 * dip - 0.028 * jump + 0.028 * land;
      sy = 1 - 0.058 * dip + 0.032 * jump - 0.03 * land;
      accent = m.completedAccentDeg * (dip - 1.2 * jump + 0.4 * land);
      joy = ramp(t, 0.07, 0.18) * (1 - ramp(t, 0.54, 0.72));
      for (let i = 0; i < 3; i++) {
        const u = t - i * CharacterTiming.starStagger,
          pop = ramp(u, 0.01, 0.23),
          fade = 1 - ramp(u, 0.49, 0.86),
          fly = ramp(u, 0, 0.8);
        const scale = [1, 0.62, 0.49][i] * (pop + 0.17 * bell(u, 0.23, 0.13)) * (0.7 + 0.3 * fade);
        add(
          "star",
          [231, 274, 257][i] + fly * 13,
          [78, 106, 42][i] - fly * 17,
          -20 + 40 * fly,
          scale,
          scale,
          fade * pop,
          undefined,
          i === 1 ? "orange" : "sun",
        );
      }
      break;
    }
    case "error": {
      const drop = ramp(t, 0, 0.28) * (1 - ramp(t, 0.64, CharacterTiming.errorEnd));
      x = 7 * sin(t * tau * 5.5) * (1 - ramp(t, 0.12, 0.45));
      y = drop * m.errorDropY * 1.55;
      angle = m.errorTiltDeg * 2 * drop;
      accent = m.errorAccentDeg * drop;
      dy = 6 * drop;
      lid = 1 - 0.36 * drop;
      const f = ramp(t, 0, 0.2) * (1 - ramp(t, 0.66, 0.97));
      const scale = f + 0.13 * bell(t, 0.22, 0.12);
      add("bang", 242, 90, 9 + 12 * sin(t * 14) * Math.exp(-t * 2), scale, scale, f);
      break;
    }
  }
  // Keep the gaze within Loop's narrow ribbon and preserve joined wing seams.
  if (high) {
    dy *= 0.48;
    dx *= 0.75;
  }
  if (c.id === "orbit" || c.id === "velo") accent *= 0.46;

  const highProp = s === "completed" || s === "thinking" || s === "error";
  const [ox, oy, scale] = !fab
    ? [0, 0, 1]
    : highProp
      ? [-2, 65, 0.68]
      : s === "searching"
        ? c.id === "orbit"
          ? [-3, 2, 0.7]
          : [-11, 16, 0.72]
        : s === "reading"
          ? [-15, -7, 0.81]
          : [-12, -5, 0.82];
  const fa = fab && highProp && "fabOffset" in a ? a.fabOffset : { x: 0, y: 0 };
  return {
    pose: {
      bodyOffsetY: y,
      bodyTiltDeg: angle,
      bodyScale: sx,
      accentDeg: accent,
      gazeX: dx,
      gazeY: dy,
      eyeScaleY: lid * (1 - 0.8 * joy),
    },
    bodyX: x,
    scaleY: sy,
    joy,
    parts,
    offset: {
      x: a.propOffset.x + (highProp ? a.top : 0) + ox + fa.x,
      y: a.propOffset.y + oy + fa.y,
      angle: 0,
      sx: scale,
      sy: scale,
    },
    pivotY: highProp ? 70 : 151,
  };
}

// Blend body and gaze only. Prop coordinates are local to each tool.
export function blendCharacterFrame(previous: CharacterFrame, next: CharacterFrame, elapsedMs: number): CharacterFrame {
  if (elapsedMs >= 140) return next;
  const amount = 1 - (1 - Math.max(0, elapsedMs) / 140) ** 3;
  const mix = (a: number, b: number) => a + (b - a) * amount;
  const pose = { ...next.pose };
  for (const key of Object.keys(pose) as Array<keyof CharacterStatePose>) {
    pose[key] = mix(previous.pose[key], pose[key]);
  }
  return {
    ...next,
    pose,
    bodyX: mix(previous.bodyX, next.bodyX),
    scaleY: mix(previous.scaleY, next.scaleY),
    joy: mix(previous.joy, next.joy),
  };
}
