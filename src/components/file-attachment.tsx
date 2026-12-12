"use client";

import { Image as ImageIcon, RotateCw, X } from "lucide-react";
import { useCallback, useSyncExternalStore, type ComponentProps } from "react";
import { formatUploadSize } from "@/lib/client-files";
import { isChunkLoadFailedMessage, reloadPage } from "@/lib/chunk-load-error";
import type { EagerUploads, EagerUploadState } from "@/lib/eager-uploads";
import { formatFileMeta, getFileBadgeInfo, type FileBadgeKind } from "@/lib/file-badge";
import { useT } from "@/components/i18n-provider";

type BadgeSize = "sm" | "tile" | "md" | "lg";

export function FileTypeBadge({
  kind,
  label,
  size = "md",
}: {
  kind: FileBadgeKind;
  label: string;
  size?: BadgeSize;
}) {
  return (
    <span className={`file-type-badge is-${kind} is-${size}`} aria-hidden="true">
      {kind === "image" ? <ImageIcon size={size === "sm" ? 11 : size === "tile" ? 13 : 14} aria-hidden="true" /> : label}
    </span>
  );
}

/**
 * Circular upload progress ring. A determinate arc when the percentage is known,
 * otherwise a spinning quarter arc (static under prefers-reduced-motion).
 */
export function UploadProgressRing({ progress, size = 30 }: { progress: number | null; size?: number }) {
  const stroke = size >= 24 ? 2.5 : 2;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const known = typeof progress === "number";
  // 0% のままでも動いていると分かるよう、確定値の弧は最低 4% だけ描く。
  const fraction = known ? Math.max(0.04, Math.min(1, progress / 100)) : 0.28;
  return (
    <svg
      className={`upload-ring ${known ? "is-determinate" : "is-indeterminate"}`}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
    >
      <circle className="upload-ring-track" cx={size / 2} cy={size / 2} r={radius} strokeWidth={stroke} fill="none" />
      <circle
        className="upload-ring-arc"
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - fraction)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

/**
 * Overlay for a 96x96 composer tile while its file uploads in the background
 * (soft scrim + centered progress ring) or after the upload failed (red tint +
 * centered retry button). Ready tiles render nothing. The tile's own remove
 * button stays above this overlay and clickable in every state.
 */
export function UploadTileStatus({ upload, filename, onRetry }: { upload?: EagerUploadState; filename: string; onRetry: () => void }) {
  const t = useT();
  if (upload?.status === "uploading") {
    const label = upload.progress === null ? t("Uploading…") : `${t("Uploading…")} ${upload.progress}%`;
    return (
      <div className="upload-tile-overlay is-uploading" role="status" aria-label={label} title={filename}>
        <UploadProgressRing progress={upload.progress} />
      </div>
    );
  }
  if (upload?.status === "failed") {
    // アップロードのコードをダウンロードできなかったときは、上げ直しても読めない。同じ場所に「ページを再読み込み」を出す。
    if (isChunkLoadFailedMessage(upload.error)) {
      return (
        <div className="upload-tile-overlay is-failed">
          <button
            type="button"
            className="upload-tile-retry"
            onClick={reloadPage}
            aria-label={t("Reload page")}
            title={t(upload.error)}
          >
            <RotateCw size={16} strokeWidth={2.2} aria-hidden="true" />
          </button>
        </div>
      );
    }
    return (
      <div className="upload-tile-overlay is-failed">
        <button
          type="button"
          className="upload-tile-retry"
          onClick={onRetry}
          aria-label={t("Retry upload")}
          title={`${t("Upload failed. Try again.")}`}
        >
          <RotateCw size={16} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </div>
    );
  }
  return null;
}

const emptyUploadState = (): EagerUploadState | undefined => undefined;

// 添付 1 件だけのアップロード状態を購読する。別の添付や親画面の進み具合更新では描き直されない。
export function useUploadFileState(uploads: EagerUploads, fileId: string) {
  const subscribe = useCallback(
    (listener: () => void) => uploads.subscribeFile(fileId, listener),
    [uploads, fileId],
  );
  const getSnapshot = useCallback(() => uploads.get(fileId), [uploads, fileId]);
  return useSyncExternalStore(subscribe, getSnapshot, emptyUploadState);
}

// 画像タイルの進み具合・失敗表示。対象の fileId の更新だけで描き直され、要素は足さない。
export function SubscribedUploadTileStatus({
  uploads,
  fileId,
  filename,
  onRetry,
}: {
  uploads: EagerUploads;
  fileId: string;
  filename: string;
  onRetry: () => void;
}) {
  const upload = useUploadFileState(uploads, fileId);
  return <UploadTileStatus upload={upload} filename={filename} onRetry={onRetry} />;
}

/**
 * Square file tile for the chat composer: exact 96x96 dimensions (flush with
 * 96x96 image thumbnails), top-start semantic format badge, independent top-end
 * circular remove button, up to 2-line truncated filename, and compact file size.
 */
export function ComposerFileCard({
  filename,
  mimeType,
  size,
  disabled,
  upload,
  onRemove,
  onRetry,
}: {
  filename: string;
  mimeType?: string | null;
  size?: number | null;
  disabled?: boolean;
  upload?: EagerUploadState;
  onRemove: () => void;
  onRetry?: () => void;
}) {
  const t = useT();
  const badge = getFileBadgeInfo({ filename, mimeType });
  const sizeText = typeof size === "number" && Number.isFinite(size) && size > 0 ? formatUploadSize(size) : "";

  return (
    <div className={`composer-file-card motion-menu ${upload?.status === "failed" ? "is-upload-failed" : ""}`} title={filename}>
      {onRetry && <UploadTileStatus upload={upload} filename={filename} onRetry={onRetry} />}
      <div className="composer-file-card-top">
        <FileTypeBadge kind={badge.kind} label={badge.label} size="tile" />
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          className="composer-file-card-remove"
          aria-label={t("Remove {title}", { title: filename })}
        >
          <X size={13} strokeWidth={2.2} aria-hidden="true" />
        </button>
      </div>
      <div className="composer-file-card-body">
        <div className="composer-file-card-name">{filename}</div>
        {sizeText && <div className="composer-file-card-meta">{sizeText}</div>}
      </div>
    </div>
  );
}

// ファイルタイルのカード。対象の fileId の更新だけで描き直され、要素は足さない。
export function SubscribedComposerFileCard({
  uploads,
  fileId,
  ...props
}: Omit<ComponentProps<typeof ComposerFileCard>, "upload"> & {
  uploads: EagerUploads;
  fileId: string;
}) {
  const upload = useUploadFileState(uploads, fileId);
  return <ComposerFileCard {...props} upload={upload} />;
}

/**
 * Compact horizontal file card rendered below sent chat messages.
 */
export function SentFileCard({
  filename,
  mimeType,
  size,
}: {
  filename: string;
  mimeType?: string | null;
  size?: number | null;
}) {
  const badge = getFileBadgeInfo({ filename, mimeType });
  const meta = formatFileMeta(badge.label, size);

  return (
    <div className="sent-file-card" title={filename}>
      <FileTypeBadge kind={badge.kind} label={badge.label} size="md" />
      <div className="sent-file-card-info">
        <div className="sent-file-card-name">{filename}</div>
        <div className="sent-file-card-meta">{meta}</div>
      </div>
    </div>
  );
}
