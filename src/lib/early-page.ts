// /note-embed?page=<id> を開いた直後、JS の本体が届く前にページ本文の取得を始める小さなスクリプトと、その受け取り口。
// 静的な HTML に埋め込むので、JS のダウンロード・解析と API の往復が並行になる（WebView を作り直した直後の待ち時間を縮める）。
// 失敗（オフライン等）や使われなかった応答は捨て、useNotePages が通常どおり取り直す。

type EarlyPage = { id: string; at: number; response: Promise<Response | null> };
type EarlyWindow = { __nfEarlyPage?: EarlyPage | null };

// この時間を過ぎた応答は古いとみなして使わない（その間にアプリのチャットで編集案を適用した、など）。
const EARLY_PAGE_MAX_AGE_MS = 15_000;

// 古い Android WebView ではアプリの JS 自体を解析できない。静的 HTML の時点で案内を出す。
// ID の形は native-bridge.ts の REVEAL_TARGET と同じ。提案プレビュー（proposal=）はページを開かないので取らない。
export const EARLY_PAGE_SCRIPT = `(function(){try{
if(window.NoteFableNative&&(!window.globalThis||!window.ResizeObserver||!Promise.allSettled||!Array.prototype.at||!window.structuredClone)){
  document.documentElement.setAttribute("data-update-webview","");return;
}
var p=new URLSearchParams(location.search);var id=p.get("page");if(!id||p.get("proposal")||!/^[A-Za-z0-9_-]{1,120}$/.test(id))return;window.__nfEarlyPage={id:id,at:Date.now(),response:fetch("/api/pages/"+id,{cache:"no-store"}).then(function(r){return r},function(){return null})}}catch(e){}})();`;

// 先に始めていた取得を 1 回だけ渡す。別のページ宛て・古い・無いときは null。
export function takeEarlyPage(id: string, target: EarlyWindow | undefined = typeof window === "undefined" ? undefined : (window as unknown as EarlyWindow)): Promise<Response | null> | null {
  const early = target?.__nfEarlyPage;
  if (!target || !early) return null;
  target.__nfEarlyPage = null;
  if (early.id !== id || Date.now() - early.at > EARLY_PAGE_MAX_AGE_MS) return null;
  return early.response;
}
