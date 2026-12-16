import { useEffect, useRef } from "react";
import { CHUNK_FAILED_FLAG } from "@/lib/chunk-retry";

// 上限でログインを勧めたとき、送れなかった本文をログインの往復（ページ遷移・再読み込み）の間だけ預かる。
// 通常のウェブは同じタブの sessionStorage に置き、次に読み込んだ入力欄が 1 回だけ取り出す。
// アプリの WebView（/note-embed）はログイン成功時に WebView を作り直すため sessionStorage が消える。
// persistent: true のときは localStorage（2 時間の期限つき）に置き、同じページを開き直したときに戻す。添付ファイルは預からない。
const PREFIX = "notefable-pending-draft:";
const PERSISTENT_TTL_MS = 2 * 60 * 60 * 1000;

export type PendingDraftOptions = { persistent?: boolean; selectionIds?: string[]; quotePrefix?: string };

const SELECTION_SUFFIX = ":selection";
// Ordinary session drafts are raw strings, including pasted JSON. Only a
// generated excerpt needs an envelope so its length travels with its text.
const QUOTED_DRAFT = "\u0000quoted:";

function storageOf(kind: "session" | "local"): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return kind === "local" ? (window.localStorage ?? null) : (window.sessionStorage ?? null);
  } catch {
    return null;
  }
}

function readDraftRecord(raw: string | null, onQuote?: (prefix: string) => void): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; expiresAt?: unknown; quoteLength?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.text === "string") {
      if (typeof parsed.expiresAt === "number" && Date.now() > parsed.expiresAt) return "";
      const n = parsed.quoteLength;
      if (typeof n === "number" && Number.isInteger(n) && n > 0 && n < parsed.text.length) onQuote?.(parsed.text.slice(0, n));
      return parsed.text;
    }
  } catch {
    // 期限なしの旧形式文字列はそのまま扱う。
  }
  return raw;
}

function parseSelectionIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object"
        ? (() => {
            const record = parsed as { ids?: unknown; expiresAt?: unknown };
            if (typeof record.expiresAt === "number" && Date.now() > record.expiresAt) return [];
            return Array.isArray(record.ids) ? record.ids : [];
          })()
        : [];
    return list.filter((id): id is string => typeof id === "string" && id.length > 0);
  } catch {
    return [];
  }
}

export function savePendingDraftSelection(scope: string, ids: string[], options?: { persistent?: boolean }) {
  const key = PREFIX + scope + SELECTION_SUFFIX;
  const session = storageOf("session");
  const local = storageOf("local");
  const clean = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
  if (!clean.length) {
    try { session?.removeItem(key); } catch { /* noop */ }
    try { local?.removeItem(key); } catch { /* noop */ }
    return;
  }
  if (options?.persistent && local) {
    try {
      local.setItem(key, JSON.stringify({ ids: clean, expiresAt: Date.now() + PERSISTENT_TTL_MS }));
      try { session?.removeItem(key); } catch { /* noop */ }
      return;
    } catch {
      // localStorage が使えないときは sessionStorage にフォールバックする。
    }
  }
  try {
    session?.setItem(key, JSON.stringify(clean));
    try { local?.removeItem(key); } catch { /* noop */ }
  } catch {
    // 保存できない環境では預からない。
  }
}

export function peekPendingDraftSelection(scope: string): string[] {
  return readDraftSelection(scope, false);
}

export function takePendingDraftSelection(scope: string): string[] {
  return readDraftSelection(scope, true);
}

function readDraftSelection(scope: string, consume: boolean): string[] {
  const key = PREFIX + scope + SELECTION_SUFFIX;
  let ids: string[] = [];
  const session = storageOf("session");
  if (session) {
    try {
      ids = parseSelectionIds(session.getItem(key));
      if (consume) session.removeItem(key);
    } catch {
      ids = [];
    }
  }
  const local = storageOf("local");
  if (local) {
    try {
      const raw = local.getItem(key);
      if (consume) local.removeItem(key);
      if (!ids.length) ids = parseSelectionIds(raw);
    } catch {
      // 保存できない環境ではそのまま。
    }
  }
  return ids;
}

