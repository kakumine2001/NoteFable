import { createExtension } from "@blocknote/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { collectRanges, scrollRangeIntoView, type PageFindProvider } from "@/lib/page-find";
import { expandCollapsedAncestors } from "@/lib/search-reveal";

// Chromium ではチェックボックス以降の文字に CSS.highlights が登録されても色が描画されないことがある。
// エディター自身に描かせる。文書・選択・履歴には触れず、再描画や編集中も文書の位置に追従する。
const key = new PluginKey<DecorationSet>("note-page-find");
export const notePageFindExtension = createExtension(() => ({
  key: "note-page-find",
  prosemirrorPlugins: [new Plugin<DecorationSet>({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply: (tr, previous) => tr.getMeta(key) ?? previous.map(tr.mapping, tr.doc),
    },
    props: { decorations: (state) => key.getState(state) },
  })],
}));

export function createNotePageFind(view: EditorView): PageFindProvider {
  let matches: { from: number; to: number }[] = [];
  let frame = 0;
  function paint(index: number) {
    cancelAnimationFrame(frame);
    if (view.isDestroyed || (!matches.length && key.getState(view.state) === DecorationSet.empty)) return;
    const decorations = matches.map(({ from, to }, i) =>
      Decoration.inline(from, to, { class: i === index ? "note-find-current" : "note-find-match" }));
    view.dispatch(view.state.tr.setMeta(key, DecorationSet.create(view.state.doc, decorations)).setMeta("addToHistory", false));
  }
  function current() {
    return view.dom.querySelector<HTMLElement>(".note-find-current");
  }
  return {
    search(query) {
      // 装飾を付けると文字ノードが分かれるので、表示する前に一致を文書の位置に直す。
      matches = collectRanges(view.dom, query).map((range) => ({
        from: view.posAtDOM(range.startContainer, range.startOffset, -1),
        to: view.posAtDOM(range.endContainer, range.endOffset, 1),
      }));
      if (!matches.length) paint(-1);
      return matches.length;
    },
    mark: paint,
    go(index) {
      paint(index);
      const block = current()?.closest<HTMLElement>(".bn-block-outer");
      if (block) expandCollapsedAncestors(block);
      frame = requestAnimationFrame(() => {
        const target = !view.isDestroyed && current();
        if (!target) return;
        const range = document.createRange();
        range.selectNodeContents(target);
        scrollRangeIntoView(range);
      });
    },
    clear() {
      matches = [];
      paint(-1);
    },
  };
}
