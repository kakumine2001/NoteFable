import { createImageApiEdit, createImageApiGeneration, findGeneratedImage, generatedImageType, isRetryableImageError, type GenerationQuality, type GenerationSize, type ImageEditInput } from "@/lib/image-generation";
import { splitQuotedMessage } from "@/lib/chat-quote";
import { resolveImageModel } from "@/lib/image-model";
import { chooseImageModel } from "@/lib/image-routing";
import { msg } from "@/lib/i18n/translate";

export const MAX_IMAGE_PROMPT_CHARS = 4_000;

// Both explicit image mode and chat choose one model, even on retry. Only the
// generator receives references and any expanded context, never the router.
export async function generateChatImage(
  prompt: string,
  context: { prompt: string; images: readonly ImageEditInput[] },
  size: GenerationSize = "auto",
  quality: GenerationQuality = "auto",
  signal?: AbortSignal,
) {
  const model = await chooseImageModel(splitQuotedMessage(prompt).body.slice(0, MAX_IMAGE_PROMPT_CHARS), context.images.length, signal);
  const options = { model, signal };
  let encoded: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = context.images.length
        ? await createImageApiEdit(context.prompt, size, quality, context.images, options)
        : await createImageApiGeneration(context.prompt, size, quality, options);
      encoded = findGeneratedImage(result);
      if (encoded) break;
      console.warn("Upstream image API returned no image", { attempt });
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt === 2 || !isRetryableImageError(error)) throw new Error(msg("Failed to generate image."));
      console.warn("Retrying image API", { attempt, hasReferenceImages: !!context.images.length });
    }
  }
  if (!encoded) throw new Error(msg("Failed to generate image."));
  const imageBuffer = Buffer.from(encoded, "base64");
  if (await generatedImageType(imageBuffer) !== "image/png") throw new Error(msg("Failed to generate image."));
  return { imageBuffer, imageModelId: resolveImageModel(model) };
}
