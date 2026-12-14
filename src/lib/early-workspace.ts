// ワークスペース（/app）を開いた直後、JS の本体が届く前に API の取得を始める小さなスクリプトと、その受け取り口。
// 静的な HTML（src/app/[locale]/app/layout.tsx）に埋め込むので、JS のダウンロード・解析と API の往復が並行になる。
//
// 匿名の識別子（HttpOnly の notefable_device Cookie）は、Cookie を持たずに届いた API 要求ごとにサーバーが発行する。
// 初めてのブラウザで一覧の要求を同時に送ると、それぞれが別の利用者の行を作り、最後に届いた Cookie だけが残る。
// そこでこのスクリプトは GET /api/sessions を「識別子を確立する最初の 1 本」として真っ先に送り、web-identity.ts の
// identityFetch は、識別子が確立するまで残りの要求（プロジェクト・ページ一覧・最近のページ）をこの 1 本の後ろで待たせる。
// ?view=pages の冷たい直リンクでは、ページ一覧（必要なら ?include=<id> で本文も）も先に取る。以前このブラウザで識別子を
// 確立した目印（IDENTITY_HINT_KEY。Cookie は JS から読めないので localStorage に置く）があれば並行に、無ければ
// /api/sessions の応答を待ってから送る。使われなかった応答・古い応答（EARLY_WORKSPACE_MAX_AGE_MS 超）は捨て、通常どおり取り直す。

// 以前このブラウザで識別子を確立した目印（値は "1"）。ログイン・ログアウト・アカウント削除で消す（web-identity.ts）。
export const IDENTITY_HINT_KEY = "notefable:identity-hint:v1";
// この時間を過ぎた先取りの応答は使わない（その間に別タブで変わった一覧を見せない）。
export const EARLY_WORKSPACE_MAX_AGE_MS = 15_000;

// 渡した・捨てた応答は response を null にして手放す（使われなかった本文は読み捨てる）。
export type EarlyRequest = { url: string; at: number; response: Promise<Response | null> | null; taken?: boolean };
export type EarlyWorkspace = { at: number; identity: Promise<Response | null> | null; requests: EarlyRequest[] };
export type EarlyWorkspaceWindow = { __nfEarlyWorkspace?: EarlyWorkspace | null };

// ページ ID の形と ?include= の組み立ては use-note-pages.ts の runLoad（VALID_PAGE_ID・冷直リンクのまとめ取得）と同じにする。
// URL が 1 文字でも違えば先取りは使われないだけで、壊れはしない（early-workspace.test.ts で一致を確かめる）。
// ?chat= で直接会話を開くときは、回答の Markdown 描き手チャンクも HTML 到着と同時に <link rel="preload"> で並行取得する
// （空の新しいチャットや ?view=pages では読まない。Vercel の ?dpl= が付いていれば既存の script タグから引き継ぐ）。
export function buildEarlyWorkspaceScript(markdownChunks: readonly string[] = []): string {
  const preloadMarkdown = markdownChunks.length > 0
    ? `if(p.get("view")!=="pages"&&p.get("chat")){var c=${JSON.stringify(markdownChunks)},q="",sc=document.querySelector('script[src*="/_next/static/chunks/"]');if(sc){var u0=sc.getAttribute("src")||"",qi=u0.indexOf("?");if(qi>=0)q=u0.slice(qi)}for(var i=0;i<c.length;i++){var l=document.createElement("link");l.rel="preload";l.as="script";l.href=c[i]+q;document.head.appendChild(l)}}`
    : "";
  return `(function(){try{var w=window;if(w.__nfEarlyWorkspace)return;var t=Date.now();function go(u){return fetch(u,{cache:"no-store"}).then(function(r){return r},function(){return null})}var s=go("/api/sessions");var e={at:t,identity:s,requests:[{url:"/api/sessions",at:t,response:s}]};w.__nfEarlyWorkspace=e;var p=new URLSearchParams(location.search);${preloadMarkdown}if(p.get("view")!=="pages")return;var id=p.get("page");var u="/api/pages"+(id&&/^[A-Za-z0-9_-]{1,120}$/.test(id)?"?include="+id:"");var h=false;try{h=localStorage.getItem(${JSON.stringify(IDENTITY_HINT_KEY)})==="1"}catch(x){}e.requests.push({url:u,at:t,response:h?go(u):s.then(function(r){return r&&r.ok?go(u):null})})}catch(x){}})();`;
}

export const EARLY_WORKSPACE_SCRIPT = buildEarlyWorkspaceScript();

function currentWindow(): EarlyWorkspaceWindow | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as EarlyWorkspaceWindow);
}

// 識別子を確立するために先に送った 1 本（GET /api/sessions）。web-identity.ts の閂が、これを「最初の 1 本」として待つ。
// 受け取っても消費しない（本文は takeEarlyWorkspaceResponse で 1 回だけ渡す）。スクリプトが動いていなければ null。
export function earlyIdentityRequest(target: EarlyWorkspaceWindow | undefined = currentWindow()): Promise<Response | null> | null {
  return target?.__nfEarlyWorkspace?.identity ?? null;
}

// url と完全に同じ先取りの応答を 1 回だけ渡す。無い・渡し済み・古いときは null。
export function takeEarlyWorkspaceResponse(url: string, target: EarlyWorkspaceWindow | undefined = currentWindow(), now = Date.now()): Promise<Response | null> | null {
  const early = target?.__nfEarlyWorkspace;
  if (!early) return null;
  const request = early.requests.find((entry) => entry.url === url && !entry.taken);
  if (!request) return null;
  const response = release(request);
  if (now - request.at > EARLY_WORKSPACE_MAX_AGE_MS) {
    discardBody(response);
    return null;
  }
  return response;
}

// 別タブでログイン・ログアウトなどが起きた（web-identity.ts）：先取りした応答は前の識別子のものなので、どれも使わない。
export function discardEarlyWorkspace(target: EarlyWorkspaceWindow | undefined = currentWindow()) {
  const early = target?.__nfEarlyWorkspace;
  if (!early) return;
  // 閂（web-identity.ts）が後から始まっても、前の識別子の 1 本目では開かない。
  early.identity = null;
  for (const request of early.requests) discardBody(release(request));
}

function release(request: EarlyRequest) {
  const response = request.response;
  request.taken = true;
  request.response = null;
  return response;
}

// 使わない応答の本文を読み捨てる（大きな白板・スライドの本文を持ち続けない）。
function discardBody(response: Promise<Response | null> | null) {
  void response?.then((result) => {
    if (result && !result.bodyUsed) void result.body?.cancel().catch(() => undefined);
  }, () => undefined);
}
