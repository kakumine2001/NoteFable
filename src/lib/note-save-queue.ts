import { INVALID_NOTE_BLOCK, MAX_PAGE_VERSION, noteContentOf } from "@/lib/note-document";
import { NoteUploads } from "@/lib/note-image-uploads";
import { isCanvasKind, pageKindOf, type PageKind } from "@/lib/page-kinds";
import { sameJson } from "@/lib/same-json";
import type { NoteContent, NotePage, NoteSaveStatus } from "@/types/notes";
import { msg } from "@/lib/i18n/translate";

export class NoteSaveError extends Error {
  constructor(message: string, public status: number, public latest?: NotePage) { super(message); }
}

const networkSaveErrors = new WeakSet<object>();

// fetch() の通信失敗（オフライン・切断。fetch は TypeError で失敗する）に印を付ける。中断（AbortError）や HTTP 応答エラーは対象外。
// 元のエラー型やメッセージを変えないため、呼び出し側のエラー表示・翻訳と両立する。
export function markNetworkSaveError<T>(error: T): T {
  if (error instanceof TypeError) networkSaveErrors.add(error);
  return error;
}

export function isNetworkSaveError(error: unknown): boolean {
  if (error instanceof NoteSaveError) return false;
  return typeof error === "object" && error !== null && networkSaveErrors.has(error);
}

// online の直後は DNS などがまだ整わず再試行が通信断で失敗することがある。その場合に限り、間を空けて最大でこの回数だけやり直す
// （それでも失敗したら次の online か手動の再試行を待つ。無限には繰り返さない）。
export const ONLINE_FOLLOW_UP_DELAYS_MS = [2000, 8000] as const;

function isOnline() {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

export type NoteSaveQueueOptions = {
  // 自動再試行してよいか（同一ユーザー識別子のままかなど）を毎回確認する。
  canAutoRetry?: () => boolean;
  // 409 のとき、サーバーにある最新のページを本体まで含めて返す（ノートは 409 の応答に全体が入る。ホワイトボード・スライドは読み直す）。
  // 読めなければ undefined（いつもどおり衝突にする）。
  conflictPage?: (error: NoteSaveError) => Promise<NotePage | undefined>;
  // 通信断で応答を失った送信をブラウザ側にも残し、閉じて開き直したときに
  // 「同一識別子・同一ページ・同一基準版・完全一致」のときだけ偽の衝突を防ぐ。
  onUnconfirmedSave?: (content: NoteContent, version: number, recoveryId: string) => void;
  onClearUnconfirmed?: (recoveryId: string) => void;
  matchesUnconfirmedSave?: (page: NotePage, baseVersion: number, recoveryId: string) => boolean;
};

// 通信断で失敗した保存のうち、届いたかもしれないものを覚えておく数（同じ版から送ったもの。最初の 1 件と最近のもの）。
const MAX_UNCONFIRMED_SAVES = 4;

// 書式を直してから復元した場合、修復後に一致しても元の下書きが保存済みとは言えない。
// この印は復元時だけ使い、次の保存リクエストや端末の下書きには含めない。
export type NoteDraft = NoteContent & { version: number; repaired?: true; recoveryId?: string; copyRequestId?: string; editId?: string };

function localId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// 保存したときにサーバーに残る形で、下書きとページの中身が同じか。題名はサーバーと同じく前後の空白を除き、空なら Untitled。
// アイコン・カバー・カバー位置・ブロック（書式・入れ子・属性・ID まで）・ホワイトボード / スライドの本体をすべて比べる。
// 版番号は比べない（同じ中身をもう一度保存しても、サーバーに残るものは変わらない）。
export function sameSavedContent(left: NoteContent, right: NoteContent): boolean {
  const a = noteContentOf(left);
  const b = noteContentOf(right);
  const title = (value: string) => value.trim() || "Untitled";
  return title(a.title) === title(b.title) && a.icon === b.icon && a.cover === b.cover && a.coverPosition === b.coverPosition
    && sameJson(a.blocks, b.blocks) && sameJson(a.data, b.data);
}

function isValidVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_PAGE_VERSION;
}

// このページを、下書きがもう保存されている証拠にしてよいか。版がどちらも正しい整数で、ページが下書きの元にした版と同じか
// それより新しく、中身も同じときだけ。下書きより古い版のページ（先読み・端末キャッシュに残った古い本文）は、中身が同じでも
// 証拠にしない：下書きの元になった新しい版が別の中身で保存されていて、下書きはそれを取り消した編集かもしれない。
export function draftSavedIn(draft: NoteDraft, page: NotePage): boolean {
  return !draft.repaired && isValidVersion(draft.version) && isValidVersion(page.version) && draft.version <= page.version && sameSavedContent(draft, page);
}

// 保存キューのその時点の不変スナップショット。
// 描画コードは NoteQueueHandle の生フィールドを読めず、必ず useNoteQueueSnapshot / useNoteQueueSelector で購読する。
export type NoteQueueSnapshot = Readonly<{
  page: NotePage;
  content: NoteContent;
  version: number;
  status: NoteSaveStatus;
  uploadIds: ReadonlySet<string>;
  error: string;
  latest: NotePage | undefined;
  gone: boolean;
  generation: number;
  dirty: boolean;
  hasRejectedBlocks: boolean;
}>;

