import type { RichBlock, RichDoc, RichInline, RichMark, RichParagraph } from "@/lib/slides/rich-text";

// AI がスライドの文字を Markdown で書き直したときの書式（marks）の扱い（docs/architecture/slides.md の「AI 编辑」）。
// read_note は太字・斜体・取り消し線・コード・リンクを Markdown で見せるので、それらはモデルが書いたとおりにする。
// 下線・文字色・文字サイズは Markdown で書けないので、変わっていない文字（段落の前後の同じ部分）に元の書式を移し、
// それでも残らなかったら提案カードで警告する（dropsFormatting）。

// Markdown で書けない書式。読むときは要素の見出しに注記するだけ。
const UNWRITABLE_MARKS = new Set<RichMark["type"]>(["underline", "color", "size"]);

export function isUnwritableMark(mark: RichMark): boolean {
  return UNWRITABLE_MARKS.has(mark.type);
}

const markKey = (mark: RichMark) => JSON.stringify(mark);

// 1 文字（UTF-16 の 1 単位）か、行内の数式・改行 1 つ。key が同じなら同じ中身。
type Atom = { key: string; node?: RichInline; ch?: string; marks: RichMark[] };

function atomsOf(paragraph: RichParagraph): Atom[] {
  const atoms: Atom[] = [];
  for (const node of paragraph.content ?? []) {
    if (node.type === "text") {
      for (const ch of node.text) {
        // サロゲートペアは 1 つの atom にする（絵文字の途中で書式が切り替わらないように）。
        atoms.push({ key: ch, ch, marks: node.marks ?? [] });
      }
    } else if (node.type === "hard_break") {
      atoms.push({ key: "\n", node, marks: [] });
    } else {
      atoms.push({ key: `\u0000math:${node.attrs.latex}`, node, marks: [] });
    }
  }
  return atoms;
}

function paragraphText(paragraph: RichParagraph): string {
  return atomsOf(paragraph).map((atom) => atom.key).join("");
}

function inlinesOf(atoms: Atom[]): RichInline[] {
  const out: RichInline[] = [];
  for (const atom of atoms) {
    if (atom.ch === undefined) {
      out.push(atom.node!);
      continue;
    }
    const prev = out[out.length - 1];
    const marks = atom.marks.length ? atom.marks : undefined;
    if (prev?.type === "text" && JSON.stringify(prev.marks ?? null) === JSON.stringify(marks ?? null)) {
      prev.text += atom.ch;
    } else {
      out.push(marks ? { type: "text", text: atom.ch, marks } : { type: "text", text: atom.ch });
    }
  }
  return out;
}

// 文書の中の段落（リストの項目の中を含む）を、出てくる順に。
function paragraphsOf(blocks: readonly RichBlock[], out: RichParagraph[] = []): RichParagraph[] {
  for (const block of blocks) {
    if (block.type === "paragraph") out.push(block);
    else if (block.type === "bullet_list" || block.type === "ordered_list") for (const item of block.content) paragraphsOf(item.content, out);
  }
  return out;
}

function mapParagraphs(blocks: readonly RichBlock[], map: (paragraph: RichParagraph) => RichParagraph): RichBlock[] {
  return blocks.map((block) => {
    if (block.type === "paragraph") return map(block);
    if (block.type === "bullet_list" || block.type === "ordered_list") {
      return { ...block, content: block.content.map((item) => ({ ...item, content: mapParagraphs(item.content, map) })) } as RichBlock;
    }
    return block;
  });
}

// 新しい段落ごとに、対応する元の段落の番号（無ければ -1）。同じ文字の段落を順に結び、間に残ったものは位置で結ぶ。
function alignParagraphs(oldTexts: string[], newTexts: string[]): number[] {
  const pairs = new Array<number>(newTexts.length).fill(-1);
  let from = 0;
  for (let i = 0; i < newTexts.length; i++) {
    for (let k = from; k < oldTexts.length; k++) {
      if (oldTexts[k] === newTexts[i]) {
        pairs[i] = k;
        from = k + 1;
        break;
      }
    }
  }
  let prevOld = -1;
  let i = 0;
  while (i < newTexts.length) {
    if (pairs[i] >= 0) {
      prevOld = pairs[i];
      i++;
      continue;
    }
    // 結べなかった新しい段落の並びと、その間の元の段落の並びを、前から位置で結ぶ。
    let end = i;
    while (end < newTexts.length && pairs[end] < 0) end++;
    const nextOld = end < newTexts.length ? pairs[end] : oldTexts.length;
    for (let offset = 0; i + offset < end && prevOld + 1 + offset < nextOld; offset++) pairs[i + offset] = prevOld + 1 + offset;
    i = end;
  }
  return pairs;
}

// 新しい文字の書式はそのまま（Markdown の見出し `###` が付けた見出しの色・大きさも含む）にして、
// 足りない種類の書けない書式だけを元から足す（見出しにした変わっていない前半が、後半と違う書式にならないように）。
function withUnwritable(writable: RichMark[], source: RichMark[]): RichMark[] {
  const added = source.filter((mark) => isUnwritableMark(mark) && !writable.some((other) => other.type === mark.type));
  return [...writable, ...added];
}

const sameUnwritable = (a: RichMark[], mark: RichMark) => a.some((other) => markKey(other) === markKey(mark));

