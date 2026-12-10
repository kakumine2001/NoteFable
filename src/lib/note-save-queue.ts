import { noteContentOf } from "@/lib/note-document";
import { pageKindOf, type PageKind } from "@/lib/page-kinds";
import type { NoteContent, NotePage, NoteSaveStatus } from "@/types/notes";
import { msg } from "@/lib/i18n/translate";

export class NoteSaveError extends Error {
  constructor(message: string, public status: number, public latest?: NotePage) { super(message); }
}

export type NoteDraft = NoteContent & { version: number };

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
  // useSyncExternalStore 用の購読。通常は useNoteQueueSnapshot / useNoteQueueSelector 経由で使う。
  subscribe(listener: () => void): () => void;
}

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
  // 別の操作でページがゴミ箱に入った（AI の提案を元に戻した）。残っている保存は送らない（404 になり、一覧に戻してしまう）。
  private disposed = false;
  private listeners = new Set<() => void>();
  private snapshot?: NoteQueueSnapshot;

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
    if (draft) {
      this.content = noteContentOf(draft);
      this.revision = 1;
      this.status = draft.version === page.version ? "pending" : "conflict";
      if (this.status === "conflict") {
        this.latest = page;
        this.error = msg("A recovered draft differs from the latest saved page. Save a copy or load the latest version.");
      }
    }
    this.snapshot = this.getSnapshot();
  }

  get dirty() { return this.revision !== this.savedRevision; }
  get draft(): NoteDraft { return { ...this.content, version: this.version }; }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): NoteQueueSnapshot => {
    const dirty = this.dirty;
    const prev = this.snapshot;
    if (
      prev &&
      Object.is(prev.page, this.page) &&
      Object.is(prev.content, this.content) &&
      Object.is(prev.version, this.version) &&
      Object.is(prev.status, this.status) &&
      Object.is(prev.error, this.error) &&
      Object.is(prev.latest, this.latest) &&
      Object.is(prev.gone, this.gone) &&
      Object.is(prev.generation, this.generation) &&
      Object.is(prev.dirty, dirty)
    ) {
      return prev;
    }
    const next: NoteQueueSnapshot = Object.freeze({
      page: this.page,
      content: this.content,
      version: this.version,
      status: this.status,
      error: this.error,
      latest: this.latest,
      gone: this.gone,
      generation: this.generation,
      dirty,
    });
    this.snapshot = next;
    return next;
  };

  readCurrent = (): NoteQueueSnapshot => this.getSnapshot();

  // キュー外からの状態変更（裏の再照合による衝突・404・メタデータ同期）を購読者へ知らせる。
  notify() {
    this.getSnapshot();
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener();
    }
  }

  // 一覧の更新・下書きの退避・退避エラーの反映（changed）を先に済ませてから購読者へ通知する。
  private emitChanged() {
    this.getSnapshot();
    this.changed();
    for (const listener of [...this.listeners]) {
      if (this.listeners.has(listener)) listener();
    }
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
    if (!this.dirty) return Promise.resolve(true);
    if (this.status === "conflict") return Promise.resolve(false);
    this.flight = this.run().finally(() => { this.flight = undefined; });
    return this.flight;
  }

  private async run() {
    // 保存中に入力された次の版も、直前の応答を待ってから送る。ゴミ箱へ移って捨てたキューは、それ以上送らない。
    while (this.dirty && !this.disposed) {
      const revision = this.revision;
      const content = this.content;
      this.status = "saving";
      this.error = "";
      this.emitChanged();
      try {
        const page = await this.save(content, this.version);
        // 送っている間にページがゴミ箱へ移った（捨てられた）。結果で一覧や下書きを書き直さない。
        if (this.disposed) return true;
        this.page = page;
        this.version = page.version;
        this.savedRevision = revision;
        this.gone = false;
        if (!this.dirty) this.content = noteContentOf(page);
      } catch (error) {
        if (this.disposed) return false;
        this.status = error instanceof NoteSaveError && error.status === 409 ? "conflict" : "error";
        this.latest = error instanceof NoteSaveError ? error.latest : undefined;
        this.gone = error instanceof NoteSaveError && error.status === 404;
        this.error = error instanceof Error ? error.message : msg("Failed to save. Your draft has been kept.");
        this.emitChanged();
        return false;
      }
    }
    if (this.disposed) return true;
    this.status = "saved";
    this.emitChanged();
    return true;
  }

  loadLatest(page: NotePage) {
    clearTimeout(this.timer);
    this.generation++;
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
