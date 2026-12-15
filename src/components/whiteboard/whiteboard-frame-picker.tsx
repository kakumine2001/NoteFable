"use client";

import { ArrowLeft, Check, Frame, LoaderCircle, Search, Shapes, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import WhiteboardThumbnail from "@/components/whiteboard/whiteboard-thumbnail";
import { displayPageTitle, isUntitledPageTitle, pageTitleClassName } from "@/lib/page-title";
import { getCachedWorkspacePages, getDialogCacheEpoch, setCachedWorkspacePages } from "@/lib/dialog-cache";
import { localizeSystemText } from "@/lib/i18n/translate";
import type { WhiteboardFrame, WhiteboardPickerPage } from "@/lib/slides/whiteboard-embed";
import { useBackToClose } from "@/lib/use-back-to-close";
import { StorageLimitError } from "@/lib/usage-plans";
import { listWhiteboardFrames, toRenderableScene, type WhiteboardFrameInfo } from "@/lib/whiteboard/frames";
import {
  getWhiteboardPreviewGeneration,
  revalidateWhiteboardPreview,
  useWhiteboardPreview,
  useWhiteboardPreviewGeneration,
} from "@/lib/whiteboard/preview-cache";
import { renderWhiteboardSnapshot } from "@/lib/whiteboard/render-frame";
import { uploadImageBlob } from "@/lib/whiteboard/upload";
import {
  fetchWorkspacePageList,
  invalidateWorkspacePageList,
  WorkspacePageListError,
  workspacePageListErrorMessage,
} from "@/lib/workspace-page-list";
import type { NotePageSummary } from "@/types/notes";

// 2 段階ピッカー（白板を選ぶ → 全体または枠を選ぶ）。
// ノート埋め込み（mode="embed"）と、スライドへの静止画スナップショット挿入（mode="snapshot"）で共用する。
// 一覧は親の pages か、ダイアログ共有のページ一覧（dialog-cache.ts）からすぐ出し、裏で GET /api/pages を読み直す。
// 白板の中身はノートの埋め込みと共有のメモリキャッシュ（preview-cache.ts）から読む：前に読んだ白板はすぐ出し、裏で読み直す。

export type WhiteboardFramePickerProps =
  | {
      mode: "embed";
      initialPageId?: string;
      initialFrameId?: string;
      pages?: WhiteboardPickerPage[];
      onPickEmbed: (choice: { pageId: string; frameId: string }) => void;
      onClose: () => void;
    }
  | {
      mode: "snapshot";
      initialPageId?: string;
      initialFrameId?: string;
      pages?: WhiteboardPickerPage[];
      onPickSnapshot: (frame: WhiteboardFrame) => void;
      onClose: () => void;
    };

type LoadedBoard = {
  id: string;
  title: string;
  icon: string | null;
  version: number;
  data: unknown;
  frames: WhiteboardFrameInfo[];
  hasContent: boolean;
};

type BoardItem = { id: string; title: string; icon: string | null; updatedAt?: string; version?: number };

// 枠の多い白板で画面外のカードまで一斉にオフスクリーン描画しないよう、スクロール範囲に近づいた時だけ描画する。
function LazyPickerThumbnail({
  data,
  cacheKey,
  frameId,
  padding,
  ariaLabel,
  eager = false,
}: {
  data: unknown;
  cacheKey?: string;
  frameId?: string | null;
  padding?: number;
  ariaLabel: string;
  eager?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => eager || typeof IntersectionObserver === "undefined");

  useEffect(() => {
    if (visible) return;
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      queueMicrotask(() => setVisible(true));
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  return (
    <div ref={hostRef} className="flex h-full w-full items-center justify-center">
      {visible ? (
        <WhiteboardThumbnail data={data} cacheKey={cacheKey} frameId={frameId} padding={padding} ariaLabel={ariaLabel} />
      ) : null}
    </div>
  );
}

function filterWhiteboards(list: readonly WhiteboardPickerPage[] | null | undefined): BoardItem[] {
  if (!list) return [];
  return list
    .filter((page) => page.kind === "whiteboard")
    .map((page) => ({
      id: page.id,
      title: page.title,
      icon: page.icon,
      updatedAt: page.updatedAt,
      ...(typeof page.version === "number" ? { version: page.version } : {}),
    }));
}

export default function WhiteboardFramePicker(props: WhiteboardFramePickerProps) {
  const { mode, initialPageId, initialFrameId = "", pages, onClose } = props;
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openRef = useRef(true);

  // 識別子の世代。変わったら（別のタブでのログイン・ログアウトなど）、前の識別子で読んだ一覧は出さずに読み直す。
  const generation = useWhiteboardPreviewGeneration();
  // 親の pages が無い場面（一部の埋め込み）でも、ほかのダイアログが読んだページ一覧があればすぐ出す。
  const [boardsState, setBoardsState] = useState<{ generation: number; list: BoardItem[] | null }>(() => {
    const seed = pages ?? getCachedWorkspacePages();
    return { generation, list: seed ? filterWhiteboards(seed) : null };
  });
  const boards = boardsState.generation === generation ? boardsState.list : null;
  const [listError, setListError] = useState("");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(initialPageId?.trim() || null);
  const [capturingKey, setCapturingKey] = useState<string | null>(null);
  const [captureError, setCaptureError] = useState("");

  const selectedSummary = useMemo(
    () => (selectedId ? boards?.find((item) => item.id === selectedId) ?? null : null),
    [boards, selectedId],
  );
  // 選んだ白板の本体。共有キャッシュにあればすぐ出て、裏で読み直す（一覧の版と同じなら読み直さない）。
  const entry = useWhiteboardPreview(selectedId ?? "", selectedSummary?.version);
  const activeLoaded = useMemo<LoadedBoard | null>(() => {
    if (!selectedId || entry.status !== "ready") return null;
    return {
      id: selectedId,
      title: entry.title,
      icon: entry.icon,
      version: entry.version,
      data: entry.data,
      frames: listWhiteboardFrames(entry.data),
      hasContent: toRenderableScene(entry.data, { fileUrlMode: "owner" }).elements.length > 0,
    };
  }, [selectedId, entry]);
  // 読み直しでゴミ箱・削除済み・白板でないと分かったら、キャッシュの中身は捨てられ、ここに理由が出る。
  const boardError = selectedId && (entry.status === "missing" || entry.status === "error")
    ? entry.message || t("This whiteboard is no longer available.")
    : "";
  const boardLoading = Boolean(selectedId) && entry.status === "loading";

  const selectBoard = (nextId: string | null) => {
    setSelectedId(nextId);
    setCaptureError("");
  };

  useEffect(() => {
    openRef.current = true;
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
    return () => { openRef.current = false; };
  }, []);

  // スマホの戻るキーでピッカーだけを閉じる（アップロード中は閉じない）。
  useBackToClose(true, () => (capturingKey ? false : onClose()));

  const prevGenerationRef = useRef(generation);

  // 最新の一覧を取得する（/note-embed や新しく作った白板も確実に並ぶ）。すでに一覧を出していても裏で必ず読み直す。
  useEffect(() => {
    if (prevGenerationRef.current !== generation) {
      prevGenerationRef.current = generation;
      invalidateWorkspacePageList();
    }
    let cancelled = false;
    const epoch = getDialogCacheEpoch();
    // 取得中に識別子が変わったら、その応答は使わない（世代が変わるのでこの effect が読み直す）。
    const stale = () => cancelled || getWhiteboardPreviewGeneration() !== generation;
    // 読み直した一覧を画面へ反映する。pages が null なのは、成功の応答なのに pages 配列が無かったとき（空の一覧にするが、共有キャッシュには書かない）。
    const applyPages = (pages: NotePageSummary[] | null) => {
      if (pages) setCachedWorkspacePages(pages, epoch);
      const next = filterWhiteboards(pages ?? []);
      setBoardsState({ generation, list: next });
      setListError("");
      // 既存の埋め込み元がすでにゴミ箱・削除済みなら、一覧画面へ戻す。
      setSelectedId((current) => (current && !next.some((item) => item.id === current) ? null : current));
    };
    void fetchWorkspacePageList()
      .then((result) => {
        if (stale()) return;
        if (result.status !== "ok") throw new WorkspacePageListError("Could not load workspace pages.");
        applyPages(result.pages);
      })
      .catch((caught) => {
        if (stale()) return;
        // 成功の応答（2xx）なのに pages 配列が無いときは、失敗の表示にせず空の一覧として扱う。
        if (caught instanceof WorkspacePageListError && caught.status !== null && caught.status >= 200 && caught.status < 300) {
          applyPages(null);
          return;
        }
        setBoardsState((current) => (current.generation === generation && current.list ? current : { generation, list: [] }));
        setListError(workspacePageListErrorMessage(caught, () => t("Could not load whiteboards.")));
      });
    return () => { cancelled = true; };
    // マウント時と識別子が変わった時だけ一覧を読む（親の pages は初期値として使う）。
  }, [generation]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredBoards = useMemo(() => {
    const list = boards ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((board) => displayPageTitle(board.title, t, "whiteboard").toLowerCase().includes(q));
  }, [boards, query, t]);

  async function pickChoice(frame: WhiteboardFrameInfo | null, index: number) {
    if (!activeLoaded || capturingKey) return;
    const frameId = frame ? frame.id : "";
    if (mode === "embed") {
      props.onPickEmbed({ pageId: activeLoaded.id, frameId });
      onClose();
      return;
    }
    const key = frameId || "__whole__";
    const startedGeneration = generation;
    const isStale = () => !openRef.current || getWhiteboardPreviewGeneration() !== startedGeneration;
    setCapturingKey(key);
    setCaptureError("");
    try {
      // スライドに残る静止画は、キャッシュの中身ではなく、いま読み直した最新の白板から作る
      // （画面にはキャッシュをすぐ出しているので、裏の読み直しが終わる前に押されることがある）。
      const latest = await revalidateWhiteboardPreview(activeLoaded.id);
      if (isStale()) return;
      if (latest.status !== "ready") {
        setCaptureError(
          latest.status === "missing"
            ? latest.message || t("This whiteboard is no longer available.")
            : t("Could not capture the whiteboard."),
        );
        return;
      }
      const snapshot = await renderWhiteboardSnapshot(latest.data, { frameId: frameId || null });
      if (isStale()) return;
      if (!snapshot.ok) {
        setCaptureError(
          snapshot.reason === "missing-frame"
            ? t("This frame is no longer on the whiteboard.")
            : snapshot.reason === "empty"
              ? t("This whiteboard is empty.")
              : t("Could not capture the whiteboard."),
        );
        return;
      }
      const fallbackTitle = displayPageTitle(latest.title, t, "whiteboard");
      const frameName = frame
        ? (snapshot.frameName || frame.name || t("Frame {number}", { number: index + 1 }))
        : fallbackTitle;
      const uploaded = await uploadImageBlob(snapshot.blob, frameId ? `whiteboard-frame-${frameId.slice(0, 12)}` : `whiteboard-${activeLoaded.id.slice(0, 12)}`);
      if (isStale()) return;
      props.onPickSnapshot({
        pageId: activeLoaded.id,
        frameId,
        frameName,
        boardTitle: latest.title,
        src: uploaded.url,
        width: snapshot.width,
        height: snapshot.height,
        sourceVersion: latest.version,
      });
      onClose();
    } catch (caught) {
      if (!openRef.current) return;
      if (caught instanceof StorageLimitError) {
        onClose();
        return;
      }
      setCaptureError(caught instanceof Error ? caught.message : t("Upload failed. Try again."));
    } finally {
      if (openRef.current) setCapturingKey(null);
    }
  }

  const dialogTitle = mode === "snapshot" ? t("Insert whiteboard frame") : t("Embed whiteboard");
  const currentTitle = activeLoaded?.title ?? selectedSummary?.title;
  // 同じ白板・同じ版なら、読み直しで data が別のオブジェクトになっても描画済みの絵を使う。
  const thumbnailCacheKey = activeLoaded ? `${activeLoaded.id}:${activeLoaded.version}` : undefined;

  return (
    <dialog
      ref={dialogRef}
      className="notes-dialog whiteboard-picker-dialog"
      aria-label={dialogTitle}
      onCancel={(event) => {
        event.preventDefault();
        if (!capturingKey) onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current && !capturingKey) onClose();
      }}
    >
      <div className="whiteboard-picker-head">
        {selectedId ? (
          <button
            type="button"
            className="whiteboard-picker-back"
            disabled={Boolean(capturingKey)}
            onClick={() => selectBoard(null)}
            aria-label={t("All whiteboards")}
            title={t("All whiteboards")}
          >
            <ArrowLeft size={16} className="rtl-mirror" aria-hidden="true" />
          </button>
        ) : (
          <span className="whiteboard-picker-head-icon" aria-hidden="true">
            <Shapes size={18} />
          </span>
        )}
        <div className="whiteboard-picker-head-text">
          <h2 className={selectedId && isUntitledPageTitle(currentTitle) ? "is-untitled" : undefined}>{selectedId ? displayPageTitle(currentTitle, t, "whiteboard") : dialogTitle}</h2>
          <p>{selectedId ? t("Choose the whole whiteboard or a frame") : t("Choose a whiteboard")}</p>
        </div>
        <button
          type="button"
          className="whiteboard-picker-close"
          disabled={Boolean(capturingKey)}
          onClick={onClose}
          aria-label={t("Close")}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      {!selectedId ? (
        <div className="whiteboard-picker-step">
          <label className="whiteboard-picker-search">
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder={t("Search whiteboards…")}
              aria-label={t("Search whiteboards…")}
              autoFocus
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {listError && <p role="alert" className="whiteboard-picker-error">{localizeSystemText(listError, t)}</p>}
          {boards === null ? (
            <p className="whiteboard-picker-empty">
              <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
              <span>{t("Loading…")}</span>
            </p>
          ) : !boards.length ? (
            <p className="whiteboard-picker-empty">{t("No whiteboards yet.")}</p>
          ) : !filteredBoards.length ? (
            <p className="whiteboard-picker-empty">{t("No results")}</p>
          ) : (
            <ul className="whiteboard-picker-list">
              {filteredBoards.map((board) => {
                const isCurrent = initialPageId === board.id;
                return (
                  <li key={board.id}>
                    <button
                      type="button"
                      className={`whiteboard-picker-board${isCurrent ? " is-selected" : ""}`}
                      onClick={() => selectBoard(board.id)}
                    >
                      <span className="whiteboard-picker-board-icon" aria-hidden="true">
                        <NoteIcon icon={board.icon} fallback={<PageKindIcon kind="whiteboard" size={16} />} />
                      </span>
                      <span className={pageTitleClassName("whiteboard-picker-board-title", board.title)}>{displayPageTitle(board.title, t, "whiteboard")}</span>
                      {isCurrent && <Check size={15} className="whiteboard-picker-check" aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <div className="whiteboard-picker-step">
          {boardError && <p role="alert" className="whiteboard-picker-error">{localizeSystemText(boardError, t)}</p>}
          {captureError && <p role="alert" className="whiteboard-picker-error">{localizeSystemText(captureError, t)}</p>}
          {boardLoading ? (
            <p className="whiteboard-picker-empty">
              <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
              <span>{t("Loading whiteboard…")}</span>
            </p>
          ) : activeLoaded ? (
            <div className="whiteboard-picker-grid">
              <button
                type="button"
                className={`whiteboard-picker-card${initialPageId === activeLoaded.id && !initialFrameId ? " is-selected" : ""}`}
                disabled={Boolean(capturingKey) || (mode === "snapshot" && !activeLoaded.hasContent)}
                onClick={() => void pickChoice(null, -1)}
              >
                <div className="whiteboard-picker-thumb">
                  <LazyPickerThumbnail data={activeLoaded.data} cacheKey={thumbnailCacheKey} padding={12} ariaLabel={t("Whole whiteboard")} eager />
                  {capturingKey === "__whole__" && (
                    <span className="whiteboard-picker-busy">
                      <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
                    </span>
                  )}
                </div>
                <span className="whiteboard-picker-card-label">
                  <Shapes size={14} aria-hidden="true" />
                  <span className="truncate">{t("Whole whiteboard")}</span>
                </span>
              </button>

              {activeLoaded.frames.map((frame, index) => {
                const label = frame.name || t("Frame {number}", { number: index + 1 });
                const isCurrent = initialPageId === activeLoaded.id && initialFrameId === frame.id;
                return (
                  <button
                    key={frame.id}
                    type="button"
                    className={`whiteboard-picker-card${isCurrent ? " is-selected" : ""}`}
                    disabled={Boolean(capturingKey)}
                    onClick={() => void pickChoice(frame, index)}
                  >
                    <div className="whiteboard-picker-thumb">
                      <LazyPickerThumbnail data={activeLoaded.data} cacheKey={thumbnailCacheKey} frameId={frame.id} ariaLabel={label} eager={index < 5} />
                      {capturingKey === frame.id && (
                        <span className="whiteboard-picker-busy">
                          <LoaderCircle size={20} className="animate-spin" aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <span className="whiteboard-picker-card-label">
                      <Frame size={14} aria-hidden="true" />
                      <span className="truncate">{label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      )}

      <div className="whiteboard-picker-foot">
        <button type="button" className="notion-button" disabled={Boolean(capturingKey)} onClick={onClose}>
          {t("Cancel")}
        </button>
      </div>
    </dialog>
  );
}
