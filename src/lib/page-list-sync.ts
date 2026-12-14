import { useEffect, useState } from "react";
import { byPosition, pageProjectId, withPageProject } from "@/lib/list-order";
import type { NotePageSummary } from "@/types/notes";

// ワークスペースのページ一覧（GET /api/pages）を、同じブラウザの別タブ・別の端末での変更に追いつかせる。
// - 別タブへの知らせ：このタブがページ一覧を変えうる書き込みを終えたら（markWorkspacePageListMutated）、BroadcastChannel で
//   「一覧が変わった」とだけ送る（中身は送らない。受け取った側は自分の識別子でサーバーから読み直す）。
// - 読み直す時：別タブからの知らせ、タブ・ウィンドウへ戻った・通信が戻った（前回から一定時間たっていれば）、一覧を表示し始めた
//   （ワークスペース・分割表示を開いた）とき。定期的には読まない（ポーリングしない）。隠れているタブは印だけ付け、戻ったときに 1 回読む。
// - 回数：同時に 1 本だけ。続けて来た知らせはまとめ、フォーカスのあるタブは 1.5 秒、見えているだけのタブ（横に並べた別ウィンドウ）は
//   10 秒に 1 回まで。失敗したら 3 秒・10 秒後に 2 回だけ試し直し、その後は次のきっかけを待つ。次のきっかけ（試し直しを
//   待っていない・読んでいないときに来た知らせ・戻った・通信が戻った・表示し始めた）は、また 2 回まで試し直せる。読んでいる間・
//   試し直しを待っている間に来たきっかけは、その回にまとめる（回数を増やさない）。取り消し・古くなった・識別子が変わった読み込みは
//   試し直さない。

const CHANNEL_NAME = "notefable:page-list:v1";
const MESSAGE_TYPE = "page-list-changed";

export const PAGE_LIST_SYNC_TIMING = {
  // 続けて届いた知らせ・きっかけをまとめる待ち時間。
  debounceMs: 150,
  // 読み直しの最短間隔（フォーカスのあるタブ）。
  focusedIntervalMs: 1500,
  // 読み直しの最短間隔（見えているがフォーカスの無いタブ。横に並べた別ウィンドウで入力している間に読み直し続けない）。
  backgroundIntervalMs: 10_000,
  // タブへ戻った・通信が戻ったとき、知らせが無くても前回の読み込みからこれだけたっていれば読み直す（別の端末での変更を拾う）。
  foregroundMaxAgeMs: 5000,
  // 一覧を表示し始めたとき、前回の読み込みからこれだけたっていれば読み直す。
  activateMaxAgeMs: 2000,
  // 読み直しに失敗したときの試し直し（この後は次のきっかけを待つ）。
  failureRetryMs: [3000, 10_000] as readonly number[],
};

// ---- 別タブとの知らせ（BroadcastChannel） ----

let channel: BroadcastChannel | null = null;
let channelUnavailable = false;
const remoteListeners = new Set<() => void>();

function openChannel(): BroadcastChannel | null {
  if (channel || channelUnavailable) return channel;
  if (typeof window === "undefined" || typeof BroadcastChannel !== "function") return null;
  try {
    const opened = new BroadcastChannel(CHANNEL_NAME);
    // Node（テスト）の BroadcastChannel はプロセスを生かし続けるので外す。ブラウザには無い。
    (opened as BroadcastChannel & { unref?: () => void }).unref?.();
    opened.onmessage = (event: MessageEvent) => {
      const data: unknown = event.data;
      if (!data || typeof data !== "object" || (data as { type?: unknown }).type !== MESSAGE_TYPE) return;
      for (const listener of [...remoteListeners]) listener();
    };
    channel = opened;
  } catch {
    channelUnavailable = true;
  }
  return channel;
}

// このタブでページ一覧を変えうる書き込みが落ち着いた（成功・失敗を問わない）。同じブラウザの別タブに読み直してもらう。
export function announcePageListChanged() {
  const target = openChannel();
  if (!target) return;
  try {
    target.postMessage({ type: MESSAGE_TYPE });
  } catch { /* 知らせが届かなくても、戻ったときの読み直しで追いつく。 */ }
}

// 別タブからの「一覧が変わった」を受け取る（このタブ自身が送った知らせは届かない）。
export function subscribeRemotePageListChanges(listener: () => void): () => void {
  remoteListeners.add(listener);
  openChannel();
  return () => { remoteListeners.delete(listener); };
}

// テスト用：別タブから知らせが届いたことにする。
export function receiveRemotePageListChangeForTests() {
  for (const listener of [...remoteListeners]) listener();
}

export function resetPageListSyncForTests() {
  remoteListeners.clear();
  try { channel?.close(); } catch { /* 閉じられなくてもテストは続ける。 */ }
  channel = null;
  channelUnavailable = false;
}

// ---- いつ読み直すか ----

export type PageListRevalidateOutcome = "ok" | "failed" | "skipped";

type Timer = ReturnType<typeof setTimeout>;
type RevalidatorEnv = {
  now: () => number;
  isVisible: () => boolean;
  hasFocus: () => boolean;
};

