import { splitQuotedMessage } from "@/lib/chat-quote";
import type { Session } from "@/types/chat";
import { draftMessagesKey, NEW_SESSION_MESSAGES_KEY } from "./helpers";

// 新しいチャットは、最初の発言を送るまで会話を作らない（ChatGPT・Claude と同じ）。「New chat」とプロジェクトのページは入力欄を開くだけで、
// 会話は最初の送信でサーバーが発言と一緒に作る（/api/chat の X-Session-Id、/api/images の sessionId で ID が届く）。
// ID が届くまでは、下書きのキーで発言の表示・停止・裏での続行を扱う。届いたら会話 ID へ移す（page.tsx の migrateCachedMessages）。

// 下書きのキーを配る。最初の送信を待っている下書き（使用中のキー）があるときに「New chat」を押したら、次の下書きには新しいキーを渡し、
// 待っている送信の発言・停止・ID の受け取りが、次の下書きと混ざらないようにする。使っていないキーはそのまま使い回す。
export class DraftKeys {
  private sequence = 0;
  current = NEW_SESSION_MESSAGES_KEY;

  // 今のキーが使用中なら新しいキーに替える。替えたら true。
  renew(inUse: (key: string) => boolean) {
    if (!inUse(this.current)) return false;
    this.sequence += 1;
    this.current = draftMessagesKey(this.sequence);
    return true;
  }
}

// /api/chat・/api/images へ送る会話の宛先。既存の会話は sessionId だけ。下書きは sessionId を送らず、
// プロジェクトの中の下書きならその projectId を送る（サーバーがそのプロジェクトの中に会話を作る。既存の会話への送信では読まれない）。
export function appendChatTarget(body: FormData, target: { sessionId: string | null; projectId: string | null }) {
  if (target.sessionId) body.append("sessionId", target.sessionId);
  else if (target.projectId) body.append("projectId", target.projectId);
}

// サーバーが新しい会話に付ける仮タイトル（src/app/api/chat/wire.ts の makeTitle と同じ規則。引用は外し、42 文字まで）。
export function placeholderChatTitle(message: string) {
  const compact = splitQuotedMessage(message).body.replace(/\s+/g, " ").trim();
  return compact.length > 42 ? `${compact.slice(0, 42)}...` : compact || "New chat";
}

// 最初の送信が受け付けられた（会話 ID が届いた）下書きの、一覧の行。一覧の読み直しを待たずに出し、届いた一覧で置き換わる。
// 並びはサーバーの新しい会話と同じ（ピン留めなし・position 0・いま更新）。
export function acceptedDraftSession(id: string, message: string, projectId: string | null, now = new Date()): Session {
  const at = now.toISOString();
  return { id, title: placeholderChatTitle(message), icon: null, pinned: false, position: 0, projectId, createdAt: at, updatedAt: at };
}

// 新しい会話の ID をアドレスに反映する。別の画面・外から来たリンクは横取りしない。
export function updateDraftChatUrl(url: URL, target: string | null, createdHere: ReadonlySet<string>) {
  const old = url.searchParams.get("chat");
  if (url.searchParams.get("view") === "pages" || (old && !createdHere.has(old)) || old === target) return false;
  if (target) url.searchParams.set("chat", target);
  else url.searchParams.delete("chat");
  return true;
}
