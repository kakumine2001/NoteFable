export const MAX_VOICE_DURATION_SEC = 300;
export const MAX_VOICE_AUDIO_BYTES = 4 * 1024 * 1024;

export function formatVoiceDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

// Separate words in space-delimited scripts, including consecutive dictations ending in a sentence mark.
const word = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Devanagari}\p{Nd}]/u;
function gap(left: string, right: string) {
  if (!left || !right || !word.test(right[0])) return "";
  // Look past a sentence mark and any combining accents. Keep decimal numbers intact.
  let index = left.length - 1;
  if (index > 0 && /[.,]/.test(left[index]) && /\p{Nd}/u.test(left[index - 1]) && /\p{Nd}/u.test(right[0])) return "";
  while (index >= 0 && /[.!?,:;…،؛؟।॥"’”»)]/.test(left[index])) index--;
  while (index >= 0 && /\p{M}/u.test(left[index])) index--;
  return index >= 0 && word.test(left[index]) ? " " : "";
}

export function mergeTranscribedText(
  existing: string, spoken: string, selection?: { start: number; end: number } | null,
): { text: string; cursor: number } {
  const start = Math.max(0, Math.min(existing.length, selection?.start ?? existing.length));
  const end = Math.max(start, Math.min(existing.length, selection?.end ?? start));
  const phrase = spoken.trim();
  if (!phrase) return { text: existing, cursor: start };

  const left = existing.slice(0, start);
  const right = existing.slice(end);
  const inserted = left + gap(left, phrase) + phrase;
  return { text: inserted + gap(phrase, right) + right, cursor: inserted.length };
}