const browserEnv: RevalidatorEnv = {
  now: () => Date.now(),
  isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
  hasFocus: () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus(),
};

export class PageListRevalidator {
  // dirty と started は同じ番号の列から取る。dirty の方が新しければ、最後に始めた読み込みより後に変わった（古い）。
  private seq = 0;
  private dirtySeq = 0;
  private startedSeq = 0;
  private lastStartedAt = Number.NEGATIVE_INFINITY;
  private running = false;
  private attached = true;
  private timer: Timer | null = null;
  private timerDue = 0;
  private failures = 0;
  private enabled = true;
  private run: () => Promise<PageListRevalidateOutcome>;
  private canRunNow: () => boolean;
  private readonly env: RevalidatorEnv;

  constructor(
    options: { run?: () => Promise<PageListRevalidateOutcome>; canRun?: () => boolean; env?: Partial<RevalidatorEnv> } = {},
  ) {
    this.run = options.run ?? (async () => "skipped");
    this.canRunNow = options.canRun ?? (() => false);
    this.env = { ...browserEnv, ...options.env };
  }

  // 読み直す手順と、今読み直してよいかの判定を差し替える（React の描画ごとに新しい関数が来る）。
  setSource(run: () => Promise<PageListRevalidateOutcome>, canRun: () => boolean) {
    this.run = run;
    this.canRunNow = canRun;
  }

  // 一覧を表示しているか。表示していない間は印だけ付ける。
  setEnabled(enabled: boolean) {
    this.enabled = enabled;
  }

  get stale() {
    return this.dirtySeq > this.startedSeq;
  }

  // 別タブが一覧を変えた。
  remoteChanged() {
    this.beginTrigger();
    this.markDirty();
    this.schedule();
  }

  // タブ・ウィンドウへ戻った、通信が戻った。
  foreground() {
    this.beginTrigger();
    if (!this.stale && this.env.now() - this.lastStartedAt >= PAGE_LIST_SYNC_TIMING.foregroundMaxAgeMs) this.markDirty();
    this.schedule();
  }

  // 一覧を表示し始めた（ワークスペース・分割表示を開いた）。
  activated() {
    this.beginTrigger();
    if (!this.stale && this.env.now() - this.lastStartedAt >= PAGE_LIST_SYNC_TIMING.activateMaxAgeMs) this.markDirty();
    this.schedule();
  }

  // 呼び出し側が一覧をまるごと読み始めた（初回の読み込みなど）。これより前の知らせは、この読み込みで追いつく。
  readStarted() {
    this.beginTrigger();
    this.markStarted();
  }

  // その読み込みが終わった：読んでいる間に届いた知らせがあれば読み直す。outcome を渡すと、失敗（非 2xx・通信エラー）を
  // ここの試し直しに乗せる（渡さない呼び出し側は、自分でエラーと再試行を出す）。
  readSettled(outcome?: PageListRevalidateOutcome) {
    if (outcome === "failed") {
      // こちらの読み直しが途中なら、その結果に任せる（読み終わったら古いままの印で追いつく）。
      if (this.running) this.markDirty();
      else this.failed();
      return;
    }
    if (outcome === "ok" && !this.running) this.failures = 0;
    this.schedule();
  }

  // 画面から外れた（React のアンマウント）。待っている読み直しをやめる。付け直されたら（StrictMode の付け直しなど）続ける。
  detach() {
    this.attached = false;
    this.clearTimer();
  }

  attach() {
    this.attached = true;
    this.schedule();
  }

  private markDirty() {
    this.dirtySeq = ++this.seq;
  }

  private markStarted() {
    this.startedSeq = ++this.seq;
    this.lastStartedAt = this.env.now();
  }

  // 新しいきっかけ：読んでいない・試し直しを待っていないなら、試し直しの回数を数え直す（前の回で使い切っていても）。
  // 読んでいる間・待っている間のきっかけはその回にまとめる。
  private beginTrigger() {
    if (!this.running && this.timer === null) this.failures = 0;
  }

  // 読み込みが失敗した：表示中の一覧はそのまま。古いままの印を付け直し、少し待って試し直す（回数を超えたら次のきっかけを待つ）。
  private failed() {
    this.markDirty();
    const retry = PAGE_LIST_SYNC_TIMING.failureRetryMs[this.failures];
    if (retry === undefined) return;
    this.failures += 1;
    this.schedule(retry);
  }

  private canRun() {
    return this.enabled && this.canRunNow();
  }

