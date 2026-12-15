"use client";

import { ImageIcon, Smile, Upload } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { FloatingEmojiPopover, Popover, floatingPositionFor, usePickerBackToClose } from "@/components/emoji-picker";
import { UNTITLED_PAGE_TITLE, isUntitledPageTitle, untitledPageLabelKey } from "@/lib/page-title";
import { MAX_COVER_BYTES, NOTE_COVERS, coverImageUrl, isPresetCover, type NoteCover } from "@/lib/note-document";
import type { NoteContent } from "@/types/notes";
import { useT } from "@/components/i18n-provider";
import { msg } from "@/lib/i18n/translate";
import { NoteIcon } from "@/components/note-icon";
import { watchMenuDismiss } from "@/lib/menu-dismiss";
import { storageLimitFromUpload } from "@/lib/storage-limit-client";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";

const COVER_LABELS: Record<NoteCover, string> = {
  "gradient-sunset": msg("Sunset"), "gradient-peach": msg("Peach"), "gradient-mint": msg("Mint"), "gradient-ocean": msg("Ocean"),
  "gradient-lavender": msg("Lavender"), "gradient-night": msg("Night"), "solid-red": msg("Red"), "solid-yellow": msg("Yellow"),
  "solid-green": msg("Green"), "solid-blue": msg("Blue"), "solid-purple": msg("Purple"), "solid-beige": msg("Beige"),
};
const COVER_KEYS = Object.keys(NOTE_COVERS) as NoteCover[];

export { coverImageUrl };

export type NoteDecoration = "icon" | "cover";

export function NoteDecorationPicker({ field, button, current, onPatch, onClose }: {
  field: NoteDecoration;
  button: HTMLButtonElement;
  current: string | null;
  onPatch: (patch: Partial<NoteContent>) => void;
  onClose: () => void;
}) {
  const t = useT();
  const trigger = useRef(button);
  const [position, setPosition] = useState(() => floatingPositionFor(button.getBoundingClientRect()));
  useEffect(() => {
    if (field !== "cover") return;
    return watchMenuDismiss({
      isInside: (target) => target instanceof Element && !!target.closest(".notes-cover-picker"),
      onClose,
      reposition: () => setPosition(floatingPositionFor(button.getBoundingClientRect())),
    });
  }, [button, field, onClose]);
  usePickerBackToClose(true, onClose);
  if (field === "icon") {
    return <FloatingEmojiPopover position={position} trigger={trigger} current={current} allowUpload
      onChange={(icon) => { if (icon !== current) onPatch({ icon }); onClose(); }} onClose={onClose} />;
  }
  return createPortal(
    <Popover className="notes-cover-picker" label={current ? t("Change cover") : t("Add cover")} style={position} trigger={trigger} onClose={onClose}>
      <CoverPicker current={current} onPick={(cover) => {
        if (cover !== current) onPatch({ cover, coverPosition: isPresetCover(cover) ? null : 50 });
        onClose();
      }} />
    </Popover>,
    document.body,
  );
}

