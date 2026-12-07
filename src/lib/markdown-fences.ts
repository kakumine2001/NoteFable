// ノートの Markdown（note-markdown.ts の markdownToBlocks）のコードの囲み（```）を 1 行ずつ追う規則。
// チャットの画像の参照（note-attachments.ts の noteProseLines）も同じ規則で囲みの外だけを探す
// （囲みの外の画像を落とさず、囲みの中の参照を写して容量を使わない）。
// スライドの本文は prepareNoteMarkdown を通して読むので、そちらの判断を使う（slides/ai-edit.ts の slideBodyProseLines）。

export type Fence = {
  char: string;
  length: number;
  // 開く行の、記号の並びより前と後ろ（言語名など）。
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
