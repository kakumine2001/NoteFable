// 回答の Markdown を、いちばん外側のブロック（段落・見出し・リスト・表・コードブロックなど）の切れ目で分ける。
// 生成中の回答は最後のブロックだけが伸び、それより前のブロックの文字は変わらない。分けておけば、画面は
// 最後のブロックだけを読み直して描けばよい（assistant-markdown.tsx）。
//
// 切るのは「各ブロックを別々に読んでも、全体を一度に読んだときと同じ描画になる」と言える所だけ：
// 空行の直後の、字下げの無い行で、その行がリストの項目（- * + 1. 1)）でも引用（>）でもないとき。
// そこではリスト・引用・字下げのコードはすべて終わっている（空行の後は「怠惰な続き」も無い）。
// 残るのは空行をまたいで続く、いちばん外側の構造だけ：
//  - ``` / ~~~ のコードブロックと、数式を読むとき（math）の $$ のブロック → 開閉を追い、中では切らない。
//  - HTML のブロック（<!-- … --> や <pre> などは空行をまたぐ）→ 現れたら、その先は切らない。
//  - 字下げの深いコードブロックの囲みなど、開閉の見分けがつかないもの → その先は切らない。
// リンクの参照定義（[id]: url）と脚注の定義（[^1]: …）は文書全体に効くので、1 つでもあれば全体を 1 つのブロックにする
// （定義の無い [text][ref] や [^1] は、全体で読んでも分けて読んでも同じ文字のまま）。
// 迷うときは切らない（切らなければ、全体を一度に読むのと同じになるだけ）。

export type MarkdownBlockSplit = {
  // 分けた元の文字。
  readonly text: string;
  // $$ のブロックを数式として読むか（remark-math を使って描くとき）。
  readonly math: boolean;
  // 分けたブロック。つなげると text に戻る。2 つ目からは、前のブロックとの間の空行から始まる。
  readonly blocks: readonly string[];
  // 各ブロックの始まりの位置。
  readonly starts: readonly number[];
};

type Fence = { char: string; length: number; indent: number };

// リストの項目の印（行頭の空白を除いた後）。
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
// HTML のブロックの始まりになりうる行（行頭の空白を除いた後）。<https://…> のような自動リンクは含めない。
const HTML_START = /^<(?:[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)|\/[A-Za-z]|[!?])/;
// 引用の「>」とリストの印を、行頭からいくつでも外す（定義がリストや引用の中にあっても見つけるため）。
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*/;
// 参照定義・脚注の定義の始まり。ラベルの中は \] のエスケープを許す。
const DEFINITION = /^\[(?:[^\]\\]|\\.)*\]:/;

// 行頭の空白（タブは 4 桁ごと）の幅と、その後ろの文字。
function measureIndent(line: string) {
  let column = 0;
  let index = 0;
  for (; index < line.length; index++) {
    const char = line[index];
    if (char === " ") column += 1;
    else if (char === "\t") column += 4 - (column % 4);
    else break;
  }
  return { indent: column, rest: line.slice(index) };
}

