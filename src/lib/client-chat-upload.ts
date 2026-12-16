import { chunkLoadErrorMessage } from "@/lib/chunk-load-error";
import { msg, fmt } from "@/lib/i18n/translate";
import { MAX_UPLOAD_FILES } from "@/lib/upload-limits";
import { StorageLimitError, storageLimitErrorFrom } from "@/lib/usage-plans";
import { identityFetch } from "@/lib/web-identity";
import { isSupportedImageMimeType } from "@/lib/image-types";

type BlobClientModule = Pick<typeof import("@vercel/blob/client"), "upload">;
const defaultImportBlobClient = (): Promise<BlobClientModule> => import("@vercel/blob/client");
let importBlobClient: () => Promise<BlobClientModule> = defaultImportBlobClient;
let blobClientPromise: Promise<BlobClientModule> | null = null;

// @vercel/blob/client は初回アップロードまで読み込まず、同時アップロードでは 1 本の Promise を共有する。
// 読み込みに失敗したらキャッシュを消す（失敗した読み込みの Promise は覚えない）。
function loadBlobClient(): Promise<BlobClientModule> {
  if (!blobClientPromise) {
    // A stalled script download must not occupy every eager upload slot.
    // This deadline is shared, but cancelling one file only cancels its wait.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREPARE_TIMEOUT_MS);
    const pending = raceWithAbort(importBlobClient(), controller.signal).catch((error) => {
      if (blobClientPromise === pending) blobClientPromise = null;
      throw error;
    }).finally(() => clearTimeout(timer));
    blobClientPromise = pending;
  }
  return blobClientPromise;
}

// テスト用: 動的読み込みの差し替えとキャッシュ初期化。
export function setBlobClientLoaderForTests(loader?: () => Promise<BlobClientModule>) {
  importBlobClient = loader ?? defaultImportBlobClient;
  blobClientPromise = null;
}

const PREPARE_TIMEOUT_MS = 30_000;
const LOCAL_UPLOAD_TIMEOUT_MS = 60_000;
const SMALL_PLAIN_UPLOAD_TIMEOUT_MS = 30_000;
// 低速回線（約 100 KiB/s ≈ 0.8 Mbps）でも 20 MiB の通常 PUT が完走できるよう、サイズ比例で上限を伸ばす。
const PLAIN_UPLOAD_MIN_BYTES_PER_SECOND = 100 * 1024;
const STREAM_INITIAL_TIMEOUT_MS = 15_000;
const STREAM_STALL_TIMEOUT_MS = 45_000;
// 小さいファイルまで multipart にすると 3 往復（create / upload / complete）とストリーム分割が余計に走るため、5 MiB 超だけ分ける。
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
// @vercel/blob の onUploadProgress は Chrome で ReadableStream + duplex: "half" を使う。
// HTTP/1.1 プロキシ配下ではそれが失敗して 10 回リトライ（最大数十分）で 0% のまま止まるため、小さいファイルは通常 PUT にし、大きいファイルも 0% 停滞時にフォールバックする。
const PROGRESS_THRESHOLD_BYTES = 512 * 1024;

type PreparedUploadSlot = { path: string; ticket: string };

function plainUploadTimeoutMs(size: number) {
  return Math.max(
    SMALL_PLAIN_UPLOAD_TIMEOUT_MS,
    Math.ceil((size / PLAIN_UPLOAD_MIN_BYTES_PER_SECOND) * 1000) + SMALL_PLAIN_UPLOAD_TIMEOUT_MS,
  );
}

function isRetryableStreamUploadError(error: unknown, timedOut: boolean) {
  if (timedOut) return true;
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || /service is currently not available|failed to fetch|load failed|network/i.test(error.message);
  }
  return false;
}

