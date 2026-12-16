import type { ActivityEvent } from "@/lib/chat-activity";
import { parseChatStreamDone, type ChatStreamDone } from "@/lib/chat-turn-done";
import { preloadProposalCard } from "@/lib/proposal-card-preload";
import { syncAutoAppliedProposal } from "@/lib/proposal-sync";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";

type ImageGenerating = { generatingImage: true };
type ChatStreamItem = ImageGenerating | { text: string } | { activity: ActivityEvent } | { done: ChatStreamDone };

// SSE の 1 行を読む。data は本文差分なら JSON 文字列、途中経過なら { activity }、画像生成の開始は { generatingImage: true }、回答の保存の完了なら { done }。
// 読み取れない（JSON でない）行は例外を投げる。知らない形のオブジェクトは null（新しい種類のイベントを足しても壊れない）。
function parseChatStreamItem(line: string): ChatStreamItem | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;

  const payload = trimmed.replace(/^data:\s*/, "");
  if (!payload || payload === "[DONE]") return null;

  const data = JSON.parse(payload) as unknown;
  if (typeof data === "string") return { text: data };
  if (!data || typeof data !== "object") return null;
  const record = data as { activity?: ActivityEvent; generatingImage?: unknown; done?: unknown };
  if (record.generatingImage === true) return { generatingImage: true };
  if (record.activity) return { activity: record.activity };
  const done = record.done === undefined ? null : parseChatStreamDone(record.done);
  return done ? { done } : null;
}

// 本文・途中経過・画像生成の開始を読み、完了イベントは除く。
export function parseChatStreamLine(line: string): string | ActivityEvent | ImageGenerating | null {
  const item = parseChatStreamItem(line);
  if (!item) return null;
  if ("text" in item) return item.text;
  if ("generatingImage" in item) return item;
  return "activity" in item ? item.activity : null;
}

// 画面へ流す間隔の下限。ネットワークの細かい差分ごとに描き直す（Markdown を読み直す）と重いので、ほぼ 1 フレームおきにまとめる。
export const STREAM_FLUSH_INTERVAL_MS = 32;
// 背景のタブなどで requestAnimationFrame が止まっていても、この時間で流す。
const STREAM_FLUSH_FALLBACK_MS = 120;

// 次に流す時を決める。ブラウザでは次の描画フレーム（requestAnimationFrame）に合わせ、止まっていれば予備のタイマーで流す。
// テスト（Node）など requestAnimationFrame が無いところではタイマーだけ。戻り値で取り消す。
export type StreamFlushScheduler = (flush: () => void, delayMs: number) => () => void;

const defaultScheduler: StreamFlushScheduler = (flush, delayMs) => {
  let settled = false;
  let frame: number | null = null;
  // フレームを待ち始めるタイマーと、予備のタイマー。
  const timers: ReturnType<typeof setTimeout>[] = [];
  const cancel = () => {
    settled = true;
    for (const timer of timers) clearTimeout(timer);
    if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
  };
  const run = () => {
    if (settled) return;
    cancel();
    flush();
  };
  timers.push(
    setTimeout(() => {
      if (typeof requestAnimationFrame !== "function" || typeof document === "undefined" || document.visibilityState === "hidden") run();
      else frame = requestAnimationFrame(run);
    }, delayMs),
    setTimeout(run, delayMs + STREAM_FLUSH_FALLBACK_MS),
  );
  return cancel;
};