// コードブロック（と数式のブロック）の開き。``` の囲みは、後ろに ` があればインラインのコード。$$ の後ろに $ があれば行内の数式。
function openFence(rest: string, math: boolean, indent: number): Fence | null {
  const code = /^(`{3,}|~{3,})(.*)$/.exec(rest);
  if (code) {
    if (code[1][0] === "`" && code[2].includes("`")) return null;
    return { char: code[1][0], length: code[1].length, indent };
  }
  if (math) {
    const dollars = /^(\${2,})([^$]*)$/.exec(rest);
    if (dollars) return { char: "$", length: dollars[1].length, indent };
  }
  return null;
}

function isFenceClose(rest: string, fence: Fence) {
  let count = 0;
  while (rest[count] === fence.char) count += 1;
  return count >= fence.length && /^[ \t]*$/.test(rest.slice(count));
}

// 閉じの行として確かに読める字下げか。開きに字下げがあるときは、リストの項目の中（項目の字下げは分からない）でも、
// いちばん外側でも閉じになる幅だけを認める。
function closesAt(indent: number, fence: Fence) {
  if (fence.indent === 0) return indent <= 3;
  if (fence.indent <= 3) return indent >= fence.indent && indent <= 3;
  return indent === fence.indent;
}

// text の start から読み、ブロックの始まりの位置を返す。定義があれば null（全体を 1 つにする）。
function scanBlocks(text: string, start: number, math: boolean): number[] | null {
  const starts = [start];
  let fence: Fence | null = null;
  // ここから先は切らない（開閉の見分けがつかない構造があった）。
  let stuck = false;
  let previousBlank = false;
  // 続いている空行の、最初の行の始まり。切るときは、空行を次のブロックの頭に付ける：リストの項目の中の閉じていない
  // コードブロックは、全体で読むと項目が終わる所で閉じて後ろの空行を含まないが、空行で終わる文字だけを読むと含めてしまう。
  let blankRunStart = start;
  // 今のブロックに、空行ではない行があるか。
  let hasContent = false;
  // 「[」で始まり「]」の無い行（複数行にまたがる定義のラベルかもしれない）。空行で終わる。
  let openLabel = false;
  let position = start;
  for (;;) {
    const newline = text.indexOf("\n", position);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(position, end);
    const lineStart = position;
    position = end + 1;

    // 定義は、コードブロックの中に見えても念のため数える（開閉の読み違いで見落とさないように）。
    const stripped = line.replace(CONTAINER_PREFIX, "");
    if (stripped.startsWith("[")) {
      if (DEFINITION.test(stripped)) return null;
      if (!stripped.includes("]")) openLabel = true;
    } else if (openLabel && line.includes("]:")) {
      return null;
    }

    const { indent, rest } = measureIndent(line);
    const blank = rest === "";
    if (blank) {
      openLabel = false;
      if (!previousBlank) blankRunStart = lineStart;
    }

    if (!stuck) {
      if (fence) {
        if (!blank) {
          if (fence.indent > 0 && indent < fence.indent) stuck = true;
          else if (closesAt(indent, fence) && isFenceClose(rest, fence)) fence = null;
        }
      } else if (!blank) {
        if (previousBlank && hasContent && indent === 0 && rest[0] !== ">" && !LIST_MARKER.test(rest)) {
          starts.push(blankRunStart);
          hasContent = false;
        }
        if (indent <= 3 && HTML_START.test(rest)) stuck = true;
        else fence = openFence(rest, math, indent);
      }
    }
    if (!blank) hasContent = true;
    previousBlank = blank;
    if (newline === -1) break;
  }
  return starts;
}

function toBlocks(text: string, starts: readonly number[]) {
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length));
}

function single(text: string, math: boolean): MarkdownBlockSplit {
  return { text, math, blocks: [text], starts: [0] };
}

// Markdown をブロックに分ける。previous（同じ math で前に分けた結果）があり、text がその続きなら、最後から 2 つ目のブロックから読み直す。
// 最後のブロックの前で切るかどうかは、その最初の行（書きかけかもしれない。「10」の後に「.」が届くとリストの項目になる）で決めたので、
// そこから読み直す。それより前の切れ目は、書き終わった行だけで決めたので変わらない。
export function splitMarkdownBlocks(text: string, options: { math?: boolean; previous?: MarkdownBlockSplit | null } = {}): MarkdownBlockSplit {
  const math = options.math === true;
  // \r の改行（CRLF）は行の数え方が変わるので、分けない。
  if (text.includes("\r")) return single(text, math);
  const previous = options.previous;
  const resumeIndex = previous ? previous.starts.length - 2 : -1;
  if (previous && previous.math === math && resumeIndex >= 1) {
    const resumeAt = previous.starts[resumeIndex];
    if (text.length >= resumeAt && text.slice(0, resumeAt) === previous.text.slice(0, resumeAt)) {
      const tail = scanBlocks(text, resumeAt, math);
      if (!tail) return single(text, math);
      return {
        text,
        math,
        blocks: [...previous.blocks.slice(0, resumeIndex), ...toBlocks(text, tail)],
        starts: [...previous.starts.slice(0, resumeIndex), ...tail],
      };
    }
  }
  const starts = scanBlocks(text, 0, math);
  if (!starts) return single(text, math);
  return { text, math, blocks: toBlocks(text, starts), starts };
}

// 前に分けた結果を覚えておき、伸びた文字を終わりの方から読み直す。描画の中で使う（結果は入力だけで決まる）。
export function createMarkdownBlockSplitter() {
  let last: MarkdownBlockSplit | null = null;
  return (text: string, math: boolean) => {
    if (last && last.text === text && last.math === math) return last;
    last = splitMarkdownBlocks(text, { math, previous: last });
    return last;
  };
}
