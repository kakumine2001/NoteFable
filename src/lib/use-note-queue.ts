"use client";

import { useSyncExternalStore } from "react";
import type { NoteQueueHandle, NoteQueueSnapshot } from "@/lib/note-save-queue";

const noopSubscribe = () => () => {};
const getUndefined = () => undefined;

// 保存キュー全体の不変スナップショットを購読する。キューが無いときは undefined。
export function useNoteQueueSnapshot(queue: NoteQueueHandle): NoteQueueSnapshot;
export function useNoteQueueSnapshot(queue: NoteQueueHandle | undefined): NoteQueueSnapshot | undefined;
export function useNoteQueueSnapshot(queue: NoteQueueHandle | undefined): NoteQueueSnapshot | undefined {
  return useSyncExternalStore(
    queue ? queue.subscribe : noopSubscribe,
    queue ? queue.readCurrent : getUndefined,
    queue ? queue.readCurrent : getUndefined,
  );
}

// 保存キューから 1 つの値（プリミティブ、または内容が変わらない限り参照が安定な値）を選んで購読する。
// 選んだ値が Object.is で等しい間は再描画しない。selector は毎回新しいオブジェクトや配列を返してはならない。
export function useNoteQueueSelector<T>(queue: NoteQueueHandle, selector: (snapshot: NoteQueueSnapshot) => T): T;
export function useNoteQueueSelector<T>(queue: NoteQueueHandle | undefined, selector: (snapshot: NoteQueueSnapshot) => T): T | undefined;
export function useNoteQueueSelector<T>(
  queue: NoteQueueHandle | undefined,
  selector: (snapshot: NoteQueueSnapshot) => T,
): T | undefined {
  return useSyncExternalStore(
    queue ? queue.subscribe : noopSubscribe,
    () => (queue ? selector(queue.readCurrent()) : undefined),
    () => (queue ? selector(queue.readCurrent()) : undefined),
  );
}