export function NotePageHeader({ content, editable, inlineCover, inlineIcon, titleRef, onPatch, onTitleKeyDown }: {
  content: Pick<NoteContent, "title" | "icon" | "cover" | "coverPosition">;
  editable: boolean;
  inlineCover?: boolean;
  inlineIcon?: boolean;
  titleRef: Ref<HTMLTextAreaElement>;
  // 連続操作でも古い内容で上書きしないよう、変更分だけを渡す。
  onPatch: (patch: Partial<NoteContent>) => void;
  onTitleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const t = useT();
  const [picker, setPicker] = useState<{ field: NoteDecoration; button: HTMLButtonElement } | null>(null);
  // 位置調整中だけ値を持つ。保存するまでページ本文には反映しない。
  const [reposition, setReposition] = useState<number | null>(null);
  const drag = useRef<{ startY: number; startPosition: number; height: number } | null>(null);
  const preset = isPresetCover(content.cover) ? NOTE_COVERS[content.cover] : null;
  const imageUrl = coverImageUrl(content.cover);
  const hasCover = !!(preset || imageUrl);
  const position = reposition ?? content.coverPosition ?? 50;
  const close = () => setPicker(null);
  const toggle = (field: NoteDecoration, button: HTMLButtonElement) => setPicker(picker?.field === field ? null : { field, button });
  // 旧アプリやページメニューのない表示でも、追加の手段は残す。
  const addIcon = !content.icon && inlineIcon;
  const addCover = !hasCover && inlineCover;
  if (!editable && picker) close();
  if (!editable && reposition !== null) setReposition(null);

  function onCoverPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (reposition === null || (event.target as HTMLElement).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startY: event.clientY, startPosition: reposition, height: event.currentTarget.clientHeight };
  }
  function onCoverPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current || reposition === null) return;
    // 下へドラッグすると画像の上側が見えるよう、位置の割合を減らす。
    const delta = ((event.clientY - drag.current.startY) / drag.current.height) * 100;
    setReposition(Math.round(Math.min(100, Math.max(0, drag.current.startPosition - delta))));
  }

  return (
    <div className={`notes-page-header ${hasCover ? "has-cover" : ""} ${content.icon ? "has-icon" : ""}`}>
      {hasCover && (
        <div className={`notes-cover ${reposition !== null ? "is-repositioning" : ""}`} style={preset ? { background: preset } : undefined}
          onPointerDown={onCoverPointerDown} onPointerMove={onCoverPointerMove} onPointerUp={() => { drag.current = null; }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- 所有者確認付き API から返す private 画像のため next/image の最適化は使わない */}
          {imageUrl && <img src={imageUrl} alt="" draggable={false} className="notes-cover-image" style={{ objectPosition: `center ${position}%` }} />}
          {reposition !== null && <div className="notes-cover-hint">{t("Drag image to reposition")}</div>}
          {editable && (
            <div className="notes-cover-actions">
              {reposition !== null ? <>
                <button type="button" onClick={() => { onPatch({ coverPosition: reposition }); setReposition(null); }}>{t("Save position")}</button>
                <button type="button" onClick={() => setReposition(null)}>{t("Cancel")}</button>
              </> : <>
                <button type="button" aria-haspopup="dialog" aria-expanded={picker?.field === "cover"} onClick={(event) => toggle("cover", event.currentTarget)}>{t("Change cover")}</button>
                {imageUrl && <button type="button" onClick={() => { close(); setReposition(content.coverPosition ?? 50); }}>{t("Reposition")}</button>}
                <button type="button" onClick={() => { close(); onPatch({ cover: null, coverPosition: null }); }}>{t("Remove")}</button>
              </>}
            </div>
          )}
        </div>
      )}
      <div className="notes-column notes-header-inner">
        {content.icon && (
          <div className="notes-icon-wrap">
            <button type="button" className="notes-icon" disabled={!editable} aria-label={t("Change icon")} aria-haspopup="dialog" aria-expanded={picker?.field === "icon"}
              onClick={(event) => toggle("icon", event.currentTarget)}><NoteIcon icon={content.icon} /></button>
          </div>
        )}
        {editable && (addIcon || addCover) && (
          <div className="notes-header-controls">
            {addIcon && <button type="button" aria-haspopup="dialog" aria-expanded={picker?.field === "icon"}
              onClick={(event) => toggle("icon", event.currentTarget)}><Smile size={16} />{t("Add icon")}</button>}
            {addCover && <button type="button" aria-haspopup="dialog" aria-expanded={picker?.field === "cover"}
              onClick={(event) => toggle("cover", event.currentTarget)}><ImageIcon size={16} />{t("Add cover")}</button>}
          </div>
        )}
        {editable && picker && <NoteDecorationPicker key={picker.field} {...picker} current={content[picker.field]} onPatch={onPatch} onClose={close} />}
        <textarea ref={titleRef} rows={1} className="notes-title" aria-label={t("Note title")} maxLength={200} placeholder={t(untitledPageLabelKey("note"))}
          value={content.title === UNTITLED_PAGE_TITLE ? "" : content.title} disabled={!editable}
          onChange={(event) => onPatch({ title: event.target.value.replace(/\r?\n/g, " ") })}
          onBlur={() => { if (content.title !== UNTITLED_PAGE_TITLE && isUntitledPageTitle(content.title)) onPatch({ title: UNTITLED_PAGE_TITLE }); }}
          onKeyDown={onTitleKeyDown} />
      </div>
    </div>
  );
}

// Notion と同じく「Gallery / Upload」の 2 タブ。アップロードは保存後のキーだけを返す。
function CoverPicker({ current, onPick }: { current: string | null; onPick: (cover: string) => void }) {
  const t = useT();
  const [tab, setTab] = useState<"gallery" | "upload">("gallery");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // 選択画面を閉じた・別のカバーを選んだ後に届いたアップロード結果で、新しい選択を上書きしない。
  const uploadRef = useRef<AbortController | null>(null);
  useEffect(() => () => uploadRef.current?.abort(), []);

  async function upload(file: File) {
    setError("");
    if (file.size > MAX_COVER_BYTES) { setError(msg("Cover images must be 4 MB or smaller.")); return; }
    const identityRev = getIdentityRevision();
    if (!isIdentityCurrent(identityRev)) return;
    uploadRef.current?.abort();
    const controller = new AbortController();
    uploadRef.current = controller;
    setUploading(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await fetch("/api/pages/covers", { method: "POST", body, signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (controller.signal.aborted || !isIdentityCurrent(identityRev)) return;
      // 容量の上限なら、ノートの画面に案内も出す（ここには理由の文を出す）。
      const storage = storageLimitFromUpload(response.status, data);
      if (storage) throw storage;
      if (!response.ok || !coverImageUrl(data.cover)) throw new Error(data.error || t("Upload failed. Try again."));
      onPick(data.cover);
    } catch (caught) {
      if (!controller.signal.aborted && isIdentityCurrent(identityRev)) setError(caught instanceof Error ? caught.message : msg("Upload failed. Try again."));
    } finally { if (uploadRef.current === controller) { uploadRef.current = null; setUploading(false); } }
  }

  return (
    <>
      <div className="notes-picker-tabs" role="tablist">
        {(["gallery", "upload"] as const).map((key) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "is-active" : ""} onClick={() => {
            if (key !== tab) { uploadRef.current?.abort(); setTab(key); }
          }}>
            {key === "gallery" ? t("Gallery") : t("Upload")}
          </button>
        ))}
      </div>
      {tab === "gallery" ? (
        <div className="notes-cover-grid">
          {COVER_KEYS.map((key) => (
            <button key={key} type="button" title={t(COVER_LABELS[key])} aria-label={t(COVER_LABELS[key])}
              className={key === current ? "is-active" : ""} style={{ background: NOTE_COVERS[key] }}
              onClick={() => { uploadRef.current?.abort(); onPick(key); }} />
          ))}
        </div>
      ) : (
        <div className="notes-cover-upload">
          <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
            <Upload size={14} />{uploading ? t("Uploading…") : t("Upload file")}
          </button>
          <p>{t("Images wider than 1500 pixels work best. JPEG, PNG, WebP or GIF, up to 4 MB.")}</p>
          {error && <p className="notes-cover-error" role="alert">{t(error)}</p>}
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
            onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void upload(file); }} />
        </div>
      )}
    </>
  );
}
