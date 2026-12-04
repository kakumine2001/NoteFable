import type { ChatProjectDetail, ChatProjectSummary, Session } from "@/types/chat";
type Changes = Partial<Pick<Session, "title" | "pinned" | "projectId" | "position">>;
// A refresh started before a confirmed edit must not restore old metadata or deleted rows.
export class SessionOrganizationSync {
  private sequence=0;
  private edits=new Map<string, Map<keyof Changes, {value: unknown; sequence: number}>>();
  private deleted=new Map<string,number>();
  mark() { return this.sequence; }
  saved(id: string, changes: Changes) {
    const sequence=++this.sequence;
    const fields=this.edits.get(id) ?? new Map();
    for (const key of Object.keys(changes) as (keyof Changes)[]) fields.set(key,{value:changes[key],sequence});
    this.edits.set(id,fields);
  }
  removed(id: string) { this.deleted.set(id,++this.sequence); }
  reconcile(sessions: Session[], started: number) {
    return sessions.filter(session=>(this.deleted.get(session.id) ?? -1)<=started).map(session=>{
      const next={...session};
      for(const [key,edit] of this.edits.get(session.id) ?? []) if(edit.sequence>started) Object.assign(next,{[key]:edit.value});
      return next;
    });
  }
}

// チャットとワークスペースで共通の並び順：ピン留め先頭 → position 昇順（同値は既存順を維持）。
export function sortProjects<T extends { pinned?: boolean; position?: number }>(projects: readonly T[]): T[] {
  return [...projects].sort(
    (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (a.position ?? 0) - (b.position ?? 0),
  );
}

// プロジェクト一覧カードやタブ読み込み前に使う、ファイル + 重複排除済みページ数。
export function projectKnowledgeCount(project: {
  fileCount?: number;
  pageCount?: number;
  noteCount?: number;
  knowledgeCount?: number;
}): number {
  if (typeof project.knowledgeCount === "number") return project.knowledgeCount;
  return (project.fileCount ?? 0) + Math.max(project.pageCount ?? 0, project.noteCount ?? 0);
}

// プロジェクト詳細の知識タブ用：ファイル・プロジェクト内ページ・外部リンクページを重複排除して分類する。
export function projectDetailKnowledge(detail: Pick<ChatProjectDetail, "files" | "pages" | "notes">) {
  const files = detail.files ?? [];
  const inProjectPages = detail.pages ?? [];
  const inProjectIds = new Set(inProjectPages.map((page) => page.id));
  const linkedPageIds = new Set(detail.notes.map((note) => note.id));
  const externalLinkedPages = detail.notes.filter((note) => !inProjectIds.has(note.id) && !note.inProject);
  return {
    files,
    inProjectPages,
    linkedPageIds,
    externalLinkedPages,
    knowledgeCount: files.length + inProjectPages.length + externalLinkedPages.length,
  };
}

// チャットプロジェクトの一覧に載せる情報。件数・指示の有無・アイコン・色・ピン留めなどサーバーが返したものを丸ごと保持する。
type Project = Partial<ChatProjectSummary> & { id: string; name: string };
type ProjectOrderEdit = { position: number; pinned?: boolean; sequence: number };
export class ChatProjectSync {
  private sequence=0;
  private refreshSeq=0;
  private edits=new Map<string,{project: Project | null; sequence: number}>();
  private orderEdits=new Map<string, ProjectOrderEdit>();
  mark() { return this.sequence; }
  beginRefresh() {
    return { seq: ++this.refreshSeq, started: this.sequence };
  }
  isLatestRefresh(seq: number) {
    return seq === this.refreshSeq;
  }
  applyRefresh(projects: Project[], ticket: { seq: number; started: number }) {
    if (ticket.seq !== this.refreshSeq) return null;
    return this.reconcile(projects, ticket.started);
  }
  saved(project: Project) {
    const sequence = ++this.sequence;
    this.edits.set(project.id,{project,sequence});
  }
  removed(id: string) {
    const sequence = ++this.sequence;
    this.edits.set(id,{project:null,sequence});
    this.orderEdits.delete(id);
  }
  reordered(items: Array<{ id: string; position: number; pinned?: boolean }>) {
    const sequence = ++this.sequence;
    for (const item of items) {
      this.orderEdits.set(item.id, { position: item.position, ...(item.pinned !== undefined ? { pinned: item.pinned } : {}), sequence });
    }
  }
  reconcile(projects: Project[], started: number) {
    const result=new Map(projects.map(project=>[project.id,project]));
    for(const [id,edit] of this.edits) if(edit.sequence>started) {
      if(edit.project) result.set(id,edit.project); else result.delete(id);
    }
    for(const [id,order] of this.orderEdits) if(order.sequence>started) {
      const existing = result.get(id);
      if (!existing) continue;
      const edit = this.edits.get(id);
      const newerEdit = Boolean(edit && edit.sequence > order.sequence);
      result.set(id, {
        ...existing,
        ...(newerEdit && existing.position !== undefined ? {} : { position: order.position }),
        ...(!newerEdit && order.pinned !== undefined ? { pinned: order.pinned } : {}),
      });
    }
    return sortProjects([...result.values()]);
  }
}

// プロジェクト削除時に該当プロジェクトの会話を「プロジェクトなし」へ外し、進行中の再取得でも元に戻らないよう記録する。
export function detachSessionsFromProject<S extends { id: string; projectId?: string | null }>(
  sessions: S[],
  projectId: string,
  organizationSync: SessionOrganizationSync,
): S[] {
  return sessions.map((session) => {
    if (session.projectId !== projectId) return session;
    organizationSync.saved(session.id, { projectId: null });
    return { ...session, projectId: null };
  });
}
