// NoteFable の Service Worker。ページや API はキャッシュしない。
// 役割は 2 つ：
// 1. インストールした PWA がシステムの「共有」から受け取った POST /share-target を預かり、ワークスペースの
//    入口（HOME）?share=<id> へ送る。預かった中身（文・ファイル）は Cache Storage に置き、アプリ側（src/lib/share-target.ts）が 1 度だけ取り出して消す。
// 2. ページ離脱時（pagehide / visibilitychange）の未保存ページを、文書が閉じた後も event.waitUntil で確実に PATCH /api/pages/:id へ送り切る
//    （fetch keepalive の 64 KiB 上限を超える長いノート・白板・スライドでも欠損しない）。
// 入口は登録した URL の ?home= で決まる（src/lib/hosts.ts の serviceWorkerUrl）。ワークスペースのホスト（app.notefable.com）は /
// （/app は / へ転送されるので、その 1 往復を省く）。それ以外（1 つのホストの環境）は /app。
const HOME = new URL(self.location.href).searchParams.get("home") === "/" ? "/" : "/app";
const SHARE_CACHE = "notefable-share-v1";
const SHARE_PREFIX = "/__notefable_share__/";
const MAX_FILES = 20;
// これより大きいファイルは中身を預けず、本当の大きさだけ記録する（アプリ側が「大きすぎる」と正しく断れる）。
const MAX_STORED_BYTES = 25 * 1024 * 1024;
const MAX_AGE_MS = 10 * 60 * 1000;
const LEAVE_SAVE_HISTORY_TTL_MS = 5 * 60 * 1000;
const MAX_LEAVE_SAVE_HISTORY = 32;
const leaveSaveChains = new Map();
const recentLeaveSaves = new Map();

function recordRecentLeaveSave(message) {
  const now = Date.now();
  for (const [id, entry] of recentLeaveSaves) {
    if (now - entry.recordedAt > LEAVE_SAVE_HISTORY_TTL_MS) recentLeaveSaves.delete(id);
  }
  recentLeaveSaves.delete(message.pageId);
  recentLeaveSaves.set(message.pageId, { recordedAt: now, message });
  while (recentLeaveSaves.size > MAX_LEAVE_SAVE_HISTORY) {
    const oldest = recentLeaveSaves.keys().next().value;
    if (oldest === undefined) break;
    recentLeaveSaves.delete(oldest);
  }
}

function listRecentLeaveSaves() {
  const now = Date.now();
  const list = [];
  for (const [id, entry] of recentLeaveSaves) {
    if (now - entry.recordedAt > LEAVE_SAVE_HISTORY_TTL_MS) recentLeaveSaves.delete(id);
    else list.push(entry.message);
  }
  return list;
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function pendingLeaveSaves() {
  return Promise.all([...leaveSaveChains.values()].map((chain) => chain.catch(() => undefined)));
}

function enqueueLeaveSave(data, port) {
  if (!data || typeof data !== "object" || data.type !== "notefable:leave-save") return null;
  if (typeof data.pageId !== "string" || !data.pageId || typeof data.url !== "string" || typeof data.body !== "string") {
    if (port) port.postMessage({ ok: false });
    return null;
  }
  let target;
  try {
    target = new URL(data.url, self.location.origin);
  } catch {
    if (port) port.postMessage({ ok: false });
    return null;
  }
  if (target.origin !== self.location.origin || !target.pathname.startsWith("/api/pages/")) {
    if (port) port.postMessage({ ok: false });
    return null;
  }
  const prev = leaveSaveChains.get(data.pageId) || Promise.resolve();
  const run = prev.then(
    () => handleLeaveSave(target.href, data, port),
    () => handleLeaveSave(target.href, data, port),
  );
  const tracked = run.finally(() => {
    if (leaveSaveChains.get(data.pageId) === tracked) leaveSaveChains.delete(data.pageId);
  });
  leaveSaveChains.set(data.pageId, tracked);
  return tracked;
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  const port = event.ports && event.ports[0] ? event.ports[0] : null;
  if (data.type === "notefable:ping") {
    if (port) port.postMessage({ type: "notefable:pong", capabilities: ["leave-save"], recentDone: listRecentLeaveSaves() });
    return;
  }
  // 未保存の編集がある間に画面が送ってくる「起きていて」の合図（止まっている間の BroadcastChannel は届かないため）。
  if (data.type === "notefable:warm") return;
  // BroadcastChannel で受けた離脱保存を送り終えるまで、自分宛ての message の waitUntil で止められないようにする。
  if (data.type === "notefable:hold") {
    if (typeof event.waitUntil === "function") event.waitUntil(pendingLeaveSaves());
    return;
  }
  const tracked = enqueueLeaveSave(data, port);
  if (tracked && typeof event.waitUntil === "function") event.waitUntil(tracked);
});

