"use client";

import type { Dispatch, SetStateAction } from "react";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { DrawDiagramHost } from "@/components/draw-diagram-dialog";
import { SlidesWizardHost } from "@/components/slides-wizard";
import { AiGenerateHost } from "@/components/ai-generate-panel";
import { PptxImportHost } from "@/components/pptx-import-dialog";
import {
  LazyConfirmDialog, LazyCreatePageDialog, LazyImportTargetDialog, LazyMoveNoteDialog, LazyNoteHistoryDialog, LazyNoteShareDialog,
  useIdlePreloadLazyDialogs,
} from "@/lib/lazy-dialogs";
import { displayPageTitle } from "@/lib/page-title";
import { descendantIdsOf } from "@/lib/note-tree";
import { TRASH_RETENTION_DAYS, type NotePageSummary } from "@/types/notes";
import { SearchDialog } from "@/components/search-launcher";
import type { WorkspaceView } from "@/components/workspace-nav";
import { flushCanvasEditors } from "@/lib/canvas-flush";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import type { ChatProjectSummary, Session } from "@/types/chat";
import type { Translate } from "@/lib/i18n/translate";
import { creatablePageKinds, pageKindOf } from "@/lib/page-kinds";

export function WorkspaceDialogs({
  searchOpen,
  setSearchOpen,
  workspaceView,
  openChatFromLink,
  openNoteFromLink,
  chatProjects,
  activeSession,
  activeHubProject,
  activeSummary,
  createPageSessionId,
  setCreatePageSessionId,
  model,
  isActiveSessionBusy,
  flushSlidesSource,
  importingFiles,
  setImportingFiles,
  importMarkdownFiles,
  movingNote,
  setMovingNoteId,
  createChatProjectFromEditor,
  trashingNote,
  setTrashingNoteId,
  deleteNote,
  historyQueue,
  historyNoteId,
  setHistoryNoteId,
  shareNoteId,
  setShareNoteId,
  notes,
  t,
}: {
  searchOpen: boolean;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  workspaceView: WorkspaceView;
  openChatFromLink: (id: string, messageId?: string) => Promise<void>;
  openNoteFromLink: (id: string, blockId?: string) => void;
  chatProjects: ChatProjectSummary[];
  activeSession: Session | undefined;
  activeHubProject: ChatProjectSummary | null;
  activeSummary: NotePageSummary | undefined;
  createPageSessionId: string | null;
  setCreatePageSessionId: Dispatch<SetStateAction<string | null>>;
  model: string;
  isActiveSessionBusy: boolean;
  flushSlidesSource: (pageIds: string[]) => Promise<boolean>;
  importingFiles: File[] | null;
  setImportingFiles: Dispatch<SetStateAction<File[] | null>>;
  importMarkdownFiles: (fileList: File[], groupId?: string | null) => Promise<void>;
  movingNote: NotePageSummary | undefined;
  setMovingNoteId: Dispatch<SetStateAction<string | null>>;
  createChatProjectFromEditor: (payload: ProjectEditorPayload) => Promise<ChatProjectSummary | null>;
  trashingNote: NotePageSummary | undefined;
  setTrashingNoteId: Dispatch<SetStateAction<string | null>>;
  deleteNote: (id: string) => Promise<boolean>;
  historyQueue: NoteQueueHandle | undefined;
  historyNoteId: string | null;
  setHistoryNoteId: Dispatch<SetStateAction<string | null>>;
  shareNoteId: string | null;
  setShareNoteId: Dispatch<SetStateAction<string | null>>;
  notes: {
    pages: NotePageSummary[];
    groupError: string;
    trashError: string;
    moveNote: (id: string, groupId: string | null) => Promise<unknown>;
    moveToPage: (id: string, parentId: string | null) => Promise<unknown>;
    flushSubtree: (id: string, includeSubpages: boolean) => Promise<boolean>;
    applyShareMeta: (page: NotePageSummary) => void;
  };
  t: Translate;
}) {
  useIdlePreloadLazyDialogs({ workspace: true });
  return (
    <>
      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} view={workspaceView}
        onOpenChat={(id, messageId) => void openChatFromLink(id, messageId)} onOpenNote={openNoteFromLink}
        projects={chatProjects} currentProjectId={activeSession?.projectId ?? activeHubProject?.id ?? activeSummary?.projectId ?? activeSummary?.groupId ?? null} />
      {createPageSessionId && (
        <LazyCreatePageDialog key={createPageSessionId} sessionId={createPageSessionId} model={model}
          busy={createPageSessionId === activeSession?.id && isActiveSessionBusy} onClose={() => setCreatePageSessionId(null)} onLazyDismiss={() => setCreatePageSessionId(null)} />
      )}
      {/* 「画成図」の窓（回答・ノートの「…」・ノートの AI パネルのどこから始めても、ここに出す）。 */}
      <DrawDiagramHost />
      {/* AI のスライド生成の窓（チャットの「＋」・ノートの「…」と AI パネルから開く）。 */}
      <SlidesWizardHost flush={flushSlidesSource} />
      {/* ワークスペースの統合「AI で生成」スタジオ（ノート・ホワイトボード・スライド）。 */}
      <AiGenerateHost flush={flushSlidesSource} kinds={creatablePageKinds()} />
      {/* PowerPoint（.pptx）取り込みの窓（新規作成・サイドバー・ホーム・スライドのメニューから開く）。 */}
      <PptxImportHost projects={chatProjects} />
      {importingFiles && <LazyImportTargetDialog projects={chatProjects} onClose={() => setImportingFiles(null)} onLazyDismiss={() => setImportingFiles(null)}
        onChoose={(groupId) => { const files = importingFiles; setImportingFiles(null); void importMarkdownFiles(files, groupId); }} />}
      {movingNote && <LazyMoveNoteDialog page={movingNote} projects={chatProjects} error={notes.groupError} pages={notes.pages}
        onMove={notes.moveNote} onMoveToPage={notes.moveToPage}
        onCreateProject={(name) => createChatProjectFromEditor({ name, description: null, icon: "folder", color: "blue" })}
        onClose={() => setMovingNoteId(null)} onLazyDismiss={() => setMovingNoteId(null)} />}
      {trashingNote && <LazyConfirmDialog title={t("Move page to Trash?")} confirmLabel={t("Move to Trash")} error={notes.trashError} onClose={() => setTrashingNoteId(null)} onLazyDismiss={() => setTrashingNoteId(null)}
        body={`${t("“{title}” will be moved to Trash. You can restore it for {count} days.", { title: displayPageTitle(trashingNote.title, t, trashingNote.kind), count: TRASH_RETENTION_DAYS })}${descendantIdsOf(notes.pages, trashingNote.id).size ? ` ${t("Its sub-pages move to Trash with it.")}` : ""}`}
        onConfirm={() => deleteNote(trashingNote.id)} />}
      {historyQueue && historyNoteId && (
        <LazyNoteHistoryDialog key={historyNoteId} noteId={historyNoteId} kind={historyQueue.kind} getVersion={() => historyQueue.readCurrent().version} flush={async () => { if (!(await flushCanvasEditors(historyNoteId))) return false; return historyQueue.flush(); }}
          onRestored={() => setHistoryNoteId(null)} onClose={() => setHistoryNoteId(null)} onLazyDismiss={() => setHistoryNoteId(null)} />
      )}
      {shareNoteId && (
        <LazyNoteShareDialog key={shareNoteId} pageId={shareNoteId} kind={pageKindOf(notes.pages.find((page) => page.id === shareNoteId))}
          beforePublish={(includeSubpages) => notes.flushSubtree(shareNoteId, includeSubpages)}
          onUpdated={notes.applyShareMeta} onClose={() => setShareNoteId(null)} onLazyDismiss={() => setShareNoteId(null)} />
      )}
    </>
  );
}
