import sharp from "sharp";
import type { ToolImage } from "@/lib/chat-tools";
import { prepareClaudeImage } from "@/lib/claude-image";
import { isImageExtension, MAX_NOTE_FILE_BYTES, parseNoteFileUrl, sniffImage } from "@/lib/note-file-keys";
import type { AdapterPage, PageImageContext } from "@/lib/page-ai/adapter";
import { readStoredImage } from "@/lib/storage";
import { elementBounds, quoteId, rowsOf, type Box } from "@/lib/whiteboard/ai-layout";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import { storedToScene, type WhiteboardElement } from "@/lib/whiteboard/scene";

// 文字だけのページ読み取りと同じツールで、画像を分けて読めるようにする。
const PER_READ = 8;
const MAX_IMAGE_BYTES = 1024 * 1024;
const ids = (values: string[]) => `[${values.map(quoteId).join(", ")}]`;

// Excalidraw の crop は向き補正済みの原画像のピクセル座標。壊れていても元の全体は渡さない。
export function cropRegion(crop: unknown, bounds?: { width: number; height: number }) {
  if (crop == null) return null;
  const { x, y, width, height } = crop as Record<string, number>;
  // 端を元の位置まで戻すと、浮動小数点の誤差で 0 がわずかに負になることがある。
  if (![x, y, width, height].every(Number.isFinite) || x < -1e-6 || y < -1e-6) return false;
  const left = Math.ceil(Math.max(0, x));
  const top = Math.ceil(Math.max(0, y));
  const right = Math.max(0, x) + width, bottom = Math.max(0, y) + height;
  // Clamping a materially oversized crop would stretch the remaining pixels
  // across the element and could move hidden content into a visible frame.
  if (bounds && (right > bounds.width + 1e-6 || bottom > bounds.height + 1e-6)) return false;
  if (Math.floor(right) <= left || Math.floor(bottom) <= top) return false;
  return { left, top, width: Math.floor(right) - left, height: Math.floor(bottom) - top };
}

// 枠の外にはみ出した部分は白板上でも見えない。画像の中心を基準に、反転・回転後の位置を枠内の座標に移す。
function frameClip(el: WhiteboardElement, box: Box, frame?: Box) {
  if (!frame) return null;
  const { width, height } = box;
  if (!width || !height || !frame.width || !frame.height) return false;
  const angle = typeof el.angle === "number" ? el.angle : 0;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const x = box.x + width / 2 - frame.x, y = box.y + height / 2 - frame.y;
  const dx = (Math.abs(cos) * width + Math.abs(sin) * height) / 2;
  const dy = (Math.abs(sin) * width + Math.abs(cos) * height) / 2;
  if (x + dx <= 0 || x - dx >= frame.width || y + dy <= 0 || y - dy >= frame.height) return false;
  if (x >= dx && x + dx <= frame.width && y >= dy && y + dy <= frame.height) return null;
  const scale = Array.isArray(el.scale) ? el.scale : [];
  return { x, y, cos, sin, w: scale[0] === -1 ? -width : width, h: scale[1] === -1 ? -height : height,
    right: frame.width, bottom: frame.height };
}
type FrameClip = NonNullable<Exclude<ReturnType<typeof frameClip>, false>>;

// 回転していると切り口が斜めになるので、外接矩形だけでなく枠外の画素も消す。
async function clipToFrame(image: sharp.Sharp, clip: FrameClip) {
  const { data, info: { width, height, channels } } = await image.raw().toBuffer({ resolveWithObject: true });
  let left = width, top = height, right = 0, bottom = 0;
  for (let row = 0; row < height; row++) {
    const v = ((row + 0.5) / height - 0.5) * clip.h;
    for (let col = 0; col < width; col++) {
      const u = ((col + 0.5) / width - 0.5) * clip.w;
      const x = clip.x + u * clip.cos - v * clip.sin;
      const y = clip.y + u * clip.sin + v * clip.cos;
      if (x >= 0 && x < clip.right && y >= 0 && y < clip.bottom) {
        left = Math.min(left, col);
        top = Math.min(top, row);
        right = Math.max(right, col + 1);
        bottom = Math.max(bottom, row + 1);
      } else {
        const i = (row * width + col) * channels;
        data.fill(255, i, i + channels);
      }
    }
  }
  if (!right) return null;
  return sharp(data, { raw: { width, height, channels } }).extract({ left, top, width: right - left, height: bottom - top });
}

