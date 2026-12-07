// AI ハーネス（チャットのループ・上流への要求・ツール）の構造化ログ。1 行の JSON を書き、Vercel のランタイムログに残す。
// 渡してよいのは ID・列挙値・数値・真偽値と、安全にした短いエラーの説明だけ。
// 発言・ページ本文・ページのタイトル・添付・ツールの引数は利用者の私的なデータなので、決して渡さない。

type LogValue = string | number | boolean | null | undefined | LogValue[] | { [key: string]: LogValue };

export function logHarness(event: string, fields: Record<string, LogValue>, level: "info" | "error" = "info") {
  const line = JSON.stringify({ evt: event, ...fields });
  if (level === "error") console.error(line);
  else console.info(line);
}

const MAX_DETAIL_CHARS = 240;
const MAX_FRAMES = 3;

// エラー文の中の、利用者のデータかもしれない部分（引用された値・URL・メールアドレス）を伏せる。
// JSON の解析エラーは入力の一部を引用し、検証や上流のエラーは値を引用することがある。
// 閉じていない引用（切れた断片）も最後まで伏せる。単語の中のアポストロフィ（can't）は引用として扱わない。
// 引用の中でも、後ろに文字が続く ' / ’（Alice's）は閉じではなくアポストロフィとして扱う。
// 引用を先に伏せる。URL を先に伏せると、URL が閉じの引用符まで食べて、後ろの引用が伏せられずに残る。
const QUOTED = /"(?:[^"\\]|\\.)*"?|(?<![\p{L}\p{N}])'(?:[^'\\]|\\.|'(?=[\p{L}\p{N}]))*'?|`(?:[^`\\]|\\.)*`?|“[^”]*”?|(?<![\p{L}\p{N}])‘(?:[^’]|’(?=[\p{L}\p{N}]))*’?|「[^」]*」?/gu;
function scrubDetail(text: string) {
  return text
    .replace(QUOTED, "<value>")
    .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\bdata:[^\s,]*,\S*/gi, "<data>")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>");
}

// ログに書く短い説明。私的かもしれない部分を伏せ、空白をまとめ、長さを切る。
export function shortDetail(text: string | undefined | null) {
  const compact = scrubDetail(text ?? "").replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  return compact.length > MAX_DETAIL_CHARS ? `${compact.slice(0, MAX_DETAIL_CHARS)}...` : compact;
}

// Prisma のエラーか。エラー文には問い合わせの引数（ページ本文など）が入るので、文は書かない。
function isPrismaError(error: { name?: unknown; clientVersion?: unknown; code?: unknown }) {
  return typeof error.clientVersion === "string"
    || (typeof error.name === "string" && error.name.startsWith("PrismaClient"))
    || (typeof error.code === "string" && /^P\d{4}$/.test(error.code));
}

// スタックの上から数段を「ファイル:行」だけにする（引数や値は入らない）。
function stackFrames(stack: unknown) {
  if (typeof stack !== "string") return undefined;
  const frames = stack.split("\n").slice(1)
    .map((line) => /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line.trim()))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => {
      const file = match[1].replace(/\\/g, "/");
      const src = file.lastIndexOf("/src/");
      return `${src >= 0 ? file.slice(src + 1) : file.split("/").pop()}:${match[2]}`;
    })
    .slice(0, MAX_FRAMES);
  return frames.length ? frames : undefined;
}

// 例外を、ログに書いてよい項目だけにする。Prisma のエラーは名前・コード・版・スタックの位置だけ、それ以外は文の先頭も添える。
export function safeErrorFields(error: unknown): Record<string, LogValue> {
  if (!error || typeof error !== "object") return { errorName: typeof error };
  const value = error as { name?: unknown; code?: unknown; clientVersion?: unknown; message?: unknown; stack?: unknown };
  const prisma = isPrismaError(value);
  return {
    errorName: typeof value.name === "string" ? value.name : "Error",
    ...(typeof value.code === "string" || typeof value.code === "number" ? { errorCode: String(value.code) } : {}),
    ...(prisma && typeof value.clientVersion === "string" ? { clientVersion: value.clientVersion } : {}),
    ...(!prisma && typeof value.message === "string" ? { detail: shortDetail(value.message) } : {}),
    frames: stackFrames(value.stack),
  };
}