export function savePendingDraft(scope: string, text: string, options?: PendingDraftOptions) {
  const key = PREFIX + scope;
  const session = storageOf("session");
  const local = storageOf("local");
  if (!text.trim()) {
    try { session?.removeItem(key); } catch { /* noop */ }
    try { local?.removeItem(key); } catch { /* noop */ }
    savePendingDraftSelection(scope, []);
    return;
  }
  const quoteLength = options?.quotePrefix && text.startsWith(options.quotePrefix) ? options.quotePrefix.length : undefined;
  // Free old selection metadata first. The actual question takes priority if
  // the WebView has room for only one record when it is about to be destroyed.
  if (options?.selectionIds !== undefined) savePendingDraftSelection(scope, []);
  if (options?.persistent && local) {
    try {
      const expiresAt = Date.now() + PERSISTENT_TTL_MS;
      try {
        local.setItem(key, JSON.stringify({ text, expiresAt, quoteLength }));
      } catch (error) {
        if (!quoteLength || !text.slice(quoteLength).trim()) throw error;
        local.setItem(key, JSON.stringify({ text: text.slice(quoteLength), expiresAt }));
      }
      try { session?.removeItem(key); } catch { /* noop */ }
      if (options.selectionIds?.length) savePendingDraftSelection(scope, options.selectionIds, { persistent: true });
      return;
    } catch {
      // localStorage が使えないときは sessionStorage にフォールバックする。
    }
  }
  try {
    if (!session) return;
    try {
      session.setItem(key, quoteLength ? QUOTED_DRAFT + JSON.stringify({ text, quoteLength }) : text);
    } catch (error) {
      if (!quoteLength || !text.slice(quoteLength).trim()) throw error;
      session.setItem(key, text.slice(quoteLength));
    }
    try { local?.removeItem(key); } catch { /* noop */ }
    if (options?.selectionIds?.length) savePendingDraftSelection(scope, options.selectionIds);
  } catch {
    // 保存できない環境（プライベートモードなど）では預からない。
  }
}

function readLegacyPrefix(store: Storage, key: string, text: string, onQuote?: (prefix: string) => void) {
  if (!onQuote || !text.startsWith(">")) return;
  try {
    const old = JSON.parse(store.getItem(key + SELECTION_SUFFIX) ?? "null");
    if (!old || (typeof old.expiresAt === "number" && old.expiresAt < Date.now())) return;
    const prefix = old.quotePrefix;
    if (typeof prefix === "string" && prefix && prefix.length < text.length && text.startsWith(prefix)) onQuote(prefix);
  } catch { /* Malformed selection metadata must never hide the question. */ }
}

export function takePendingDraft(scope: string, onQuote?: (prefix: string) => void) {
  const key = PREFIX + scope;
  let text = "";
  const session = storageOf("session");
  if (session) {
    try {
      text = session.getItem(key) ?? "";
      if (text.startsWith(QUOTED_DRAFT)) text = readDraftRecord(text.slice(QUOTED_DRAFT.length), onQuote);
      else readLegacyPrefix(session, key, text, onQuote);
      session.removeItem(key);
    } catch {
      text = "";
    }
  }
  const local = storageOf("local");
  if (local) {
    try {
      const raw = local.getItem(key);
      local.removeItem(key);
      if (!text) {
        let restored = false;
        text = readDraftRecord(raw, (prefix) => { restored = true; onQuote?.(prefix); });
        if (!restored) readLegacyPrefix(local, key, text, onQuote);
      }
    } catch {
      // 保存できない環境ではそのまま。
    }
  }
  return text;
}

// 預けた本文があるか（取り出さずに見るだけ）。開くまで読み込まない入力欄（ページの AI パネル）が、取り出す本体を先に載せるかを決めるのに使う。
// 期限切れの分は無いものとし、取り出すとき（takePendingDraft）と同じく、その場で選区 ID ごと片付ける。
export function hasPendingDraft(scope: string): boolean {
  const key = PREFIX + scope;
  try {
    if (storageOf("session")?.getItem(key)) return true;
  } catch {
    // 読めない環境では無いものとする。
  }
  const local = storageOf("local");
  try {
    const raw = local?.getItem(key) ?? null;
    if (readDraftRecord(raw)) return true;
    if (raw !== null) {
      local?.removeItem(key);
      local?.removeItem(key + SELECTION_SUFFIX);
    }
  } catch {
    // 読めない環境では無いものとする。
  }
  return false;
}

