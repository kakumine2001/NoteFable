// 回答の Markdown にある画像のうち、本アプリが回答に出す読み取り専用の画像（添付・提案の縮小画像・ノートのファイル）以外を、
// ふつうのリンクに書き換える。画像は表示しただけで読み込まれる。モデルが（Web の結果や添付ファイルに仕込まれた指示に従って）
// ページの内容を画像の URL に入れると、クリックなしで外へ送られてしまう（本アプリのほかの /api/ でも、ログインの開始や検索などが
// 利用者のクッキー付きで動いてしまう）。リンクなら押すまで何も送られない。
// ストリームの途中で切れた画像の記法も扱う（決まるまでその部分だけ流さずに待つ）。保存する本文は流した本文と同じになる。
// コードブロックとインラインコードの中は書き換えない。ただし Markdown がコードと見なすか確かでない書き方は、
// 書き換える側に倒す（書き換えすぎても「!」が 1 文字消えるだけで、見逃すと外へ送られるため）。
// 画面側（web のレンダラーと iOS の AnswerImagePolicy.swift）でも、同じ規則で許した画像以外はリンクとして描く。こちらは保存済みの本文のための守り。

// 1 つの書き方を決めるために待つ文字数の上限。超えたら書き換える側に倒して流す。
const MAX_HOLD = 4096;
// 回答に出してよい画像の URL（同じサイトの相対パス。どれも GET で持ち主を確かめて画像を返すだけの API）。
// 添付画像（/api/attachments/:id/image）、提案の縮小画像（/api/proposals/:id/image?change=&side=）、ノートのファイル（noteFileUrl）。
// iOS の AnswerImagePolicy.swift と同じ式にする。
const ALLOWED_IMAGE_URLS = [
  /^\/api\/attachments\/[A-Za-z0-9_-]{1,64}\/image$/,
  /^\/api\/proposals\/[A-Za-z0-9_-]{1,64}\/image\?change=\d{1,4}&side=(?:before|after)$/,
  /^\/api\/pages\/files\?key=note-files%2F[a-z0-9]{1,64}%2F[0-9a-f-]{36}\.[a-z0-9]{1,5}(?:&name=[A-Za-z0-9%._~!*'-]{0,600})?$/,
];
// 許す URL の頭（書きかけの URL を待つかどうかの判断だけに使う）。
const ALLOWED_PREFIXES = ["/api/attachments/", "/api/proposals/", "/api/pages/files?key="];

// 回答の中で読み込んでよい画像の URL か。
export function isAllowedAnswerImageUrl(url: string) {
  return !url.includes("..") && !url.includes("\\") && ALLOWED_IMAGE_URLS.some((pattern) => pattern.test(url));
}

// 書きかけの URL が、続きしだいで許す画像になりうるか。
function couldBeAllowed(partial: string) {
  return ALLOWED_PREFIXES.some((prefix) => (partial.length <= prefix.length ? prefix.startsWith(partial) : partial.startsWith(prefix)));
}

// 1 行の完全なインライン画像 ![alt](url "title")。代替テキストや題に括弧・バッククォート・\・<・$ があるものは扱わない
// （エスケープや HTML・数式で Markdown の区切りがずれうる。書き換える）。( の中の区切りはスペースとタブだけ認める
// （改行をまたぐと、流し方で結果が変わり、続きの行の頭を取り違える。ほかの空白は Markdown では区切りにならない）。
const INLINE_IMAGE = /^!\[[^[\]`\\<$\n]*\]\([ \t]*(?:<([^<>\n]*)>|([^\s()<>`]+))(?:[ \t]+"[^"`\\<$\n]*")?[ \t]*\)/;
// 書きかけのインライン画像（代替テキストの途中、] のあと、URL の途中）。( の後ろはスペースとタブだけを飛ばし、
// ほかの空白（NBSP など）は URL の頭として扱う（許す画像にはならないので、待たずに書き換える）。
const PARTIAL_IMAGE = /^!\[[^[\]`\\<$\n]*(?:\](?:\([ \t]*<?([^ \t\n>]*)[^\n]*)?)?$/;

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

type Fence = { char: string; size: number };

// 行頭のコードブロックの開始（``` / ~~~）。字下げのあるものはリストなどの中にあり、入れ物の終わりで閉じることがあるので扱わない
// （以後のコードブロックを信じない）。バッククォートの囲みは、言語名などの部分にバッククォートを含められない。
function fenceOpener(line: string): Fence | null {
  const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], size: match[1].length };
}

// コードブロックの終わり。Markdown と同じく、字下げは 3 つまで、同じ文字が開始以上の数、後ろは空白とタブだけ。
// （ゆるく閉じると、次の ``` を開始と取り違えて、Markdown がコードの外と見る部分を書き換えなくなる）
function closesFence(line: string, fence: Fence) {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return match !== null && match[1][0] === fence.char && match[1].length >= fence.size;
}

