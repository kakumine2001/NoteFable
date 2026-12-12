// サーバーのルートレイアウトから読むので "use client" を付けない（クライアント用モジュールの値はサーバーでは参照になり、文字列として使えない）。
//
// 最初の画面に要らないコード（アップロード、AI・履歴のダイアログ、回答のエクスポート、KaTeX・コードの色付け、ページの編集器、言語辞書など）は
// 使うときにチャンクとしてダウンロードする。そのダウンロードが一度失敗すると、Turbopack のクライアント実行時はチャンクごとの読み込み状態
// （src / href 属性の文字列をキーにした非公開の Map）に拒否済みの Promise を残し、同じページの中では二度と取りに行かない。
// そこでこのスクリプトを全ページの <head> に埋め込み（src/app/layout.tsx）、失敗したチャンクの <script> / <link rel="stylesheet"> の
// error を window の捕捉段階で止め（実行時にもほかの受け手にも届けない）、少し待ってから同じ属性を写した新しい要素を元の位置に差し込み、
// 失敗した要素は取り除く。新しい <script> が走ると、実行時は document.currentScript の src 属性の文字列で元の待ち状態を解決する
// （解決済みの絶対 URL の el.src ではキーが合わず、待ったままになる。だから属性をそのまま写す）。スタイルシートは実行時が元の要素の
// onload を待つので、新しい要素が読めたら元の要素に load を 1 回だけ送る。最後のやり直しも失敗したら元の要素に error を 1 回だけ送り
// （各画面の既存の失敗表示「ページを再読み込み」などが出る）、その URL はこのページでは二度とやり直さない。
// 新しいデプロイの後も開いたままのページは、もう無いチャンク（404）を取りに行くことがある。<script> / <link> の error では 404 と
// 通信の失敗を区別できないので、オンラインでの最初の失敗のときに同じ URL（属性の文字列そのまま、?dpl= も含む）を 1 回だけ
// fetch の HEAD（本文なし・cache: "no-store"）で確かめる。404 / 410 なら残りのやり直しを待たずに上と同じ形で諦める（差し込み済みの
// 要素が読み込み中なら、その失敗の時点で諦める）。fetch が失敗した・ほかの状態（2xx、5xx、403、429 など）なら、予定どおりやり直す。
// オフライン（navigator.onLine === false）の間に起きた失敗は回数に数えず（確かめもせず）、online を待ってから差し込む。
// 同じ URL の要素が同時に失敗しても、やり直しは 1 本にまとめ、結果（load / error）はそれぞれの元の要素に 1 回ずつ届ける。
// すべて成功するときは何もしない（要求・順序・時間は変わらず、DOM はこのスクリプトが増えるだけ）。

// Next.js（Turbopack）が出すチャンク（JS・CSS）の置き場所。src / href 属性がこの文字列で始まる（同じオリジンの）要素だけを扱う。
export const CHUNK_PATH_PREFIX = "/_next/static/chunks/";
// どれかのチャンクを諦めたら window のこの名前に 1 を置く。再読み込みを勧める画面が出る前に入力欄ごと外れても
// （描画中の失敗で画面全体がエラー画面に替わるとき）、入力欄は外れる時点でこれを見て、再読み込みの間だけ本文を預ける（pending-draft.ts）。
export const CHUNK_FAILED_FLAG = "__notefableChunkFailed";
// 失敗してから新しい要素を差し込むまでの待ち時間。4 回やり直し、合計約 14 秒で諦める。
export const CHUNK_RETRY_DELAYS_MS = [500, 1500, 4000, 8000] as const;

// S：属性の文字列ごとのやり直しの状態。諦めた URL は 0。o：結果を届ける要素たち（いま DOM にあるもの以外で、この URL の要素として
// 置かれていたものすべて。最初に失敗した要素、同時に失敗した同じ URL の要素、差し替えた新しい要素。実行時や React が途中で DOM から
// 探して受け手を付けた要素にも結果が届く）、c：いま DOM にある要素、n：数えた失敗の回数。
// w：c がすでに失敗して差し替えを待っている（1）か、差し込んだ c が読み込み中（0）か。
// E：o の要素たちへ load / error を 1 回ずつ届ける。F：諦める（window に CHUNK_FAILED_FLAG を置く）。G：c を新しい要素に差し替える（諦めた後なら何もしない。
// オフラインなら online を待つ。c が待つ間に DOM から外されていたら、置き直さずに諦める）。
// Q：HEAD で確かめ、404 / 410 なら待っている間はすぐ諦め、読み込み中なら n を尽きさせて次の失敗で諦める。
export const CHUNK_RETRY_SCRIPT = `(function(){var P=${JSON.stringify(CHUNK_PATH_PREFIX)},T=${JSON.stringify(CHUNK_RETRY_DELAYS_MS)},S={};function E(s,t){s.o.forEach(function(e){e.dispatchEvent(new Event(t))})}function F(k,s){S[k]=0;window.${CHUNK_FAILED_FLAG}=1;s.c.remove();s.o.push(s.c);E(s,"error")}function G(k,s){if(S[k]!=s)return;if(navigator.onLine===false)return addEventListener("online",function(){G(k,s)},{once:!0});var c=s.c;if(!c.isConnected)return F(k,s);try{var e=document.createElement(c.tagName),a=c.attributes,i;for(i=0;i<a.length;i++)e.setAttribute(a[i].name,a[i].value);e.onload=function(){S[k]==s&&(delete S[k],E(s,"load"))};c.replaceWith(e);s.o.push(c);s.c=e;s.w=0}catch(x){F(k,s)}}function Q(k,s){try{fetch(k,{method:"HEAD",cache:"no-store"}).then(function(r){(r.status==404||r.status==410)&&S[k]==s&&(s.w?F(k,s):s.n=9)},function(){})}catch(x){}}addEventListener("error",function(r){var e=r.target,t=e.tagName,k=t=="SCRIPT"?"src":t=="LINK"&&e.rel=="stylesheet"?"href":"",s;if(!k||(k=e.getAttribute(k)||"").indexOf(P)||(s=S[k])===0)return;r.stopImmediatePropagation();if(!s)s=S[k]={o:[],c:e,n:0};else if(e!=s.c){s.o.push(e);e.remove();return}s.w=1;navigator.onLine===false?G(k,s):T[s.n]?(s.n||Q(k,s),setTimeout(function(){G(k,s)},T[s.n++])):F(k,s)},true)})();`;
