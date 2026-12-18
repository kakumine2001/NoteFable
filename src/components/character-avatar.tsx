"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ResolvedAppIcon } from "@/lib/app-icon";
import {
  CHARACTER_HERO_VIEWBOX,
  CHARACTER_ICON_VIEWBOX,
  DEFAULT_CHARACTER_ID,
  characterDwellMs,
  characterOutcomeDurationMs,
  getCharacterDefinition,
  type CharacterId,
  type CharacterLayerPath,
  type CharacterState,
} from "@/lib/characters";
import {
  CHARACTER_ART,
  CHARACTER_PROP_VIEWBOX,
  CHARACTER_FAB_VIEWBOX,
  CHARACTER_BRAND_VIEWBOX,
  CHARACTER_HERO_PENCIL_VIEWBOX,
  DARK_BODIES,
  propPalette,
  type PropPath,
} from "@/lib/character-art";
import { useExitValue } from "@/lib/use-exit-value";
import { blendCharacterFrame, characterFrame, type CharacterFrame, type PropTransform } from "@/lib/character-motion";

export type CharacterLayout = "icon" | "brand" | "chat" | "fab" | "hero";
export type CharacterGraphicProps = {
  characterId: CharacterId;
  size?: number;
  state?: CharacterState;
  hero?: boolean;
  layout?: CharacterLayout;
  restingPencil?: boolean;
  animated?: boolean;
  className?: string;
};

