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
// 短縮形と見るのは、文頭・空白・「(」「[」の直後に置かれた実際にある形だけ：
// 't は英語の n't の語、's は it / he / she または英字 3 文字以上の語、'm は I、
// 're・'ve・'ll・'d は代名詞などの決まった語の後ろ。後ろは文の終わり・空白か、句読点のあとに文の終わり・空白が続くときだけ
// （alice.smith's、key=it's、user_i'd、rb's / id's / E'…' / b'…' のようなリテラルや識別子は引用として扱う）。
const QUOTE_MARKS = /["'`‘’‚‛“”„‟«»‹›＂＇｀「」『』《》〈〉〝〞〟❛❜❝❞﹁﹂﹃﹄]/gu;
const WORD_START = "(?:^|[\\s(\\[])";
const CONTRACTION = new RegExp(
  `(?:(?<=${WORD_START}(?:can|won|don|doesn|didn|isn|aren|wasn|weren|hasn|haven|hadn|couldn|wouldn|shouldn|mustn|mightn|needn|shan|ain))['’]t`
  + `|(?<=${WORD_START}(?:it|he|she|[A-Za-z]{3,}))['’]s`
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

// data URL は空白を含みうるので最後まで、mailto はクエリごと伏せる。
// 「://」または「www.」を含む語は語の先頭から丸ごと線形時間で伏せ、スキームの無い「//host/…」も伏せる。
// data URL は語の途中（img_data:…）からでも伏せる（metadata: のような語は残す）。
// 引用を URL より先に伏せる。URL を先に伏せると、URL が引用符まで食べて、引用の残りが伏せられずに残る。
function scrubDetail(text: string) {
  return maskFromFirstQuote(text.replace(/(?<![a-z])data:\S[\s\S]*$/i, "<data>"))
    .replace(/(?<!\S)\S*:\/\/\S*/gi, "<url>")
    .replace(/(?<![\p{L}\p{N}/])\/\/[^\s/]\S*/gu, "<url>")
    .replace(/(?<!\S)\S*www\.\S*/giu, "<url>")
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
// V8 は最初の .stack 読み取り時に「<name>: <message>」（複数行可）を先頭へ書き込む。
// 先頭行の最初の「: 」の直後から今の message が一致するときだけその後ろをフレームとして読み、
// message が後から書き換わって先頭と合わないときは、文の終わりが分からないのでフレームを返さない。
// 保険として、URL（://）やメールアドレス（@）を含むパスは弾き、ソースファイルか node: の組み込み・内部モジュールだけを拾う。
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const NODE_INTERNAL = /^node:internal\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/;
// node: の組み込みモジュール名。node:module の isBuiltin は使わない（このファイルを読み込む側がブラウザ向けの束に入っても壊れないように）。
const NODE_BUILTIN = /^node:(?:assert|async_hooks|buffer|child_process|cluster|console|crypto|dgram|diagnostics_channel|dns|domain|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|punycode|querystring|readline|repl|sqlite|stream|string_decoder|test|timers|tls|trace_events|tty|url|util|v8|vm|wasi|worker_threads|zlib)(?:\/(?:promises|strict|posix|win32|web|types|consumers))?$/;
function isSourceFile(file: string) {
  if (file.includes("://") || file.includes("@")) return false;
  if (file.startsWith("node:")) return NODE_INTERNAL.test(file) || NODE_BUILTIN.test(file);
  return SOURCE_FILE.test(file);
}
function stackFrames(stack: unknown, message: unknown, errorName?: unknown) {
  if (typeof stack !== "string") return undefined;
  const text = typeof message === "string" ? message : "";
  const lineEnd = stack.indexOf("\n");
  const sep = stack.indexOf(": ");
  const hasSep = sep >= 0 && (lineEnd < 0 || sep < lineEnd);
  let bodyStart: number;
  if (!text) {
    if (hasSep) return undefined;
    const line0 = lineEnd >= 0 ? stack.slice(0, lineEnd) : stack;
    if (typeof errorName === "string" && line0 !== errorName) return undefined;
    bodyStart = lineEnd >= 0 ? lineEnd : stack.length;
  } else {
    if (!hasSep && typeof errorName === "string" && errorName !== "") return undefined;
    const msgStart = hasSep ? sep + 2 : 0;
    if (!stack.startsWith(text, msgStart)) return undefined;
    bodyStart = msgStart + text.length;
    if (bodyStart < stack.length && stack[bodyStart] !== "\n") return undefined;
  }
  const frames = stack.slice(bodyStart).split("\n").slice(1)
    .filter((line) => line.startsWith("    at "))
    .map((line) => /\(?([^()\s]+):(\d+):\d+\)?\s*$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null && isSourceFile(match[1]))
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
    frames: stackFrames(value.stack, value.message, value.name),
  };
}
