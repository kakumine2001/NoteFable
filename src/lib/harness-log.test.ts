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

    expect(shortDetail("Invalid value 'Mitosis notes' for field title")).toBe("Invalid value <value> for field title");
    expect(shortDetail("Unexpected token 'a', \"abc def ghi\" is not valid JSON")).toBe("Unexpected token <value>, <value> is not valid JSON");
    expect(shortDetail("fetch failed for https://example.com/a?q=private text")).toBe("fetch failed for <url> text");
    expect(shortDetail("bad image data:image/png;base64,AAAA rest")).toBe("bad image <data> rest");
    expect(shortDetail("no account for someone@example.com")).toBe("no account for <email>");
    // 切れた引用も最後まで伏せる。
    expect(shortDetail('Unexpected end: "half a sentence')).toBe("Unexpected end: <value>");
    // 単語の中のアポストロフィは引用ではない。
    expect(shortDetail("The page can't be read (reading 'x')")).toBe("The page can't be read (reading <value>)");
    // 引用の中の URL が閉じの引用符を食べて、後ろの引用が残ってはいけない。
    expect(shortDetail('Invalid URL "https://example.com/a" for note "My Secret Diary"')).toBe("Invalid URL <value> for note <value>");
    expect(shortDetail("fetch failed for https://example.com/a?q=1 in note 'My Secret Diary'")).toBe("fetch failed for <url> in note <value>");
    // 引用の中のアポストロフィで引用が切れてはいけない。
    expect(shortDetail("Invalid value 'Alice's secret salary' for field title")).toBe("Invalid value <value> for field title");
    expect(shortDetail("Invalid value ‘Alice’s secret salary’ for field title")).toBe("Invalid value <value> for field title");
    expect(shortDetail("Expected 'a', got 'b'")).toBe("Expected <value>, got <value>");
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
