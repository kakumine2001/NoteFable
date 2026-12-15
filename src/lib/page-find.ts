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
  // index 番目をいまの一致として目立たせるだけ（動かさない。ただし直前の go の移動が中身の差し替えでまだ済んでいなければ、その移動だけ終える）。
  // 無い探し方では refresh で目立たせ直さない。
  mark?: (index: number) => void;
  // 検索をやめた：目立たせていたものを消す。
  clear: () => void;
};

const providers = new Map<string, PageFindProvider>();
// ページ ID ごとの通知先。探し方が現れた・外れたときは、その ID の検索だけ探し直す
// （分割表示で右のページが読み込まれても、左の聊天の検索は位置を保つ）。
const listeners = new Map<string, Set<() => void>>();

function notify(pageId: string) {
  const set = listeners.get(pageId);
  if (set) for (const listener of [...set]) listener();
}

// エディターが開いたときに登録する。戻り値で外す（同じページの別のエディターに置き換わっていたら触らない）。
export function registerPageFind(pageId: string, provider: PageFindProvider) {
  providers.set(pageId, provider);
  notify(pageId);
  return () => {
    if (providers.get(pageId) !== provider) return;
    providers.delete(pageId);
    provider.clear();
    notify(pageId);
  };
}

// スライドで、いまの一致の要素に付けるクラス（見た目は globals.css）。
export const PAGE_FIND_ELEMENT_CLASS = "page-find-current-element";

export type PageFindState = { query: string; count: number; index: number };

// 語を打ってからこの間に（0 件のあと）一致が現れたら、その一致へ動かす。結果を待っている間に古い発言・遅延描画が揃った場合。
// それより後に現れた一致（回答の生成・作り直しで増えた）は数と強調だけ（読んでいる場所を奪わない。iOS・Android と同じ）。
export const PAGE_FIND_REVEAL_AFTER_QUERY_MS = 2000;

// 1 つのページに対する検索の状態。index は 0 からで、一致が無いときは -1。
export class PageFindSession {
  private state: PageFindState = { query: "", count: 0, index: -1 };
  private queryAt = 0;
  private readonly off: () => void;

  constructor(private readonly pageId: string, private readonly onChange: (state: PageFindState) => void) {
    // エディターは遅れて読み込まれる（next/dynamic）・作り直される。現れたらいまの語で探し直す。
    const listener = () => { if (this.state.query) this.setQuery(this.state.query); };
    const set = listeners.get(pageId) ?? new Set<() => void>();
    set.add(listener);
    listeners.set(pageId, set);
    this.off = () => {
      set.delete(listener);
      if (!set.size && listeners.get(pageId) === set) listeners.delete(pageId);
    };
  }

  get current() { return this.state; }

  private update(state: PageFindState) {
    this.state = state;
    this.onChange(state);
  }

