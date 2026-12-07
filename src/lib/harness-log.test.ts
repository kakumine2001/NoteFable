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
    // 前に文字の付いたリテラル（Postgres の E'…' / b'…'）も、くっついた文字ごと伏せる。
    expect(shortDetail("Invalid syntax near E'my private note'")).toBe("Invalid syntax near <value>");
    expect(shortDetail("Invalid syntax near b'my private note'")).toBe("Invalid syntax near <value>");
    expect(shortDetail("Invalid key='My Secret Diary' here")).toBe("Invalid <value>");
    // 短縮形に見えても、後ろに値が続くもの（'s@、're:、's:）は引用として伏せる。
    expect(shortDetail("Invalid syntax near rb're: My Secret Diary'")).toBe("Invalid syntax near <value>");
    expect(shortDetail("Invalid value for id's: My Secret Diary'")).toBe("Invalid value for <value>");
    // アポストロフィを含むメールアドレスは、手前の部分も残さない。
    expect(shortDetail("Failed for john.o'connor@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for john.o’connor@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for alice.smith's@example.com")).toBe("Failed for <value>");
    // data URL は空白を含んでも最後まで伏せる。
    expect(shortDetail("bad image data:text/plain; charset=utf-8,MySecretNote rest")).toBe("bad image <data>");
    expect(shortDetail("bad image data:text/plain,hello secret world")).toBe("bad image <data>");
    // mailto はクエリごと、メールアドレスは ASCII 以外の文字を含んでも伏せる。
    expect(shortDetail("contact müller@example.com or mailto:alice@example.com?subject=MySecret")).toBe("contact <email> or <email>");
    // URL の中の対にならない引用符が、後ろの引用と組んで間の文字を残してはいけない（URL ごと伏せる）。
    expect(shortDetail('Invalid URL https://example.com/a?x="1 in note "My Secret Diary"')).toBe("Invalid URL <value>");
    // スキームの無い URL、語の途中から始まる URL・mailto も伏せる。
    expect(shortDetail("Failed to fetch //private.example/secret?token=abc")).toBe("Failed to fetch <url>");
    expect(shortDetail("Failed to fetch www.private.example/secret?token=abc")).toBe("Failed to fetch <url>");
    expect(shortDetail("bad url_https://private.example/secret?token=abc")).toBe("bad url_<url>");
    expect(shortDetail("bad url_mailto:alice@example.com?subject=MySecret")).toBe("bad url_<email>");
    // 短縮形に見えても、後ろに句読点と値が続くもの（メールアドレスの一部）や、実際には無い形（i's、rb're）は引用として伏せる。
    expect(shortDetail("Failed for alice.smith's.work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for john.smith’s.work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for john.smith's!work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for can't.stop@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Invalid syntax near rb're My Secret Diary'")).toBe("Invalid syntax near <value>");
    expect(shortDetail("Invalid syntax near i's secret diary'")).toBe("Invalid syntax near <value>");
    // 語の途中から始まる data URL、数字の後ろの file:///、sub.www. / a-www. で始まる URL も伏せる。
    expect(shortDetail("bad img_data:text/plain,MySecretNote")).toBe("bad img_<data>");
    expect(shortDetail("bad 1file:///Users/alice/MySecretDiary.md")).toBe("bad 1<url>");
    expect(shortDetail("bad sub.www.private.example/secret?token=abc")).toBe("bad <url>");
    expect(shortDetail("bad a-www.private.example/secret")).toBe("bad <url>");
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
    expect(shortDetail("Prisma's query failed. It didn't retry; the pool's full!")).toBe("Prisma's query failed. It didn't retry; the pool's full!");
    expect(shortDetail("A path // with spaces stays")).toBe("A path // with spaces stays");
    expect(shortDetail("Invalid data: expected an object")).toBe("Invalid data: expected an object");
    expect(shortDetail("Invalid metadata:text/plain value")).toBe("Invalid metadata:text/plain value");
    expect(shortDetail("There's no row, so that'll fail. We'd retry; you'll see (it's fine). Couldn't connect, who've tried")).toBe("There's no row, so that'll fail. We'd retry; you'll see (it's fine). Couldn't connect, who've tried");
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

  // Prisma 7 はトランザクションの BEGIN / COMMIT の失敗を、ドライバーアダプターの例外のまま投げる。文は DB の文そのまま。
  it("keeps the message of a bare driver adapter error out, and logs only its kind and SQLSTATE", () => {
    const adapter = Object.assign(new Error("Key (title)=(My Secret Diary) already exists."), {
      name: "DriverAdapterError",
      cause: { kind: "postgres", code: "23505", severity: "ERROR", message: "Key (title)=(My Secret Diary) already exists." },
    });
    const fields = safeErrorFields(adapter);
    expect(fields).toMatchObject({ errorName: "DriverAdapterError", adapterKind: "postgres", sqlState: "23505" });
    expect(fields.detail).toBeUndefined();
    expect(JSON.stringify(fields)).not.toContain("Secret");
    expect(safeErrorFields(Object.assign(new Error("closed"), { name: "DriverAdapterError", cause: { kind: "ConnectionClosed" } })))
      .toMatchObject({ adapterKind: "ConnectionClosed" });
  });

  it("takes stack frames only from 'at' lines, not from lines of a multi-line message", () => {
    const prisma = Object.assign(new Error("Invalid `prisma.notePage.update()` invocation:\n\nvalue note_secret_14:30:00\nhttps://private.example/secret:12:34"), {
      name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.0.0",
    });
    const fields = safeErrorFields(prisma);
    expect(JSON.stringify(fields)).not.toMatch(/secret|private/);
    expect((fields.frames as string[])[0]).toMatch(/harness-log\.test\.ts:\d+$/);
  });

  // V8 はスタックの頭にエラー文を（複数行でも）そのまま入れる。文の行が呼び出し位置そっくり（4 つの空白と「at 」）でも拾わない。
  it("takes no frames from message lines shaped exactly like stack frames", () => {
    const message = "Invalid `prisma.notePage.update()` invocation:\n\n  at MySecretProject_14:30:00\n    at https://private.example/MySecretNote:14:30\n    at alice@secret.com:10:20\n    at /home/alice/MySecretDiary.ts:3:4";
    for (const error of [
      Object.assign(new Error(message), { name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.8.0" }),
      Object.assign(new Error(message), { name: "DriverAdapterError", cause: { kind: "postgres", code: "23505" } }),
      new TypeError(message),
    ]) {
      const frames = safeErrorFields(error).frames as string[];
      expect(JSON.stringify(frames)).not.toMatch(/secret|private|alice/i);
      expect(frames[0]).toMatch(/harness-log\.test\.ts:\d+$/);
    }
    // 作ったあとで文を変えた（スタックの頭の文と合わない）ときも、ソースのファイルを指す行だけを拾う。
    const changed = new Error("first\n    at MySecretNote:14:30\n    at alice@secret.com:10:20");
    changed.message = "changed later";
    const frames = safeErrorFields(changed).frames as string[];
    expect(JSON.stringify(frames)).not.toMatch(/secret|alice/i);
    expect(frames[0]).toMatch(/harness-log\.test\.ts:\d+$/);
  });
});
