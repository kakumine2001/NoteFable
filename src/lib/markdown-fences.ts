// Markdown のコードの囲み（``` や ~~~）を 1 行ずつ追う規則。どの行が囲みを開く・閉じるかは、その Markdown を読む側でちがう。
// チャットの画像の参照（note-attachments.ts）は、読む側と同じ規則で囲みの外だけを探す
// （囲みの外の画像を落とさず、囲みの中の参照を写して容量を使わない）。

export type Fence = {
  char: string;
  length: number;
  // 開く行の、記号の並びより前（行頭の空白と、箇条書きの印）と後ろ（言語名など）。
  lead: string;
  info: string;
};

export type FenceRules = {
  open(line: string): Fence | null;
  closes(line: string, fence: Fence): boolean;
};

// 閉じる行：前後の空白を除くと、開いた行と同じ記号だけが開いた数以上並ぶ。
function closesFence(line: string, fence: Fence) {
  const text = line.trim();
  return text.length >= fence.length && [...text].every((char) => char === fence.char);
}

const SLIDE_BODY_OPEN = /^(\s*(?:(?:[-*+]|\d{1,3}[.)])\s+)?)(`{3,}|~{3,})(.*)$/;

// スライドの本文（slides/ai-edit.ts の parseBodyMarkdown。ai-prompt.ts の openFence と同じ）。
// ``` も ~~~ も囲みで、箇条書きの行で開くもの（- ```）も数える。``` の後ろに ` がある行は、同じ行で閉じるインラインのコード。
export const SLIDE_BODY_FENCES: FenceRules = {
  open(line) {
    const match = SLIDE_BODY_OPEN.exec(line);
    if (!match || (match[2][0] === "`" && match[3].includes("`"))) return null;
    return { char: match[2][0], length: match[2].length, lead: match[1], info: match[3] };
  },
  closes: closesFence,
};

const NOTE_OPEN = /^(`{3,})([\w+#.-]*)\s*$/;

// ノート（note-markdown.ts の markdownToBlocks）。前後の空白を除いて ``` と言語名だけの行。~~~ や箇条書きの行のもの、
// 言語名の後ろに説明が続く行は囲みにしない（段落の文字のまま）。
export const NOTE_FENCES: FenceRules = {
  open(line) {
    const match = NOTE_OPEN.exec(line.trim());
    return match ? { char: "`", length: match[1].length, lead: "", info: match[2] } : null;
  },
  closes: closesFence,
};
