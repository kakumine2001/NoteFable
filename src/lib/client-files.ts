import { isSupportedImageMimeType } from "@/lib/image-types";
import { MAX_MULTIPART_REQUEST_BYTES, MAX_UPLOAD_FILES, MAX_UPLOAD_FILE_BYTES, MAX_UPLOAD_TOTAL_BYTES } from "@/lib/upload-limits";
import { createTranslator, type Translate } from "@/lib/i18n/translate";
import type { UploadFile } from "@/types/chat";

const english = createTranslator({});

export const ATTACHMENT_ACCEPT = "image/png,image/jpeg,image/webp,application/pdf,text/*,.md,.markdown,.json,.csv,.tsv,.txt";

type UploadCandidate = Pick<File, "name" | "type" | "size">;
type UploadOptions = { supportsImages: boolean; claudeImages: boolean };

export function formatUploadSize(bytes: number) {
  if (bytes > 0 && bytes < 0.1 * 1024 * 1024) return `${Math.max(1, Math.ceil(bytes / 1024))} KiB`;
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;
}

export function isSupportedAttachmentFile(file: Pick<File, "name" | "type">) {
  return (
    isImageMimeType(file.type) ||
    file.type.startsWith("text/") ||
    file.type === "application/pdf" ||
    /\.(md|markdown|json|csv|tsv|txt|pdf)$/i.test(file.name)
  );
}

// 値（特にファイル名）から文の区切りを推測せず、キーと値を現在の翻訳関数に直接渡す。
// 既定は英語なので、送信前の判定やサーバーでの利用には翻訳関数を渡す必要がない。
export function getUploadValidationError(files: UploadCandidate[], options: UploadOptions, t: Translate = english) {
  if (files.length > MAX_UPLOAD_FILES) return t("You can attach up to {max} files per message. Remove {extra} to continue.", { max: MAX_UPLOAD_FILES, extra: files.length - MAX_UPLOAD_FILES });
  for (const file of files) {
    if (!file.size) return t("“{name}” is empty. Choose a file with content.", { name: file.name });
    if (!file.name || file.name.length > 255) return t("The attachment filename is too long. Rename the file and try again.");
    const image = isImageMimeType(file.type);
    const supported = isSupportedAttachmentFile(file);
    if (!supported) return t("“{name}” is not supported. Choose PNG, JPEG, WEBP, PDF or a text file.", { name: file.name });
    if (image && !options.supportsImages) return t("This model cannot read images. Choose an image-capable model or turn on Create an image.");
    const limit = MAX_UPLOAD_FILE_BYTES;
    if (file.size > limit) return t("“{name}” exceeds {size} per file. Choose a smaller file.", { name: file.name, size: formatUploadSize(limit) });
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) return t("Attachments exceed {size} in total. Remove a file or choose smaller files.", { size: formatUploadSize(MAX_UPLOAD_TOTAL_BYTES) });
  return "";
}

export function getUploadRequestError(files: UploadCandidate[], message: string, t: Translate = english) {
  const encoder = new TextEncoder();
  // Only references and text enter the chat request; binaries upload separately.
  const total = files.reduce((sum, file) => sum + 4096 + encoder.encode(file.name).length, 0);
  // Allow ample room for multipart boundaries and other small form fields.
  return total + encoder.encode(message).length + 64 * 1024 > MAX_MULTIPART_REQUEST_BYTES
    ? t("This message is too large to send. Shorten the text or remove an attachment.")
    : "";
}

// Reject the whole new selection explicitly; never silently choose a subset.
export function getUploadSelectionError(current: UploadCandidate[], incoming: UploadCandidate[], options: UploadOptions, t: Translate = english) {
  if (current.length + incoming.length > MAX_UPLOAD_FILES) {
    const remaining = Math.max(0, MAX_UPLOAD_FILES - current.length);
    if (!remaining) return t("All {max} attachment slots are used. Remove a file before adding another.", { max: MAX_UPLOAD_FILES });
    return remaining === 1
      ? t("You can add 1 more file ({max} per message). None of these {count} files were added. Choose fewer files.", { max: MAX_UPLOAD_FILES, count: incoming.length })
      : t("You can add {remaining} more files ({max} per message). None of these {count} files were added. Choose fewer files.", { remaining, max: MAX_UPLOAD_FILES, count: incoming.length });
  }
  const error = getUploadValidationError([...current, ...incoming], options, t);
  return error ? t("{error} No new files were added.", { error }) : "";
}

