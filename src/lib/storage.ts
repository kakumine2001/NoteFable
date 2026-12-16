import { randomUUID } from "crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "fs/promises";
import { Readable } from "node:stream";
import path from "path";
import { optionalEnv } from "@/lib/env";
import { msg } from "@/lib/i18n/translate";

// 保存時に MIME type から拡張子を決めるための対応表。
const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

// 保存先が環境変数で指定されていない場合のデフォルトルート。
const DEFAULT_STORAGE_ROOT = path.join("data", "storage");

function getStorageRoot() {
  // NOTEFABLE_STORAGE_DIR があれば、画像保存先としてそれを使う。
  const configuredRoot = optionalEnv("NOTEFABLE_STORAGE_DIR");

  if (!configuredRoot) {
    return DEFAULT_STORAGE_ROOT;
  }

  if (path.isAbsolute(configuredRoot)) {
    // 絶対パス指定はそのまま保存先にする。
    return configuredRoot;
  }

  // 相対パス指定はアプリの実行ディレクトリ基準で扱う。
  return configuredRoot;
}

function hasVercelBlobToken() {
  return Boolean(optionalEnv("BLOB_READ_WRITE_TOKEN"));
}

function assertStorageConfigured() {
  if (process.env.VERCEL === "1" && !hasVercelBlobToken()) {
    throw new Error(
      "BLOB_READ_WRITE_TOKEN is required on Vercel for image storage.",
    );
  }
}

function normalizeStoragePath(storagePath: string) {
  // 画像取得 API は DB に保存されたパスをもとにファイルを読む。
  // 絶対パスや .. を含むパスを拒否し、保存領域の外にあるファイルを読めないようにする。
  const normalized = path.normalize(storagePath);

  if (path.isAbsolute(normalized) || normalized.startsWith("..")) {
    throw new Error("Invalid storage path.");
  }

  return normalized;
}

export function getImageExtension(mimeType: string) {
  // 未知の画像 MIME type は .bin に倒し、拡張子から形式を断定しない。
  return IMAGE_EXTENSIONS[mimeType] ?? ".bin";
}

// チャットの画像の保存先。日付ごとのフォルダに分け、ファイル名は UUID にする。
// DB には storage root からの相対パスだけを保存し、環境ごとの保存先変更に追従しやすくする。
export function newChatImagePath(mimeType: string, date = new Date()) {
  const folder = [
    "images",
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("/");
  return `${folder}/${randomUUID()}${getImageExtension(mimeType)}`;
}

export async function writeStoredImage(buffer: Buffer, mimeType: string) {
  return writeStoredImageAt(newChatImagePath(mimeType), buffer, mimeType);
}

// 保存先を呼び出し側で決める版。書き込み前にパスを DB に登録したい場合に使う。
export async function writeStoredImageAt(storagePath: string, buffer: Buffer, mimeType: string) {
  const relativePath = normalizeStoragePath(storagePath);

  if (hasVercelBlobToken()) {
    const { put } = await import("@vercel/blob");
    await put(relativePath.replace(/\\/g, "/"), buffer, {
      access: "private",
      contentType: mimeType,
      addRandomSuffix: false,
    });
    return relativePath.replace(/\\/g, "/");
  }

  assertStorageConfigured();
  const absolutePath = path.join(/*turbopackIgnore: true*/ getStorageRoot(), relativePath);

  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, buffer);

  return relativePath.replace(/\\/g, "/");
}

// 保存先にその画像が無い（Blob の 404、ローカルの ENOENT）。一時的な読み取りの失敗（通信・権限など）と区別したい呼び出し側が使う。
export class StoredImageNotFoundError extends Error {}

async function openBlobStream(safePath: string, signal?: AbortSignal, useCache = true) {
  const { get } = await import("@vercel/blob");
  const blobPath = safePath.replace(/\\/g, "/");
  const result = await get(blobPath, { access: "private", useCache, abortSignal: signal });
  if (!result) throw new StoredImageNotFoundError(msg("Stored image not found."));
  if (result.statusCode !== 200) throw new Error(msg("Stored image not found."));
  return result.stream;
}

