import { CHUNK_LOAD_FAILED_MESSAGE, isChunkLoadFailedMessage } from "@/lib/chunk-load-error";
import { msg } from "@/lib/i18n/translate";
import { StorageLimitError } from "@/lib/usage-plans";

// 入力欄に添付したファイルを、送信を待たずにその場で 1 件ずつ上げる（ChatGPT と同じ）。送信時には上げ終わった凭证を渡すだけ。
// Android（ui/EagerUploads.kt）・iOS（Core/Chat/EagerUploads.swift）も同じ状態と規則で動く。

// 添付 1 件の状態。uploading の progress は 0–100、分からないあいだ（凭证の取得中・進み具合を返さない小さいファイル）は null。
export type EagerUploadState =
  | { status: "uploading"; progress: number | null }
  | { status: "ready"; ticket: string; path: string; uploadedAt: number }
  | { status: "failed"; error: string; storageLimit: StorageLimitError | null };

export type ReadyUpload = Extract<EagerUploadState, { status: "ready" }>;
// 送信が持っていった凭证（送る前にやめたら reattach で戻す）。generation は持っていったときの身元の世代（dispose で進む）。
export type DetachedUploads = ReadonlyMap<string, { file: File; state: ReadyUpload; generation: number }>;

export type EagerUploader = (
  file: File,
  options: { signal: AbortSignal; onProgress: (percentage: number) => void },
) => Promise<{ ticket: string; path: string }>;

// 同時に上げる件数。多すぎると 1 件ずつの進みが遅く見え、回線も詰まる。
export const EAGER_UPLOAD_CONCURRENCY = 3;
// 凭证の有効期限は 1 時間（chat-upload-ticket.ts）。45 分を過ぎたものは送る前に上げ直し、"Attachment expired" で断られないようにする。
export const EAGER_UPLOAD_MAX_AGE_MS = 45 * 60 * 1000;

type Attempt = { controller: AbortController; started: boolean };
type Entry = { file: File; state: EagerUploadState; attempt: Attempt | null };

export type PrepareSendResult =
  | { ok: true; tickets: string[] }
  | { ok: false; reason: "failed" | "removed" };

const EMPTY: ReadonlyMap<string, EagerUploadState> = new Map();

export class EagerUploads {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: string[] = [];
  // 送信が持っていった凭证の添付（送信が片付けるので、ここでは消さない・上げ直さない）。
  private readonly owned = new Set<string>();
  private readonly listeners = new Set<() => void>();
  // 状態（uploading / ready / failed や登録の有無）が変わったときだけ知らせる購読。進み具合（%）だけの変化では呼ばない。
  private readonly statusListeners = new Set<() => void>();
  // 添付 ID ごとの購読。その添付の進み具合・状態が変わったときだけ呼ばれる。
  private readonly fileListeners = new Map<string, Set<() => void>>();
  private snapshot: ReadonlyMap<string, EagerUploadState> = EMPTY;
  private snapshotDirty = false;
  private active = 0;
  private disposed = false;
  // dispose（画面を離れる・身元が変わる）のたびに進める。前の世代で持っていった凭证は、戻さずに片付ける。
  private generation = 0;

  constructor(private readonly options: {
    upload: EagerUploader;
    cleanup: (tickets: string[]) => void;
    concurrency?: number;
    now?: () => number;
    onStorageLimit?: (error: StorageLimitError) => void;
  }) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  // 状態（登録・完了・失敗・再試行・削除・片付け）が変わったときだけ知らせる購読。進み具合の更新では呼ばない。
  subscribeStatus = (listener: () => void) => {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  };

  // 添付 1 件だけの購読。その添付の進み具合・状態が変わったときだけ呼ばれる。
  subscribeFile = (id: string, listener: () => void) => {
    let set = this.fileListeners.get(id);
    if (!set) {
      set = new Set();
      this.fileListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      const current = this.fileListeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.fileListeners.delete(id);
    };
  };

  getSnapshot = () => {
    if (this.snapshotDirty) {
      const next = new Map<string, EagerUploadState>();
      for (const [id, entry] of this.entries) next.set(id, entry.state);
      this.snapshot = next;
      this.snapshotDirty = false;
    }
    return this.snapshot;
  };

  static emptySnapshot = () => EMPTY;

  static emptyFileSnapshot = (): EagerUploadState | undefined => undefined;

  get(id: string) {
    return this.entries.get(id)?.state;
  }

  // 画面を開き直したとき（開発時の StrictMode の付け外しを含む）に、片付け済みの状態から使えるように戻す。
  activate() {
    this.disposed = false;
  }

  // 選んだ・貼った・落とした・戻ってきた添付を上げ始める。すでに状態がある添付、送信中の添付は何もしない。
  start(id: string, file: File) {
    if (this.disposed || this.entries.has(id) || this.owned.has(id)) return;
    this.entries.set(id, { file, state: { status: "uploading", progress: null }, attempt: null });
    this.queue.push(id);
    this.changed([id], true);
    this.pump();
  }