  private clearTimer() {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number = PAGE_LIST_SYNC_TIMING.debounceMs) {
    // 隠れている・一覧を出していない・読み込み前の間は印だけ残し、戻った・開いたときに読む。
    if (!this.attached || !this.stale || this.running || !this.canRun() || !this.env.isVisible()) return;
    const now = this.env.now();
    const interval = this.env.hasFocus() ? PAGE_LIST_SYNC_TIMING.focusedIntervalMs : PAGE_LIST_SYNC_TIMING.backgroundIntervalMs;
    const due = Math.max(now + delayMs, this.lastStartedAt + interval);
    if (this.timer !== null) {
      if (this.timerDue <= due) return;
      this.clearTimer();
    }
    this.timerDue = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fire();
    }, due - now);
  }

  private async fire() {
    if (!this.attached || !this.stale || this.running || !this.canRun() || !this.env.isVisible()) return;
    this.running = true;
    this.markStarted();
    let outcome: PageListRevalidateOutcome;
    try {
      outcome = await this.run();
    } catch {
      outcome = "failed";
    }
    this.running = false;
    if (outcome === "failed") {
      this.failed();
      return;
    }
    // 取り消し・古くなった・識別子が変わった（skipped）は試し直さない。回数も数え直さない（続く試し直しは同じ回の残りで）。
    if (outcome === "ok") this.failures = 0;
    // 読んでいる間に届いた知らせ（読んだ応答より後の変更かもしれない）に追いつく。
    this.schedule();
  }
}

// 別タブの知らせ・タブへ戻った・通信が戻った・表示し始めたときに run を呼ぶ（上の間隔と回数の決まりで）。
// canRun: 今読み直してよいか（読み込み済み・識別子が同じなど）。enabled が false の間は印だけ付ける。
// refreshOnEnable: enabled になったときに読み直すか（表示のたびに自分で読む部品は false）。
export function usePageListRevalidation({
  enabled,
  canRun,
  run,
  refreshOnEnable = true,
}: {
  enabled: boolean;
  canRun: () => boolean;
  run: () => Promise<PageListRevalidateOutcome>;
  refreshOnEnable?: boolean;
}): PageListRevalidator {
  const [revalidator] = useState(() => new PageListRevalidator());
  useEffect(() => {
    revalidator.setSource(run, canRun);
  }, [revalidator, run, canRun]);

  useEffect(() => {
    revalidator.attach();
    const offRemote = subscribeRemotePageListChanges(() => revalidator.remoteChanged());
    const onVisibility = () => { if (document.visibilityState === "visible") revalidator.foreground(); };
    const onForeground = () => revalidator.foreground();
    const onPageShow = (event: Event) => { if ((event as PageTransitionEvent).persisted) revalidator.foreground(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onForeground);
    window.addEventListener("online", onForeground);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      offRemote();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onForeground);
      window.removeEventListener("online", onForeground);
      window.removeEventListener("pageshow", onPageShow);
      revalidator.detach();
    };
  }, [revalidator]);

  useEffect(() => {
    revalidator.setEnabled(enabled);
    if (enabled && refreshOnEnable) revalidator.activated();
  }, [enabled, refreshOnEnable, revalidator]);

  return revalidator;
}

// ---- 読み直した一覧の合わせ方 ----

function sameRow(a: NotePageSummary, b: NotePageSummary) {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if ((a as Record<string, unknown>)[key] !== (b as Record<string, unknown>)[key]) return false;
  }
  return true;
}

// サーバーから読み直した一覧（fetched）を、いまの一覧（current）へ合わせる。before は読み始めた時点の一覧。
// - 読んでいる間にこのタブで変わった・加わった・消えた行（before と current で別の行）は、このタブの値のまま（古い応答で戻さない）。
// - keepLocal（開いているページ・開いている途中のページ・未保存や保存中の編集があるページ）は、題名・アイコン・表示設定などを
//   このタブの値のままにし、並び・プロジェクト・親だけサーバーに合わせる。サーバーに無くなっていても（別タブでゴミ箱へ）行を残す。
// - このタブの行の方が新しい版なら（保存の応答が先に届いた）、同じく中身はこのタブの値のまま。
// - それ以外はサーバーの行にそろえ、サーバーに無い行は外し、サーバーだけにある行は加える。
// 何も変わらなければ current をそのまま返す（描き直しと端末への書き込みを起こさない）。
export function mergeRevalidatedPages(
  before: ReadonlyMap<string, NotePageSummary>,
  current: readonly NotePageSummary[],
  fetched: readonly NotePageSummary[],
  keepLocal: (id: string) => boolean,
): NotePageSummary[] {
  const server = new Map(fetched.map((page) => [page.id, withPageProject(page)]));
  const next: NotePageSummary[] = [];
  const seen = new Set<string>();
  let changed = false;
  for (const local of current) {
    seen.add(local.id);
    const fresh = server.get(local.id);
    if (before.get(local.id) !== local) {
      next.push(local);
      continue;
    }
    const keep = keepLocal(local.id);
    if (!fresh) {
      if (keep) next.push(local);
      else changed = true;
      continue;
    }
    const merged = keep || local.version > fresh.version
      ? withPageProject({ ...local, position: fresh.position, parentId: fresh.parentId ?? null }, pageProjectId(fresh))
      : { ...fresh, kind: fresh.kind ?? local.kind };
    if (sameRow(local, merged)) {
      next.push(local);
    } else {
      next.push(merged);
      changed = true;
    }
  }
  for (const [id, fresh] of server) {
    // 読んでいる間にこのタブで消した行は戻さない。
    if (seen.has(id) || before.has(id)) continue;
    next.push(fresh);
    changed = true;
  }
  if (!changed) return current as NotePageSummary[];
  return next.sort(byPosition);
}