// 画面側へ渡す保存キューの狭いハンドル。
// 変化する状態を生プロパティとして公開しないことで、購読し忘れによる古い値の描画を型で防ぐ。
export interface NoteQueueHandle {
  // キューの寿命中ずっと変わらないページ ID と種類。
  readonly pageId: string;
  readonly kind: PageKind;
  readonly uploads: Pick<NoteUploads, "begin" | "beginBatch" | "targetFor">;
  isCurrentGeneration(generation: number): boolean;
  canFinishUpload(generation: number): boolean;
  edit(content: NoteContent): void;
  flush(): Promise<boolean>;
  // イベントハンドラ（クリック・送信・履歴復元・ネイティブ橋渡し等）でその瞬間の値を読むための同期読み取り。
  // 描画本体（render）や effect の依存配列では使わず、必ず useNoteQueueSnapshot / useNoteQueueSelector を使う。
  readCurrent(): NoteQueueSnapshot;
  // 変化の通知を受ける購読。通常は useNoteQueueSnapshot / useNoteQueueSelector 経由で使う。
  subscribe(listener: () => void): () => void;
}

// 離脱保存（Service Worker / keepalive）の結果を待つ上限。届かない（SW が止められた・ページが凍結された）ときは、
// これを過ぎたらキュー自身が送り直す（同じ内容の再送はサーバーの alreadySaved / 本体ハッシュ / 下の確認で成功扱いになる）。
export const EXTERNAL_SAVE_WAIT_MS = 15_000;

// 離脱保存がキューの外で送った（かもしれない）保存。outcome は結果をキューへ反映し終えたら解決する。
type ExternalSave = { revision: number; outcome: Promise<unknown> };
// キューの知らないところでサーバーに確定したかもしれない内容（離脱保存で送った・閉じる直前のタブが送った下書き）。
// version はその内容を送ったときの基準の版。この版で 409 になったら、まずこの内容がすでに保存済みかを確かめる。
type CommitCandidate = { content: NoteContent; version: number };
const MAX_COMMIT_CANDIDATES = 4;

const SNAPSHOT_KEYS = ["page", "content", "version", "status", "uploadIds", "error", "latest", "gone", "generation", "dirty", "hasRejectedBlocks"] as const satisfies readonly (keyof NoteQueueSnapshot)[];

export class NoteSaveQueue implements NoteQueueHandle {
  readonly pageId: string;
  readonly kind: PageKind;
  content: NoteContent;
  version: number;
  readonly uploads = new NoteUploads(this);
  get uploadIds() { return this.uploads.blockIds; }
  // dirty は送信可能な本文の差分だけ。空ブロックの保存が済んでもファイルはまだ下書きにもない。
  private bodyStatus: NoteSaveStatus = "saved";
  get status(): NoteSaveStatus {
    return this.bodyStatus === "saved" && this.uploadIds.size ? "pending" : this.bodyStatus;
  }
  set status(value: NoteSaveStatus) { this.bodyStatus = value; }
  error = "";
  latest?: NotePage;
  // 最後の保存が 404（別の端末でゴミ箱に入れた・完全に削除した）で失敗した。再送しても通らない。
  gone = false;
  // サーバーの版で中身を置き換えた回数（loadLatest：最新の版を読む・版の復元・別の場所での変更）。置き換える前に開いていた
  // エディターが閉じる時に渡してくる古い変更を、これで見分けて捨てる（NotesWorkspace）。
  generation = 0;
  private revision = 0;
  private savedRevision = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private flight?: Promise<boolean>;
  private inFlightState?: { content: NoteContent; revision: number; version: number };
  // 結果待ちの離脱保存。待っている間はキュー自身の保存を送らない（同じ版の二重送信と、それによる偽の 409 を防ぐ）。
  private external?: ExternalSave;
  private wakeExternal?: () => void;
  private commitCandidates: CommitCandidate[] = [];
  // 今の error / conflict の原因になった保存のリビジョン（離脱保存の古い結果で新しい失敗・衝突を消さない、またその逆）。
  private failedRevision = 0;
  private recoveredBaseVersion?: number;
  private failedStatus?: number;
  // 現在のノート本文が 400 で明示的に拒否された場合だけ、ゴミ箱に移す際に下書き破棄を選べる。
  get hasRejectedBlocks() {
    return this.kind === "note" && this.status === "error" && this.dirty && this.failedRevision === this.revision
      && this.failedStatus === 400 && this.error === INVALID_NOTE_BLOCK;
  }
  // 別の操作でページがゴミ箱に入った（AI の提案を元に戻した）。残っている保存は送らない（404 になり、一覧に戻してしまう）。
  private disposed = false;
  // 直前の保存失敗が通信断によるもので、次の online イベントで 1 回だけ自動再試行してよいか。
  private retryOnOnline = false;
  // online イベントを受け取った回数（送信中に先に online が届いた競合を検出するために使う）。
  private onlineEpoch = 0;
  // 直前の online に続けてまだ行える間隔つき再試行の回数（ONLINE_FOLLOW_UP_DELAYS_MS）と、その予約。
  private onlineFollowUps = 0;
  private onlineTimer?: ReturnType<typeof setTimeout>;
  private canAutoRetry: () => boolean;
  private conflictPage: (error: NoteSaveError) => Promise<NotePage | undefined>;
  private onUnconfirmedSave?: NoteSaveQueueOptions["onUnconfirmedSave"];
  private onClearUnconfirmed?: NoteSaveQueueOptions["onClearUnconfirmed"];
  // A recovered draft can prove ownership of a persisted lost response. Live
  // queues use their own in-memory submissions, never another tab's record.
  private recoveryId?: string;
  private editId?: string;
  private repaired = false;
  private copyRequest?: { revision: number; id: string };
  // 通信断で失敗した送信（サーバーに届いて応答だけ失われたかもしれない）の中身と、その送信の元にした版。
  // その後の入力を送って 409 になったとき、サーバーの版がこのどれかとまったく同じで版が 1 つだけ進んでいれば、
  // それはこのタブの保存が届いていただけなので、衝突にせずその版の上に保存し直す（別のタブの変更なら中身が違うので衝突のまま）。
  private unconfirmed: { version: number; contents: NoteContent[] } | undefined;
  private listeners = new Set<() => void>();
  private snapshot?: NoteQueueSnapshot;
  // 渡された下書きが、サーバーに保存済みのページと同じ中身だった（閉じる・再読み込みの直前に送った保存は届いたが、
  // そのタブが応答を受け取る前に消えて、古い版の下書きだけが残った）。下書きは使わず、サーバーの版から始める。
  // ページが下書きの元にした版より古ければ、中身が同じでもこうはしない（draftSavedIn）。
  readonly draftAlreadySaved: boolean;
  // 応答を失った直前の保存（同一識別子・同一ページ・基準版 + 1・完全一致）が確定していたため、
  // 未保存の後続編集をサーバーの最新版へ付け替えて保存続行する。
  readonly draftRebased: boolean;

