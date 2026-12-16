"use client";

import { ChevronDown } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { type ReasoningEffort } from "@/lib/models";
import { ModelSheetSelect } from "@/components/model-sheet";
import { useModels } from "@/components/models-provider";
import { ReasoningSlider } from "@/components/reasoning-slider";
import { reasoningLabels } from "@/lib/reasoning-labels";
import { useMediaQuery } from "@/lib/use-media-query";
import { useT } from "@/components/i18n-provider";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";

function DesktopModelSelect({
  value,
  reasoning,
  onModelChange,
  onReasoningChange,
}: {
  value: string;
  reasoning: string;
  onModelChange: (value: string) => void;
  onReasoningChange: (value: string) => void;
}) {
  const t = useT();
  // モデル選択と推論強度を同じピルから別々に開く。
  const [openPanel, setOpenPanel] = useState<"models" | "reasoning" | null>(null);
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | null>(null);
  const [pointerDown, setPointerDown] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reasoningTriggerRef = useRef<HTMLButtonElement | null>(null);
  const { options: modelOptions, getModelOption } = useModels();
  const currentModel = getModelOption(value);
  const currentReasoningLabel = t(reasoningLabels[reasoning] ?? reasoning);
  const automatic = currentModel.provider === "auto";
  const supportedEfforts: readonly ReasoningEffort[] = currentModel.reasoningEfforts;
  const fallbackEffort = supportedEfforts.includes(reasoning as ReasoningEffort)
    ? (reasoning as ReasoningEffort)
    : currentModel.defaultReasoning;
  const visualEffort =
    previewEffort && supportedEfforts.includes(previewEffort)
      ? previewEffort
      : fallbackEffort;

  useEffect(() => {
    function resetAndClose() {
      setPointerDown(false);
      setPreviewEffort(null);
      setOpenPanel(null);
    }

    function closeOnOutsideClick(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        resetAndClose();
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;

      event.preventDefault();
      const trigger = openPanel === "reasoning" ? reasoningTriggerRef : modelTriggerRef;
      resetAndClose();
      trigger.current?.focus();
    }

    if (openPanel) {
      document.addEventListener("mousedown", closeOnOutsideClick);
      document.addEventListener("keydown", closeOnEscape);
    }

    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [openPanel]);

  useEffect(() => {
    if (openPanel !== "models") return;

    const frame = window.requestAnimationFrame(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>(".codex-model-option.is-selected")
        ?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [openPanel]);

  function closePanels() {
    setPointerDown(false);
    setPreviewEffort(null);
    setOpenPanel(null);
  }

  function togglePanel(panel: "models" | "reasoning") {
    setPointerDown(false);
    setPreviewEffort(null);
    setOpenPanel(openPanel === panel ? null : panel);
  }

  function handleModelMenuKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab") {
      closePanels();
      return;
    }

    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(".codex-model-option"),
    );
    if (options.length === 0) return;

    const activeIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex: number | null = null;

    if (event.key === "ArrowDown") {
      nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % options.length;
    } else if (event.key === "ArrowUp") {
      nextIndex =
        activeIndex < 0 ? options.length - 1 : (activeIndex - 1 + options.length) % options.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = options.length - 1;
    }

    if (nextIndex == null) return;
    event.preventDefault();
    options[nextIndex]?.focus();
  }

  return (
    <div ref={menuRef} className="relative z-40 min-w-0 shrink-0" data-testid="model-select">
      <div
        className={`codex-model-trigger max-w-48 sm:max-w-none ${openPanel ? "is-open" : ""}`}
      >
        <button
          ref={modelTriggerRef}
          type="button"
          className="codex-model-name"
          onClick={() => togglePanel("models")}
          aria-haspopup="menu"
          aria-expanded={openPanel === "models"}
        >
          <span className="truncate">{currentModel.label}</span>
          {automatic && <ChevronDown className="codex-model-chevron" size={16} />}
        </button>
        {!automatic && <button
          ref={reasoningTriggerRef}
          type="button"
          className="codex-reasoning-trigger"
          onClick={() => togglePanel("reasoning")}
          aria-haspopup="dialog"
          aria-expanded={openPanel === "reasoning"}
          aria-label={t("Reasoning effort: {currentReasoningLabel}", { currentReasoningLabel })}
        >
          <span>{currentReasoningLabel}</span>
          <ChevronDown
            className={`codex-model-chevron ${
              openPanel === "reasoning" ? "rotate-180" : ""
            }`}
            size={16}
          />
        </button>}
      </div>

      {openPanel && (!automatic || openPanel === "models") && (
        <div
          className={`codex-model-menu fixed bottom-24 left-2 z-30 sm:absolute sm:bottom-full sm:left-0 sm:right-auto sm:mb-2 ${
            openPanel === "reasoning"
              ? "codex-reasoning-menu"
              : "right-2 sm:w-64"
          }`}
          role={openPanel === "reasoning" ? "dialog" : "menu"}
          aria-label={openPanel === "reasoning" ? t("Reasoning settings") : t("Model")}
          onKeyDown={
            openPanel === "models" ? handleModelMenuKeyDown : undefined
          }
        >
          {openPanel === "reasoning" && !automatic ? (
            <div className="codex-advanced-panel" data-pointer-down={pointerDown}>
              <div className="codex-slider-header" aria-hidden="true">
                <div className="codex-slider-endpoints">
                  <span>{t("Faster")}</span>
                  <span>{t("Smarter")}</span>
                </div>
                <div className="codex-slider-current">
                  {t(reasoningLabels[visualEffort] ?? visualEffort)}
                </div>
              </div>

              <ReasoningSlider
                provider={currentModel.provider}
                efforts={supportedEfforts}
                value={reasoning}
                defaultEffort={currentModel.defaultReasoning}
                onChange={onReasoningChange}
                variant="desktop"
                enableWheel
                onDraggingChange={setPointerDown}
                onPreviewEffortChange={setPreviewEffort}
              />
            </div>
          ) : (
            <div className="codex-model-options">
              {modelOptions.map((item) => {
                const selected = item.id === value;

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onModelChange(item.id);
                      closePanels();
                      modelTriggerRef.current?.focus();
                    }}
                    className={`codex-model-option ${selected ? "is-selected" : ""}`}
                    role="menuitemradio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                  >
                    {item.label}
                    {item.provider === "auto" && <span className="model-auto-detail">{t("Google helps select the model and reasoning level.")}</span>}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// スマホ幅（40rem 未満）では画面下のシート、それ以外はこれまでの小窓とスライダーを使う。
export function ModelSelect(props: {
  value: string;
  reasoning: string;
  onModelChange: (value: string) => void;
  onReasoningChange: (value: string) => void;
}) {
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  return isPhone ? <ModelSheetSelect {...props} /> : <DesktopModelSelect {...props} />;
}
