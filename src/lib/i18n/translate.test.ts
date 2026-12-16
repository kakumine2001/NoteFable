import { describe, expect, it } from "vitest";
import { LOCALES } from "./locale";
import { createTranslator, fmt, localizeSystemText, NETWORK_FAILURE_MESSAGE, SYSTEM_TEXT_TEMPLATES } from "./translate";
import { messagesFor } from "./messages";

describe("translation interpolation", () => {
  it("inserts values once and leaves unresolved rich-text slots intact", () => {
    const t = createTranslator({ "Hello {name}, {count} notes": "{name}，{count} 条笔记" });
    expect(t("Hello {name}, {count} notes", { name: "{count}", count: 2 })).toBe("{count}，2 条笔记");
    expect(t("Use {key} for commands")).toBe("Use {key} for commands");
    expect(t("Missing {name}", { name: "$&" })).toBe("Missing $&");
  });

  it("requires explicit system context to translate formatted errors and tool labels", () => {
    const t = createTranslator({
      "Request failed: {detail}": "请求失败：{detail}",
      "Page not found.": "找不到页面。",
      "Searched pages for “{query}”": "在页面中搜索了“{query}”",
      "Unsupported file type: {name}": "不支持的文件类型：{name}",
    });
    const failure = fmt("Request failed: {detail}", { detail: "Page not found." });
    expect(t(failure)).toBe(failure);
    expect(localizeSystemText(failure, t)).toBe("请求失败：找不到页面。");
    expect(localizeSystemText(fmt("Searched pages for “{query}”", { query: "Rayleigh" }), t)).toBe("在页面中搜索了“Rayleigh”");
    expect(localizeSystemText(fmt("Request failed: {detail}", { detail: fmt("Unsupported file type: {name}", { name: "a.txt" }) }), t)).toBe("请求失败：不支持的文件类型：a.txt");
    expect(localizeSystemText("Something else", t)).toBe("Something else");
    expect(localizeSystemText("Request failed:", t)).toBe("Request failed:");
  });

  it("shows raw browser network failures as the localized connection hint, and leaves server errors alone", () => {
    const t = createTranslator({
      "Request failed: {detail}": "リクエストに失敗しました：{detail}",
      "Check your connection and try again.": "接続を確認して、もう一度お試しください。",
    });
    for (const raw of ["Failed to fetch", "network error", "NetworkError when attempting to fetch resource.", "Load failed", "The network connection was lost."]) {
      expect(t(raw)).toBe("接続を確認して、もう一度お試しください。");
      expect(localizeSystemText(raw, t)).toBe("接続を確認して、もう一度お試しください。");
    }
    expect(localizeSystemText(fmt("Request failed: {detail}", { detail: "Failed to fetch" }), t)).toBe("リクエストに失敗しました：接続を確認して、もう一度お試しください。");
    expect(createTranslator({})("Failed to fetch")).toBe("Check your connection and try again.");
    // サーバーの具体的なエラー・利用者の値（差し込む値は訳さない）はそのまま。
    expect(localizeSystemText("Project names can have at most 80 characters.", t)).toBe("Project names can have at most 80 characters.");
    expect(t("Failed to fetch the page list")).toBe("Failed to fetch the page list");
    expect(t("Read “{title}”", { title: "Failed to fetch" })).toBe("Read “Failed to fetch”");

    // 17 言語すべてで raw ネットワーク失敗がローカライズされ、英語の "Failed to fetch" のまま出ない。
    for (const locale of LOCALES) {
      const translate = createTranslator(messagesFor(locale));
      const hint = translate("Failed to fetch");
      // The note upload panel also passes the size limit for its oversized-file error.
      expect(translate("Failed to fetch", { size: 4 })).toBe(hint);
      expect(hint).not.toBe("");
      expect(hint).not.toMatch(/Failed to fetch/i);
      if (locale === "en") {
        expect(hint).toBe(NETWORK_FAILURE_MESSAGE);
      } else {
        expect(hint).not.toBe(NETWORK_FAILURE_MESSAGE);
      }
      const wrapped = localizeSystemText(fmt("Request failed: {detail}", { detail: "Failed to fetch" }), translate);
      expect(wrapped).toContain(hint);
      expect(wrapped).not.toMatch(/Failed to fetch/i);
    }
  });

  it("isolates mixed-direction identifiers and measurements in Arabic messages", () => {
    const t = createTranslator(messagesFor("ar"));
    const email = "0123+hi@example.com";
    const name = "2026-v1.txt";
    expect(t("We sent a 6-digit code to {email}. It expires in 10 minutes.", { email })).toContain(`\u2068${email}\u2069`);
    expect(localizeSystemText(fmt("Unsupported file type: {name}", { name }), t)).toContain(`\u2068${name}\u2069`);
    expect(t("That file is larger than {size} MB.", { size: 4 })).toContain("\u{2066}4 MB\u2069");
    expect(t("+{count} more", { count: 12 })).toContain("\u2066+12\u2069");
  });

  it("falls back to the source without using Object prototype properties", () => {
    const t = createTranslator({});
    expect(t("constructor")).toBe("constructor");
    expect(t("toString", {})).toBe("toString");
    expect(t("{constructor}", {})).toBe("{constructor}");
  });

  it("preserves titles, search terms and filenames that happen to be UI sentences", () => {
    const t = createTranslator({
      "Page not found.": "找不到页面。",
      "Read “{title}”": "读取了“{title}”",
      "Searched pages for “{query}”": "搜索了“{query}”",
      "Unsupported file type: {name}": "不支持的文件类型：{name}",
    });
    expect(localizeSystemText(fmt("Read “{title}”", { title: "Page not found." }), t)).toBe("读取了“Page not found.”");
    expect(localizeSystemText(fmt("Searched pages for “{query}”", { query: "Page not found." }), t)).toBe("搜索了“Page not found.”");
    expect(localizeSystemText(fmt("Unsupported file type: {name}", { name: "Page not found." }), t)).toBe("不支持的文件类型：Page not found.");
    expect(localizeSystemText(fmt("Read “{title}”", { title: "" }), t)).toBe("读取了“”");
  });

  it("requires explicit variables when multiple placeholders cannot be recovered unambiguously", () => {
    const key = "“{name}” exceeds {size} per file. Choose a smaller file.";
    const t = createTranslator({ [key]: "“{name}”超过 {size}。" });
    const vars = { name: "a” exceeds b.txt", size: "10 MiB" };
    expect(t(key, vars)).toBe("“a” exceeds b.txt”超过 10 MiB。");
    const english = `“${vars.name}” exceeds ${vars.size} per file. Choose a smaller file.`;
    expect(t(english)).toBe(english);
  });

  it("does not confuse a filename suffix with unrelated UI templates", () => {
    const t = createTranslator(messagesFor("zh"));
    const large = fmt("File is too large: {name}", { name: "memo (only the beginning was shared)" });
    expect(localizeSystemText(large, t)).toBe("文件太大：memo (only the beginning was shared)");
    const unsupported = fmt("Unsupported file type: {name}", { name: "memo No new files were added." });
    expect(localizeSystemText(unsupported, t)).toBe("不支持的文件类型：memo No new files were added.");
    expect(t(large)).toBe(large);
    expect(t(unsupported)).toBe(unsupported);
  });

  it("keeps system templates unambiguous even when values contain arbitrary text", () => {
    const prefixes = SYSTEM_TEXT_TEMPLATES.map((key) => {
      const parts = key.split(/\{(\w+)\}/);
      expect(parts).toHaveLength(3);
      expect(parts[0]).not.toBe("");
      return parts[0];
    });
    for (let left = 0; left < prefixes.length; left++) {
      for (let right = left + 1; right < prefixes.length; right++) {
        expect(prefixes[left].startsWith(prefixes[right]) || prefixes[right].startsWith(prefixes[left])).toBe(false);
      }
    }
  });
});
