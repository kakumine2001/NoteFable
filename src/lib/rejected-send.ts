import { StorageLimitError, UsageLimitError, storageLimitErrorFrom, usageLimitErrorFrom } from "@/lib/usage-plans";

export class RejectedSendError extends Error {
  constructor(message: string, readonly sessionGone: boolean) {
    super(message);
  }
}

// 新サーバーは保存状態を明示する。旧サーバーで安全に戻せるのは保存前の上限エラーだけ。
export function sendErrorFrom(status: number, body: unknown, fallback: string) {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const detail = typeof data.error === "string" && data.error ? data.error : fallback;
  if (data.turnStored === false || !("turnStored" in data)) {
    const limit = usageLimitErrorFrom(status, data) ?? storageLimitErrorFrom(status, data);
    if (limit) return limit;
    if (data.turnStored === false) return new RejectedSendError(detail, status === 404 && data.code === "session_not_found");
  }
  return new Error(detail);
}

export function shouldRestoreSend(error: unknown) {
  return error instanceof RejectedSendError || error instanceof UsageLimitError || error instanceof StorageLimitError;
}
