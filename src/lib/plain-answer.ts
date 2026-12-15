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
const HTML_BLOCK_START = new RegExp(`^ {0,3}<\\/?(?:${HTML_BLOCK_TAGS})(?:\\s|\\/?>|$)`, "i");
const HTML_STANDALONE = new RegExp(`^ {0,3}${HTML_TAG_ALONE}`, "i");
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|=+\s*)$/;
// 参照先とタイトルはそれぞれ次の行から始められる。定義の後の通常の行は残す。
const LINK_DEFINITION = /^ {0,3}\[(?!\^)((?:\\.|[^\]\\\n])+)\]:[ \t]*(?:\n[ \t]*)?(?:<(?:\\.|[^>\\\n])*>|\S+)(?:(?:[ \t]+|\n[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^)\\])*\)))?[ \t]*$/gm;
const CODE_SPAN = /(?<!`)(`+)(?!`)((?:[^\n]|\n(?![ \t]*\n))*?)(?<!`)\1(?!`)/g;

function isClosingFence(line: string, fence: string) {
  const trimmed = line.trim();
  return /^ {0,3}(`{3,}|~{3,})\s*$/.test(line) && trimmed[0] === fence[0] && trimmed.length >= fence.length;
}

const linkLabel = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();

// URL 中の対になった括弧と、<…> 内やタイトル内の括弧はリンクの終わりではない。
function linkEnd(text: string, start: number) {
  let depth = 1;
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") { i++; continue; }
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "<" && (i === start || /\s/.test(text[i - 1]))) quote = ">";
    else if ((c === '"' || c === "'") && /\s/.test(text[i - 1])) quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

function stripLinkTargets(text: string) {
  if (!text.includes("](")) return text;
  const chars = text.split("");
  const openings: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "[") openings.push(i);
    if (text[i] !== "]") continue;
    const open = openings.pop();
    if (open === undefined || text[i + 1] !== "(") continue;
    const end = linkEnd(text, i + 2);
    if (end === -1) continue;
    if (text[open - 1] === "!") chars[open - 1] = "";
    chars[open] = "";
    chars.fill("", i, end + 1);
    i = end;
  }
  return chars.join("");
}

function plainInline(text: string, labels: ReadonlySet<string>) {
  return stripLinkTargets(text)
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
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

function plainParagraph(lines: string[], labels: ReadonlySet<string>) {
  const isTable = lines.some((line) => TABLE_SEPARATOR.test(line));
  const kept: string[] = [];
  for (const raw of lines) {
    if (THEMATIC_BREAK.test(raw) || (isTable && TABLE_SEPARATOR.test(raw))) continue;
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
  return plainInline(kept.join("\n"), labels).trim();
}

export function plainAnswerBlocks(
  markdown: string,
  maskMath?: (text: string, keep: (latex: string) => string) => string,
): PlainAnswerBlock[] {
  const blocks: PlainAnswerBlock[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").replaceAll("\0", "\ufffd").split("\n");
  // 定義のある [名前] はリンクとして描かれる（文字だけ残す）。定義の無い [ ] はそのままの文字。
  const labels = new Set<string>();
  const spans: string[] = [];
  let text: string[] = [];
  const flushText = () => {
    if (!text.length) return;
    // HTML を消す前にコードスパンを退避する。本文の NUL は上で置き換え済み。
    const keep = (value: string) => `\0${spans.push(value) - 1}\0`;
    const raw = text.join("\n");
    const source = (maskMath ? maskMath(raw, keep) : raw).replace(CODE_SPAN, (_, _ticks, code: string) => {
      const inner = code.replace(/\n/g, " ");
      return keep(/^ .* $/.test(inner) && inner.trim() ? inner.slice(1, -1) : inner);
    }).replace(HTML_COMMENT, "").replace(HTML_RAW_BLOCK, "");
    text = [];
    for (const paragraph of source.split(/\n[ \t]*\n/)) {
      const body = paragraph.replace(LINK_DEFINITION, (_, label: string) => {
        labels.add(linkLabel(label));
        return "";
      });
      if (body.trim()) blocks.push({ kind: "text", text: body });
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    // ブロック要素は段落の途中でも始まる。中のフェンスをコードとして取り出さない。
    const line = lines[index];
    const rawTag = /^ {0,3}<(script|pre|style|textarea)(?=[\s>]|$)/i.exec(line);
    const until = rawTag ? new RegExp(`</${rawTag[1]}>`, "i") : /^ {0,3}<!--/.test(line) ? /-->/ : null;
    if (until) {
      flushText();
      while (index < lines.length && !until.test(lines[index])) index++;
      continue;
    }
    if (HTML_BLOCK_START.test(line) || (!text.at(-1)?.trim() && HTML_STANDALONE.test(line))) {
      flushText();
      while (index + 1 < lines.length && lines[index + 1].trim()) index++;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    // ``` の後ろの言語名に ` を含むものは囲みではない（CommonMark）。
    if (!open || (open[1][0] === "`" && line.slice(open[0].length).includes("`"))) {
      text.push(line);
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
  // 後から出てくる参照定義も解決してからコードを戻す。
  return blocks.flatMap((block) => {
    if (block.kind === "code") return [block];
    const plain = plainParagraph(block.text.split("\n").filter((line) => line.trim()), labels);
    return plain ? [{ kind: "text" as const, text: plain.replace(/\0(\d+)\0/g, (_, i) => spans[Number(i)]) }] : [];
  });
}