// BFCache 突入時の pagehide(persisted=true) では ServiceWorker.postMessage が凍結されるため、
// 60 KiB を超える長文の離脱保存は BroadcastChannel 経由でも受け取れるようにする。
if (typeof BroadcastChannel !== "undefined") {
  try {
    const leaveSaveChannel = new BroadcastChannel("notefable:leave-save");
    leaveSaveChannel.onmessage = (event) => {
      const tracked = enqueueLeaveSave(event.data, null);
      // BroadcastChannel の受信には waitUntil が無い。送り終える前に止められないよう、自分へ message を送ってその間を延ばす。
      if (tracked) {
        try {
          const active = self.registration && self.registration.active;
          if (active && typeof active.postMessage === "function") active.postMessage({ type: "notefable:hold" });
        } catch { /* 延ばせなくても送信自体は始まっている。 */ }
      }
    };
  } catch { /* BroadcastChannel が使えない環境は無視する。 */ }
}

async function parseLeaveSaveResponse(response) {
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (response.ok) {
    const version = typeof json?.version === "number" ? json.version : json?.page?.version;
    return { ok: true, status: response.status, version, page: json?.page ?? null };
  }
  return {
    ok: false,
    status: response.status,
    error: typeof json?.error === "string" ? json.error : undefined,
    latest: json?.page,
  };
}

async function notifyLeaveSaveDone(data, outcome) {
  const message = {
    type: "notefable:leave-save-done",
    pageId: data.pageId,
    draftKey: data.draftKey,
    draftFingerprint: data.draftFingerprint,
    ...(data.supersededFingerprint ? { supersededFingerprint: data.supersededFingerprint } : {}),
    savedVersion: outcome.version,
    page: outcome.page ?? null,
  };
  recordRecentLeaveSave(message);
  if (!self.clients || typeof self.clients.matchAll !== "function") return;
  try {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      try { client.postMessage(message); } catch { /* クライアント終了中は無視する。 */ }
    }
  } catch { /* クライアント一覧の取得失敗は保存結果に影響させない。 */ }
}

async function handleLeaveSave(targetUrl, data, port) {
  const headers = data.prefer === "return=minimal"
    ? { "Content-Type": "application/json", Prefer: "return=minimal" }
    : { "Content-Type": "application/json" };
  const patch = (body) => fetch(targetUrl, {
    method: "PATCH",
    cache: "no-store",
    credentials: "same-origin",
    headers,
    body,
  });
  try {
    const first = await patch(data.body);
    let outcome = await parseLeaveSaveResponse(first);
    if (!outcome.ok && first.status === 409 && typeof data.inFlightBody === "string") {
      // 保存中だった直前の変更が先に確定していたか（別タブの変更ではないか）を、サーバーの alreadySaved 判定で確かめる。
      const probe = await patch(data.inFlightBody);
      const probeOutcome = await parseLeaveSaveResponse(probe);
      if (probeOutcome.ok && typeof probeOutcome.version === "number") {
        const nextPayload = JSON.parse(data.body);
        const originalVersion = typeof nextPayload.version === "number" ? nextPayload.version : -1;
        if (probeOutcome.version > originalVersion) {
          nextPayload.version = probeOutcome.version;
          const retry = await patch(JSON.stringify(nextPayload));
          outcome = await parseLeaveSaveResponse(retry);
        }
      } else if (probeOutcome.status === 404 || (probeOutcome.status === 409 && probeOutcome.latest)) {
        outcome = probeOutcome;
      }
    }
    if (port) {
      try { port.postMessage(outcome); } catch { /* 元の文書が閉じていれば無視する。 */ }
    }
    if (outcome.ok) await notifyLeaveSaveDone(data, outcome);
  } catch {
    if (port) {
      try { port.postMessage({ ok: false }); } catch { /* 元の文書が閉じていれば無視する。 */ }
    }
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "POST") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname !== "/share-target") return;
  event.respondWith(handleShare(request));
});