// 上限に達したあとにページを離れるとき（どのログインボタンからでも、再読み込みでも）や入力欄が消えるとき、本文を預ける。
// getDraft が null を返す間（まだ上限に達していない）は何もしない。
// 戻り値は入力欄がまだ画面にあるか。応答を待つ間に画面が切り替わったら、呼び出し側は keepRejectedDraft で預ける。
export function useKeepDraftOnLeave(
  scope: string,
  getDraft: () => string | null,
  options?: { persistent?: boolean; getSelectionIds?: () => string[]; getQuotePrefix?: () => string },
) {
  const latest = useRef(getDraft);
  const latestSelection = useRef(options?.getSelectionIds);
  const latestQuote = useRef(options?.getQuotePrefix);
  const mounted = useRef(false);
  const persistent = Boolean(options?.persistent);
  useEffect(() => {
    latest.current = getDraft;
    latestSelection.current = options?.getSelectionIds;
    latestQuote.current = options?.getQuotePrefix;
  });
  useEffect(() => {
    mounted.current = true;
    const onLeave = () => {
      const draft = latest.current();
      if (draft !== null) {
        savePendingDraft(scope, draft, {
          persistent,
          ...(latestSelection.current ? { selectionIds: latestSelection.current() } : {}),
          ...(latestQuote.current ? { quotePrefix: latestQuote.current() } : {}),
        });
      }
    };
    window.addEventListener("pagehide", onLeave);
    // 画面の切り替え（別のノートへ移るなど）で入力欄ごと消えるときも預ける。
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", onLeave);
      onLeave();
    };
  }, [scope, persistent]);
  return mounted;
}

// 入力欄が消えたあとに上限で断られた本文を預ける。先に預けた本文があれば、その前に足す。
export function keepRejectedDraft(scope: string, text: string, options?: PendingDraftOptions) {
  const existing = takePendingDraft(scope);
  const existingSelection = takePendingDraftSelection(scope);
  const selectionIds = options?.selectionIds?.length ? options.selectionIds : existingSelection;
  savePendingDraft(scope, existing.trim() ? [text.trimEnd(), existing].join("\n\n") : text, {
    ...options,
    ...(selectionIds.length ? { selectionIds } : {}),
  });
}

// ---- コードのダウンロードに失敗して再読み込みを勧めたとき、その再読み込みの間だけ入力欄の本文を預ける ----
// 同じページの中ではダウンロードをやり直せない（chunk-load-error.ts）ので、各画面は「ページを再読み込み」を勧める。
// 勧めたあと（keepDraftsForReload）、またはどれかのチャンクを諦めたあと（chunk-retry.ts の CHUNK_FAILED_FLAG）だけ、
// ページを離れるとき・入力欄が外れるときに本文を預ける。上の預かりとは別の名前に置き、次の文書が「同じ URL の再読み込み」で、
// 預けてから 10 分以内のときにだけ 1 回戻す。ほかの読み込み（別のページへの移動・開き直し・戻る）では戻さずに消すので、
// 再読み込みしなかった本文が後で関係のない入力欄に出ることはない。同じ文書の中で外れて付き直した入力欄にも戻さない
// （再読み込みのために残す）。ウェブは同じタブの sessionStorage、アプリの WebView（/note-embed）は persistent で localStorage。添付ファイルは預からない。
const RELOAD_PREFIX = "notefable-reload-draft:";
export const RELOAD_DRAFT_TTL_MS = 10 * 60 * 1000;

let keepingForReload = false;

// 「ページを再読み込み」を勧めた画面が呼ぶ。以後このページを離れるときは、入力欄の本文を再読み込みの間だけ預ける。
export function keepDraftsForReload() {
  keepingForReload = true;
}

export function isKeepingDraftsForReload() {
  if (keepingForReload) return true;
  try {
    return typeof window !== "undefined" && (window as unknown as Record<string, unknown>)[CHUNK_FAILED_FLAG] === 1;
  } catch {
    return false;
  }
}

// テスト用。
export function resetKeepDraftsForReloadForTests() {
  keepingForReload = false;
}

