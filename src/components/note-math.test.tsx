import { BlockNoteEditor, BlockNoteSchema, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import { history, undo, undoDepth } from "@tiptap/pm/history";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { NOTE_TEXT_BLOCKS, canConvertBlock, targetProps } from "@/lib/note-block-actions";
import { MAX_MATH_LATEX } from "@/lib/note-document";
import { convertBlocks } from "./note-block-selection-ui";
import { createCalloutBlockSpec } from "./note-callout";
import {
  canInsertInlineMath, createMathBlockSpec, isInlineMathOnlySelection, mathInlineSpec,
  revertMathToText, toggleInlineMathSelection, unwrapInlineMathSelection,
} from "./note-math";

const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    heading: createHeadingBlockSpec({ levels: [1, 2, 3], allowToggleHeadings: true }),
    callout: createCalloutBlockSpec(),
    mathBlock: createMathBlockSpec(),
  },
  inlineContentSpecs: { ...defaultInlineContentSpecs, mathInline: mathInlineSpec },
});

function editorWith(...initialContent: (typeof schema.PartialBlock)[]) {
  const editor = BlockNoteEditor.create({ schema, initialContent });
  // Headless BlockNote doesn't mount view plugins. Use the same undo plugin as the editor.
  editor._tiptapEditor.registerPlugin(history());
  return editor;
}

const inline = (latex: string) => ({ type: "mathInline" as const, props: { latex } });
const text = (value: string) => ({ type: "text" as const, text: value, styles: {} });
const colors = { textColor: "red", backgroundColor: "blue" };
const equation = (latex: string) => ({ id: "m", type: "mathBlock" as const, props: { latex, ...colors } });
const paragraph = { id: "p", type: "paragraph" as const, content: "keep" };
const blockSession = (latex: string) => ({ kind: "block" as const, blockId: "m", latex, anchor: null });

describe("equation popover", () => {
  it.each([" x^2 + π ", "", "   "])("restores or removes inline %j at its own position and undoes once", (latex) => {
    const editor = editorWith({ type: "paragraph", content: ["ab", inline("old"), "cd"] });
    const pos = editor.prosemirrorState.selection.from + 2;
    editor.transact((tr) => tr.setNodeMarkup(pos, undefined, { latex }));
    const before = editor.document;
    revertMathToText(editor, { kind: "inline", getPos: () => pos, latex, anchor: null });
    const restored = latex.trim() ? latex : "";
    expect(editor.document[0].content).toEqual([text("ab" + restored + "cd")]);
    expect(editor.prosemirrorState.selection).toMatchObject({ from: pos + restored.length, empty: true });
    expect(editor.exec(undo)).toBe(true);
    expect(editor.document).toEqual(before);
  });

  it("restores block source, children, colors and caret in a single undo step", () => {
    const latex = " a+b\nc+d ";
    const editor = editorWith({ ...equation(latex), children: [paragraph] });
    const before = editor.document;
    revertMathToText(editor, blockSession(latex));
    expect(editor.document[0]).toMatchObject({
      id: "m", type: "paragraph", props: colors, content: [text(latex)], children: before[0].children,
    });
    expect(editor.document[0].props).not.toHaveProperty("latex");
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(latex.length);
    expect(editor.getTextCursorPosition().block.id).toBe("m");
    expect(undoDepth(editor.prosemirrorState)).toBe(1);
    editor.exec(undo);
    expect(editor.document).toEqual(before);
  });

  it("removes an empty equation and puts the caret at the next paragraph", () => {
    const editor = editorWith(equation(" "), paragraph);
    const before = editor.document;
    revertMathToText(editor, blockSession(" "));
    expect(editor.document).toEqual([before[1]]);
    expect(editor.getTextCursorPosition().block.id).toBe("p");
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(0);
    editor.exec(undo);
    expect(editor.document).toEqual(before);
  });

  it("leaves a valid paragraph when removing the last block or a parent equation", () => {
    for (const initial of [[equation("")], [{ ...equation(""), children: [paragraph] }, { type: "paragraph" as const }]]) {
      const editor = editorWith(...initial);
      const before = editor.document;
      revertMathToText(editor, blockSession(""));
      expect(editor.getBlock("m")).toMatchObject({ type: "paragraph", content: [], children: before[0].children });
      expect(editor.prosemirrorState.selection).toBeInstanceOf(TextSelection);
      editor.prosemirrorState.doc.check();
    }
  });

  it("ignores a stale popover after the equation was replaced", () => {
    const editor = editorWith({ ...paragraph, id: "m" });
    const pos = editor.prosemirrorState.selection.from;
    revertMathToText(editor, blockSession(""));
    revertMathToText(editor, { kind: "inline", getPos: () => pos, latex: "wrong", anchor: null });
    expect(undoDepth(editor.prosemirrorState)).toBe(0);
  });
});

