// ページ内検索（開いているノート・ホワイトボード・スライドの中だけを探す。クライアント専用）。
// 各エディターが自分のページ ID で「探し方」（PageFindProvider）を登録し、上部バーの検索欄（PageFindBar）や
// アプリ（window.notefableEmbed.find）は PageFindSession を通して使う。
// 表記ゆれは横断検索と同じ畳み込み（search-fold.ts）で吸収する。

import { foldSearchText, foldWithMap } from "@/lib/search-fold";
import { expandCollapsedAncestors } from "@/lib/search-reveal";

export type PageFindProvider = {
  // 一致をすべて探して数を返す（目立たせるのもここ）。どこにも動かさない。
  search: (query: string) => number;
  // index 番目（0 から）の一致まで動かして、いまの一致として目立たせる。
  go: (index: number) => void;
  // 検索をやめた：目立たせていたものを消す。
  clear: () => void;
};

const providers = new Map<string, PageFindProvider>();
const listeners = new Set<() => void>();

// エディターが開いたときに登録する。戻り値で外す（同じページの別のエディターに置き換わっていたら触らない）。
export function registerPageFind(pageId: string, provider: PageFindProvider) {
  providers.set(pageId, provider);
  for (const listener of [...listeners]) listener();
  return () => {
    if (providers.get(pageId) !== provider) return;
    providers.delete(pageId);
    provider.clear();
    for (const listener of [...listeners]) listener();
  };
}

export type PageFindState = { query: string; count: number; index: number };

// 1 つのページに対する検索の状態。index は 0 からで、一致が無いときは -1。
export class PageFindSession {
  private state: PageFindState = { query: "", count: 0, index: -1 };
  private readonly off: () => void;

  constructor(private readonly pageId: string, private readonly onChange: (state: PageFindState) => void) {
    // エディターは遅れて読み込まれる（next/dynamic）・作り直される。現れたらいまの語で探し直す。
    const listener = () => { if (this.state.query) this.setQuery(this.state.query); };
    listeners.add(listener);
    this.off = () => listeners.delete(listener);
  }

  get current() { return this.state; }

  private update(state: PageFindState) {
    this.state = state;
    this.onChange(state);
  }

  setQuery(query: string) {
    const provider = providers.get(this.pageId);
    if (!query.trim() || !provider) {
      provider?.clear();
      this.update({ query, count: 0, index: -1 });
      return;
    }
    const count = provider.search(query);
    this.update({ query, count, index: count ? 0 : -1 });
    if (count) provider.go(0);
  }

  // 次（+1）・前（-1）の一致へ。端まで行ったら反対の端へ回る。内容が変わっているかもしれないので、動く前に探し直す。
  step(delta: 1 | -1) {
    const provider = providers.get(this.pageId);
    const { query } = this.state;
    if (!provider || !query.trim()) return;
    const count = provider.search(query);
    if (!count) { this.update({ query, count: 0, index: -1 }); return; }
    const from = Math.min(this.state.index, count - 1);
    const index = from < 0 ? 0 : (from + delta + count) % count;
    this.update({ query, count, index });
    provider.go(index);
  }

  close() {
    this.off();
    providers.get(this.pageId)?.clear();
    this.state = { query: "", count: 0, index: -1 };
  }
}

// 畳み込んだ語が、畳み込んだ文字列に含まれるか（ホワイトボード・スライドの要素単位の一致）。
export function pageFindMatches(text: string, query: string) {
  const folded = foldSearchText(query.trim());
  return folded.length > 0 && foldSearchText(text).includes(folded);
}

// text の中の一致を、元の文字列の位置で返す（重ならない。左から順）。
export function findTextRanges(text: string, query: string): { start: number; end: number }[] {
  const needle = foldSearchText(query.trim());
  if (!needle) return [];
  const map = foldWithMap(text);
  const ranges: { start: number; end: number }[] = [];
  for (let at = map.folded.indexOf(needle); at !== -1; at = map.folded.indexOf(needle, at + needle.length)) {
    const start = map.starts[at];
    const end = map.ends[at + needle.length - 1];
    // 展開された 1 文字（㌔→キロ）の途中から始まる一致は、前の一致と同じ場所を指すことがある。重なる分は捨てる。
    if (!ranges.length || start >= ranges[ranges.length - 1].end) ranges.push({ start, end });
  }
  return ranges;
}

