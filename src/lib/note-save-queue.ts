import { noteContentOf } from "@/lib/note-document";
import { pageKindOf, type PageKind } from "@/lib/page-kinds";
import { sameJson } from "@/lib/same-json";
import type { NoteContent, NotePage, NoteSaveStatus } from "@/types/notes";
import { msg } from "@/lib/i18n/translate";

export class NoteSaveError extends Error {
  constructor(message: string, public status: number, public latest?: NotePage) { super(message); }
}

export type NoteDraft = NoteContent & { version: number };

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

// 保存キューのその時点の不変スナップショット。
// 描画コードは NoteQueueHandle の生フィールドを読めず、必ず useNoteQueueSnapshot / useNoteQueueSelector で購読する。
export type NoteQueueSnapshot = Readonly<{
  page: NotePage;
  content: NoteContent;
  version: number;
  status: NoteSaveStatus;
  error: string;
  latest: NotePage | undefined;
  gone: boolean;
  generation: number;
  dirty: boolean;
}>;

// 画面側へ渡す保存キューの狭いハンドル。
// 変化する状態を生プロパティとして公開しないことで、購読し忘れによる古い値の描画を型で防ぐ。
export interface NoteQueueHandle {
  // キューの寿命中ずっと変わらないページ ID と種類。
  readonly pageId: string;
  readonly kind: PageKind;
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

const SNAPSHOT_KEYS = ["page", "content", "version", "status", "error", "latest", "gone", "generation", "dirty"] as const satisfies readonly (keyof NoteQueueSnapshot)[];

export class NoteSaveQueue implements NoteQueueHandle {
  readonly pageId: string;
  readonly kind: PageKind;
  content: NoteContent;
  version: number;
  status: NoteSaveStatus = "saved";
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
  private commitCandidates: CommitCandidate[] = [];
  // 今の error / conflict の原因になった保存のリビジョン（離脱保存の古い結果で新しい失敗・衝突を消さない、またその逆）。
  private failedRevision = 0;
  // 別の操作でページがゴミ箱に入った（AI の提案を元に戻した）。残っている保存は送らない（404 になり、一覧に戻してしまう）。
  private disposed = false;
  private listeners = new Set<() => void>();
  private snapshot?: NoteQueueSnapshot;
  // 渡された下書きが、サーバーに保存済みのページと同じ中身だった（閉じる・再読み込みの直前に送った保存は届いたが、
  // そのタブが応答を受け取る前に消えて、古い版の下書きだけが残った）。下書きは使わず、サーバーの版から始める。
  readonly draftAlreadySaved: boolean;

  constructor(
    public page: NotePage,
    private save: (content: NoteContent, version: number) => Promise<NotePage>,
    private changed: () => void,
    draft?: NoteDraft,
  ) {
    this.pageId = page.id;
    this.kind = pageKindOf(page);
    this.content = noteContentOf(page);
    this.version = page.version;
    this.draftAlreadySaved = draft !== undefined && sameSavedContent(draft, page);
    if (draft && !this.draftAlreadySaved) {
      this.content = noteContentOf(draft);
      this.revision = 1;
      this.status = draft.version === page.version ? "pending" : "conflict";
      if (this.status === "conflict") {
        this.latest = page;
        this.failedRevision = 1;
        this.error = msg("A recovered draft differs from the latest saved page. Save a copy or load the latest version.");
      } else {
        // 閉じたタブの離脱保存がまだ届いていない（開き直しより後に確定する）かもしれない。後で 409 になったら、
        // この下書きがすでに保存されたかを先に確かめる（続けて入力した分を偽の衝突にしない）。
        this.addCommitCandidate(this.content, draft.version);
      }
    }
  }

  get dirty() { return this.revision !== this.savedRevision; }
  get currentRevision() { return this.revision; }
  get inFlight(): Readonly<{ content: NoteContent; revision: number; version: number }> | undefined { return this.inFlightState; }
  // 結果待ちの離脱保存のリビジョン（無ければ undefined）。
  get externalRevision(): number | undefined { return this.external?.revision; }
  get draft(): NoteDraft { return { ...this.content, version: this.version }; }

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
    for (const listener of [...this.listeners]) if (this.listeners.has(listener)) listener();
  }

  // 一覧の更新・下書きの退避・退避エラーの反映（changed）を先に済ませてから購読者へ通知する。
  private emitChanged() {
    this.changed();
    this.notify();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
  }

