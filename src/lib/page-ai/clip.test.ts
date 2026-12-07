import { describe, expect, it } from "vitest";
import { clipWithEllipsis, safeSlice, safeStart } from "./clip";

// 孤立したサロゲート（絵文字の半分）があるか。
const hasLoneSurrogate = (text: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

describe("surrogate-safe clipping", () => {
  it("never cuts an emoji in half", () => {
    const text = "ab📌cd";
    // "📌" は 2 文字目と 3 文字目（UTF-16）。3 文字目で切ると前半だけが残る。
    expect(safeSlice(text, 3)).toBe("ab");
    expect(safeSlice(text, 4)).toBe("ab📌");
    expect(safeSlice(text, 0)).toBe("");
    expect(safeSlice(text, 99)).toBe(text);
    for (let end = 0; end <= text.length; end++) expect(hasLoneSurrogate(safeSlice(text, end))).toBe(false);
  });

  it("moves a start that points at the second half of an emoji back to the emoji", () => {
    const text = "ab📌cd";
    expect(safeStart(text, 3)).toBe(2);
    expect(safeStart(text, 2)).toBe(2);
    expect(safeStart(text, 4)).toBe(4);
    expect(safeStart(text, -1)).toBe(0);
    expect(safeStart(text, 99)).toBe(text.length);
    for (let from = 0; from <= text.length; from++) expect(hasLoneSurrogate(text.slice(safeStart(text, from)))).toBe(false);
  });

  it("adds an ellipsis inside the budget without leaving half an emoji", () => {
    expect(clipWithEllipsis("ab📌cd", 4)).toBe("ab…");
    expect(clipWithEllipsis("short", 10)).toBe("short");
    expect(clipWithEllipsis("short", 1)).toBe("…");
    expect(clipWithEllipsis("short", 0)).toBe("");
  });
});