  setQuery(query: string) {
    this.queryAt = Date.now();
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

  // 中身が変わった（聊天に回答が届いた、古い発言や Markdown の遅延描画が揃った、など）：同じ語で数え直す。
  // すでに一致が見えていれば番号を保って画面は動かさない（強調だけ塗り直す）。
  // 0 件から見つかったときは、語を打ってすぐ（PAGE_FIND_REVEAL_AFTER_QUERY_MS 以内）なら最初の一致へ動かし、それ以降は強調だけ。
  refresh() {
    const provider = providers.get(this.pageId);
    const { query } = this.state;
    if (!provider || !query.trim()) return;
    const hadMatch = this.state.count > 0 && this.state.index >= 0;
    const count = provider.search(query);
    const index = count ? Math.min(Math.max(this.state.index, 0), count - 1) : -1;
    this.update({ query, count, index });
    if (index < 0) return;
    if (!hadMatch && Date.now() - this.queryAt <= PAGE_FIND_REVEAL_AFTER_QUERY_MS) provider.go(index);
    else provider.mark?.(index);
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
// ブロックの本文・表のセルを 1 つの文字列として探す（太字などで分かれた文字をまたぐ一致も拾う）。この外の文字（ボタンの表示など）は本文ではない。
const TEXT_GROUP = "td, th, .bn-inline-content";
// 本文の中にあっても探さないもの：コードブロックの言語の選択肢、ボタン、数式（KaTeX は見えない MathML と LaTeX の原文も持つ）。
const NOT_CONTENT = "select, button, .katex";
// 一致はここまで（1 文字の語を大きいノートで探しても、生きている Range を持ちすぎて編集が重くならないように）。
const MAX_MATCHES = 5000;

// DOM の文字を探すときの決まり。ノート（既定）と聊天（chat-find.ts）で違う。
export type DomFindOptions = {
  // 1 つの文字列として読むまとまり（closest で探す）。この外の文字は探さない。
  group?: string;
  // 中を探さない要素（子ごと飛ばす）。
  exclude?: string;
  // CSS Custom Highlight の名前（全部の一致・いまの一致）。同時に開く別の検索欄とは別の名前にする。
  highlightAll?: string;
  highlightCurrent?: string;
};

type HighlightSet = { add: (range: Range) => unknown };
type HighlightRegistry = { set: (name: string, value: unknown) => void; delete: (name: string) => void };
function highlightApi(): { registry: HighlightRegistry; create: (ranges: Range[]) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Constructor = (globalThis as { Highlight?: new () => HighlightSet }).Highlight;
  if (!css?.highlights || !Constructor) return null;
  // 引数に広げず 1 つずつ足す（一致が多いと、引数の数の上限を超えて例外になる）。
  return { registry: css.highlights, create: (ranges) => { const set = new Constructor(); for (const range of ranges) set.add(range); return set; } };
}

// 続けて 1 つの文字列として読める文字ノードのまとまりに分ける。
// 本文のまとまり（TEXT_GROUP）が変わる、改行（<br>）をまたぐ、編集できない部品（メンションなど）に出入りする、で区切る。
function collectSegments(root: HTMLElement, groupSelector: string, excludeSelector: string): Text[][] {
  const segments: Text[][] = [];
  let group: Element | null = null;
  let atom: Element | null = null;
  let cut = true;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.ELEMENT_NODE && (node as Element).matches(excludeSelector)) {
        // 数式などの両側をつなぐと、一致範囲が飛ばした要素まで含んでしまう。
        cut = true;
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).matches('br, img, [contenteditable="false"]')) cut = true;
      continue;
    }
    const text = node as Text;
    const parent = text.parentElement;
    const nextGroup = parent?.closest(groupSelector) ?? null;
    if (!parent || !nextGroup || !text.data) continue;
    const nextAtom = parent.closest('[contenteditable="false"]');
    if (cut || nextGroup !== group || nextAtom !== atom) segments.push([]);
    segments[segments.length - 1].push(text);
    group = nextGroup;
    atom = nextAtom;
    cut = false;
  }
  return segments;
}

function collectRanges(root: HTMLElement, query: string, groupSelector = TEXT_GROUP, excludeSelector = NOT_CONTENT): Range[] {
  const ranges: Range[] = [];
  for (const nodes of collectSegments(root, groupSelector, excludeSelector)) {
    if (ranges.length >= MAX_MATCHES) break;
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
    for (const { start, end } of found.slice(0, MAX_MATCHES - ranges.length)) {
      const range = document.createRange();
      range.setStart(...locate(start, false));
      range.setEnd(...locate(end, true));
      ranges.push(range);
    }
  }
  return ranges;
}

// range が見えるところまで、いちばん近いスクロールできる親を動かす（縦・横それぞれ）。動かしたら true。
function scrollAxis(element: HTMLElement, rect: DOMRect, axis: "x" | "y", behavior: ScrollBehavior) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const overflow = axis === "y" ? style.overflowY : style.overflowX;
    const scrollable = axis === "y" ? parent.scrollHeight > parent.clientHeight : parent.scrollWidth > parent.clientWidth;
    if ((overflow !== "auto" && overflow !== "scroll") || !scrollable) continue;
    const box = parent.getBoundingClientRect();
    const [start, end, boxStart, boxSize] = axis === "y" ? [rect.top, rect.bottom, box.top, box.height] : [rect.left, rect.right, box.left, box.width];
    // すでに見えている（端から少し余裕がある）なら動かさない。
    const margin = Math.min(axis === "y" ? 80 : 24, boxSize / 4);
    if (start >= boxStart + margin && end <= boxStart + boxSize - margin) return true;
    const delta = (start + end) / 2 - (boxStart + boxSize / 2);
    parent.scrollBy(axis === "y" ? { top: delta, behavior } : { left: delta, behavior });
    return true;
  }
  return false;
}

