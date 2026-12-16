"use client";

import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { type ReasoningEffort } from "@/lib/models";
import { useModels } from "@/components/models-provider";
import { ReasoningSlider } from "@/components/reasoning-slider";
import { reasoningDescriptions, reasoningLabels } from "@/lib/reasoning-labels";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { useT } from "@/components/i18n-provider";

// スマホ用のモデル・推論強度の選択。画面下から出るシートで、上にモデル一覧、下にデスクトップと同じスライダーを置く。
export function ModelSheetSelect({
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
  const [open, setOpen] = useState(false);
  const [sliderDragging, setSliderDragging] = useState(false);
  const { options: modelOptions, getModelOption } = useModels();
  const model = getModelOption(value);
  const automatic = model.provider === "auto";
  const efforts: readonly ReasoningEffort[] = model.reasoningEfforts;
  const current = efforts.includes(reasoning as ReasoningEffort)
    ? (reasoning as ReasoningEffort)
    : model.defaultReasoning;

  function close() {
    setSliderDragging(false);
    setOpen(false);
  }
  useBackToClose(open, close);
  const { attach, bind } = useSwipeDismiss<HTMLDivElement>({ axis: "y", direction: 1, onDismiss: close, focusOnAttach: true });

  function openSheet() {
    // 画面キーボードが出ていると、シートがキーボードの上に浮いてしまう。先に閉じる。
    (document.activeElement as HTMLElement | null)?.blur();
    setOpen(true);
  }

  return (
    <div className="min-w-0 max-w-full" data-testid="model-select">
      <button
        type="button"
        className="codex-model-trigger model-sheet-trigger"
        onClick={openSheet}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={automatic ? model.label : t("Model: {label}, reasoning: {v1}", { label: model.label, v1: t(reasoningLabels[current] ?? current) })}
      >
        <span className="model-sheet-trigger-label">{model.label}</span>
        {/* 足りないときは推論強度と矢印をまとめて次の行へ送る（モデル名は省略しない）。 */}
        <span className="model-sheet-trigger-tail">
          {!automatic && <span className="model-sheet-trigger-effort">{t(reasoningLabels[current] ?? current)}</span>}
          <ChevronDown size={16} />
        </span>
      </button>

      {open &&
        createPortal(
          <div className="model-sheet-root">
            <button type="button" className="model-sheet-backdrop" aria-label={t("Close")} onClick={close} />
            <div className="model-sheet" role="dialog" aria-modal="true" aria-label={t("Model and reasoning")} tabIndex={-1}
              ref={attach}>
              <div className="sheet-grip" {...bind}><div className="model-sheet-grab" aria-hidden="true" /></div>

              <h2 className="model-sheet-title">{t("Model")}</h2>
              <div className="model-sheet-list" role="radiogroup" aria-label={t("Model")}>
                {modelOptions.map((item) => {
                  const selected = item.id === value;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`model-sheet-row ${selected ? "is-selected" : ""}`}
                      onClick={() => onModelChange(item.id)}
                    >
                      <span>{item.label}
                        {item.provider === "auto" && <span className="model-auto-detail">{t("Google helps select the model and reasoning level.")}</span>}
                      </span>
                      {selected && <Check size={20} />}
                    </button>
                  );
                })}
              </div>

              {!automatic && efforts.length > 1 && (
                <div className="model-sheet-reasoning" data-dragging={sliderDragging}>
                  <div className="model-sheet-reasoning-head">
                    <h2 className="model-sheet-title">{t("Reasoning")}</h2>
                    <span className="model-sheet-reasoning-value">
                      {t(reasoningLabels[current] ?? current)}
                    </span>
                  </div>
                  <p className="model-sheet-hint">{t(reasoningDescriptions[current])}</p>
                  <div className="model-sheet-slider-box" dir="ltr">
                    <ReasoningSlider
                      provider={model.provider}
                      efforts={efforts}
                      value={current}
                      defaultEffort={model.defaultReasoning}
                      onChange={onReasoningChange}
                      variant="sheet"
                      onDraggingChange={setSliderDragging}
                    />
                    <div className="model-sheet-slider-endpoints" aria-hidden="true">
                      <span>{t("Faster")}</span>
                      <span>{t("Smarter")}</span>
                    </div>
                  </div>
                </div>
              )}

              <button type="button" className="model-sheet-done" onClick={close}>
                {t("Done")}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