  constructor(
    public page: NotePage,
    private save: (content: NoteContent, version: number) => Promise<NotePage>,
    private changed: (preserveBackup?: boolean) => void,
    draft?: NoteDraft,
    options?: NoteSaveQueueOptions,
  ) {
    this.pageId = page.id;
    this.kind = pageKindOf(page);
    this.content = noteContentOf(page);
    this.version = page.version;
    this.canAutoRetry = options?.canAutoRetry ?? (() => true);
    this.conflictPage = options?.conflictPage ?? (async (error) => error.latest);
    this.onUnconfirmedSave = options?.onUnconfirmedSave;
    this.onClearUnconfirmed = options?.onClearUnconfirmed;
    this.draftAlreadySaved = draft !== undefined && draftSavedIn(draft, page);
    const rebased = Boolean(
      draft
      && !this.draftAlreadySaved
      && !draft.repaired
      && isValidVersion(draft.version)
      && isValidVersion(page.version)
      && draft.version !== page.version
      && page.version === draft.version + 1
      && draft.recoveryId
      && options?.matchesUnconfirmedSave?.(page, draft.version, draft.recoveryId),
    );
    this.draftRebased = rebased;
    if (rebased) this.recoveryId = draft?.recoveryId;
    if (draft && !this.draftAlreadySaved) {
      this.content = noteContentOf(draft);
      this.editId = draft.editId;
      this.repaired = Boolean(draft.repaired);
      this.revision = 1;
      // The parser drops a pre-repair ID. An ID on the validated draft was
      // requested for this exact revision and must survive a lost reply.
      if (draft.copyRequestId) this.copyRequest = { revision: this.revision, id: draft.copyRequestId };
      this.status = draft.version === page.version || rebased ? "pending" : "conflict";
      if (this.status === "conflict") {
        // 衝突中に書き足した下書きも元の版に属する。最新版の番号で端末に書くと、再読み込み時に上書きしてしまう。
        this.recoveredBaseVersion = draft.version;
        this.latest = page;
        this.failedRevision = 1;
        this.error = msg("A recovered draft differs from the latest saved page. Save a copy or load the latest version.");
      } else if (!rebased) {
        // 閉じたタブの離脱保存がまだ届いていない（開き直しより後に確定する）かもしれない。後で 409 になったら、
        // この下書きがすでに保存されたかを先に確かめる（続けて入力した分を偽の衝突にしない）。
        this.addCommitCandidate(this.content, draft.version);
      }
    }
  }

