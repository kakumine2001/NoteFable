// 回答の Markdown を、記号を外した読める文字のまとまりに直す（描き手の断片がまだ・読めなかった・オフラインのときの仮の表示。assistant-markdown.tsx）。
// 本物の描き手（react-markdown、skipHtml）が出さないもの（HTML・HTML のコメント・リンク先・リンクの定義）は、ここでも出さない。
// 書式（見出し・強調・表の罫線・引用の > など）は外して文字だけ残す。段落・コードブロックの分け方だけ合わせ、細かい規則までは真似しない。

export type PlainAnswerBlock = { kind: "text" | "code"; text: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
// 中身ごと出さない HTML（CommonMark の HTML ブロック 1・2 種：script / pre / style / textarea とコメント）。閉じていなければ最後まで。
const HTML_RAW_BLOCK = /<(script|pre|style|textarea)\b[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
// HTML ブロック（CommonMark 6・7 種）で始まるまとまりは、空行まで出さない。6 種：ブロック要素のタグで始まる行。
// 7 種：完全な開始・終了タグだけの行。<b>注意</b>：… のように文が続く行は段落で、タグだけ外して文字は出す（本物の描き手と同じ）。
const HTML_BLOCK_TAGS = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_TAG_ALONE = "(?:<[A-Za-z][A-Za-z0-9-]*(?:\\s+[A-Za-z_:][\\w.:-]*(?:\\s*=\\s*(?:[^\\s\"'=<>`]+|'[^']*'|\"[^\"]*\"))?)*\\s*\\/?>|<\\/[A-Za-z][A-Za-z0-9-]*\\s*>)\\s*$";
const HTML_BLOCK_START = new RegExp(`^ {0,3}(?:<\\/?(?:${HTML_BLOCK_TAGS})(?:\\s|\\/?>|$)|${HTML_TAG_ALONE})`, "i");
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+\s*)$/;
const LINK_DEFINITION = /^ {0,3}\[(?!\^)([^\]]+)\]:\s*\S/;
const CODE_SPAN = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g;

function isClosingFence(line: string, fence: string) {
  const trimmed = line.trim();
  return /^ {0,3}(`{3,}|~{3,})\s*$/.test(line) && trimmed[0] === fence[0] && trimmed.length >= fence.length;
}

const linkLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

function plainInline(text: string, labels: ReadonlySet<string>) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/\[([^\]]+)\](?![(:])/g, (whole, label: string) => (labels.has(linkLabel(label)) ? label : whole))
    .replace(/<((?:https?|mailto):[^\s<>]+)>/gi, "$1")
    .replace(/<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>/g, "")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/(^|[^\w*\\])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w\\])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

// コードスパンの中は書かれたまま（強調などを外さない）。囲みの ` だけ外す。
function plainSpans(text: string, labels: ReadonlySet<string>) {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(CODE_SPAN)) {
    out += plainInline(text.slice(last, match.index), labels);
    const inner = match[2].replace(/\n/g, " ");
    out += /^ .* $/.test(inner) && inner.trim() ? inner.slice(1, -1) : inner;
    last = match.index + match[0].length;
  }
  return out + plainInline(text.slice(last), labels);
}

function plainParagraph(lines: string[], labels: ReadonlySet<string>) {
  if (HTML_BLOCK_START.test(lines[0])) return "";
  const isTable = lines.some((line) => TABLE_SEPARATOR.test(line));
  const kept: string[] = [];
  for (const raw of lines) {
    if (LINK_DEFINITION.test(raw) || THEMATIC_BREAK.test(raw) || (isTable && TABLE_SEPARATOR.test(raw))) continue;
    let line = raw
      .replace(/^ {0,3}(?:>\s?)+/, "")
      .replace(/^ {0,3}#{1,6}(?:\s+|$)/, "")
      .replace(/^(\s*)[-*+]\s+\[[xX]\]\s+/, "$1☑ ")
      .replace(/^(\s*)[-*+]\s+\[ \]\s+/, "$1☐ ")
      .replace(/^(\s*)[-*+]\s+/, "$1• ")
      .replace(/^\[\^([^\]]+)\]:\s*/, "$1. ");
    if (/^#{1,6}\s/.test(raw.trimStart())) line = line.replace(/\s+#+\s*$/, "");
    if (isTable && line.includes("|")) {
      line = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim()).join(" · ");
    }
    kept.push(line);
  }
  return plainSpans(kept.join("\n"), labels).trim();
}

export function plainAnswerBlocks(markdown: string): PlainAnswerBlock[] {
  const blocks: PlainAnswerBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  // 定義のある [名前] はリンクとして描かれる（文字だけ残す）。定義の無い [ ] はそのままの文字。
  const labels = new Set<string>();
  for (const line of lines) {
    const definition = LINK_DEFINITION.exec(line);
    if (definition) labels.add(linkLabel(definition[1]));
  }
  let text: string[] = [];
  const flushText = () => {
    if (!text.length) return;
    const source = text.join("\n").replace(HTML_COMMENT, "").replace(HTML_RAW_BLOCK, "");
    text = [];
    for (const paragraph of source.split(/\n[ \t]*\n/)) {
      const paragraphLines = paragraph.split("\n").filter((line) => line.trim());
      if (!paragraphLines.length) continue;
      const plain = plainParagraph(paragraphLines, labels);
      if (plain) blocks.push({ kind: "text", text: plain });
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    const open = FENCE_OPEN.exec(lines[index]);
    // ``` の後ろの言語名に ` を含むものは囲みではない（CommonMark）。
    if (!open || (open[1][0] === "`" && lines[index].slice(open.index + open[0].length).includes("`"))) {
      text.push(lines[index]);
      continue;
    }
    flushText();
    const code: string[] = [];
    let end = index + 1;
    while (end < lines.length && !isClosingFence(lines[end], open[1])) code.push(lines[end++]);
    blocks.push({ kind: "code", text: code.join("\n") });
    index = end;
  }
  flushText();
  return blocks;
}