// Same-origin fallback for clients unable to follow the signed redirect.
export async function openStoredImageStream(storagePath: string, signal?: AbortSignal) {
  const safePath = normalizeStoragePath(storagePath);
  signal?.throwIfAborted();
  if (hasVercelBlobToken()) return openBlobStream(safePath, signal, false);

  assertStorageConfigured();
  // Open before sending headers so a missing file can still return 404.
  const file = await open(path.join(/*turbopackIgnore: true*/ getStorageRoot(), safePath)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new StoredImageNotFoundError(msg("Stored image not found."));
    throw error;
  });
  try {
    signal?.throwIfAborted();
    return Readable.toWeb(file.createReadStream({ signal })) as ReadableStream<Uint8Array>;
  } catch (error) {
    await file.close().catch(() => {});
    throw error;
  }
}

export async function readStoredImage(storagePath: string, maxBytes?: number, signal?: AbortSignal) {
  const safePath = normalizeStoragePath(storagePath);
  signal?.throwIfAborted();

  if (hasVercelBlobToken()) {
    const reader = (await openBlobStream(safePath, signal)).getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxBytes !== undefined && size > maxBytes) { await reader.cancel(); throw new Error(msg("Stored file exceeds its declared size.")); }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    } finally { reader.releaseLock(); }
  }

  assertStorageConfigured();
  const buffer = await readFile(path.join(/*turbopackIgnore: true*/ getStorageRoot(), safePath), { signal }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new StoredImageNotFoundError(msg("Stored image not found."));
    throw error;
  });
  if (maxBytes !== undefined && buffer.length > maxBytes) throw new Error(msg("Stored file exceeds its declared size."));
  return buffer;
}

export async function deleteStoredImage(storagePath: string) {
  // 参照されなくなった画像を消す。既に存在しない場合も成功として扱う。
  const safePath = normalizeStoragePath(storagePath).replace(/\\/g, "/");
  forgetReadGrants(safePath);

  if (hasVercelBlobToken()) {
    const { del } = await import("@vercel/blob");
    await del(safePath);
    return;
  }

  assertStorageConfigured();
  await rm(path.join(/*turbopackIgnore: true*/ getStorageRoot(), safePath), { force: true });
}

// 1 人の利用者のフォルダ（"note-files/<利用者 ID>/" など）をまとめて消す。アカウント削除だけが使う。
// prefix は必ず "/" で終わる利用者ごとのフォルダにする（別の利用者の ID が前方一致で巻き込まれないように）。
export async function deleteStoredPrefix(prefix: string) {
  const safePrefix = normalizeStoragePath(prefix).replace(/\\/g, "/");
  if (!prefix.endsWith("/") || safePrefix.split("/").filter(Boolean).length < 2) throw new Error("Invalid storage prefix.");
  const folder = safePrefix.endsWith("/") ? safePrefix : `${safePrefix}/`;
  forgetReadGrants(folder, true);

  if (hasVercelBlobToken()) {
    const { del, list } = await import("@vercel/blob");
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: folder, cursor, limit: 1000 });
      if (page.blobs.length) await del(page.blobs.map((blob) => blob.url));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return;
  }

  assertStorageConfigured();
  await rm(path.join(/*turbopackIgnore: true*/ getStorageRoot(), folder), { recursive: true, force: true });
}

// ---- 1 枚だけを読める短い期限の URL（Private Blob の署名付き URL）----
// 署名の発行は Blob API への往復（issueSignedToken）なので、同じ画像の URL はしばらく使い回す（このインスタンスのメモリだけ）。
// 期限は 5 分のまま。使い回すのは残りが十分ある間（発行から 210 秒まで、残り 90 秒以上）だけ。
// 鍵は保存先のパスで、所有者の確認は呼び出し側（各ルート）が毎回これより前に行う。ワイルドカードの読み取りは発行しない。
const READ_URL_TTL_MS = 5 * 60 * 1000;
const READ_URL_REUSE_MIN_REMAINING_MS = 90 * 1000;
const READ_URL_CACHE_MAX_ENTRIES = 500;
// 転送（302）をブラウザが覚えてよい時間の上限と、URL の期限までに残しておく余裕。
export const READ_REDIRECT_MAX_AGE_SECONDS = 240;
const READ_REDIRECT_EXPIRY_MARGIN_MS = 60 * 1000;