function transferParagraph(before: RichParagraph, after: RichParagraph): RichParagraph {
  const oldAtoms = atomsOf(before);
  const newAtoms = atomsOf(after);
  let prefix = 0;
  while (prefix < oldAtoms.length && prefix < newAtoms.length && oldAtoms[prefix].key === newAtoms[prefix].key) prefix++;
  let suffix = 0;
  while (
    suffix < oldAtoms.length - prefix && suffix < newAtoms.length - prefix
    && oldAtoms[oldAtoms.length - 1 - suffix].key === newAtoms[newAtoms.length - 1 - suffix].key
  ) suffix++;
  const out = newAtoms.map((atom) => ({ ...atom }));
  for (let i = 0; i < prefix; i++) out[i].marks = withUnwritable(out[i].marks, oldAtoms[i].marks);
  for (let i = 0; i < suffix; i++) {
    const target = out[out.length - 1 - i];
    target.marks = withUnwritable(target.marks, oldAtoms[oldAtoms.length - 1 - i].marks);
  }
  // 書き換えた真ん中：元の真ん中の文字すべてに付いていた（挿入だけなら前後の両方に付いていた）書式は、新しい文字にも付ける。
  const oldMid = oldAtoms.slice(prefix, oldAtoms.length - suffix).filter((atom) => atom.ch !== undefined);
  const newMid = out.slice(prefix, out.length - suffix).filter((atom) => atom.ch !== undefined);
  if (newMid.length) {
    const around = oldMid.length
      ? oldMid
      : [oldAtoms[prefix - 1], oldAtoms[oldAtoms.length - suffix]].filter((atom): atom is Atom => Boolean(atom && atom.ch !== undefined));
    const shared = around.length === (oldMid.length || 2)
      ? around[0].marks.filter((mark) => isUnwritableMark(mark) && around.every((atom) => sameUnwritable(atom.marks, mark)))
      : [];
    if (shared.length) for (const atom of newMid) atom.marks = withUnwritable(atom.marks, shared);
  }
  const content = inlinesOf(out);
  const align = after.attrs?.align ?? before.attrs?.align ?? null;
  return content.length ? { type: "paragraph", attrs: { align }, content } : { type: "paragraph", attrs: { align } };
}

// before の書式（Markdown で書けないもの）と段落の配置を、after の変わっていない文字へ移した文書。
export function transferUnwritableMarks(before: RichDoc, after: RichDoc): RichDoc {
  const oldParagraphs = paragraphsOf(before.content);
  if (!oldParagraphs.length) return after;
  const newParagraphs = paragraphsOf(after.content);
  const pairs = alignParagraphs(oldParagraphs.map(paragraphText), newParagraphs.map(paragraphText));
  let index = 0;
  return {
    type: "doc",
    content: mapParagraphs(after.content, (paragraph) => {
      const pair = pairs[index++];
      return pair >= 0 ? transferParagraph(oldParagraphs[pair], paragraph) : paragraph;
    }),
  };
}

// 書式の付いた文字の並び（書式ごと）。並びの境目には \u0000 を入れる（別の並びをまたいで一致させない）。
function markedText(docs: readonly RichDoc[]) {
  const runs: { key: string; text: string }[] = [];
  const byKey = new Map<string, string>();
  const plain: string[] = [];
  for (const doc of docs) {
    for (const paragraph of paragraphsOf(doc.content)) {
      const atoms = atomsOf(paragraph);
      plain.push(atoms.map((atom) => atom.ch ?? (atom.key === "\n" ? "\n" : "\u0000")).join(""));
      const open = new Map<string, string>();
      const close = (key: string) => {
        const text = open.get(key);
        if (text === undefined) return;
        runs.push({ key, text });
        byKey.set(key, `${byKey.get(key) ?? ""}\u0000${text}`);
        open.delete(key);
      };
      for (const atom of atoms) {
        const keys = new Set(atom.marks.filter(isUnwritableMark).map(markKey));
        for (const key of [...open.keys()]) if (!keys.has(key) || atom.ch === undefined) close(key);
        if (atom.ch === undefined) continue;
        for (const key of keys) open.set(key, `${open.get(key) ?? ""}${atom.ch}`);
      }
      for (const key of [...open.keys()]) close(key);
    }
  }
  return { runs, byKey, plain: plain.join("\n") };
}

// 書き直した後も文字は残っているのに、Markdown で書けない書式（下線・文字色・文字サイズ）が外れたか。
// 文字ごと消した部分は数えない（書式を落としたのではなく、文を消した）。
export function dropsUnwritableFormatting(before: readonly RichDoc[], after: readonly RichDoc[]): boolean {
  const old = markedText(before);
  if (!old.runs.length) return false;
  const next = markedText(after);
  return old.runs.some(({ key, text }) => {
    const needle = text.trim();
    if (!needle) return false;
    return next.plain.includes(needle) && !(next.byKey.get(key) ?? "").includes(needle);
  });
}

// 要素の文字に付いている、Markdown で書けない書式の種類（読むときの注記）。
export function unwritableMarkTypes(doc: RichDoc): string[] {
  const found = new Set<string>();
  for (const paragraph of paragraphsOf(doc.content)) {
    for (const node of paragraph.content ?? []) {
      if (node.type !== "text") continue;
      for (const mark of node.marks ?? []) if (isUnwritableMark(mark)) found.add(mark.type);
    }
  }
  return ["underline", "color", "size"].filter((type) => found.has(type));
}
