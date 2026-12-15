import { describe, expect, it } from "vitest";
import { buildSearchSnippet, countMatchedTerms, findTermRanges, foldSearchText, foldWithMap, isShortAsciiTerm, termMatcher } from "./search-fold";

// テストの入力に結合文字などを直接書くと読めないので、コードから作る。
const VOICED = String.fromCharCode(0x3099);
const ACUTE = String.fromCharCode(0x0301);
const regexOf = (term: string) => new RegExp(termMatcher(term).regex, "u");

describe("foldSearchText", () => {
  it("folds full-width Latin letters, digits and symbols to ASCII, and lowercases", () => {
    expect(foldSearchText("ＡＰＩ２０２６年")).toBe("api2026年");
    expect(foldSearchText("Hello WORLD")).toBe("hello world");
    expect(foldSearchText("１２％")).toBe("12%");
    expect(foldSearchText("（ａ＿ｂ）！")).toBe("(a_b)!");
  });

  it("turns half-width katakana into full-width, composing the voiced marks", () => {
    expect(foldSearchText("ﾃﾞｰﾀﾍﾞｰｽ")).toBe("データベース");
    expect(foldSearchText("ﾊﾟｿｺﾝ")).toBe("パソコン");
    expect(foldSearchText("ｱｲｳ")).toBe("アイウ");
  });

  it("folds hiragana to katakana, including the iteration marks", () => {
    expect(foldSearchText("でーた")).toBe("データ");
    expect(foldSearchText("あるごりずむ")).toBe("アルゴリズム");
    expect(foldSearchText("ぁゔゝゞ")).toBe("ァヴヽヾ");
    expect(foldSearchText("ひらがなカタカナ")).toBe("ヒラガナカタカナ");
  });

  it("turns typographic quotes and dashes into the ASCII ones that people type", () => {
    expect(foldSearchText("Don’t ‘quote’ “this” — 2024–2025 ‐ ‑ −")).toBe("don't 'quote' \"this\" - 2024-2025 - - -");
    expect(foldSearchText("multi‐head")).toBe("multi-head");
  });

  it("composes a base letter and a combining mark, and maps ideographic space to a space", () => {
    expect(foldSearchText(`か${VOICED}`)).toBe("ガ");
    expect(foldSearchText(`e${ACUTE}`)).toBe("é");
    expect(foldSearchText("会議　資料")).toBe("会議 資料");
  });

  it("drops NUL, which PostgreSQL text cannot hold", () => {
    expect(foldSearchText("a" + String.fromCharCode(0) + "B")).toBe("ab");
    expect(foldSearchText(String.fromCharCode(0))).toBe("");
  });

  it("leaves other scripts, astral characters and empty text alone, and is idempotent", () => {
    expect(foldSearchText("复习提纲")).toBe("复习提纲");
    expect(foldSearchText("😀𠮷")).toBe("😀𠮷");
    expect(foldSearchText("")).toBe("");
    for (const text of ["ＡＰＩ", "ﾃﾞｰﾀ", "でーた", "Ünï", "㌔㈱", "x"]) expect(foldSearchText(foldSearchText(text))).toBe(foldSearchText(text));
  });
});

describe("foldWithMap", () => {
  it("maps every folded unit back to the original characters it came from", () => {
    const composed = foldWithMap("ﾃﾞｰﾀ");
    expect(composed.folded).toBe("データ");
    // ﾃ+ﾞ は 1 文字のデになる。
    expect([...composed.starts]).toEqual([0, 2, 3]);
    expect([...composed.ends]).toEqual([2, 3, 4]);

    const expanded = foldWithMap("a㌔b");
    expect(expanded.folded).toBe("aキロb");
    // ㌔ から生まれた 2 文字は、どちらも元の 1 文字を指す。
    expect([...expanded.starts]).toEqual([0, 1, 1, 2]);
    expect([...expanded.ends]).toEqual([1, 2, 2, 3]);
  });

  it("rejoins only composable Hangul, without borrowing the preceding letter or next syllable", () => {
    for (const input of ["ㄱㅏㄴㅏ", "ﾡￂﾤￂ", "ᄀㅏ㉡ᅡ", "㉠ￂㄴᅡ"]) {
      const map = foldWithMap(input);
      expect(map.folded).toBe("가나");
      expect([...map.starts]).toEqual([0, 2]);
      expect([...map.ends]).toEqual([2, 4]);
      expect(findTermRanges(input, ["가", "나"])).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }]);
    }
    for (const prefix of ["x", "👩🏾‍💻"]) {
      const text = prefix + "ᅡㄱᅡᆪㄴㅏᄀ나ᅡ";
      const offset = prefix.length;
      expect(foldSearchText(text)).toBe(prefix + "ᅡ갃나ᄀ나ᅡ");
      expect(findTermRanges(text, ["ᅡ", "갃", "나"])).toEqual(
        [[0, 1], [1, 4], [4, 6], [7, 9], [9, 10]].map(([start, end]) => ({ start: start + offset, end: end + offset })),
      );
      expect(countMatchedTerms(text, ["갃", "나", "가"])).toBe(2);
    }
  });

  it("keeps surrogate pairs together", () => {
    const { folded, starts, ends } = foldWithMap("a𠮷B");
    expect(folded).toBe("a𠮷b");
    expect([...starts]).toEqual([0, 1, 1, 3]);
    expect([...ends]).toEqual([1, 3, 3, 4]);
  });
});

