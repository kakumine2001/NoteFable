import { describe, expect, it } from "vitest";
import { formatVoiceDuration, mergeTranscribedText } from "./voice-text";

describe("formatVoiceDuration", () => {
  it.each([[-1, "0:00"], [0, "0:00"], [59.9, "0:59"], [65, "1:05"], [300, "5:00"]] as const)(
    "formats %s seconds", (seconds, expected) => expect(formatVoiceDuration(seconds)).toBe(expected),
  );
});

describe("mergeTranscribedText", () => {
  it.each([
    ["", "  Hello  ", "Hello"],
    ["One", "two", "One two"],
    ["Café", "42", "Café 42"],
    ["line\n", " word ", "line\nword"],
    ["two  ", "spaces", "two  spaces"],
    ["Hello.", "Next sentence.", "Hello. Next sentence."],
    ["Really?!", "Yes.", "Really?! Yes."],
    ["She said “Hello.”", "Then left.", "She said “Hello.” Then left."],
    ["日本語！？", "Next", "日本語！？Next"],
    ["Please bring 3.", "Thanks!", "Please bring 3. Thanks!"],
    ["كيف حالك؟", "أنا بخير.", "كيف حالك؟ أنا بخير."],
    ["यह ठीक है।", "अब आगे चलें।", "यह ठीक है। अब आगे चलें।"],
    ["Cafe\u0301", "au lait", "Cafe\u0301 au lait"],
    ["3.", "14", "3.14"],
    ["你好。", "Hello", "你好。Hello"],
    ["Look", ", here!", "Look, here!"],
    ["¿", "Qué?", "¿Qué?"],
    ["東京", "Station", "東京Station"],
    ["Hello", "世界", "Hello世界"],
    ["はじめ", "まして", "はじめまして"],
    ["안녕", "하세요", "안녕하세요"],
    ["صباح", "الخير", "صباح الخير"],
    ["Hello", " \n ", "Hello"],
  ])("appends %s + %s", (draft, spoken, text) => {
    expect(mergeTranscribedText(draft, spoken)).toEqual({ text, cursor: text.length });
  });

  it("pads both sides when inserting into a word and leaves the cursor after the phrase", () => {
    expect(mergeTranscribedText("ab", "one", { start: 1, end: 1 })).toEqual({ text: "a one b", cursor: 5 });
  });

  it("replaces only the selected range and preserves adjacent punctuation and newlines", () => {
    expect(mergeTranscribedText("Hi\nSam!", "李", { start: 3, end: 6 })).toEqual({ text: "Hi\n李!", cursor: 4 });
  });

  it("clamps out-of-bounds selections and uses textarea UTF-16 offsets", () => {
    expect(mergeTranscribedText("old", "🎙️", { start: -2, end: 999 })).toEqual({ text: "🎙️", cursor: 3 });
    expect(mergeTranscribedText("a", "b", { start: 99, end: 100 })).toEqual({ text: "a b", cursor: 3 });
    expect(mergeTranscribedText("🌏x", "y", { start: 2, end: 3 })).toEqual({ text: "🌏y", cursor: 3 });
  });

  it("does not delete the selection on silence", () => {
    expect(mergeTranscribedText("draft", "   ", { start: 1, end: 4 })).toEqual({ text: "draft", cursor: 1 });
  });
});
