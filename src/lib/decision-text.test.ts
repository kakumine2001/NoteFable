import { describe, expect, it } from "vitest";
import { decisionText } from "./decision-text";

describe("private link projection for decisions", () => {
  it.each([
    "_https://example.com/doc?token=private_", "文字https://example.org/?token=private", "www.example.org/private",
    "[link](/api/pages/files?token=private)", "[Ref](page:private)", "whiteboard:private#frame",
    "[B](whiteboard:private#frame)", "attachment:private", "[X](https://example.org/test(1)?token=private)",
  ])("hides a target and preserves positional offsets in %s", input => {
    expect(decisionText(input)).not.toMatch(/private|example/);
    const masked = decisionText(input, true);
    expect(masked).toHaveLength(input.length);
    expect(masked).not.toMatch(/private|example/);
  });

  it("preserves the text following a balanced Markdown destination", () => {
    const text = "[仕様](https://example.org/abc(def)?token=private)を日本語で要約して。参考[図](page:abc)も。";
    expect(decisionText(text)).toBe("[仕様]を日本語で要約して。参考[図]も。");
    expect(decisionText(text, true).indexOf("を日本語")).toBe(text.indexOf("を日本語"));
  });
});
