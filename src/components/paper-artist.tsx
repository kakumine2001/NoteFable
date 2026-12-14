/// <reference types="next/image-types/global" />
"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import art from "../../mobile/android/app/src/main/assets/paper_artist.png";

// Coordinates in the shared 600 × 400 illustration. The two trails meet at both ends.
function height(u: number, mountains: boolean) {
  const a = Math.PI * u;
  return 253 - Math.sin(a) * (mountains
    ? 49 - 25 * Math.cos(6.4 * a) + 15 * Math.sin(3 * a)
    : 44 + 17 * Math.sin(3 * a));
}

function draw(c: CanvasRenderingContext2D, sheet: HTMLImageElement, dark: boolean, seconds: number) {
  const clock = seconds * .82 + 2.66;
  const forward = clock % 10 < 5;
  const phase = clock % 5;
  const t = phase / 5;
  const progress = t * t * (3 - 2 * t);
  const u = forward ? progress : 1 - progress;
  const x = 123 + 394 * u;
  const lift = Math.exp(-40 * Math.min(phase, 5 - phase) ** 2);
  const y = height(u, forward) - 21 * lift;

  c.drawImage(sheet, 0, dark ? 800 : 0, 1200, 800, 0, 0, 600, 400);
  c.strokeStyle = dark ? "#ff9a52" : "#e46732";
  c.lineWidth = 3.35;
  c.lineCap = "round";
  function trace(ridge: boolean, start: number, end: number) {
    c.beginPath();
    for (let i = 0; i <= 120; i++) {
      const p = start + (end - start) * i / 120;
      c.lineTo(123 + 394 * p, height(p, ridge));
    }
    c.stroke();
  }
  c.globalAlpha = 1 - progress;
  trace(!forward, 0, 1);
  c.globalAlpha = 1;
  trace(forward, forward ? 0 : u, forward ? u : 1);

  // The tip is the pivot, so the stroke stays attached to the pencil as the page leans.
  c.drawImage(sheet, 600, 1720, 340, 80, x - 131, 270, 170, 40);
  c.save();
  c.translate(x, y);
  c.rotate(.068 * Math.sin(clock * 3.6) + .05 * Math.sin(clock * Math.PI / 5));
  c.drawImage(sheet, clock % 3.62 < .14 ? 300 : 0, 1600, 300, 320, -105, -138, 150, 160);
  c.restore();
  for (let i = 0; i < 3; i++) {
    const age = (clock * 1.5 + i / 3) % 1;
    const size = (1 - age) * 12;
    c.globalAlpha = (1 - age) * (1 - lift);
    c.drawImage(sheet, 944, 1736, 48, 48, x + (forward ? -1 : 1) * (7 + 29 * age) - size / 2, y - 27 * age - size / 2, size, size);
  }
  c.globalAlpha = 1;
}

function PaperArtist({ turning }: { turning: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const t = useT();

  useEffect(() => {
    const el = canvas.current;
    const c = el?.getContext?.("2d");
    if (!el || !c) return;
    const sheet = new Image();
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = true;
    let dark = false;
    let frame = 0;
    let last = 0;
    c.setTransform(2, 0, 0, 2, 0, 0);
    const paint = (now: number) => {
      if (now - last >= 30 || !last) {
        draw(c, sheet, dark, reduce.matches ? 0 : now / 1000);
        last = now;
      }
      if (!reduce.matches) frame = requestAnimationFrame(paint);
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      if (!visible || !sheet.naturalWidth || document.hidden) return;
      dark = document.documentElement.dataset.theme === "dark";
      last = 0;
      paint(performance.now());
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; refresh(); });
    observer.observe(el);
    const theme = new MutationObserver(refresh);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    sheet.onload = refresh;
    sheet.src = art.src;
    reduce.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      sheet.onload = null;
      observer.disconnect();
      theme.disconnect();
      reduce.removeEventListener("change", refresh);
      document.removeEventListener("visibilitychange", refresh);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className="paper-artist" data-turning={turning} aria-hidden={turning}>
      <canvas ref={canvas} width={1200} height={800} aria-hidden="true" />
      <span role="status">{t("Generating image")}</span>
    </div>
  );
}

// Keep the sheet over the result up to the real load event. Historical images skip the scene.
export function ImageGenerationStage({ busy, ready, failed = false, children }: {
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