// これを見たら、以後のコードブロックを信じない（書き換える側に倒す）行。リスト・引用の中や字下げのある ``` / ~~~、
// HTML のブロックになりうる行頭の <、リンクの定義になりうる行頭の [、数式のブロック（$$・\[）。
// どれも Markdown（と数式の拡張）では、中の ``` がコードブロックにならなかったり、終わりの位置がずれたりする。
const UNSURE_BLOCK = /^[\s>*+\-.)\d]*(?:```|~~~|<|\[)|\$\$|\\\[/;
// これを含む行のあと（同じ段落の中）では、インラインコードを信じない。HTML・数式（$ と \( \[）は行をまたいで
// バッククォートを取りうる。URL（GFM の自動リンク）はバッククォートを含んで伸びる。リンクの宛先と題（](…)）、
// 参照のラベル（][…]）、脚注のラベル（[^…]）も、中のバッククォートをインラインコードより先に取る（相対パスでも、次の行に続いても）。
const UNSURE_CODE = /[<$]|\\[([]|:\/\/|www\.|\]\(|\]\[|\[\^/i;

export class AnswerImageGuard {
  // まだ流していない分（決まるまで待っている書き方）。
  private pending = "";
  // 流し終えた、いまの行の文字（行単位の判断に使う）。
  private line = "";
  // いま中にいるコードブロック。
  private fence: Fence | null = null;
  // コードブロックを信じてよいか。一度でも確かでない行を見たら、以後ずっと信じない。
  private trustFences = true;
  // いまの段落で、インラインコードを信じてよいか（空行で戻る）。
  private trustCode = true;
  // いまの行の頭（コードブロックの開始か）をもう調べたか。
  private headChecked = false;
  // 最後に流した文字が、エスケープされていない、画像の頭にならなかった ! か。
  private afterBang = false;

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
    if (this.fence) {
      if (closesFence(line, this.fence)) this.fence = null;
      return;
    }
    if (/^[ \t]*$/.test(line)) {
      this.trustCode = true;
      return;
    }
    const fence = this.trustFences ? fenceOpener(line) : null;
    if (fence) {
      this.fence = fence;
      this.trustCode = true;
      return;
    }
    if (UNSURE_BLOCK.test(line)) this.trustFences = false;
    if (UNSURE_CODE.test(line)) this.trustCode = false;
  }

  private drain(final: boolean) {
    // 改行は \n にそろえる（Markdown は \r と \r\n も改行と見る。そろえないと行の判断がずれる）。
    // 末尾の \r は、次に \n が来るかもしれないので待つ。
    const held = !final && this.pending.endsWith("\r") ? "\r" : "";
    const s = (held ? this.pending.slice(0, -1) : this.pending).replace(/\r\n?/g, "\n");
    let out = "";
    let i = 0;
    const put = (text: string) => {
      out += text;
      this.afterBang = false;
      const parts = text.split("\n");
      this.line += parts[0];
      for (const part of parts.slice(1)) {
        this.endLine();
        this.line = part;
      }    };
    while (i < s.length) {
      if (this.fence) {
        // コードブロックの中は書き換えない。行の終わりで閉じたかを見る。
        const newline = s.indexOf("\n", i);
        const end = newline < 0 ? s.length : newline + 1;
        put(s.slice(i, end));
        i = end;
        continue;
      }
      if (!this.headChecked && this.trustFences) {
        const rest = s.slice(i);
        // ``` か ~~~ の途中で切れている。続きを待つ。
        if (!final && /^(?:`{1,2}|~{1,2})$/.test(rest)) break;
        if (/^(?:`{3,}|~{3,})/.test(rest)) {
          const newline = s.indexOf("\n", i);
          if (newline < 0 && !final && rest.length < MAX_HOLD) break;
          const lineText = newline < 0 ? rest : s.slice(i, newline);
          // 待ちきれない長さ（MAX_HOLD 以上）の行は、開始の行と決めずにふつうの行として書き換える。行の残りにバッククォートが来ると
          // 開始の行にならず、中の画像が描かれるため。一度に受け取ったときも同じにする（流し方で結果を変えない）。
          // 行が終わって開始の行と分かれば、endLine でコードブロックに入る。
          if (lineText.length < MAX_HOLD && fenceOpener(lineText)) {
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
        // インラインコードとして守るのは、同じ行で、開始から MAX_HOLD 文字までに閉じ（閉じる並びのすぐ後ろまで見えていること。
        // 待ちきれずに決めるときに、閉じる並びが後から伸びて閉じなくなることがないように。一度に受け取ったときも同じ範囲だけ見る）、
        // 段落のそれまでにも中にも表・数式・HTML・URL・リンクの印がないものだけ
        // （それらが先にバッククォートを取ると、Markdown ではコードにならない）。守れなかったバッククォートは、
        // Markdown では別の組み合わせになりうるので、段落の残りのインラインコードも信じない。
        const content = close >= 0 ? s.slice(end, close) : "";
        const code = close >= 0 && close + size - i < MAX_HOLD && this.trustCode && !UNSURE_CODE.test(this.line) && !/[|<$]/.test(content);
        if (!code) this.trustCode = false;
        const stop = code ? close + size : end;
        put(s.slice(i, stop));
        i = stop;
        continue;
      }
      if (char === "!") {
        if (i + 1 >= s.length && !final) break;
        if (s[i + 1] !== "[") {
          put("!");
          this.afterBang = true;
          i += 1;
          continue;
        }
        const rest = s.slice(i, i + MAX_HOLD);
        const decision = imageDecision(rest, final || rest.length >= MAX_HOLD);
        if (decision === "wait") break;
        if (decision === "rewrite") {
          // ! を外して、画像をリンクにする（参照形式の ![alt][ref] も同じ）。
          // すぐ前が ! だと、外しても前の ! と [ でまた画像になる（!![x](…)）。そのときは ! をエスケープして残す。
          put(this.afterBang ? "\\![" : "[");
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
    this.pending = s.slice(i) + held;
    return out;
  }
}

// 書き終わった本文全体を書き換える。
export function rewriteAnswerImages(text: string) {
  const guard = new AnswerImageGuard();
  return guard.push(text) + guard.finish();
}
