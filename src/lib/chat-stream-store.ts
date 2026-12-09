// 生成中の回答の、届いた分（本文・途中経過・考えていた時間）を、画面の状態（React の state）の外に置く入れ物。
// 届いた差分（ほぼ 1 フレームに 1 回）ごとに会話全体の state を書き換えると、会話の画面がまるごと描き直される。
// ここに入れておけば、描き直すのは、この入れ物を読んでいる生成中の 1 件の発言（chat-message.tsx）だけになる。
// 回答が終わる（完了・失敗・停止）ときは、呼び出し側が届いた分を発言の一覧へ移してから、ここから消す（commit）。
//
// 中身は（会話のキー, 発言の ID）ごとに持つ。会話のキーは保存前の新しいチャットでは仮のキーで、会話の ID が決まったら移す（migrate）。
// 読む側（useSyncExternalStore）は発言の ID だけで読む：会話のキーが変わっても中身の参照は変わらず、描き直しも起きない。

import { applyActivityEvent, type ActivityEvent, type ActivityStep } from "@/lib/chat-activity";
import type { Message } from "@/types/chat";

// 生成中の回答の、ここまでに届いた分。発言の同じ名前の欄を置き換える。
export type LiveReply = {
  readonly content: string;
  readonly activity: ActivityStep[] | undefined;
  readonly thinkingMs: number | undefined;
};

export type ChatStreamStore = {
  // ある会話の、ある発言の届いた分。無ければ undefined。
  get(sessionKey: string, messageId: string): LiveReply | undefined;
  // 会話を問わず、発言の ID で読む（表示する側が使う）。
  find(messageId: string): LiveReply | undefined;
  // 届いた分を更新する。updater は今の値（無ければ undefined）から新しい値を作る。
  update(sessionKey: string, messageId: string, updater: (current: LiveReply | undefined) => LiveReply): void;
  // 消して、消した値を返す。
  remove(sessionKey: string, messageId: string): LiveReply | undefined;
  // 会話のキーが変わったとき（新しいチャットの会話 ID が決まった）、その会話の分をすべて新しいキーへ移す。
  migrate(fromKey: string, toKey: string): void;
  // その会話に生成中の分があるか。
  hasSession(sessionKey: string): boolean;
  // 発言の一覧に、その会話の届いた分を重ねたもの。重ねるものが無ければ同じ配列を返す。元の配列と発言は変えない。
  merge(sessionKey: string, messages: Message[]): Message[];
  // 発言の ID ごとの購読。その発言の値が変わったときだけ呼ばれる。
  subscribe(messageId: string, listener: () => void): () => void;
};

// 発言から、届いた分として置き換える欄を取り出す（最初の差分が届く前の値）。
export function liveReplyOf(message: Pick<Message, "content" | "activity" | "thinkingMs"> | undefined): LiveReply {
  return { content: message?.content ?? "", activity: message?.activity, thinkingMs: message?.thinkingMs };
}

// 届いた 1 回分（本文の差分と途中経過のイベント）を足す。elapsedMs は、送信を始めてからこの回の最初の本文が届くまでの時間。
// 本文が届き始めた時点までを「考えていた時間」として残す。
export function appendLiveReply(current: LiveReply, chunk: string, events: readonly ActivityEvent[], elapsedMs: number): LiveReply {
  return {
    content: current.content + chunk,
    activity: events.length ? events.reduce(applyActivityEvent, current.activity ?? []) : current.activity,
    thinkingMs: current.thinkingMs ?? (chunk ? elapsedMs : undefined),
  };
}

export function withLiveReply(message: Message, live: LiveReply): Message {
  return { ...message, content: live.content, activity: live.activity, thinkingMs: live.thinkingMs };
}

// 回答が何か出し始めたか（本文か、編集・新規ページの提案）。AI キャラクターの「考え中」→「返答中」の切り替えに使う。
export function liveReplyHasOutput(live: LiveReply | undefined) {
  return Boolean(live && (live.content.length > 0 || live.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal")));
}

export function createChatStreamStore(): ChatStreamStore {
  const sessions = new Map<string, Map<string, LiveReply>>();
  // 発言の ID → 会話のキー。
  const owners = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();

  function notify(messageId: string) {
    const set = listeners.get(messageId);
    if (!set) return;
    for (const listener of [...set]) listener();
  }

  function detach(messageId: string) {
    const owner = owners.get(messageId);
    if (owner === undefined) return undefined;
    owners.delete(messageId);
    const entries = sessions.get(owner);
    const value = entries?.get(messageId);
    entries?.delete(messageId);
    if (entries && entries.size === 0) sessions.delete(owner);
    return value;
  }

  return {
    get(sessionKey, messageId) {
      return sessions.get(sessionKey)?.get(messageId);
    },
    find(messageId) {
      const owner = owners.get(messageId);
      return owner === undefined ? undefined : sessions.get(owner)?.get(messageId);
    },
    update(sessionKey, messageId, updater) {
      const owner = owners.get(messageId);
      const current = owner === sessionKey ? sessions.get(sessionKey)?.get(messageId) : undefined;
      // 別の会話のキーで持っていたら（ふつうは起きない）、この会話の分として持ち直す。
      if (owner !== undefined && owner !== sessionKey) detach(messageId);
      const next = updater(current);
      let entries = sessions.get(sessionKey);
      if (!entries) {
        entries = new Map();
        sessions.set(sessionKey, entries);
      }
      entries.set(messageId, next);
      owners.set(messageId, sessionKey);
      if (next !== current) notify(messageId);
    },
    remove(sessionKey, messageId) {
      if (owners.get(messageId) !== sessionKey) return undefined;
      const value = detach(messageId);
      notify(messageId);
      return value;
    },
    migrate(fromKey, toKey) {
      if (fromKey === toKey) return;
      const moving = sessions.get(fromKey);
      if (!moving) return;
      sessions.delete(fromKey);
      let target = sessions.get(toKey);
      if (!target) {
        target = new Map();
        sessions.set(toKey, target);
      }
      for (const [messageId, value] of moving) {
        target.set(messageId, value);
        owners.set(messageId, toKey);
      }
      // 発言の ID で読む側の値は変わらないので、知らせない（描き直さない）。
    },
    hasSession(sessionKey) {
      return (sessions.get(sessionKey)?.size ?? 0) > 0;
    },
    merge(sessionKey, messages) {
      const entries = sessions.get(sessionKey);
      if (!entries?.size) return messages;
      let changed = false;
      const merged = messages.map((message) => {
        const live = entries.get(message.id);
        if (!live) return message;
        changed = true;
        return withLiveReply(message, live);
      });
      return changed ? merged : messages;
    },
    subscribe(messageId, listener) {
      let set = listeners.get(messageId);
      if (!set) {
        set = new Set();
        listeners.set(messageId, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(messageId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(messageId);
      };
    },
  };
}
