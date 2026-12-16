"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { BUILTIN_REGISTRY } from "@/lib/models";
import type { PublicModels } from "@/lib/model-registry";
import { useT } from "@/components/i18n-provider";

// Only the picker may contain Auto. Provider requests and saved messages
// always use a concrete member of the server registry.
export type PickerOption = PublicModels["models"][number] | NonNullable<PublicModels["autoModel"]>;
type PickerRegistry = { options: readonly PickerOption[]; defaultModel: string };
const ModelsContext = createContext<PickerRegistry>(BUILTIN_REGISTRY);

export function ModelsProvider({ models, children }: { models: PublicModels; children: ReactNode }) {
  const t = useT();
  const registry = useMemo<PickerRegistry>(() => {
    const auto = models.autoModel;
    return {
      options: auto ? [{ ...auto, label: t("Auto") }, ...models.models] : models.models,
      defaultModel: auto?.id ?? models.defaultModel,
    };
  }, [models, t]);
  return <ModelsContext.Provider value={registry}>{children}</ModelsContext.Provider>;
}

export function useModels() {
  const registry = useContext(ModelsContext);
  return {
    ...registry,
    getModelOption: (id: string) => registry.options.find(option => option.id === id)
      ?? registry.options.find(option => option.id === registry.defaultModel) ?? registry.options[0],
  };
}
