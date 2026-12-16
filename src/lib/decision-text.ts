// A scheme can directly follow Markdown emphasis, CJK or an underscore.
// Match destinations before slicing the text, without evaluating the links.
const START = /https?:\/\/|www\.|notefable:\/\/|(?:page|whiteboard|attachment):(?=[\w-])|\/api\/(?:pages|attachments|files)(?:\/|\?)/giu;

export function decisionText(value: string, keepOffsets = false) {
  let cursor = 0;
  const parts: string[] = [];
  for (const match of value.matchAll(START)) {
    const start = match.index;
    if (start < cursor) continue;
    const wrapped = start > 0 && value[start - 1] === "(";
    const markdown = wrapped && value[start - 2] === "]";
    let end = start + match[0].length;
    let depth = 0;
    while (end < value.length && !/[\s<>"']/u.test(value[end])) {
      if (value[end] === "(") depth++;
      if (value[end] === ")") {
        if (!depth && wrapped) break;
        depth--;
      }
      end++;
    }
    const from = markdown ? start - 1 : start;
    if (markdown && value[end] === ")") end++;
    parts.push(value.slice(cursor, from), keepOffsets ? " ".repeat(end - from) : markdown ? "" : "[link]");
    cursor = end;
  }
  return cursor ? parts.join("") + value.slice(cursor) : value;
}
