"use client";

import { useLayoutEffect, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { composerHasDraft, type ComposerTextStore } from "@/lib/composer-text-store";

const emptyText = () => "";
const noDraft = () => false;

// 入力欄の本文を読む。本文が変わるたびに、これを使う部品だけが描き直される。
export function useComposerText(store: ComposerTextStore) {
  return useSyncExternalStore(store.subscribe, store.get, emptyText);
}

// 送れる本文があるか・入力欄にフォーカスがあるか。どちらかが変わったときだけ描き直される（1 文字ごとではない）。
export function useComposerDraftState(store: ComposerTextStore) {
  const hasDraft = useSyncExternalStore(store.subscribe, () => composerHasDraft(store), noDraft);
  const focused = useSyncExternalStore(store.subscribe, store.isFocused, noDraft);
  return { hasDraft, focused };
}

// 入力欄の状態で変わる部分（送信ボタン・空の会話の表示）だけを描く。要素は足さず、children の返したものをそのまま描く。
export function ComposerDraft({ store, children }: { store: ComposerTextStore; children: (state: { hasDraft: boolean; focused: boolean }) => ReactNode }) {
  return children(useComposerDraftState(store));
}

// 入れ物の本文を値に持つ入力欄。打った文字は onChange（呼び出し側が store.set する）で入れ物へ入る。
// onLayout は本文が変わった直後（画面に出る前）に呼ばれる。入力欄の高さを本文に合わせるのに使う。
export function ComposerTextarea({ store, onLayout, ...props }: Omit<ComponentProps<"textarea">, "value" | "defaultValue"> & {
  store: ComposerTextStore;
  onLayout?: () => void;
}) {
  const value = useComposerText(store);
  useLayoutEffect(() => {
    onLayout?.();
  }, [value, onLayout]);
  return <textarea {...props} value={value} />;
}