describe("findTermRanges", () => {
  const marked = (text: string, terms: string[]) => findTermRanges(text, terms).map(({ start, end }) => text.slice(start, end));

  it("finds terms through case, width and kana differences and returns the original characters", () => {
    expect(marked("ＡＰＩ設計と Api", ["api"])).toEqual(["ＡＰＩ", "Api"]);
    expect(marked("でーたべーすとデータ", ["データ"])).toEqual(["でーた", "データ"]);
    expect(marked("ﾃﾞｰﾀﾍﾞｰｽ設計", ["データベース"])).toEqual(["ﾃﾞｰﾀﾍﾞｰｽ"]);
    expect(marked("２０２６年度", ["2026年"])).toEqual(["２０２６年"]);
    expect(marked("売上は12％増", ["12%"])).toEqual(["12％"]);
  });

  it("keeps emoji modifiers, flags and joined sequences intact when highlighting a component", () => {
    expect(marked("中👩🏾‍💻🇯🇵👍🏽文", ["💻", "🇯", "👍"])).toEqual(["👩🏾‍💻", "🇯🇵", "👍🏽"]);
  });

  it("returns ranges in the original text, left to right", () => {
    expect(findTermRanges("ﾃﾞｰﾀ と データ", ["データ"])).toEqual([{ start: 0, end: 4 }, { start: 7, end: 10 }]);
  });

  it("prefers the leftmost match, and the longer term at the same position", () => {
    expect(marked("mitosis", ["mito", "mitosis"])).toEqual(["mitosis"]);
    expect(marked("abcd", ["bc", "ab"])).toEqual(["ab"]);
    expect(marked("aaaaaa", ["aaa"])).toEqual(["aaa", "aaa"]);
  });

  it("treats characters that look like patterns as plain text", () => {
    expect(marked("a+b (c) [d] a.b aab", ["a+b", "(c)", "[d]", "a.b"])).toEqual(["a+b", "(c)", "[d]", "a.b"]);
  });

  it("matches a character that expands under NFKC as one range", () => {
    expect(marked("単位は㌔です", ["キロ"])).toEqual(["㌔"]);
  });

  it("finds a term through typographic quotes and dashes", () => {
    expect(marked("Don’t worry (2024–2025)", ["don't", "2024-2025"])).toEqual(["Don’t", "2024–2025"]);
  });

  it("matches 1-2 character ASCII terms only at the start of a word", () => {
    expect(isShortAsciiTerm("ai")).toBe(true);
    expect(isShortAsciiTerm("a")).toBe(true);
    expect(isShortAsciiTerm("api")).toBe(false);
    expect(isShortAsciiTerm("あ")).toBe(false);
    expect(marked("detail sustainable AI活用 ai、AIs Ａｉ", ["ai"])).toEqual(["AI", "ai", "AI", "Ａｉ"]);
    expect(marked("cell 2024 12", ["2"])).toEqual(["2"]);
  });

  it("returns nothing for empty input", () => {
    expect(findTermRanges("", ["a"])).toEqual([]);
    expect(findTermRanges("abc", [])).toEqual([]);
    expect(findTermRanges("abc", [""])).toEqual([]);
    expect(findTermRanges("abc", ["zzz"])).toEqual([]);
  });
});

