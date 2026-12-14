"use client";

import { useLayoutEffect, useMemo, useReducer } from "react";

// 題名の入力中、ページ一覧（useNotePages の pages）より先に進んでいる題名。
// 入力のたびに一覧を書き直すと、一覧を持つ画面全体（両側のサイドバー・チャット・上部バー・エディター列）が 1 文字ごとに描き直される。
// 一覧の行と違うのが題名だけのあいだは一覧を書かずにここへ置き、題名を出す部品（サイドバーの行・メンション・ページ選択の項目など）
// だけがページ ID ごとに購読して描き直す。保存の応答などで一覧が追いつけば useNotePages が消す。
// ページ ID は利用者をまたいで一意なので、画面（/app・/note-embed）の useNotePages が共有してよい。
export type LivePageTitles = ReadonlyMap<string, string>;

// 変わるたびに作り直す（同じ参照の間は中身も同じ）。
let snapshot: LivePageTitles = new Map();
const listeners = new Map<string, Set<() => void>>();

// その瞬間の題名の表。描画中に読むと、その描画の間は変わらない値として使える（一覧に重ねた配列のメモ化の鍵にもなる）。
export function livePageTitlesSnapshot(): LivePageTitles {
  return snapshot;
}

// 一覧より先に進んでいる題名（無ければ undefined）。イベントハンドラなどで、その瞬間の値を読むために使う。
export function readLivePageTitle(id: string): string | undefined {
  return snapshot.get(id);
}

// 題名を置く（null で消す）。値が変わらなければ何もせず false を返す。購読している部品へは、呼んだ文脈の優先度のまま知らせる。
export function setLivePageTitle(id: string, title: string | null): boolean {
  const current = snapshot.get(id);
  if (title === null ? current === undefined : current === title) return false;
  const next = new Map(snapshot);
  if (title === null) next.delete(id);
  else next.set(id, title);
  snapshot = next;
  const set = listeners.get(id);
  if (set) for (const listener of [...set]) if (set.has(listener)) listener();
  return true;
}

// 一覧の各行に、先に進んでいる題名を重ねる。重ねる行が無ければ同じ配列を返す（変わった行だけ新しいオブジェクト）。
export function withLivePageTitles<T extends { id: string; title: string }>(pages: T[], titles: LivePageTitles = snapshot): T[] {
  if (!titles.size) return pages;
  let next: T[] | null = null;
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index];
    const title = titles.get(page.id);
    if (title === undefined || title === page.title) continue;
    next ??= pages.slice();
    next[index] = { ...page, title };
  }
  return next ?? pages;
}

// 一覧に、この描画の時点で先に進んでいる題名を重ねる（題名の入力そのものでは描き直さない。描き直すたびに追いつく）。
// 一覧の中身か題名の表が変わったときだけ新しい配列になる。
export function useLivePageList<T extends { id: string; title: string }>(pages: T[]): T[] {
  const titles = snapshot;
  return useMemo(() => withLivePageTitles(pages, titles), [pages, titles]);
}

// そのページの先に進んでいる題名を購読する。変わったときだけ呼んだ部品を描き直す。
// 描き直しは普通の state 更新で、題名が変わった文脈の優先度のまま起きる（use-note-queue.ts と同じ理由で useSyncExternalStore は使わない）。
export function useLivePageTitle(id: string | null | undefined): string | undefined {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const value = id ? snapshot.get(id) : undefined;
  useLayoutEffect(() => {
    if (!id) return;
    const check = () => { if (snapshot.get(id) !== value) rerender(); };
    let set = listeners.get(id);
    if (!set) listeners.set(id, set = new Set());
    const own = set;
    own.add(check);
    // 描画してから購読するまでの間に変わっていても取りこぼさない。
    check();
    return () => {
      own.delete(check);
      if (!own.size && listeners.get(id) === own) listeners.delete(id);
    };
  }, [id, value]);
  return value;
}

// 一覧の 1 件に、先に進んでいる題名を重ねて購読する（題名が変わっても、呼んだ部品だけが描き直される）。
// 違わなければ渡したオブジェクトをそのまま返す。
export function useLivePage<T extends { id: string; title: string }>(page: T): T;
export function useLivePage<T extends { id: string; title: string }>(page: T | undefined): T | undefined;
export function useLivePage<T extends { id: string; title: string }>(page: T | undefined): T | undefined {
  const title = useLivePageTitle(page?.id);
  return useMemo(() => (page && title !== undefined && title !== page.title ? { ...page, title } : page), [page, title]);
}
