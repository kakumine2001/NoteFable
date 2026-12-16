// 横断検索で表記ゆれを吸収するための「畳み込み」。
// 規則: NFKC（全角英数→半角、半角カナ→全角カナ、互換文字の統一）→ 小文字 → ひらがな→カタカナ → 引用符・ダッシュを ASCII に。
// JS 側（語・抜粋・ハイライト）はこの畳み込みで文字列を比べる。DB 側は本文を畳み込まず、語のほうを「その語に畳み込まれる元の表記すべて」に
// 広げた正規表現にして探す（termMatcher）。lower() + normalize(NFKC) + translate() を全行にかけると 3 MB で 6〜35 倍遅くなるため。
// prisma を読み込まない純粋なモジュールなので、ダイアログ（クライアント）からも import できる。

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
// ぁ〜ゖ と 繰り返し記号 ゝゞ。カタカナはちょうど 0x60 後ろにある。
const HIRAGANA_CODES = [...range(0x3041, 0x3096), 0x309d, 0x309e];
const KANA_OFFSET = 0x60;
const HIRAGANA_PATTERN = new RegExp(`[${String.fromCharCode(...HIRAGANA_CODES)}]`, "g");

// 組版用の引用符・ダッシュ。NFKC では ASCII にならないが、AI の回答や PDF では ’ や – で書かれ、検索では ' や - と打つ。
const TYPOGRAPHY = new Map<string, string>([
  ...[0x2018, 0x2019, 0x201a, 0x201b, 0x2032].map((code): [string, string] => [String.fromCharCode(code), "'"]),
  ...[0x201c, 0x201d, 0x201e, 0x201f, 0x2033].map((code): [string, string] => [String.fromCharCode(code), '"']),
  ...[0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212].map((code): [string, string] => [String.fromCharCode(code), "-"]),
]);
const TYPOGRAPHY_PATTERN = new RegExp(`[${[...TYPOGRAPHY.keys()].join("")}]`, "g");

// 合成文字・半角濁点・ハングル字母や、肌の色・国旗・ZWJ で連なる絵文字は表示上の 1 文字ごとに位置を記録する。
// 単純な英数字・漢字・かなだけの長い文は、Segmenter を通さずそのままコードポイント単位で読める。
const CONTINUATION = /^[\p{M}\uff9e\uff9f]/u;
const JAMO = /[\u1100-\u11ff]/u;
const HANGUL_SUFFIX = /[\u1161-\u1175\u11a8-\u11c2\u3131-\u3163\uffa1-\uffdc]/u;
const COMPLEX_EMOJI = /[\u200d\p{Emoji_Modifier}\p{Regional_Indicator}\u{e0020}-\u{e007f}]/u;
const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

// NFKC で初声 + 母音、または終声のない音節 + 終声になるときだけ繋げる。
// 互換字母・半角字母は元の字素境界をまたぐ。逆に孤立した母音や次の初声を巻き込まない。
// 候補は 1 文字に正規化されるため、付け足しても長さが増えないときだけ合成された。
function joinsHangul(text: string, from: number, at: number) {
  if (at - from > 2 || !HANGUL_SUFFIX.test(text[at])) return false;
  return text.slice(from, at + 1).normalize("NFKC").length === text.slice(from, at).normalize("NFKC").length;
}

function forEachCluster(text: string, emit: (from: number, to: number) => void, through?: number) {
  let from = 0;
  let at = 0;
  const consume = (part: string) => {
    if (at > from && !CONTINUATION.test(part) && !joinsHangul(text, from, at)) {
      emit(from, at);
      from = at;
    }
    at += part.length;
  };
  if (graphemes && (through !== undefined || COMPLEX_EMOJI.test(text))) {
    for (const { segment } of graphemes.segment(text)) {
      // 例: ㄱᅡᆨ の字素は「ㄱ」「ᅡᆨ」。絵文字の有無によらず字母だけは同じ規則で再分割する。
      if (segment.length > 1 && JAMO.test(segment)) {
        for (const char of segment) consume(char);
      } else consume(segment);
      if (through !== undefined && from >= through) return;
    }
  } else {
    for (const char of text) consume(char);
  }
  if (at > from) emit(from, at);
}

