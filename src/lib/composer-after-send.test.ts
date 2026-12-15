import { describe, expect, it } from "vitest";
import { isRestoredSentText, remainingComposerText, withoutSent } from "./composer-after-send";

describe("remainingComposerText", () => {
  it("clears exactly the sent text", () => {
    expect(remainingComposerText("hello", "hello")).toBe("");
  });

  it("keeps what was typed after the sent text", () => {
    expect(remainingComposerText("hello\n\nmore", "hello")).toBe("more");
  });

  it("keeps a different draft untouched", () => {
    expect(remainingComposerText("another chat's draft", "hello")).toBe("another chat's draft");
    expect(remainingComposerText("", "hello")).toBe("");
  });

  it("keeps a prepended refusal along with fresh typing and respects changes to either portion", () => {
    const earlier = "Refused\n\n";
    expect(remainingComposerText(earlier + "sent + typed", "sent", earlier)).toBe(earlier + "+ typed");
    expect(remainingComposerText("New draft", "sent", earlier)).toBe("New draft");
    expect(remainingComposerText("sent\n\nsent", "sent", earlier)).toBe("sent\n\nsent");
    expect(remainingComposerText(earlier + "refined", "sent", earlier)).toBe(earlier + "refined");
  });
});

describe("withoutSent", () => {
  it("removes only the sent items and keeps ones added meanwhile", () => {
    const sent = [{ id: "a" }, { id: "b" }];
    const added = { id: "c" };
    expect(withoutSent([...sent, added], sent, (item) => item.id)).toEqual([added]);
    expect(withoutSent([added], sent, (item) => item.id)).toEqual([added]);
    expect(withoutSent([], sent, (item) => item.id)).toEqual([]);
  });
});

describe("isRestoredSentText", () => {
  const sent = "Explain photosynthesis";
  const edit = (overrides: Partial<Parameters<typeof isRestoredSentText>[1]>) => ({
    previous: "",
    next: sent,
    staleComposition: false,
    ...overrides,
  });

  it("keeps a paste or drop that starts with the sent text, or equals it", () => {
    expect(isRestoredSentText(sent, edit({ next: `${sent} in more detail`, inputType: "insertFromPaste", data: null }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: sent, inputType: "insertFromPaste", data: null }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: `note: ${sent}`, inputType: "insertFromPaste" }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: `${sent} again`, inputType: "insertFromDrop", data: null }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: `${sent} quoted`, inputType: "insertFromPasteAsQuotation", data: null }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: `${sent} yanked`, inputType: "insertFromYank", data: null }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ previous: "x", next: `${sent}x`, inputType: "insertFromPaste", data: null }))).toBe(false);
    // 送信をまたいだ変換が残っていても、明示的な貼り付けは落とさない。
    expect(isRestoredSentText(sent, edit({ next: `${sent} in more detail`, inputType: "insertFromPaste", data: null, staleComposition: true }))).toBe(false);
  });

  it("keeps a single insertion whose own text carries the sent text (IME commit, dictation, autofill)", () => {
    expect(isRestoredSentText(sent, edit({ next: `${sent} in more detail`, inputType: "insertText", data: `${sent} in more detail` }))).toBe(false);
    expect(isRestoredSentText(`${sent}\nline 2`, edit({ next: `${sent}\nline 2`, inputType: "insertText", data: `${sent}\r\nline 2` }))).toBe(false);
    expect(isRestoredSentText(sent, edit({ next: sent, inputType: "insertCompositionText", data: sent }))).toBe(false);
    expect(isRestoredSentText("光合成", edit({ next: "光合成について", inputType: "insertCompositionText", data: "光合成について" }))).toBe(false);
    // 変換中の文字を差し替える（前の変換中の文字を data で置き換える）。
    expect(isRestoredSentText("光合成", edit({ previous: "こうごうせい", next: "光合成", inputType: "insertCompositionText", data: "光合成" }))).toBe(false);
  });

  it("keeps the last key that completes retyped sent text", () => {
    expect(isRestoredSentText(sent, edit({ previous: sent.slice(0, -1), next: sent, inputType: "insertText", data: "s" }))).toBe(false);
    expect(isRestoredSentText("a", edit({ previous: "", next: "a", inputType: "insertText", data: "a" }))).toBe(false);
    expect(isRestoredSentText("aa", edit({ previous: "a", next: "aa", inputType: "insertText", data: "a" }))).toBe(false);
  });

  it("keeps a draft that already started with the sent text", () => {
    expect(isRestoredSentText("a", edit({ previous: "a", next: "ab", inputType: "insertText", data: "b" }))).toBe(false);
  });

  it("drops sent text the browser or IME writes back", () => {
    // 変化を打った 1 文字では説明できない。
    expect(isRestoredSentText(sent, edit({ next: `${sent}x`, inputType: "insertText", data: "x" }))).toBe(true);
    expect(isRestoredSentText("a", edit({ previous: "y", next: "ay", inputType: "insertText", data: "y" }))).toBe(true);
    expect(isRestoredSentText(sent, edit({ next: `${sent}\n`, inputType: "insertLineBreak", data: null }))).toBe(true);
    // inputType の無い input イベント（値の書き戻し）。
    expect(isRestoredSentText(sent, edit({ next: sent }))).toBe(true);
    // 送信をまたいだ変換の確定。
    expect(isRestoredSentText("光合成", edit({ next: "光合成", inputType: "insertCompositionText", data: "光合成", staleComposition: true }))).toBe(true);
  });

  it("ignores text that does not start with the sent text", () => {
    expect(isRestoredSentText(sent, edit({ next: "Something else", inputType: "insertText", data: "e" }))).toBe(false);
    expect(isRestoredSentText("", edit({ next: "anything" }))).toBe(false);
  });
});