// ---- ノート（DOM の文字を探す） ----
// 文書（ProseMirror）には触れず、CSS Custom Highlight API で色だけ付ける（編集履歴・保存に影響しない）。
// 使えないブラウザー（iOS 17.0〜17.1 の WebView など）では色は付かないが、数と移動は同じように動く。

const HIGHLIGHT_ALL = "page-find";
const HIGHLIGHT_CURRENT = "page-find-current";
// ブロックの本文・表のセルを 1 つの文字列として探す（太字などで分かれた文字をまたぐ一致も拾う）。
const TEXT_GROUP = "td, th, .bn-inline-content";

type HighlightRegistry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
function highlightApi(): { registry: HighlightRegistry; create: (ranges: Range[]) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Constructor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!css?.highlights || !Constructor) return null;
  return { registry: css.highlights, create: (ranges) => new Constructor(...ranges) };
}

function collectRanges(root: HTMLElement, query: string): Range[] {
  const groups = new Map<Element, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !(node as Text).data) continue;
    const group = parent.closest(TEXT_GROUP) ?? parent;
    const list = groups.get(group);
    if (list) list.push(node as Text);
    else groups.set(group, [node as Text]);
  }
  const ranges: Range[] = [];
  for (const nodes of groups.values()) {
    const text = nodes.map((node) => node.data).join("");
    const found = findTextRanges(text, query);
    if (!found.length) continue;
    // 文字列の位置を（文字ノード、その中の位置）に戻す。
    let nodeIndex = 0;
    let nodeStart = 0;
    const locate = (offset: number, end: boolean): [Text, number] => {
      // 終わりの位置がノードの境目なら、前のノードの末尾にする（次のノードの先頭にすると空の範囲が混ざる）。
      while (nodeIndex < nodes.length - 1 && (end ? offset > nodeStart + nodes[nodeIndex].data.length : offset >= nodeStart + nodes[nodeIndex].data.length)) {
        nodeStart += nodes[nodeIndex].data.length;
        nodeIndex += 1;
      }
      return [nodes[nodeIndex], offset - nodeStart];
    };
    for (const { start, end } of found) {
      const range = document.createRange();
      range.setStart(...locate(start, false));
      range.setEnd(...locate(end, true));
      ranges.push(range);
    }
  }
  // グループは文書の順に並ぶとは限らない（入れ子の表など）。画面の順に並べ直す。
  return ranges.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b));
}

function scrollRangeIntoView(range: Range) {
  const element = range.startContainer.parentElement;
  if (!element) return;
  const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const rect = range.getBoundingClientRect();
  // 位置が取れない（表示されていない）ときはブロックごと動かす。
  if (!rect.width && !rect.height) { element.scrollIntoView({ block: "center", inline: "nearest" }); return; }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    if ((overflow !== "auto" && overflow !== "scroll") || parent.scrollHeight <= parent.clientHeight) continue;
    const box = parent.getBoundingClientRect();
    // すでに見えている（上下に少し余裕がある）なら動かさない。
    const margin = Math.min(80, box.height / 4);
    if (rect.top >= box.top + margin && rect.bottom <= box.bottom - margin) return;
    parent.scrollBy({ top: rect.top + rect.height / 2 - (box.top + box.height / 2), behavior: reduced ? "auto" : "smooth" });
    return;
  }
  element.scrollIntoView({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" });
}

// ノートのエディター（root の中）を探す。root はエディターを包む要素（まだ無ければ null）。
export function createDomPageFind(root: () => HTMLElement | null): PageFindProvider {
  let ranges: Range[] = [];
  const paint = (current: Range | null) => {
    const api = highlightApi();
    if (!api) return;
    if (ranges.length) api.registry.set(HIGHLIGHT_ALL, api.create(ranges));
    else api.registry.delete(HIGHLIGHT_ALL);
    if (current) api.registry.set(HIGHLIGHT_CURRENT, api.create([current]));
    else api.registry.delete(HIGHLIGHT_CURRENT);
  };
  return {
    search(query) {
      const element = root();
      ranges = element ? collectRanges(element, query) : [];
      paint(null);
      return ranges.length;
    },
    go(index) {
      const range = ranges[index];
      if (!range) return;
      // 折りたたまれたトグルの中なら開いてから動かす（開くと位置が変わるので、動かすのは次のフレーム）。
      const block = range.startContainer.parentElement?.closest<HTMLElement>(".bn-block-outer");
      if (block) expandCollapsedAncestors(block);
      paint(range);
      requestAnimationFrame(() => { if (ranges[index] === range) scrollRangeIntoView(range); });
    },
    clear() {
      ranges = [];
      paint(null);
    },
  };
}
