import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SessionDonePatches } from "@/lib/chat-turn-done";
import { msg } from "@/lib/i18n/translate";
import type { ReorderRequest } from "@/lib/list-order";
import { dispatchBacklinksStale } from "@/lib/note-backlinks";
import { cacheToken, pruneCachedMessages, SESSIONS_CACHE_KEY, writeCached, type CacheToken } from "@/lib/persistent-cache";
import { SessionIconSync } from "@/lib/session-icon-sync";
import { SessionOrganizationSync } from "@/lib/session-organization-sync";
import { identityFetch, markIdentityEstablished } from "@/lib/web-identity";
import { readJsonObject } from "@/lib/workspace-page/helpers";
import type { ChatIdentity } from "@/lib/workspace-page/chat-identity";
import type { Session } from "@/types/chat";

async function saveSessionIcon(identity: ChatIdentity, sessionId: string, icon: string | null) {
  if (!identity.isCurrent()) return false;
  try {
    const response = await fetch(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ icon }),
    });
    // 一覧のアイコンは保存の前に替わるので、保存できた後にもう一度、開いているノートのバックリンクを読み直させる。
    if (response.ok && identity.isCurrent()) dispatchBacklinksStale();
    return response.ok;
  } catch {
    return false;
  }
}

// 会話の一覧（読み込み・題名・ピン留め・並べ替え・完了イベントで直した行）。会話を作る・消すのは、表示中の会話を持つ呼び出し元が行う。
export function useSessionList(identity: ChatIdentity) {
  // A queued icon edit must not run under another account, even on switching back.
  const iconSync = useMemo(() => new SessionIconSync((id, icon) => saveSessionIcon(identity, id, icon)), [identity]);
  // 左サイドバーに表示するチャットセッション一覧。
  const organizationSync = useRef(new SessionOrganizationSync());
  const [sessionsReady, setSessionsReady] = useState(false);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const sessionsRef = useRef<Session[]>([]);
  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  // サーバーから一覧を読めたか（端末に残した一覧を出している間は false）と、その取得を始めたときの世代（persistent-cache.ts）。
  const sessionsFromServerRef = useRef(false);
  const sessionsCacheTokenRef = useRef<CacheToken | null>(null);
  // 完了イベントで直した一覧の行。直す前に読み始めた一覧が後から届いても、その行（題名・アイコン・並び）を戻さない。
  const donePatches = useRef(new SessionDonePatches());

  const listRequest = useRef(0);
  const reorderChatBusy = useRef(false);
  function resetSessions() {
    listRequest.current++;
    organizationSync.current = new SessionOrganizationSync();
    donePatches.current = new SessionDonePatches();
    sessionsRef.current = [];
    sessionsFromServerRef.current = false;
    sessionsCacheTokenRef.current = null;
    reorderChatBusy.current = false;
    setSessions([]);
    setSessionsLoaded(false);
    setSessionsReady(false);
  }

  const loadSessions = useCallback(async () => {
    if (!identity.isCurrent()) return false;
    const request = ++listRequest.current;
    // cache: no-store にして、直前に作成・更新されたセッション一覧を常に取りに行く。
    try {
      const startedAt = iconSync.mark();
      const organizationMark = organizationSync.current.mark();
      const doneMark = donePatches.current.mark();
      const token = cacheToken();
      // 最初の 1 回は /app の HTML が先に始めた取得（early-workspace.ts）を受け取る。識別子を確立する 1 本目でもある。
      const response = await identityFetch("/api/sessions", { cache: "no-store", signal: identity.signal });
      if (!response.ok || !identity.isCurrent()) return false;
      markIdentityEstablished(identity.revision);

      const data = await readJsonObject(response);
      if (!Array.isArray(data.sessions) || request !== listRequest.current || !identity.isCurrent()) return false;

      // 取得中に変えたアイコンが古い一覧で巻き戻らないよう、動いたものを重ねる。
      // 取得中に完了イベントで直した行（AI のアイコン・並び）も重ねる。
      const fetched = donePatches.current.reconcile(data.sessions as Session[], doneMark);
      const reconciled = organizationSync.current.reconcile(iconSync.reconcile(fetched, startedAt), organizationMark);
      sessionsRef.current = reconciled;
      sessionsFromServerRef.current = true;
      sessionsCacheTokenRef.current = token;
      setSessions(reconciled);
      setSessionsLoaded(true);
      // 一覧から消えた会話（別の端末で削除など）の発言は端末からも外す。
      void pruneCachedMessages(reconciled.map((session) => session.id), token);
      return true;
    } catch {
      // 一時的な同期失敗では、現在表示している一覧を消さない。
      return false;
    } finally {
      if (identity.isCurrent()) setSessionsReady(true);
    }
  }, [identity, iconSync]);

  async function reorderChat(move: ReorderRequest) {
    if (!identity.isCurrent()) return false;
    if(reorderChatBusy.current) throw new Error(msg("Wait for the previous move to finish."));
    reorderChatBusy.current=true;
    try {
      const response=await fetch("/api/sessions/reorder",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(move)});
      const data=await readJsonObject(response);
      if(!response.ok) throw new Error(typeof data.error==="string" ? data.error : msg("Could not move the chat."));
      if (!identity.isCurrent()) return false;
      const updates=data.items as Array<{id:string;position:number;pinned?:boolean;projectId?:string|null}>;
      for(const {id,...changes} of updates) organizationSync.current.saved(id,changes);
      setSessions(list=>list.map(session=>({...session,...updates.find(update=>update.id===session.id)})));
      return true;
    } finally { if (identity.isCurrent()) reorderChatBusy.current = false; }
  }

  async function updateSession(sessionId: string, changes: Partial<Pick<Session, "title" | "pinned" | "projectId">>) {
    try {
      if (!identity.isCurrent()) return false;
      const response = await fetch(`/api/sessions/${sessionId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes) });
      if (!response.ok) {const data=await readJsonObject(response);throw new Error(typeof data.error==="string" ? data.error : msg("Could not save the chat. Please try again."));}
      if (!identity.isCurrent()) return false;
      organizationSync.current.saved(sessionId,changes);
      setSessions(list => list.map(session => session.id === sessionId ? { ...session, ...changes } : session));
      return true;
    } catch (error) { throw error instanceof Error ? error : new Error(msg("Could not save the chat. Please try again.")); }
  }

  return {
    iconSync,
    resetSessions,
    organizationSync,
    sessionsReady,
    setSessionsReady,
    sessionsLoaded,
    sessions,
    setSessions,
    sessionsRef,
    sessionsFromServerRef,
    sessionsCacheTokenRef,
    donePatches,
    loadSessions,
    reorderChat,
    updateSession,
  };
}

export function useSessionListCachePersist({
  sessions,
  sessionsLoaded,
  sessionsCacheTokenRef,
}: {
  sessions: Session[];
  sessionsLoaded: boolean;
  sessionsCacheTokenRef: RefObject<CacheToken | null>;
}) {
  useEffect(() => {
    const token = sessionsCacheTokenRef.current;
    if (!sessionsLoaded || !token) return;
    const timer = setTimeout(() => { void writeCached(SESSIONS_CACHE_KEY, sessions, token); }, 300);
    return () => clearTimeout(timer);
  // sessionsCacheTokenRef は useSessionList 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, sessionsLoaded]);
}

export function useSessionListInitialLoad(loadSessions: () => Promise<boolean>) {
  useEffect(() => {
    // 初回表示時は会話本文を読み込まず、サイドバーのセッション一覧だけ取得する。
    // 本文はユーザーがセッションを選んだ時に遅延取得する。
    queueMicrotask(() => {
      void loadSessions();
    });
  }, [loadSessions]);
}
