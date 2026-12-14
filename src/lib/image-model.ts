import { optionalEnv } from "@/lib/env";
import { DEFAULT_IMAGE_MODEL, IMAGE_MODELS, type ImageModel } from "@/lib/models";

export function resolveImageModel(model?: ImageModel) {
  return model ? IMAGE_MODELS[model] : optionalEnv("OPENAI_IMAGE_MODEL") || DEFAULT_IMAGE_MODEL;
}

// Never expose a private deployment alias or guess the generator of an older image.
export function imageModelLabel(id?: string | null) {
  switch (id) {
    case IMAGE_MODELS.flare: return "GPT Image 2.6 Flare";
    case IMAGE_MODELS.sunburst: return "GPT Image 2.6 Sunburst";
    case IMAGE_MODELS.nano_banana: return "Nano Banana 3";
  }
}
