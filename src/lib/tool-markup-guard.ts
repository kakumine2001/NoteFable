import { msg } from "@/lib/i18n/translate";
// 上流がツール呼び出しを本文として返した場合、表示・保存前に止める。
// DeepSeek の DSML の印はどこにあっても止める。<tool_result> は DeepSeek が DSML と並べて出すことがあるが、
// 普通の回答でも XML の説明などに出てくるので、コードブロックの外で行の先頭にあるときだけ止める。
const DSML_MARKERS = ["｜", "｜｜", "|", "||"].flatMap((bar) => [
  `<${bar}DSML${bar}`,
  `</${bar}DSML${bar}`,
]);
const LINE_MARKERS = ["<tool_result>", "</tool_result>"];

// コードブロック（``` / ~~~）。answer-image-guard.ts と同じく、開始の文字と数を覚え、同じ文字が開始以上の数で、
// 後ろが空白だけの行で閉じる（```js``` x のような行や、4 つの ```` の中の ``` で開閉を取り違えない）。
// ここでは字下げしたコードブロック（リストの中など）も数える（行頭の空白は除いて見る）。
type Fence = { char: string; size: number };

function fenceOpener(head: string): Fence | null {
  // CRLF の行は末尾に \r が残る。. は \r や U+2028 に合わないので、言語名などの部分は [\s\S] でどの文字も許す。
  const match = /^(`{3,}|~{3,})([\s\S]*)$/.exec(head);
  if (!match) return null;
  // バッククォートの囲みは、言語名などの部分にバッククォートを含められない。
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], size: match[1].length };
}

function closesFence(head: string, fence: Fence) {
  const match = /^(`+|~+)[ \t\r]*$/.exec(head);
  return match !== null && match[1][0] === fence.char && match[1].length >= fence.size;
}

// 1 行（行頭の空白を除いたもの）を読んだあとのコードブロックの状態。
function nextFence(fence: Fence | null, head: string) {
  if (fence) return closesFence(head, fence) ? null : fence;
  return fenceOpener(head);
}

// 壊れたツール応答の失敗文（モデルを替えるか送り直せば直ることが多い）。
export const INVALID_TOOL_RESPONSE_MESSAGE = msg("The AI returned an invalid tool response. Please retry or switch to another model.");

function hasDsml(text: string) {
  return DSML_MARKERS.some((marker) => text.includes(marker));
}

// 行頭の空白を除いた部分が、まだ印やコードブロックの始まりになりうるか（決めるには続きが要る）。
function undecidedHead(head: string) {
  return LINE_MARKERS.some((marker) => head.length < marker.length && marker.startsWith(head));
}

// 文全体に壊れたツール記法があるか。lineMarkers が false なら DSML の印だけを見る（DeepSeek 以外の回答の履歴）。
export function hasToolMarkup(text: string, { lineMarkers = true }: { lineMarkers?: boolean } = {}) {
  if (hasDsml(text)) return true;
  if (!lineMarkers) return false;
  let fence: Fence | null = null;
  for (const line of text.split("\n")) {
    const head = line.trimStart();
    if (!fence && LINE_MARKERS.some((marker) => head.startsWith(marker))) return true;
    fence = nextFence(fence, head);
  }
  return false;
}

export class ToolMarkupGuard {
  // まだ流していない分。行の先頭が決まるまでと、DSML の印の途中で切れた末尾をここに残す。
  private pending = "";
  // いまの行のうち、すでに流した分。コードブロックの開始・終了は行の終わりまで見ないと決まらないので、行末で判定する。
  private line = "";
  private fence: Fence | null = null;
  // pending の先頭の行が、印ではないと決まったか。
  private lineDecided = false;

  push(delta: string) {
    this.pending += delta;
    if (hasDsml(this.pending)) throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
    let ready = "";
    for (;;) {
      const newline = this.pending.indexOf("\n");
      if (!this.lineDecided) {
        const head = (newline < 0 ? this.pending : this.pending.slice(0, newline)).trimStart();
        // 行の先頭がまだ決まらない（空白だけ、または印の途中）。続きを待つ。
        if (newline < 0 && undecidedHead(head)) break;
        if (!this.fence && LINE_MARKERS.some((marker) => head.startsWith(marker))) throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
        this.lineDecided = true;
      }
      if (newline >= 0) {
        this.fence = nextFence(this.fence, (this.line + this.pending.slice(0, newline)).trimStart());
        ready += this.pending.slice(0, newline + 1);
        this.pending = this.pending.slice(newline + 1);
        this.line = "";
        this.lineDecided = false;
        continue;
      }
      // 行の途中：DSML の印の途中で分かれた末尾だけを残し、ほかは流す。
      let keep = 0;
      for (const marker of DSML_MARKERS) {
        for (let size = 1; size < marker.length; size += 1) {
          if (this.pending.endsWith(marker.slice(0, size))) keep = Math.max(keep, size);
        }
      }
      const flushed = this.pending.slice(0, this.pending.length - keep);
      ready += flushed;
      this.line += flushed;
      this.pending = this.pending.slice(this.pending.length - keep);
      break;
    }
    return ready;
  }

  finish() {
    const tail = this.pending;
    this.pending = "";
    // 単独の < や </、``` などは通常の文章でも使う。3 文字以上の印の途中で終わったときだけ、壊れた応答とみなす。
    const head = tail.trimStart();
    const partialDsml = DSML_MARKERS.some((marker) => {
      for (let size = 3; size < marker.length; size += 1) if (tail.endsWith(marker.slice(0, size))) return true;
      return false;
    });
    this.line = "";
    const partialLine = !this.lineDecided && !this.fence && head.length >= 3
      && LINE_MARKERS.some((marker) => head.length < marker.length && marker.startsWith(head));
    if (partialDsml || partialLine) throw new Error(msg("AI returned an incomplete tool response. Please retry."));
    return tail;
  }
}