describe("countMatchedTerms", () => {
  it("counts the distinct terms present, whatever their notation", () => {
    expect(countMatchedTerms("ＡＰＩ の でーた", ["api", "データ", "missing"])).toBe(2);
    expect(countMatchedTerms("api api api", ["api"])).toBe(1);
    expect(countMatchedTerms("", ["api"])).toBe(0);
    expect(countMatchedTerms("sustainable", ["ai"])).toBe(0);
  });
});

describe("buildSearchSnippet", () => {
  it("collapses whitespace and returns the start when no term is found", () => {
    expect(buildSearchSnippet("  one\n\n two\tthree ", ["zzz"])).toBe("one two three");
    expect(buildSearchSnippet(null, ["a"])).toBe("");
    expect(buildSearchSnippet("hello", [])).toBe("hello");
  });

  it("cuts around a match with ellipses, in the original characters", () => {
    const text = `${"x".repeat(200)} ＡＰＩ ${"y".repeat(200)}`;
    const snippet = buildSearchSnippet(text, ["api"]);
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
    expect(snippet).toContain("ＡＰＩ");
    expect(snippet.length).toBeLessThan(170);
    expect(buildSearchSnippet("でーたの話", ["データ"])).toBe("でーたの話");
  });

  it("preserves composed characters at snippet edges and the full half-width match", () => {
    for (const cluster of ["👩🏾‍💻", "🇯🇵", "ﾃﾞ", "e" + ACUTE, "ㄱㅏㄳ", "ﾡￂﾣ", "ㄱᅡᆪ"]) {
      const body = "x".repeat(159) + cluster + "y".repeat(50);
      expect(buildSearchSnippet(body, [])).toBe("x".repeat(159) + cluster + "…");
      const before = cluster + "前".repeat(39);
      expect(buildSearchSnippet("x".repeat(100) + before + "会議", ["会議"])).toBe("…" + before + "会議");
    }
    const long = "ﾃﾞ".repeat(80);
    expect(buildSearchSnippet("前".repeat(100) + long, ["デ".repeat(80)])).toContain(long);
    const jamo = "ㄱㅏㄳ".repeat(100);
    const terms = ["갃".repeat(100)];
    const snippet = buildSearchSnippet("前".repeat(100) + jamo + "後", terms);
    expect(snippet).toContain(jamo);
    expect(findTermRanges(snippet, terms)).toEqual([{ start: 41, end: 341 }]);
  });

  it("does not split a surrogate pair at either end", () => {
    const text = `${"😀".repeat(100)} api ${"😀".repeat(100)}`;
    const snippet = buildSearchSnippet(text, ["api"]);
    expect(snippet).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});

describe("termMatcher", () => {
  it("uses LIKE for terms with no other spelling, such as kanji", () => {
    expect(termMatcher("复习提纲").literal).toBe(true);
    expect(termMatcher("期待値").literal).toBe(true);
    expect(termMatcher("会议").literal).toBe(true);
    expect(termMatcher("api").literal).toBe(false);
    expect(termMatcher("データ").literal).toBe(false);
    expect(termMatcher("100%").literal).toBe(false);
  });

  it("builds a pattern that matches every spelling that folds to the term", () => {
    const api = regexOf("api");
    for (const text of ["api", "API", "Api", "ＡＰＩ", "ａｐｉ", "x api y"]) expect(api.test(text)).toBe(true);
    for (const text of ["ap", "a p i", "aqi"]) expect(api.test(text)).toBe(false);

    const data = regexOf("データ");
    // 「デ」は、デ・で・ﾃﾞ・テ+゛・て+゛・ﾃ+ﾞ のどれで書かれていても当たる。
    for (const text of ["データ", "でーた", "ﾃﾞｰﾀ", `て${VOICED}ーた`, `テ${VOICED}ータ`, "ﾃ" + String.fromCharCode(0xff9e) + "ｰﾀ"]) expect(data.test(text)).toBe(true);
    expect(data.test("テータ")).toBe(false);
    // 濁点が付く字の手前までを語の最後の字に当てない（ｶﾞｷﾞ は ガギ であって ガキ ではない）。
    expect(regexOf("ガキ").test("ｶﾞｷﾞ")).toBe(false);
    expect(regexOf("ガキ").test("ｶﾞｷ")).toBe(true);
    expect(regexOf("カ").test("ｶﾞ")).toBe(false);

    expect(regexOf("2026年").test("２０２６年")).toBe(true);
    expect(regexOf("12%").test("売上は１２％増")).toBe(true);
    expect(regexOf("é").test(`e${ACUTE}`)).toBe(true);

    expect(regexOf("don't").test("Don’t worry")).toBe(true);
    expect(regexOf("2024-2025").test("(2024–2025)")).toBe(true);
    expect(regexOf("multi-head").test("Multi‐head attention")).toBe(true);
    expect(regexOf("multi-head").test("multi head")).toBe(false);
  });

  it("finds compact spellings in the original body even when the query expands them", () => {
    for (const compact of ["5㌔先", "㈱東京", "㍿東京", "oﬃce", "İstanbul", "㌔".repeat(100)]) {
      const term = foldSearchText(compact);
      expect(termMatcher(term).literal).toBe(false);
      expect(regexOf(term).test(compact), compact).toBe(true);
      expect(regexOf(term).test(term), term).toBe(true);
      expect(findTermRanges(compact, [term])).toEqual([{ start: 0, end: compact.length }]);
    }
  });

  it("agrees with highlighting for decomposed accents, kana, and Hangul at word ends", () => {
    const spellings = ["cafe", "café", "tấm", "tâ", "ta", "か", "が", "は", "ぱ", "ワ", "ヷ", "가", "갓"];
    const samples = [...spellings.map((word) => word.normalize("NFD")), "tâ\u0301m", "わﾞ", "ﾜﾞ", "ﾊﾟ", "ｶﾞ", "갓"];
    for (const word of spellings) {
      const term = foldSearchText(word);
      const regex = regexOf(term);
      for (const sample of samples) {
        expect(regex.test(sample), `${word} in ${sample}`).toBe(findTermRanges(sample, [term]).length > 0);
      }
    }
    for (const sample of samples) expect(regexOf(foldSearchText(sample)).test(sample), sample).toBe(true);
  });

  it("keeps SQL hits and original ranges in sync for adjacent, halfwidth and enclosed Hangul", () => {
    const spellings = ["가나", "ㄱㅏㄴㅏ", "가나", "㉮㉯", "㉠ㅏ㉡ㅏ", "ﾡￂﾤￂ", "ᄀￂㄴᅡ"];
    const samples = [...spellings, "갃나", "ㄱㅏㄳㄴㅏ", "㉮ﾣ㉯", "ㄱᅡᆪㄴㅏ", "각", "각", "ㄱㅏㄱ", "ㄱㅏㅄ", "ㄳ", "ᅡ", "ᄀ", "ᆨ", "ㄳㄱㅏ", "ᄀ가ᅡ", "ㄱㅏᆪᆪ"];
    for (const raw of spellings) {
      const term = foldSearchText(raw);
      expect(term).toBe("가나");
      for (const sample of spellings) {
        expect(regexOf(term).test(sample)).toBe(true);
        expect(findTermRanges(sample, [term])).toEqual([{ start: 0, end: sample.length }]);
      }
    }
    for (const word of ["가", "나", "가나", "갃", "갃나", "각", "ㄱ", "ㅏ", "ㄳ", "ᆨ", "ㄳㄱㅏ"]) {
      const term = foldSearchText(word);
      const regex = regexOf(term);
      for (const sample of samples) {
        const expected = sample.normalize("NFKC").includes(term);
        const label = `${word} in ${sample}`;
        expect(regex.test(sample), label).toBe(expected);
        expect(findTermRanges(sample, [term]).length > 0, label).toBe(expected);
        expect(countMatchedTerms(sample, [term]), label).toBe(Number(expected));
      }
    }
  });

  it("guards every modern final consonant including compatibility and halfwidth clusters", () => {
    for (const final of [..."ᆨᆩᆪᆫᆬᆭᆮᆯᆰᆱᆲᆳᆴᆵᆶᆷᆸᆹᆺᆻᆼᆽᆾᆿᇀᇁᇂㄳㄵㄶㄺㄻㄼㄽㄾㄿﾣﾥﾦﾪﾫﾬﾭﾮﾯ"]) {
      const word = ("가" + final).normalize("NFKC");
      expect(word).toHaveLength(1);
      for (const base of ["가", "가", "㉮", "ㄱㅏ", "ﾡￂ"]) {
        const sample = base + final;
        expect(foldSearchText(sample), sample).toBe(word);
        expect(regexOf(word).test(sample), sample).toBe(true);
        expect(regexOf("가").test(sample), sample).toBe(false);
        expect(regexOf(foldSearchText(final)).test(sample), sample).toBe(false);
        expect(findTermRanges("左" + sample + "右", [word])).toEqual([{ start: 1, end: 1 + sample.length }]);
      }
    }
  });

  it("matches nested ligatures and marks on their last letter with a bounded pattern per group", () => {
    for (const [word, variants] of [
      ["office", ["oﬃce", "oﬀice", "ofﬁce"]],
      ["ffí", ["ﬃ\u0301", "fﬁ\u0301", "ﬀí"]],
      ["キログラム", ["㌕", "㌔㌘", "ｷﾛ㌘", "㌔グラム"]],
      ["センドル", ["セン㌦", "㌣ﾞル", "ｾﾝ㌦", "㌣\u3099ﾙ"]],
      ["キロメートルーブル", ["キロメート㍔", "㌖ーブル"]],
      ["キログラムトン", ["㌔㌙", "㌕㌧", "㌔㌘㌧"]],
      ["1⁄20点", ["1⁄㍬", "½0点"]],
      ["سمجح", ["سﶌ"]],
      ["참곣", ["㉼ㄳ", "㉼ᆪ", "㉼ﾣ"]],
    ] as const) {
      for (const sample of variants) {
        expect(regexOf(word).test(sample), sample).toBe(true);
        expect(foldSearchText(sample)).toBe(word);
        expect(findTermRanges(sample, [word])).toEqual([{ start: 0, end: sample.length }]);
      }
    }
    for (const sample of ["ﬃai", "㎞ai", "⑳ai"]) {
      expect(regexOf("ai").test(sample)).toBe(false);
      expect(findTermRanges(sample, ["ai"])).toEqual([]);
    }
    for (const raw of ["ﬃ", "㌕", "갃", "Ⅷ"]) {
      const unit = foldSearchText(raw);
      const pattern = termMatcher(unit.repeat(100)).regex;
      expect(pattern.length).toBeLessThanOrEqual(termMatcher(unit).regex.length * 100);
      expect(new RegExp(pattern, "u").test(raw.repeat(100))).toBe(true);
    }
  });

  it("does not return invisible matches for marks absorbed by a base or a ligature", () => {
    for (const [term, samples] of [
      [VOICED, ["ｶﾞ", "わﾞ", "ﾃﾞ", "テ" + VOICED, "ﾞ", "xﾞ"]],
      [ACUTE, ["a\u0301", "ﬃ\u0301", "a\u0302\u0301", "â\u0301", "x\u0301", ACUTE]],
    ] as const) {
      for (const raw of samples) {
        expect(regexOf(term).test(raw), raw).toBe(findTermRanges(raw, [term]).length > 0);
      }
    }
  });

  it("escapes characters that mean something in a regular expression", () => {
    expect(regexOf("a.b").test("axb")).toBe(false);
    expect(regexOf("a.b").test("a.b")).toBe(true);
    expect(regexOf("(x)").test("(x)")).toBe(true);
    expect(regexOf("[d]").test("[d]")).toBe(true);
    expect(regexOf("a|b").test("a")).toBe(false);
    expect(regexOf("c++").test("c++")).toBe(true);
    expect(regexOf("a\\b").test("a\\b")).toBe(true);
    expect(regexOf("^$").test("^$")).toBe(true);
    expect(regexOf("a-b").test("a-b")).toBe(true);
  });

  it("matches a 1-2 character ASCII term only at the start of a word", () => {
    const ai = regexOf("ai");
    for (const text of ["ai", "AI活用", "the AI era", "ＡＩ", "(ai)"]) expect(ai.test(text)).toBe(true);
    for (const text of ["detail", "sustainable", "ＳＡＩ", "x2ai"]) expect(ai.test(text)).toBe(false);
  });

  it("agrees with the JavaScript folding for a set of mixed spellings", () => {
    const samples = ["ＡＰＩ設計", "でーたべーす", "ﾃﾞｰﾀﾍﾞｰｽ", "２０２６年度", "Hello World", "カ" + VOICED + "キ", "ｶﾞｷﾞ", "ＵＮＩＣＯＤＥ", "１２％", "x(y)", "ー", "ｰ"];
    const terms = ["api", "データ", "データベース", "2026", "hello", "ガ", "ガキ", "unicode", "12%", "(y)", "ー", "ベ"];
    for (const text of samples) {
      for (const term of terms) {
        expect(regexOf(term).test(text), `${term} in ${text}`).toBe(findTermRanges(text, [term]).length > 0);
      }
    }
  });
});