// 利用者が × で外したときの中止（外からの signal）を、タイムアウト用の controller へつなぐ。
function linkAbort(external: AbortSignal | undefined, controller: AbortController) {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

function cancelledError() {
  return new DOMException("Upload cancelled.", "AbortError");
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new DOMException("Upload timed out.", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(new DOMException("Upload timed out.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// pendingImageBytes：同じ送信で一緒に保存される、上げ済みの画像の大きさ（まだ容量に数えられていない）。合わせて入るかを確かめる。
async function prepareUploadSlots(files: File[], cancel?: AbortSignal, pendingImageBytes = 0): Promise<{ mode: string; uploads: PreparedUploadSlot[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREPARE_TIMEOUT_MS);
  const unlink = linkAbort(cancel, controller);
  // 制限時間と × での中止は、応答の本文を読み終えるまで効かせる（ヘッダーだけ届いて本文が止まっても、いつまでも待たない）。
  try {
    // 識別子を発行しうる要求なので、確立前は 1 本ずつ送る（web-identity.ts）。初めての訪問で何件も同時に上げても、
    // それぞれが別の匿名の利用者を作って凭证の持ち主が食い違わないようにする。
    const response = await identityFetch("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: files.map((file) => ({ name: file.name, type: file.type, size: file.size })),
        ...(pendingImageBytes > 0 ? { pendingImageBytes } : {}),
      }),
      signal: controller.signal,
    }).catch(() => {
      if (cancel?.aborted) throw cancelledError();
      throw new Error(msg("Unable to upload attachments. Check your connection and try sending again."));
    });
    const body = await response.json().catch(() => {
      if (cancel?.aborted) throw cancelledError();
      return { error: msg("Unable to prepare attachments. Try sending again.") };
    });
    // 容量が足りないときは StorageLimitError（画面がログインやアップグレードを勧める）。
    if (!response.ok) throw storageLimitErrorFrom(response.status, body) ?? new Error(body.error ?? msg("Unable to start attachment upload."));
    const uploads = body.uploads as PreparedUploadSlot[];
    if (!Array.isArray(uploads) || uploads.length !== files.length) throw new Error(msg("Invalid upload response."));
    return { mode: body.mode, uploads };
  } finally {
    clearTimeout(timer);
    unlink();
  }
}

async function uploadToVercelBlob(
  slot: PreparedUploadSlot,
  file: File,
  onPercentage: (percentage: number) => void,
  onReplacementSlot: (replacement: PreparedUploadSlot) => void,
  blobClient: Promise<BlobClientModule>,
  cancel?: AbortSignal,
  pendingImageBytes = 0,
) {
  const { upload } = await (cancel ? raceWithAbort(blobClient, cancel) : blobClient);
  if (cancel?.aborted) throw cancelledError();
  const contentType = file.type || "application/octet-stream";
  const multipart = file.size > MULTIPART_THRESHOLD_BYTES;

  const runPlainUpload = async (target: PreparedUploadSlot, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const unlink = linkAbort(cancel, controller);
    try {
      await raceWithAbort(
        upload(target.path, file, {
          access: "private",
          handleUploadUrl: "/api/uploads",
          clientPayload: target.ticket,
          contentType,
          multipart,
          abortSignal: controller.signal,
        }),
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
      unlink();
    }
    if (cancel?.aborted) throw cancelledError();
  };

  if (file.size <= PROGRESS_THRESHOLD_BYTES) {
    await runPlainUpload(slot, SMALL_PLAIN_UPLOAD_TIMEOUT_MS);
    return;
  }

  const controller = new AbortController();
  let active = true;
  let timedOut = false;
  let maxLoaded = 0;
  let timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, STREAM_INITIAL_TIMEOUT_MS);
  const resetTimer = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  const unlink = linkAbort(cancel, controller);

  try {
    await raceWithAbort(
      upload(slot.path, file, {
        access: "private",
        handleUploadUrl: "/api/uploads",
        clientPayload: slot.ticket,
        contentType,
        multipart,
        abortSignal: controller.signal,
        onUploadProgress: ({ loaded, percentage }) => {
          // @vercel/blob の single-PUT は throttle の遅延コールバックを完了後に発火することがある。
          // 完了後・中断後の通知は無視し、入力欄のアップロード表示が再点灯してロックされないようにする。
          if (!active) return;
          if (loaded > maxLoaded) {
            maxLoaded = loaded;
            resetTimer(STREAM_STALL_TIMEOUT_MS);
          }
          onPercentage(Math.round(percentage));
        },
      }),
      controller.signal,
    );
  } catch (error) {
    active = false;
    clearTimeout(timer);
    unlink();
    // 利用者が外した（中止した）ときは、取り直さずにそのまま終える。
    if (cancel?.aborted) throw cancelledError();
    if (!isRetryableStreamUploadError(error, timedOut)) throw error;
    if (maxLoaded > 0) onPercentage(0);
    // 1 回目が Blob 側で遅れて完了していても allowOverwrite: false に衝突しないよう、新しいアップロード先を取り直す。
    const prepared = await prepareUploadSlots([file], cancel, pendingImageBytes);
    const replacement = prepared.uploads[0];
    onReplacementSlot(replacement);
    await runPlainUpload(replacement, plainUploadTimeoutMs(file.size));
    return;
  } finally {
    active = false;
    clearTimeout(timer);
    unlink();
  }
  if (cancel?.aborted) throw cancelledError();
}

export async function cleanupClientUploads(tickets: string[]) {
  const unique = Array.from(new Set(tickets.filter(Boolean)));
  if (!unique.length) return;
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_UPLOAD_FILES) {
    batches.push(unique.slice(offset, offset + MAX_UPLOAD_FILES));
  }
  await Promise.all(
    batches.map((batch) =>
      fetch("/api/uploads", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploads: batch }),
        keepalive: true,
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined),
    ),
  );
}

