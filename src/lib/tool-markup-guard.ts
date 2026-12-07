import { msg } from "@/lib/i18n/translate";
// 上流がツール呼び出しを本文として返した場合、表示・保存前に止める。
// DeepSeek の DSML の印はどこにあっても止める。<tool_result> は DeepSeek が DSML と並べて出すことがあるが、
// 普通の回答でも XML の説明などに出てくるので、コードブロックの外で行の先頭にあるときだけ止める。
const DSML_MARKERS = ["｜", "｜｜", "|", "||"].flatMap((bar) => [
  `<${bar}DSML${bar}`,
  `</${bar}DSML${bar}`,
]);
const LINE_MARKERS = ["<tool_result>", "</tool_result>"];
// コードブロックの開始・終了の行（``` と ~~~）。
const FENCE = /^(?:```|~~~)/;
const LINE_HEADS = ["```", "~~~", ...LINE_MARKERS];

// 壊れたツール応答の失敗文（モデルを替えるか送り直せば直ることが多い）。
export const INVALID_TOOL_RESPONSE_MESSAGE = msg("The AI returned an invalid tool response. Please retry or switch to another model.");

function hasDsml(text: string) {
  return DSML_MARKERS.some((marker) => text.includes(marker));
}

// 行頭の空白を除いた部分が、まだ印やコードブロックの始まりになりうるか（決めるには続きが要る）。
function undecidedHead(head: string) {
  return LINE_HEADS.some((marker) => head.length < marker.length && marker.startsWith(head));
}

// 文全体に壊れたツール記法があるか。lineMarkers が false なら DSML の印だけを見る（DeepSeek 以外の回答の履歴）。
export function hasToolMarkup(text: string, { lineMarkers = true }: { lineMarkers?: boolean } = {}) {
  if (hasDsml(text)) return true;
  if (!lineMarkers) return false;
  let inFence = false;
  for (const line of text.split("\n")) {
    const head = line.trimStart();
    if (FENCE.test(head)) inFence = !inFence;
    else if (!inFence && LINE_MARKERS.some((marker) => head.startsWith(marker))) return true;
  }
  return false;
}

export class ToolMarkupGuard {
  // まだ流していない分。行の先頭が決まるまでと、DSML の印の途中で切れた末尾をここに残す。
  private pending = "";
  private inFence = false;
  // pending の先頭の行が、印でもコードブロックの区切りでもないと決まったか。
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
        if (FENCE.test(head)) this.inFence = !this.inFence;
        else if (!this.inFence && LINE_MARKERS.some((marker) => head.startsWith(marker))) throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
        this.lineDecided = true;
      }
      if (newline >= 0) {
        ready += this.pending.slice(0, newline + 1);
        this.pending = this.pending.slice(newline + 1);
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
      ready += this.pending.slice(0, this.pending.length - keep);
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
    const partialLine = !this.lineDecided && !this.inFence && head.length >= 3
      && LINE_MARKERS.some((marker) => head.length < marker.length && marker.startsWith(head));
    if (partialDsml || partialLine) throw new Error(msg("AI returned an incomplete tool response. Please retry."));
    return tail;
  }
}