async function imageCopy(path: string, crop: unknown, clip: FrameClip | null, background: string, { budget, signal }: PageImageContext) {
  const bytes = await readStoredImage(path, MAX_NOTE_FILE_BYTES, signal);
  if (signal?.aborted || !sniffImage(bytes)) return null;
  // 実データをデコードし、GIF は先頭フレームのみ、位置情報などのメタデータを除いて渡す。
  const image = sharp(bytes, { limitInputPixels: 80_000_000 }).autoOrient();
  if (crop != null) {
    const bounds = (await image.metadata()).autoOrient;
    budget.imageSizes.set(path, bounds);
    const bounded = cropRegion(crop, bounds);
    if (!bounded) return null;
    image.extract(bounded);
  }
  image.resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true,
    ...(clip ? { kernel: sharp.kernel.nearest, fastShrinkOnLoad: false } : {}) }).flatten({ background });
  const visible = clip ? await clipToFrame(image, clip) : image;
  if (!visible || signal?.aborted) return null;
  const copy = await visible.jpeg({ quality: 88, chromaSubsampling: "4:4:4" }).toBuffer();
  if (signal?.aborted) return null;
  if (copy.byteLength <= MAX_IMAGE_BYTES) return copy;
  return (await prepareClaudeImage(copy, "image/jpeg", MAX_IMAGE_BYTES)).buffer;
}

