// 検索の小窓を開く Ctrl/Cmd+K の判定（ワークスペースを開いた時点から受け付けるので常駐。小窓の本体は search-dialog.tsx で遅延読み込み）。

// BlockNote のエディター（と、その上に出る小窓）の中かどうか。ProseMirror は contenteditable なので isContentEditable でも拾える。
function inEditor(target: EventTarget | null) {
  const element = target as Partial<HTMLElement> | null;
  if (!element) return false;
  return element.isContentEditable === true || (typeof element.closest === "function" && !!element.closest(".bn-container, .bn-editor, .ProseMirror, [contenteditable='true'], [contenteditable='']"));
}

type ShortcutEvent = Pick<globalThis.KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "defaultPrevented"> & { isComposing?: boolean; target: EventTarget | null };

// Ctrl/Cmd+K で検索を開くか。エディターの中では開かない（BlockNote は Ctrl/Cmd+K をリンクの挿入に使い、ここで奪うとリンクが付けられなくなる）。
// 普通の入力欄（チャットの入力欄やタイトル）では開く。
export function isSearchShortcut(event: ShortcutEvent) {
  if (event.defaultPrevented || event.repeat || event.isComposing) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return false;
  return !inEditor(event.target);
}
