import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { history, redo, undo, undoDepth } from "@tiptap/pm/history";
import { describe, expect, it } from "vitest";
import { answerConversationUrl, answerToInsertableBlocks } from "@/lib/answer-export";
import { messagesFor } from "@/lib/i18n/messages";
import { createTranslator } from "@/lib/i18n/translate";
import { MAX_NOTE_BYTES, NoteValidationError } from "@/lib/note-document";
import { createMathBlockSpec, mathInlineSpec } from "./note-math";
import { captureAnswerAnchor, insertAnswerBlocks, noteAnswerSource } from "./note-answer-insertion";

const schema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, mathBlock: createMathBlockSpec() },
  inlineContentSpecs: { ...defaultInlineContentSpecs, mathInline: mathInlineSpec },
});
const paragraph = (id: string, content = id) => ({ type: "paragraph" as const, id, content });
function setup(...initialContent: (typeof schema.PartialBlock)[]) {
  const editor = BlockNoteEditor.create({ schema, initialContent });
  editor._tiptapEditor.registerPlugin(history());
  return editor;
}
const origin = "https://app.notefable.test";
const messageId = "cmgx9k2a00001abcd1234efgh";
const conversationUrl = answerConversationUrl(origin, "chat123", messageId);
const snapshot = { version: 7, content: { title: "My own title", cover: null, coverPosition: null, icon: null, blocks: [] } };
const build = (markdown = "Answer") => answerToInsertableBlocks(markdown, {
  conversationTitle: "Review", conversationUrl, savedAt: new Date(2026, 11, 15),
}, createTranslator(messagesFor("zh")));

describe("inserting an assistant reply into the original note", () => {
  it("preserves the heading hierarchy, lists, math and localized source and sets a clean cursor after the answer", () => {
    const editor = setup(paragraph("p"), paragraph("middle"), paragraph("end"));
    editor.setTextCursorPosition("middle", "end");
    const anchor = captureAnswerAnchor(editor, [], true);
    editor.setTextCursorPosition("end", "end");
    const blocks = build("# H1\n\n## H2\n\n1. $x$\n2. Next\n\n$$\ny^2\n$$");
    expect(insertAnswerBlocks(editor, snapshot, blocks, anchor)).toBe(true);
    const doc = editor.document;
    expect(doc.map((b) => b.type)).toEqual([
      "paragraph", "paragraph", "heading", "heading", "numberedListItem", "numberedListItem", "mathBlock", "divider", "paragraph", "paragraph", "paragraph",
    ]);
    expect(doc[2].props).toMatchObject({ level: 1 });
    expect(doc[3].props).toMatchObject({ level: 2 });
    expect(doc[4].content).toMatchObject([{ type: "mathInline", props: { latex: "x" } }]);
    expect(doc[6].props).toMatchObject({ latex: "y^2" });
    expect(doc[8].content).toMatchObject([
      { text: expect.stringContaining("来自对话") }, { type: "link", href: conversationUrl }, { text: expect.stringContaining("2026-12-15") },
    ]);
    expect(editor.getTextCursorPosition().block.id).toBe(doc[9].id);
    expect(doc.at(-1)?.id).toBe("end");
    expect(noteAnswerSource(conversationUrl, origin)).toEqual({ id: "chat123", messageId });
    expect(noteAnswerSource(conversationUrl, "https://other.test")).toBeUndefined();
    expect(noteAnswerSource(conversationUrl.split("?")[0], origin)).toBeUndefined();
  });

  it("uses the last selected root, keeps its descendants and reuses the following empty paragraph", () => {
    const editor = setup(paragraph("a"), { ...paragraph("b"), children: [paragraph("child")] }, paragraph("gap", ""), paragraph("end"));
    const anchor = captureAnswerAnchor(editor, ["child", "b", "a"], false);
    expect(anchor?.id).toBe("b");
    const before = editor.document;
    const blocks = build();
    insertAnswerBlocks(editor, snapshot, blocks, anchor);
    expect(editor.document.map((b) => b.id)).toEqual(["a", "b", ...blocks.map((b) => b.id), "gap", "end"]);
    expect(editor.document.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(editor.getTextCursorPosition().block.id).toBe("gap");
  });

  it("retains selected text across multiple blocks and isolates undo / redo from typing on both sides", () => {
    const editor = setup(paragraph("a"), paragraph("b"), paragraph("c"));
    editor.setTextCursorPosition("a", "end");
    editor.transact((tr) => tr.insertText("!"));
    editor.setSelection("a", "b");
    const before = editor.document;
    const anchor = captureAnswerAnchor(editor, [], true);
    expect(anchor?.id).toBe("b");
    insertAnswerBlocks(editor, snapshot, build("First\nSecond"), anchor);
    const inserted = editor.document;
    expect(inserted.slice(0, 2)).toEqual(before.slice(0, 2));
    expect(inserted.at(-1)).toEqual(before.at(-1));
    expect(undoDepth(editor.prosemirrorState)).toBe(2);
    editor.transact((tr) => tr.insertText("After"));
    expect(undoDepth(editor.prosemirrorState)).toBe(3);
    editor.exec(undo);
    expect(editor.document).toEqual(inserted);
    editor.exec(undo);
    expect(editor.document).toEqual(before);
    editor.exec(redo);
    expect(editor.document).toEqual(inserted);
  });

  it.each(["changed", "removed", "no cursor"])("appends safely if the anchor is %s", (reason) => {
    const editor = setup(paragraph("a"), paragraph("blank", ""), paragraph("tail"));
    editor.setTextCursorPosition("blank", "start");
    const anchor = captureAnswerAnchor(editor, [], reason !== "no cursor");
    if (reason === "changed") editor.updateBlock("blank", { content: "Don't replace me" });
    if (reason === "removed") editor.removeBlocks(["blank"]);
    const before = editor.document;
    const blocks = build();
    insertAnswerBlocks(editor, snapshot, blocks, anchor);
    expect(editor.document.slice(0, before.length)).toEqual(before);
    expect(editor.document[before.length].id).toBe(blocks[0].id);
  });

  it("leaves a single empty paragraph for typing on a blank page", () => {
    const editor = setup(paragraph("empty", ""));
    insertAnswerBlocks(editor, snapshot, build());
    expect(editor.document).toHaveLength(4);
    expect(editor.getTextCursorPosition().block.id).toBe("empty");
    expect(editor.document[0].content).toMatchObject([{ text: "Answer" }]);
  });

  it.each(["bytes", "blocks"])("aborts the entire transaction when combined %s exceed the limit", (limit) => {
    const editor = setup(paragraph("existing", limit === "bytes" ? "a".repeat(MAX_NOTE_BYTES - 500) : "my text"));
    const before = editor.document;
    const blocks = build(limit === "bytes" ? "b".repeat(512) : "b\n".repeat(1998));
    expect(() => insertAnswerBlocks(editor, snapshot, blocks)).toThrow(NoteValidationError);
    expect(editor.document).toEqual(before);
    expect(undoDepth(editor.prosemirrorState)).toBe(0);
  });
});
