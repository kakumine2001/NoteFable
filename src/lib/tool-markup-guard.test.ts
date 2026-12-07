import { describe, expect, it } from "vitest";
import { hasToolMarkup, ToolMarkupGuard } from "./tool-markup-guard";

describe("ToolMarkupGuard", () => {
  it.each([
    '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="search">query</｜｜DSML｜｜ invoke>',
    "<｜DSML｜tool_calls>",
    "<|DSML|tool_calls>",
    "</||DSML||invoke>",
    '<tool_result>{"results":[]}</｜｜DSML｜｜ parameter>',
  ])("blocks tool output at every possible stream boundary: %s", (text) => {
    for (let cut = 0; cut <= text.length; cut += 1) {
      const guard = new ToolMarkupGuard();
      let forwarded = "";
      expect(() => {
        forwarded += guard.push(text.slice(0, cut));
        forwarded += guard.push(text.slice(cut));
        forwarded += guard.finish();
      }).toThrow("invalid tool response");
      expect(forwarded).toBe("");
    }
  });

  it("preserves normal Markdown, comparisons, Unicode and HTML across single-character deltas", () => {
    const text = "日本語🙂 **answer**\n```html\n<div>ok</div>\n```\na < b, <T>, DSML, x <";
    const guard = new ToolMarkupGuard();
    expect([...text].map((c) => guard.push(c)).join("") + guard.finish()).toBe(text);
  });

  it("stops a partial marker at the end rather than flushing it", () => {
    const guard = new ToolMarkupGuard();
    expect(guard.push("Answer <｜｜DS")).toBe("Answer ");
    expect(() => guard.finish()).toThrow("incomplete tool response");
  });

  // 普通の回答が XML の例や説明で <tool_result> に触れても止めない（コードブロックの中・行の途中）。
  it.each([
    "XML example:\n```xml\n<tool_result>\n  <ok/>\n</tool_result>\n```\nDone.",
    "Tilde fence:\n~~~\n<tool_result>x</tool_result>\n~~~\n",
    "Wrap the output in a `<tool_result>` tag, then close it with </tool_result>.",
  ])("lets <tool_result> through inside code fences and mid-line: %s", (text) => {
    for (let cut = 0; cut <= text.length; cut += 1) {
      const guard = new ToolMarkupGuard();
      const forwarded = guard.push(text.slice(0, cut)) + guard.push(text.slice(cut)) + guard.finish();
      expect(forwarded).toBe(text);
    }
    const single = new ToolMarkupGuard();
    expect([...text].map((c) => single.push(c)).join("") + single.finish()).toBe(text);
  });

  it.each([
    "Here are the results.\n<tool_result>{}</tool_result>",
    "Text\n   </tool_result>",
    "```js\ncode\n```\n<tool_result>",
  ])("blocks <tool_result> at the start of a line outside code fences: %s", (text) => {
    for (let cut = 0; cut <= text.length; cut += 1) {
      const guard = new ToolMarkupGuard();
      let forwarded = "";
      expect(() => {
        forwarded += guard.push(text.slice(0, cut));
        forwarded += guard.push(text.slice(cut));
        forwarded += guard.finish();
      }).toThrow("invalid tool response");
      expect(forwarded).not.toContain("<tool_result>");
      expect(forwarded).not.toContain("</tool_result>");
    }
  });

  // コードブロックは開始の文字と数で開閉する（```js``` x は開始ではない、```` の中の ``` は終わりではない）。
  it.each([
    ["an inline ``` run is not a fence", "See ```js``` x\n<tool_result>{}", true],
    ["a closing line with text after it does not close", "```\ncode\n``` not a close\n<tool_result>\n```\nok", false],
    ["a shorter run inside a longer fence does not close it", "````md\n```\n<tool_result>{}\n```\n````\nDone.", false],
    ["a tilde run does not close a backtick fence", "```\n~~~\n<tool_result>\n```\n<tool_result>", true],
  ])("tracks fence characters and lengths: %s", (_, text, blocked) => {
    expect(hasToolMarkup(text)).toBe(blocked);
    for (let cut = 0; cut <= text.length; cut += 1) {
      const guard = new ToolMarkupGuard();
      const run = () => guard.push(text.slice(0, cut)) + guard.push(text.slice(cut)) + guard.finish();
      if (blocked) expect(run).toThrow("invalid tool response");
      else expect(run()).toBe(text);
    }
    const single = new ToolMarkupGuard();
    const runSingle = () => [...text].map((c) => single.push(c)).join("") + single.finish();
    if (blocked) expect(runSingle).toThrow("invalid tool response");
    else expect(runSingle()).toBe(text);
  });

  // CRLF の行でも、開始行・終了行の末尾の \r を空白と同じに扱い、LF と同じように開閉する（チャンクの境目で \r と \n が分かれても同じ）。
  it.each([
    ["CRLF", "```xml\r\n<tool_result>\r\n</tool_result>\r\n```\r\n", false],
    ["CRLF bare fence", "```\r\n<tool_result>\r\n```\r\nDone.", false],
    ["CRLF tilde fence", "~~~\r\n</tool_result>\r\n~~~\r\n", false],
    ["mixed endings", "```xml\r\n<tool_result>\n```\r\nok\n~~~\n<tool_result>\r\n~~~", false],
    // 開始行の言語名などの部分に \r や U+2028 があっても、開始行として扱う。
    ["CR CR LF","```xml\r\r\n<tool_result>\r\r\n```\r\r\n", false],
    ["lone CR in the opening line", "```xml\rnote\n<tool_result>\n```\n", false],
    ["line separator in the info string", "```js \n<tool_result>\n```\n", false],
    ["CRLF outside a closed fence", "```\r\ncode\r\n```\r\n<tool_result>{}", true],
    ["CRLF text line", "Here.\r\n<tool_result>{}", true],
  ])("handles CRLF line endings around fences: %s", (_, text, blocked) => {
    expect(hasToolMarkup(text)).toBe(blocked);
    for (let cut = 0; cut <= text.length; cut += 1) {
      const guard = new ToolMarkupGuard();
      const run = () => guard.push(text.slice(0, cut)) + guard.push(text.slice(cut)) + guard.finish();
      if (blocked) expect(run).toThrow("invalid tool response");
      else expect(run()).toBe(text);
    }
    const single = new ToolMarkupGuard();
    const runSingle = () => [...text].map((c) => single.push(c)).join("") + single.finish();
    if (blocked) expect(runSingle).toThrow("invalid tool response");
    else expect(runSingle()).toBe(text);
  });

  it("uses a sentence that tells the user what to do", () => {
    const guard = new ToolMarkupGuard();
    expect(() => guard.push("<|DSML|x")).toThrow("The AI returned an invalid tool response. Please retry or switch to another model.");
  });
});

describe("hasToolMarkup", () => {
  it("finds DSML anywhere and <tool_result> only at a line start outside fences", () => {
    expect(hasToolMarkup("text <｜DSML｜tool_calls>")).toBe(true);
    expect(hasToolMarkup("intro\n<tool_result>{}")).toBe(true);
    expect(hasToolMarkup("use `<tool_result>` here")).toBe(false);
    expect(hasToolMarkup("```xml\n<tool_result>\n```")).toBe(false);
  });

  it("ignores <tool_result> lines when line markers are off (answers from other providers)", () => {
    expect(hasToolMarkup("intro\n<tool_result>{}", { lineMarkers: false })).toBe(false);
    expect(hasToolMarkup("<|DSML|invoke>", { lineMarkers: false })).toBe(true);
  });
});
