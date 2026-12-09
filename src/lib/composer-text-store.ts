// チャットの入力欄の本文と、入力欄にフォーカスがあるかを、画面の state（React の state）の外に置く入れ物。
// 1 文字打つたびに画面全体（会話・サイドバー・ワークスペース）を描き直さないよう、
// 描き直すのは入れ物を読んでいる部品（入力欄・送信ボタン・空の会話の AI キャラクター）だけにする。
// 読む側は useSyncExternalStore で購読する（composer-input.tsx）。

export type ComposerTextStore = {
  get(): string;
  // 値か、今の値から次の値を作る関数を渡す（useState の setter と同じ形）。
  set(next: string | ((current: string) => string)): void;
  isFocused(): boolean;
  setFocused(focused: boolean): void;
  // 本文かフォーカスが変わったときだけ呼ばれる。
  subscribe(listener: () => void): () => void;
};

export function createComposerTextStore(initial = ""): ComposerTextStore {
  let text = initial;
  let focused = false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    get: () => text,
    set(next) {
      const value = typeof next === "function" ? next(text) : next;
      if (value === text) return;
      text = value;
      notify();
    },
    isFocused: () => focused,
    setFocused(next) {
      if (next === focused) return;
      focused = next;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// 入力欄に送れる本文があるか（空白だけは無いのと同じ）。
export function composerHasDraft(store: Pick<ComposerTextStore, "get">) {
  return store.get().trim().length > 0;
}
