// ノートの中に置く画像・ファイル（Notion の /image と /file 相当）の保存形式と検証。
// 保存先は「note-files/<所有者 ID>/<UUID>.<拡張子>」。所有者 ID をパスに含め、他人のキーを自分のノートに付け替えさせない。

import { MAX_STORED_FILE_BYTES } from "@/lib/usage-plans";
import { safeSlice } from "@/lib/page-ai/clip";

// 1 ファイルの上限（カバー画像と同じ。数値は usage-plans.ts にまとめてある）。
export const MAX_NOTE_FILE_BYTES = MAX_STORED_FILE_BYTES;

export const NOTE_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
};

// 画像以外に置けるファイル。実行ファイルや HTML・SVG など、開くとコードが動くものは入れない。
export const NOTE_FILE_TYPES: Record<string, string> = {
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4",
};

const IMAGE_BY_EXTENSION = Object.fromEntries(Object.entries(NOTE_IMAGE_EXTENSIONS).map(([mime, ext]) => [ext, mime]));

const KEY = /^(note-files\/([a-z0-9]{1,64})\/[0-9a-f-]{36}\.([a-z0-9]{1,5}))$/;
const URL_PREFIX = "/api/pages/files?";

export function noteFileKeyParts(key: unknown) {
  const match = typeof key === "string" ? key.match(KEY) : null;
  return match ? { path: match[1], ownerId: match[2], extension: match[3] } : null;
}

export function isImageExtension(extension: string) {
  return Object.hasOwn(IMAGE_BY_EXTENSION, extension);
}

export function noteFileContentType(extension: string) {
  return IMAGE_BY_EXTENSION[extension] ?? NOTE_FILE_TYPES[extension] ?? "application/octet-stream";
}

// 対になっていないサロゲートが残ると encodeURIComponent が URIError を投げる。
const loneSurrogates = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function cleanFileName(value: unknown) {
  const text = typeof value === "string" ? value : "";
  const base = text.split(/[\\/]/).pop() ?? "";
  return base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "").replace(loneSurrogates, "").trim();
}

// 判定には表示用に縮める前の最後の拡張子を使う（.pptx が .ppt に変わったり .txt.exe が通ったりしないように）。
export function uploadFileExtension(value: string) {
  const name = cleanFileName(value);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

// 表示用の名前は拡張子を含めて 120 文字まで。絵文字の途中では切らない。
export function safeFileName(value: unknown) {
  const name = cleanFileName(value);
  if (name.length <= 120) return name;
  const dot = name.lastIndexOf(".");
  const suffix = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
  return safeSlice(name, 120 - suffix.length).trimEnd() + suffix;
}

// Markdown のリンク ![](…) の括弧を壊さないよう、( ) もパーセントエンコードする。
function encodeParam(value: string) {
  return encodeURIComponent(value).replace(/[()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function noteFileUrl(path: string, name: string) {
  return `${URL_PREFIX}key=${encodeParam(path)}&name=${encodeParam(safeFileName(name))}`;
}

// URL 全体が parseNoteFileUrl の上限（600 文字）に収まるよう、長い（CJK などの）ファイル名を縮める。code point 単位で切り、拡張子は残す。
// 収まらなければ fallback（超えた URL は保存の検査で断られ、ページ全体が保存できなくなる）。
export function fitNoteFileName(path: string, name: string, fallback: string) {
  const raw = safeFileName(name);
  const dot = raw.lastIndexOf(".");
  const suffix = dot > 0 ? raw.slice(dot) : "";
  const base = Array.from(dot > 0 ? raw.slice(0, dot) : raw);
  for (let length = base.length; length > 0; length = length > 10 ? length - 10 : length - 1) {
    const candidate = base.slice(0, length).join("") + suffix;
    if (noteFileUrl(path, candidate).length <= 560) return candidate;
  }
  return fallback;
}

// URL の name パラメーター（表示用のファイル名）。
export function noteFileUrlName(url: string) {
  return safeFileName(new URLSearchParams(url.slice(URL_PREFIX.length)).get("name"));
}

// 自分のサービスの note-files にある「画像」の URL か（拡張子で判断。保存時に所有者も確かめる）。
export function isNoteImageUrl(value: string) {
  const parsed = parseNoteFileUrl(value);
  return parsed !== null && parsed !== "empty" && isImageExtension(parsed.extension);
}

// ブロックに保存してよい URL か。空文字（アップロード前の空ブロック）か、自分のサービスの note-files の URL だけ。
export function parseNoteFileUrl(value: unknown): { path: string; ownerId: string; extension: string } | "empty" | null {
  if (value === "") return "empty";
  if (typeof value !== "string" || !value.startsWith(URL_PREFIX) || value.length > 600) return null;
  const params = new URLSearchParams(value.slice(URL_PREFIX.length));
  if ([...params.keys()].some((key) => key !== "key" && key !== "name")) return null;
  return noteFileKeyParts(params.get("key"));
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function hasBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.length < offset + expected.length) return false;
  for (let index = 0; index < expected.length; index++) {
    if (bytes[offset + index] !== expected[index]) return false;
  }
  return true;
}

// ページカバー画像として受け付ける形式。拡張子ではなく先頭バイトで判定する。
// クライアント側のバンドルに Buffer のポリフィルを引き込まないよう、Uint8Array のバイト比較だけで実装する（Node の Buffer も Uint8Array）。
export function sniffImage(buffer: Uint8Array): string | null {
  if (hasBytesAt(buffer, 0, PNG_SIGNATURE)) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (
    buffer.length >= 6
    && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
    && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61
  ) return "image/gif";
  if (
    buffer.length >= 12
    && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) return "image/webp";
  return null;
}
