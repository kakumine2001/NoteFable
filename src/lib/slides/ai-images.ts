import { cleanText, oneLine } from "@/lib/slides/ai-wizard";
import { safeSlice } from "@/lib/page-ai/clip";
import { safeImageSrc, type Deck, type ImageElement, type Slide } from "@/lib/slides/model";
import { richDocText } from "@/lib/slides/rich-text";

// クライアント側（スライド生成後の逐次配図・エディター）からも使う配図スロット操作。
// サーバー側の note-to-deck / buildAiDeck をクライアントの初期バンドルへ引き込まないよう分離している。

export type PendingSlideImageTask = { slideId: string; elementId: string; slideTitle: string; prompt: string };

function slideTitleOf(slide: Slide): string {
  const titleEl = slide.elements.find((element) => element.type === "text" && element.role === "title")
    ?? slide.elements.find((element) => element.type === "text" && richDocText(element.doc).trim());
  return titleEl?.type === "text" ? safeSlice(oneLine(richDocText(titleEl.doc)), 200) : "";
}

// まだ画像を生成していない配図タスクを Deck から取り出す（既に画像がある要素は含めない）。
export function pendingSlideImageTasks(deck: Deck): PendingSlideImageTask[] {
  const tasks: PendingSlideImageTask[] = [];
  for (const slide of deck.slides) {
    const slideTitle = slideTitleOf(slide);
    for (const element of slide.elements) {
      if (element.type === "image" && !element.src && element.pendingImagePrompt?.trim()) {
        tasks.push({
          slideId: slide.id,
          elementId: element.id,
          slideTitle,
          prompt: element.pendingImagePrompt.trim(),
        });
      }
    }
  }
  return tasks;
}

// A queued result belongs to one prompt in one slot. If either changed,
// keep the new placeholder intact so Resume can generate its own image.
export function pendingImageSlot(slide: Slide, elementId: string | undefined, prompt: string) {
  return slide.elements.find((element): element is ImageElement =>
    element.type === "image" && !element.src && (elementId === undefined || element.id === elementId)
    && !!element.pendingImagePrompt && element.pendingImagePrompt.trim() === prompt.trim());
}

// 生成できた画像を対応する空きスロットへ入れ、generated.prompt を付けて pendingImagePrompt を外す。
// 既に画像が入っている要素や見つからない要素は上書きしない（applied: false）。
export function applyGeneratedSlideImage(
  deck: Deck,
  input: { slideId: string; elementId?: string; url: string; name?: string; prompt: string; requestedPrompt?: string },
): { deck: Deck; applied: boolean } {
  const src = safeImageSrc(input.url);
  if (!src) return { deck, applied: false };
  const prompt = safeSlice(cleanText(input.prompt).trim(), 4000);
  const alt = safeSlice(oneLine(prompt || (input.name ?? "").replace(/\.[a-z0-9]+$/i, "")), 500);
  let applied = false;
  const slides = deck.slides.map((slide) => {
    if (slide.id !== input.slideId) return slide;
    const target = pendingImageSlot(slide, input.elementId, input.requestedPrompt ?? input.prompt);
    if (!target) return slide;
    applied = true;
    const elements = slide.elements.map((element) => {
      if (element.id !== target.id || element.type !== "image") return element;
      const { pendingImagePrompt: _pending, generated: _oldGenerated, ...rest } = element;
      void _pending;
      void _oldGenerated;
      return { ...rest, src, alt: rest.alt || alt, generated: { prompt } };
    });
    return { ...slide, elements };
  });
  return applied ? { deck: { ...deck, slides }, applied: true } : { deck, applied: false };
}

// 未生成の配図プロンプトをすべて消す（エディターのバナーで「閉じる / Dismiss」を押したとき）。
export function clearPendingSlideImages(deck: Deck): Deck {
  let changed = false;
  const slides = deck.slides.map((slide) => {
    let slideChanged = false;
    const elements = slide.elements.map((element) => {
      if (element.type !== "image" || !element.pendingImagePrompt) return element;
      slideChanged = true;
      changed = true;
      const { pendingImagePrompt: _pending, ...rest } = element;
      void _pending;
      return rest;
    });
    return slideChanged ? { ...slide, elements } : slide;
  });
  return changed ? { ...deck, slides } : deck;
}
