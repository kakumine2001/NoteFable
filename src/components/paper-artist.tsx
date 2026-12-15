"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { useResolvedAppIcon } from "@/lib/app-icon";
import {
  CHARACTER_ART,
  DARK_BODIES,
  POSTCARD_COLORS,
  POSTCARD_PATHS as art,
  propPalette,
  type PropPath,
} from "@/lib/character-art";
import { DEFAULT_CHARACTER_ID, getCharacterDefinition, type CharacterId } from "@/lib/characters";

const { PI, sin, cos } = Math;
const tau = 2 * PI;
function smooth(a: number, b: number, x: number) {
  const v = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return v * v * (3 - 2 * v);
}
const paths = new Map<string, Path2D>();
function shape(d: string | Path2D) {
  if (typeof d !== "string") return d;
  let path = paths.get(d);
  if (!path) {
    path = new Path2D(d);
    paths.set(d, path);
  }
  return path;
}
function rect(x: number, y: number, w: number, h: number, r = 0) {
  const p = new Path2D();
  if (!r) p.rect(x, y, w, h);
  else if (p.roundRect) p.roundRect(x, y, w, h, r);
  else {
    p.moveTo(x + r, y);
    p.arcTo(x + w, y, x + w, y + h, r);
    p.arcTo(x + w, y + h, x, y + h, r);
    p.arcTo(x, y + h, x, y, r);
    p.arcTo(x, y, x + w, y, r);
    p.closePath();
  }
  return p;
}

let dots: Path2D | undefined;
function grid() {
  if (!dots) {
    dots = new Path2D();
    for (let y = 10; y < 400; y += 20)
      for (let x = 10; x < 600; x += 20) {
        dots.moveTo(x + 1.25, y);
        dots.arc(x, y, 1.25, 0, tau);
      }
  }
  return dots;
}

// An omitted elapsed time selects the composed, unanimated landscape.
export function postcardPose(seconds?: number) {
  const t = seconds ?? 0;
  const beat = seconds === undefined ? 0.681 : t / 8.6 + 0.05;
  const u = beat % 1;
  const f = smooth(0.04, 0.7, u) - smooth(0.795, 1, u);
  const lift = smooth(0.7, 0.79, u) * (1 - smooth(0.88, 1, u));
  return {
    t,
    u,
    hills: Math.floor(beat) % 2,
    intro: seconds === undefined ? 0 : 1 - smooth(0, 0.32, t),
    pencilX: -119 + 237 * f,
    pencilY: -56 + 109 * f + 6 * sin(f * PI * 4) - 17 * lift,
    angle: 0.66 - 0.17 * f + 0.045 * cos(3 * t),
  };
}

