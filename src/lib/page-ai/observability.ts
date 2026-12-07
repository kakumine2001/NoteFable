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
  // 想定外の失敗だけ：スタックの先頭の数行（1 行目のエラー文は除く）。
  frames?: string[];
};

export function logPageAiEvent(event: PageAiLogEvent) {
  try {
    console.warn(JSON.stringify(event));
  } catch {
    // ログが書けなくても、ツールの結果は変えない。
  }
}

// スタックの「at …」の行だけを数行（1 行目はエラー文なので入れない）。
export function stackFrames(error: unknown, limit = 4): string[] | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") return undefined;
  const frames = error.stack.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("at ")).slice(0, limit);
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
