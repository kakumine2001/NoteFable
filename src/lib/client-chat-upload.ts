import { upload } from "@vercel/blob/client";
import { msg, fmt } from "@/lib/i18n/translate";
import { MAX_UPLOAD_FILES } from "@/lib/upload-limits";
import { StorageLimitError, storageLimitErrorFrom } from "@/lib/usage-plans";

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

async function prepareUploadSlots(files: File[]): Promise<{ mode: string; uploads: PreparedUploadSlot[] }> {
  const response = await fetch("/api/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files: files.map((file) => ({ name: file.name, type: file.type, size: file.size })) }),
    signal: AbortSignal.timeout(PREPARE_TIMEOUT_MS),
  }).catch(() => { throw new Error(msg("Unable to upload attachments. Check your connection and try sending again.")); });
  const body = await response.json().catch(() => ({ error: msg("Unable to prepare attachments. Try sending again.") }));
  // 容量が足りないときは StorageLimitError（画面がログインやアップグレードを勧める）。
  if (!response.ok) throw storageLimitErrorFrom(response.status, body) ?? new Error(body.error ?? msg("Unable to start attachment upload."));
  const uploads = body.uploads as PreparedUploadSlot[];
  if (!Array.isArray(uploads) || uploads.length !== files.length) throw new Error(msg("Invalid upload response."));
  return { mode: body.mode, uploads };
}

async function uploadToVercelBlob(
  slot: PreparedUploadSlot,
  file: File,
  onPercentage: (percentage: number) => void,
  onReplacementSlot: (replacement: PreparedUploadSlot) => void,
) {
  const contentType = file.type || "application/octet-stream";
  const multipart = file.size > MULTIPART_THRESHOLD_BYTES;

  const runPlainUpload = async (target: PreparedUploadSlot, timeoutMs: number) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
    }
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
    if (!isRetryableStreamUploadError(error, timedOut)) throw error;
    if (maxLoaded > 0) onPercentage(0);
    // 1 回目が Blob 側で遅れて完了していても allowOverwrite: false に衝突しないよう、新しいアップロード先を取り直す。
    const prepared = await prepareUploadSlots([file]);
    const replacement = prepared.uploads[0];
    onReplacementSlot(replacement);
    await runPlainUpload(replacement, plainUploadTimeoutMs(file.size));
    return;
  } finally {
    active = false;
    clearTimeout(timer);
  }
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

export async function uploadChatFiles(files: File[], onProgress: (name: string, index: number, total: number, percentage: number) => void): Promise<string[]> {
  if (!files.length) return [];
  const { mode, uploads } = await prepareUploadSlots(files);
  const tickets = uploads.map((item) => item.ticket);
  const supersededTickets: string[] = [];
  let settled = false;
  const reportProgress = (name: string, index: number, total: number, percentage: number) => {
    if (settled) return;
    onProgress(name, index, total, percentage);
  };
  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      reportProgress(file.name, index + 1, files.length, 0);
      if (mode === "local") {
        const result = await fetch(`/api/uploads/local?ticket=${encodeURIComponent(uploads[index].ticket)}`, {
          method: "PUT",
          body: file,
          signal: AbortSignal.timeout(LOCAL_UPLOAD_TIMEOUT_MS),
        });
        if (!result.ok) throw new Error(fmt("Upload failed: {name}. Please try again.", { name: file.name }));
      } else {
        await uploadToVercelBlob(
          uploads[index],
          file,
          (percentage) => {
            reportProgress(file.name, index + 1, files.length, percentage);
          },
          (replacement) => {
            supersededTickets.push(tickets[index]);
            tickets[index] = replacement.ticket;
          },
        );
      }
      reportProgress(file.name, index + 1, files.length, 100);
    }
    settled = true;
    if (supersededTickets.length) void cleanupClientUploads(supersededTickets);
    return tickets;
  } catch (error) {
    settled = true;
    await cleanupClientUploads([...tickets, ...supersededTickets]);
    if (error instanceof StorageLimitError) throw error;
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
