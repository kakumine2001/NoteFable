// 一時的な失敗（DB への接続が切れた・混んでいる、ネットワークのリセットなど）かどうかの判定。
// もう一度試せば通る見込みのあるものだけを true にする。入力の誤りや存在しないデータは false。

// Prisma のエラーコード：DB に届かない・接続の時間切れ・接続が閉じた・接続プールの待ち時間切れ・書き込みの衝突。
const TRANSIENT_PRISMA_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2034"]);
// pg（PostgreSQL）の SQLSTATE：接続の例外・管理者による切断・混雑・直列化の失敗・デッドロック。
const TRANSIENT_SQL_STATES = new Set(["08000", "08001", "08003", "08004", "08006", "57P01", "57P02", "57P03", "53300", "40001", "40P01"]);
// Node / undici のネットワークのエラーコード。
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED",
]);
const TRANSIENT_MESSAGE = /connection terminated|connection (?:was )?(?:closed|reset|refused)|timeout exceeded when trying to connect|socket hang up|other side closed|fetch failed|^terminated$/i;

export function isNetworkErrorCode(code: unknown) {
  return typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code);
}

// 原因（cause）をたどって判定する。ドライバーの例外は Prisma の例外の cause に入っていることがある。
export function isTransientError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const value = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; clientVersion?: unknown };
  const code = typeof value.code === "string" ? value.code : undefined;
  if (code && (TRANSIENT_PRISMA_CODES.has(code) || TRANSIENT_SQL_STATES.has(code) || TRANSIENT_NETWORK_CODES.has(code))) return true;
  if (value.name === "PrismaClientInitializationError") return true;
  // Prisma の例外の文は問い合わせの値（利用者の本文など）を含むので、文では判定しない（コードと cause だけを見る）。
  const prismaError = (typeof value.name === "string" && value.name.startsWith("PrismaClient"))
    || typeof value.clientVersion === "string" || (code !== undefined && /^P\d{4}$/.test(code));
  if (!prismaError && typeof value.message === "string" && TRANSIENT_MESSAGE.test(value.message.trim())) return true;
  return isTransientError(value.cause, depth + 1);
}
