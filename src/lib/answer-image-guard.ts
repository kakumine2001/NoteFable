// 回答の Markdown にある画像のうち、本アプリの /api/ 以外（ほかのサイト）から読むものを、ふつうのリンクに書き換える。
// 画像は表示しただけで読み込まれる。モデルが（Web の結果や添付ファイルに仕込まれた指示に従って）ページの内容を画像の URL に
// 入れると、クリックなしで外へ送られてしまう。リンクなら押すまで何も送られない。
// ストリームの途中で切れた画像の記法も扱う（決まるまでその部分だけ流さずに待つ）。保存する本文は流した本文と同じになる。
// コードブロックとインラインコードの中は書き換えない。ただし Markdown がコードと見なすか確かでない書き方は、
// 書き換える側に倒す（書き換えすぎても「!」が 1 文字消えるだけで、見逃すと外へ送られるため）。
// 画面側（web のレンダラー）でも、許した画像以外はリンクとして描く。こちらは iOS と保存済みの本文のための守り。

// 1 つの書き方を決めるために待つ文字数の上限。超えたら書き換える側に倒して流す。
const MAX_HOLD = 4096;
// 許す画像の URL の頭（本アプリの /api/ と、ネットワークに出ない data: の画像・blob:）。
const ALLOWED_PREFIXES = ["/api/", "blob:", "data:image/"];

// 回答の中で読み込んでよい画像の URL か（同じサイトの /api/、data: の画像、blob:）。
export function isAllowedAnswerImageUrl(url: string) {
  const value = url.trim().toLowerCase();
  return ALLOWED_PREFIXES.some((prefix) => value.startsWith(prefix));
}

// 書きかけの URL が、続きしだいで許す画像になりうるか。
function couldBeAllowed(partial: string) {
  const value = partial.toLowerCase();
  return ALLOWED_PREFIXES.some((prefix) => (value.length <= prefix.length ? prefix.startsWith(value) : value.startsWith(prefix)));
}

// 1 行の完全なインライン画像 ![alt](url "title")。代替テキストに括弧やバッククォートがあるものは扱わない（書き換える）。
const INLINE_IMAGE = /^!\[[^[\]`\n]*\]\(\s*(?:<([^<>\n]*)>|([^\s()<>`]+))(?:\s+"[^"\n]*")?\s*\)/;
// 書きかけのインライン画像（代替テキストの途中、] のあと、URL の途中）。
const PARTIAL_IMAGE = /^!\[[^[\]`\n]*(?:\](?:\(\s*<?([^\s>]*)[^\n]*)?)?$/;

// "![" で始まる部分について、許す画像ならその長さ、書き換えるなら "rewrite"、まだ決まらなければ "wait"。
function imageDecision(rest: string, complete: boolean): number | "rewrite" | "wait" {
  const match = INLINE_IMAGE.exec(rest);
  if (match) return isAllowedAnswerImageUrl(match[1] ?? match[2]) ? match[0].length : "rewrite";
  if (complete || rest.includes("\n")) return "rewrite";
  const partial = PARTIAL_IMAGE.exec(rest);
  if (!partial) return "rewrite";
  // URL を書き始めていて、許す頭にならないと分かったら、すぐ書き換える（待たずに流す）。
  if (partial[1] !== undefined && partial[1] !== "" && !couldBeAllowed(partial[1])) return "rewrite";
  return "wait";
}

// 行頭のコードブロックの開始（``` / ~~~）。字下げのあるものはリストなどの中にあり、入れ物の終わりで閉じることがあるので扱わない
// （中身は書き換える側に倒す）。バッククォートの囲みは、言語名などの部分にバッククォートを含められない。
function fenceOpener(line: string): { char: string; size: number } | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], size: match[1].length };
}

// コードブロックの終わり。Markdown は 3 つまでの字下げや後ろの空白も認めるので、広めに閉じる（閉じすぎは書き換える側）。
function closesFence(line: string, fence: { char: string; size: number }) {
  const trimmed = line.trim();
  return trimmed.length >= fence.size && [...trimmed].every((char) => char === fence.char);
}

// 行頭の HTML ブロック。その中の ``` はコードブロックにならないので、終わるまではコードブロックを認めない。
// 戻り値は終わりの印（null なら空行で終わる）。HTML ブロックでなければ undefined。
function htmlBlockEnd(line: string): RegExp | null | undefined {
  const head = /^ {0,3}</.exec(line);
  if (!head) return undefined;
  const rest = line.slice(head[0].length);
  const raw = /^(script|pre|style|textarea)(?=[\s>]|$)/i.exec(rest);
  if (raw) return new RegExp(`</${raw[1]}>`, "i");
  if (rest.startsWith("!--")) return /-->/;
  if (rest.startsWith("?")) return /\?>/;
  if (rest.startsWith("![CDATA[")) return /\]\]>/;
  if (/^![A-Za-z]/.test(rest)) return />/;
  return null;
}

type Block =
  | { kind: "text" }
  | { kind: "fence"; char: string; size: number }
  | { kind: "html"; end: RegExp | null }
  | { kind: "math"; end: RegExp };

export class AnswerImageGuard {
  // まだ流していない分（決まるまで待っている書き方）。
  private pending = "";
  // 流し終えた、いまの行の文字（行単位の判断に使う）。
  private line = "";
  private block: Block = { kind: "text" };
  // いまの行の頭（コードブロックの開始か）をもう調べたか。
  private headChecked = false;