export type StoredImageReadGrant = { url: string; expiresAt: number };

// 古いものから消す（Map は入れた順。使ったら入れ直して最後へ）。
const readGrants = new Map<string, StoredImageReadGrant>();
const pendingGrants = new Map<string, Promise<StoredImageReadGrant>>();

function rememberReadGrant(pathname: string, grant: StoredImageReadGrant, now: number) {
  readGrants.delete(pathname);
  readGrants.set(pathname, grant);
  if (readGrants.size <= READ_URL_CACHE_MAX_ENTRIES) return;
  // もう使い回せないものを先に捨て、まだ多ければ古い順に捨てる。
  for (const [key, value] of readGrants) {
    if (value.expiresAt - now < READ_URL_REUSE_MIN_REMAINING_MS) readGrants.delete(key);
  }
  for (const key of readGrants.keys()) {
    if (readGrants.size <= READ_URL_CACHE_MAX_ENTRIES) break;
    readGrants.delete(key);
  }
}

// 消した画像（とフォルダ）の URL は使い回さない。発行中のものも、出来上がっても覚えない。
function forgetReadGrants(pathname: string, isPrefix = false) {
  const matches = (key: string) => (isPrefix ? key.startsWith(pathname) : key === pathname);
  for (const key of [...readGrants.keys()]) if (matches(key)) readGrants.delete(key);
  for (const key of [...pendingGrants.keys()]) if (matches(key)) pendingGrants.delete(key);
}

async function issueReadGrant(pathname: string, fresh = false): Promise<StoredImageReadGrant> {
  const { issueSignedToken, presignUrl } = await import("@vercel/blob");
  const validUntil = Date.now() + READ_URL_TTL_MS;
  const token = await issueSignedToken({ pathname, operations: ["get"], validUntil });
  const { presignedUrl } = await presignUrl(token, {
    operation: "get", pathname, access: "private", validUntil, ...(fresh && { useCache: false }),
  });
  return { url: presignedUrl, expiresAt: validUntil };
}

// Call only after ownership has been checked. Scope the read grant to one image.
// 同じ画像の、残りが十分ある URL があればそれを返す（同時の発行は 1 回にまとめる）。ローカルの保存先では null。
export async function getStoredImageReadGrant(storagePath: string, options?: { fresh?: boolean }): Promise<StoredImageReadGrant | null> {
  if (!hasVercelBlobToken()) return null;
  const pathname = normalizeStoragePath(storagePath).replace(/\\/g, "/");
  if (pathname.includes("*")) throw new Error("Wildcard image reads are not allowed.");
  if (options?.fresh) return issueReadGrant(pathname, true);
  const now = Date.now();
  const cached = readGrants.get(pathname);
  if (cached && cached.expiresAt - now >= READ_URL_REUSE_MIN_REMAINING_MS) {
    rememberReadGrant(pathname, cached, now);
    return cached;
  }
  if (cached) readGrants.delete(pathname);
  const pending = pendingGrants.get(pathname);
  if (pending) return pending;
  const issuing = issueReadGrant(pathname);
  pendingGrants.set(pathname, issuing);
  try {
    const grant = await issuing;
    // 発行中に消された（forgetReadGrants）なら覚えない。
    if (pendingGrants.get(pathname) === issuing) rememberReadGrant(pathname, grant, Date.now());
    return grant;
  } finally {
    if (pendingGrants.get(pathname) === issuing) pendingGrants.delete(pathname);
  }
}

export async function getStoredImageReadUrl(storagePath: string) {
  return (await getStoredImageReadGrant(storagePath))?.url ?? null;
}