function scrollRangeIntoView(range: Range) {
  const element = range.startContainer.parentElement;
  if (!element) return;
  const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const behavior: ScrollBehavior = reduced ? "auto" : "smooth";
  const rect = range.getBoundingClientRect();
  // 位置が取れない（表示されていない）ときはブロックごと動かす。
  if (!rect.width && !rect.height) { element.scrollIntoView({ block: "center", inline: "nearest" }); return; }
  // 横に長い表・コードの行の中なら、横にも動かす。
  scrollAxis(element, rect, "x", behavior);
  if (!scrollAxis(element, rect, "y", behavior)) element.scrollIntoView({ block: "center", inline: "nearest", behavior });
}

// go の移動が済まなかったときに、後の数え直しで終えてよい間。
const PENDING_SCROLL_MS = 1500;

// ノートのエディター（root の中）を探す。root はエディターを包む要素（まだ無ければ null）。
// options で探すまとまり・飛ばす要素・色の名前を替えると、聊天の一覧（chat-find.ts）も同じやり方で探せる。
export function createDomPageFind(root: () => HTMLElement | null, options: DomFindOptions = {}): PageFindProvider {
  const all = options.highlightAll ?? HIGHLIGHT_ALL;
  const currentName = options.highlightCurrent ?? HIGHLIGHT_CURRENT;
  let ranges: Range[] = [];
  let pendingScrollIndex: number | null = null;
  // go の移動が中身の差し替えで次のフレームに済まなかったとき、直後の数え直し（mark）で終える。この時刻を過ぎたら諦める
  // （利用者がもう別の場所を読んでいるかもしれないので、後から奪わない）。
  let pendingScrollUntil = 0;
  let scrollGeneration = 0;
  const paint = (current: Range | null) => {
    const api = highlightApi();
    if (!api) return;
    if (ranges.length) api.registry.set(all, api.create(ranges));
    else api.registry.delete(all);
    if (current) api.registry.set(currentName, api.create([current]));
    else api.registry.delete(currentName);
  };
  return {
    search(query) {
      const element = root();
      ranges = element ? collectRanges(element, query, options.group ?? TEXT_GROUP, options.exclude ?? NOT_CONTENT) : [];
      if (!ranges.length) pendingScrollIndex = null;
      paint(null);
      return ranges.length;
    },
    mark(index) {
      const range = ranges[index] ?? null;
      paint(range);
      if (pendingScrollIndex !== null && Date.now() > pendingScrollUntil) pendingScrollIndex = null;
      if (pendingScrollIndex !== null) {
        pendingScrollIndex = index;
        if (range?.startContainer.isConnected) {
          pendingScrollIndex = null;
          scrollRangeIntoView(range);
        }
      }
    },
    go(index) {
      const range = ranges[index];
      if (!range) return;
      // 折りたたまれたトグルの中なら開いてから動かす（開くと位置が変わるので、動かすのは次のフレーム）。
      const block = range.startContainer.parentElement?.closest<HTMLElement>(".bn-block-outer");
      if (block) expandCollapsedAncestors(block);
      paint(range);
      pendingScrollIndex = index;
      pendingScrollUntil = Date.now() + PENDING_SCROLL_MS;
      const generation = ++scrollGeneration;
      requestAnimationFrame(() => {
        if (scrollGeneration !== generation || pendingScrollIndex === null) return;
        const target = ranges[pendingScrollIndex];
        if (!target) { pendingScrollIndex = null; return; }
        // 遅延 Markdown などで対象ノードが差し替わり、まだ refresh 前なら pendingScrollIndex を残して直後の mark で動かす。
        if (!target.startContainer.isConnected) return;
        pendingScrollIndex = null;
        scrollRangeIntoView(target);
      });
    },
    clear() {
      ranges = [];
      pendingScrollIndex = null;
      scrollGeneration += 1;
      paint(null);
    },
  };
}