  // 失敗したタイルの再試行。その 1 件だけを上げ直す。
  retry(id: string) {
    const entry = this.entries.get(id);
    if (this.disposed || !entry || entry.state.status !== "failed") return;
    entry.state = { status: "uploading", progress: null };
    entry.attempt = null;
    this.queue.push(id);
    this.changed([id], true);
    this.pump();
  }

  // × で外したとき。上げている途中なら止め、上げ終わっていれば一時ファイルを消す（止めるのと完了が行き違っても、完了側で消す）。
  remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.dropFromQueue(id);
    entry.attempt?.controller.abort();
    if (entry.state.status === "ready") this.options.cleanup([entry.state.ticket]);
    this.changed([id], true);
  }

  // 入力欄の添付一覧に合わせる：外れた添付は片付け、まだ状態の無い添付は（使えるものだけ）上げ始める。
  // 今のモデルで使えない添付（読めない画像など）は上げず、使えるモデルに戻したときに上げる。
  sync(files: ReadonlyArray<{ id: string; file: File }>, eligible: (file: File) => boolean) {
    const present = new Set(files.map((item) => item.id));
    for (const id of [...this.entries.keys()]) if (!present.has(id)) this.remove(id);
    for (const { id, file } of files) if (eligible(file)) this.start(id, file);
  }

  // 送信ボタンを押せるか：全部上げ終わっている（上げている途中・失敗・未着手が無い）。
  allReady(ids: Iterable<string>) {
    for (const id of ids) if (this.entries.get(id)?.state.status !== "ready") return false;
    return true;
  }

  // 送信ボタンを止める理由になる添付があるか（上げている途中・失敗・まだ上げていない）。
  hasPending(ids: Iterable<string>) {
    return !this.allReady(ids);
  }

  // 送信の前に待つものがあるか（上げている途中、または古くなって上げ直す凭证）。画面は「準備中」を出す。
  needsWait(ids: Iterable<string>, maxAgeMs = EAGER_UPLOAD_MAX_AGE_MS) {
    const now = this.now();
    for (const id of ids) {
      const state = this.entries.get(id)?.state;
      if (state?.status === "uploading") return true;
      if (state?.status === "ready" && now - state.uploadedAt > maxAgeMs) return true;
    }
    return false;
  }

  // この添付の凭证をいま送信が持っているか（送る中身は確定しているので、入力欄から外さない）。
  isSending(id: string) {
    return this.owned.has(id);
  }

  // 送信の直前：古くなった凭证を上げ直し、全部が上げ終わるのを待って、添付の順に凭证を返す。
  // 途中で失敗した・外された添付があれば送らない（本文と添付は入力欄に残る）。
  async prepareSend(ids: readonly string[], maxAgeMs = EAGER_UPLOAD_MAX_AGE_MS): Promise<PrepareSendResult> {
    // 失敗した添付があれば、何も上げ直さずにやめる（上げ直しを並べたまま戻ると、誰も始めない）。
    if (ids.some((id) => this.entries.get(id)?.state.status === "failed")) return { ok: false, reason: "failed" };
    const now = this.now();
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry?.state.status === "ready" && now - entry.state.uploadedAt > maxAgeMs) {
        this.options.cleanup([entry.state.ticket]);
        entry.state = { status: "uploading", progress: null };
        entry.attempt = null;
        this.queue.push(id);
        this.changed([id], true);
      }
    }
    this.pump();
    await this.waitUntil(() => ids.every((id) => {
      const status = this.entries.get(id)?.state.status;
      return status !== "uploading";
    }));
    const tickets: string[] = [];
    for (const id of ids) {
      const state = this.entries.get(id)?.state;
      if (!state) return { ok: false, reason: "removed" };
      if (state.status !== "ready") return { ok: false, reason: "failed" };
      tickets.push(state.ticket);
    }
    return { ok: true, tickets };
  }

  // 送信が凭证を持っていく。以後この添付を × で外しても一時ファイルは消さない（送信が使って、送信が片付ける）。
  detach(ids: readonly string[]): DetachedUploads {
    const taken = new Map<string, { file: File; state: ReadyUpload; generation: number }>();
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry?.state.status !== "ready") continue;
      taken.set(id, { file: entry.file, state: entry.state, generation: this.generation });
      this.entries.delete(id);
      this.owned.add(id);
    }
    if (taken.size) this.changed(taken.keys(), true);
    return taken;
  }

  // 送る前にやめた（会話を作れなかった・別の会話へ移った）：まだ入力欄にある添付へ凭证を戻し、外された分は片付ける。
  // 待つ間に身元が変わった（別タブでログインなど）凭证は前の身元のものなので戻さず、入力欄に残っていれば今の身元で上げ直す。
  reattach(taken: DetachedUploads, present: (id: string) => boolean) {
    const orphaned: string[] = [];
    const restart: Array<[string, File]> = [];
    const restored: string[] = [];
    for (const [id, { file, state, generation }] of taken) {
      this.owned.delete(id);
      const keep = !this.disposed && present(id) && !this.entries.has(id);
      if (keep && generation === this.generation) {
        this.entries.set(id, { file, state, attempt: null });
        restored.push(id);
        continue;
      }
      orphaned.push(state.ticket);
      if (keep) restart.push([id, file]);
    }
    for (const [id, file] of restart) this.start(id, file);
    if (orphaned.length) this.options.cleanup(orphaned);
    this.changed(restored, restored.length > 0);
  }

  // 送信が終わった。断られて入力欄へ戻った添付は、凭证がもう使われた（サーバーが消した）ので、次の sync で上げ直す。
  release(ids: Iterable<string>) {
    for (const id of ids) this.owned.delete(id);
  }

  // 画面を離れる・身元が変わる：上げている途中のものは止め、上げ終わった一時ファイルは消す。
  dispose() {
    this.disposed = true;
    this.generation += 1;
    const ids = [...this.entries.keys()];
    const tickets: string[] = [];
    for (const entry of this.entries.values()) {
      entry.attempt?.controller.abort();
      if (entry.state.status === "ready") tickets.push(entry.state.ticket);
    }
    this.entries.clear();
    this.queue.length = 0;
    if (tickets.length) this.options.cleanup(tickets);
    this.changed(ids, ids.length > 0);
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private dropFromQueue(id: string) {
    const index = this.queue.indexOf(id);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private pump() {
    const limit = Math.max(1, this.options.concurrency ?? EAGER_UPLOAD_CONCURRENCY);
    while (!this.disposed && this.active < limit && this.queue.length) {
      const id = this.queue.shift()!;
      const entry = this.entries.get(id);
      if (!entry || entry.state.status !== "uploading" || entry.attempt?.started) continue;
      const attempt: Attempt = { controller: new AbortController(), started: true };
      entry.attempt = attempt;
      this.active += 1;
      void this.run(id, entry.file, attempt).finally(() => {
        this.active -= 1;
        this.pump();
      });
    }
  }

  private async run(id: string, file: File, attempt: Attempt) {
    const current = () => {
      const entry = this.entries.get(id);
      return entry && entry.attempt === attempt ? entry : null;
    };
    try {
      const result = await this.options.upload(file, {
        signal: attempt.controller.signal,
        onProgress: (percentage) => {
          const entry = current();
          if (!entry || entry.state.status !== "uploading") return;
          const progress = Math.max(0, Math.min(100, Math.round(percentage)));
          if (entry.state.progress === progress) return;
          entry.state = { status: "uploading", progress };
          this.changed([id], false);
        },
      });
      const entry = current();
      // 外された・やり直された・片付けられたあとに上がり終わった：使われない一時ファイルを消す。
      if (!entry || attempt.controller.signal.aborted) {
        this.options.cleanup([result.ticket]);
        return;
      }
      entry.state = { status: "ready", ticket: result.ticket, path: result.path, uploadedAt: this.now() };
      entry.attempt = null;
      this.changed([id], true);
    } catch (error) {
      const entry = current();
      if (!entry || attempt.controller.signal.aborted) return;
      const storageLimit = error instanceof StorageLimitError ? error : null;
      entry.state = {
        status: "failed",
        error: error instanceof Error && error.message ? error.message : msg("Attachment upload failed. Please try again."),
        storageLimit,
      };
      entry.attempt = null;
      this.changed([id], true);
      if (storageLimit) this.options.onStorageLimit?.(storageLimit);
    }
  }

  private waitUntil(done: () => boolean) {
    if (done()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const unsubscribe = this.subscribeStatus(() => {
        if (!done()) return;
        unsubscribe();
        resolve();
      });
    });
  }

  private changed(ids: Iterable<string>, statusChanged: boolean) {
    this.snapshotDirty = true;
    for (const listener of [...this.listeners]) listener();
    if (statusChanged) {
      for (const listener of [...this.statusListeners]) listener();
    }
    for (const id of ids) {
      const set = this.fileListeners.get(id);
      if (!set) continue;
      for (const listener of [...set]) listener();
    }
  }
}

// 容量不足（413 storage_limit）で失敗した添付があれば、その内容。送信しようとしたとき容量の案内を出し直すのに使う。
export function failedStorageLimit(states: Iterable<EagerUploadState | undefined>) {
  for (const state of states) if (state?.status === "failed" && state.storageLimit) return state.storageLimit;
  return null;
}

// 失敗した添付で送れないときの文。アップロードのコードをダウンロードできずに失敗した添付があれば、再試行は効かないので
// 再読み込みを勧める（chunk-load-error.ts）。
export function failedUploadMessage(states: Iterable<EagerUploadState | undefined>) {
  for (const state of states) if (state?.status === "failed" && isChunkLoadFailedMessage(state.error)) return CHUNK_LOAD_FAILED_MESSAGE;
  return msg("Attachment upload failed. Please try again.");
}

// 送信ボタンを止める理由になる添付があるか（上げている途中・失敗・まだ上げていない）。
export function hasPendingUploads(snapshot: ReadonlyMap<string, EagerUploadState>, ids: Iterable<string>) {
  for (const id of ids) if (snapshot.get(id)?.status !== "ready") return true;
  return false;
}