// 入力欄で添付した 1 件を、送信を待たずに上げる（eager-uploads.ts から呼ぶ）。凭证の取得から Blob への送信までを 1 件ずつ行うので、
// 何件かを同時に上げられ、1 件だけをやり直せる。signal で中止すると（× で外した）、取得済みの一時ファイルも片付けて AbortError を投げる。
export async function uploadChatFile(
  file: File,
  { signal, onProgress, pendingImageBytes }: { signal?: AbortSignal; onProgress?: (percentage: number) => void; pendingImageBytes?: number } = {},
): Promise<{ ticket: string; path: string }> {
  if (signal?.aborted) throw cancelledError();
  // アップロード枠の確保（POST /api/uploads）と並行して @vercel/blob/client の読み込みを始める。
  // 枠の確保が失敗・中止・local モードで終わった場合に未処理の rejection にならないよう受け口だけ置く。
  const blobClient = loadBlobClient();
  blobClient.catch(() => undefined);
  const { mode, uploads } = await prepareUploadSlots([file], signal, pendingImageBytes);
  let slot = uploads[0];
  const superseded: string[] = [];
  let settled = false;
  const report = (percentage: number) => {
    if (!settled && !signal?.aborted) onProgress?.(percentage);
  };
  try {
    if (signal?.aborted) throw cancelledError();
    if (mode === "local") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), LOCAL_UPLOAD_TIMEOUT_MS);
      const unlink = linkAbort(signal, controller);
      try {
        const result = await fetch(`/api/uploads/local?ticket=${encodeURIComponent(slot.ticket)}`, { method: "PUT", body: file, signal: controller.signal });
        if (!result.ok) throw new Error(fmt("Upload failed: {name}. Please try again.", { name: file.name }));
      } finally {
        clearTimeout(timer);
        unlink();
      }
    } else {
      await uploadToVercelBlob(slot, file, report, (replacement) => {
        superseded.push(slot.ticket);
        slot = replacement;
      }, blobClient, signal, pendingImageBytes);
    }
    if (signal?.aborted) throw cancelledError();
    settled = true;
    if (superseded.length) void cleanupClientUploads(superseded);
    return { ticket: slot.ticket, path: slot.path };
  } catch (error) {
    settled = true;
    // 行き違いで上がり終わっていても使われないので、取得した一時ファイルはすべて片付ける。
    void cleanupClientUploads([slot.ticket, ...superseded]);
    if (signal?.aborted) throw cancelledError();
    if (error instanceof StorageLimitError) throw error;
    // アップロード用のコード（@vercel/blob/client）をダウンロードできなかった：同じページで送り直しても読めない。
    throw new Error(chunkLoadErrorMessage(error, msg("Unable to upload attachments. Check your connection and try sending again.")));
  }
}

// 送信のときに自動で撮った選区画像を上げる（利用者の添付は入力欄ですでに上がっている）。容量が足りない・上げられないときは
// 画像だけをあきらめ（null）、文字と利用者の添付で送る。sentFiles はこの送信の添付：その画像と合わせて容量に入るかを確かめる
// （入らなければ選区画像だけを外す。送ってから /api/chat に断られて、発言ごと戻らないように）。
export async function uploadOptionalChatFile(file: File, sentFiles: readonly File[] = [], signal?: AbortSignal): Promise<string | null> {
  const pendingImageBytes = sentFiles.filter((item) => isSupportedImageMimeType(item.type)).reduce((sum, item) => sum + item.size, 0);
  try {
    return (await uploadChatFile(file, { pendingImageBytes, signal })).ticket;
  } catch {
    return null;
  }
}