export async function readWhiteboardImages(page: AdapterPage, context: PageImageContext) {
  const { userId, budget, signal } = context;
  const { elements, files, appState } = storedToScene(page.data);
  const color = appState.viewBackgroundColor;
  const background = color && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color) ? color : "#fff";
  const pictures = elements.filter(el => el.type === "image" && el.opacity !== 0 && !formulaDataOf(el.customData));
  if (!pictures.length) return null;
  const focus = new Map(page.focusIds?.map((id, i) => [id, i]));
  const frames = new Map(elements.filter(el => el.type === "frame").map(el => [el.id, elementBounds(el)]));
  // ids と選区は要素または枠を指す。指定したもの以外の画像を巻き込まない。
  const targets = rowsOf(pictures.flatMap(el => {
    const frame = typeof el.frameId === "string" && frames.has(el.frameId) ? el.frameId : "";
    const rank = focus.get(el.id) ?? focus.get(frame);
    return focus.size && rank === undefined ? [] : [{ el, rank: rank ?? 0, box: elementBounds(el) }];
  })).flat().sort((a, b) => a.rank - b.rank);

  const batch = new Map<string, { id: string; copy: Buffer }>();
  let batchBytes = 0;
  const failed: string[] = [];
  const failedKeys = new Set<string>();
  const next: string[] = [];
  const repeated = new Map<string, string>();
  let limited = false;
  let attempts = 0;
  for (const { el, box } of targets) {
    if (signal?.aborted) return null;
    const file = typeof el.fileId === "string" && Object.hasOwn(files, el.fileId) ? files[el.fileId] : null;
    const ref = parseNoteFileUrl(file?.dataURL);
    if (!ref || ref === "empty" || ref.ownerId !== userId || !isImageExtension(ref.extension)) {
      failed.push(el.id);
      continue;
    }
    const crop = cropRegion(el.crop, budget.imageSizes.get(ref.path));
    if (crop === false) {
      failed.push(el.id);
      continue;
    }
    const clip = frameClip(el, box, typeof el.frameId === "string" ? frames.get(el.frameId) : undefined);
    if (clip === false) continue;
    const key = JSON.stringify([page.id, ref.path, crop, clip, background]);
    if (batch.has(key) || budget.sent.has(key)) {
      repeated.set(el.id, key);
      continue;
    }
    // 先頭の一組が全部壊れていても、同じ引数でもう一度読めばその次へ進める。
    if (failedKeys.has(key) || budget.failed.has(key)) {
      failed.push(el.id);
      continue;
    }
    const remaining = budget.remainingBytes - batchBytes;
    if (budget.sent.size + batch.size >= budget.maxImages || remaining < 1024) {
      limited = true;
      break;
    }
    if (attempts >= PER_READ) {
      next.push(el.id);
      if (next.length >= PER_READ) break;
      continue;
    }
    attempts++;
    // 欠損・破損した 1 枚があっても、ほかの画像とページ本文は返す。
    const copy = await imageCopy(ref.path, el.crop, clip, background, context).catch(() => null);
    if (!copy) {
      // A rejected out-of-bounds crop may round to the same pixel box as a
      // valid one. Only remember a decode failure against that shared key.
      if (cropRegion(el.crop, budget.imageSizes.get(ref.path)) !== false) failedKeys.add(key);
      failed.push(el.id);
      continue;
    }
    // 残りわずかな枠に合わせて読めないほど縮めたり、破損したファイルとして記録したりしない。
    if (copy.byteLength > remaining) {
      limited = true;
      break;
    }
    batch.set(key, { id: el.id, copy });
    batchBytes += copy.byteLength;
  }

  // 並列の読み取りが完了した分も含めて最後に残量を確認し、結果を返すときだけ消費する。
  if (signal?.aborted) return null;
  for (const key of failedKeys) budget.failed.add(key);
  const images: ToolImage[] = [];
  const attached: string[] = [];
  for (const [key, { id, copy }] of batch) {
    if (budget.sent.has(key)) {
      repeated.set(id, key);
      continue;
    }
    if (budget.sent.size >= budget.maxImages || copy.byteLength > budget.remainingBytes) {
      limited = true;
      break;
    }
    budget.remainingBytes -= copy.byteLength;
    budget.sent.set(key, id);
    attached.push(id);
    images.push({ mimeType: "image/jpeg", base64: copy.toString("base64") });
  }
  // 前の組で説明済みの ID が、今回初めて見つかった重複や失敗の説明を押し出さないようにする。
  const reportedKey = (id: string) => JSON.stringify([page.id, id]);
  for (const id of attached) budget.reported.add(reportedKey(id));
  function report(values: string[], describe = quoteId) {
    const fresh: string[] = [], known: string[] = [];
    for (const id of values) {
      const group = budget.reported.has(reportedKey(id)) ? known : fresh;
      if (group.length < PER_READ) group.push(id);
      if (fresh.length >= PER_READ) break;
    }
    const shown = [...fresh, ...known].slice(0, PER_READ);
    for (const id of shown) budget.reported.add(reportedKey(id));
    const omitted = values.length - shown.length;
    return `[${shown.map(describe).join(", ")}]${omitted ? ` (and ${omitted} more)` : ""}`;
  }
  const duplicates = [...repeated.keys()].filter(id => budget.sent.has(repeated.get(id)!));
  const sameAs = (id: string) => {
    const original = budget.sent.get(repeated.get(id)!)!;
    return original === id ? quoteId(id) : `${quoteId(id)} (same as ${quoteId(original)})`;
  };
  const text = [
    attached.length && `Whiteboard images attached in order by element ID: ${ids(attached)}. These show the images themselves, without separate canvas annotations.`,
    duplicates.length && `Already provided in this answer: ${report(duplicates, sameAs)}.`,
    failed.length && `Could not load images for ${report(failed)}.`,
    limited ? "Image limit reached for this answer. Say which parts you could not inspect." :
      next.length && `For the next batch repeat read_note with the same arguments, or request specific images. Next element IDs: ${ids(next)}.`,
    focus.size && targets.length < pictures.length && "Other images are outside this selection. To see a specific image, pass its element ID in ids.",
  ].filter(Boolean).join("\n");
  return { images, text };
}