function foldCluster(cluster: string) {
  // ASCII 1 文字は NFKC で変わらない（長い英文でも normalize() を何千回も呼ばないための近道）。
  if (cluster.length === 1 && cluster.charCodeAt(0) < 0x80) return cluster.toLowerCase();
  const folded = cluster
    .normalize("NFKC")
    .toLowerCase()
    .replace(HIRAGANA_PATTERN, (char) => String.fromCharCode(char.charCodeAt(0) + KANA_OFFSET))
    .replace(TYPOGRAPHY_PATTERN, (char) => TYPOGRAPHY.get(char) ?? char);
  // わ + 濁点は片仮名に変換して初めて 1 文字の ヷ になる。
  return folded.includes("\u3099") ? folded.normalize("NFC") : folded;
}

export type FoldMap = {
  folded: string;
  // folded[i] は元の文字列の [starts[i], ends[i]) から生まれた（UTF-16 の位置）。展開（㌔→キロ）や合成（ﾃ+ﾞ→デ）で長さが変わっても対応する。
  starts: Uint32Array;
  ends: Uint32Array;
};

export function foldWithMap(text: string): FoldMap {
  const starts: number[] = [];
  const ends: number[] = [];
  let folded = "";
  forEachCluster(text, (from, to) => {
    const piece = foldCluster(text.slice(from, to));
    folded += piece;
    for (let index = 0; index < piece.length; index++) {
      starts.push(from);
      ends.push(to);
    }
  });
  return { folded, starts: Uint32Array.from(starts), ends: Uint32Array.from(ends) };
}

// 検索語の畳み込み。NUL は PostgreSQL の text に入らず、クエリが失敗するので取り除く。
export function foldSearchText(text: string): string {
  return foldWithMap(text).folded.replace(/\0/g, "");
}

// 1〜2 文字の英数字の語（"ai"、"a1"）は、単語の先頭でだけ一致させる（"detail" や "sustainable" の中の "ai" は拾わない）。
// 部分一致のままだと、2 文字の略語を打つたびにほとんどの英文が当たってしまう。日本語など ASCII 以外の語は、これまでどおり部分一致。
const SHORT_TERM = /^[a-z0-9]{1,2}$/;
export const isShortAsciiTerm = (term: string) => SHORT_TERM.test(term);

function startsAtWordHead(folded: string, at: number) {
  return at === 0 || !/[a-z0-9]/.test(folded[at - 1]);
}

// folded（畳み込み済み）の at の位置で語として一致してよいか。
function acceptsMatch(folded: string, at: number, term: string) {
  return !isShortAsciiTerm(term) || startsAtWordHead(folded, at);
}

// terms は畳み込み済み（parseSearchTerms の結果）。畳み込み済みの文字列に語がいくつ含まれるか（重複なしの語の数）。
function countTermsIn(folded: string, terms: string[]) {
  let count = 0;
  for (const term of terms) {
    if (!term) continue;
    for (let from = folded.indexOf(term); from >= 0; from = folded.indexOf(term, from + 1)) {
      if (acceptsMatch(folded, from, term)) {
        count++;
        break;
      }
    }
  }
  return count;
}

// text に含まれる語の数。表記ゆれ（全角・半角、ひらがな・カタカナ、大文字・小文字）を吸収して数える。
export function countMatchedTerms(text: string, terms: string[]) {
  return text ? countTermsIn(foldSearchText(text), terms) : 0;
}

export type TextRange = { start: number; end: number };

