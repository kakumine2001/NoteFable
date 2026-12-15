import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ChatStreamContextValue } from "@/components/chat-stream-context";
import { reconcileFetchedMessages } from "@/lib/chat-message-sync";
import { getMessagesKey, NEW_SESSION_MESSAGES_KEY } from "@/lib/workspace-page/helpers";
import { DraftKeys } from "@/lib/workspace-page/new-chat-draft";
import type { Message } from "@/types/chat";

// 会話の発言の置き場（会話ごとの控えと表示中の messages）と、表示中の会話（会話 ID・下書きのキー）。
// 送信・作り直し（返答の状態）は呼び出し元が持ち、使用中かの判定と会話 ID が届いたときの付け替えに使う分だけ受け取る。
export function useMessageCache({
  chatStream,
  streamingSessionsRef,
  setStreamingSessions,
  submittingSessionKeysRef,
  streamAbortsRef,
  stopRequestedRef,
  migrateCharacterOutcome,
}: {
  chatStream: ChatStreamContextValue;
  streamingSessionsRef: RefObject<Record<string, number>>;
  setStreamingSessions: Dispatch<SetStateAction<Record<string, number>>>;
  submittingSessionKeysRef: RefObject<Set<string>>;
  streamAbortsRef: RefObject<Record<string, AbortController>>;
  stopRequestedRef: RefObject<Set<string>>;
  migrateCharacterOutcome: (fromKey: string, toSessionId: string) => void;
}) {
  // 端末に残した発言を出していて、まだサーバーで確かめていない会話。
  const diskMessagesRef = useRef(new Set<string>());
  // 現在表示しているセッション ID。未保存の新規チャットでは null になる。
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // 新しいチャット（下書き）の発言のキー。会話は最初の送信でサーバーが発言と一緒に作るので、ID が届くまではこのキーで
  // 表示・停止・裏での続行を扱う。最初の送信を待っている間に「New chat」を押したら、次の下書きは新しいキーにする（new-chat-draft.ts）。
  const draftKeysRef = useRef(new DraftKeys());
  // このタブで受け付けた新しい会話。回答を待つ間に更新しても保存済みの質問を開き直せるようにする。
  const createdHere = useRef(new Set<string>());
  const [draftKey, setDraftKey] = useState(NEW_SESSION_MESSAGES_KEY);
  // 下書きを入れるプロジェクト（プロジェクトのページから送った下書き）。null はプロジェクトの外。最初の送信で projectId として送る。
  const [draftProjectId, setDraftProjectIdState] = useState<string | null>(null);
  const draftProjectIdRef = useRef<string | null>(null);
  // 画面中央に表示する会話メッセージ。送信直後の楽観表示もここに入る。
  const [messages, setMessages] = useState<Message[]>([]);
  // 履歴をまだ読んでいる会話の ID。そのあいだは空の会話の絵と書き出しの候補を出さない（読み終わると消えて、ちらつくため）。
  const [historyFailedId, setHistoryFailedId] = useState<string | null>(null);
  const [historyPendingId, setHistoryPendingId] = useState<string | null>(null);
  // ストリーム処理中の古いクロージャを避けるため、現在のセッション ID を ref にも保持する。
  const activeSessionIdRef = useRef<string | null>(null);
  // 会話切り替えの順序を追跡し、遅れて返った古いレスポンスを無視する。
  const sessionNavigationIntentRef = useRef(0);
  // 新しい会話を選んだ時に、直前の履歴取得を中断する。
  const sessionLoadAbortRef = useRef<AbortController | null>(null);
  // 会話ごとの表示中メッセージ。ストリーミング中に別会話へ移動しても一時表示を失わない。
  const sessionMessagesRef = useRef<Record<string, Message[]>>({});
  // 会話ごとの通し番号。送信・作り直しを始めたとき、サーバーの発言を反映したときに進める。回答のあとに裏で読んだ発言は、
  // 読み始めてから番号が進んでいたら（次の送信が始まった・もっと新しい読み直しが反映された）古いので使わない。
  const sessionSyncSeqRef = useRef<Record<string, number>>({});
  // 送ったファイルのプレビュー（object URL）の片付け。回答のあとの読み直しが捨てられても、その会話にサーバーの発言を
  // 反映したとき（次の読み直し・開き直し）に片付ける。
  const pendingPreviewReleasesRef = useRef<Record<string, Array<() => void>>>({});

  // 表示中の会話の発言のキー（下書きなら今の下書きのキー）。
  function activeMessagesKey() {
    return getMessagesKey(activeSessionIdRef.current, draftKeysRef.current.current);
  }

  // 下書きのキーが使用中か：最初の送信を待っている・返答を受け取っている・発言が残っている。
  function draftKeyInUse(key: string) {
    return submittingSessionKeysRef.current.has(key) || Boolean(streamingSessionsRef.current[key]) ||
      Boolean(streamAbortsRef.current[key]) || (sessionMessagesRef.current[key]?.length ?? 0) > 0;
  }

  function setDraftProjectId(projectId: string | null) {
    draftProjectIdRef.current = projectId;
    setDraftProjectIdState(projectId);
  }

  // 新しいチャット（下書き）を表示する。今の下書きのキーが使用中（最初の送信を待っている）なら新しいキーに替え、
  // 待っている送信はそのまま裏で続ける（会話 ID が届いたら一覧に出る）。projectId は下書きを入れるプロジェクト。
  function enterDraft(projectId: string | null = null) {
    if (draftKeysRef.current.renew(draftKeyInUse)) setDraftKey(draftKeysRef.current.current);
    setDraftProjectId(projectId);
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setMessages(sessionMessagesRef.current[draftKeysRef.current.current] ?? []);
  }

  function resetMessages() {
    createdHere.current = new Set();
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    sessionLoadAbortRef.current = null;
    diskMessagesRef.current.clear();
    sessionSyncSeqRef.current = {};
    for (const releases of Object.values(pendingPreviewReleasesRef.current)) {
      for (const release of releases) release();
    }
    pendingPreviewReleasesRef.current = {};
    sessionMessagesRef.current = {};
    // Even an unused draft gets a fresh key so old UI and timers cannot follow it.
    draftKeysRef.current.renew(() => true);
    setDraftKey(draftKeysRef.current.current);
    enterDraft();
    setHistoryFailedId(null);
    setHistoryPendingId(null);
  }

  function replaceCachedMessages(sessionKey: string, nextMessages: Message[]) {
    sessionMessagesRef.current = {
      ...sessionMessagesRef.current,
      [sessionKey]: nextMessages,
    };

    if (activeMessagesKey() === sessionKey) {
      setMessages(nextMessages);
    }
  }

  function bumpSessionSyncSeq(sessionKey: string) {
    sessionSyncSeqRef.current[sessionKey] = (sessionSyncSeqRef.current[sessionKey] ?? 0) + 1;
  }

  function applyFetchedMessages(sessionKey: string, fetchedMessages: Message[], handoffIds?: readonly string[]) {
    bumpSessionSyncSeq(sessionKey);
    diskMessagesRef.current.delete(sessionKey);
    replaceCachedMessages(
      sessionKey,
      reconcileFetchedMessages(sessionMessagesRef.current[sessionKey] ?? [], fetchedMessages, handoffIds),
    );
    // 手元のプレビューを出していた発言はサーバーの発言に替わったので、待っていたプレビューを片付ける。
    const releases = pendingPreviewReleasesRef.current[sessionKey];
    if (releases) {
      delete pendingPreviewReleasesRef.current[sessionKey];
      for (const release of releases) release();
    }
  }

  function updateCachedMessages(
    sessionKey: string,
    updater: (current: Message[]) => Message[],
  ) {
    replaceCachedMessages(
      sessionKey,
      updater(sessionMessagesRef.current[sessionKey] ?? []),
    );
  }

  function migrateCachedMessages(fromKey: string, toSessionId: string) {
    if (fromKey === toSessionId) return;

    const cachedMessages = sessionMessagesRef.current[fromKey];
    if (!cachedMessages) return;
    chatStream.store.migrate(fromKey, toSessionId);

    const nextMessagesBySession = {
      ...sessionMessagesRef.current,
      [toSessionId]: cachedMessages,
    };
    delete nextMessagesBySession[fromKey];
    sessionMessagesRef.current = nextMessagesBySession;

    const streamingStartedAt = streamingSessionsRef.current[fromKey];
    if (streamingStartedAt) {
      const nextStreamingSessions = {
        ...streamingSessionsRef.current,
        [toSessionId]: streamingStartedAt,
      };
      delete nextStreamingSessions[fromKey];
      streamingSessionsRef.current = nextStreamingSessions;
      setStreamingSessions(nextStreamingSessions);
    }

    if (stopRequestedRef.current.has(fromKey)) {
      stopRequestedRef.current.delete(fromKey);
      stopRequestedRef.current.add(toSessionId);
    }
    migrateCharacterOutcome(fromKey, toSessionId);

    createdHere.current.add(toSessionId);
    if (activeMessagesKey() === fromKey || activeSessionIdRef.current === toSessionId) {
      // 一覧から先に同じ会話を開いた場合、読みかけの履歴で進行中の回答を上書きしない。
      sessionLoadAbortRef.current?.abort();
      setHistoryPendingId(null);
      setHistoryFailedId(null);
      setDraftProjectId(null);
      activeSessionIdRef.current = toSessionId;
      setActiveSessionId(toSessionId);
      setMessages(cachedMessages);
    }
  }

  return {
    resetMessages,
    diskMessagesRef,
    activeSessionId,
    setActiveSessionId,
    draftKeysRef,
    createdHere,
    draftKey,
    draftProjectId,
    draftProjectIdRef,
    messages,
    setMessages,
    historyFailedId,
    setHistoryFailedId,
    historyPendingId,
    setHistoryPendingId,
    activeSessionIdRef,
    sessionNavigationIntentRef,
    sessionLoadAbortRef,
    sessionMessagesRef,
    sessionSyncSeqRef,
    pendingPreviewReleasesRef,
    activeMessagesKey,
    draftKeyInUse,
    setDraftProjectId,
    enterDraft,
    replaceCachedMessages,
    bumpSessionSyncSeq,
    applyFetchedMessages,
    updateCachedMessages,
    migrateCachedMessages,
  };
}

export function useActiveSessionIdSync(activeSessionIdRef: RefObject<string | null>, activeSessionId: string | null) {
  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  // activeSessionIdRef は useMessageCache 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);
}