function currentPage() {
  return window.location.pathname + window.location.search;
}

function isReloadNavigation() {
  try {
    const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    if (entry) return entry.type === "reload";
    return (performance as unknown as { navigation?: { type?: number } }).navigation?.type === 1;
  } catch {
    return false;
  }
}

const fallbackDocumentStart = Date.now();
function documentStartedAt() {
  try {
    return typeof performance.timeOrigin === "number" ? performance.timeOrigin : fallbackDocumentStart;
  } catch {
    return fallbackDocumentStart;
  }
}

export function saveReloadDraft(scope: string, text: string, options?: { persistent?: boolean }) {
  const key = RELOAD_PREFIX + scope;
  const session = storageOf("session");
  const local = storageOf("local");
  if (!text.trim()) {
    try { session?.removeItem(key); } catch { /* noop */ }
    try { local?.removeItem(key); } catch { /* noop */ }
    return;
  }
  let value: string;
  try {
    value = JSON.stringify({ text, page: currentPage(), savedAt: Date.now(), origin: documentStartedAt() });
  } catch {
    return;
  }
  if (options?.persistent && local) {
    try {
      local.setItem(key, value);
      try { session?.removeItem(key); } catch { /* noop */ }
      return;
    } catch {
      // localStorage が使えないときは sessionStorage にフォールバックする。
    }
  }
  try {
    session?.setItem(key, value);
    try { local?.removeItem(key); } catch { /* noop */ }
  } catch {
    // 保存できない環境では預からない。
  }
}

// 入力欄を付けたときに呼ぶ。同じ URL の再読み込みで、10 分以内に前の文書が預けた本文だけを返す（返しても返さなくても消す）。
export function takeReloadDraft(scope: string): string {
  const key = RELOAD_PREFIX + scope;
  const session = storageOf("session");
  const local = storageOf("local");
  let raw: string | null = null;
  try { raw = session?.getItem(key) ?? null; } catch { raw = null; }
  if (raw === null) {
    try { raw = local?.getItem(key) ?? null; } catch { raw = null; }
  }
  if (raw === null) return "";
  type StoredReloadDraft = { text?: unknown; page?: unknown; savedAt?: unknown; origin?: unknown };
  let parsed: StoredReloadDraft | null = null;
  try {
    const value = JSON.parse(raw) as unknown;
    parsed = value && typeof value === "object" ? (value as StoredReloadDraft) : null;
  } catch {
    parsed = null;
  }
  const savedAt = typeof parsed?.savedAt === "number" ? parsed.savedAt : 0;
  // この文書が預けたもの（同じ文書の中で入力欄が外れて付き直した）は、これからの再読み込みのために残す。
  // 遷移元の pagehide は遷移先の timeOrigin より遅いこともある。保存時刻の前後ではなく文書の開始時刻同士で判定する。
  if (parsed?.origin === documentStartedAt()) return "";
  try { session?.removeItem(key); } catch { /* noop */ }
  try { local?.removeItem(key); } catch { /* noop */ }
  if (!parsed || typeof parsed.text !== "string" || parsed.page !== currentPage()) return "";
  if (!isReloadNavigation() || savedAt > Date.now() || Date.now() - savedAt > RELOAD_DRAFT_TTL_MS) return "";
  return parsed.text;
}

// 入力欄が付いている間、再読み込みを勧めたあと（isKeepingDraftsForReload）にページを離れる・入力欄が外れるときだけ本文を預ける。
// 描画中の失敗で画面全体がエラー画面に替わるときは、勧める画面が出る前に入力欄が外れるので、外れる時点でも預ける。
export function useKeepDraftOnReload(scope: string, getDraft: () => string, options?: { persistent?: boolean }) {
  const latest = useRef(getDraft);
  const persistent = Boolean(options?.persistent);
  useEffect(() => {
    latest.current = getDraft;
  });
  useEffect(() => {
    const keep = () => {
      if (isKeepingDraftsForReload()) saveReloadDraft(scope, latest.current(), { persistent });
    };
    // bfcache に入るだけ（persisted）なら入力欄はそのまま残るので預けない。
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) keep();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      keep();
    };
  }, [scope, persistent]);
}