describe("inline equation toggle", () => {
  it("unwraps a selected node and restores it with undo", () => {
    const editor = editorWith({ type: "paragraph", content: [inline("a+b")] });
    const pos = editor.prosemirrorState.selection.from;
    editor.transact((tr) => tr.setSelection(NodeSelection.create(tr.doc, pos)));
    expect(canInsertInlineMath(editor)).toBe(true);
    expect(isInlineMathOnlySelection(editor)).toBe(true);
    expect(toggleInlineMathSelection(editor)).toBe(true);
    expect(editor.document[0].content).toEqual([text("a+b")]);
    expect(editor.prosemirrorState.selection).toMatchObject({ from: pos + 3, empty: true });
    editor.exec(undo);
    expect(editor.document[0].content).toEqual([inline("a+b")]);
  });

  it.each(["x", ""])("keeps the formatting toolbar available for a text selection of only %j", (latex) => {
    const editor = editorWith({ type: "paragraph", content: [inline(latex)] });
    const pos = editor.prosemirrorState.selection.from;
    editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, pos, pos + 1)));
    expect(editor.getSelectedText()).not.toBe("");
    expect(toggleInlineMathSelection(editor)).toBe(true);
    expect(editor.document[0].content).toEqual(latex ? [text(latex)] : []);
    expect(editor.prosemirrorState.selection.from).toBe(pos + latex.length);
  });

  it("preserves selected whitespace and surrounding text, removes empty nodes and undoes the whole range", () => {
    const editor = editorWith({ type: "paragraph", content: ["L ", inline("xx"), "  ", inline(" "), inline("y"), " R"] });
    const before = editor.document;
    const start = editor.prosemirrorState.selection.from;
    editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, start + 8, start + 1)));
    expect(isInlineMathOnlySelection(editor)).toBe(true);
    expect(toggleInlineMathSelection(editor)).toBe(true);
    expect(editor.document[0].content).toEqual([text("L xx  y R")]);
    expect(editor.prosemirrorState.selection).toMatchObject({ from: start + 8, empty: true });
    expect(undoDepth(editor.prosemirrorState)).toBe(1);
    editor.exec(undo);
    expect(editor.document).toEqual(before);
  });

  it("allows unwrapping several formulas that together exceed one equation's limit", () => {
    const long = "x".repeat(MAX_MATH_LATEX);
    const editor = editorWith({ type: "paragraph", content: [inline(long), inline("y")] });
    const pos = editor.prosemirrorState.selection.from;
    editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, pos, pos + 2)));
    expect(canInsertInlineMath(editor)).toBe(true);
    expect(toggleInlineMathSelection(editor)).toBe(true);
    expect(editor.document[0].content).toEqual([text(long + "y")]);
    expect(editor.prosemirrorState.selection.from).toBe(pos + long.length + 1);
  });

  it("does not unwrap mixed text, hard breaks, collapsed selections, or read-only documents", () => {
    const editor = editorWith({ type: "paragraph", content: ["L", inline("x"), "\n"] });
    const pos = editor.prosemirrorState.selection.from;
    for (const [from, to] of [[0, 2], [1, 3], [1, 1]]) {
      editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, pos + from, pos + to)));
      expect(isInlineMathOnlySelection(editor)).toBe(false);
      expect(unwrapInlineMathSelection(editor)).toBe(false);
    }
    editor.transact((tr) => tr.setSelection(NodeSelection.create(tr.doc, pos + 1)));
    editor.isEditable = false;
    expect(isInlineMathOnlySelection(editor)).toBe(false);
    expect(toggleInlineMathSelection(editor)).toBe(false);
  });

  it("still converts normal text to inline math", () => {
    const editor = editorWith({ type: "paragraph", content: "abc" });
    const pos = editor.prosemirrorState.selection.from;
    editor.transact((tr) => tr.setSelection(TextSelection.create(tr.doc, pos, pos + 3)));
    expect(toggleInlineMathSelection(editor)).toBe(true);
    expect(editor.document[0].content).toEqual([inline("abc")]);
  });
});

describe("Turn into", () => {
  it.each(NOTE_TEXT_BLOCKS)("converts equations to $key without losing source or children", (target) => {
    const editor = editorWith({ ...equation(" a+b "), children: [paragraph] }, { ...equation(""), id: "empty" }, { type: "divider" });
    const before = editor.document;
    expect(before.map(canConvertBlock)).toEqual([true, true, false]);
    convertBlocks(editor, target, before, true);
    const [block, empty, divider] = editor.document;
    expect(block).toMatchObject({ type: target.type, content: [text(" a+b ")], props: targetProps(target), children: before[0].children });
    expect(block.props).not.toHaveProperty("latex");
    if ("textColor" in block.props) expect(block.props.textColor).toBe(colors.textColor);
    if ("backgroundColor" in block.props) expect(block.props.backgroundColor).toBe(colors.backgroundColor);
    expect(empty).toMatchObject({ type: target.type, content: [] });
    expect(divider).toEqual(before[2]);
    editor.exec(undo);
    expect(editor.document).toEqual(before);
  });
});