function draw(ctx: CanvasRenderingContext2D, id: CharacterId, dark: boolean, seconds?: number) {
  const { t, u, hills, intro, pencilX, pencilY, angle } = postcardPose(seconds);
  const { ink, sky, sun, orange, wash, paper, leaf, guide, shadow } = POSTCARD_COLORS[dark ? "dark" : "light"];
  const palette = propPalette(dark);
  ctx.clearRect(0, 0, 600, 400);
  ctx.lineJoin = ctx.lineCap = "round";
  function path(d: string | Path2D, fill?: string, stroke?: string, width = 4) {
    const p = shape(d);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill(p);
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.stroke(p);
    }
  }
  function line(d: string | Path2D, color: string = ink, w = 4) {
    path(d, undefined, color, w);
  }
  function oval(x: number, y: number, rx: number, ry: number, fill: string, stroke?: string, w?: number) {
    const p = new Path2D();
    p.ellipse(x, y, rx, ry, 0, 0, tau);
    path(p, fill, stroke, w);
  }
  function place(x: number, y: number, rotation: number, k: number, paint: () => void) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rotation);
    ctx.scale(k, k);
    paint();
    ctx.restore();
  }
  function alpha(a: number, paint: () => void) {
    if (a <= 0) return;
    ctx.save();
    ctx.globalAlpha *= a;
    paint();
    ctx.restore();
  }
  function clip(p: Path2D, paint: () => void) {
    ctx.save();
    ctx.clip(p);
    paint();
    ctx.restore();
  }
  function pine(x: number, y: number, k: number) {
    place(x, y, 0, k, () => {
      line(art.trunk, ink, 5);
      path(art.pine, ink, ink, 3.4);
    });
  }
  function star(x: number, y: number, r: number, color: string = sun) {
    place(x, y, 0, r / 26, () => path(CHARACTER_ART.paths.star[0][0], color, ink, 6.2));
  }
  const peek = sin(t * 1.55),
    look = sin(PI * u);
  alpha(0.46, () => path(grid(), guide));
  const actor = getCharacterDefinition(id);
  const blink = seconds === undefined ? 1 : 1 - 0.93 * Math.exp(-(((((t + 0.8) % 4.73) - 3.17) / 0.076) ** 2));
  const factor = id === "loop" ? 0.46 : 1;
  place(115 - 4 * peek + intro * 9, 207 + 6 * peek + intro * 12, -0.29 + 0.05 * peek + 0.06 * intro, 0.76, () => {
    ctx.translate(-120, -120);
    const layers = [actor.backAccentPaths, actor.bodyPaths, actor.frontAccentPaths];
    if (dark && DARK_BODIES.includes(id))
      alpha(0.78, () => {
        for (const group of layers) for (const p of group) if (p.fill) line(p.d, "#98ABC5", (p.strokeWidth ?? 0) + 6);
      });
    for (const group of layers) for (const p of group) path(p.d, p.fill, p.stroke, p.strokeWidth);
    for (const eye of actor.eyes) {
      const { cx, cy } = eye;
      place(
        cx + (3 + 5 * look) * factor,
        cy + (-8 + 7 * look) * factor,
        eye.kind === "capsule" ? ((eye.rotation ?? 0) * PI) / 180 : 0,
        1,
        () => {
          ctx.scale(1, blink);
          ctx.translate(-cx, -cy);
          path(eye.kind === "path" ? eye.d : rect(eye.x, eye.y, eye.width, eye.height, eye.rx), eye.fill);
        },
      );
    }
  });
  line(art.peek);
  place(314, 175 + 8 * intro, -0.083, 1, () => {
    path(rect(-144, -99, 310, 225, 8), shadow);
    path(art.frame, paper, ink, 5.4);
    const inset = rect(-136, -92, 270, 168, 2);
    path(inset, leaf);
    clip(inset, () => {
      line(art.grid, guide, 1.4);
      alpha(1 - smooth(0.81, 0.99, u), () => {
        const skyOpen = smooth(0.01, 0.42, u);
        oval(-76, 61, skyOpen * 265, skyOpen * 191, wash);
        const radius = smooth(0.18, 0.43, u) * 26;
        if (radius >= 0.1)
          place(hills ? -54 : 37, -18, 0, radius / 30, () => {
            oval(0, 0, 30, 30, sun, ink, 3.8);
            for (let i = 0; i < 8; i++) place(0, 0, (tau * i) / 8, 1, () => line(art.ray, ink, 3.6));
          });
        const m = smooth(0.275, 0.655, u);
        clip(rect(-138, -93, 276 * m, 170), () => {
          if (hills) {
            path(art.hills, paper, ink);
            path(art.river, sky, ink, 4.5);
            pine(74, 12, 0.9);
            pine(41, 24, 0.63);
            pine(-96, 64, 0.55);
          } else {
            path(art.mountain, paper, ink, 4.8);
            path(art.snow, wash, ink, 3.7);
            path(art.ridge, sky, ink, 4.5);
            path(art.water, wash, ink);
            line(art.ripple, sky);
          }
        });
        const f = smooth(0.47, 0.8, u);
        if (f > 0.01)
          place(-24 + 138 * f, -53 - 16 * f - 6 * sin(PI * f), 0, smooth(0, 0.18, f), () => {
            ctx.setLineDash([4, 6]);
            line(art.trail, sky, 2.8);
            ctx.setLineDash([]);
            place(0, 0, 0.27, 0.35, () => {
              path(art.plane, paper, ink, 5.5);
              line(art.folds, ink, 5.5);
            });
          });
      });
      alpha(0.18, () => {
        for (const x of [-46, 44]) for (const y of [-36, 20]) place(x, y, 0, 1, () => line(art.cross, ink, 1.7));
      });
    });
    line(inset, ink, 3.4);
    line(art.caption, guide);
    [sky, sun, orange].forEach((color, i) => oval(105 + i * 13, 93, 3.7, 3.7, color));
    place(-130, -100, -0.44, 1, () => {
      alpha(0.91, () => path(art.tape, sun, ink, 2.8));
      alpha(0.35, () => line(art.shine, paper, 3));
    });
    place(pencilX, pencilY, angle, 0.84, () => {
      const pencil: readonly PropPath[] = CHARACTER_ART.paths.pencil;
      if (dark) line(pencil[0][0], ink, 13);
      for (const [d, f, s, w] of pencil) path(d, f ? palette[f] : undefined, s ? palette[s] : undefined, w);
    });
  });
  star(503, 89, 16 + 2 * sin(t * 1.6));
  star(527, 115, 8, orange);
}

function PaperArtist({ turning }: { turning: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const t = useT();
  const icon = useResolvedAppIcon();
  const id = icon.kind === "character" ? icon.characterId : DEFAULT_CHARACTER_ID;
  const start = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el || typeof Path2D === "undefined" || !window.matchMedia) return;
    const c = el.getContext?.("2d");
    if (!c) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const epoch = (start.current ??= performance.now());
    let visible = true;
    let dark = false;
    let frame = 0;
    c.setTransform(2, 0, 0, 2, 0, 0);
    const paint = (now: number) => {
      draw(c, id, dark, reduce.matches ? undefined : Math.max(0, now - epoch) / 1000);
      if (!reduce.matches) frame = requestAnimationFrame(paint);
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      if (!visible || document.hidden) return;
      dark = document.documentElement.dataset.theme === "dark";
      paint(performance.now());
    };
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(([entry]) => {
            visible = entry.isIntersecting;
            refresh();
          });
    observer?.observe(el);
    const theme = typeof MutationObserver === "undefined" ? null : new MutationObserver(refresh);
    theme?.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    reduce.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      observer?.disconnect();
      theme?.disconnect();
      reduce.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      cancelAnimationFrame(frame);
    };
  }, [id]);

  return (
    <div className="paper-artist" data-artist={id} data-turning={turning} aria-hidden={turning}>
      <canvas ref={canvas} width={1200} height={800} aria-hidden="true" />
      <span role="status">{t("Generating image")}</span>
    </div>
  );
}

// Keep the sheet over the result up to the real load event. Historical images skip the scene.
export function ImageGenerationStage({
  busy,
  ready,
  failed = false,
  children,
}: {
  busy: boolean;
  ready: boolean;
  failed?: boolean;
  children: React.ReactNode;
}) {
  const [show, setShow] = useState(busy);
  if (busy && !show) setShow(true);
  const visible = show && !failed;
  const turning = visible && !busy && ready;
  useEffect(() => {
    if (!turning) return;
    const timeout = window.setTimeout(() => setShow(false), 900);
    return () => window.clearTimeout(timeout);
  }, [turning]);
  return (
    <div className="image-generation-stage" data-waiting={visible && !turning}>
      {children}
      {visible && <PaperArtist turning={turning} />}
    </div>
  );
}