export function isImageMimeType(mimeType: string) {
  // API が入力として扱える画像だけをプレビュー対象にする。
  return isSupportedImageMimeType(mimeType);
}

type ClipboardFileItem = Pick<DataTransferItem, "kind" | "type" | "getAsFile">;

function inferImageMimeType(name: string) {
  if (/\.png$/i.test(name)) return "image/png";
  if (/\.jpe?g$/i.test(name)) return "image/jpeg";
  if (/\.webp$/i.test(name)) return "image/webp";
  return "";
}

function defaultClipboardFileName(mimeType: string) {
  if (mimeType === "image/jpeg") return "image.jpg";
  if (mimeType === "image/webp") return "image.webp";
  if (mimeType === "image/png") return "image.png";
  if (mimeType === "application/pdf") return "document.pdf";
  if (mimeType === "text/markdown") return "clipboard.md";
  if (mimeType === "text/csv") return "clipboard.csv";
  if (mimeType === "text/tab-separated-values") return "clipboard.tsv";
  if (mimeType === "application/json") return "clipboard.json";
  if (mimeType.startsWith("text/")) return "clipboard.txt";
  return "file";
}

function normalizeClipboardFile(file: File, fallbackMimeType = ""): File {
  const trimmedName = typeof file.name === "string" ? file.name.trim() : "";
  const mimeType = file.type || fallbackMimeType || inferImageMimeType(trimmedName);
  const name = trimmedName || defaultClipboardFileName(mimeType);
  if (file.name === name && file.type === mimeType) return file;
  return new File([file], name, { type: mimeType, lastModified: file.lastModified || Date.now() });
}

export function getClipboardFiles(items: ArrayLike<ClipboardFileItem>, fallbackFiles?: ArrayLike<File>) {
  // クリップボード内の画像や対応ファイル（PDF・テキスト等）を通常の添付 File として取り出す。
  // テキストも一緒に入っている場合は対応ファイルだけを拾い、非対応ファイルだけの貼り付けは検証エラーを出せるようそのまま返す。
  const itemList = Array.from(items);
  const hasStringItem = itemList.some((item) => item.kind === "string");
  const fromItems = itemList.flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    return file ? [normalizeClipboardFile(file, item.type)] : [];
  });
  const candidates = fromItems.length
    ? fromItems
    : fallbackFiles
      ? Array.from(fallbackFiles).map((file) => normalizeClipboardFile(file))
      : [];
  if (!candidates.length) return [];
  if (!hasStringItem) return candidates;
  return candidates.filter((file) => isSupportedAttachmentFile(file));
}

export function snapshotClipboardFiles(files: File[]): Promise<File[]> {
  // 貼り付けイベント中に各 File のバイト列をメモリへ読み出し、OS のクリップボード更新や
  // 一時ファイル失効で送信時の読み取りが失敗・停滞するのを防ぐ。
  return Promise.all(
    files.map((file) => {
      const normalized = normalizeClipboardFile(file);
      if (normalized.size <= 0 || normalized.size > MAX_UPLOAD_FILE_BYTES || typeof normalized.arrayBuffer !== "function") {
        return Promise.resolve(normalized);
      }
      return normalized
        .arrayBuffer()
        .then((buffer) => new File([buffer], normalized.name, { type: normalized.type, lastModified: normalized.lastModified || Date.now() }))
        .catch(() => normalized);
    }),
  );
}

export function createUploadFile(file: File): UploadFile {
  // ブラウザが MIME type を返さないファイルもあるため、未設定時は汎用バイナリとして扱う。
  const mimeType = file.type || "application/octet-stream";

  return {
    // React の key や削除対象の識別に使う、画面内だけの一時 ID。
    id: crypto.randomUUID(),
    // 送信時に FormData へ詰める元の File オブジェクト。
    file,
    // 画像だけは送信前にサムネイル表示できるよう object URL を作る。
    previewUrl: isImageMimeType(mimeType) ? URL.createObjectURL(file) : undefined,
  };
}

export function revokeUploadPreviews(files: UploadFile[]) {
  // 画像プレビュー用の object URL はブラウザのメモリを保持する。
  // 送信完了・削除・画面破棄のタイミングで明示的に解放し、長時間利用時のメモリ増加を抑える。
  for (const file of files) {
    if (file.previewUrl) {
      URL.revokeObjectURL(file.previewUrl);
    }
  }
}
