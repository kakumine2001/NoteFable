import { Children, type ReactElement, type ReactNode } from "react";
import { Schema } from "@tiptap/pm/model";
import { AllSelection, EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { CellSelection, tableNodes } from "@tiptap/pm/tables";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NoteFormattingToolbar, NoteFormattingToolbarController } from "./note-editor";
import { readState } from "./note-native-edit-bar";

const state = vi.hoisted(() => ({ ask: vi.fn(), hasAsk: true, useVirtualKeyboard: vi.fn(() => false) }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useContext: () => state.hasAsk ? state.ask : null,
}));
vi.mock("@blocknote/ariakit/style.css", () => ({}));
vi.mock("@blocknote/ariakit", () => ({ BlockNoteView: () => null }));
vi.mock("@blocknote/code-block", () => ({ codeBlockOptions: { supportedLanguages: { text: { name: "Plain Text" } } }, syntaxHighlighter: {} }));
vi.mock("@blocknote/react", async (original) => ({
  ...await original<typeof import("@blocknote/react")>(),
  useBlockNoteEditor: () => editor,
  useComponentsContext: () => ({ FormattingToolbar: { Select: "select" } }),
  useEditorState: ({ selector }: { selector: () => unknown }) => selector(),
  usePortalElement: () => undefined,
  useVirtualKeyboard: () => state.useVirtualKeyboard(),
}));
vi.mock("@/components/i18n-provider", () => ({ useT: () => (key: string) => key }));
vi.mock("@/lib/theme", () => ({ useTheme: vi.fn() }));

const schema = new Schema({ nodes: {
  doc: { content: "block+" },
  paragraph: { group: "block", content: "inline*" },
  text: { group: "inline" },
  mathInline: { group: "inline", inline: true },
  ...Object.fromEntries(["divider", "tableOfContents", "mathBlock", "whiteboard", "image", "file"].map((type) => [type, { group: "block" }])),
  ...tableNodes({ tableGroup: "block", cellContent: "paragraph+", cellAttributes: {} }),
} });
function paragraph(text: string) {
  return schema.node("paragraph", null, text ? schema.text(text) : undefined);
}
function textState(text = "  Hello  ", from = 1, to = text.length + 1) {
  const doc = schema.node("doc", null, paragraph(text));
  return EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });
}
function nodeState(type: string) {
  const inline = type === "mathInline";
  const node = schema.node(type);
  const doc = schema.node("doc", null, inline ? schema.node("paragraph", null, node) : node);
  return EditorState.create({ doc, selection: NodeSelection.create(doc, inline ? 1 : 0) });
}
function cellState(text: string) {
  const cells = [text, "other"].map((value) => schema.node("table_cell", null, paragraph(value)));
  const doc = schema.node("doc", null, schema.node("table", null, schema.node("table_row", null, cells)));
  return EditorState.create({ doc, selection: CellSelection.create(doc, 2 + cells[0].nodeSize, 2) });
}

const editor = {
  isEditable: true,
  prosemirrorState: textState(),
  blocks() {
    return this.prosemirrorState.doc.children.map((node) => ({
      type: node.type.name, content: node.isLeaf ? undefined : node.content,
    }));
  },
  getSelection() {
    const { selection } = this.prosemirrorState;
    if (selection.empty || selection instanceof NodeSelection) return undefined;
    return { blocks: this.blocks() };
  },
  getTextCursorPosition() { return { block: this.blocks()[0] }; },
  getSelectedText() {
    const { doc, selection } = this.prosemirrorState;
    return doc.textBetween(selection.from, selection.to);
  },
  isFocused: () => true,
  getActiveStyles: () => ({}),
  getSelectedLinkUrl: () => undefined,
  canNestBlock: () => false,
  canUnnestBlock: () => false,
};
type Element = ReactElement<{ children?: ReactNode; onClick?: () => void; className?: string }>;
function controls() {
  const toolbar = NoteFormattingToolbar() as Element | null;
  return (toolbar?.props.children ?? []) as Element[];
}
function expectGroups(...groups: string[]) {
  const items = controls();
  expect(items.map((item) => item.props.className === "notes-toolbar-sep" ? "|" : item.key))
    .toEqual(groups.flatMap((name, index) => index ? ["|", name] : [name]));
  return items;
}
const controller = (nativeEditBar = false, hidden = false) => NoteFormattingToolbarController({ nativeEditBar, hidden });
function expectHidden() {
  expect(NoteFormattingToolbar()).toBeNull();
  expect(controller()).toBeNull();
}
beforeEach(() => {
  editor.isEditable = true;
  editor.prosemirrorState = textState();
  state.hasAsk = true;
  state.ask.mockClear();
  state.useVirtualKeyboard.mockClear();
});

