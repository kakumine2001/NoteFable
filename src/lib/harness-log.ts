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
// 引用の終わりを推測すると、エスケープ・所有格（users'）・入れ子の引用・E'…' のような前置きで必ず漏れるので、
// 迷ったら多く伏せる：最初の引用符から最後まで、data URL から最後までを伏せる（説明が減っても漏らさない）。
// 英語の短縮形（can't, it's, you're, we've, they'll, he'd, I'm）のアポストロフィだけは引用符として扱わない。
// 短縮形と見るのは、前が英字 2 文字（I'm は I 1 文字）で、後ろが文の終わり・空白・句読点のときだけ。
// 1 文字の語の後ろ（I'm 以外）は E'…' / b'…' のようなリテラル、's@ や 're: のように値が続くものは引用として扱う。
const QUOTE_MARKS = /["'`‘’‚‛“”„‟«»‹›＂＇｀「」『』《》〈〉〝〞〟❛❜❝❞﹁﹂﹃﹄]/gu;
const CONTRACTION = /(?<=[A-Za-z]{2}|(?:^|[^A-Za-z0-9])[Ii])['’](?:t|s|re|ve|ll|d|m)(?=$|[\s,.;!?)])/iuy;
function maskFromFirstQuote(text: string) {
  for (const match of text.matchAll(QUOTE_MARKS)) {
    CONTRACTION.lastIndex = match.index;
    if (CONTRACTION.test(text)) continue;
    // 引用符にくっついた手前の語（key=' や E' や、john.o'connor@… の john.o）も伏せる。値の一部かもしれない。
    const attached = /\S*$/.exec(text.slice(0, match.index))?.[0].length ?? 0;
    return `${text.slice(0, match.index - attached)}<value>`;
  }
  return text;
}

// data URL は空白を含みうるので最後まで、mailto はクエリごと伏せる。スキームの無い URL（//host/…、www.…）も伏せる。
// URL と mailto は語の途中（url_https://…、x_mailto:…）からでも伏せる。
// 引用を URL より先に伏せる。URL を先に伏せると、URL が引用符まで食べて、引用の残りが伏せられずに残る。
function scrubDetail(text: string) {
  return maskFromFirstQuote(text.replace(/\bdata:\S[\s\S]*$/i, "<data>"))
    .replace(/(?<![a-z\d+.-])[a-z][a-z\d+.-]*:\/\/\S+/gi, "<url>")
    .replace(/(?<![\p{L}\p{N}/])\/\/[^\s/]\S*/gu, "<url>")
    .replace(/(?<![\p{L}\p{N}.-])www\.\S+/giu, "<url>")
    .replace(/mailto:\S*/gi, "<email>")
    .replace(/[\p{L}\p{N}\p{M}!#$%&*+/=?^_{|}~.-]+@[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/gu, "<email>");
}

// 上流の本文などの長い文は先頭だけを伏せて使う。URL・メールアドレスの正規表現は語の途中から探し直すので、
// 空白の無い長い語（base64 など）では時間が長さの 2 乗で増える。切れ目にかかった語は、途中までのメールアドレスなどかもしれないので捨てる。
const MAX_SCRUB_CHARS = 2000;

// ログに書く短い説明。私的かもしれない部分を伏せ、空白をまとめ、長さを切る。
export function shortDetail(text: string | undefined | null) {
  const full = text ?? "";
  const cut = full.length > MAX_SCRUB_CHARS;
  const compact = scrubDetail(cut ? full.slice(0, MAX_SCRUB_CHARS).replace(/\S+$/, "") : full).replace(/\s+/g, " ").trim();
  if (!compact) return cut ? "..." : undefined;
  return cut || compact.length > MAX_DETAIL_CHARS ? `${compact.slice(0, MAX_DETAIL_CHARS)}...` : compact;
}

// Prisma のエラーか。エラー文には問い合わせの引数（ページ本文など）が入るので、文は書かない。
// Prisma 7 のドライバーアダプターの例外（DriverAdapterError：トランザクションの BEGIN / COMMIT の失敗などはこのまま届く）も、
// 文が DB の文そのまま（値を引用しうる）なので同じに扱う。
function isPrismaError(error: { name?: unknown; clientVersion?: unknown; code?: unknown }) {
  return typeof error.clientVersion === "string"
    || (typeof error.name === "string" && (error.name.startsWith("PrismaClient") || error.name === "DriverAdapterError"))
    || (typeof error.code === "string" && /^P\d{4}$/.test(error.code));
}

// DriverAdapterError の原因の種類（列挙値）と、postgres の失敗なら SQLSTATE（5 文字のコード）。どちらも値を含まない。
function adapterFields(error: { name?: unknown; cause?: unknown }): Record<string, LogValue> {
  if (error.name !== "DriverAdapterError" || !error.cause || typeof error.cause !== "object") return {};
  const { kind, code } = error.cause as { kind?: unknown; code?: unknown };
  return {
    ...(typeof kind === "string" && /^[A-Za-z]{1,40}$/.test(kind) ? { adapterKind: kind } : {}),
    ...(kind === "postgres" && typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? { sqlState: code } : {}),
  };
}

// スタックの上から数段を「ファイル:行」だけにする（引数や値は入らない）。
// 「at 」で始まる行だけを見る（複数行のエラー文の行が「…:12:34」で終わっても、呼び出し位置として拾わない）。
function stackFrames(stack: unknown) {
  if (typeof stack !== "string") return undefined;
  const frames = stack.split("\n").slice(1)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .map((line) => /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line))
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
  const value = error as { name?: unknown; code?: unknown; clientVersion?: unknown; message?: unknown; stack?: unknown; cause?: unknown };
  const prisma = isPrismaError(value);
  return {
    errorName: typeof value.name === "string" ? value.name : "Error",
    ...(typeof value.code === "string" || typeof value.code === "number" ? { errorCode: String(value.code) } : {}),
    ...(prisma && typeof value.clientVersion === "string" ? { clientVersion: value.clientVersion } : {}),
    ...adapterFields(value),
    ...(!prisma && typeof value.message === "string" ? { detail: shortDetail(value.message) } : {}),
    frames: stackFrames(value.stack),
  };
}