// /api/chat の SSE ストリームを最後まで読み、本文差分と途中経過をまとめて渡す（最大でほぼ 1 フレームに 1 回）。
// receivedAt は、そのまとまりの最初の本文が届いた時刻（本文が無ければ最初のイベントの時刻）。「Thought for Ns」は
// まとめて流すまでの待ち時間を含まない。読み終えたとき・読み取りが失敗したとき（停止の中止を含む）は、待っていた分をすぐに流す。
// ストリーム途中で上流が失敗した場合は HTTP 200 のまま failure イベントが流れて正常終了するため、
// 呼び出し側が完了アニメーションではなくエラー状態を出すよう streamFailed で知らせる。
// done は回答を保存できたときにサーバーが最後に送る完了イベント（古いサーバー・失敗・停止では null）。
export async function readChatEventStream(
  stream: ReadableStream<Uint8Array>,
  onBatch: (chunk: string, activity: ActivityEvent[], receivedAt: number, generatingImage?: boolean) => void,
  options: { schedule?: StreamFlushScheduler; now?: () => number; isCurrent?: () => boolean } = {},
): Promise<{ streamFailed: boolean; done: ChatStreamDone | null }> {
  const schedule = options.schedule ?? defaultScheduler;
  const now = options.now ?? Date.now;
  // 回答のどこかで AI が提案を出すかもしれないので、読み始めたらカードの本体を先読みしておく。流れは最初のイベントで始まるので、
  // 考えの要約や本文を先に流すモデルなら、ツールの引数を書き上げる時間が猶予になる（提案のツールの開始イベントは実行の直前で、間に合わない）。
  if (typeof window !== "undefined") void preloadProposalCard();
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamFailed = false;
  let done: ChatStreamDone | null = null;

  // まだ画面へ流していない分。
  let pendingText = "";
  let pendingActivity: ActivityEvent[] = [];
  let pendingTextAt: number | null = null;
  let pendingFirstAt: number | null = null;
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  let cancelScheduled: (() => void) | null = null;

  const flush = (imageStartedAt?: number) => {
    cancelScheduled?.();
    cancelScheduled = null;
    if (!pendingText && !pendingActivity.length && imageStartedAt === undefined) return;
    const chunk = pendingText;
    const activity = pendingActivity;
    const receivedAt = pendingTextAt ?? imageStartedAt ?? pendingFirstAt ?? now();
    pendingText = "";
    pendingActivity = [];
    pendingTextAt = null;
    pendingFirstAt = null;
    lastFlushAt = now();
    if (imageStartedAt !== undefined) onBatch(chunk, activity, receivedAt, true);
    else onBatch(chunk, activity, receivedAt);
  };
  // タイマー・フレームから流したときの onBatch の失敗は、読み取りを止めて呼び出し側へ返す（読み取りの中で流していたときと同じ）。
  let flushError = null as { error: unknown } | null;
  const scheduledFlush = () => {
    try {
      flush();
    } catch (error) {
      flushError ??= { error };
      void reader.cancel().catch(() => {});
    }
  };

  const consumeEvents = (events: string[]) => {
    const receivedAt = now();
    for (const eventText of events) {
      for (const line of eventText.split(/\r?\n/)) {
        let item: ChatStreamItem | null;
        try {
          item = parseChatStreamItem(line);
        } catch {
          // 壊れた行だけ読み飛ばし、受信済みの本文は残す。
          streamFailed = true;
          continue;
        }
        if (!item) continue;
        if ("generatingImage" in item) {
          flush(receivedAt);
          continue;
        }
        try {
          if ("done" in item) {
            done = item.done;
          } else if ("text" in item) {
            if (!item.text) continue;
            pendingText += item.text;
            pendingTextAt ??= receivedAt;
            pendingFirstAt ??= receivedAt;
          } else {
            const event = item.activity;
            if (event.type === "failure") streamFailed = true;
            // 「自動適用」で適用済みの提案は、開いているページと一覧を読み直す（カードの「適用」と同じ）。すぐに行う。
            // Applied proposals can refresh pages before the UI receives a batch.
            if (typeof window !== "undefined" && (options.isCurrent?.() ?? true)) {
              if ((event.type === "proposal" || event.type === "create_proposal") && event.status === "applied" && event.autoApplied) {
                markWorkspacePageListMutated();
              }
              syncAutoAppliedProposal(event);
            }
            pendingActivity.push(event);
            pendingFirstAt ??= receivedAt;
          }
        } catch {
          streamFailed = true;
        }
      }
    }
    if ((pendingText || pendingActivity.length) && !cancelScheduled) {
      cancelScheduled = schedule(scheduledFlush, Math.max(0, lastFlushAt + STREAM_FLUSH_INTERVAL_MS - now()));
    }
  };

  try {
    while (true) {
      const { done: finished, value } = await reader.read();
      if (flushError) throw flushError.error;
      if (finished) {
        buffer += decoder.decode();
        if (buffer.trim()) consumeEvents(buffer.split(/\r?\n\r?\n/));
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? "";
      if (events.length) consumeEvents(events);
      // The server emits done only after commit. A reset after that frame
      // must not turn a delivered answer into a failed send.
      if (done) {
        void reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    // 正常終了でも、中止・通信の失敗でも、届いていた分は残さず流してから返す（呼び出し側は直後に片付けをする）。
    flush();
  }

  return { streamFailed, done };
}
