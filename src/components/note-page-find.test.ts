import { Schema } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { EditorView } from "@tiptap/pm/view";
import { history, undoDepth } from "@tiptap/pm/history";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import { PageFindSession, registerPageFind } from "@/lib/page-find";
import { createNotePageFind, notePageFindExtension } from "./note-page-find";

afterEach(() => vi.unstubAllGlobals());

it("decorates the current checklist match after a late mount, without editing or selecting text", () => {
  const { window, document } = parseHTML("<!doctype html><html><body></body></html>");
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("innerHeight", 800);
  vi.stubGlobal("Node", window.Node);
  vi.stubGlobal("NodeFilter", { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 });
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("getComputedStyle", () => ({ whiteSpace: "pre-wrap" }));
  // linkedom は Range の端点を記録しない。
  document.createRange = () => ({
    setStart(node: Node, offset: number) { Object.assign(this, { startContainer: node, startOffset: offset }); },
    setEnd(node: Node, offset: number) { Object.assign(this, { endContainer: node, endOffset: offset }); },
  } as Range);

  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "text*", toDOM: () => ["p", { class: "bn-inline-content" }, 0] },
      checkListItem: { group: "block", content: "text*", toDOM: () => ["div", { "data-content-type": "checkListItem" },
        ["div", { contenteditable: "false" }, ["input", { type: "checkbox" }]], ["p", { class: "bn-inline-content" }, 0]] },
      text: {},
    },
    marks: { bold: { toDOM: () => ["strong", 0] } },
  });
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, schema.text("雨天改去書店。")),
    schema.node("checkListItem", null, [schema.text("确认書"), schema.text("店", [schema.mark("bold")]), schema.text("営業時間 👩🏾‍💻")]),
  ]);
  const session = new PageFindSession("note", () => {});
  session.setQuery("書店");
  const plugins = notePageFindExtension()({ editor: {} as never }).prosemirrorPlugins;
  const state = EditorState.create({ doc, plugins: [...plugins, history()] });
  const view = new EditorView(document.body, { state });
  const off = registerPageFind("note", createNotePageFind(view));
  const active = () => Array.from(view.dom.querySelectorAll(".note-find-current"), (node) => node.textContent).join("");
  try {
    expect(session.current).toEqual({ query: "書店", index: 0, count: 2 });
    expect(active()).toBe("書店");
    session.step(1);
    expect(active()).toBe("書店");
    expect(view.dom.querySelector('[data-content-type="checkListItem"] .note-find-current')).not.toBeNull();
    session.setQuery("営業時間");
    expect(active()).toBe("営業時間");
    session.setQuery("👩");
    expect(active()).toBe("👩🏾‍💻");
    session.setQuery("不存在");
    expect(active()).toBe("");
    session.setQuery("書店");
    session.close();
    expect(view.dom.querySelector(".note-find-match,.note-find-current")).toBeNull();
    expect(view.state.doc).toBe(doc);
    expect(view.state.selection.eq(state.selection)).toBe(true);
    expect(undoDepth(view.state)).toBe(0);
  } finally {
    off();
    view.destroy();
  }
});
