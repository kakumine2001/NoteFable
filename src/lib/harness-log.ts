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
// 短縮形と見るのは、実際にある形だけ：'t は n't、's は英字 2 文字の後ろ（所有格・it's）、'm は I の後ろ、
// 're・'ve・'ll・'d は代名詞などの決まった語の後ろ。後ろは文の終わり・空白か、句読点のあとに文の終わり・空白が続くときだけ
// （alice.smith's.work@… や 're: のように値が続くもの、E'…' / b'…' / rb'…' のようなリテラルは引用として扱う）。
const QUOTE_MARKS = /["'`‘’‚‛“”„‟«»‹›＂＇｀「」『』《》〈〉〝〞〟❛❜❝❞﹁﹂﹃﹄]/gu;
const WORD_START = "(?:^|[^A-Za-z0-9])";
const CONTRACTION = new RegExp(
  "(?:(?<=[A-Za-z]n)['’]t"
  + "|(?<=[A-Za-z]{2})['’]s"
  + `|(?<=${WORD_START}i)['’]m`
  + `|(?<=${WORD_START}(?:you|we|they|who|what|there|here|where|how|why|these|those))['’]re`
  + `|(?<=${WORD_START}(?:i|you|we|they|who|what|could|would|should|might|must))['’]ve`
  + `|(?<=${WORD_START}(?:i|you|he|she|it|we|they|that|there|this|who|what|where|these|those))['’]ll`
  + `|(?<=${WORD_START}(?:i|you|he|she|it|we|they|that|there|who|what|where|how|why))['’]d`
  + ")(?=$|\\s|[,.;!?)]+(?:$|\\s))",
  "iuy",
);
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

// data URL は空白を含みうるので最後まで、mailto はクエリごと伏せる。スキームの無い URL（//host/…、www.…、sub.www.…）も伏せる。
// data URL・URL・mailto は語の途中（img_data:…、url_https://…、1file:///…、x_mailto:…）からでも伏せる（metadata: のような語は残す）。
// 引用を URL より先に伏せる。URL を先に伏せると、URL が引用符まで食べて、引用の残りが伏せられずに残る。
function scrubDetail(text: string) {
  return maskFromFirstQuote(text.replace(/(?<![a-z])data:\S[\s\S]*$/i, "<data>"))
    .replace(/(?<![a-z+.-])[a-z][a-z\d+.-]*:\/\/\S+/gi, "<url>")
    .replace(/(?<![\p{L}\p{N}/])\/\/[^\s/]\S*/gu, "<url>")
    .replace(/(?<!\S)\S*[.-]www\.\S+/giu, "<url>")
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
// スタックの頭にはエラー文がそのまま（複数行でも）入るので、文の後ろだけを見る（文の行が「at …:12:34」でも拾わない）。
// 文が見つからない（作ったあとに文を変えた）ときのためにも、V8 の呼び出し位置の形（4 つの空白と「at 」で始まり、
// ソースのファイル（.js / .ts など）か node: の内部を指す行）だけを拾う。
const SOURCE_FILE = /(?:\.[cm]?[jt]sx?|^node:[\w/.-]+)$/;
function stackFrames(stack: unknown, message: unknown) {
  if (typeof stack !== "string") return undefined;
  const text = typeof message === "string" ? message : "";
  const at = text ? stack.indexOf(text) : -1;
  const frames = (at >= 0 ? stack.slice(at + text.length) : stack).split("\n").slice(1)
    .filter((line) => line.startsWith("    at "))
    .map((line) => /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null && SOURCE_FILE.test(match[1]))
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
    frames: stackFrames(value.stack, value.message),
  };
}