// 所有者を確かめたあとの、その 1 枚への転送。ブラウザ自身のキャッシュにだけ（private）、URL の期限の 60 秒前まで
// （最長 240 秒）覚えさせ、Cookie（身元）が変われば使わせない（Vary: Cookie）。共有キャッシュ（public / s-maxage）には載せない。
export function storedImageRedirect(grant: StoredImageReadGrant, now = Date.now(), options?: { noStore?: boolean }) {
  const maxAge = Math.min(READ_REDIRECT_MAX_AGE_SECONDS, Math.floor((grant.expiresAt - now - READ_REDIRECT_EXPIRY_MARGIN_MS) / 1000));
  return new Response(null, {
    status: 302,
    headers: {
      Location: grant.url,
      "Cache-Control": !options?.noStore && maxAge > 0 ? `private, max-age=${maxAge}` : "private, no-store",
      Vary: "Cookie",
      "Referrer-Policy": "no-referrer",
    },
  });
}

// テスト用：使い回しの URL を全部忘れる。
export function resetStoredImageReadGrants() {
  readGrants.clear();
  pendingGrants.clear();
}

// Blob のトークンがあるのに Vercel の本番・プレビュー以外で動いている（ローカル開発が本番と同じファイル置き場を使っている）。
// このときは自分の DB に無いファイルも置き場にあるので、置き場の一覧をもとに消したり数えたりしない（stored-files.ts）。
export function sharesForeignStorage() {
  if (!hasVercelBlobToken()) return false;
  const env = process.env.VERCEL_ENV;
  return env !== "production" && env !== "preview";
}

export type StoredFileListing = { path: string; size: number; uploadedAt: Date };

// 登録前の古いファイルだけ、内容をダウンロードせずに存在とサイズを確かめる。
// 一時的な障害や権限エラーを「消えた」と取り違えない。
export async function storedFileMetadata(storagePath: string): Promise<StoredFileListing | null> {
  const safePath = normalizeStoragePath(storagePath).replace(/\\/g, "/");
  if (hasVercelBlobToken()) {
    const { head, BlobNotFoundError } = await import("@vercel/blob");
    try {
      const { pathname, size, uploadedAt } = await head(safePath, { abortSignal: AbortSignal.timeout(3000) });
      return pathname === safePath ? { path: safePath, size, uploadedAt } : null;
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }
  assertStorageConfigured();
  try {
    const info = await stat(path.join(/*turbopackIgnore: true*/ getStorageRoot(), safePath));
    return info.isFile() ? { path: safePath, size: info.size, uploadedAt: info.mtime } : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

// prefix（"note-files/" など、"/" で終わるフォルダ）の下のファイルを、cursor の続きから最大 limit 件返す。
// 次がなければ cursor は undefined。ファイル置き場の記録の棚卸しと、置き去りの一時ファイルの掃除が使う。
export async function listStoredFiles(prefix: string, cursor?: string, limit = 1000): Promise<{ files: StoredFileListing[]; cursor?: string }> {
  const folder = normalizeStoragePath(prefix).replace(/\\/g, "/");
  if (!prefix.endsWith("/")) throw new Error("Invalid storage prefix.");
  const safeFolder = folder.endsWith("/") ? folder : `${folder}/`;

  if (hasVercelBlobToken()) {
    const { list } = await import("@vercel/blob");
    const page = await list({ prefix: safeFolder, cursor, limit });
    return {
      files: page.blobs.map((blob) => ({ path: blob.pathname, size: blob.size, uploadedAt: new Date(blob.uploadedAt) })),
      cursor: page.hasMore ? page.cursor : undefined,
    };
  }

  // ローカルのファイル置き場。パスの順に並べ、cursor は最後に返したパス（それより後から続ける）。
  assertStorageConfigured();
  const root = getStorageRoot();
  const found: StoredFileListing[] = [];
  async function walk(relative: string) {
    let entries;
    try { entries = await readdir(path.join(/*turbopackIgnore: true*/ root, relative), { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const child = `${relative}${entry.name}`;
      if (entry.isDirectory()) await walk(`${child}/`);
      else if (entry.isFile()) {
        const info = await stat(path.join(/*turbopackIgnore: true*/ root, child));
        found.push({ path: child, size: info.size, uploadedAt: info.mtime });
      }
    }
  }
  await walk(safeFolder);
  found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const rest = cursor ? found.filter((file) => file.path > cursor) : found;
  const files = rest.slice(0, limit);
  return { files, cursor: rest.length > limit ? files.at(-1)!.path : undefined };
}
