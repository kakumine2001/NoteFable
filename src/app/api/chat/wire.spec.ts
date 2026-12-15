import { describe, expect, it } from "vitest";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "@/lib/tool-markup-guard";
import { MAX_SELECTION_IDS } from "@/lib/page-ai/types";
import {
  encodeActivityStreamEvent,
  encodeDoneStreamEvent,
  encodeTextStreamEvent,
  formatWebCitations,
  getErrorMessage,
  getWebCitation,
  makeTitle,
  parseChatSelectionIds,
  parseResponsesDelta,
  parseStoredSelectionIds,
  routeFailureKind,
  storedSelectionFrom,
} from "./wire";

describe("chat wire helpers", () => {
  describe("parseChatSelectionIds & parseStoredSelectionIds", () => {
    it("returns an empty array for null or empty string", () => {
      expect(parseChatSelectionIds(null)).toEqual([]);
      expect(parseChatSelectionIds("")).toEqual([]);
    });

    it("rejects non-strings, invalid JSON, non-arrays, oversized arrays and invalid IDs", () => {
      expect(parseChatSelectionIds(new File(["x"], "a.txt"))).toBeNull();
      expect(parseChatSelectionIds("{bad")).toBeNull();
      expect(parseChatSelectionIds(JSON.stringify({ id: "a" }))).toBeNull();
      expect(parseChatSelectionIds(JSON.stringify(Array.from({ length: MAX_SELECTION_IDS + 1 }, (_, i) => `id-${i}`)))).toBeNull();
      expect(parseChatSelectionIds(JSON.stringify(["ok", ""]))).toBeNull();
      expect(parseChatSelectionIds(JSON.stringify(["ok", 123]))).toBeNull();
    });

    it("deduplicates valid selection IDs preserving first-seen order", () => {
      expect(parseChatSelectionIds(JSON.stringify(["el-1", "el-2", "el-1"]))).toEqual(["el-1", "el-2"]);
    });

    it("falls back to an empty array for missing or corrupt stored values", () => {
      expect(parseStoredSelectionIds(undefined)).toEqual([]);
      expect(parseStoredSelectionIds(null)).toEqual([]);
      expect(parseStoredSelectionIds("not-json")).toEqual([]);
      expect(parseStoredSelectionIds(JSON.stringify(["s1", "s1", "s2"]))).toEqual(["s1", "s2"]);
    });
  });

  describe("storedSelectionFrom", () => {
    it("returns the first allowed note with non-empty valid selection IDs", () => {
      const notes = [
        { noteId: "disallowed", selectionIds: JSON.stringify(["e0"]) },
        { noteId: "empty", selectionIds: "[]" },
        { noteId: "corrupt", selectionIds: "{" },
        { noteId: "target", selectionIds: JSON.stringify(["e1", "e2", "e1"]) },
        { noteId: "later", selectionIds: JSON.stringify(["e3"]) },
      ];
      expect(storedSelectionFrom(notes, ["empty", "corrupt", "target", "later"])).toEqual({
        pageId: "target",
        ids: ["e1", "e2"],
      });
    });

    it("returns null when no allowed note has selection IDs", () => {
      expect(storedSelectionFrom([{ noteId: "a", selectionIds: null }], ["a"])).toBeNull();
    });
  });

  describe("makeTitle", () => {
    it("collapses whitespace, strips quoted prefixes, truncates over 42 chars, and falls back to New chat", () => {
      expect(makeTitle("  hello\n\tworld  ")).toBe("hello world");
      expect(makeTitle("> quoted line\n\nActual question?")).toBe("Actual question?");
      expect(makeTitle("a".repeat(42))).toBe("a".repeat(42));
      expect(makeTitle("a".repeat(43))).toBe(`${"a".repeat(42)}...`);
      expect(makeTitle("字".repeat(41) + "🦉复习")).toBe("字".repeat(41) + "...");
      expect(makeTitle("   \n\t  ")).toBe("New chat");
    });
  });

  describe("getWebCitation & formatWebCitations", () => {
    it("extracts http/https url citations and rejects unsafe or unrelated events", () => {
      expect(getWebCitation({ type: "response.output_text.delta", delta: "hi" })).toBeNull();
      expect(getWebCitation({ type: "response.output_text.annotation.added", annotation: { type: "other", url: "https://example.com" } })).toBeNull();
      expect(getWebCitation({ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "javascript:alert(1)" } })).toBeNull();
      expect(getWebCitation({ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "not a url" } })).toBeNull();
      expect(getWebCitation({
        type: "response.output_text.annotation.added",
        annotation: { type: "url_citation", url: "https://example.com/a", title: "  Example  " },
      })).toEqual({ url: "https://example.com/a", title: "Example" });
      expect(getWebCitation({
        type: "response.output_text.annotation.added",
        annotation: { type: "url_citation", url: "http://example.org/path", title: "   " },
      })).toEqual({ url: "http://example.org/path", title: "example.org" });
    });

    it("formats citations as Markdown links sanitizing titles and angle brackets", () => {
      expect(formatWebCitations(new Map())).toBe("");
      const map = new Map([
        ["https://example.com/a?x=<1>", "[Docs]\n\\Guide"],
        ["https://example.org/b", "Second"],
      ]);
      expect(formatWebCitations(map)).toBe(
        "\n\nSources:\n- [Docs Guide](<https://example.com/a?x=%3C1%3E>)\n- [Second](<https://example.org/b>)",
      );
    });
  });

  describe("parseResponsesDelta", () => {
    it("returns deltas and ignores unrelated events", () => {
      expect(parseResponsesDelta({ type: "response.output_text.delta", delta: "hi" })).toBe("hi");
      expect(parseResponsesDelta({ type: "response.output_text.delta" })).toBe("");
      expect(parseResponsesDelta({ type: "response.completed" })).toBe("");
    });

    it("throws on error, response.failed, and response.incomplete", () => {
      expect(() => parseResponsesDelta({ type: "error", error: { message: "boom" } })).toThrow("boom");
      expect(() => parseResponsesDelta({ type: "response.failed", response: { error: { message: "bad" } } })).toThrow("bad");
      expect(() => parseResponsesDelta({ type: "error" })).toThrow("OpenAI stream returned an error.");
      expect(() => parseResponsesDelta({ type: "response.incomplete" })).toThrow("OpenAI stream ended before completion. Please retry.");
    });
  });

  describe("routeFailureKind & getErrorMessage", () => {
    it("classifies route-level errors consistently", () => {
      expect(routeFailureKind(new Error(INVALID_TOOL_RESPONSE_MESSAGE))).toBe("tool_markup");
      expect(routeFailureKind(new Error("AI returned an incomplete tool response. Please retry."))).toBe("tool_markup");
      expect(routeFailureKind(new Error("The model returned an empty response. Please retry."))).toBe("empty");
      expect(routeFailureKind(new Error("Response stream ended before completion. Please retry."))).toBe("incomplete");
      expect(routeFailureKind(new Error("Stream was incomplete."))).toBe("incomplete");
      expect(routeFailureKind(new Error("something else"))).toBe("other");
      expect(routeFailureKind("not an error")).toBe("other");
    });

    it("sanitizes non-Error thrown values", () => {
      expect(getErrorMessage("raw")).toBe("Unknown error.");
    });
  });

  describe("SSE encoders", () => {
    it("encodes text, activity, and done events as SSE data frames", () => {
      expect(encodeTextStreamEvent("hello\nworld")).toBe('data: "hello\\nworld"\n\n');
      expect(encodeActivityStreamEvent({ type: "failure", id: "request-failure", offset: 0, detail: "Failed" })).toBe(
        'data: {"activity":{"type":"failure","id":"request-failure","offset":0,"detail":"Failed"}}\n\n',
      );
      expect(encodeDoneStreamEvent({
        sessionId: "s1",
        userMessageId: "u1",
        assistantMessageId: "a1",
        active: true,
        versions: false,
        attachments: false,
        proposals: 0,
        model: "gpt-6-luna",
        reasoningEffort: "MEDIUM",
      })).toBe(
        'data: {"done":{"sessionId":"s1","userMessageId":"u1","assistantMessageId":"a1","active":true,"versions":false,"attachments":false,"proposals":0,"model":"gpt-6-luna","reasoningEffort":"MEDIUM"}}\n\n',
      );
    });
  });
});