  push(delta: string) {
    this.pending += delta;
    return this.drain(false);
  }

  // 最後に残った分を、閉じていない書き方は文字として扱って流す。
  finish() {
    return this.drain(true);
  }

  private endLine() {
    const line = this.line;
    this.line = "";
    this.headChecked = false;
    const block = this.block;
    if (block.kind === "fence") {
      if (closesFence(line, block)) this.block = { kind: "text" };
      return;
    }
    if (block.kind === "html") {
      if (block.end ? block.end.test(line) : !line.trim()) this.block = { kind: "text" };
      return;
    }
    if (block.kind === "math") {
      if (block.end.test(line)) this.block = { kind: "text" };
      return;
    }
    const fence = fenceOpener(line);
    if (fence) {
      this.block = { kind: "fence", ...fence };
      return;
    }
    const html = htmlBlockEnd(line);
    if (html !== undefined) {
      // 同じ行で終わる HTML（<!-- ... --> など）はブロックにしない。
      if (!(html && html.test(line.replace(/^ {0,3}</, "")))) this.block = { kind: "html", end: html };
      return;
    }
    // 数式のブロック（$$ と \[ \]）の中の ``` もコードブロックにならない。閉じるまでは認めない。
    if (/^ {0,3}\$\$/.test(line)) this.block = { kind: "math", end: /^\s*\$\$+\s*$/ };
    else if (/^ {0,3}\\\[/.test(line) && !/\\\]\s*$/.test(line)) this.block = { kind: "math", end: /\\\]\s*$/ };
  }

  private drain(final: boolean) {
    const s = this.pending;
    let out = "";
    let i = 0;
    const put = (text: string) => {
      out += text;
      const parts = text.split("\n");
      this.line += parts[0];
      for (const part of parts.slice(1)) {
        this.endLine();
        this.line = part;
      }
    };
    while (i < s.length) {
      if (this.block.kind === "fence") {
        // コードブロックの中は書き換えない。行の終わりで閉じたかを見る。
        const newline = s.indexOf("\n", i);
        const end = newline < 0 ? s.length : newline + 1;
        put(s.slice(i, end));
        i = end;
        continue;
      }
      if (!this.headChecked && this.block.kind === "text") {
        const rest = s.slice(i);
        // ``` か ~~~ の途中で切れている。続きを待つ。
        if (!final && /^(?:`{1,2}|~{1,2})$/.test(rest)) break;
        if (/^(?:`{3,}|~{3,})/.test(rest)) {
          const newline = s.indexOf("\n", i);
          if (newline < 0 && !final && rest.length < MAX_HOLD) break;
          const lineText = newline < 0 ? rest : s.slice(i, newline);
          if (fenceOpener(lineText)) {
            // 開始の行（言語名など）は描かれないので、そのまま流す。
            put(newline < 0 ? rest : s.slice(i, newline + 1));
            i = newline < 0 ? s.length : newline + 1;
            continue;
          }
        }
        this.headChecked = true;
      }
      const char = s[i];
      if (char === "\\") {
        // エスケープ（\! \[ \` など）は 2 文字まとめて流す。
        if (i + 1 >= s.length && !final) break;
        put(s.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (char === "`") {
        let end = i;
        while (end < s.length && s[end] === "`") end += 1;
        if (end >= s.length && !final) break;
        const size = end - i;
        const newline = s.indexOf("\n", end);
        const lineEnd = newline < 0 ? s.length : newline;
        let close = -1;
        for (let k = end; k < lineEnd;) {
          if (s[k] !== "`") { k += 1; continue; }
          let m = k;
          while (m < lineEnd && s[m] === "`") m += 1;
          if (m - k === size) { close = k; break; }
          k = m;
        }
        // 閉じる候補が受け取った分の末尾にある（まだ伸びるかもしれない）か、閉じる前に切れている。続きを待つ。
        const atEdge = close >= 0 && close + size >= s.length && newline < 0;
        if (!final && newline < 0 && (close < 0 || atEdge) && s.length - i < MAX_HOLD) break;
        // インラインコードとして守るのは、同じ行で閉じ、中にも前にも表・数式・HTML の印がないものだけ
        // （それらが先にバッククォートを取ると、Markdown ではコードにならない）。
        const content = close >= 0 ? s.slice(end, close) : "";
        const code = close >= 0 && this.block.kind === "text" && !/[<$]/.test(this.line) && !/[|<$]/.test(content);
        const stop = code ? close + size : end;
        put(s.slice(i, stop));
        i = stop;
        continue;
      }
      if (char === "!") {
        if (i + 1 >= s.length && !final) break;
        if (s[i + 1] !== "[") {
          put("!");
          i += 1;
          continue;
        }
        const rest = s.slice(i, i + MAX_HOLD);
        const decision = imageDecision(rest, final || rest.length >= MAX_HOLD);
        if (decision === "wait") break;
        if (decision === "rewrite") {
          // ! を外して、画像をリンクにする（参照形式の ![alt][ref] も同じ）。
          put("[");
          i += 2;
          continue;
        }
        put(s.slice(i, i + decision));
        i += decision;
        continue;
      }
      put(char);
      i += 1;
    }
    this.pending = s.slice(i);
    return out;
  }
}

// 書き終わった本文全体を書き換える。
export function rewriteAnswerImages(text: string) {
  const guard = new AnswerImageGuard();
  return guard.push(text) + guard.finish();
}
