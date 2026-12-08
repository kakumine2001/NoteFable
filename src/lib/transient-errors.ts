// 一時的な失敗（DB への接続が切れた・混んでいる、ネットワークのリセットなど）かどうかの判定。
// もう一度試せば通る見込みのあるものだけを true にする。入力の誤りや存在しないデータは false。

// Prisma のエラーコード：DB に届かない・接続の時間切れ・操作の時間切れ・接続が閉じた・接続プールの待ち時間切れ・書き込みの衝突・接続数の上限。
const TRANSIENT_PRISMA_CODES = new Set(["P1001", "P1002", "P1008", "P1017", "P2024", "P2034", "P2037"]);
// pg（PostgreSQL）の SQLSTATE：接続の例外・管理者による切断・混雑・直列化の失敗・デッドロック。
const TRANSIENT_SQL_STATES = new Set(["08000", "08001", "08003", "08004", "08006", "57P01", "57P02", "57P03", "53300", "40001", "40P01"]);
// Prisma 7 のドライバーアダプター（@prisma/adapter-pg）が付ける失敗の種類（DriverAdapterError の cause.kind）。
// kind が postgres のときは cause.code が SQLSTATE。生の SQL の失敗（P2010）は meta.driverAdapterError にこれが入る。
const TRANSIENT_ADAPTER_KINDS = new Set(["DatabaseNotReachable", "SocketTimeout", "ConnectionClosed", "TransactionWriteConflict", "TooManyConnections"]);
// Node / undici のネットワークのエラーコード。
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CLOSED",
]);
const TRANSIENT_MESSAGE = /connection terminated|connection (?:was )?(?:closed|reset|refused)|timeout exceeded when trying to connect|socket hang up|other side closed|fetch failed|^terminated$/i;
// pg / pg-pool が自分で作る接続の失敗の文（全文一致だけ）。Prisma 7 はこれらをコード無しの Error のまま（clientVersion だけ付けて）投げる。
const PG_CONNECTION_MESSAGES = new Set([
  "Connection terminated",
  "Connection terminated unexpectedly",
  "Connection terminated due to connection timeout",
  "timeout exceeded when trying to connect",
  "timeout expired",
  "Client has encountered a connection error and is not queryable",
]);

// P2028（トランザクションの API の失敗）のうち、始められなかった（接続を待つ上限 maxWait を過ぎた）もの。
// 何も実行していないので送り直せる。ほかの P2028（期限切れ・見つからない・閉じたあと）は送り直さない。
// 文は Prisma の決まった文で、問い合わせの値を含まない。
const TRANSACTION_START_TIMEOUT = "Unable to start a transaction in the given time.";
// Prisma は要求の失敗の文の頭に、呼び出しの説明を付ける（@prisma/client の runtime の書式）。本番は
// 「Invalid `prisma.message.create()` invocation:」と空行 2 つ、開発中は呼び出し位置とコードの抜粋（行番号付きの行と、→ の付いた行）。
// この頭だけを外し、残りの文（元の文。複数行のこともある）を丸ごと比べる。引数の一覧が付いた形などは外さない（一致しないので送り直さない）。
const PRISMA_INVOCATION_HEADER = /^Invalid `[^`\n]+` invocation(?::\n\n\n| in\n[^\n]+\n\n(?:(?: *\d+ [^\n]*\n)*→ *\d+ [^\n]*\n\n?|\n))/;
// 色付けの制御文字（errorFormat が pretty のとき）。
const ANSI_ESCAPES = /\u001b\[[\d;]*m/g;

// pg の決まった文と比べる文。Prisma が頭に付けた呼び出しの説明だけを外す。
function pgMessageOf(message: string) {
  return message.replace(ANSI_ESCAPES, "").trim().replace(PRISMA_INVOCATION_HEADER, "").trim();
}

// 例外の文の見方。any＝従来の言い回しの一致、pg＝pg / pg-pool の決まった文との全文一致だけ、none＝文を見ない。
type MessageRule = "any" | "pg" | "none";
const RULE_ORDER: MessageRule[] = ["any", "pg", "none"];

export function isNetworkErrorCode(code: unknown) {
  return typeof code === "string" && TRANSIENT_NETWORK_CODES.has(code);
}

// DriverAdapterError（Prisma 7）の cause を見る。文は見ない（postgres の文は問い合わせの値を引用しうる）。
function isTransientAdapterError(error: unknown) {
  if (!error || typeof error !== "object" || (error as { name?: unknown }).name !== "DriverAdapterError") return false;
  const cause = (error as { cause?: unknown }).cause;
  if (!cause || typeof cause !== "object") return false;
  const { kind, code } = cause as { kind?: unknown; code?: unknown };
  return (typeof kind === "string" && TRANSIENT_ADAPTER_KINDS.has(kind))
    || (kind === "postgres" && typeof code === "string" && TRANSIENT_SQL_STATES.has(code));
}

function messageRuleOf(name: string, code: string | undefined, clientVersion: unknown): MessageRule {
  // コード付きの Prisma の例外とドライバーアダプターの例外は、文が問い合わせの値（利用者の本文など）を引用するので、構造化された情報だけで判定する。
  if ((code !== undefined && /^P\d{4}$/.test(code)) || name === "DriverAdapterError") return "none";
  if (name === "PrismaClientUnknownRequestError" || name === "PrismaClientInitializationError") return "pg";
  if (name.startsWith("PrismaClient")) return "none";
  // Prisma を通った（clientVersion が付いた）コード無しの例外：pg / pg-pool の決まった文だけ。
  return typeof clientVersion === "string" ? "pg" : "any";
}

export function isTransientError(error: unknown): boolean {
  return check(error, 0, "any");
}

// 原因（cause）をたどって判定する。ドライバーの例外は Prisma の例外の cause や meta.driverAdapterError に入っていることがある。
// 文の見方は、たどった先でも外側より緩めない。
function check(error: unknown, depth: number, outerRule: MessageRule): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const value = error as { name?: unknown; code?: unknown; errorCode?: unknown; message?: unknown; cause?: unknown; meta?: unknown; clientVersion?: unknown };
  const code = typeof value.code === "string" ? value.code : undefined;
  if (code && (TRANSIENT_PRISMA_CODES.has(code) || TRANSIENT_SQL_STATES.has(code) || TRANSIENT_NETWORK_CODES.has(code))) return true;
  if (code === "P2028" && typeof value.message === "string" && pgMessageOf(value.message) === `Transaction API error: ${TRANSACTION_START_TIMEOUT}`) return true;
  // PrismaClientInitializationError はコードを errorCode に持つ。
  if (typeof value.errorCode === "string" && TRANSIENT_PRISMA_CODES.has(value.errorCode)) return true;
  const meta = value.meta && typeof value.meta === "object" ? value.meta as { driverAdapterError?: unknown } : undefined;
  if (isTransientAdapterError(value) || isTransientAdapterError(meta?.driverAdapterError)) return true;
  const ownRule = messageRuleOf(typeof value.name === "string" ? value.name : "", code, value.clientVersion);
  const rule = RULE_ORDER[Math.max(RULE_ORDER.indexOf(outerRule), RULE_ORDER.indexOf(ownRule))];
  if (rule !== "none" && typeof value.message === "string") {
    if (rule === "pg" ? PG_CONNECTION_MESSAGES.has(pgMessageOf(value.message)) : TRANSIENT_MESSAGE.test(value.message.trim())) return true;
  }
  return check(value.cause, depth + 1, rule);
}