async function handleShare(request) {
  let cache = null;
  const writtenKeys = [];
  try {
    const form = await request.formData();
    const text = (key) => (typeof form.get(key) === "string" ? form.get(key) : "");
    const picked = form.getAll("files").filter((value) => typeof value !== "string").slice(0, MAX_FILES);
    const id = `${Date.now()}-${crypto.randomUUID()}`;
    cache = await caches.open(SHARE_CACHE);
    await prune(cache);
    const files = [];
    for (let index = 0; index < picked.length; index += 1) {
      const file = picked[index];
      const truncated = file.size > MAX_STORED_BYTES;
      const key = `${SHARE_PREFIX}${id}/file-${index}`;
      await cache.put(key, new Response(truncated ? new Blob([]) : file));
      writtenKeys.push(key);
      files.push({ index, name: file.name, type: file.type, size: file.size, truncated });
    }
    const meta = { createdAt: Date.now(), title: text("title"), text: text("text"), url: text("url"), files };
    const metaKey = `${SHARE_PREFIX}${id}/meta.json`;
    await cache.put(metaKey, new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } }));
    writtenKeys.push(metaKey);
    return Response.redirect(`${HOME}?share=${encodeURIComponent(id)}`, 303);
  } catch {
    if (cache) {
      for (const key of writtenKeys) await cache.delete(key).catch(() => {});
    }
    return Response.redirect(HOME, 303);
  }
}

// 10 分以上前に預かったまま使われなかったもの、および期限切れの孤立ファイルを捨てる（書き込み途中の新しいファイルは消さない）。
function timestampFromKeyUrl(url) {
  const index = url.indexOf(SHARE_PREFIX);
  if (index < 0) return null;
  const rest = url.slice(index + SHARE_PREFIX.length);
  const slash = rest.indexOf("/");
  const id = slash >= 0 ? rest.slice(0, slash) : rest;
  const dash = id.indexOf("-");
  if (dash <= 0) return null;
  const ms = Number(id.slice(0, dash));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

async function prune(cache) {
  const now = Date.now();
  const keys = await cache.keys();
  const validPrefixes = new Set();
  const expiredPrefixes = new Set();
  for (const key of keys) {
    if (!key.url.endsWith("/meta.json")) continue;
    const prefix = key.url.slice(0, -"meta.json".length);
    const response = await cache.match(key);
    const meta = response ? await response.json().catch(() => null) : null;
    if (meta && typeof meta.createdAt === "number" && now - meta.createdAt < MAX_AGE_MS) {
      validPrefixes.add(prefix);
    } else {
      expiredPrefixes.add(prefix);
    }
  }
  for (const key of keys) {
    if (Array.from(validPrefixes).some((prefix) => key.url.startsWith(prefix))) continue;
    if (Array.from(expiredPrefixes).some((prefix) => key.url.startsWith(prefix))) {
      await cache.delete(key);
      continue;
    }
    const started = timestampFromKeyUrl(key.url);
    if (started !== null && now - started < MAX_AGE_MS) continue;
    await cache.delete(key);
  }
}
