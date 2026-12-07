import { describe, expect, it } from "vitest";
import { safeErrorFields, shortDetail } from "./harness-log";

describe("harness log fields", () => {
  it("hides quoted values, URLs and email addresses that an error message may carry", () => {
    let parseError: unknown;
    try {
      JSON.parse('{"title": "My secret diary"} trailing');
    } catch (error) {
      parseError = error;
    }
    const fields = safeErrorFields(parseError);
    expect(fields.errorName).toBe("SyntaxError");
    expect(JSON.stringify(fields)).not.toContain("secret");

    expect(shortDetail("Invalid value 'Mitosis notes' for field title")).toBe("Invalid value <value>");
    expect(shortDetail("Unexpected token 'a', \"abc def ghi\" is not valid JSON")).toBe("Unexpected token <value>");
    expect(shortDetail("fetch failed for https://example.com/a?q=private text")).toBe("fetch failed for <url> text");
    expect(shortDetail("bad image data:image/png;base64,AAAA rest")).toBe("bad image <data>");
    expect(shortDetail("no account for someone@example.com")).toBe("no account for <email>");
    // 切れた引用も最後まで伏せる。
    expect(shortDetail('Unexpected end: "half a sentence')).toBe("Unexpected end: <value>");
    // 単語の中のアポストロフィは引用ではない。
    expect(shortDetail("The page can't be read (reading 'x')")).toBe("The page can't be read (reading <value>");
    // 引用の中の URL が閉じの引用符を食べて、後ろの引用が残ってはいけない。
    expect(shortDetail('Invalid URL "https://example.com/a" for note "My Secret Diary"')).toBe("Invalid URL <value>");
    expect(shortDetail("fetch failed for https://example.com/a?q=1 in note 'My Secret Diary'")).toBe("fetch failed for <url> in note <value>");
    // 引用の中のアポストロフィで引用が切れてはいけない。
    expect(shortDetail("Invalid value 'Alice's secret salary' for field title")).toBe("Invalid value <value>");
    expect(shortDetail("Invalid value ‘Alice’s secret salary’ for field title")).toBe("Invalid value <value>");
    expect(shortDetail("Expected 'a', got 'b'")).toBe("Expected <value>");
  });

  // 引用の範囲を推測すると穴が残るので、最初の引用符から最後まで伏せる（説明が減っても、私的な文字を漏らさない）。
  it("masks everything from the first quote, data URL, mailto link or Unicode email onward", () => {
    // 引用の中の「\ + 改行」で引用が切れてはいけない。
    expect(shortDetail('Invalid value "line1\\\nMy Secret Diary"')).toBe("Invalid value <value>");
    expect(shortDetail("Invalid value 'line1\\\nMy Secret Diary'")).toBe("Invalid value <value>");
    expect(shortDetail("Invalid value `line1\\\nMy Secret Diary`")).toBe("Invalid value <value>");
    // 複数形の所有格や入れ子の引用で引用が早く閉じてはいけない。
    expect(shortDetail("Invalid value 'users' secret salary' for field title")).toBe("Invalid value <value>");
    expect(shortDetail("Invalid value ‘users’ secret salary’ for field title")).toBe("Invalid value <value>");
    expect(shortDetail("Invalid value 'Alice's 'secret' note'")).toBe("Invalid value <value>");
    // 前に文字の付いたリテラル（Postgres の E'…' / b'…'）も伏せる。
    expect(shortDetail("Invalid syntax near E'my private note'")).toBe("Invalid syntax near E<value>");
    expect(shortDetail("Invalid syntax near b'my private note'")).toBe("Invalid syntax near b<value>");
    // data URL は空白を含んでも最後まで伏せる。
    expect(shortDetail("bad image data:text/plain; charset=utf-8,MySecretNote rest")).toBe("bad image <data>");
    expect(shortDetail("bad image data:text/plain,hello secret world")).toBe("bad image <data>");
    // mailto はクエリごと、メールアドレスは ASCII 以外の文字を含んでも伏せる。
    expect(shortDetail("contact müller@example.com or mailto:alice@example.com?subject=MySecret")).toBe("contact <email> or <email>");
    // URL の中の対にならない引用符が、後ろの引用と組んで間の文字を残してはいけない。
    expect(shortDetail('Invalid URL https://example.com/a?x="1 in note "My Secret Diary"')).toBe("Invalid URL <url>");
    // 書名や見出しを囲む括弧・ほかの引用符も引用として伏せる。
    for (const [open, close] of [["《", "》"], ["〈", "〉"], ["〝", "〟"], ["｀", "｀"], ["❝", "❞"], ["❛", "❜"], ["﹁", "﹂"], ["﹃", "﹄"]]) {
      expect(shortDetail(`Invalid title ${open}My Secret Diary${close} here`)).toBe("Invalid title <value>");
    }
  });

  // 上流の本文はいくらでも長くなりうる。空白の無い長い文字列（base64 など）でも、伏せる処理が詰まってはいけない。
  it("scrubs long unbroken text quickly", () => {
    const base64 = (length: number) => Array.from({ length }, (_, index) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(index * 7919) % 64]).join("");
    for (const text of [base64(20_000), "x".repeat(20_000), "a.".repeat(10_000), "a-".repeat(10_000)]) {
      const start = performance.now();
      expect(shortDetail(text)).toBe("...");
      expect(performance.now() - start).toBeLessThan(500);
    }
    // 上限に収まる文はそのまま伏せて縮める。
    const short = base64(2_000);
    expect(shortDetail(short)).toBe(`${short.slice(0, 240)}...`);
    // 長い文は先頭だけを見て、切れ目にかかった語（途中までのメールアドレスなど）は残さない。
    const cut = shortDetail(`https://example.com/${"a".repeat(1975)} alice@example.com`);
    expect(cut).toBe("<url>...");
  });

  it("keeps ordinary English error text readable", () => {
    expect(shortDetail("Request failed with status 429 Too Many Requests")).toBe("Request failed with status 429 Too Many Requests");
    expect(shortDetail("I'm sorry, it's down and you're out, we've tried, they'll retry, he'd know, I don't")).toBe("I'm sorry, it's down and you're out, we've tried, they'll retry, he'd know, I don't");
    expect(shortDetail("The service isn’t available")).toBe("The service isn’t available");
    expect(shortDetail("Invalid data: expected an object")).toBe("Invalid data: expected an object");
    expect(shortDetail("TypeError: Cannot read properties of undefined (reading 'id')")).toBe("TypeError: Cannot read properties of undefined (reading <value>");
  });

  it("keeps Prisma messages out entirely and shortens other messages", () => {
    const prisma = Object.assign(new Error("Invalid `prisma.notePage.update()` invocation: title = My diary"), { name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.0.0" });
    const fields = safeErrorFields(prisma);
    expect(fields).toMatchObject({ errorName: "PrismaClientKnownRequestError", errorCode: "P2002", clientVersion: "7.0.0" });
    expect(fields.detail).toBeUndefined();
    expect(shortDetail("x".repeat(500))).toHaveLength(243);
    expect(safeErrorFields("text")).toEqual({ errorName: "string" });
  });
});
