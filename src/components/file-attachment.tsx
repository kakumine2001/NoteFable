"use client";

import { Image as ImageIcon, X } from "lucide-react";
import { formatUploadSize } from "@/lib/client-files";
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
 * Square file tile for the chat composer: exact 96x96 dimensions (flush with
 * 96x96 image thumbnails), top-start semantic format badge, independent top-end
 * circular remove button, up to 2-line truncated filename, and compact file size.
 */
export function ComposerFileCard({
  filename,
  mimeType,
  size,
  disabled,
  onRemove,
}: {
  filename: string;
  mimeType?: string | null;
  size?: number | null;
  disabled?: boolean;
  onRemove: () => void;
}) {
  const t = useT();
  const badge = getFileBadgeInfo({ filename, mimeType });
  const sizeText = typeof size === "number" && Number.isFinite(size) && size > 0 ? formatUploadSize(size) : "";

  return (
    <div className="composer-file-card motion-menu" title={filename}>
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
