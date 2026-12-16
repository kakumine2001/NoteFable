import { createExtension } from "@blocknote/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

// The localized source ends with a linked title, then “ · YYYY-MM-DD” and
// optionally a truncation notice. Isolate just the date in the view so the
// title and notice can wrap, without adding bidi controls to saved text.
function sourceDates(doc: Node) {
  const dates: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    if (node.type.name !== "paragraph" || node.childCount < 2) return false;
    const title = node.child(node.childCount - 2);
    const tail = node.lastChild;
    if (!tail?.text || !title.marks.some((mark) => mark.type.name === "link")
      || !tail.marks.some((mark) => mark.type.name === "textColor" && mark.attrs.stringValue === "gray")) return false;
    const match = / · (\d{4}-\d{2}-\d{2})(?= · |$)/.exec(tail.text);
    if (match) {
      const from = pos + 1 + node.content.size - tail.nodeSize + match.index + " · ".length;
      dates.push(Decoration.inline(from, from + match[1].length, { class: "notes-source-date", dir: "ltr" }));
    }
    return false;
  });
  return DecorationSet.create(doc, dates);
}

export const noteSourceDates = createExtension({
  key: "note-source-dates",
  prosemirrorPlugins: [new Plugin<DecorationSet>({
    state: {
      init: (_, state) => sourceDates(state.doc),
      apply: (tr, previous) => tr.docChanged ? sourceDates(tr.doc) : previous,
    },
    props: { decorations(state) { return this.getState(state); } },
  })],
});