  get dirty() { return this.revision !== this.savedRevision; }
  // 自動保存では変わらない。削除・本文の差し替え・識別子の切り替え後に古い画面の状態を持ち込まない。
  isCurrentGeneration(generation: number) {
    return !this.disposed && !this.gone && this.generation === generation && this.canAutoRetry();
  }
  canFinishUpload(generation: number) {
    return !this.page.locked && this.isCurrentGeneration(generation);
  }
  get currentRevision() { return this.revision; }
  get inFlight(): Readonly<{ content: NoteContent; revision: number; version: number }> | undefined { return this.inFlightState; }
  // 結果待ちの離脱保存のリビジョン（無ければ undefined）。
  get externalRevision(): number | undefined { return this.external?.revision; }
  // 同じ基準版に対して応答喪失や離脱保存の候補が残っているか（キャンバスの題名のみ離脱保存で本体ハッシュ照合が必要かの判定に使う）。
  hasPotentialDuplicateAt(version: number): boolean {
    return this.unconfirmed?.version === version
      || this.commitCandidates.some((entry) => entry.version === version);
  }
  get draft(): NoteDraft {
    const version = this.status === "conflict" ? this.recoveredBaseVersion ?? this.version : this.version;
    const copyRequestId = this.copyRequestId;
    return {
      ...this.content, version,
      ...(this.repaired && { repaired: true }),
      ...(this.recoveryId && { recoveryId: this.recoveryId }),
      ...(copyRequestId && { copyRequestId }),
      ...(this.editId && { editId: this.editId }),
    };
  }

  get copyRequestId() {
    return this.copyRequest?.revision === this.revision ? this.copyRequest.id : undefined;
  }

