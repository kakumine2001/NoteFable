import { useEffect, useRef, useState } from "react";
import { readModelPreference, resolveModelPreference, saveModelPreference } from "@/lib/model-preference";
import type { PickerOption } from "@/components/models-provider";

export function useModelSelection({
  defaultModel,
  getModelOption,
  modelOptions,
  clearSendError,
}: {
  defaultModel: string;
  getModelOption: (id: string) => PickerOption;
  modelOptions: readonly PickerOption[];
  clearSendError: () => void;
}) {
  // 現在選択中のモデル ID。API へそのまま渡し、サーバー側で再検証する。
  const [model, setModel] = useState(defaultModel);
  // 推論強度の UI 選択値。モデルごとに選べる値が違うため、changeModel で補正する。
  const [reasoning, setReasoning] = useState<string>(() => getModelOption(defaultModel).defaultReasoning);
  const selectedModel = getModelOption(model);
  const lastManualEffort = useRef<string | null>(null);

  function changeModel(nextModel: string) {
    // Keep attachments when switching models; show a recoverable error instead of silently deleting them.
    const option = getModelOption(nextModel);
    if (selectedModel.provider !== "auto") lastManualEffort.current = reasoning;
    const preferred = lastManualEffort.current;
    const nextReasoning = option.reasoningEfforts.find(level => level === preferred) ?? option.defaultReasoning;
    setModel(option.id);
    clearSendError();
    setReasoning(nextReasoning);
    saveModelPreference({ model: option.id, reasoning: option.provider === "auto" ? preferred ?? "" : nextReasoning });
  }

  function changeReasoning(nextReasoning: string) {
    if (selectedModel.provider === "auto") return;
    setReasoning(nextReasoning);
    saveModelPreference({ model, reasoning: nextReasoning });
  }

  // 前回選んだモデルと推論強度から始める。ページは静的に配信されるので、表示後にこのブラウザの保存値を読む。
  // いまサーバーが出していないモデル・強度は使わず、標準のままにする。
  const modelOptionsRef = useRef(modelOptions);
  useEffect(() => {
    const saved = readModelPreference();
    const restored = resolveModelPreference(saved, modelOptionsRef.current);
    if (!restored) return;
    queueMicrotask(() => {
      lastManualEffort.current = saved?.reasoning || null;
      setModel(restored.model);
      setReasoning(restored.reasoning);
    });
  }, []);

  return { model, reasoning, selectedModel, changeModel, changeReasoning };
}
