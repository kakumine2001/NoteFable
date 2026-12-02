import { upload } from "@vercel/blob/client";
import { msg, fmt } from "@/lib/i18n/translate";
import { storageLimitErrorFrom } from "@/lib/usage-plans";

const PREPARE_TIMEOUT_MS = 30_000;
const LOCAL_UPLOAD_TIMEOUT_MS = 60_000;
const SMALL_PLAIN_UPLOAD_TIMEOUT_MS = 30_000;
const LARGE_PLAIN_UPLOAD_TIMEOUT_MS = 60_000;
const STREAM_INITIAL_TIMEOUT_MS = 15_000;
const STREAM_STALL_TIMEOUT_MS = 45_000;
// 小さいファイルまで multipart にすると 3 往復（create / upload / complete）とストリーム分割が余計に走るため、5 MiB 超だけ分ける。
const MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;
// @vercel/blob の onUploadProgress は Chrome で ReadableStream + duplex: "half" を使う。
// HTTP/1.1 プロキシ配下ではそれが失敗して 10 回リトライ（最大数十分）で 0% のまま止まるため、小さいファイルは通常 PUT にし、大きいファイルも 0% 停滞時にフォールバックする。
const PROGRESS_THRESHOLD_BYTES = 512 * 1024;

function isRetryableStreamUploadError(error: unknown, timedOut: boolean) {
  if (timedOut) return true;
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    return error.name === "AbortError" || /service is currently not available|failed to fetch|load failed|network/i.test(error.message);
  }
  return false;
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

async function uploadToVercelBlob(
  pathname: string,
  file: File,
  ticket: string,
  onPercentage: (percentage: number) => void,
) {
  const contentType = file.type || "application/octet-stream";
  const multipart = file.size > MULTIPART_THRESHOLD_BYTES;

  const runPlainUpload = async (timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await raceWithAbort(
        upload(pathname, file, {
          access: "private",
          handleUploadUrl: "/api/uploads",
          clientPayload: ticket,
          contentType,
          multipart,
          abortSignal: controller.signal,
        }),
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  if (file.size <= PROGRESS_THRESHOLD_BYTES) {
    await runPlainUpload(SMALL_PLAIN_UPLOAD_TIMEOUT_MS);
    return;
  }

  const controller = new AbortController();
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

  try {
    await raceWithAbort(
      upload(pathname, file, {
        access: "private",
        handleUploadUrl: "/api/uploads",
        clientPayload: ticket,
        contentType,
        multipart,
        abortSignal: controller.signal,
        onUploadProgress: ({ loaded, percentage }) => {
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
    clearTimeout(timer);
    if (!isRetryableStreamUploadError(error, timedOut)) throw error;
    if (maxLoaded > 0) onPercentage(0);
    await runPlainUpload(LARGE_PLAIN_UPLOAD_TIMEOUT_MS);
    return;
  } finally {
    clearTimeout(timer);
  }
}

export async function cleanupClientUploads(tickets: string[]) {
  if (!tickets.length) return;
  await fetch("/api/uploads", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uploads: tickets }), keepalive: true, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
}

export async function uploadChatFiles(files: File[], onProgress: (name: string, index: number, total: number, percentage: number) => void): Promise<string[]> {
  if (!files.length) return [];
  const response = await fetch("/api/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files: files.map((file) => ({ name: file.name, type: file.type, size: file.size })) }),
    signal: AbortSignal.timeout(PREPARE_TIMEOUT_MS),
  }).catch(() => { throw new Error(msg("Unable to upload attachments. Check your connection and try sending again.")); });
  const body = await response.json().catch(() => ({ error: msg("Unable to prepare attachments. Try sending again.") }));
  // 容量が足りないときは StorageLimitError（画面がログインやアップグレードを勧める）。
  if (!response.ok) throw storageLimitErrorFrom(response.status, body) ?? new Error(body.error ?? msg("Unable to start attachment upload."));
  const uploads = body.uploads as { path: string; ticket: string }[];
  if (!Array.isArray(uploads) || uploads.length !== files.length) throw new Error(msg("Invalid upload response."));
  const tickets = uploads.map((item) => item.ticket);
  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      onProgress(file.name, index + 1, files.length, 0);
      if (body.mode === "local") {
        const result = await fetch(`/api/uploads/local?ticket=${encodeURIComponent(uploads[index].ticket)}`, {
          method: "PUT",
          body: file,
          signal: AbortSignal.timeout(LOCAL_UPLOAD_TIMEOUT_MS),
        });
        if (!result.ok) throw new Error(fmt("Upload failed: {name}. Please try again.", { name: file.name }));
      } else {
        await uploadToVercelBlob(uploads[index].path, file, uploads[index].ticket, (percentage) => {
          onProgress(file.name, index + 1, files.length, percentage);
        });
      }
      onProgress(file.name, index + 1, files.length, 100);
    }
    return tickets;
  } catch {
    await cleanupClientUploads(tickets);
    throw new Error(msg("Unable to upload attachments. Check your connection and try sending again."));
  }
}

// 利用者の添付ファイルと自動キャプチャした選区画像をまとめて 1 回の容量チェック・アップロードに掛ける。
// 合算すると容量上限やアップロード失敗に引っかかるときは選区画像だけを外し、利用者の添付だけで送り直す。
export async function uploadChatFilesWithSelection(
  files: File[],
  selectionFile: File | null,
  onProgress: (name: string, index: number, total: number, percentage: number) => void,
): Promise<{ tickets: string[]; selectionDropped: boolean }> {
  if (!selectionFile) {
    return { tickets: await uploadChatFiles(files, onProgress), selectionDropped: false };
  }
  try {
    const tickets = await uploadChatFiles([...files, selectionFile], onProgress);
    return { tickets, selectionDropped: false };
  } catch {
    return {
      tickets: files.length ? await uploadChatFiles(files, onProgress) : [],
      selectionDropped: true,
    };
  }
}