  edit(content: NoteContent) {
    if (this.disposed) return;
    this.content = content;
    this.revision++;
    if (this.status !== "conflict") { this.status = "pending"; this.error = ""; this.schedule(); }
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
    if (!this.dirty && !this.external) return Promise.resolve(true);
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
      const timedOut = await Promise.race([
        external.outcome.then(() => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), left); }),
      ]);
      clearTimeout(timer);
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
        this.status = "saving";
        this.error = "";
        this.emitChanged();
        await this.waitForExternal();
        if (this.disposed) return true;
        // 待っている間に裏の照合が衝突を見つけた（use-note-pages の再照合）。自動では送らない。
        if ((this.status as NoteSaveStatus) === "conflict") return false;
      }
      if (!this.dirty) break;
      const revision = this.revision;
      const content = this.content;
      const version = this.version;
      this.status = "saving";
      this.error = "";
      this.inFlightState = { content, revision, version };
      this.emitChanged();
      try {
        const page = await this.save(content, version);
        // 送っている間にページがゴミ箱へ移った（捨てられた）。結果で一覧や下書きを書き直さない。
        if (this.disposed) return true;
        if (page.version >= this.version) {
          this.page = page;
          this.version = page.version;
        }
        if (revision > this.savedRevision) this.savedRevision = revision;
        this.gone = false;
        // この保存が通った：それ以前の版の失敗・衝突の名残（離脱保存の古い結果）は残さない。
        if (revision >= this.failedRevision) this.latest = undefined;
        this.dropCandidatesBelow(this.version);
        if (!this.dirty) this.content = noteContentOf(this.page);
      } catch (error) {
        if (this.disposed) return false;
        // 離脱保存（SW / keepalive）がこの版以上をすでに確定させていたなら、古い失敗（中断・409）で状態を壊さない。
        if (this.savedRevision >= revision) continue;
        if (error instanceof NoteSaveError && error.status === 409) {
          const confirmed = await this.confirmCandidate(content, version);
          if (this.disposed) return false;
          if (confirmed) {
            // 離脱保存（または閉じたタブ）が先に確定させていた。その版を土台に、今の内容を送り直す。
            if (confirmed.version >= this.version) {
              this.page = confirmed;
              this.version = confirmed.version;
            }
            this.dropCandidatesBelow(this.version);
            continue;
          }
          if (this.savedRevision >= revision) continue;
        }
        this.failedRevision = revision;
        this.status = error instanceof NoteSaveError && error.status === 409 ? "conflict" : "error";
        this.latest = error instanceof NoteSaveError ? error.latest : undefined;
        this.gone = error instanceof NoteSaveError && error.status === 404;
        this.error = error instanceof Error ? error.message : msg("Failed to save. Your draft has been kept.");
        this.emitChanged();
        return false;
      } finally {
        this.inFlightState = undefined;
      }
    }
    if (this.disposed) return true;
    this.status = "saved";
    this.error = "";
    this.latest = undefined;
    this.emitChanged();
    return true;
  }

  private dropCandidatesBelow(version: number) {
    this.commitCandidates = this.commitCandidates.filter((entry) => entry.version >= version);
  }

  // 離脱保存（Service Worker / keepalive fetch）が確定させた結果をキューへ反映する（bfcache 復帰やタブ切替時）。
  applyExternalSave(revision: number, page: NotePage) {
    if (this.disposed) return;
    if (page.version >= this.version) {
      this.page = page;
      this.version = page.version;
    }
    if (revision > this.savedRevision) {
      this.savedRevision = revision;
    }
    this.gone = false;
    this.dropCandidatesBelow(this.version);
    // この離脱保存より前の版が原因の失敗・衝突（同じ内容を並べて送った偽の 409 など）は解く。より新しい版の衝突は本物なので残す。
    const staleFailure = (this.status === "conflict" || this.status === "error") && this.failedRevision <= revision;
    if (staleFailure) {
      this.status = "pending";
      this.error = "";
      this.latest = undefined;
    }
    if (!this.dirty) {
      clearTimeout(this.timer);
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
  }

  // 離脱保存が 409 / 404 / 423 などで拒否された結果を反映する（すでに新しい版が確定済みなら無視）。
  applyExternalFailure(revision: number, status?: number, error?: string, latest?: NotePage) {
    if (this.disposed || this.savedRevision >= revision) return;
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
    this.status = status === 409 ? "conflict" : "error";
    this.latest = latest;
    this.gone = status === 404;
    this.error = error || msg("Failed to save. Your draft has been kept.");
    this.emitChanged();
  }

  loadLatest(page: NotePage) {
    clearTimeout(this.timer);
    this.generation++;
    this.commitCandidates = [];
    this.page = page;
    this.version = page.version;
    this.content = noteContentOf(page);
    this.savedRevision = ++this.revision;
    this.status = "saved";
    this.error = "";
    this.latest = undefined;
    this.emitChanged();
  }
}