  // Persist the request before sending. A retry after a lost reply (including
  // after reload) is the same copy, but a subsequent edit is a new request.
  prepareCopy() {
    if (this.copyRequestId) return this.copyRequestId;
    const id = localId();
    this.copyRequest = { revision: this.revision, id };
    this.emitChanged();
    return id;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // 生フィールドがどれも前のスナップショットと同じ（Object.is）なら、前と同じ参照を返す。
  getSnapshot(): NoteQueueSnapshot {
    const prev = this.snapshot;
    if (prev && SNAPSHOT_KEYS.every((key) => Object.is(prev[key], this[key]))) return prev;
    return (this.snapshot = Object.freeze(Object.fromEntries(SNAPSHOT_KEYS.map((key) => [key, this[key]]))) as NoteQueueSnapshot);
  }

  readCurrent() { return this.getSnapshot(); }

  // キュー外からの状態変更（裏の再照合による衝突・404・メタデータ同期）を購読者へ知らせる。
  notify() {
    this.uploads.prune();
    for (const listener of [...this.listeners]) if (this.listeners.has(listener)) listener();
  }

  // 一覧の更新・下書きの退避・退避エラーの反映（changed）を先に済ませてから購読者へ通知する。
  private emitChanged(preserveBackup?: boolean) {
    this.changed(preserveBackup);
    this.notify();
  }

  private clearExternal() {
    this.external = undefined;
    const wake = this.wakeExternal;
    this.wakeExternal = undefined;
    wake?.();
  }

  dispose() {
    this.disposed = true;
    if (this.uploadIds.size) this.notify();
    this.clearExternal();
    this.clearUnconfirmed();
    this.clearOnlineRetry();
    clearTimeout(this.timer);
  }

  // 自動再試行の待ちをすべて取り消す（識別子の変更・編集・保存成功・最新版の読み込み・破棄）。手動の再試行と下書きはそのまま。
  clearOnlineRetry() {
    this.retryOnOnline = false;
    this.onlineFollowUps = 0;
    clearTimeout(this.onlineTimer);
    this.onlineTimer = undefined;
  }

  private canRetryNow() {
    return !this.disposed && this.retryOnOnline && this.dirty && this.status === "error" && !this.gone && this.canAutoRetry();
  }

  // ネットワーク復帰（window の online）時に呼ばれる。通信断で失敗した未保存下書きだけを、同一識別子かつ未破棄のときに 1 回再送する。
  // 送信中に online が先に届いた場合は重複送信せず、onlineEpoch だけ進めて run() 側で失敗後に 1 回だけやり直す。
  handleOnline() {
    if (this.disposed || !this.canAutoRetry()) {
      this.clearOnlineRetry();
      return;
    }
    this.onlineEpoch++;
    this.onlineFollowUps = ONLINE_FOLLOW_UP_DELAYS_MS.length;
    clearTimeout(this.onlineTimer);
    this.onlineTimer = undefined;
    if (this.flight) return;
    if (this.canRetryNow()) void this.flush();
  }

  edit(content: NoteContent) {
    if (this.disposed) return;
    // An undo back to identical text is a distinct edit. A delayed receipt for
    // the original backup must never erase the user's newer decision.
    this.editId = localId();
    this.repaired = false;
    this.content = content;
    this.revision++;
    if (this.status !== "conflict") { this.clearOnlineRetry(); this.status = "pending"; this.error = ""; this.schedule(); }
    this.emitChanged();
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.disposed) return;
    if (this.dirty && this.status !== "conflict") this.timer = setTimeout(() => { void this.flush(); }, 1000);
  }

  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.disposed) return Promise.resolve(true);
    if (this.flight) return this.flight;
    if (!this.dirty && !this.external) return Promise.resolve(!this.uploadIds.size);
    if (this.status === "conflict") return Promise.resolve(false);
    this.flight = this.run().finally(() => { this.flight = undefined; });
    return this.flight;
  }

  // 離脱保存（visibilitychange / pagehide）が、キューの外でこのリビジョンの内容を送った。
  // 結果（outcome。applyExternalSave / applyExternalFailure を呼び終えたら解決する）が届くまで、キュー自身は同じ内容を送らない。
  // 保存中だった場合も、その応答の後の次の送信はこの結果を待つ（離脱保存と同じ版の要求を並べて送らない）。
  attachExternalSave(revision: number, content: NoteContent, version: number, outcome: Promise<unknown>) {
    if (this.disposed) return;
    this.addCommitCandidate(content, version);
    const external: ExternalSave = { revision, outcome: outcome.then(() => undefined, () => undefined) };
    this.external = external;
    void external.outcome.then(() => {
      if (this.external === external) this.external = undefined;
    });
    // 待っている自動保存（1 秒の待ち）は離脱保存の結果を待つ流れに置き換える。
    clearTimeout(this.timer);
    if (!this.flight && this.status !== "conflict") {
      this.flight = this.run().finally(() => { this.flight = undefined; });
    }
  }

  // 結果の分からない離脱保存（BroadcastChannel で Service Worker へ渡しただけ）。待たないが、409 の確認には使う。
  addCommitCandidate(content: NoteContent, version: number) {
    this.commitCandidates = [{ content, version }, ...this.commitCandidates.filter((entry) => entry.content !== content)]
      .slice(0, MAX_COMMIT_CANDIDATES);
  }

  // 結果待ちの離脱保存があれば、届くまで（最長 EXTERNAL_SAVE_WAIT_MS）待つ。待っている間に別の離脱保存が加わればそれも待つ。
  private async waitForExternal() {
    const deadline = Date.now() + EXTERNAL_SAVE_WAIT_MS;
    while (this.external && !this.disposed) {
      const external = this.external;
      const left = deadline - Date.now();
      if (left <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const woken = new Promise<boolean>((resolve) => {
        this.wakeExternal = () => resolve(false);
      });
      const timedOut = await Promise.race([
        external.outcome.then(() => false),
        woken,
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), left); }),
      ]);
      clearTimeout(timer);
      this.wakeExternal = undefined;
      if (timedOut) break;
      if (this.external === external) this.external = undefined;
    }
    // 待ち切れなかった結果は、もう待たない（遅れて届けば applyExternal* がそのまま反映する）。
    this.external = undefined;
  }

  // 409 の前に、離脱保存・閉じたタブが同じ基準の版で送った別の内容がすでに確定していないか確かめる。
  // 版が合わない要求はサーバーで書き込まれない（alreadySaved の判定だけ）ので、確かめる送信が上書きすることはない。
  private async confirmCandidate(content: NoteContent, version: number): Promise<NotePage | null> {
    const candidates = this.commitCandidates.filter((entry) => entry.version === version && entry.content !== content);
    for (const candidate of candidates) {
      this.commitCandidates = this.commitCandidates.filter((entry) => entry !== candidate);
      try {
        const page = await this.save(candidate.content, version);
        if (page.version > version) return page;
      } catch {
        // 確定していなかった（本当に別の場所で書き換えられた）。次の候補を確かめる。
      }
    }
    return null;
  }

  private async run() {
    // 保存中に入力された次の版も、直前の応答を待ってから送る。ゴミ箱へ移って捨てたキューは、それ以上送らない。
    while (!this.disposed) {
      if (this.external) {
        const waitGeneration = this.generation;
        this.status = "saving";
        this.error = "";
        this.emitChanged();
        await this.waitForExternal();
        if (this.disposed) return true;
        if (this.generation !== waitGeneration) {
          const next = this.afterReplaced();
          if (next !== "send") return next;
          continue;
        }
        // 待っている間に裏の照合が衝突を見つけた（use-note-pages の再照合）。自動では送らない。
        if ((this.status as NoteSaveStatus) === "conflict") return false;
      }
      if (!this.dirty) break;
      const revision = this.revision;
      const generation = this.generation;
      const content = this.content;
      const version = this.version;
      const attemptOnlineEpoch = this.onlineEpoch;
      this.retryOnOnline = false;
      clearTimeout(this.onlineTimer);
      this.onlineTimer = undefined;
      this.status = "saving";
      this.error = "";
      this.inFlightState = { content, revision, version };
      this.emitChanged();
      try {
        const page = await this.save(content, version);
        // 送っている間にページがゴミ箱へ移った（捨てられた）。結果で一覧や下書きを書き直さない。
        if (this.disposed) return true;
        // 送っている間に最新版へ置き換えられた（loadLatest）。古い応答で置き換え後の内容や版を戻さない。
        if (this.generation !== generation) {
          const next = this.afterReplaced();
          if (next !== "send") return next;
          continue;
        }
        if (page.version >= this.version) {
          this.page = page;
          this.version = page.version;
        }
        this.clearUnconfirmed();
        if (revision > this.savedRevision) this.savedRevision = revision;
        this.gone = false;
        // この保存が通った：それ以前の版の失敗・衝突の名残（離脱保存の古い結果）は残さない。
        if (revision >= this.failedRevision) this.latest = undefined;
        this.dropCandidatesBelow(this.version);
        if (!this.dirty) this.content = noteContentOf(this.page);
      } catch (error) {
        if (this.disposed) return false;
        if (this.generation !== generation) {
          const next = this.afterReplaced();
          if (next !== "send") return next;
          continue;
        }
        // 離脱保存（SW / keepalive）がこの版以上をすでに確定させていたなら、古い失敗（中断・409）で状態を壊さない。
        if (this.savedRevision >= revision) continue;
        const networkError = isNetworkSaveError(error);
        if (networkError) this.rememberUnconfirmed(content, version);
        else if (error instanceof NoteSaveError && error.status === 409) {
          const saved = await this.ownLostSave(error, version);
          if (this.disposed) return false;
          if (this.generation !== generation) {
            const next = this.afterReplaced();
            if (next !== "send") return next;
            continue;
          }
          if (this.savedRevision >= revision) continue;
          if (saved) {
            // 届いていたのはこのタブ自身の保存だった。その版を元にして、今の中身を送り直す。
            this.page = saved;
            this.version = saved.version;
            this.clearUnconfirmed();
            this.dropCandidatesBelow(this.version);
            continue;
          }
          const confirmed = await this.confirmCandidate(content, version);
          if (this.disposed) return false;
          if (this.generation !== generation) {
            const next = this.afterReplaced();
            if (next !== "send") return next;
            continue;
          }
          if (confirmed) {
            // 離脱保存（または閉じたタブ）が先に確定させていた。その版を土台に、今の内容を送り直す。
            if (confirmed.version >= this.version) {
              this.page = confirmed;
              this.version = confirmed.version;
            }
            this.clearUnconfirmed();
            this.dropCandidatesBelow(this.version);
            continue;
          }
          if (this.savedRevision >= revision) continue;
        }
        const onlineArrived = networkError
          && this.onlineEpoch !== attemptOnlineEpoch
          && isOnline()
          && this.canAutoRetry();
        if (onlineArrived) {
          // 送信中に online が先に届いた競合：この online に対して 1 回だけ安全にやり直す（無限再試行しない）。
          continue;
        }
        // 古い本文が 400 / 413（サイズ超過や無効ブロック等）で拒否された間に編集者が修正済みなら、最新の編集を続けて送る。
        if (revision !== this.revision && error instanceof NoteSaveError && (error.status === 400 || error.status === 413)) continue;
        this.failedRevision = revision;
        this.failedStatus = error instanceof NoteSaveError ? error.status : undefined;
        this.status = error instanceof NoteSaveError && error.status === 409 ? "conflict" : "error";
        this.latest = error instanceof NoteSaveError ? error.latest : undefined;
        this.gone = error instanceof NoteSaveError && error.status === 404;
        // 衝突・削除は利用者が片付ける（最新版の読み込み・別ページとして保存）。5xx などはサーバーの版を変えないので覚えたまま。
        if (this.status === "conflict" || this.gone) this.clearUnconfirmed();
        this.retryOnOnline = networkError && !this.gone && this.status === "error" && this.canAutoRetry();
        this.error = error instanceof Error ? error.message : msg("Failed to save. Your draft has been kept.");
        this.scheduleOnlineFollowUp();
        this.emitChanged();
        return false;
      } finally {
        this.inFlightState = undefined;
      }
    }
    if (this.disposed) return true;
    this.clearOnlineRetry();
    this.status = "saved";
    this.error = "";
    this.latest = undefined;
    this.emitChanged();
    return !this.uploadIds.size;
  }

  private clearUnconfirmed() {
    this.unconfirmed = undefined;
    if (this.recoveryId) this.onClearUnconfirmed?.(this.recoveryId);
    this.recoveryId = undefined;
  }

  // 通信断で失敗した送信を覚える。元にした版が変わったら、それより前のものは捨てる（その版から送ったものだけが届き得る）。
  private rememberUnconfirmed(content: NoteContent, version: number) {
    if (this.unconfirmed?.version !== version) this.unconfirmed = { version, contents: [] };
    const contents = this.unconfirmed.contents;
    if (contents.at(-1) === content) return;
    contents.push(content);
    // 最初の 1 件（切断の瞬間に送っていて届いた可能性が最も高い）は残し、間のものから捨てる。
    if (contents.length > MAX_UNCONFIRMED_SAVES) contents.splice(1, 1);
    if (this.onUnconfirmedSave) {
      this.recoveryId ??= localId();
      this.onUnconfirmedSave(content, version, this.recoveryId);
    }
  }

  // 409 の相手が、通信断で応答を受け取れなかったこのタブ自身の保存か。サーバーの版が送った版のちょうど 1 つ先で、
  // 中身（題名・アイコン・カバー・ブロック・本体）が通信断で失敗した送信のどれかとまったく同じときだけ、そのページを返す。
  private async ownLostSave(error: NoteSaveError, version: number): Promise<NotePage | undefined> {
    const unconfirmed = this.unconfirmed;
    if (!unconfirmed || unconfirmed.version !== version || !this.canAutoRetry()) return undefined;
    if (error.latest && error.latest.version !== version + 1) return undefined;
    let latest: NotePage | undefined;
    try { latest = await this.conflictPage(error); } catch { return undefined; }
    if (!latest || latest.id !== this.pageId || latest.version !== version + 1) return undefined;
    return unconfirmed.contents.some((sent) => sameSavedContent(sent, latest)) ? latest : undefined;
  }

  // online の後の再試行がまた通信断で失敗し、ブラウザはオンラインのまま：間を空けて残りの回数だけやり直す。
  private scheduleOnlineFollowUp() {
    if (!this.retryOnOnline || this.onlineFollowUps <= 0 || !isOnline()) {
      this.onlineFollowUps = 0;
      return;
    }
    const delay = ONLINE_FOLLOW_UP_DELAYS_MS[ONLINE_FOLLOW_UP_DELAYS_MS.length - this.onlineFollowUps];
    this.onlineFollowUps--;
    this.onlineTimer = setTimeout(() => {
      this.onlineTimer = undefined;
      if (!this.flight && this.canRetryNow()) void this.flush();
    }, delay);
  }

  // 送っている間に最新版へ置き換えられた（loadLatest）後の古い応答は捨てる。置き換え後の入力があれば続けて送り、衝突中なら止める。
  private afterReplaced(): boolean | "send" {
    if (!this.dirty) return true;
    return this.status === "conflict" ? false : "send";
  }

  private dropCandidatesBelow(version: number) {
    this.commitCandidates = this.commitCandidates.filter((entry) => entry.version >= version);
  }

  // 離脱保存（Service Worker / keepalive fetch）が確定させた結果をキューへ反映する（bfcache 復帰やタブ切替時）。
  // 古い世代・確定済み・より新しい版の衝突で無視した場合は false を返す。
  applyExternalSave(revision: number, page: NotePage, expectedGeneration?: number): boolean {
    if (this.disposed || this.savedRevision >= revision) return false;
    if (expectedGeneration !== undefined && this.generation !== expectedGeneration) return false;
    // すでにこの結果より新しい版での衝突を検知済みなら、古い離脱保存の確定通知で衝突を消さない。
    if (this.status === "conflict" && this.latest !== undefined && page.version < this.latest.version) return false;
    if (page.version >= this.version) {
      this.page = page;
      this.version = page.version;
      this.clearUnconfirmed();
    }
    if (revision > this.savedRevision) {
      this.savedRevision = revision;
    }
    this.gone = false;
    this.dropCandidatesBelow(this.version);
    // この離脱保存より前の版が原因の失敗・衝突（同じ内容を並べて送った偽の 409 など）は解く。より新しい版の衝突は本物なので残す。
    const staleFailure = (this.status === "conflict" || this.status === "error") && this.failedRevision <= revision;
    if (staleFailure) {
      this.clearOnlineRetry();
      this.status = "pending";
      this.error = "";
      this.latest = undefined;
    }
    if (!this.dirty) {
      clearTimeout(this.timer);
      this.clearOnlineRetry();
      this.content = noteContentOf(this.page);
      this.status = "saved";
      this.error = "";
      this.latest = undefined;
    } else if (this.status !== "conflict" && this.status !== "error" && !this.flight) {
      this.status = "pending";
      this.error = "";
      this.schedule();
    } else if (staleFailure && !this.flight) {
      this.schedule();
    }
    this.emitChanged();
    return true;
  }

  // 離脱保存が 409 / 404 / 423 などで拒否された結果を反映する（すでに新しい版が確定済みなら無視）。
  applyExternalFailure(revision: number, status?: number, error?: string, latest?: NotePage, expectedGeneration?: number) {
    if (this.disposed || this.savedRevision >= revision) return;
    if (expectedGeneration !== undefined && this.generation !== expectedGeneration) return;
    if (this.status === "conflict" && this.latest && (!latest || latest.version < this.latest.version)) return;
    // キュー自身が送っている（または離脱保存の結果を待っている）なら、続けてキュー自身がこのリビジョン以降を送り、
    // その応答（409 なら離脱保存の確認つき）が答えになる。離脱保存の失敗で先に衝突を出さない。
    if (this.flight) return;
    // すでにもっと新しい版の失敗・衝突を表示しているなら、古い離脱保存の失敗で置き換えない。
    if ((this.status === "conflict" || this.status === "error") && this.failedRevision > revision) return;
    // 通信の失敗（応答なし）は、キューの自動保存で改めて送る（ページは開いたまま）。
    if (status === undefined) {
      if (this.status !== "conflict") this.schedule();
      return;
    }
    this.failedRevision = revision;
    this.failedStatus = status;
    this.status = status === 409 ? "conflict" : "error";
    this.latest = latest;
    this.gone = status === 404;
    // HTTP の応答で拒否された離脱保存は自動では送り直さない。
    this.clearOnlineRetry();
    this.error = error || msg("Failed to save. Your draft has been kept.");
    this.emitChanged();
  }

  // 裏の再照合やチャット更新で見つけたより新しいサーバー版を安全に照合する。
  // - 未保存の変更が無ければ最新版を読み込む（loaded）。
  // - 未保存の変更とサーバー版の中身が完全一致していれば保存済みへ合流する（adopted）。
  // - サーバー版がこのキュー自身の応答喪失・離脱保存（version + 1・完全一致）であれば、その版へ付け替えて保存続行する（rebased）。
  // - それ以外は failedRevision を正しく記録して衝突にし、古い離脱保存の応答で衝突が消えないようにする（conflict）。
  reconcileServerPage(
    latestPage: NotePage,
    conflictMessage: string,
    { hasPendingEditorWork = false }: { hasPendingEditorWork?: boolean } = {},
  ): "ignored" | "loaded" | "adopted" | "rebased" | "conflict" {
    if (this.disposed || latestPage.id !== this.pageId || latestPage.version <= this.version || this.status === "saving") return "ignored";
    if (this.latest && latestPage.version < this.latest.version) return "ignored";
    hasPendingEditorWork ||= this.uploadIds.size > 0;
    const hasCompleteBody = !isCanvasKind(this.kind) || latestPage.data !== undefined;
    if (!hasPendingEditorWork && !this.dirty) {
      if (!hasCompleteBody) return "ignored";
      this.loadLatest(latestPage);
      return "loaded";
    }
    if (!hasPendingEditorWork && hasCompleteBody && !this.hasRejectedBlocks && sameSavedContent(this.content, latestPage)) {
      clearTimeout(this.timer);
      this.clearExternal();
      this.recoveredBaseVersion = undefined;
      this.page = latestPage;
      this.version = latestPage.version;
      this.content = noteContentOf(latestPage);
      this.savedRevision = this.revision;
      this.status = "saved";
      this.error = "";
      this.latest = undefined;
      this.gone = false;
      this.clearUnconfirmed();
      this.clearOnlineRetry();
      this.dropCandidatesBelow(this.version);
      this.emitChanged();
      return "adopted";
    }
    if (
      hasCompleteBody
      && !this.hasRejectedBlocks
      && this.status !== "conflict"
      && this.canAutoRetry()
      && latestPage.version === this.version + 1
    ) {
      const matchesOwn =
        (this.unconfirmed?.version === this.version && this.unconfirmed.contents.some((sent) => sameSavedContent(sent, latestPage)))
        || this.commitCandidates.some((entry) => entry.version === this.version && sameSavedContent(entry.content, latestPage));
      if (matchesOwn) {
        this.page = latestPage;
        this.version = latestPage.version;
        this.gone = false;
        this.latest = undefined;
        this.error = "";
        this.status = "pending";
        this.clearUnconfirmed();
        this.clearOnlineRetry();
        this.dropCandidatesBelow(this.version);
        this.emitChanged();
        this.schedule();
        return "rebased";
      }
    }
    this.markConflict(latestPage, conflictMessage);
    return "conflict";
  }

  markConflict(latestPage: NotePage, conflictMessage: string) {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.clearOnlineRetry();
    this.clearUnconfirmed();
    this.failedRevision = this.revision;
    this.failedStatus = 409;
    this.status = "conflict";
    this.latest = latestPage;
    this.error = conflictMessage;
    this.emitChanged();
  }

  // ゴミ箱から復元されたページに対して、古い 404（gone）状態と親・プロジェクト情報を更新し、未保存下書きの再送を再開できるようにする。
  markRestored(meta?: { parentId?: string | null; projectId?: string | null; groupId?: string | null }) {
    if (this.disposed) return;
    const nextProject = meta?.projectId !== undefined ? meta.projectId : meta?.groupId !== undefined ? meta.groupId : this.page.projectId;
    this.page = {
      ...this.page,
      ...(meta?.parentId !== undefined ? { parentId: meta.parentId } : {}),
      ...(nextProject !== undefined ? { projectId: nextProject, groupId: nextProject } : {}),
    };
    this.gone = false;
    if (this.status === "error" && this.failedStatus === 404) {
      this.failedStatus = undefined;
      this.error = "";
      this.status = this.dirty ? "pending" : "saved";
      if (this.dirty) this.schedule();
    }
    this.emitChanged();
  }

  loadLatest(page: NotePage, { preserveBackup = false } = {}) {
    clearTimeout(this.timer);
    this.editId = undefined;
    this.repaired = false;
    this.generation++;
    this.clearExternal();
    this.recoveredBaseVersion = undefined;
    this.commitCandidates = [];
    this.page = page;
    this.version = page.version;
    this.content = noteContentOf(page);
    this.savedRevision = ++this.revision;
    this.status = "saved";
    this.error = "";
    this.latest = undefined;
    this.gone = false;
    this.clearUnconfirmed();
    this.clearOnlineRetry();
    this.emitChanged(preserveBackup);
  }
}