const themeListeners = new Set<() => void>();
let observer: MutationObserver | undefined;
function subscribeTheme(listener: () => void) {
  if (typeof MutationObserver === "undefined") return () => {};
  if (!observer) {
    observer = new MutationObserver(() => themeListeners.forEach((notify) => notify()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
    if (!themeListeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}
const readDark = () => document.documentElement.dataset.theme === "dark";

function useDisplayState(target: CharacterState) {
  const [shown, setShown] = useState(target);
  const since = useRef(0);
  useEffect(() => {
    if (!since.current) since.current = performance.now();
    if (shown === target) return;
    const delay = characterDwellMs(shown, target, performance.now() - since.current);
    const timer = setTimeout(() => {
      since.current = performance.now();
      setShown(target);
    }, delay);
    return () => clearTimeout(timer);
  }, [shown, target]);
  return characterDwellMs(shown, target, 0) ? shown : target;
}

const fmt = (n: number) => Math.round(n * 1000) / 1000;
function transform({ x, y, angle, sx, sy }: PropTransform, px = 0, py = 0) {
  return `translate(${fmt(x + px)} ${fmt(y + py)}) rotate(${fmt(angle)}) scale(${fmt(sx)} ${fmt(sy)}) translate(${-px} ${-py})`;
}

// React owns the paths. Only numeric attributes on this SVG change on a clock tick.
function draw(svg: SVGSVGElement, def: ReturnType<typeof getCharacterDefinition>) {
  const nodes = new Map(Array.from(svg.querySelectorAll<SVGElement>("[data-part]"), (n) => [n.dataset.part!, n]));
  function attr(node: Element | undefined, key: string, value: string) {
    if (node && node.getAttribute(key) !== value) node.setAttribute(key, value);
  }
  function set(name: string, value: string, opacity?: number) {
    const node = nodes.get(name);
    attr(node, "transform", value);
    if (opacity !== undefined) attr(node, "opacity", String(fmt(opacity)));
  }
  return ({ pose, parts, bodyX, scaleY, joy }: CharacterFrame) => {
    set(
      "body",
      transform(
        { x: bodyX, y: pose.bodyOffsetY, angle: pose.bodyTiltDeg, sx: pose.bodyScale, sy: scaleY },
        ...CHARACTER_ART.pivot.body,
      ),
    );
    const turn = `rotate(${fmt(pose.accentDeg)} ${def.accentPivot.x} ${def.accentPivot.y})`;
    set("rear", turn);
    set("front", turn);
    set("gaze", `translate(${fmt(pose.gazeX)} ${fmt(pose.gazeY)})`);
    def.eyes.forEach((eye, i) => {
      set(
        "eye" + i,
        transform(
          { x: 0, y: 0, angle: eye.kind === "capsule" ? (eye.rotation ?? 0) : 0, sx: 1, sy: pose.eyeScaleY },
          eye.cx,
          eye.cy,
        ),
        1 - joy,
      );
      set("smile" + i, `translate(${eye.cx} ${eye.cy}) scale(1 ${fmt(joy)})`, joy);
    });
    set(
      "shadow",
      `translate(120 227) scale(${fmt(def.shadowRx * (1 + pose.bodyOffsetY * 0.012))} 6.5)`,
      0.105 + pose.bodyOffsetY * 0.003,
    );
    parts.forEach((part, i) => {
      set("prop" + i, transform(part), part.opacity);
      if (part.length !== undefined)
        attr(
          nodes.get("prop" + i)?.firstElementChild ?? undefined,
          "stroke-dashoffset",
          String(fmt(110 - part.length)),
        );
    });
  };
}

function animateCharacter(
  svg: SVGSVGElement,
  def: ReturnType<typeof getCharacterDefinition>,
  state: CharacterState,
  isHero: boolean,
  fab: boolean,
  restingPencil: boolean,
  live: boolean,
  last: { current: CharacterFrame | null },
) {
  const previous = last.current;
  if (!live && !previous && !svg.querySelector('[data-part="body"][transform]')) {
    last.current = characterFrame(def, "idle", undefined, fab, restingPencil);
    return;
  }
  const paint = draw(svg, def);
  if (!window.matchMedia || (!live && !previous)) {
    last.current = characterFrame(def, state, undefined, fab, restingPencil);
    paint(last.current);
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const pointer = isHero && state === "idle" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  const duration = !live
    ? 140
    : state === "completed" || state === "error"
      ? characterOutcomeDurationMs(state)
      : Infinity;
  const start = performance.now();
  let raf = 0,
    gx = 0,
    gy = 0;
  const move = (event: PointerEvent) => {
    if (document.hidden || reduced.matches) return;
    const rect = svg.getBoundingClientRect();
    const x = event.clientX - rect.left - rect.width / 2,
      y = event.clientY - rect.top - rect.height * 0.56;
    const reach = 1 / Math.max(240, Math.hypot(x, y));
    gx = x * reach * 7.5;
    gy = y * reach * 6.2;
  };
  function tick(now: number) {
    if (document.hidden) return;
    const elapsed = Math.max(0, now - start);
    const next = characterFrame(def, state, reduced.matches || !live ? undefined : elapsed / 1000, fab, restingPencil);
    if (pointer && !reduced.matches) {
      next.pose.gazeX += gx;
      next.pose.gazeY += gy;
    }
    last.current = previous && !reduced.matches ? blendCharacterFrame(previous, next, elapsed) : next;
    paint(last.current);
    if (!reduced.matches && elapsed < duration) raf = requestAnimationFrame(tick);
    // A generation dialog can stay open after the stars or warning have faded.
    if (live && duration !== Infinity) svg.toggleAttribute("data-settled", !reduced.matches && elapsed >= duration);
  }
  const refresh = () => {
    cancelAnimationFrame(raf);
    tick(performance.now());
  };
  if (!live) {
    refresh();
    return () => cancelAnimationFrame(raf);
  }
  if (pointer) window.addEventListener("pointermove", move, { passive: true });
  reduced.addEventListener("change", refresh);
  document.addEventListener("visibilitychange", refresh);
  refresh();
  return () => {
    cancelAnimationFrame(raf);
    svg.removeAttribute("data-settled");
    window.removeEventListener("pointermove", move);
    reduced.removeEventListener("change", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

export function CharacterGraphic({
  characterId,
  size = 24,
  state: target = "idle",
  hero = false,
  layout = hero ? "hero" : "icon",
  restingPencil: restingPencilProp,
  animated = false,
  className,
}: CharacterGraphicProps) {
  const ref = useRef<SVGSVGElement>(null);
  const last = useRef<CharacterFrame | null>(null);
  const dark = useSyncExternalStore(subscribeTheme, readDark, () => false);
  const def = getCharacterDefinition(characterId);
  const hidden = target === "hidden";
  const live = animated && !hidden;
  const state = useDisplayState(live ? target : "idle");
  const fab = layout === "fab",
    brand = layout === "brand",
    isHero = layout === "hero" && live,
    restingPencil = restingPencilProp ?? (brand || layout === "chat" || isHero),
    hasRestingPencil = restingPencil && state === "idle" && !hidden;
  const expanded = (fab || hasRestingPencil || state !== "idle") && state !== "typing" && state !== "hidden";
  const propState = useExitValue(expanded ? state : null, 140);
  const frame = characterFrame(def, propState ?? state, undefined, fab, restingPencil);
  const palette = propPalette(dark);
  const rim = dark && DARK_BODIES.includes(characterId);

  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    if (hidden) last.current = null;
    return animateCharacter(svg, def, state, isHero, fab, restingPencil, live, last);
  }, [def, live, state, isHero, fab, restingPencil, hidden]);

  function layer(paths: readonly CharacterLayerPath[], key: string) {
    if (!paths.length) return null;
    return (
      <g data-part={key}>
        {rim &&
          paths
            .filter((p) => p.fill)
            .map((p, i) => (
              <path key={i} d={p.d} stroke="#98ABC5" strokeWidth={(p.strokeWidth ?? 0) + 6} opacity={0.78} />
            ))}
        {paths.map((p, i) => (
          <path key={i} {...p} />
        ))}
      </g>
    );
  }
  function prop(i: number) {
    const part = frame.parts[i];
    const paths: readonly PropPath[] = CHARACTER_ART.paths[part.name];
    const outline = dark && ["book", "note", "pencil"].includes(part.name);
    return (
      <g key={i} data-part={"prop" + i} data-prop={part.name} transform={transform(part)} opacity={part.opacity}>
        {outline && <path d={paths[0][0]} stroke={palette.ink} strokeWidth={13} />}
        {paths.map(([d, fill, stroke, width, opacity], index) => (
          <path
            key={index}
            d={d}
            fill={part.color ? palette[part.color] : fill ? palette[fill] : "none"}
            stroke={stroke ? palette[stroke] : undefined}
            strokeWidth={width}
            opacity={opacity}
            strokeDasharray={part.length === undefined ? undefined : "110 110"}
            strokeDashoffset={part.length === undefined ? undefined : 110 - part.length}
          />
        ))}
        {i === 0 && ["book", "note", "lens"].includes(part.name) && frame.parts.slice(1).map((_, j) => prop(j + 1))}
      </g>
    );
  }
  const height = isHero ? size * 1.0625 : size;
  // Keep Hero width/viewBox steady across idle <-> typing so the body and adjacent heading never jump.
  const heroPencil = isHero && restingPencil && (state === "idle" || state === "typing" || propState === "idle");
  const width = brand
    ? (height * 264) / 212
    : heroPencil
      ? (height * 272) / 229.5
      : expanded
        ? (height * (fab ? 296 : hasRestingPencil && layout === "chat" ? 284 : 312)) / 222
        : size;
  const nested = propState === "reading" || propState === "drafting" || propState === "searching";
  const fixedStage = layout === "chat" || fab;
  const canvasWidth = fixedStage ? (size * (fab ? 296 : 312)) / 222 : width;
  const viewBox = brand
    ? CHARACTER_BRAND_VIEWBOX
    : heroPencil
      ? CHARACTER_HERO_PENCIL_VIEWBOX
      : expanded || fixedStage
        ? fab
          ? CHARACTER_FAB_VIEWBOX
          : CHARACTER_PROP_VIEWBOX
        : isHero
          ? CHARACTER_HERO_VIEWBOX
          : CHARACTER_ICON_VIEWBOX;
  const art = (
    <svg
      ref={ref}
      className={`nf-char${isHero ? " is-hero" : ""}${className ? " " + className : ""}`}
      data-character={characterId}
      data-state={live ? state : target}
      data-animated={live ? "true" : "false"}
      width={canvasWidth}
      height={height}
      viewBox={viewBox}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {isHero && (
        <circle
          data-part="shadow"
          r={1}
          fill={dark ? "#AAB9D2" : "#13233F"}
          opacity={0.105}
          transform={`translate(120 227) scale(${def.shadowRx} 6.5)`}
        />
      )}
      <g className={fab ? "nf-fab-body" : undefined} style={fab ? { translate: expanded ? "0" : "33px" } : undefined}>
        <g data-part="body">
          {layer(def.backAccentPaths, "rear")}
          {layer(def.bodyPaths, "paper")}
          {layer(def.frontAccentPaths, "front")}
          <g data-part="gaze">
            {def.eyes.map((eye, i) => (
              <g key={i}>
                <g
                  data-part={"eye" + i}
                  fill={eye.fill}
                  transform={
                    eye.kind === "capsule" && eye.rotation ? `rotate(${eye.rotation} ${eye.cx} ${eye.cy})` : undefined
                  }
                >
                  {eye.kind === "capsule" ? (
                    <rect x={eye.x} y={eye.y} width={eye.width} height={eye.height} rx={eye.rx} />
                  ) : (
                    <path d={eye.d} />
                  )}
                </g>
                {(live || propState !== null) && (
                  <path data-part={"smile" + i} d="M-9 3Q0-11 9 3" stroke={eye.fill} strokeWidth={7} opacity={0} />
                )}
              </g>
            ))}
          </g>
        </g>
      </g>
      {propState !== null && !hidden && (
        <g key={propState} className={expanded ? (hasRestingPencil && !live ? undefined : "nf-prop-enter") : "nf-prop-exit"}>
          <g transform={transform(frame.offset, 211, frame.pivotY)}>
            {nested ? prop(0) : frame.parts.map((_, i) => prop(i))}
          </g>
        </g>
      )}
    </svg>
  );
  return layout === "chat" ? (
    <span className="nf-chat-avatar" style={{ width, height }} aria-hidden="true">
      {art}
    </span>
  ) : (
    art
  );
}

function hasDataUrlPayload(dataUrl: string): boolean {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 && comma + 1 < dataUrl.length;
}

function CustomCharacterImageOrFallback({
  dataUrl,
  size,
  state,
  hero,
  layout,
  restingPencil,
  animated,
  className,
}: {
  dataUrl: string;
  size: number;
  state: CharacterState;
  hero: boolean;
  layout?: CharacterLayout;
  restingPencil?: boolean;
  animated: boolean;
  className?: string;
}) {
  const [failedDataUrl, setFailedDataUrl] = useState<string | null>(null);
  const markFailed = useCallback(() => setFailedDataUrl(dataUrl), [dataUrl]);
  const checkImmediateFailure = useCallback(
    (img: HTMLImageElement | null) => {
      if (img && img.complete && img.naturalWidth === 0) {
        setFailedDataUrl(dataUrl);
      }
    },
    [dataUrl],
  );

  if (!hasDataUrlPayload(dataUrl) || failedDataUrl === dataUrl) {
    return (
      <CharacterGraphic
        characterId={DEFAULT_CHARACTER_ID}
        size={size}
        state={state}
        hero={hero || layout === "hero"}
        layout={layout}
        restingPencil={restingPencil}
        animated={animated}
        className={className}
      />
    );
  }

  if (hero) {
    return (
      <span className="nf-mascot-custom-wrap" style={{ width: size, height: size * 1.0625 }} aria-hidden="true">
        {/* data URL のカスタムアイコンなので next/image の最適化は通さない。デコード失敗時は既定の Quill へ戻す。 */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={dataUrl}
          ref={checkImmediateFailure}
          className="nf-mascot-custom"
          src={dataUrl}
          alt=""
          width={size}
          height={size}
          draggable={false}
          onError={markFailed}
        />
      </span>
    );
  }

  // data URL の小さな画像なので、next/image の最適化は通さない。デコード失敗時は既定の Quill へ戻す。
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      key={dataUrl}
      ref={checkImmediateFailure}
      className="app-icon-image"
      src={dataUrl}
      alt=""
      width={size}
      height={size}
      draggable={false}
      onError={markFailed}
    />
  );
}

// カスタム画像と 7 キャラクターを共通で描き分けるスロット。
// 破損した data URL のデコードに失敗した場合は既定キャラクター（Quill）へフォールバックし、保存画像が変わったら再試行する。
export function ResolvedCharacterAvatar({
  resolved,
  size = 24,
  state = "idle",
  hero = false,
  layout,
  restingPencil,
  animated = false,
  className,
}: {
  resolved: ResolvedAppIcon;
  size?: number;
  state?: CharacterState;
  hero?: boolean;
  layout?: CharacterLayout;
  restingPencil?: boolean;
  animated?: boolean;
  className?: string;
}) {
  if (resolved.kind === "image") {
    return (
      <CustomCharacterImageOrFallback
        dataUrl={resolved.dataUrl}
        size={size}
        state={state}
        hero={hero || layout === "hero"}
        layout={layout}
        restingPencil={restingPencil}
        animated={animated}
        className={className}
      />
    );
  }

  return (
    <CharacterGraphic
      characterId={resolved.characterId}
      size={size}
      state={state}
      hero={hero || layout === "hero"}
      layout={layout}
      restingPencil={restingPencil}
      animated={animated}
      className={className}
    />
  );
}