describe("note formatting toolbar", () => {
  it.each(["divider", "tableOfContents", "mathBlock", "whiteboard"])("unmounts the popover for %s", (type) => {
    editor.prosemirrorState = nodeState(type);
    expectHidden();
    expect(controller(true)).toBeNull();
    editor.isEditable = false;
    expectHidden();
  });
  it("hides for a range of non-content blocks", () => {
    const doc = schema.node("doc", null, [schema.node("divider"), schema.node("image")]);
    editor.prosemirrorState = EditorState.create({ doc, selection: new AllSelection(doc) });
    expectHidden();
  });
  it("leaves image controls to the shared toolbar on web and embedded editors", () => {
    editor.prosemirrorState = nodeState("image");
    expectHidden();
    expect(controller(true)).toBeNull();
  });
  it.each(["image", "file"])("retains only download when a %s is locked", (type) => {
    editor.isEditable = false;
    editor.prosemirrorState = nodeState(type);
    expect(Children.toArray(controls())).toHaveLength(1);
    expect(controller()).not.toBeNull();
    expect(controller(true)).not.toBeNull();
  });
  it("keeps the original file actions", () => {
    editor.prosemirrorState = nodeState("file");
    expect(controls()).toHaveLength(6);
    expect(controller()).not.toBeNull();
    expect(controller(true)).not.toBeNull();
  });
  it("quotes only normalized selected text", () => {
    const [ask] = expectGroups("ask-ai", "type", "link", "styles", "color");
    ask.props.onClick!();
    expect(state.ask).toHaveBeenCalledWith({ text: "Hello" });
    expect(controller(true)).toBeNull();
  });
  it("ignores non-whitespace outside the selected slice", () => {
    editor.prosemirrorState = textState("a  b", 2, 4);
    expectGroups("type", "link", "styles", "color");
  });
  it("keeps mobile caret formatting without Ask or link", () => {
    editor.prosemirrorState = textState("a", 1, 1);
    expectGroups("type", "styles", "color");
  });
  it.each(["hello", ""])("matches the primary selected cell text %j", (text) => {
    editor.prosemirrorState = cellState(text);
    expectGroups(...(text ? ["ask-ai"] : []), "styles", "color");
    expect(controller(true)).not.toBeNull();
    editor.isEditable = false;
    expect(controller(true)).toBeNull();
  });
  it("keeps inline math formatting without Ask", () => {
    editor.prosemirrorState = nodeState("mathInline");
    const items = expectGroups("type", "link", "styles", "color");
    const styles = Children.toArray(items[4].props.children) as Element[];
    expect((styles.at(-1)?.type as { name: string }).name).toBe("InlineMathToolbarButton");
  });
  it("shows only Ask in locked notes and hides when unavailable", () => {
    editor.isEditable = false;
    expect(controller()).not.toBeNull();
    expectGroups("ask-ai")[0].props.onClick!();
    expect(state.ask).toHaveBeenCalledWith({ text: "Hello" });
    state.hasAsk = false;
    expectHidden();
  });
  it("keeps useVirtualKeyboard subscribed while hiding the controller for dividers, touch media, and native edit bars", () => {
    editor.prosemirrorState = nodeState("divider");
    expect(controller()).toBeNull();
    editor.prosemirrorState = textState();
    expect(controller(false, true)).toBeNull();
    expect(controller(true)).toBeNull();
    expect(state.useVirtualKeyboard).toHaveBeenCalledTimes(3);
  });
});

describe("native edit bar selection context", () => {
  it.each([["divider", "caret"], ["mathBlock", "caret"], ["mathInline", "caret"], ["image", "media"], ["paragraph", "text"]])("%s uses %s", (type, context) => {
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("HTMLElement", class {});
    try {
      if (type !== "paragraph") editor.prosemirrorState = nodeState(type);
      expect(readState(editor as unknown as Parameters<typeof readState>[0], true, []).context).toBe(context);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
