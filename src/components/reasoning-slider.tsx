"use client";

import {
  type CSSProperties,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ModelProvider, ReasoningEffort } from "@/lib/models";
import { reasoningDescriptions, reasoningLabels } from "@/lib/reasoning-labels";
import {
  getReasoningSliderPositions,
  pointerPositionFromClientX,
  snapReasoningEffort,
  stepReasoningEffort,
} from "@/lib/reasoning-slider";
import { useT } from "@/components/i18n-provider";

const PARTICLE_COUNT = 14;
const PARTICLE_TRAVEL_SECONDS = 1.9;
const WHEEL_STEP_THRESHOLD = 30;
const WHEEL_RESET_MS = 160;
const TOUCH_DRAG_SLOP_PX = 6;

function seededFraction(index: number, seed: number) {
  const value = Math.sin((index + 1) * 12.9898 + seed * 78.233) * 43758.5453;
  return value - Math.floor(value);
}

// Codex と同じ範囲で速度・位置をずらし、初期表示から粒子が分散するようにする。
const reasoningParticles = Array.from({ length: PARTICLE_COUNT }, (_, index) => {
  const speedScale = 1 + (seededFraction(index, 21) - 0.5) * 0.4;
  const duration = PARTICLE_TRAVEL_SECONDS / speedScale;

  return {
    duration,
    opacity: 0.4 + seededFraction(index, 11) * 0.6,
    scale: 0.5 + seededFraction(index, 12) * 0.45,
    stagger: index * (PARTICLE_TRAVEL_SECONDS / PARTICLE_COUNT),
    top: 12 + seededFraction(index, 23) * 76,
  };
});