// text（元の文字列）の中で、語に一致した範囲を左から順に返す。重ならず、同じ位置では長い語を優先する。
// 一致は畳み込んだ文字列で探し、範囲は元の文字列の位置に直す。terms は畳み込み済み。
export function findTermRanges(text: string, terms: string[]): TextRange[] {
  const needles = [...new Set(terms)].filter(Boolean);
  if (!text || !needles.length) return [];
  const { folded, starts, ends } = foldWithMap(text);
  const found: TextRange[] = [];
  for (const needle of needles) {
    for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + 1)) {
      if (acceptsMatch(folded, at, needle)) found.push({ start: at, end: at + needle.length });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges: TextRange[] = [];
  let cursor = 0;
  for (const match of found) {
    if (match.start < cursor) continue;
    cursor = match.end;
    const start = starts[match.start];
    const end = ends[match.end - 1];
    const last = ranges[ranges.length - 1];
    // 1 つの元の文字（㌔ など）から生まれた 2 つの一致は、元の文字の上では 1 つの範囲になる。
    if (last && start < last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

// 一致した語の周辺だけを返す。語が無いときは先頭。空白は 1 つにまとめる。表記ゆれで一致した場合も、元の文字のまま抜き出す。
const SNIPPET_CHARS = 160;
const MAX_EDGE_CLUSTER = 32;

export function buildSearchSnippet(body: string | null, terms: string[]) {
  const text = (body ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= SNIPPET_CHARS / 4) return text;
  const match = findTermRanges(text, terms)[0];
  let start = Math.max(0, (match?.start ?? 0) - SNIPPET_CHARS / 4);
  // 100 音節が 300 字母になっても語尾を残す。結合列の上限に前後の文脈は含めない。
  let end = Math.max(start + SNIPPET_CHARS, Math.min(match?.end ?? 0, (match?.start ?? 0) + SNIPPET_CHARS * 2));
  forEachCluster(text, (from, to) => {
    if (from < start && start < to) start = to - from <= MAX_EDGE_CLUSTER ? from : to;
    if (from < end && end < to) end = to - from <= MAX_EDGE_CLUSTER ? to : from;
  }, end);
  return (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

// ---- DB 側の照合（正規表現）----

// LIKE の % と _ を文字として扱う。エスケープ文字は SQL 側の ESCAPE '!' と合わせる。
export function likePattern(term: string) {
  return `%${term.replace(/[!%_]/g, (char) => `!${char}`)}%`;
}
// 本文を畳み込む代わりに、語のほうを「その語に畳み込まれる元の表記すべて」に広げる。語の 1 文字ごとに、
//  ・同じ文字に畳み込まれる別の 1 文字（A/Ａ/ａ、2/２/²、ア/あ/ｱ、%/％ など）の集合
//  ・「元の字 + 結合記号」で書かれた形（ガ ← カ+゛、ｶ+ﾞ、か+゛。é ← e+´）
// のどちらかに当たる正規表現にする。集合は JS の畳み込み（foldCluster）から BMP を走査して作るので、JS 側の規則と食い違わない。
// NFKC で複数文字に展開するものは、展開後の並びが語の中にあるときにまとめて扱う。

// 走査しない範囲。NFKC・小文字化で変わらない大きなブロック（漢字・ハングル音節・私用領域）とサロゲート。
const STABLE_RANGES: [number, number][] = [[0xd800, 0xdfff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xac00, 0xd7a3], [0xe000, 0xf8ff]];
let sourceMap: Map<string, string[]> | null = null;
const combiningSuffixes = new Map<string, Set<string>>();
let maxExpansion = 1;

// 畳み込み後の文字列 → それに畳み込まれる元の 1 文字。初回だけ作り、使い回す。
function foldSources() {
  if (sourceMap) return sourceMap;
  const map = new Map<string, string[]>();
  for (let code = 0; code <= 0xffff; code++) {
    if (STABLE_RANGES.some(([from, to]) => code >= from && code <= to)) continue;
    const raw = String.fromCharCode(code);
    const parts = [...raw.normalize("NFD")];
    if (parts.length > 1 && raw.normalize("NFC") === raw) {
      const mark = parts.pop()!;
      const base = parts.join("").normalize("NFC");
      const marks = combiningSuffixes.get(base) ?? new Set<string>();
      marks.add(mark);
      combiningSuffixes.set(base, marks);
    }
    const folded = foldCluster(raw);
    if (folded === raw || /\s/.test(folded)) continue;
    maxExpansion = Math.max(maxExpansion, folded.length);
    const list = map.get(folded);
    if (list) list.push(raw);
    else map.set(folded, [raw]);
  }
  sourceMap = map;
  return map;
}

// 正規表現（PostgreSQL の ARE と JS の u フラグの両方で同じ意味になる範囲）の文字のエスケープ。英数字は \ を付けない（\d などの意味になるため）。
const escapeOutside = (char: string) => (/[\\^$.|?*+()[\]{}]/.test(char) ? `\\${char}` : char);
const escapeInside = (char: string) => (/[\\\][^-]/.test(char) ? `\\${char}` : char);

// その 1 文字（畳み込み後）になる元の表記の集合。別の表記が無ければそのままの 1 文字。
function classOf(char: string) {
  const sources = foldSources().get(char);
  return sources ? `[${[char, ...sources].map(escapeInside).join("")}]` : escapeOutside(char);
}

// 合成途中の綴りも含む（ấ = â + ´ = a + ̂ + ´、각 = 가 + ᆨ = ᄀ + ᅡ + ᆨ）。
function pieceOf(char: string): string {
  const plain = classOf(char);
  const parts = [...char.normalize("NFD")];
  if (parts.length < 2) return plain;
  const last = parts.pop()!;
  const prefix = parts.join("").normalize("NFC");
  const base = [...prefix].length === 1 ? pieceOf(prefix) : parts.map(classOf).join("");
  return `(?:${plain}|${base}${classOf(last)})`;
}

// 「㌕」の中に「㌔㌘」、「ﬃ」の中に「ﬀi」「fﬁ」もある。「センドル」は
// 「㌣ + 濁点 + ル」と「セン㌦」が同じ位置で重なる。重なる区間だけをまとめて展開する。
function patternPieces(chars: string[]) {
  const sources = foldSources();
  const pieces = chars.map(pieceOf);
  // 互換文字の末尾と直後の字が合成される場合もある（㉼ + ᆨ → 참곡、ﬃ + ´ → ffí）。
  const compact = (start: number, end: number) => {
    const head = chars.slice(start, end - 1).join("");
    let tail = chars[end - 1];
    let suffix = "";
    for (;;) {
      const raw = sources.get(head + tail);
      if (raw) return `[${raw.map(escapeInside).join("")}]` + suffix;
      const parts = [...tail.normalize("NFD")];
      if (parts.length < 2) return;
      const mark = parts.pop()!;
      tail = parts.join("").normalize("NFC");
      suffix = classOf(mark) + suffix;
    }
  };
  const matches = chars.map((_, start) => {
    const variants: { end: number; pattern: string }[] = [];
    for (let end = Math.min(start + maxExpansion, chars.length); end > start + 1; end--) {
      const pattern = compact(start, end);
      if (pattern) variants.push({ end, pattern });
    }
    return variants;
  });
  // A spelling either splits at the middle, or has exactly one compact
  // character spanning it. Factor the two sides instead of listing every path.
  const expand = (start: number, end: number): string => {
    if (end <= start) return "";
    if (end === start + 1) return pieces[start];
    const middle = Math.floor((start + end) / 2);
    const plain = expand(start, middle) + expand(middle, end);
    const alternatives: string[] = [];
    for (let at = start; at < middle; at++) {
      for (const variant of matches[at]) {
        if (variant.end > middle && variant.end <= end) {
          alternatives.push(expand(start, at) + variant.pattern + expand(variant.end, end));
        }
      }
    }
    return alternatives.length ? `(?:${plain}|${alternatives.join("|")})` : plain;
  };
  for (let start = 0; start < chars.length;) {
    if (!matches[start].length) { start++; continue; }
    let end = matches[start][0].end;
    for (let at = start + 1; at < end; at++) {
      if (matches[at].length) end = Math.max(end, matches[at][0].end);
    }
    // Cover both sides of an overlap, even when one compact form is
    // itself a sequence of others. Dense chains of repeated numerals can
    // be arbitrarily long, so bound each independent expansion.
    const whole = end - start < 2 * maxExpansion;
    while (start < end) {
      const stop = whole ? end : matches[start][0]?.end ?? start + 1;
      if (stop > start + 1) {
        pieces[start] = expand(start, stop);
        pieces.fill("", start + 1, stop);
      }
      start = stop;
    }
  }
  return pieces;
}

// 直前の 1 文字の展開結果は末尾だけを見る（ﬃai の ai は語頭ではない）。
function endingSources(accepts: (last: string) => boolean) {
  const chars: string[] = [];
  for (const [folded, sources] of foldSources()) {
    if (accepts(folded.slice(-1))) chars.push(...sources);
  }
  return chars.map(escapeInside).join("");
}

let wordClass: string | null = null;
function asciiWordClass() {
  return wordClass ??= "abcdefghijklmnopqrstuvwxyz0123456789" + endingSources((char) => /[a-z0-9]/.test(char));
}

const isLeading = (char: string) => /[\u1100-\u1112]/.test(char);
const isVowel = (char: string) => /[\u1161-\u1175]/.test(char);
const isTrailing = (char: string) => /[\u11a8-\u11c2]/.test(char);
const isOpenSyllable = (char: string) => {
  const code = char.charCodeAt(0);
  return code >= 0xac00 && code <= 0xd7a3 && (code - 0xac00) % 28 === 0;
};

// 初声・母音・終声の別表記は pieceOf と同じ表から取る（半角・互換字母の複合終声も含む）。
let jamoClasses: { leading: string; vowel: string; trailing: string } | undefined;
function jamo() {
  return jamoClasses ??= {
    leading: `[\u1100-\u1112${endingSources(isLeading)}]`,
    vowel: `[\u1161-\u1175${endingSources(isVowel)}]`,
    trailing: `[\u11a8-\u11c2${endingSources(isTrailing)}]`,
  };
}

// 単独の結合記号を探したとき、直前の字や合字の末尾と合成されて消えた記号には当てない。
function markPrefixGuard(mark: string) {
  const bases = new Set<string>();
  for (const [base, suffixes] of combiningSuffixes) {
    if (suffixes.has(mark) && !foldCluster(base + mark).includes(mark)) bases.add(foldCluster(base));
  }
  if (!bases.size) return "";
  const variants = [...bases].map(pieceOf);
  const compact = endingSources((last) => bases.has(last));
  if (compact) variants.push(`[${compact}]`);
  return `(?<!${variants.join("|")})`;
}

// 独立した字母を探すときだけ、直前と合成されて音節の一部になったものを除く。
let openSyllables: string | undefined;
function prefixGuard(char: string) {
  if (/\p{M}/u.test(char)) return markPrefixGuard(char);
  if (isVowel(char)) return `(?<!${jamo().leading})`;
  if (!isTrailing(char)) return "";
  openSyllables ??= range(0, 19 * 21 - 1).map((i) => String.fromCharCode(0xac00 + i * 28)).join("") + endingSources(isOpenSyllable);
  return `(?<![${openSyllables}]|${jamo().leading}${jamo().vowel})`;
}

// 語尾の直後に結合すると別の字になる記号があれば、途中までの一致は認めない。
// 「カ」に対する ｶﾞ や、「cafe」に対する分解形の café で、抜粋に一致のない結果を返さない。
function suffixGuard(char: string) {
  if (isLeading(char)) return `(?!${jamo().vowel})`;
  if (isOpenSyllable(char)) return `(?!${jamo().trailing})`;
  const marks = combiningSuffixes.get(char);
  if (!marks) return "";
  const variants = [...marks].flatMap((mark) => [mark, ...(foldSources().get(mark) ?? [])]);
  return `(?![${variants.map(escapeInside).join("")}])`;
}

export type TermMatcher = {
  // true なら、他の表記が無い語（漢字など）で、LIKE '%語%' で足りる。false なら regex を使う。
  literal: boolean;
  // PostgreSQL の正規表現（~ で使う）。キャプチャ用の括弧は含まない。
  regex: string;
};

// terms は畳み込み済み。
export function termMatcher(term: string): TermMatcher {
  const chars = [...term];
  const pieces = patternPieces(chars);
  const short = isShortAsciiTerm(term);
  const before = chars.length ? prefixGuard(chars[0]) : "";
  const after = chars.length ? suffixGuard(chars[chars.length - 1]) : "";
  const literal = !short && !before && !after && chars.every((char, index) => pieces[index] === escapeOutside(char));
  const body = before + pieces.join("") + after;
  return { literal, regex: short ? `(?:^|[^${asciiWordClass()}])${body}` : body };
}
