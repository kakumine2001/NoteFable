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
    // スキームの無い URL、語の途中や記号の後ろから始まる URL・mailto も伏せる。
    expect(shortDetail("Failed to fetch //private.example/secret?token=abc")).toBe("Failed to fetch <url>");
    expect(shortDetail("Failed to fetch www.private.example/secret?token=abc")).toBe("Failed to fetch <url>");
    expect(shortDetail("bad url_https://private.example/secret?token=abc")).toBe("bad <url>");
    expect(shortDetail("bad url_mailto:alice@example.com?subject=MySecret")).toBe("bad url_<email>");
    // 短縮形に見えても、後ろに句読点と値が続くもの（メールアドレスの一部）や、実際には無い形（i's、rb're）は引用として伏せる。
    expect(shortDetail("Failed for alice.smith's.work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for john.smith’s.work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for john.smith's!work@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Failed for can't.stop@example.com")).toBe("Failed for <value>");
    expect(shortDetail("Invalid syntax near rb're My Secret Diary'")).toBe("Invalid syntax near <value>");
    expect(shortDetail("Invalid syntax near i's secret diary'")).toBe("Invalid syntax near <value>");
    // 英語の n't / 3 文字以上の 's 以外の形や、=・_・.・-・:・数字・非 ASCII に続く形は短縮形にしない（引用として伏せる）。
    for (const input of [
      "Invalid syntax near rb's My Secret Diary'",
      "Invalid syntax near id's My Secret Diary'",
      "Invalid syntax near br's My Secret Diary'",
      "Invalid syntax near in't My Secret Diary'",
      "Invalid syntax near token't My Secret Diary'",
      "Invalid syntax near user_i'd My Secret Diary'",
      "Invalid syntax near foo.we've My Secret Diary'",
      "Invalid syntax near alice.smith's My Secret Diary'",
      "Invalid syntax near foo-it's My Secret Diary'",
      "Invalid syntax near foo:don't My Secret Diary'",
      "Invalid syntax near 1don't My Secret Diary'",
      "Invalid syntax near äit's My Secret Diary'",
    ]) {
      expect(shortDetail(input)).toBe("Invalid syntax near <value>");
    }
    for (const input of [
      "Invalid key=i'm My Secret Diary'",
      "Invalid key=we're My Secret Diary'",
      "Invalid key=it's My Secret Diary'",
      "Invalid key=don't My Secret Diary'",
      "Invalid key=we'll My Secret Diary'",
    ]) {
      expect(shortDetail(input)).toBe("Invalid <value>");
    }
    // 語の途中から始まる data URL、記号・数字・文字の前に付く :// や www. も語ごと伏せる。
    expect(shortDetail("bad img_data:text/plain,MySecretNote")).toBe("bad img_<data>");
    for (const token of [
      "-file:///Users/alice/MySecretDiary.md",
      "1-file:///Users/alice/MySecretDiary.md",
      "1.file:///Users/alice/MySecretDiary.md",
      "+file:///Users/alice/MySecretDiary.md",
      ".file:///Users/alice/MySecretDiary.md",
      "1file:///Users/alice/MySecretDiary.md",
      "key=https://private.example/secret?token=abc",
      "sub.www.private.example/secret?token=abc",
      "a-www.private.example/secret",
      "1www.private.example/secret?token=abc",
      "urlwww.private.example/secret?token=abc",
      "key=www.private.example/secret",
      "WWW.private.example/secret",
    ]) {
      expect(shortDetail(`bad ${token}`)).toBe("bad <url>");
    }
    // 書名や見出しを囲む括弧・ほかの引用符も引用として伏せる。
    for (const [open, close] of [["《", "》"], ["〈", "〉"], ["〝", "〟"], ["｀", "｀"], ["❝", "❞"], ["❛", "❜"], ["﹁", "﹂"], ["﹃", "﹄"]]) {
      expect(shortDetail(`Invalid title ${open}My Secret Diary${close} here`)).toBe("Invalid title <value>");
    }
  });

  // 上流の本文はいくらでも長くなりうる。空白の無い長い文字列（base64 など）でも、伏せる処理が詰まってはいけない。
  it("scrubs long unbroken text quickly", () => {
    const base64 = (length: number) => Array.from({ length }, (_, index) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(index * 7919) % 64]).join("");
    for (const text of [base64(20_000), "x".repeat(20_000), "a.".repeat(50_000), "a-".repeat(50_000)]) {
      const start = performance.now();
      expect(shortDetail(text)).toBe("...");
      expect(performance.now() - start).toBeLessThan(500);
    }
    // 上限内（MAX_SCRUB_CHARS 以下）の長い繰り返しでも正規表現が線形時間で終わる。
    for (const text of ["a.".repeat(999), "a-".repeat(999)]) {
      const start = performance.now();
      expect(shortDetail(text)).toBe(`${text.slice(0, 240)}...`);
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
    expect(shortDetail("It's, he's, she's, that's, there's, Prisma's, pool's, (it's fine), [it's fine], don't, can't, won't, I'm, we're, they've, I'd, we'll"))
      .toBe("It's, he's, she's, that's, there's, Prisma's, pool's, (it's fine), [it's fine], don't, can't, won't, I'm, we're, they've, I'd, we'll");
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
    // V8 は最初の .stack 読み取り前に文を変えると新しい文でスタックを作る（元の文の行は入らない）。
    const changedBeforeStack = new Error("first\n    at /home/alice/MySecretDiary.ts:3:4");
    changedBeforeStack.message = "changed before stack";
    const beforeFrames = safeErrorFields(changedBeforeStack).frames as string[];
    expect(JSON.stringify(beforeFrames)).not.toMatch(/secret|alice/i);
    expect(beforeFrames[0]).toMatch(/harness-log\.test\.ts:\d+$/);

    // .stack を一度読んだあとで文を変えた（スタックの頭と今の文が合わない）ときは、どこまでが文か分からないのでフレームを返さない。
    const stalePrisma = Object.assign(
      new Error("Invalid `prisma.notePage.update()` invocation:\n\n    at /home/alice/MySecretDiary.ts:3:4\n    at https://private.example/src/alice@secret.com/note.js:14:30\n    at node:MySecretToken:1:2"),
      { name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.8.0" },
    );
    void stalePrisma.stack;
    stalePrisma.message = "changed later";
    expect(safeErrorFields(stalePrisma).frames).toBeUndefined();

    // 今の文が先頭のエラー名（"Error"）や、後ろの本物のフレームの一部（"node:internal"）と偶然一致しても拾わない。
    const caseA = new Error("first\n    at /home/alice/MySecretDiary.ts:3:4");
    void caseA.stack;
    caseA.message = "Error";
    expect(safeErrorFields(caseA).frames).toBeUndefined();

    const caseB = new Error("original");
    void caseB.stack;
    caseB.message = "node:internal";
    expect(safeErrorFields(caseB).frames).toBeUndefined();

    // 文を空に書き換えた場合（先頭行に「: 」が残る）や、先頭行の一部だけに縮めた場合もフレームを返さない。
    const emptied = new Error("first\n    at /home/alice/MySecretDiary.ts:3:4");
    void emptied.stack;
    emptied.message = "";
    expect(safeErrorFields(emptied).frames).toBeUndefined();

    const shortened = new Error("first secret\n    at /home/alice/MySecretDiary.ts:3:4");
    void shortened.stack;
    shortened.message = "first";
    expect(safeErrorFields(shortened).frames).toBeUndefined();

    // 改行始まりの文を空に書き換えた場合も、先頭行に「: 」が残るのでフレームを返さない。
    const emptiedNewline = new Error("\n    at /home/alice/MySecretDiary.ts:3:4");
    void emptiedNewline.stack;
    emptiedNewline.message = "";
    expect(safeErrorFields(emptiedNewline).frames).toBeUndefined();

    // V8 の空メッセージのスタック（先頭行に「: 」がない "Error\n    at ..."）は通常どおりフレームを取り、
    // 空メッセージなのに先頭行に「: 」があるスタックはフレームを返さない。
    expect(safeErrorFields({
      name: "Error",
      message: "",
      stack: "Error\n    at /app/src/lib/chat.ts:20:3",
    }).frames).toEqual(["src/lib/chat.ts:20"]);
    expect(safeErrorFields({
      name: "Error",
      message: "",
      stack: "Error: \n    at /home/alice/MySecretDiary.ts:3:4\n    at /app/src/lib/chat.ts:20:3",
    }).frames).toBeUndefined();
  });

  // パスに :// や @ を含むフレーム、組み込み・内部以外の node: フレームは SOURCE_FILE で弾く。
  it("keeps only local source files and real node internal/builtin modules as stack frames", () => {
    const synthetic = {
      name: "Error",
      message: "boom",
      stack: [
        "Error: boom",
        "    at https://private.example/src/alice@secret.com/note.js:14:30",
        "    at file://host/share/MySecretDiary.ts:3:4",
        "    at /home/alice@secret.com/note.ts:5:6",
        "    at /app/node_modules/@scope/alice@secret.com/note.ts:5:6",
        "    at node:MySecretToken:1:2",
        "    at node:internal/MySecret:1:2",
        "    at run (node:internal/timers:512:7)",
        "    at readFile (node:fs:10:2)",
        "    at handler (/app/src/lib/chat.ts:20:3)",
      ].join("\n"),
    };
    expect(safeErrorFields(synthetic).frames).toEqual(["timers:512", "node:fs:10", "src/lib/chat.ts:20"]);
  });

  // 本番の実際のフレーム：@scope のパッケージ（@prisma など）と、ESM の file:/// のパスは落とさない（書くのはファイル名だけ）。
  it("keeps frames from scoped packages and ESM file URLs", () => {
    expect(safeErrorFields({
      name: "PrismaClientKnownRequestError",
      code: "P2002",
      clientVersion: "7.8.0",
      message: "Unique constraint failed",
      stack: [
        "PrismaClientKnownRequestError: Unique constraint failed",
        "    at RequestHandler.handleRequestError (/var/task/node_modules/@prisma/client/runtime/client.js:123:45)",
        "    at PrismaPgAdapter.performIO (file:///var/task/node_modules/@prisma/adapter-pg/dist/index.mjs:45:12)",
        "    at saveAnswer (file:///var/task/src/lib/chat.ts:42:5)",
      ].join("\n"),
    }).frames).toEqual(["client.js:123", "index.mjs:45", "src/lib/chat.ts:42"]);
  });

  // 頭は今の name と message からできる形でなければならない（「: 」を探すだけだと、文の行を拾ったり、フレームを落としたりする）。
  it("reads frames only after a header built from the error's own name and message", () => {
    const leaked = new Error("prefix: suffix\n    at /home/alice/MySecretDiary.ts:3:4");
    leaked.name = "";
    void leaked.stack;
    leaked.message = "suffix";
    expect(safeErrorFields(leaked).frames).toBeUndefined();
    expect(safeErrorFields({
      name: "Error",
      message: "suffix",
      stack: "prefix: suffix\n    at /home/alice/MySecretDiary.ts:3:4\n    at /app/src/lib/chat.ts:20:3",
    }).frames).toBeUndefined();
    expect(safeErrorFields({
      stack: "SecretFirstLine\n    at /home/alice/MySecretDiary.ts:3:4\n    at /app/src/lib/chat.ts:20:3",
    }).frames).toBeUndefined();

    // 名前が空・名前に「: 」がある・Node のコード付き・あとから名前を付けたエラーでも、本物のフレームは残す。
    const frame = "    at handler (/app/src/lib/chat.ts:20:3)";
    for (const [name, message, header] of [
      ["", "foo: bar", "foo: bar"],
      ["Auth: SessionError", "token expired", "Auth: SessionError: token expired"],
      ["TypeError", "The \"path\" argument must be of type string", "TypeError [ERR_INVALID_ARG_TYPE]: The \"path\" argument must be of type string"],
      ["MyError", "renamed later", "Error: renamed later"],
      ["RangeError", "", "RangeError"],
    ]) {
      expect(safeErrorFields({ name, message, stack: `${header}\n${frame}` }).frames, header).toEqual(["src/lib/chat.ts:20"]);
    }
    // コードの形でない [ ] は頭として認めない。
    expect(safeErrorFields({ name: "TypeError", message: "x", stack: `TypeError [my secret]: x\n${frame}` }).frames).toBeUndefined();
  });

  // [ ] で囲んだ短縮形も（ ）と同じく引用符にしない。ſ（U+017F）は s として扱わない。
  it("reads a contraction closed by a bracket, and not one spelled with a long s", () => {
    expect(shortDetail("Retry failed [can't] connect")).toBe("Retry failed [can't] connect");
    expect(shortDetail("Error [it's]")).toBe("Error [it's]");
    expect(shortDetail("near it'ſ My Secret Diary'")).not.toContain("My Secret");
  });
});
