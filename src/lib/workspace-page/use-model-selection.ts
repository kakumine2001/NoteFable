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

  function changeModel(nextModel: string) {
    // Keep attachments when switching models; show a recoverable error instead of silently deleting them.
    const option = getModelOption(nextModel);
    const nextReasoning = selectedModel.provider !== "auto" && option.reasoningEfforts.some(level => level === reasoning)
      ? reasoning : option.defaultReasoning;
    setModel(option.id);
    clearSendError();
    setReasoning(nextReasoning);
    saveModelPreference({ model: option.id, reasoning: nextReasoning });
  }

  function changeReasoning(nextReasoning: string) {
    setReasoning(nextReasoning);
    saveModelPreference({ model, reasoning: nextReasoning });
  }

  // 前回選んだモデルと推論強度から始める。ページは静的に配信されるので、表示後にこのブラウザの保存値を読む。
  // いまサーバーが出していないモデル・強度は使わず、標準のままにする。
  const modelOptionsRef = useRef(modelOptions);
  useEffect(() => {
    const restored = resolveModelPreference(readModelPreference(), modelOptionsRef.current);
    if (!restored) return;
    queueMicrotask(() => {
      setModel(restored.model);
      setReasoning(restored.reasoning);
    });
  }, []);

  return { model, reasoning, selectedModel, changeModel, changeReasoning };
}
