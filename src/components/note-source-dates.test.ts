import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";
import { expect, it } from "vitest";
import { answerToInsertableBlocks } from "@/lib/answer-export";
import { LOCALES } from "@/lib/i18n/locale";
import { messagesFor } from "@/lib/i18n/messages";
import { createTranslator } from "@/lib/i18n/translate";
import { blocksToMarkdown } from "@/lib/note-markdown";
import { noteSourceDates } from "./note-source-dates";

it("isolates only the date in each saved source, leaving links, notices and exported text intact", () => {
  const blocks = LOCALES.flatMap((locale) => answerToInsertableBlocks("[Body](https://example.test) · 2020-01-02", {
    conversationTitle: "درس 42 · 2021-03-04 🦉", conversationUrl: "https://example.test/c/chat1",
    savedAt: new Date(2026, 11, 16), cutOff: locale === "ar",
  }, createTranslator(messagesFor(locale))));
  const editor = BlockNoteEditor.create({ initialContent: blocks as PartialBlock[] });
  const plugin = noteSourceDates({ editor }).prosemirrorPlugins[0];
  editor._tiptapEditor.registerPlugin(plugin);
  function dates() {
    const state = editor.prosemirrorState;
    return plugin.getState(state)!.find().map(({ from, to }) => state.doc.textBetween(from, to));
  }
  expect(dates()).toEqual(LOCALES.map(() => "2026-12-16"));
  expect(blocksToMarkdown(editor.document)).toBe(blocksToMarkdown(blocks));
  editor.updateBlock(blocks[2].id, { content: "Edited · 2026-12-16" });
  expect(dates()).toHaveLength(LOCALES.length - 1);
});
