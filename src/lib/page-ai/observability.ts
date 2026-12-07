// AI のページ操作で断ったこと・失敗したことを、1 行の JSON でサーバーのログ（Vercel のランタイムログ）に残す。
// 操作ごとの断られた率・エンジンの不具合・デッキの返答の崩れを、モデルやページの種類ごとに数えられるようにする。
// ページの文字・タイトル・ツールの引数・エラーの文は決して入れない（既知の名前・番号・数だけ）。

export type PageAiLogEvent = {
  evt: "page_tool.rejected" | "page_tool.failed" | "deck_parse.failed" | "deck_parse.salvaged";
  tool?: string;
  pageKind?: string;
  // 操作の種類はツールの定義にある名前のときだけ（モデルが書いた任意の文字は残さない）。
  op?: string;
  opIndex?: number;
  // エラーの種類（クラス名など）。文は入れない。
  code?: string;
  // 配列の長さなどの数だけ。
  counts?: Record<string, number>;
  model?: string;
  // 想定外の失敗だけ：スタックの先頭の数段の「ファイル:行」（エラー文や関数名は入れない）。
  frames?: string[];
};

export function logPageAiEvent(event: PageAiLogEvent) {
  try {
    console.warn(JSON.stringify(event));
  } catch {
    // ログが書けなくても、ツールの結果は変えない。
  }
}

// スタックの上から数段を「ファイル:行」だけにする。
// エラー文は複数行のこともあり（Prisma のエラーがページの文を引用する、文中の行が「at 」で始まるなど）、
// スタックの先頭に丸ごと入るので、エラー文より後ろだけを見る。エラー文が見つからなければ何も残さない。
const FRAME_LINE = /^at\s.*?\(?([^()\s]+):(\d+):\d+\)?$/;

export function stackFrames(error: unknown, limit = 4): string[] | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") return undefined;
  let rest = error.stack;
  if (error.message) {
    const end = rest.indexOf(error.message);
    if (end < 0) return undefined;
    rest = rest.slice(end + error.message.length);
  }
  const frames = rest.split("\n").slice(1)
    .map((line) => FRAME_LINE.exec(line.trim()))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map((match) => {
      const file = match[1].replace(/\\/g, "/");
      const src = file.lastIndexOf("/src/");
      return `${src >= 0 ? file.slice(src + 1) : file.split("/").pop()}:${match[2]}`;
    })
    .slice(0, limit);
  return frames.length ? frames : undefined;
}

// 操作の列を処理するエンジン（ホワイトボード・スライド）が、途中で投げたエラーに「何番目の操作か」を付ける。
// エラー文には入れず、ログのためだけに別に持つ（同じエラーを包み直しても AdapterError に移せる）。
const opIndexByError = new WeakMap<object, number>();

export type OpCursor = { opIndex: number };

export function withOpIndex<T>(run: (at: OpCursor) => T): T {
  const at: OpCursor = { opIndex: -1 };
  try {
    return run(at);
  } catch (error) {
    if (error && typeof error === "object" && at.opIndex >= 0 && !opIndexByError.has(error)) opIndexByError.set(error, at.opIndex);
    throw error;
  }
}

export function opIndexOf(error: unknown): number | undefined {
  return error && typeof error === "object" ? opIndexByError.get(error) : undefined;
}