export function ReasoningSlider({
  provider,
  efforts,
  value,
  defaultEffort,
  onChange,
  variant = "desktop",
  enableWheel = false,
  onDraggingChange,
  onPreviewEffortChange,
}: {
  provider: ModelProvider;
  efforts: readonly ReasoningEffort[];
  value: string;
  defaultEffort: ReasoningEffort;
  onChange: (effort: ReasoningEffort) => void;
  variant?: "desktop" | "sheet";
  enableWheel?: boolean;
  onDraggingChange?: (dragging: boolean) => void;
  onPreviewEffortChange?: (effort: ReasoningEffort | null) => void;
}) {
  const t = useT();
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLSpanElement | null>(null);
  const pointerActiveRef = useRef(false);
  const touchGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    committed: boolean;
  } | null>(null);
  const wheelStateRef = useRef({ accumulatedDelta: 0, lastEventTime: 0 });
  const fallbackEffort = efforts.includes(value as ReasoningEffort)
    ? (value as ReasoningEffort)
    : defaultEffort;
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | null>(null);
  const [pointerDown, setPointerDown] = useState(false);
  const visualEffort =
    previewEffort && efforts.includes(previewEffort) ? previewEffort : fallbackEffort;

  // デスクトップは track 24px / thumb 28px (端インセット 13px)、スマホシートは track 28px / thumb 32px (端インセット 15px)。
  const edgeInset = variant === "sheet" ? 15 : 13;
  const pointerThumbDiameter = variant === "sheet" ? 30 : 28;
  const sliderPositions = getReasoningSliderPositions(efforts);
  const sliderPosition = sliderPositions[visualEffort];
  const thumbEdgeOffset = edgeInset - sliderPosition * ((edgeInset * 2) / 100);
  const fillSize = `calc(${sliderPosition}% + ${thumbEdgeOffset}px)`;
  const reasoningStyle = {
    "--reasoning-progress": `${sliderPosition}%`,
    "--reasoning-edge-offset": `${thumbEdgeOffset}px`,
    "--reasoning-fill-size": fillSize,
  } as CSSProperties;

  const latestEffortRef = useRef<ReasoningEffort>(fallbackEffort);
  const effortsRef = useRef(efforts);
  const onChangeRef = useRef(onChange);
  const onDraggingChangeRef = useRef(onDraggingChange);

  useEffect(() => {
    latestEffortRef.current = visualEffort;
    effortsRef.current = efforts;
    onChangeRef.current = onChange;
    onDraggingChangeRef.current = onDraggingChange;
  }, [efforts, onChange, onDraggingChange, visualEffort]);

  useEffect(() => {
    return () => {
      onDraggingChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    if (!enableWheel) return;
    const slider = sliderRef.current;
    if (!slider) return;

    function handleWheel(event: WheelEvent) {
      if (event.ctrlKey) return;

      let delta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : -event.deltaY;
      if (
        "webkitDirectionInvertedFromDevice" in event &&
        event.webkitDirectionInvertedFromDevice === true
      ) {
        delta *= -1;
      }
      if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) {
        delta = Math.sign(delta) * WHEEL_STEP_THRESHOLD;
      }
      if (delta === 0) return;

      event.preventDefault();
      const wheelState = wheelStateRef.current;
      if (
        event.timeStamp - wheelState.lastEventTime > WHEEL_RESET_MS ||
        Math.sign(delta) !== Math.sign(wheelState.accumulatedDelta)
      ) {
        wheelState.accumulatedDelta = 0;
      }
      wheelState.lastEventTime = event.timeStamp;
      wheelState.accumulatedDelta += delta;
      if (Math.abs(wheelState.accumulatedDelta) < WHEEL_STEP_THRESHOLD) return;

      const direction = Math.sign(wheelState.accumulatedDelta);
      wheelState.accumulatedDelta -= direction * WHEEL_STEP_THRESHOLD;
      const nextEffort = stepReasoningEffort(
        latestEffortRef.current,
        effortsRef.current,
        direction > 0 ? "increase" : "decrease",
      );
      if (!nextEffort || nextEffort === latestEffortRef.current) {
        wheelState.accumulatedDelta = 0;
        return;
      }

      latestEffortRef.current = nextEffort;
      onChangeRef.current(nextEffort);
    }

    slider.addEventListener("wheel", handleWheel, { passive: false });
    return () => slider.removeEventListener("wheel", handleWheel);
  }, [enableWheel]);

  function setDraggingState(dragging: boolean) {
    setPointerDown(dragging);
    onDraggingChange?.(dragging);
  }

  function emitReasoning(effort: ReasoningEffort) {
    if (latestEffortRef.current === effort) return;
    latestEffortRef.current = effort;
    onChange(effort);
  }

  function selectReasoningFromPointer(clientX: number) {
    const track = trackRef.current;
    if (!track) return;

    const bounds = track.getBoundingClientRect();
    const position = pointerPositionFromClientX(
      clientX,
      bounds.left,
      bounds.width,
      pointerThumbDiameter,
    );
    const nextEffort = snapReasoningEffort(position, efforts, sliderPositions);
    if (nextEffort) {
      setPreviewEffort(nextEffort);
      onPreviewEffortChange?.(nextEffort);
      emitReasoning(nextEffort);
    }
  }

  function finishPointerInteraction() {
    pointerActiveRef.current = false;
    touchGestureRef.current = null;
    setDraggingState(false);
    setPreviewEffort(null);
    onPreviewEffortChange?.(null);
  }

  return (
    <div
      ref={sliderRef}
      className={`codex-reasoning-slider${variant === "sheet" ? " codex-reasoning-slider--sheet" : ""}`}
      style={reasoningStyle}
      data-dragging={pointerDown}
      data-provider={provider}
      data-no-reasoning={visualEffort === "none"}
      role="slider"
      tabIndex={0}
      aria-label={t("Reasoning effort")}
      aria-valuemin={0}
      aria-valuemax={efforts.length - 1}
      aria-valuenow={Math.max(0, efforts.indexOf(visualEffort))}
      aria-valuetext={`${t(reasoningLabels[visualEffort] ?? visualEffort)}: ${t(reasoningDescriptions[visualEffort])}`}
      title={`${t(reasoningLabels[visualEffort] ?? visualEffort)} — ${t(reasoningDescriptions[visualEffort])}`}
      onPointerDown={(event) => {
        if (variant === "sheet" && event.pointerType === "touch") {
          // シート内のタッチでは縦スクロールを妨げないよう、横ドラッグ確定かタップ完了まで選択を保留する。
          touchGestureRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            committed: false,
          };
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        pointerActiveRef.current = true;
        setDraggingState(true);
        selectReasoningFromPointer(event.clientX);
      }}
      onPointerMove={(event) => {
        const touch = touchGestureRef.current;
        if (touch && touch.pointerId === event.pointerId) {
          if (!touch.committed) {
            const dx = Math.abs(event.clientX - touch.startX);
            const dy = Math.abs(event.clientY - touch.startY);
            if (dy >= TOUCH_DRAG_SLOP_PX && dy > dx) {
              touchGestureRef.current = null;
              return;
            }
            if (dx >= TOUCH_DRAG_SLOP_PX && dx >= dy) {
              touch.committed = true;
              pointerActiveRef.current = true;
              event.currentTarget.setPointerCapture(event.pointerId);
              setDraggingState(true);
              selectReasoningFromPointer(event.clientX);
            }
            return;
          }
          selectReasoningFromPointer(event.clientX);
          return;
        }
        if (!pointerActiveRef.current) return;
        selectReasoningFromPointer(event.clientX);
      }}
      onPointerUp={(event) => {
        const touch = touchGestureRef.current;
        if (touch && touch.pointerId === event.pointerId) {
          // タップ（未確定）または確定済みの横ドラッグ終了時に位置を反映する。
          selectReasoningFromPointer(event.clientX);
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          finishPointerInteraction();
          return;
        }
        if (!pointerActiveRef.current) return;
        selectReasoningFromPointer(event.clientX);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        finishPointerInteraction();
      }}
      onPointerCancel={finishPointerInteraction}
      onLostPointerCapture={finishPointerInteraction}
      onKeyDown={(event) => {
        let nextEffort: ReasoningEffort | null = null;
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
          nextEffort = stepReasoningEffort(latestEffortRef.current, efforts, "decrease");
        } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
          nextEffort = stepReasoningEffort(latestEffortRef.current, efforts, "increase");
        } else if (event.key === "Home") {
          nextEffort = efforts[0] ?? null;
        } else if (event.key === "End") {
          nextEffort = efforts.at(-1) ?? null;
        } else {
          return;
        }

        event.preventDefault();
        if (nextEffort) emitReasoning(nextEffort);
      }}
    >
      <span ref={trackRef} className="codex-reasoning-track" aria-hidden="true">
        <span className="codex-reasoning-track-fill" />
        <span className="codex-reasoning-particle-clip">
          <span className="codex-reasoning-particles">
            {reasoningParticles.map((particle, index) => {
              const delay =
                particle.stagger - particle.duration * (1 - sliderPosition / 100);
              const particleStyle = {
                "--particle-delay": `${delay}s`,
                "--particle-duration": `${particle.duration}s`,
                "--particle-opacity": particle.opacity,
                "--particle-scale": particle.scale,
                "--particle-top": `${particle.top}%`,
              } as CSSProperties;

              return (
                <span
                  key={index}
                  className="codex-reasoning-particle-path"
                  style={particleStyle}
                >
                  {provider === "gemini" ? (
                    <svg
                      className="codex-reasoning-star"
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                    >
                      <path
                        fill="currentColor"
                        d="M8 0C8 4.42 11.58 8 16 8C11.58 8 8 11.58 8 16C8 11.58 4.42 8 0 8C4.42 8 8 4.42 8 0Z"
                      />
                    </svg>
                  ) : (
                    <i />
                  )}
                </span>
              );
            })}
          </span>
        </span>
        <span className="codex-reasoning-ticks">
          {efforts.map((effort) => {
            const position = sliderPositions[effort];
            const offset = edgeInset - position * ((edgeInset * 2) / 100);

            return (
              <i
                key={effort}
                data-selected={position <= sliderPosition}
                style={{
                  left: `calc(${position}% + ${offset}px)`,
                }}
              />
            );
          })}
        </span>
      </span>
      <span className="codex-reasoning-thumb" aria-hidden="true" />
    </div>
  );
}
