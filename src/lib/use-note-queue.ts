"use client";

import { useLayoutEffect, useReducer, useRef } from "react";
import type { NoteQueueHandle, NoteQueueSnapshot } from "@/lib/note-save-queue";
import type { NoteContent } from "@/types/notes";

const identity = (snapshot: NoteQueueSnapshot) => snapshot;

// 保存キューを購読し、選んだ値が変わったときだけ呼んだ部品を描き直させる。
// 値は描画のたびに、その時点のキューの不変スナップショット（変わらない間は同じ参照）から選ぶ。
// 描き直しは普通の state 更新で、キューが変わった文脈の優先度のまま起きる（以前 useNotePages の refresh が画面全体を
// 描き直していたのと同じ時点）。useSyncExternalStore は変化をいつも同期の優先度で描き、同じルートで待っている別の更新まで
// 前倒しで描くため、描く時点と effect の順序（/note-embed がアプリへ送る flushed と saveState の順など）が変わってしまう。
function useQueueValue<T>(queue: NoteQueueHandle | undefined, select: (snapshot: NoteQueueSnapshot) => T): T | undefined {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const value = queue ? select(queue.readCurrent()) : undefined;
  const selectRef = useRef(select);
  useLayoutEffect(() => { selectRef.current = select; });
  useLayoutEffect(() => {
    if (!queue) return;
    const check = () => { if (!Object.is(selectRef.current(queue.readCurrent()), value)) rerender(); };
    const unsubscribe = queue.subscribe(check);
    // 描画してから購読するまでの間（同じコミットの先の effect など）に変わっていても取りこぼさない。
    check();
    return unsubscribe;
  }, [queue, value]);
  return value;
}

// 保存キュー全体の不変スナップショットを購読する。キューが無いときは undefined。
export function useNoteQueueSnapshot(queue: NoteQueueHandle): NoteQueueSnapshot;
export function useNoteQueueSnapshot(queue: NoteQueueHandle | undefined): NoteQueueSnapshot | undefined;
export function useNoteQueueSnapshot(queue: NoteQueueHandle | undefined): NoteQueueSnapshot | undefined {
  return useQueueValue(queue, identity);
}

// 保存キューから 1 つの値（プリミティブ、または内容が変わらない限り参照が安定な値）を選んで購読する。
// 選んだ値が Object.is で等しい間は再描画しない。selector は毎回新しいオブジェクトや配列を返してはならない。
export function useNoteQueueSelector<T>(queue: NoteQueueHandle, selector: (snapshot: NoteQueueSnapshot) => T): T;
export function useNoteQueueSelector<T>(queue: NoteQueueHandle | undefined, selector: (snapshot: NoteQueueSnapshot) => T): T | undefined;
export function useNoteQueueSelector<T>(
  queue: NoteQueueHandle | undefined,
  selector: (snapshot: NoteQueueSnapshot) => T,
): T | undefined {
  return useQueueValue(queue, selector);
}

const lockedOf = (snapshot: NoteQueueSnapshot) => Boolean(snapshot.page.locked);

// ページのロック。一覧の行があればその値（lockedOverride）を使い、無いとき（/note-embed など）だけキューのページを購読する。
export function useNoteQueueLocked(queue: NoteQueueHandle | undefined, lockedOverride: boolean | undefined): boolean {
  const queueLocked = useQueueValue(lockedOverride === undefined ? queue : undefined, lockedOf);
  return lockedOverride ?? queueLocked ?? false;
}

// その瞬間の内容の 1 項目だけを変える。同じ値なら編集にしない（要らない保存を走らせない）。
export function editQueueField<K extends keyof NoteContent>(queue: Pick<NoteQueueHandle, "readCurrent" | "edit">, key: K, value: NoteContent[K]) {
  const current = queue.readCurrent().content;
  if (current[key] !== value) queue.edit({ ...current, [key]: value });
}
